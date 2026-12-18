//! Rapor ve sorgular: arama, dışa aktarma, proje istatistiği, eğilimler, toplamlar.

use std::collections::HashMap;

use chrono::{DateTime, Utc};
use rusqlite::params;

use super::{Result, Store, UsageTotal};
use crate::classify::Classifier;
use crate::model::{IDLE_APP_ID, Session};
use crate::report::{self, Report};

/// [`Store::project_totals_all_time`] için eski geçmişin proje toplamları (milisaniye).
pub(super) struct TotalsCache {
    cutoff: DateTime<Utc>,
    fingerprint: Vec<i64>,
    totals_ms: HashMap<String, i64>,
}

impl Store {
    /// Son `days` günlük oturumlarda çakışan (gölgelenen) ve hiç eşleşmeyen kuralları denetler.
    pub fn audit_rules(&self, days: u32) -> Result<crate::classify::RuleAuditReport> {
        let days = days.clamp(7, 365);
        let to = Utc::now();
        let from = to - chrono::Duration::days(i64::from(days));
        let sessions = self.merged_sessions_between(from, to)?;
        let classifier = Classifier::new(&self.tags()?, &self.rules()?);
        Ok(classifier.audit(&sessions, days))
    }

    /// `plan_since()` sonrasındaki onaylı plan bloklarını oturumların üzerine uygular:
    /// - Plan bloğunun (`[ps, pe)`) kapladığı aralıktaki oturum dilimleri bloğun projesiyle
    ///   etiketlenir (önceki kural/elle proje yerine plan bloğu geçer).
    /// - `fill_empty == true` ise plan bloğunun ham oturumla örtüşmeyen kısımları (ör. çevrimdışı
    ///   toplantı, manuel blok) da yalnızca proje toplamlarına girmesi için eklenir.
    pub(crate) fn overlay_plan_blocks(
        &self,
        sessions: Vec<Session>,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
        fill_empty: bool,
    ) -> Result<Vec<Session>> {
        let plan_since = super::plan_since();
        if to <= plan_since {
            return Ok(sessions);
        }
        let planned: Vec<(DateTime<Utc>, DateTime<Utc>, String)> = self
            .plan_between_non_overlapping(from.max(plan_since), to)?
            .into_iter()
            .filter_map(|b| {
                let s = b.start.max(from);
                let e = b.end.min(to);
                (e > s).then(|| b.project_id.map(|p| (s, e, p))).flatten()
            })
            .collect();
        if planned.is_empty() {
            return Ok(sessions);
        }

        let mut out =
            Vec::with_capacity(sessions.len() + if fill_empty { planned.len() } else { 0 });
        let mut covered_by_work: Vec<(DateTime<Utc>, DateTime<Utc>)> = Vec::new();
        for s in sessions {
            if s.is_idle() {
                out.push(s);
                continue;
            }
            let mut cursor = s.started_at;
            for (ps, pe, proj) in &planned {
                if *pe <= cursor {
                    continue;
                }
                if *ps >= s.ended_at {
                    break;
                }
                if *ps > cursor {
                    let mut before = s.clone();
                    before.started_at = cursor;
                    before.ended_at = *ps;
                    out.push(before);
                }
                let a = cursor.max(*ps);
                let b = s.ended_at.min(*pe);
                if b > a {
                    let mut ov = s.clone();
                    ov.started_at = a;
                    ov.ended_at = b;
                    ov.project_id = Some(proj.clone());
                    out.push(ov);
                    if fill_empty {
                        covered_by_work.push((a, b));
                    }
                }
                cursor = b;
                if cursor >= s.ended_at {
                    break;
                }
            }
            if cursor < s.ended_at {
                let mut tail = s.clone();
                tail.started_at = cursor;
                out.push(tail);
            }
        }

        if fill_empty {
            covered_by_work.sort_by_key(|(a, _)| *a);
            let mut merged: Vec<(DateTime<Utc>, DateTime<Utc>)> = Vec::new();
            for (a, b) in covered_by_work {
                if let Some(last) = merged.last_mut()
                    && a <= last.1
                {
                    last.1 = last.1.max(b);
                } else {
                    merged.push((a, b));
                }
            }
            for (ps, pe, proj) in planned {
                if proj == crate::classify::NO_PROJECT {
                    continue;
                }
                let mut cur = ps;
                for (ca, cb) in &merged {
                    if *cb <= cur {
                        continue;
                    }
                    if *ca >= pe {
                        break;
                    }
                    if *ca > cur {
                        out.push(synthetic_plan_session(cur, *ca, &proj));
                    }
                    cur = cur.max(*cb);
                    if cur >= pe {
                        break;
                    }
                }
                if cur < pe {
                    out.push(synthetic_plan_session(cur, pe, &proj));
                }
            }
            out.sort_by_key(|s| s.started_at);
        }

        Ok(out)
    }

    /// `[from, to)` aralığındaki çalışma ritmi (7×24 ısı haritası) ve proje parçalanma raporu.
    pub fn rhythm(
        &self,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
    ) -> Result<crate::rhythm::RhythmReport> {
        let sessions =
            self.overlay_plan_blocks(self.merged_sessions_between(from, to)?, from, to, false)?;
        let classifier = Classifier::new(&self.tags()?, &self.rules()?);
        Ok(crate::rhythm::build(&sessions, &classifier, from, to))
    }

    /// `[from, to)` aralığında başlığında ya da uygulama adında `query` geçen süre.
    pub fn search(
        &self,
        query: &str,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
        day_starts: &[DateTime<Utc>],
    ) -> Result<crate::search::SearchResult> {
        let sessions = self.merged_sessions_between(from, to)?;
        Ok(crate::search::search(
            &sessions, query, from, to, day_starts,
        ))
    }

    /// Aramayla eşleşen oturumların CSV dökümü; oturumlar aralığa kırpılır.
    pub fn export_search_csv(
        &self,
        query: &str,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
    ) -> Result<String> {
        let needle = crate::search::fold(query.trim());
        let sessions: Vec<Session> = self
            .merged_sessions_between(from, to)?
            .into_iter()
            .filter(|s| !needle.is_empty() && crate::search::matches(s, &needle))
            .map(|mut s| {
                s.started_at = s.started_at.max(from);
                s.ended_at = s.ended_at.min(to);
                s
            })
            .filter(|s| s.ended_at > s.started_at)
            .collect();
        let tags = self.tags()?;
        let classifier = Classifier::new(&tags, &self.rules()?);
        Ok(crate::export::sessions_csv(&sessions, &tags, &classifier))
    }

    /// `[from, to)` aralığında projenin profili; `day_starts` yerel gün sınırları,
    /// `utc_offset` bir anın yerel saat farkı (saniye).
    pub fn project_stats(
        &self,
        project: &str,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
        day_starts: &[DateTime<Utc>],
        utc_offset: impl Fn(DateTime<Utc>) -> i32,
    ) -> Result<crate::project_stats::ProjectStats> {
        let sessions =
            self.overlay_plan_blocks(self.merged_sessions_between(from, to)?, from, to, false)?;
        let classifier = Classifier::new(&self.tags()?, &self.rules()?);
        Ok(crate::project_stats::build(
            &sessions,
            &classifier,
            project,
            from,
            to,
            day_starts,
            utc_offset,
        ))
    }

    /// Ardışık dönemlerde proje ve kategori süreleri; `bounds` dönem sınırları (n + 1 öğe).
    pub fn trends(&self, bounds: &[DateTime<Utc>]) -> Result<crate::trends::Trends> {
        let (Some(first), Some(last)) = (bounds.first(), bounds.last()) else {
            return Ok(Default::default());
        };
        let sessions = self.overlay_plan_blocks(
            self.merged_sessions_between(*first, *last)?,
            *first,
            *last,
            false,
        )?;
        let classifier = Classifier::new(&self.tags()?, &self.rules()?);
        Ok(crate::trends::trends(&sessions, &classifier, bounds))
    }

    /// Tüm çalışma oturumlarının CSV dökümü (atanmamış boşta kayıtları hariç, cihazlar birleştirilmiş).
    pub fn export_csv(&self) -> Result<String> {
        let mut sessions =
            self.merged_sessions_between(DateTime::<Utc>::MIN_UTC, DateTime::<Utc>::MAX_UTC)?;
        sessions.retain(Session::counts_as_work);
        let sessions = self.overlay_plan_blocks(
            sessions,
            DateTime::<Utc>::UNIX_EPOCH,
            Utc::now() + chrono::Duration::days(366),
            false,
        )?;
        let tags = self.tags()?;
        let classifier = Classifier::new(&tags, &self.rules()?);
        Ok(crate::export::sessions_csv(&sessions, &tags, &classifier))
    }

    /// `[from, to)` raporu; `day_starts` yerel gün sınırlarıdır.
    pub fn report(
        &self,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
        day_starts: &[DateTime<Utc>],
        with_timeline: bool,
    ) -> Result<Report> {
        self.report_for_device(from, to, day_starts, with_timeline, None)
    }

    /// Birleştirilmiş oturumlardan rapor. Projesi bir zaman çizelgesine bağlı bloğun oraya
    /// gönderilip gönderilmediği de yazılır ([`crate::blocks::WorkBlock::sent`]).
    pub(super) fn build_report(
        &self,
        sessions: &[Session],
        from: DateTime<Utc>,
        to: DateTime<Utc>,
        day_starts: &[DateTime<Utc>],
        with_timeline: bool,
    ) -> Result<Report> {
        let tags = self.tags()?;
        let classifier = Classifier::new(&tags, &self.rules()?);
        let sessions = self.overlay_plan_blocks(sessions.to_vec(), from, to, false)?;
        let mut report = report::build(
            &sessions,
            &tags,
            &classifier,
            from,
            to,
            day_starts,
            with_timeline,
        );
        if !report.work.blocks.is_empty() {
            let config = self.timesheet_config()?;
            let sent = self.timesheet_sent(from, to)?;
            // Plan günlerinde çizelgeye yalnızca onaylı plan blokları gider (docs/gun-plani.md
            // kural 6): ham kaydın blokları "gönderilmedi" diye işaretlenmez.
            let plan_since = super::plan_since();
            for b in &mut report.work.blocks {
                if b.start < plan_since
                    && b.project_id
                        .as_deref()
                        .is_some_and(|p| config.timesheet_of(p).is_some())
                {
                    b.sent = Some(sent.block(b.start, b.end));
                }
            }
        }
        Ok(report)
    }

    /// Kategori başına toplam süre (saniye); kategorisiz süre dahil edilmez.
    pub fn category_totals(
        &self,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
    ) -> Result<std::collections::HashMap<String, i64>> {
        self.tag_totals(from, to, false, |c| c.category)
    }

    /// Proje başına toplam süre (saniye); projesiz süre dahil edilmez.
    pub fn project_totals(
        &self,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
    ) -> Result<std::collections::HashMap<String, i64>> {
        self.tag_totals(from, to, true, |c| c.project)
    }

    fn tag_totals(
        &self,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
        use_plan: bool,
        pick: fn(crate::classify::Classification) -> Option<String>,
    ) -> Result<std::collections::HashMap<String, i64>> {
        let mut out = self.tag_totals_ms(from, to, use_plan, pick)?;
        out.values_mut().for_each(|v| *v /= 1000);
        Ok(out)
    }

    /// [`Self::tag_totals`], milisaniye: oturum başına kırpılmaz, en sonda saniyeye çevrilir.
    fn tag_totals_ms(
        &self,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
        use_plan: bool,
        pick: fn(crate::classify::Classification) -> Option<String>,
    ) -> Result<HashMap<String, i64>> {
        let classifier = Classifier::new(&self.tags()?, &self.rules()?);
        let raw = self.merged_sessions_between(from, to)?;
        let sessions = if use_plan {
            self.overlay_plan_blocks(raw, from, to, true)?
        } else {
            raw
        };
        let mut out: HashMap<String, i64> = HashMap::new();
        for s in sessions {
            let ms = (s.ended_at.min(to) - s.started_at.max(from)).num_milliseconds();
            if let (Some(id), true) = (pick(classifier.classify(&s)), ms > 0) {
                *out.entry(id).or_default() += ms;
            }
        }
        Ok(out)
    }

    /// Projelerin bugüne (`now`) kadarki tüm süresi (sözleşme bütçeleri için), saniye.
    ///
    /// Tüm geçmişi toplamak geçmiş büyüdükçe uzar ve bu sırada depo kilitli kalır (takip,
    /// menü çubuğu ve arayüz bekler). Bu yüzden iki günden eski kısmın toplamı saklanır ve
    /// yalnızca o kısma dokunan bir değişiklikte (eski oturuma atama, silme, eşitlemeyle
    /// gelen satır, kural ya da proje değişikliği) yeniden hesaplanır; son iki gün her
    /// seferinde toplanır. Aralıklar kesişen oturumları tam aldığı ve cihaz birleştirmesi
    /// aralıktan bağımsız olduğu için iki parçanın toplamı tek seferde toplamaya eşittir.
    pub fn project_totals_all_time(&self, now: DateTime<Utc>) -> Result<HashMap<String, i64>> {
        let pick: fn(crate::classify::Classification) -> Option<String> = |c| c.project;
        let cutoff = (now - chrono::Duration::days(2))
            .date_naive()
            .and_hms_opt(0, 0, 0)
            .map_or(now, |t| t.and_utc());
        let fingerprint = self.history_fingerprint(cutoff)?;
        let cached = self
            .totals_cache
            .borrow()
            .as_ref()
            .filter(|c| c.cutoff == cutoff && c.fingerprint == fingerprint)
            .map(|c| c.totals_ms.clone());
        let mut out = match cached {
            Some(totals) => totals,
            None => {
                let totals = self.tag_totals_ms(DateTime::<Utc>::UNIX_EPOCH, cutoff, true, pick)?;
                *self.totals_cache.borrow_mut() = Some(TotalsCache {
                    cutoff,
                    fingerprint,
                    totals_ms: totals.clone(),
                });
                totals
            }
        };
        for (id, ms) in self.tag_totals_ms(cutoff, now, true, pick)? {
            *out.entry(id).or_default() += ms;
        }
        out.values_mut().for_each(|v| *v /= 1000);
        Ok(out)
    }

    /// Belirli bir zaman aralığındaki (`from`..`now`) proje bazlı toplam süreler (saniye).
    pub fn project_totals_since(
        &self,
        from: DateTime<Utc>,
        now: DateTime<Utc>,
    ) -> Result<HashMap<String, i64>> {
        let pick: fn(crate::classify::Classification) -> Option<String> = |c| c.project;
        let mut out = self.tag_totals_ms(from, now, true, pick)?;
        out.values_mut().for_each(|v| *v /= 1000);
        Ok(out)
    }

    /// Seçilen yılın 12 ayı (0 = Ocak .. 11 = Aralık) için proje bazlı toplam süreler (saniye).
    pub fn monthly_project_totals(&self, year: i32) -> Result<Vec<HashMap<String, i64>>> {
        use chrono::{Datelike, Local, NaiveDate};

        let mut month_bounds: Vec<(DateTime<Utc>, DateTime<Utc>)> = Vec::with_capacity(12);
        for m in 1..=12u32 {
            let Some(start_date) = NaiveDate::from_ymd_opt(year, m, 1) else {
                return Ok(vec![HashMap::new(); 12]);
            };
            let (ny, nm) = if m == 12 {
                (year + 1, 1)
            } else {
                (year, m + 1)
            };
            let Some(end_date) = NaiveDate::from_ymd_opt(ny, nm, 1) else {
                return Ok(vec![HashMap::new(); 12]);
            };
            month_bounds.push((
                crate::local_midnight_utc(start_date),
                crate::local_midnight_utc(end_date),
            ));
        }

        let year_start = month_bounds[0].0;
        let year_end = month_bounds[11].1;
        let classifier = Classifier::new(&self.tags()?, &self.rules()?);
        let mut months_ms: Vec<HashMap<String, i64>> = vec![HashMap::new(); 12];

        let sessions = self.overlay_plan_blocks(
            self.merged_sessions_between(year_start, year_end)?,
            year_start,
            year_end,
            true,
        )?;
        for s in sessions {
            let Some(pid) = classifier.classify(&s).project else {
                continue;
            };
            let s_start = s.started_at.max(year_start);
            let s_end = s.ended_at.min(year_end);
            if s_end <= s_start {
                continue;
            }
            let first_m = s_start.with_timezone(&Local).month0() as usize;
            let last_m = (s_end - chrono::Duration::milliseconds(1))
                .with_timezone(&Local)
                .month0() as usize;
            for m in first_m..=last_m.min(11) {
                let (m_start, m_end) = month_bounds[m];
                let ms = (s_end.min(m_end) - s_start.max(m_start)).num_milliseconds();
                if ms > 0 {
                    *months_ms[m].entry(pid.clone()).or_default() += ms;
                }
            }
        }

        for map in &mut months_ms {
            map.values_mut().for_each(|v| *v /= 1000);
        }
        Ok(months_ms)
    }

    /// Seçilen yıldaki ilk takip oturumunun yerel tarihi (`YYYY-MM-DD`); yoksa `None`.
    pub fn earliest_session_date_in_year(&self, year: i32) -> Result<Option<String>> {
        use chrono::{Local, NaiveDate};
        let Some(start_date) = NaiveDate::from_ymd_opt(year, 1, 1) else {
            return Ok(None);
        };
        let Some(end_date) = NaiveDate::from_ymd_opt(year + 1, 1, 1) else {
            return Ok(None);
        };
        let start = crate::local_midnight_utc(start_date);
        let end = crate::local_midnight_utc(end_date);
        let ts: Option<i64> = self
            .conn
            .query_row(
                "SELECT MIN(started_at) FROM sessions WHERE deleted_at IS NULL AND started_at >= ?1 AND started_at < ?2 AND app_id != ?3",
                params![
                    start.timestamp_millis(),
                    end.timestamp_millis(),
                    IDLE_APP_ID,
                ],
                |r| r.get(0),
            )
            .ok()
            .flatten();
        Ok(ts
            .and_then(DateTime::<Utc>::from_timestamp_millis)
            .map(|dt| dt.with_timezone(&Local).format("%Y-%m-%d").to_string()))
    }

    /// `cutoff`'tan önce başlayan oturumlar ve sınıflandırmayı belirleyen etiket ve kurallar
    /// değişince değişen özet. Her satır değişikliği `updated_at`'i değiştirir; toplamlar
    /// taşmasın diye zaman damgaları bir asal sayıya göre kalanla toplanır.
    fn history_fingerprint(&self, cutoff: DateTime<Utc>) -> Result<Vec<i64>> {
        const P: i64 = 2_147_483_647;
        let mut out = Vec::with_capacity(13);
        let row =
            |sql: &str, n: usize, p: &[&dyn rusqlite::ToSql], out: &mut Vec<i64>| -> Result<()> {
                self.conn.query_row(sql, p, |r| {
                    for i in 0..n {
                        out.push(r.get::<_, Option<i64>>(i)?.unwrap_or(0));
                    }
                    Ok(())
                })?;
                Ok(())
            };
        row(
            "SELECT COUNT(*), MAX(updated_at), SUM(updated_at % ?2), SUM(ended_at % ?2),
                    SUM(COALESCE(state_at, 0) % ?2), SUM(COALESCE(deleted_at, 0) % ?2)
             FROM sessions WHERE started_at < ?1",
            6,
            &[&cutoff.timestamp_millis(), &P],
            &mut out,
        )?;
        row(
            "SELECT COUNT(*), SUM(updated_at % ?1), SUM(COALESCE(deleted_at, 0) % ?1),
                    SUM(COALESCE(archived_at, 0) % ?1)
             FROM tags",
            4,
            &[&P],
            &mut out,
        )?;
        row(
            "SELECT COUNT(*), SUM(updated_at % ?1), SUM(COALESCE(deleted_at, 0) % ?1) FROM rules",
            3,
            &[&P],
            &mut out,
        )?;
        row(
            "SELECT COUNT(*), MAX(updated_at), SUM(updated_at % ?2), SUM(COALESCE(deleted_at, 0) % ?2)
             FROM plan_blocks WHERE started_at < ?1",
            4,
            &[&cutoff.timestamp_millis(), &P],
            &mut out,
        )?;
        Ok(out)
    }

    /// Son kullanılan uygulamalar (kural ve gizlilik seçicileri için), en yeni önce; ad en
    /// son kullanıldığı haliyle. Süre hesaplanmaz (`seconds` 0): tüm geçmişi toplamak her
    /// sayfa açılışında tabloyu tarardı. Uygulamalar (app_id, ended_at) indeksinde atlayarak
    /// bulunur ("loose index scan"): uygulama başına bir arama.
    pub fn known_apps(&self, limit: usize) -> Result<Vec<UsageTotal>> {
        let mut stmt = self.conn.prepare(
            "WITH RECURSIVE ids(id) AS (
                 SELECT MIN(app_id) FROM sessions
                 UNION ALL
                 SELECT (SELECT MIN(app_id) FROM sessions WHERE app_id > ids.id)
                 FROM ids WHERE ids.id IS NOT NULL
             ), latest(r) AS (
                 SELECT (SELECT rowid FROM sessions
                         WHERE app_id = ids.id AND deleted_at IS NULL
                         ORDER BY ended_at DESC LIMIT 1)
                 FROM ids WHERE ids.id IS NOT NULL
             )
             SELECT s.app_id, s.app_name, 0
             FROM latest JOIN sessions s ON s.rowid = latest.r
             WHERE s.app_id != ?2
             ORDER BY s.ended_at DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit as i64, IDLE_APP_ID], |r| {
            Ok(UsageTotal {
                key: r.get(0)?,
                label: r.get(1)?,
                seconds: r.get(2)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Bir uygulamanın pencere başlıklarına göre süre dağılımı (cihazlar arası çakışmalar
    /// [`Self::app_totals`] gibi bir kez sayılır).
    pub fn title_totals(
        &self,
        app_id: &str,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
    ) -> Result<Vec<UsageTotal>> {
        self.totals(from, to, |s| {
            (s.app_id == app_id).then_some((&s.title, &s.title))
        })
    }

    /// `key` ile gruplanmış toplam süre. Bilgisayarlar arası çakışmalar bir kez sayılır ve
    /// süreler milisaniye olarak toplanıp en sonda saniyeye çevrilir (oturum başına kırpılmaz).
    pub(super) fn totals(
        &self,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
        key: impl Fn(&Session) -> Option<(&String, &String)>,
    ) -> Result<Vec<UsageTotal>> {
        let sessions = self.merged_sessions_between(from, to)?;
        // anahtar → (en son görülen ad, milisaniye)
        let mut sums: HashMap<&String, (&String, i64)> = HashMap::new();
        for s in &sessions {
            let Some((k, label)) = key(s) else { continue };
            let ms = (s.ended_at.min(to) - s.started_at.max(from)).num_milliseconds();
            if ms <= 0 {
                continue;
            }
            let entry = sums.entry(k).or_insert((label, 0));
            entry.0 = label;
            entry.1 += ms;
        }
        let mut out: Vec<UsageTotal> = sums
            .into_iter()
            .map(|(k, (label, ms))| UsageTotal {
                key: k.clone(),
                label: label.clone(),
                seconds: ms / 1000,
            })
            .collect();
        out.sort_by(|a, b| {
            b.seconds
                .cmp(&a.seconds)
                .then_with(|| a.label.cmp(&b.label))
        });
        Ok(out)
    }
}

/// Ham oturumu olmayan plan bloğu dilimi için yalnızca proje toplamına girecek yapay oturum.
fn synthetic_plan_session(
    started_at: DateTime<Utc>,
    ended_at: DateTime<Utc>,
    project_id: &str,
) -> Session {
    Session {
        id: uuid::Uuid::nil(),
        app_id: String::new(),
        app_name: String::new(),
        title: String::new(),
        url: None,
        domain: None,
        started_at,
        ended_at,
        category_id: None,
        project_id: Some(project_id.to_string()),
        block_from: None,
        passive: false,
    }
}
