//! Gün planı: kullanıcının onayladığı zaman blokları.
//!
//! Takvimin eski blokları ([`crate::blocks`]) her açılışta ham oturumlardan yeniden hesaplanır;
//! bir bloğu küçültmek oturumlara "burada yeni blok başlasın" işareti yazar ve sonuç kaç parçaya
//! bölüneceği belli olmayan yeni bir hesaptır. Plan blokları ise saklanan kayıtlardır (Timely'nin
//! girişleri, ManicTime'ın etiketleri gibi): yalnızca kullanıcı değiştirince değişir, kenarı
//! sürüklenince yalnızca kenarı oynar. Ham oturumlar kanıt olarak kalır.
//!
//! Arayüz bir günün bloklarını bütün olarak kaydeder ([`Store::replace_plan`]); önceki hali
//! döner ki değişiklik geri alınabilsin. Silme yumuşaktır; bloklar eşitlenir (`sync::TABLES`, supabase/migrations/0018).
//!
//! Plan ham kayda ve başka hiçbir veriye yazmaz; 1 Kasım 2026'dan itibaren zaman çizelgesinin
//! satırları doğrudan onaylı bloklardır ([`crate::timesheet::plan_pieces`], docs/gun-plani.md).

use chrono::{DateTime, Utc};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{Result, Store, StoreError, from_ms, ms};

/// Gün planının uygulandığı ilk an (1 Kasım 2026, yerel gece yarısı). Öncesindeki günler eski
/// blok görünümünde kalır: süreleri gün planıyla değişmez, plan kaydedilmez, varsa eski plan
/// blokları zaman çizelgesini etkilemez.
pub fn plan_since() -> DateTime<Utc> {
    let date = chrono::NaiveDate::from_ymd_opt(2026, 11, 1).expect("2026-11-01 geçerli tarih");
    crate::local_midnight_utc(date)
}

/// Plan bloğu: `[start, end)` aralığı, projesi (yoksa projesiz) ve notu.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanBlock {
    /// Boş verilirse kaydederken yeni kimlik alır.
    #[serde(default)]
    pub id: String,
    pub start: DateTime<Utc>,
    pub end: DateTime<Utc>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub note: String,
}

/// Geçmişte onaylanan bir bloğun içindeki pencere: öğrenen öneri modelinin örneği
/// (docs/gun-plani.md kural 3a). Hangi uygulama ve başlık hangi projeye ve ada gitti.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanExample {
    pub app_name: String,
    pub title: String,
    pub project_id: String,
    pub note: String,
    pub seconds: i64,
}

impl Store {
    /// `[from, to)`'daki projeli onaylı blokların içindeki pencereler, (uygulama, başlık, proje,
    /// ad) başına toplam süreyle. Bilgisayarda kalır; öneri modeli bundan öğrenir.
    pub fn plan_examples(
        &self,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
    ) -> Result<Vec<PlanExample>> {
        let mut out: std::collections::HashMap<(String, String, String, String), i64> =
            std::collections::HashMap::new();
        for b in self.plan_between_non_overlapping(from, to)? {
            let Some(project) = b.project_id.filter(|p| p != crate::classify::NO_PROJECT) else {
                continue;
            };
            for s in self.merged_sessions_between(b.start, b.end)? {
                let dur_ms = (s.ended_at.min(b.end) - s.started_at.max(b.start)).num_milliseconds();
                if dur_ms <= 0 || !s.counts_as_work() {
                    continue;
                }
                let title = crate::timesheet::clean_title(&s.title, &s.app_name);
                *out.entry((
                    s.app_name.clone(),
                    title,
                    project.clone(),
                    b.note.trim().to_string(),
                ))
                .or_default() += dur_ms;
            }
        }
        let mut list: Vec<PlanExample> = out
            .into_iter()
            .filter_map(|((app_name, title, project_id, note), total_ms)| {
                let seconds = total_ms / 1000;
                (seconds > 0).then_some(PlanExample {
                    app_name,
                    title,
                    project_id,
                    note,
                    seconds,
                })
            })
            .collect();
        list.sort_by(|a, b| b.seconds.cmp(&a.seconds).then(a.title.cmp(&b.title)));
        Ok(list)
    }

    /// `[from, to)` ile kesişen plan blokları, başlangıca göre sıralı.
    pub fn plan_between(&self, from: DateTime<Utc>, to: DateTime<Utc>) -> Result<Vec<PlanBlock>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, started_at, ended_at, project_id, note FROM plan_blocks
             WHERE deleted_at IS NULL AND started_at < ?2 AND ended_at > ?1
             ORDER BY started_at, id",
        )?;
        let rows = stmt.query_map(params![ms(from), ms(to)], |r| {
            Ok(PlanBlock {
                id: r.get(0)?,
                start: from_ms(r.get(1)?),
                end: from_ms(r.get(2)?),
                project_id: r.get(3)?,
                note: r.get(4)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// `[from, to)` ile kesişen plan blokları, çakışmalar temizlenmiş (daha yeni `updated_at`
    /// kazanır) ve `[from, to)` içine kırpılmış, başlangıca göre sıralı. Çizelge, menü çubuğu
    /// toplamı ve öneri örnekleri çakışan eski/eşitlenmiş blokları çift saymamak için bunu kullanır.
    pub fn plan_between_non_overlapping(
        &self,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
    ) -> Result<Vec<PlanBlock>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, started_at, ended_at, project_id, note, updated_at FROM plan_blocks
             WHERE deleted_at IS NULL AND started_at < ?2 AND ended_at > ?1
             ORDER BY updated_at ASC, id ASC",
        )?;
        let rows: Vec<PlanBlock> = stmt
            .query_map(params![ms(from), ms(to)], |r| {
                let s = from_ms(r.get(1)?).max(from);
                let e = from_ms(r.get(2)?).min(to);
                Ok(PlanBlock {
                    id: r.get(0)?,
                    start: s,
                    end: e,
                    project_id: r.get(3)?,
                    note: r.get(4)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?
            .into_iter()
            .filter(|b| b.end > b.start)
            .collect();

        // Son güncellenen blok (sondaki) önceki çakışan blokları keser.
        let mut out: Vec<PlanBlock> = Vec::with_capacity(rows.len());
        for (i, b) in rows.iter().enumerate() {
            let mut pieces = vec![(b.start, b.end)];
            for newer in &rows[i + 1..] {
                pieces = pieces
                    .into_iter()
                    .flat_map(|(a, z)| {
                        if newer.end <= a || newer.start >= z {
                            vec![(a, z)]
                        } else {
                            [(a, newer.start), (newer.end, z)]
                                .into_iter()
                                .filter(|(x, y)| y > x)
                                .collect()
                        }
                    })
                    .collect();
                if pieces.is_empty() {
                    break;
                }
            }
            for (a, z) in pieces {
                out.push(PlanBlock {
                    start: a,
                    end: z,
                    ..b.clone()
                });
            }
        }
        out.sort_by(|a, b| a.start.cmp(&b.start).then(a.id.cmp(&b.id)));
        Ok(out)
    }

    /// `[from, to)`'daki plan bloklarını `blocks` yapar: listede olmayanlar silinir, kimliği
    /// olanlar güncellenir (silinmişse geri gelir), kimliksizler eklenir. Bloklar aralığın
    /// içinde olmalı ve üst üste binmemeli. Önceki bloklar döner (geri almak için aynı işlevle
    /// yeniden kaydedilir).
    pub fn replace_plan(
        &self,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
        blocks: &[PlanBlock],
    ) -> Result<Vec<PlanBlock>> {
        let mut sorted: Vec<&PlanBlock> = blocks.iter().collect();
        sorted.sort_by_key(|b| b.start);
        for b in &sorted {
            if b.end <= b.start {
                return Err(StoreError::Invalid(
                    "bloğun bitişi başlangıcından sonra olmalı".into(),
                ));
            }
            if b.start < from || b.end > to {
                return Err(StoreError::Invalid("blok günün dışına taşıyor".into()));
            }
        }
        if sorted.windows(2).any(|w| w[1].start < w[0].end) {
            return Err(StoreError::Invalid("bloklar üst üste biniyor".into()));
        }
        for id in sorted.iter().filter_map(|b| b.project_id.as_deref()) {
            if id != crate::classify::NO_PROJECT {
                self.require_tag(id, crate::classify::TagKind::Project)?;
            }
        }

        let previous = self.plan_between(from, to)?;
        let now = ms(Utc::now());
        let tx = self.savepoint()?;
        for old in &previous {
            let kept = sorted.iter().any(|b| b.id == old.id);
            let before = old.start < from;
            let after = old.end > to;
            if !kept {
                // Gece yarısını aşan (ör. başka saat diliminden eşitlenmiş) bloğun komşu gündeki
                // kuyruklarını silmek yerine koru.
                if before || after {
                    if before && after {
                        self.conn.execute(
                            "UPDATE plan_blocks SET ended_at = ?2, updated_at = MAX(?3, updated_at + 1)
                             WHERE id = ?1",
                            params![old.id, ms(from), now],
                        )?;
                        self.conn.execute(
                            "INSERT INTO plan_blocks (id, started_at, ended_at, project_id, note, updated_at)
                             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                            params![
                                Uuid::new_v4().to_string(),
                                ms(to),
                                ms(old.end),
                                old.project_id,
                                old.note,
                                now
                            ],
                        )?;
                    } else if before {
                        self.conn.execute(
                            "UPDATE plan_blocks SET ended_at = ?2, updated_at = MAX(?3, updated_at + 1)
                             WHERE id = ?1",
                            params![old.id, ms(from), now],
                        )?;
                    } else {
                        self.conn.execute(
                            "UPDATE plan_blocks SET started_at = ?2, updated_at = MAX(?3, updated_at + 1)
                             WHERE id = ?1",
                            params![old.id, ms(to), now],
                        )?;
                    }
                } else {
                    self.conn.execute(
                        "UPDATE plan_blocks SET deleted_at = ?2, updated_at = MAX(?2, updated_at + 1)
                         WHERE id = ?1",
                        params![old.id, now],
                    )?;
                }
            } else if before || after {
                // Aynı kimlikle gün içi düzenlenirken komşu gündeki kuyrukları ayrı satır olarak koru.
                if before {
                    self.conn.execute(
                        "INSERT INTO plan_blocks (id, started_at, ended_at, project_id, note, updated_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                        params![
                            Uuid::new_v4().to_string(),
                            ms(old.start),
                            ms(from),
                            old.project_id,
                            old.note,
                            now
                        ],
                    )?;
                }
                if after {
                    self.conn.execute(
                        "INSERT INTO plan_blocks (id, started_at, ended_at, project_id, note, updated_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                        params![
                            Uuid::new_v4().to_string(),
                            ms(to),
                            ms(old.end),
                            old.project_id,
                            old.note,
                            now
                        ],
                    )?;
                }
            }
        }
        for b in sorted {
            let id = if b.id.is_empty() {
                Uuid::new_v4().to_string()
            } else {
                b.id.clone()
            };
            let unchanged = previous.iter().any(|old| {
                old.id == id
                    && old.start == b.start
                    && old.end == b.end
                    && old.project_id == b.project_id
                    && old.note == b.note
            });
            if unchanged {
                continue;
            }
            self.conn.execute(
                "INSERT INTO plan_blocks (id, started_at, ended_at, project_id, note, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT (id) DO UPDATE SET
                     started_at = excluded.started_at, ended_at = excluded.ended_at,
                     project_id = excluded.project_id, note = excluded.note, deleted_at = NULL,
                     updated_at = MAX(excluded.updated_at, plan_blocks.updated_at + 1)",
                params![id, ms(b.start), ms(b.end), b.project_id, b.note, now],
            )?;
            // Yeni eklenen ya da değiştirilen onaylı blok, daha önce silinmiş bir çizelge
            // satırının aralığına denk geliyorsa zaman çizelgesinde tekrar görünmelidir.
            if let Some(project) = b
                .project_id
                .as_deref()
                .filter(|p| *p != crate::classify::NO_PROJECT)
            {
                self.forget_dismissed(project, b.start, b.end)?;
            }
        }
        tx.commit()?;
        // Geri alma `replace_plan(from, to, &previous)` ile çağrıldığında aralık dışına taşmasın
        // ve eski/eşitlenmiş çakışan bloklar yüzünden geri alma reddedilmesin.
        let mut clipped_previous: Vec<PlanBlock> = Vec::new();
        for mut b in previous {
            b.start = b.start.max(from);
            b.end = b.end.min(to);
            if let Some(prev) = clipped_previous.last()
                && b.start < prev.end
            {
                b.start = prev.end;
            }
            if b.end > b.start {
                clipped_previous.push(b);
            }
        }
        Ok(clipped_previous)
    }

    /// Yalnızca projesiz (`project_id IS NULL`) seçili plan bloklarını ilgili projeye atar.
    /// Günün öteki bloklarının zaman aralıklarına dokunmadığı için eski çakışan bloklar varsa
    /// bile "bloklar üst üste biniyor" hatasına takılmadan güvenle çalışır.
    pub fn assign_plan_blocks_project(
        &self,
        block_ids: &[String],
        project_id: &str,
    ) -> Result<usize> {
        Ok(self
            .assign_plan_blocks_project_tracked(block_ids, project_id)?
            .len())
    }

    /// [`Self::assign_plan_blocks_project`] ile aynı; geri alma kaydı için gerçekten atanan
    /// blokların `(id, start, end)` bilgilerini döndürür.
    #[allow(clippy::type_complexity)]
    pub fn assign_plan_blocks_project_tracked(
        &self,
        block_ids: &[String],
        project_id: &str,
    ) -> Result<Vec<(String, DateTime<Utc>, DateTime<Utc>)>> {
        if block_ids.is_empty() {
            return Ok(Vec::new());
        }
        self.require_tag(project_id, crate::classify::TagKind::Project)?;
        let now = ms(Utc::now());
        let tx = self.savepoint()?;
        let mut moved = Vec::new();
        for id in block_ids {
            let span: Option<(i64, i64)> = match self.conn.query_row(
                "SELECT started_at, ended_at FROM plan_blocks
                 WHERE id = ?1 AND deleted_at IS NULL AND project_id IS NULL",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            ) {
                Ok(v) => Some(v),
                Err(rusqlite::Error::QueryReturnedNoRows) => None,
                Err(e) => return Err(e.into()),
            };
            let Some((start_ms, end_ms)) = span else {
                continue;
            };
            let n = self.conn.execute(
                "UPDATE plan_blocks
                 SET project_id = ?2, updated_at = MAX(?3, updated_at + 1)
                 WHERE id = ?1 AND deleted_at IS NULL AND project_id IS NULL",
                params![id, project_id, now],
            )?;
            if n > 0 {
                let s = from_ms(start_ms);
                let e = from_ms(end_ms);
                self.forget_dismissed(project_id, s, e)?;
                moved.push((id.clone(), s, e));
            }
        }
        tx.commit()?;
        Ok(moved)
    }

    /// Geri alma için seçili plan bloklarını yeniden projesiz (`project_id = NULL`) yapar.
    pub fn clear_plan_blocks_project(&self, block_ids: &[String]) -> Result<()> {
        if block_ids.is_empty() {
            return Ok(());
        }
        let now = ms(Utc::now());
        let tx = self.savepoint()?;
        for id in block_ids {
            self.conn.execute(
                "UPDATE plan_blocks
                 SET project_id = NULL, updated_at = MAX(?2, updated_at + 1)
                 WHERE id = ?1 AND deleted_at IS NULL",
                params![id, now],
            )?;
        }
        tx.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{Duration, TimeZone};

    fn t(min: i64) -> DateTime<Utc> {
        Utc.timestamp_opt(1_700_000_000, 0).unwrap() + Duration::minutes(min)
    }

    fn block(id: &str, a: i64, b: i64, project: Option<&str>) -> PlanBlock {
        PlanBlock {
            id: id.into(),
            start: t(a),
            end: t(b),
            project_id: project.map(str::to_string),
            note: String::new(),
        }
    }

    #[test]
    fn saves_updates_and_removes_blocks() {
        let store = Store::open_in_memory().unwrap();
        let project = store.accept_project_suggestion("Togg").unwrap();
        let p = Some(project.id.as_str());

        let prev = store
            .replace_plan(
                t(0),
                t(600),
                &[block("", 60, 180, p), block("", 200, 260, None)],
            )
            .unwrap();
        assert!(prev.is_empty());
        let saved = store.plan_between(t(0), t(600)).unwrap();
        assert_eq!(saved.len(), 2);
        assert!(saved.iter().all(|b| !b.id.is_empty()));
        assert_eq!(saved[0].project_id.as_deref(), p);

        // Kenar sürüklenir (kimlik aynı), ikinci blok silinir.
        let mut first = saved[0].clone();
        first.end = t(240);
        let prev = store.replace_plan(t(0), t(600), &[first.clone()]).unwrap();
        assert_eq!(prev, saved);
        assert_eq!(store.plan_between(t(0), t(600)).unwrap(), vec![first]);

        // Geri alma: önceki hal aynı işlevle kaydedilir; silinen blok kimliğiyle geri gelir.
        store.replace_plan(t(0), t(600), &prev).unwrap();
        assert_eq!(store.plan_between(t(0), t(600)).unwrap(), saved);
    }

    #[test]
    fn examples_come_from_confirmed_project_blocks() {
        use crate::model::Session;
        let store = Store::open_in_memory().unwrap();
        let project = store.accept_project_suggestion("Trumore").unwrap();
        let session = |title: &str, a: i64, b: i64| Session {
            id: Uuid::new_v4(),
            app_id: "com.figma.Desktop".into(),
            app_name: "Figma".into(),
            title: title.into(),
            url: None,
            domain: None,
            started_at: t(a),
            ended_at: t(b),
            category_id: None,
            project_id: None,
            block_from: None,
            passive: false,
        };
        store.upsert_session(&session("Onboarding", 0, 60)).unwrap();
        store.upsert_session(&session("Kişisel", 60, 120)).unwrap();
        let p = Some(project.id.as_str());
        let mut named = block("", 0, 60, p);
        named.note = "Onboarding akışı".into();
        store
            .replace_plan(t(0), t(600), &[named, block("", 60, 120, None)])
            .unwrap();
        let ex = store.plan_examples(t(0), t(600)).unwrap();
        assert_eq!(ex.len(), 1);
        assert_eq!(
            (ex[0].title.as_str(), ex[0].note.as_str(), ex[0].seconds),
            ("Onboarding", "Onboarding akışı", 3600)
        );
    }

    #[test]
    fn only_touches_the_given_range() {
        let store = Store::open_in_memory().unwrap();
        store
            .replace_plan(t(0), t(1440), &[block("", 60, 120, None)])
            .unwrap();
        store
            .replace_plan(t(1440), t(2880), &[block("", 1500, 1560, None)])
            .unwrap();
        store.replace_plan(t(0), t(1440), &[]).unwrap();
        let left = store.plan_between(t(0), t(2880)).unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].start, t(1500));
    }

    #[test]
    fn rejects_invalid_blocks() {
        let store = Store::open_in_memory().unwrap();
        let overlap = [block("", 0, 60, None), block("", 30, 90, None)];
        assert!(store.replace_plan(t(0), t(600), &overlap).is_err());
        assert!(
            store
                .replace_plan(t(0), t(600), &[block("", 60, 60, None)])
                .is_err()
        );
        assert!(
            store
                .replace_plan(t(0), t(600), &[block("", 550, 650, None)])
                .is_err()
        );
        assert!(
            store
                .replace_plan(t(0), t(600), &[block("", 0, 60, Some("yok"))])
                .is_err()
        );
        assert!(store.plan_between(t(0), t(600)).unwrap().is_empty());
    }

    #[test]
    fn replace_plan_does_not_bump_updated_at_of_untouched_blocks() {
        let store = Store::open_in_memory().unwrap();
        let project = store.accept_project_suggestion("Togg").unwrap();
        let p = Some(project.id.as_str());
        store
            .replace_plan(
                t(0),
                t(600),
                &[block("", 60, 120, p), block("", 180, 240, p)],
            )
            .unwrap();
        let saved = store.plan_between(t(0), t(600)).unwrap();
        let first_before: i64 = store
            .conn
            .query_row(
                "SELECT updated_at FROM plan_blocks WHERE id = ?1",
                params![saved[0].id],
                |r| r.get(0),
            )
            .unwrap();
        // Yalnızca ikinci bloğun notunu değiştir; birinci bloğun updated_at'i artmamalı.
        let mut second = saved[1].clone();
        second.note = "Toplantı".into();
        store
            .replace_plan(t(0), t(600), &[saved[0].clone(), second])
            .unwrap();
        let first_after: i64 = store
            .conn
            .query_row(
                "SELECT updated_at FROM plan_blocks WHERE id = ?1",
                params![saved[0].id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(first_before, first_after);
    }

    #[test]
    fn assign_plan_blocks_project_works_even_with_legacy_overlaps() {
        let store = Store::open_in_memory().unwrap();
        let project = store.accept_project_suggestion("Trumore").unwrap();
        // Aynı günde üst üste binen eski bloklar olsa bile projesiz blok güvenle atanmalı.
        let now = ms(Utc::now());
        store
            .conn
            .execute(
                "INSERT INTO plan_blocks (id, started_at, ended_at, project_id, note, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    "b-overlap",
                    ms(t(60)),
                    ms(t(180)),
                    project.id.as_str(),
                    "Trumore Onboarding",
                    now
                ],
            )
            .unwrap();
        store
            .conn
            .execute(
                "INSERT INTO plan_blocks (id, started_at, ended_at, project_id, note, updated_at)
                 VALUES (?1, ?2, ?3, NULL, ?4, ?5)",
                params![
                    "b-unassigned",
                    ms(t(120)),
                    ms(t(165)),
                    "Pitchdeck // UEP",
                    now
                ],
            )
            .unwrap();

        let moved = store
            .assign_plan_blocks_project(&["b-unassigned".into()], &project.id)
            .unwrap();
        assert_eq!(moved, 1);

        // Tekrar çağrılınca artık projesiz olmadığı için 0 döner.
        let again = store
            .assign_plan_blocks_project(&["b-unassigned".into()], &project.id)
            .unwrap();
        assert_eq!(again, 0);

        let all = store.plan_between(t(0), t(300)).unwrap();
        let b = all.iter().find(|x| x.id == "b-unassigned").unwrap();
        assert_eq!(b.project_id.as_deref(), Some(project.id.as_str()));
    }

    #[test]
    fn plan_between_non_overlapping_and_midnight_replace_preserve_tails() {
        let store = Store::open_in_memory().unwrap();
        let p1 = store.accept_project_suggestion("Alpha").unwrap();
        let p2 = store.accept_project_suggestion("Beta").unwrap();

        // Çakışan iki blok: daha yeni olan ortak aralığı kazanır, toplam süre şişmez.
        store
            .conn
            .execute(
                "INSERT INTO plan_blocks (id, started_at, ended_at, project_id, note, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params!["old", ms(t(60)), ms(t(180)), p1.id.as_str(), "Old", 1000],
            )
            .unwrap();
        store
            .conn
            .execute(
                "INSERT INTO plan_blocks (id, started_at, ended_at, project_id, note, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params!["new", ms(t(120)), ms(t(240)), p2.id.as_str(), "New", 2000],
            )
            .unwrap();
        let clean = store.plan_between_non_overlapping(t(0), t(300)).unwrap();
        let total_mins: i64 = clean.iter().map(|b| (b.end - b.start).num_minutes()).sum();
        assert_eq!(total_mins, 180);

        // Gece yarısını aşan bloğun ertesi güne taşan kuyruğu bugünü kaydederken silinmemeli.
        let store2 = Store::open_in_memory().unwrap();
        let p = store2.accept_project_suggestion("Night").unwrap();
        store2
            .conn
            .execute(
                "INSERT INTO plan_blocks (id, started_at, ended_at, project_id, note, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    "span",
                    ms(t(1380)),
                    ms(t(1500)),
                    p.id.as_str(),
                    "Gece",
                    1000
                ],
            )
            .unwrap();
        // Bugün [0, 1440) temizlendiğinde ertesi güne [1440, 1500) kuyruğu kalmalı.
        store2.replace_plan(t(0), t(1440), &[]).unwrap();
        let next_day = store2.plan_between(t(1440), t(2880)).unwrap();
        assert_eq!(next_day.len(), 1);
        assert_eq!((next_day[0].start, next_day[0].end), (t(1440), t(1500)));
    }
}
