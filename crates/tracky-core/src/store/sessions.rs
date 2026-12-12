//! Oturumlar: kayıt, aralıkta okuma, atama, silme, takvim bloğunu boyutlandırma ve elle kayıt.

use std::collections::HashMap;

use chrono::{DateTime, Duration, Utc};
use rusqlite::params;
use uuid::Uuid;

use super::{Result, Store, StoreError, UsageTotal, from_ms, ms};
use crate::classify::{Classifier, TagKind};
use crate::model::{IDLE_APP_ID, MANUAL_APP_ID, Session};

/// `[?1, ?2)` ile kesişen oturumlar. Üçüncü koşul sonucu değiştirmez (kesişen her oturum
/// en uzun oturumdan kısadır), yalnızca indeksin alt sınırıdır.
pub(super) const OVERLAPS: &str = "started_at < ?2 AND ended_at > ?1
    AND started_at >= ?1 - (SELECT max_duration FROM session_stats)";

/// Aralık düzenlemesinin yalnızca bazı uygulamalara (ve isteğe bağlı başlıklarına) uygulanması:
/// uygulama çizelgesinde bir uygulamanın çubuğuna tıklanınca aynı dilimdeki öteki uygulamalar
/// değişmesin.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditScope {
    pub app_ids: Vec<String>,
    /// Doluysa yalnızca bu pencere başlıkları.
    pub titles: Option<Vec<String>>,
}

/// `scope`'un SQL parametreleri (JSON dizileri; kapsam yoksa NULL): [`in_scope`] için.
fn scope_params(scope: Option<&EditScope>) -> Result<(Option<String>, Option<String>)> {
    let Some(scope) = scope else {
        return Ok((None, None));
    };
    if scope.app_ids.is_empty() {
        return Err(StoreError::Invalid("uygulama seçilmedi".into()));
    }
    Ok((
        Some(serde_json::to_string(&scope.app_ids)?),
        scope
            .titles
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?,
    ))
}

/// `?n` (uygulamalar) ve `?n+1` (başlıklar) parametreleriyle kapsam koşulu.
fn in_scope(n: usize) -> String {
    format!(
        "(?{n} IS NULL OR app_id IN (SELECT value FROM json_each(?{n})))
         AND (?{m} IS NULL OR title IN (SELECT value FROM json_each(?{m})))",
        m = n + 1
    )
}

impl Store {
    /// Oturumu ekler ya da (devam eden oturumun periyodik kaydında) günceller.
    pub fn upsert_session(&self, s: &Session) -> Result<()> {
        self.conn.execute(
            "INSERT INTO sessions
                (id, device_id, app_id, app_name, title, url, domain, started_at, ended_at, updated_at,
                 passive)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT (id) DO UPDATE SET
                title = excluded.title,
                passive = excluded.passive,
                url = excluded.url,
                domain = excluded.domain,
                -- Süren oturum silindiyse (takvimde blok silme, başka cihaz) takip
                -- sürüyor demektir: kayıt silinme anından itibaren yeniden başlar.
                started_at = CASE WHEN sessions.deleted_at IS NULL THEN sessions.started_at
                    ELSE MAX(sessions.started_at, MIN(sessions.deleted_at, excluded.ended_at)) END,
                deleted_at = NULL,
                state_at = CASE WHEN sessions.deleted_at IS NULL THEN sessions.state_at
                    ELSE MAX(COALESCE(sessions.state_at, 0) + 1, excluded.updated_at) END,
                ended_at = MAX(
                    excluded.ended_at,
                    CASE WHEN sessions.deleted_at IS NULL THEN sessions.started_at
                        ELSE MAX(sessions.started_at, MIN(sessions.deleted_at, excluded.ended_at)) END
                ),
                updated_at = MAX(excluded.updated_at, sessions.updated_at + 1)",
            params![
                s.id.to_string(),
                self.device_id.to_string(),
                s.app_id,
                s.app_name,
                s.title,
                s.url,
                s.domain,
                ms(s.started_at),
                ms(s.ended_at),
                ms(Utc::now()),
                s.passive,
            ],
        )?;
        Ok(())
    }

    /// Toplamlar için: `[from, to)` ile kesişen çalışma oturumları, bilgisayarlar arası
    /// çakışmalar bir kez sayılacak şekilde birleştirilmiş ([`crate::model::merge_devices`]).
    /// Atanmamış boşta kayıtları dahil değildir ([`Session::counts_as_work`]).
    pub fn merged_sessions_between(
        &self,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
    ) -> Result<Vec<Session>> {
        let mut sessions = self.merged_sessions_with_idle_between(from, to)?;
        sessions.retain(Session::counts_as_work);
        Ok(sessions)
    }

    /// Takvim için: [`Self::merged_sessions_between`] gibi, ama boşta kayıtlarıyla.
    pub fn merged_sessions_with_idle_between(
        &self,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
    ) -> Result<Vec<Session>> {
        Ok(crate::model::merge_devices(
            self.sessions_between(from, to)?,
        ))
    }

    /// `[from, to)` ile kesişen oturumlar (ham, cihazlar üst üste binebilir), başlangıca göre sıralı.
    pub fn sessions_between(&self, from: DateTime<Utc>, to: DateTime<Utc>) -> Result<Vec<Session>> {
        Ok(self
            .sessions_with_devices_between(from, to)?
            .into_iter()
            .map(|(s, _)| s)
            .collect())
    }

    /// [`Self::sessions_between`], her oturumun bilgisayarıyla. Aynı anda başlayanlar (iki
    /// bilgisayarda eşitlenmeden bölünen oturumun parçaları) en son düzenlenen sona gelecek
    /// şekilde, kimliğe kadar sıralı: birleştirmede ([`crate::model::merge_devices`]) sonraki
    /// kazanır, her bilgisayar aynısını seçer.
    pub(super) fn sessions_with_devices_between(
        &self,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
    ) -> Result<Vec<(Session, String)>> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT id, app_id, app_name, title, url, domain, started_at, ended_at, category_id,
                    project_id, device_id, block_from, passive
             FROM sessions
             WHERE deleted_at IS NULL AND {OVERLAPS}
             ORDER BY started_at, COALESCE(state_at, 0), updated_at, id"
        ))?;
        let rows = stmt.query_map(params![ms(from), ms(to)], |r| {
            Ok((
                r.get::<_, String>(0)?,
                Session {
                    id: Uuid::nil(),
                    app_id: r.get(1)?,
                    app_name: r.get(2)?,
                    title: r.get(3)?,
                    url: r.get(4)?,
                    domain: r.get(5)?,
                    started_at: from_ms(r.get(6)?),
                    ended_at: from_ms(r.get(7)?),
                    category_id: r.get(8)?,
                    project_id: r.get(9)?,
                    block_from: r.get::<_, Option<i64>>(11)?.map(from_ms),
                    passive: r.get(12)?,
                },
                r.get::<_, String>(10)?,
            ))
        })?;
        rows.map(|row| {
            let (id, mut s, device) = row?;
            s.id = Uuid::parse_str(&id).map_err(|e| StoreError::Invalid(e.to_string()))?;
            Ok((s, device))
        })
        .collect()
    }

    /// Uygulama başına toplam süre; aralık dışına taşan kısımlar kırpılır.
    pub fn app_totals(&self, from: DateTime<Utc>, to: DateTime<Utc>) -> Result<Vec<UsageTotal>> {
        self.totals(from, to, |s| Some((&s.app_id, &s.app_name)))
    }

    /// Domain başına toplam süre (yalnızca URL'si bilinen oturumlar).
    pub fn domain_totals(&self, from: DateTime<Utc>, to: DateTime<Utc>) -> Result<Vec<UsageTotal>> {
        self.totals(from, to, |s| s.domain.as_ref().map(|d| (d, d)))
    }

    /// Oturumu yumuşak siler (örn. boşta kalma sonrası geçersiz kalan kayıt).
    pub fn delete_session(&self, id: &Uuid) -> Result<()> {
        let now = ms(Utc::now());
        self.conn.execute(
            "UPDATE sessions SET deleted_at = ?2, state_at = MAX(COALESCE(state_at, 0) + 1, ?2),
                 updated_at = MAX(?2, updated_at + 1)
             WHERE id = ?1 AND deleted_at IS NULL",
            params![id.to_string(), now],
        )?;
        Ok(())
    }

    /// Kaydedilmiş oturumu `end` anında bitirir (`None`: siler): boşta eşiği dolunca son
    /// girdiden sonraki süre çalışma sayılmaz ([`crate::engine::Cut`]). Silinmiş ya da zaten
    /// daha önce biten oturum değişmez.
    pub fn cut_session(&self, id: &Uuid, end: Option<DateTime<Utc>>) -> Result<()> {
        let Some(end) = end else {
            return self.delete_session(id);
        };
        self.conn.execute(
            "UPDATE sessions SET ended_at = ?2, updated_at = MAX(?3, updated_at + 1)
             WHERE id = ?1 AND deleted_at IS NULL AND started_at < ?2 AND ended_at > ?2",
            params![id.to_string(), ms(end), ms(Utc::now())],
        )?;
        Ok(())
    }

    /// `[from, to)` ile kesişen oturumlara elle kategori verir (`None`: kurallara
    /// dön). Takvimdeki bir blok bu oturumlardan oluşur. Değişen satır sayısı.
    pub fn set_category_between(
        &self,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
        category_id: Option<&str>,
    ) -> Result<usize> {
        self.set_category_in(from, to, category_id, None)
    }

    /// [`Self::set_category_between`]; `scope` verilirse yalnızca o uygulamaların (ve
    /// başlıkların) oturumları.
    pub fn set_category_in(
        &self,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
        category_id: Option<&str>,
        scope: Option<&EditScope>,
    ) -> Result<usize> {
        if let Some(id) = category_id {
            self.require_tag(id, TagKind::Category)?;
        }
        let (apps, titles) = scope_params(scope)?;
        let tx = self.savepoint()?;
        self.split_at_in(from, to, scope)?;
        let n = self.conn.execute(
            &format!(
                "UPDATE sessions SET category_id = ?3, state_at = MAX(COALESCE(state_at, 0) + 1, ?4),
                     updated_at = MAX(?4, updated_at + 1)
                 WHERE deleted_at IS NULL AND {OVERLAPS}
                   AND category_id IS NOT ?3 AND {scope}",
                scope = in_scope(5)
            ),
            params![ms(from), ms(to), category_id, ms(Utc::now()), apps, titles],
        )?;
        tx.commit()?;
        Ok(n)
    }

    /// `[from, to)` aralığındaki oturumlara elle proje verir (sınırda bölünür);
    /// `None` kurallara döndürür, [`crate::classify::NO_PROJECT`] projesiz yapar. Değişen
    /// satır sayısı.
    pub fn set_project_between(
        &self,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
        project_id: Option<&str>,
    ) -> Result<usize> {
        self.set_project_in(from, to, project_id, None)
    }

    /// [`Self::set_project_between`]; `scope` verilirse yalnızca o uygulamaların (ve
    /// başlıkların) oturumları.
    pub fn set_project_in(
        &self,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
        project_id: Option<&str>,
        scope: Option<&EditScope>,
    ) -> Result<usize> {
        if let Some(id) = project_id.filter(|id| *id != crate::classify::NO_PROJECT) {
            self.require_tag(id, TagKind::Project)?;
        }
        let (apps, titles) = scope_params(scope)?;
        let tx = self.savepoint()?;
        self.split_at_in(from, to, scope)?;
        let n = self.conn.execute(
            &format!(
                "UPDATE sessions SET project_id = ?3, state_at = MAX(COALESCE(state_at, 0) + 1, ?4),
                     updated_at = MAX(?4, updated_at + 1)
                 WHERE deleted_at IS NULL AND {OVERLAPS}
                   AND project_id IS NOT ?3 AND {scope}",
                scope = in_scope(5)
            ),
            params![ms(from), ms(to), project_id, ms(Utc::now()), apps, titles],
        )?;
        // Raporda bilerek atanan süre (aynı projeye yeniden atansa da) silinmiş satırdan geri gelir.
        if let Some(id) = project_id.filter(|id| *id != crate::classify::NO_PROJECT) {
            self.forget_dismissed(id, from, to)?;
        }
        tx.commit()?;
        Ok(n)
    }

    /// Takvim bloğunu (`[from, to)`) projeye atar ([`Self::set_project_between`]); bloklar
    /// birleşmez: aynı projeye atanan ardışık bloklar tek blok (tek çizelge satırı) olmaz,
    /// bloğun projesi bloklardaki çoğunluğu değiştirince komşu blok yanındaki işi yutmaz.
    /// Atamadan sonra kaybolan blok başlangıcı elle bölmeyle ([`Session::block_from`]) geri
    /// getirilip yeniden denenir; gerekmeyen yere bölme konmaz. Bloklar uzatılarak birleşir
    /// ([`Self::resize_block`]). `day_starts` bloğun günlerinin yerel sınırları (son öğe son
    /// günün bitişi). Değişen satır sayısı.
    pub fn set_block_project(
        &self,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
        project_id: Option<&str>,
        day_starts: &[DateTime<Utc>],
    ) -> Result<usize> {
        let Some((&end, days @ [first, ..])) = day_starts.split_last() else {
            return self.set_project_in(from, to, project_id, None);
        };
        let blocks = || -> Result<Vec<(DateTime<Utc>, DateTime<Utc>)>> {
            let report = self.report(*first, end, days, true)?;
            Ok(report
                .work
                .blocks
                .iter()
                .map(|b| (b.start, b.end))
                .collect())
        };
        let before = blocks()?;
        let mut marks: Vec<(DateTime<Utc>, DateTime<Utc>)> = Vec::new();
        loop {
            let tx = self.savepoint()?;
            let mut n = 0;
            for &(a, b) in &marks {
                n += self.mark_block_start(a, b)?;
            }
            n += self.set_project_in(from, to, project_id, None)?;
            let after = blocks()?;
            let lost = before
                .iter()
                .find(|b| !marks.contains(b) && !after.iter().any(|a| a.0 == b.0));
            match lost {
                // Denemeden vazgeçilir (`tx` geri alınır), bölmeyle yeniden denenir.
                Some(&b) => marks.push(b),
                None => {
                    tx.commit()?;
                    return Ok(n);
                }
            }
        }
    }

    /// `[from, to)` ile kesişen takvim blokları ve onlara molasız ya da `MERGE_GAP`'i geçmeyen
    /// boşlukla bağlı bloklar (aralıkları, sıralı): bunlardan birinin projesi değişince
    /// yalnızca bunların sınırları kayabilir ([`crate::blocks::analyze`]), yani
    /// [`Self::set_block_project`] yalnızca bunları böler (geri alma bunları kapsamalı).
    /// `day_starts` [`Self::set_block_project`]'teki gibi.
    pub fn linked_blocks(
        &self,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
        day_starts: &[DateTime<Utc>],
    ) -> Result<Vec<(DateTime<Utc>, DateTime<Utc>)>> {
        let Some((&end, days @ [first, ..])) = day_starts.split_last() else {
            return Ok(Vec::new());
        };
        let blocks = self.report(*first, end, days, true)?.work.blocks;
        let hit = |b: &crate::blocks::WorkBlock| b.start < to && b.end > from;
        let (Some(mut lo), Some(mut hi)) =
            (blocks.iter().position(hit), blocks.iter().rposition(hit))
        else {
            return Ok(Vec::new());
        };
        let joined = |i: usize| blocks[i + 1].start - blocks[i].end <= crate::timesheet::MERGE_GAP;
        while lo > 0 && joined(lo - 1) {
            lo -= 1;
        }
        while hi + 1 < blocks.len() && joined(hi) {
            hi += 1;
        }
        Ok(blocks[lo..=hi].iter().map(|b| (b.start, b.end)).collect())
    }

    /// `[from, to)` içindeki süreyi yumuşak siler; sınırı aşan oturumların dışarıda
    /// kalan kısmı korunur. Silinen satır sayısı.
    pub fn delete_between(&self, from: DateTime<Utc>, to: DateTime<Utc>) -> Result<usize> {
        self.delete_in(from, to, None)
    }

    /// [`Self::delete_between`]; `scope` verilirse yalnızca o uygulamaların (ve başlıkların)
    /// oturumları.
    pub fn delete_in(
        &self,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
        scope: Option<&EditScope>,
    ) -> Result<usize> {
        let (apps, titles) = scope_params(scope)?;
        let tx = self.savepoint()?;
        self.split_at_in(from, to, scope)?;
        let n = self.conn.execute(
            &format!(
                "UPDATE sessions SET deleted_at = ?3, state_at = MAX(COALESCE(state_at, 0) + 1, ?3),
                     updated_at = MAX(?3, updated_at + 1)
                 WHERE deleted_at IS NULL AND {OVERLAPS} AND {scope}",
                scope = in_scope(4)
            ),
            params![ms(from), ms(to), ms(Utc::now()), apps, titles],
        )?;
        tx.commit()?;
        Ok(n)
    }

    /// Takvim bloğunu `[from, to)` aralığından `[new_from, new_to)` aralığına uzatır ya da
    /// kısaltır. Kısaltınca blok ikiye bölünür: dışarıda kalan kısım silinmez, kategorisi ve
    /// projesiyle ayrı blok (ayrı çizelge satırı) olur ([`Session::block_from`]). Bloğa
    /// katılan kısımdaki kayıtlar bloğun kategorisini ve projesini alır, aradaki bölmeler
    /// kalkar; kaydı olmayan boşluklar (bilgisayar başında olunmayan süre) aynı kategori ve
    /// projede `label` adlı elle kayıtla dolar: zaman çizelgesine bloğun yeni aralığı gider.
    /// Projesi olmayan blok projeli işin üstüne uzarsa o işin projesini alır: iki blok tek
    /// blok (tek çizelge satırı) olur. Değişen satır sayısı.
    #[allow(clippy::too_many_arguments)]
    pub fn resize_block(
        &self,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
        new_from: DateTime<Utc>,
        new_to: DateTime<Utc>,
        label: &str,
        category_id: Option<&str>,
        project_id: Option<&str>,
    ) -> Result<usize> {
        if new_to <= new_from {
            return Err(StoreError::Invalid(
                "bitiş başlangıçtan sonra olmalı".into(),
            ));
        }
        if new_to > Utc::now() {
            return Err(StoreError::Invalid(
                "blok henüz gelmemiş bir zamana uzatılamaz".into(),
            ));
        }
        let joined = [(new_from, from.min(new_to)), (to.max(new_from), new_to)];
        let adopted = match project_id {
            Some(_) => None,
            None => self.joined_project(&joined)?,
        };
        let project_id = project_id.or(adopted.as_deref());
        let tx = self.savepoint()?;
        let mut n = 0;
        if new_from < from || new_to > to {
            n += self.clear_block_starts(new_from, new_to)?;
        }
        // Kesilen baştan sonra kalan blok, kesilen sondan sonra kesilen parça yeni blok başlatır.
        if new_from > from && new_from < to {
            n += self.mark_block_start(new_from, to.min(new_to))?;
        }
        if new_to < to && new_to > from {
            n += self.mark_block_start(new_to.max(new_from), to)?;
        }
        // Zaman çizelgesine gönderilen bloğun kesilen kısmı ayrı blok olur, gönderilmemiş sayılır.
        for (a, b) in [(from, new_from.min(to)), (new_to.max(from), to)] {
            if b > a {
                self.unsend_from_timesheet(a, b)?;
            }
        }
        for (a, b) in joined {
            if b > a {
                n += self.join_block(a, b, label, category_id, project_id)?;
            }
        }
        // Uzatılan kenar da korunur: blok uygulama akışından çıktığı için molasız bitişik iş
        // ([`crate::blocks::analyze`]) yoksa bloğa karışırdı.
        if new_from < from {
            n += self.mark_block_start(new_from, new_to)?;
        }
        if new_to > to {
            n += self.mark_block_start(new_to, new_to + crate::timesheet::MERGE_GAP)?;
        }
        // Bloğun kendi kısmı da katıldığı işin projesine geçer.
        let (a, b) = (from.max(new_from), to.min(new_to));
        if adopted.is_some() && b > a {
            n += self.set_project_between(a, b, project_id)?;
        }
        tx.commit()?;
        Ok(n)
    }

    /// `[from, to)` içinde başlayan ilk çalışma oturumundan yeni takvim bloğu başlatır
    /// ([`Session::block_from`]); `from`'u aşan oturum önce bölünür. O anda başlayan bütün
    /// çalışma oturumları işaretlenir: üst üste binen oturumlardan (bölünen oturumun parçası
    /// gibi) hangisi öne geçerse geçsin ([`crate::model::merge_devices`]) blok orada başlar.
    /// Değişen satır sayısı.
    fn mark_block_start(&self, from: DateTime<Utc>, to: DateTime<Utc>) -> Result<usize> {
        self.split_at(from, to)?;
        let sessions: Vec<Session> = self
            .sessions_between(from, to)?
            .into_iter()
            .filter(|s| s.started_at >= from && s.counts_as_work())
            .collect();
        let Some(at) = sessions.first().map(|s| s.started_at) else {
            return Ok(0);
        };
        let now = ms(Utc::now());
        let mut n = 0;
        for s in sessions.iter().take_while(|s| s.started_at == at) {
            n += self.conn.execute(
                "UPDATE sessions SET block_from = started_at,
                     state_at = MAX(COALESCE(state_at, 0) + 1, ?2),
                     updated_at = MAX(?2, updated_at + 1)
                 WHERE id = ?1",
                params![s.id.to_string(), now],
            )?;
        }
        Ok(n)
    }

    /// `(from, to)` içindeki elle bölmeleri kaldırır (aralığın başındaki kalır): aralık tek
    /// blok olur. Değişen satır sayısı.
    fn clear_block_starts(&self, from: DateTime<Utc>, to: DateTime<Utc>) -> Result<usize> {
        let now = ms(Utc::now());
        Ok(self.conn.execute(
            "UPDATE sessions SET block_from = NULL,
                 state_at = MAX(COALESCE(state_at, 0) + 1, ?3),
                 updated_at = MAX(?3, updated_at + 1)
             WHERE deleted_at IS NULL AND block_from > ?1 AND block_from < ?2",
            params![ms(from), ms(to), now],
        )?)
    }

    /// [`Self::resize_block`]'ta projesi olmayan bloğa katılan aralıklarda en çok süren proje
    /// ("Projesiz" sayılmaz).
    fn joined_project(&self, ranges: &[(DateTime<Utc>, DateTime<Utc>)]) -> Result<Option<String>> {
        let classifier = Classifier::new(&self.tags()?, &self.rules()?);
        let mut by_project: HashMap<String, i64> = HashMap::new();
        for &(from, to) in ranges.iter().filter(|(a, b)| b > a) {
            for s in self.merged_sessions_between(from, to)? {
                if !s.counts_as_work() {
                    continue;
                }
                let ms = (s.ended_at.min(to) - s.started_at.max(from)).num_milliseconds();
                if let (Some(p), true) = (classifier.classify(&s).project, ms > 0) {
                    *by_project.entry(p).or_default() += ms;
                }
            }
        }
        Ok(by_project
            .into_iter()
            .max_by(|a, b| a.1.cmp(&b.1).then(b.0.cmp(&a.0)))
            .map(|(p, _)| p))
    }

    /// [`Self::resize_block`]'ta bloğa katılan `[from, to)` aralığı.
    fn join_block(
        &self,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
        label: &str,
        category_id: Option<&str>,
        project_id: Option<&str>,
    ) -> Result<usize> {
        let mut n = 0;
        if category_id.is_some() {
            n += self.set_category_between(from, to, category_id)?;
        }
        if project_id.is_some() {
            n += self.set_project_between(from, to, project_id)?;
        }
        // Atamadan sonra hâlâ çalışma sayılmayan (kaydı olmayan ya da boşta) kısımlar.
        let mut busy: Vec<_> = self
            .sessions_between(from, to)?
            .into_iter()
            .filter(Session::counts_as_work)
            .map(|s| (s.started_at.max(from), s.ended_at.min(to)))
            .collect();
        busy.sort();
        busy.push((to, to));
        let manual_project = project_id.filter(|p| *p != crate::classify::NO_PROJECT);
        let mut at = from;
        for (a, b) in busy {
            if a - at >= Duration::minutes(1) {
                self.add_manual_session(label, at, a, category_id, manual_project)?;
                n += 1;
            }
            at = at.max(b);
        }
        Ok(n)
    }

    /// `[from, to)` sınırını aşan oturumları sınırlarda böler; sonra aralıkla
    /// kesişen her oturum tamamen aralığın içindedir. Asıl kimlik en son parçada
    /// kalır: süren oturumu takip eden motor doğru satırı uzatmaya devam eder.
    fn split_at(&self, from: DateTime<Utc>, to: DateTime<Utc>) -> Result<()> {
        self.split_at_in(from, to, None)
    }

    fn split_at_in(
        &self,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
        scope: Option<&EditScope>,
    ) -> Result<()> {
        // Boş aralık sıfır uzunlukta parça, ters aralık ham bir CHECK hatası üretirdi.
        if to <= from {
            return Err(StoreError::Invalid(
                "aralığın sonu başlangıcından sonra olmalı".into(),
            ));
        }
        let (apps, titles) = scope_params(scope)?;
        let (from, to, now) = (ms(from), ms(to), ms(Utc::now()));
        let partial: Vec<(String, i64, i64)> = self
            .conn
            .prepare(&format!(
                "SELECT id, started_at, ended_at FROM sessions
                 WHERE deleted_at IS NULL AND {OVERLAPS}
                   AND (started_at < ?1 OR ended_at > ?2) AND {scope}",
                scope = in_scope(3)
            ))?
            .query_map(params![from, to, apps, titles], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })?
            .collect::<rusqlite::Result<_>>()?;
        for (id, start, end) in partial {
            let mut parts = Vec::new();
            if start < from {
                parts.push((start, from));
            }
            parts.push((start.max(from), end.min(to)));
            if end > to {
                parts.push((to, end));
            }
            let (keep_start, keep_end) = parts.pop().expect("en az bir parça");
            for (a, b) in parts {
                self.conn.execute(
                    "INSERT INTO sessions (id, device_id, app_id, app_name, title, url, domain,
                         category_id, project_id, state_at, block_from, passive, started_at, ended_at,
                         updated_at)
                     SELECT ?2, device_id, app_id, app_name, title, url, domain, category_id,
                         project_id, state_at, block_from, passive, ?3, ?4, ?5
                     FROM sessions WHERE id = ?1",
                    params![id, Uuid::new_v4().to_string(), a, b, now],
                )?;
            }
            // Başlangıç durum gibi eşitlenir (sync::SESSION_MERGE): oturumu başka cihaz takip
            // ediyorsa onun uzattığı satır bu bölmeyi geri almaz.
            self.conn.execute(
                "UPDATE sessions SET started_at = ?2, ended_at = ?3,
                     state_at = CASE WHEN started_at != ?2 THEN MAX(COALESCE(state_at, 0) + 1, ?4) ELSE state_at END,
                     updated_at = MAX(?4, updated_at + 1)
                 WHERE id = ?1",
                params![id, keep_start, keep_end, now],
            )?;
        }
        Ok(())
    }

    /// Elle kayıt ekler (bilgisayar dışında geçen toplantı, okuma...).
    pub fn add_manual_session(
        &self,
        label: &str,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
        category_id: Option<&str>,
        project_id: Option<&str>,
    ) -> Result<Session> {
        let label = label.trim();
        if label.is_empty() {
            return Err(StoreError::Invalid("kayıt adı boş".into()));
        }
        if to <= from {
            return Err(StoreError::Invalid(
                "bitiş başlangıçtan sonra olmalı".into(),
            ));
        }
        if let Some(id) = category_id {
            self.require_tag(id, TagKind::Category)?;
        }
        if let Some(id) = project_id {
            self.require_tag(id, TagKind::Project)?;
        }
        // Takip edilen süreyle çakışırsa aynı dakikalar iki kez sayılırdı. Atanmamış boşta
        // kaydının yerini ise elle kayıt alır (boşta geçen süreyi açıklamanın yolu bu).
        let overlapping = self.sessions_between(from, to)?;
        if overlapping.iter().any(Session::counts_as_work) {
            return Err(StoreError::Invalid(
                "bu aralıkta zaten kayıt var; önce o bloğu silin".into(),
            ));
        }
        let tx = self.savepoint()?;
        if !overlapping.is_empty() {
            self.split_at(from, to)?;
            self.conn.execute(
                &format!(
                    "UPDATE sessions SET deleted_at = ?3, state_at = MAX(COALESCE(state_at, 0) + 1, ?3),
                         updated_at = MAX(?3, updated_at + 1)
                     WHERE deleted_at IS NULL AND {OVERLAPS} AND app_id = ?4"
                ),
                params![ms(from), ms(to), ms(Utc::now()), IDLE_APP_ID],
            )?;
        }
        let session = Session {
            id: Uuid::new_v4(),
            app_id: format!("{MANUAL_APP_ID}/{label}"),
            app_name: label.into(),
            title: label.into(),
            url: None,
            domain: None,
            started_at: from,
            ended_at: to,
            category_id: category_id.map(Into::into),
            project_id: project_id.map(Into::into),
            block_from: None,
            passive: false,
        };
        self.upsert_session(&session)?;
        let now_ms = ms(Utc::now());
        self.conn.execute(
            "UPDATE sessions SET category_id = ?2, project_id = ?3,
                 state_at = CASE WHEN ?2 IS NOT NULL OR ?3 IS NOT NULL THEN MAX(COALESCE(state_at, 0) + 1, ?4) ELSE state_at END,
                 updated_at = MAX(?4, updated_at + 1)
             WHERE id = ?1",
            params![
                session.id.to_string(),
                session.category_id,
                session.project_id,
                now_ms
            ],
        )?;
        if let Some(id) = project_id.filter(|id| *id != crate::classify::NO_PROJECT) {
            self.forget_dismissed(id, from, to)?;
        }
        tx.commit()?;
        Ok(session)
    }
}
