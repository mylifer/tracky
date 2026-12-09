use chrono::{DateTime, Utc};

use uuid::Uuid;

use crate::calls::CallRecorder;
use crate::engine::{Clocks, Engine, EngineConfig, elapsed_clock};
use crate::model::{ActiveWindow, Session};
use crate::platform::{ActivityProvider, CallApps};
use crate::privacy::PrivacySettings;
use crate::store::Store;

/// Devam eden oturum bu kadar gözlemde bir diske yazılır (çökmede en fazla bu kadar saniye kaybolur).
const FLUSH_EVERY: u32 = 5;
/// Görüşme bu kadar gözlemde bir yoklanır (~5 sn).
const CALL_CHECK_EVERY: u32 = 5;
/// Ekranı uyanık tutan uygulama ancak bu kadar girdisiz süreden sonra sorulur (boşta eşiğinden
/// kısa; her saniye sorulmasın).
const WATCH_CHECK_AFTER_SECS: u64 = 60;
/// Girdisiz izleme en çok bu kadar çalışma sayılır; ekranı açık unutulan video geceyi doldurmasın.
const WATCH_MAX_SECS: u64 = 3 * 60 * 60;

/// Bir gözlemin sonucu.
#[derive(Debug, Default)]
pub struct TickOutcome {
    /// Devam eden oturum değişti (yeni pencere, boşta, duraklatma...).
    pub changed: bool,
    /// Gözlem ya da kayıt hatası; takip sürer.
    pub error: Option<String>,
}

/// Platformdan okunan ham an (depoya dokunmadan alınır).
#[derive(Debug)]
pub struct Observation {
    window: Option<ActiveWindow>,
    idle: u64,
    /// Girdisiz izleme sürüyorsa son girdiden beri geçen süre (saniye).
    passive: Option<u64>,
    error: Option<String>,
    /// Görüşme sinyalleri; bu gözlemde yoklanmadıysa `None`.
    calls: Option<CallApps>,
    /// Görüşme kaydı için boşta süresi (`count_watching` kapalı olsa bile toplantı uygulaması
    /// ekranı uyanık tutuyorsa 0 kabul edilir).
    call_idle: u64,
}

impl Observation {
    /// Son girdiden beri geçen süre (saniye); video ya da görüşme sürerken (girdisiz izleme) 0.
    pub fn idle(&self) -> u64 {
        self.idle
    }
}

/// Gözlem → gizlilik → motor → depolama hattı. Saniyede bir `tick` çağrılır.
///
/// Platform çağrıları (macOS'ta yanıt vermeyen uygulamada saniyeler sürebilir)
/// depo kilidi tutulmadan yapılabilsin diye `observe` ve `record` ayrıdır.
pub struct Tracker<P: ActivityProvider> {
    provider: P,
    engine: Engine,
    privacy: PrivacySettings,
    ticks: u32,
    /// Diske yazılmış, hâlâ devam eden oturum.
    flushed: Option<Uuid>,
    /// Monotonik saatin başlangıcı (bkz. [`Tracker::uptime`]).
    started: std::time::Instant,
    idle_threshold_secs: u64,
    watching: Watching,
    calls: CallRecorder,
    /// Menü çubuğundan elle seçilen proje: duraklatılana, boşta kalınana ya da temizlenene kadar
    /// açılan tüm yeni oturumlara da otomatik atanır.
    sticky_project: Option<String>,
    /// Sabit proje oturumunun başlangıç anı (geriye dönük ekleme yapılırsa geri çekilir,
    /// menü çubuğundan zaman bloğu kaydedilince ileri alınır).
    sticky_started_at: Option<DateTime<Utc>>,
    /// `sticky_project` zaten atanmış olan son oturum (aynı oturuma her flush'ta tekrar yazılmaz).
    sticky_assigned: Option<Uuid>,
}

/// Girdisiz izleme: ekran bir video ya da görüşme için uyanık tutulurken geçen süre etkinlik
/// sayılır. Son girdiden beri izleme sürdükçe boşta süresi sıfırdır; izleme bitince boşta süresi
/// izlemenin bittiği andan sayılır (bitişe kadarki süre geriye dönük boşta olmaz).
#[derive(Debug, Default)]
struct Watching {
    /// İzlemenin son görüldüğü gözlemdeki ham boşta süresi (son girdiden beri, saniye).
    seen_at_idle: Option<u64>,
}

impl Watching {
    /// Ham boşta süresinden (`raw`) motora verilecek boşta süresi.
    fn idle(&mut self, raw: u64, kept_awake: bool) -> u64 {
        // Boşta süresi geri gitti: arada girdi oldu, eski izleme bu boşluğa ait değil.
        if self.seen_at_idle.is_some_and(|seen| raw < seen) {
            self.seen_at_idle = None;
        }
        if kept_awake && raw <= WATCH_MAX_SECS {
            self.seen_at_idle = Some(raw);
        }
        raw - self.seen_at_idle.unwrap_or(0)
    }

    /// Son girdiden beri izleme görüldü mü (girdisiz izleme sürüyor; izleme bitmiş olsa da
    /// kullanıcı dönmedi).
    fn active(&self) -> bool {
        self.seen_at_idle.is_some()
    }
}

impl<P: ActivityProvider> Tracker<P> {
    /// Boşta kaydı ayarı `config` yerine gizlilik ayarlarından gelir.
    pub fn new(provider: P, config: EngineConfig, privacy: PrivacySettings) -> Self {
        let idle_threshold_secs = config.idle_threshold.num_seconds().max(1) as u64;
        let config = EngineConfig {
            max_away: privacy.max_away(),
            ..config
        };
        Self {
            provider,
            engine: Engine::new(config),
            privacy,
            ticks: 0,
            flushed: None,
            started: std::time::Instant::now(),
            idle_threshold_secs,
            watching: Watching::default(),
            calls: CallRecorder::default(),
            sticky_project: None,
            sticky_started_at: None,
            sticky_assigned: None,
        }
    }

    /// Makine uyurken ilerlemeyen saat: gözlem arasındaki uzun boşluğun uyku mu, gecikme mi
    /// olduğunu ayırır ([`Engine::tick_with_uptime`]). macOS'ta (ve Linux'ta) `Instant` uykuda
    /// durur; Windows'ta (QPC) uykuda da ilerlediği için sağlayıcının saati kullanılır
    /// ([`ActivityProvider::awake_clock`]). İkisi de yoksa her uzun boşluk uyku sayılır.
    fn uptime(&self) -> Option<std::time::Duration> {
        self.provider.awake_clock().or_else(|| {
            cfg!(any(target_os = "macos", target_os = "linux")).then(|| self.started.elapsed())
        })
    }

    /// Saatler ([`Clocks`]): makine uyurken duran ve uykuda da ilerleyen.
    fn clocks(&self) -> Clocks {
        Clocks {
            uptime: self.uptime(),
            elapsed: elapsed_clock(self.started),
        }
    }

    pub fn privacy(&self) -> &PrivacySettings {
        &self.privacy
    }

    /// Yeni ayarlar bir sonraki gözlemden itibaren geçerli olur.
    pub fn set_privacy(&mut self, privacy: PrivacySettings) {
        if privacy.paused {
            self.watching = Watching::default();
            self.sticky_project = None;
            self.sticky_started_at = None;
            self.sticky_assigned = None;
        }
        self.engine.set_max_away(privacy.max_away());
        self.privacy = privacy;
    }

    pub fn sticky_project(&self) -> Option<&str> {
        self.sticky_project.as_deref()
    }

    pub fn sticky_started_at(&self) -> Option<DateTime<Utc>> {
        self.sticky_started_at
    }

    /// Menü çubuğundan seçilen projeyi sabitler (`None` ya da `NO_PROJECT` sabitlemeyi kaldırır).
    pub fn set_sticky_project(
        &mut self,
        project_id: Option<String>,
        started_at: Option<DateTime<Utc>>,
    ) {
        let next = project_id.filter(|id| id != crate::classify::NO_PROJECT);
        match next {
            Some(pid) => {
                if self.sticky_project.as_deref() != Some(pid.as_str()) {
                    self.sticky_project = Some(pid);
                    self.sticky_started_at = started_at;
                    self.sticky_assigned = None;
                } else if let Some(s) = started_at {
                    self.sticky_started_at = Some(match self.sticky_started_at {
                        Some(cur) => cur.min(s),
                        None => s,
                    });
                }
            }
            None => {
                self.sticky_project = None;
                self.sticky_started_at = None;
                self.sticky_assigned = None;
            }
        }
    }

    /// Menü çubuğundan zaman bloğu kaydedilince sonraki bloğun başlangıcını `at`'e taşır.
    pub fn advance_sticky_start(&mut self, at: DateTime<Utc>) {
        if self.sticky_project.is_some() {
            self.sticky_started_at = Some(at);
        }
    }

    /// Sabit projenin mevcut oturuma zaten uygulandığını işaretler (`AssignCurrent` sonrası).
    pub fn mark_sticky_assigned(&mut self, id: Uuid) {
        self.sticky_assigned = Some(id);
    }

    pub fn current(&self) -> Option<&Session> {
        self.engine.current()
    }

    /// Devam eden oturumu hemen diske yazar (henüz periyodik kayıt anı gelmemiş olsa bile) ve
    /// kimliğini döner; süren oturum yoksa `Ok(None)`.
    pub fn flush_current(&mut self, store: &Store) -> crate::store::Result<Option<Uuid>> {
        let Some(current) = self.engine.current() else {
            return Ok(None);
        };
        store.upsert_session(current)?;
        self.flushed = Some(current.id);
        Ok(Some(current.id))
    }

    pub fn tick(&mut self, store: &Store, now: DateTime<Utc>) -> TickOutcome {
        let observation = self.observe();
        self.record(store, now, observation)
    }

    pub fn observe(&mut self) -> Observation {
        self.observe_with_overlay(false)
    }

    /// `overlay` doğruysa (ör. Kum menü çubuğu mini paneli açıkken) yeni pencere okumak yerine
    /// süren oturumun penceresini korur: mini paneli açmak aktif oturumu bölmez.
    pub fn observe_with_overlay(&mut self, overlay: bool) -> Observation {
        // Duraklatılmışken pencere ve başlık hiç okunmaz (sonuç zaten atılırdı): hem
        // gizlilik beklentisi hem de saniyelik Erişilebilirlik çağrılarının maliyeti.
        if self.privacy.paused {
            self.watching = Watching::default();
            return Observation {
                window: None,
                idle: 0,
                passive: None,
                error: None,
                calls: None,
                call_idle: 0,
            };
        }
        let privacy = &self.privacy;
        let read_title = |app_id: &str| privacy.reads_title(app_id);
        let (window, error) = if overlay {
            (
                self.engine.current().map(|s| ActiveWindow {
                    app_id: s.app_id.clone(),
                    app_name: s.app_name.clone(),
                    title: s.title.clone(),
                    url: s.url.clone(),
                }),
                None,
            )
        } else {
            match self.provider.active_window_with(&read_title) {
                Ok(w) => (w.and_then(|w| self.privacy.apply(w)), None),
                Err(e) => (None, Some(format!("pencere okunamadı: {e}"))),
            }
        };
        let raw = self.provider.idle_seconds().unwrap_or(0);
        let display_awake = raw >= WATCH_CHECK_AFTER_SECS && self.provider.display_kept_awake();
        // Kullanıcı zaten boşta eşiğini geçtiyse (AFK iken gelen bildirim/uyandırma),
        // son izleme de boşta eşiğini aşmışsa sahte pasif çalışma başlatma.
        let watching_recent = self
            .watching
            .seen_at_idle
            .is_some_and(|seen| raw >= seen && raw - seen < self.idle_threshold_secs);
        let kept_awake = self.privacy.count_watching
            && display_awake
            && (watching_recent || raw < self.idle_threshold_secs);
        // Gözlemler saniyede bir: görüşme birkaç gözlemde bir yoklanır.
        let calls = (self.privacy.detect_calls && self.ticks.is_multiple_of(CALL_CHECK_EVERY))
            .then(|| self.provider.call_apps());
        let idle = self.watching.idle(raw, kept_awake);
        // `count_watching` kapalı olsa bile aktif toplantıda ekran uyanıkken görüşme 30 dk'da kesilmesin.
        let call_idle = if display_awake && raw <= WATCH_MAX_SECS {
            0
        } else {
            idle
        };
        let passive_active = self.watching.active() && idle < self.idle_threshold_secs;
        Observation {
            window,
            idle,
            passive: passive_active.then_some(raw),
            error,
            calls,
            call_idle,
        }
    }

    pub fn record(&mut self, store: &Store, now: DateTime<Utc>, obs: Observation) -> TickOutcome {
        let mut outcome = TickOutcome {
            changed: false,
            error: obs.error,
        };
        let before = self.engine.current().map(|s| s.id);
        // Takip başlamadan önceki süre (önceki çalışma kapanırken kaydedildi) boşta sayılmaz.
        if self.ticks == 0 {
            self.engine.forget_away(now);
        }

        // Platform anlamsız büyük boşta süresi döndürebilir (bkz. `Engine::observe`).
        let passive = obs
            .passive
            .map(|raw| now - chrono::Duration::seconds(raw.min(365 * 24 * 3600) as i64));
        self.engine.set_passive(passive);
        let closed = self
            .engine
            .tick_with_clocks(now, self.clocks(), obs.window, obs.idle);
        self.settle(store, before, closed, &mut outcome);
        outcome.changed = self.engine.current().map(|s| s.id) != before;
        // Boşta eşiği doldu: son girdiden sonra kapanmış oturumlar da son girdide biter.
        for cut in self.engine.take_cuts() {
            if let Err(e) = store.cut_session(&cut.id, cut.ended_at) {
                outcome.error = Some(format!("kayıt kısaltılamadı: {e}"));
            }
            outcome.changed = true;
        }
        let mut had_away = false;
        if let Some(away) = self.engine.take_away() {
            save(store, &away, &mut outcome);
            outcome.changed = true;
            had_away = true;
        }
        // Duraklatılmışken ya da boşta/uyku bitince sabit proje kendiliğinden biter.
        let away_ended = self.engine.take_away_ended();
        if self.privacy.paused || had_away || away_ended || obs.idle >= self.idle_threshold_secs {
            if self.sticky_project.is_some() {
                self.sticky_project = None;
                self.sticky_started_at = None;
                self.sticky_assigned = None;
                outcome.changed = true;
            }
            if self.privacy.paused {
                self.engine.forget_away(now);
            }
        }
        self.record_calls(store, now, obs.calls, obs.call_idle, &mut outcome);

        self.ticks = self.ticks.wrapping_add(1);
        if self.ticks.is_multiple_of(FLUSH_EVERY)
            && let Some(current) = self.engine.current().cloned()
        {
            save(store, &current, &mut outcome);
            self.flushed = Some(current.id);
            self.apply_sticky(store, current.id);
        }
        outcome
    }

    /// Görüşme yoklamasını işler; duraklatılınca ya da görüşme kaydı kapatılınca süren görüşme
    /// son görüldüğü anda biter. `idle`: girdisiz izlemeye göre düzeltilmiş boşta süresi; uzun
    /// süre boştayken görüşme sayılmaz ([`crate::calls::CALL_AWAY`]).
    fn record_calls(
        &mut self,
        store: &Store,
        now: DateTime<Utc>,
        signals: Option<CallApps>,
        idle: u64,
        outcome: &mut TickOutcome,
    ) {
        let calls = match signals {
            Some(signals) => {
                let config = store.timesheet_config().unwrap_or_default();
                self.calls
                    .observe(now, &crate::calls::in_call(&signals, &config), idle)
            }
            None if self.privacy.paused || !self.privacy.detect_calls => {
                self.calls.finish().into_iter().collect()
            }
            None => Vec::new(),
        };
        for call in calls {
            if let Err(e) = store.upsert_call(&call) {
                outcome.error = Some(format!("görüşme yazılamadı: {e}"));
            }
        }
    }

    /// Kapanışta devam eden oturumu kaydeder.
    pub fn shutdown(&mut self, store: &Store, now: DateTime<Utc>) -> Option<String> {
        let mut outcome = TickOutcome::default();
        if let Some(call) = self.calls.finish()
            && let Err(e) = store.upsert_call(&call)
        {
            outcome.error = Some(format!("görüşme yazılamadı: {e}"));
        }
        let before = self.engine.current().map(|s| s.id);
        let closed = self.engine.flush_with_clocks(now, self.clocks());
        self.settle(store, before, closed, &mut outcome);
        outcome.error
    }

    /// Kapanan oturumu yazar. Motor oturumu çok kısa diye attıysa ama daha önce
    /// diske yazılmışsa (örn. boşta kalınca bitiş geriye çekildi), kaydı sil;
    /// yoksa eski, şişkin bitiş zamanı raporda kalırdı.
    fn settle(
        &mut self,
        store: &Store,
        before: Option<Uuid>,
        closed: Option<Session>,
        outcome: &mut TickOutcome,
    ) {
        let still_running = self.engine.current().map(|s| s.id) == before;
        match closed {
            Some(closed) => {
                save(store, &closed, outcome);
                self.apply_sticky(store, closed.id);
            }
            None if !still_running && before.is_some() && self.flushed == before => {
                if let Some(id) = before
                    && let Err(e) = store.delete_session(&id)
                {
                    outcome.error = Some(format!("kayıt silinemedi: {e}"));
                }
            }
            None => {}
        }
        if !still_running {
            self.flushed = None;
            if self.sticky_assigned == before {
                self.sticky_assigned = None;
            }
        }
    }

    /// Sabit proje varsa bu oturuma ilk kez diske yazıldığında uygular. Proje silindiyse
    /// sabitlemeyi sessizce kaldırır.
    fn apply_sticky(&mut self, store: &Store, id: Uuid) {
        if self.sticky_assigned == Some(id) {
            return;
        }
        let Some(pid) = self.sticky_project.clone() else {
            return;
        };
        if store
            .archived_projects()
            .is_ok_and(|archived| archived.contains(&pid))
        {
            self.sticky_project = None;
            self.sticky_started_at = None;
            self.sticky_assigned = None;
            return;
        }
        match store.set_project_for(&[id], Some(&pid)) {
            Ok(_) => self.sticky_assigned = Some(id),
            Err(crate::store::StoreError::Invalid(_)) => {
                self.sticky_project = None;
                self.sticky_started_at = None;
                self.sticky_assigned = None;
            }
            Err(_) => {}
        }
    }
}

fn save(store: &Store, session: &Session, outcome: &mut TickOutcome) {
    if let Err(e) = store.upsert_session(session) {
        outcome.error = Some(format!("kayıt yazılamadı: {e}"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::ActiveWindow;
    use chrono::{Duration, TimeZone};
    use std::collections::VecDeque;

    #[derive(Debug, thiserror::Error)]
    #[error("test")]
    struct Never;

    /// Sırayla verilen gözlemleri döndüren sahte sağlayıcı.
    struct Script(VecDeque<Option<ActiveWindow>>, VecDeque<u64>);

    impl Script {
        fn windows(w: impl IntoIterator<Item = Option<ActiveWindow>>) -> Self {
            Script(w.into_iter().collect(), VecDeque::new())
        }
    }

    impl ActivityProvider for Script {
        type Error = Never;
        fn active_window(&mut self) -> Result<Option<ActiveWindow>, Never> {
            Ok(self.0.pop_front().flatten())
        }
        fn idle_seconds(&mut self) -> Result<u64, Never> {
            Ok(self.1.pop_front().unwrap_or(0))
        }
    }

    fn win(app: &str) -> Option<ActiveWindow> {
        Some(ActiveWindow {
            app_id: format!("com.test.{app}"),
            app_name: app.into(),
            title: "t".into(),
            url: None,
        })
    }

    /// Uyurken duran saati dışarıdan sürülen sağlayıcı (Windows'taki gibi).
    struct AwakeClock(std::rc::Rc<std::cell::Cell<u64>>);

    impl ActivityProvider for AwakeClock {
        type Error = Never;
        fn active_window(&mut self) -> Result<Option<ActiveWindow>, Never> {
            Ok(win("Code"))
        }
        fn idle_seconds(&mut self) -> Result<u64, Never> {
            Ok(0)
        }
        fn awake_clock(&self) -> Option<std::time::Duration> {
            Some(std::time::Duration::from_secs(self.0.get()))
        }
    }

    #[test]
    fn provider_awake_clock_feeds_the_engine() {
        // Windows'ta `Instant` uykuda da ilerler; uyanık saat sağlayıcıdan gelir. Uyku ile
        // takip gecikmesini ayırma mantığı motorun testlerinde (`tick_with_uptime`).
        let awake = std::rc::Rc::new(std::cell::Cell::new(1_000));
        let tracker = Tracker::new(
            AwakeClock(awake.clone()),
            EngineConfig::default(),
            PrivacySettings::default(),
        );
        assert_eq!(
            tracker.clocks().uptime,
            Some(std::time::Duration::from_secs(1_000))
        );
        awake.set(1_060);
        assert_eq!(
            tracker.clocks().uptime,
            Some(std::time::Duration::from_secs(1_060))
        );
    }

    #[test]
    fn records_sessions_and_respects_privacy() {
        let store = Store::open_in_memory().unwrap();
        let script = [
            win("A"),
            win("A"),
            win("Secret"),
            win("Secret"),
            win("B"),
            win("B"),
        ];
        let privacy = PrivacySettings {
            excluded_apps: vec!["com.test.Secret".into()],
            ..Default::default()
        };
        let mut tracker = Tracker::new(Script::windows(script), EngineConfig::default(), privacy);
        let t0 = Utc.timestamp_opt(1_700_000_000, 0).unwrap();
        let changes: Vec<bool> = (0..6)
            .map(|i| tracker.tick(&store, t0 + Duration::seconds(i)).changed)
            .collect();
        assert_eq!(changes, [true, false, true, false, true, false]);
        assert!(
            tracker
                .shutdown(&store, t0 + Duration::seconds(6))
                .is_none()
        );

        let apps = store.app_totals(t0, t0 + Duration::hours(1)).unwrap();
        let got: Vec<_> = apps.iter().map(|u| (u.label.as_str(), u.seconds)).collect();
        assert_eq!(got, [("A", 2), ("B", 2)]);
    }

    #[test]
    fn dropped_session_that_was_flushed_is_deleted() {
        let store = Store::open_in_memory().unwrap();
        // Pencereye geçip hiç dokunmadan 3 dk bekleme: oturum yazılır ama
        // boşluk başlangıcı oturum başına düştüğü için sonunda atılır.
        let n = 181;
        let windows = (0..n).map(|_| win("A"));
        let idles = (0..n as u64).collect::<VecDeque<_>>();
        let mut tracker = Tracker::new(
            Script(windows.collect(), idles),
            EngineConfig::default(),
            PrivacySettings::default(),
        );
        let t0 = Utc.timestamp_opt(1_700_000_000, 0).unwrap();
        for i in 0..n {
            tracker.tick(&store, t0 + Duration::seconds(i as i64));
        }
        assert!(tracker.current().is_none());
        let apps = store.app_totals(t0, t0 + Duration::hours(1)).unwrap();
        assert!(apps.is_empty(), "boşta geçen süre sayıldı: {apps:?}");
    }

    #[test]
    fn clock_set_backwards_does_not_delete_the_saved_session() {
        let store = Store::open_in_memory().unwrap();
        let mut tracker = Tracker::new(
            Script::windows((0..12).map(|_| win("A"))),
            EngineConfig::default(),
            PrivacySettings::default(),
        );
        let t0 = Utc.timestamp_opt(1_700_000_000, 0).unwrap();
        for i in 0..10 {
            tracker.tick(&store, t0 + Duration::seconds(i));
        }
        // Saat bir saat geri alındı; hemen ardından uygulama kapandı.
        let back = t0 - Duration::hours(1);
        tracker.tick(&store, back);
        assert!(
            tracker
                .shutdown(&store, back + Duration::seconds(1))
                .is_none()
        );
        let sessions = store
            .sessions_between(t0 - Duration::hours(2), t0 + Duration::hours(1))
            .unwrap();
        assert!(
            sessions
                .iter()
                .any(|s| s.started_at == t0 && s.duration() == Duration::seconds(9)),
            "{sessions:?}"
        );
    }

    #[test]
    fn titles_changing_while_away_are_not_counted_as_work() {
        let store = Store::open_in_memory().unwrap();
        // Son girdi 9. saniyede; başlık 60. ve 120. saniyede girdi olmadan değişir (şarkı),
        // 400. saniyede kullanıcı döner.
        let n = 405;
        let title = |i: usize| match i {
            0..60 => "Şarkı 1",
            60..120 => "Şarkı 2",
            _ => "Şarkı 3",
        };
        let windows = (0..n).map(|i| {
            Some(ActiveWindow {
                title: title(i).into(),
                ..win("Spotify").unwrap()
            })
        });
        let idles: VecDeque<u64> = (0..n as u64)
            .map(|i| if (10..400).contains(&i) { i - 9 } else { 0 })
            .collect();
        let mut tracker = Tracker::new(
            Script(windows.collect(), idles),
            EngineConfig::default(),
            PrivacySettings::default(),
        );
        let t0 = Utc.timestamp_opt(1_700_000_000, 0).unwrap();
        for i in 0..n {
            tracker.tick(&store, t0 + Duration::seconds(i as i64));
        }
        let all = store.sessions_between(t0, t0 + Duration::hours(1)).unwrap();
        let spans: Vec<_> = all
            .iter()
            .map(|s| {
                let at = |t: DateTime<Utc>| (t - t0).num_seconds();
                (s.is_idle(), at(s.started_at), at(s.ended_at))
            })
            .collect();
        // Çalışma son girdide biter; boşta kaydıyla çakışmaz.
        assert_eq!(spans, [(false, 0, 9), (true, 9, 400), (false, 400, 404)]);
    }

    #[test]
    fn idle_time_is_saved_as_away_but_not_counted_as_work() {
        let store = Store::open_in_memory().unwrap();
        // Son girdi 9. saniyede, 610. saniyede dönüş.
        let n = 10 + 600 + 5;
        let windows = (0..n).map(|_| win("A"));
        let idles: VecDeque<u64> = (0..n as u64)
            .map(|i| if (10..610).contains(&i) { i - 9 } else { 0 })
            .collect();
        let mut tracker = Tracker::new(
            Script(windows.collect(), idles),
            EngineConfig::default(),
            PrivacySettings::default(),
        );
        let t0 = Utc.timestamp_opt(1_700_000_000, 0).unwrap();
        for i in 0..n {
            tracker.tick(&store, t0 + Duration::seconds(i as i64));
        }
        let all = store.sessions_between(t0, t0 + Duration::hours(1)).unwrap();
        let away: Vec<_> = all.iter().filter(|s| s.is_idle()).collect();
        assert_eq!(away.len(), 1);
        assert_eq!(away[0].duration(), Duration::seconds(601));
        // Toplamlar yalnızca çalışmayı sayar.
        let apps = store.app_totals(t0, t0 + Duration::hours(1)).unwrap();
        assert!(
            apps.iter().all(|u| u.key != crate::model::IDLE_APP_ID),
            "{apps:?}"
        );
    }

    /// `Script`, ekranı uyanık tutan uygulamayla: son okunan boşta süresine göre (her gözlemde
    /// sorulmadığı için sırayla değil).
    struct Awake(Script, u64, fn(u64) -> bool);

    impl ActivityProvider for Awake {
        type Error = Never;
        fn active_window(&mut self) -> Result<Option<ActiveWindow>, Never> {
            self.0.active_window()
        }
        fn idle_seconds(&mut self) -> Result<u64, Never> {
            self.1 = self.0.idle_seconds()?;
            Ok(self.1)
        }
        fn display_kept_awake(&mut self) -> bool {
            (self.2)(self.1)
        }
    }

    /// Son girdi 9. saniyede; video 10–1000. saniyeler arasında oynar; 1300. saniyede dönüş.
    /// (Çalışma oturumları, boşta süreleri.)
    fn watch_video(count_watching: bool) -> (Vec<Session>, Vec<Duration>) {
        let store = Store::open_in_memory().unwrap();
        let n = 1305;
        let windows = (0..n).map(|_| win("A"));
        let idles: VecDeque<u64> = (0..n as u64)
            .map(|i| if (10..1300).contains(&i) { i - 9 } else { 0 })
            .collect();
        let privacy = PrivacySettings {
            count_watching,
            ..PrivacySettings::default()
        };
        let mut tracker = Tracker::new(
            // Boşta süresi i - 9: video 10–1000. saniyelerde.
            Awake(Script(windows.collect(), idles), 0, |idle| {
                (1..=991).contains(&idle)
            }),
            EngineConfig::default(),
            privacy,
        );
        let t0 = Utc.timestamp_opt(1_700_000_000, 0).unwrap();
        for i in 0..n {
            tracker.tick(&store, t0 + Duration::seconds(i as i64));
        }
        tracker.shutdown(&store, t0 + Duration::seconds(n as i64));
        let all = store.sessions_between(t0, t0 + Duration::hours(1)).unwrap();
        let (away, work): (Vec<_>, Vec<_>) = all.into_iter().partition(|s| s.is_idle());
        (work, away.iter().map(|s| s.duration()).collect())
    }

    /// Oturumların (girdisiz mi, saniye) listesi.
    fn kinds(work: &[Session]) -> Vec<(bool, i64)> {
        work.iter()
            .map(|s| (s.passive, s.duration().num_seconds()))
            .collect()
    }

    #[test]
    fn watching_a_video_without_input_is_not_away() {
        let (work, away) = watch_video(true);
        // İzleme bitene kadar çalışma; son girdiden sonrası girdisiz izleme. Boşta yalnızca
        // video bittikten dönüşe kadar; dönüşle girdili oturum yeniden başlar.
        let t0 = Utc.timestamp_opt(1_700_000_000, 0).unwrap();
        assert_eq!(kinds(&work), [(false, 9), (true, 991), (false, 5)]);
        assert_eq!(work[1].started_at, t0 + Duration::seconds(9));
        assert_eq!(away.len(), 1);
        assert!(
            (away[0] - Duration::seconds(300)).num_seconds().abs() <= 2,
            "{away:?}"
        );
    }

    #[test]
    fn watching_can_be_turned_off() {
        let (work, away) = watch_video(false);
        assert_eq!(kinds(&work), [(false, 9), (false, 5)]);
        assert_eq!(away.len(), 1);
        assert!(
            (away[0] - Duration::seconds(1291)).num_seconds().abs() <= 2,
            "{away:?}"
        );
    }

    /// `Script`, görüşmeyle: `in_call(gözlem sırası)`.
    struct Calling(Script, u64, fn(u64) -> bool);

    impl ActivityProvider for Calling {
        type Error = Never;
        fn active_window(&mut self) -> Result<Option<ActiveWindow>, Never> {
            self.1 += 1;
            self.0.active_window()
        }
        fn idle_seconds(&mut self) -> Result<u64, Never> {
            self.0.idle_seconds()
        }
        fn call_apps(&mut self) -> CallApps {
            CallApps {
                microphone: if (self.2)(self.1) {
                    vec![
                        "com.microsoft.teams2".into(),
                        "com.globaldelight.Boom3D".into(),
                    ]
                } else {
                    vec!["com.globaldelight.Boom3D".into()]
                },
                display: Vec::new(),
            }
        }
    }

    fn run_call(detect_calls: bool) -> Vec<crate::calls::Call> {
        let store = Store::open_in_memory().unwrap();
        let n = 600;
        let privacy = PrivacySettings {
            detect_calls,
            ..PrivacySettings::default()
        };
        // Teams 100.–400. gözlemlerde mikrofonu kullanır; Boom 3D hep.
        let mut tracker = Tracker::new(
            Calling(Script::windows((0..n).map(|_| win("A"))), 0, |i| {
                (100..400).contains(&i)
            }),
            EngineConfig::default(),
            privacy,
        );
        let t0 = Utc.timestamp_opt(1_700_000_000, 0).unwrap();
        for i in 0..n {
            tracker.tick(&store, t0 + Duration::seconds(i as i64));
        }
        tracker.shutdown(&store, t0 + Duration::seconds(n as i64));
        store.calls_between(t0, t0 + Duration::hours(1)).unwrap()
    }

    #[test]
    fn calls_are_recorded_from_microphone_use_of_call_apps() {
        let calls = run_call(true);
        assert_eq!(calls.len(), 1, "{calls:?}");
        let c = &calls[0];
        assert_eq!(c.app_id, "com.microsoft.teams2");
        let t0 = Utc.timestamp_opt(1_700_000_000, 0).unwrap();
        // Yoklama 5 saniyede bir: uçlar en çok 5 sn kayar.
        assert!(
            (c.started_at - (t0 + Duration::seconds(99)))
                .num_seconds()
                .abs()
                <= 5
        );
        assert!(
            (c.ended_at - (t0 + Duration::seconds(399)))
                .num_seconds()
                .abs()
                <= 5
        );
        assert!(run_call(false).is_empty());
    }

    #[test]
    fn watching_counts_from_the_last_input_and_only_up_to_the_limit() {
        let mut w = Watching::default();
        assert_eq!(w.idle(100, false), 100);
        assert_eq!(w.idle(200, true), 0);
        // Video bitti: boşta süresi bitişten sayılır.
        assert_eq!(w.idle(260, false), 60);
        // Girdi oldu: eski izleme unutulur.
        assert_eq!(w.idle(5, false), 5);
        // Sınırdan sonra uyanık ekran sayılmaz; sınırdan sonrası boşta.
        assert_eq!(w.idle(WATCH_MAX_SECS, true), 0);
        assert_eq!(w.idle(WATCH_MAX_SECS + 600, true), 600);
    }

    #[test]
    fn away_does_not_reach_back_before_tracking_started() {
        let store = Store::open_in_memory().unwrap();
        // Açılışta kullanıcı 10 dakikadır boşta; 5 dakika sonra döner.
        let windows = (0..301).map(|_| win("A"));
        let idles: VecDeque<u64> = (0..301u64)
            .map(|i| if i < 300 { 600 + i } else { 0 })
            .collect();
        let mut tracker = Tracker::new(
            Script(windows.collect(), idles),
            EngineConfig::default(),
            PrivacySettings::default(),
        );
        let t0 = Utc.timestamp_opt(1_700_000_000, 0).unwrap();
        for i in 0..301 {
            tracker.tick(&store, t0 + Duration::seconds(i));
        }
        let away: Vec<_> = store
            .sessions_between(t0 - Duration::hours(1), t0 + Duration::hours(1))
            .unwrap()
            .into_iter()
            .filter(|s| s.is_idle())
            .collect();
        assert_eq!(away.len(), 1);
        assert_eq!(away[0].started_at, t0);
    }

    #[test]
    fn paused_tracker_does_not_read_windows() {
        let store = Store::open_in_memory().unwrap();
        let privacy = PrivacySettings {
            paused: true,
            ..Default::default()
        };
        let mut tracker = Tracker::new(
            Script::windows([win("A"), win("A")]),
            EngineConfig::default(),
            privacy,
        );
        let t0 = Utc.timestamp_opt(1_700_000_000, 0).unwrap();
        for i in 0..2 {
            tracker.tick(&store, t0 + Duration::seconds(i));
        }
        assert!(tracker.current().is_none());
        // Gözlemler tüketilmedi: sağlayıcıya hiç sorulmadı.
        assert_eq!(tracker.provider.0.len(), 2);
    }

    /// Başlığı yalnızca izin verildiğinde dolduran sağlayıcı; kararları kaydeder.
    struct TitleProbe(Vec<(String, bool)>);

    impl ActivityProvider for TitleProbe {
        type Error = Never;
        fn active_window(&mut self) -> Result<Option<ActiveWindow>, Never> {
            unreachable!("takipçi başlık iznini sormalı")
        }
        fn active_window_with(
            &mut self,
            read_title: &dyn Fn(&str) -> bool,
        ) -> Result<Option<ActiveWindow>, Never> {
            let app = ["com.test.Pass", "com.test.Mail", "com.test.Code"][self.0.len() % 3];
            let read = read_title(app);
            self.0.push((app.to_string(), read));
            Ok(Some(ActiveWindow {
                app_id: app.into(),
                app_name: app.into(),
                title: if read {
                    "gizli değil".into()
                } else {
                    String::new()
                },
                url: None,
            }))
        }
        fn idle_seconds(&mut self) -> Result<u64, Never> {
            Ok(0)
        }
    }

    #[test]
    fn titles_of_excluded_and_hidden_apps_are_never_read() {
        let store = Store::open_in_memory().unwrap();
        let privacy = PrivacySettings {
            excluded_apps: vec!["com.test.Pass".into()],
            hidden_title_apps: vec!["COM.TEST.MAIL".into()],
            ..Default::default()
        };
        let mut tracker = Tracker::new(TitleProbe(Vec::new()), EngineConfig::default(), privacy);
        let t0 = Utc.timestamp_opt(1_700_000_000, 0).unwrap();
        for i in 0..3 {
            tracker.tick(&store, t0 + Duration::seconds(i));
        }
        let reads: Vec<bool> = tracker.provider.0.iter().map(|(_, r)| *r).collect();
        assert_eq!(reads, [false, false, true]);
    }

    #[test]
    fn overlay_keeps_current_session_and_flush_assigns_project() {
        let store = Store::open_in_memory().unwrap();
        let proj = crate::classify::Tag {
            id: "sd-app".into(),
            kind: crate::classify::TagKind::Project,
            name: "SD App".into(),
            color: 1,
        };
        store.upsert_tag(&proj, 0).unwrap();
        let mut tracker = Tracker::new(
            Script::windows([win("Code"), win("Kum"), win("Code")]),
            EngineConfig::default(),
            PrivacySettings::default(),
        );
        let t0 = Utc.timestamp_opt(1_700_000_000, 0).unwrap();
        // İlk saniye: "Code" oturumu başlar (henüz FLUSH_EVERY'ye ulaşmadı).
        tracker.tick(&store, t0);
        let first_id = tracker.current().unwrap().id;
        assert_eq!(tracker.current().unwrap().app_name, "Code");

        // Mini panel (overlay) açıkken gözlem: sağlayıcıdaki "Kum" okunmaz, "Code" bölünmez.
        let obs = tracker.observe_with_overlay(true);
        tracker.record(&store, t0 + Duration::seconds(1), obs);
        assert_eq!(tracker.current().unwrap().id, first_id);
        assert_eq!(tracker.current().unwrap().app_name, "Code");

        // Anlık oturum hemen diske yazılıp projeye atanır.
        let flushed = tracker.flush_current(&store).unwrap().unwrap();
        assert_eq!(flushed, first_id);
        store.set_project_for(&[flushed], Some(&proj.id)).unwrap();
        assert_eq!(
            store.session_project(first_id).unwrap().as_deref(),
            Some(proj.id.as_str())
        );

        // Periyodik flush (5. tik) elle atanan projeyi ezmez.
        for i in 2..=6 {
            let obs = tracker.observe_with_overlay(true);
            tracker.record(&store, t0 + Duration::seconds(i), obs);
        }
        assert_eq!(
            store.session_project(first_id).unwrap().as_deref(),
            Some(proj.id.as_str())
        );
    }

    #[test]
    fn sticky_project_continues_across_windows_until_idle_or_pause() {
        let store = Store::open_in_memory().unwrap();
        let proj = crate::classify::Tag {
            id: "sd-app".into(),
            kind: crate::classify::TagKind::Project,
            name: "SD App".into(),
            color: 1,
        };
        store.upsert_tag(&proj, 0).unwrap();

        let config = EngineConfig {
            idle_threshold: Duration::seconds(60),
            min_session: Duration::seconds(2),
            ..EngineConfig::default()
        };
        // 3s Code -> 3s Slack -> 3s Chrome -> idle (65s) -> 3s Mail -> 3s Notes (paused) -> 3s Term
        let windows = vec![
            win("Code"),
            win("Code"),
            win("Code"),
            win("Slack"),
            win("Slack"),
            win("Slack"),
            win("Chrome"),
            win("Chrome"),
            win("Chrome"),
            win("Chrome"), // idle tick
            win("Mail"),
            win("Mail"),
            win("Mail"),
            win("Notes"),
            win("Notes"),
            win("Notes"),
            win("Term"),
            win("Term"),
            win("Term"),
        ];
        let mut idles = vec![0; windows.len()];
        idles[9] = 65; // idle >= 60s
        let mut tracker = Tracker::new(
            Script(windows.into(), idles.into()),
            config,
            PrivacySettings::default(),
        );
        let t0 = Utc.timestamp_opt(1_700_000_000, 0).unwrap();

        // 0..3: Code başlar, proje sabitlenir.
        tracker.tick(&store, t0);
        let code_id = tracker.flush_current(&store).unwrap().unwrap();
        tracker.set_sticky_project(Some(proj.id.clone()), Some(t0));
        store.set_project_for(&[code_id], Some(&proj.id)).unwrap();
        tracker.mark_sticky_assigned(code_id);
        assert_eq!(tracker.sticky_started_at(), Some(t0));
        // Aynı projede geriye dönük ekleme başlangıcı geri çeker.
        let earlier = t0 - Duration::minutes(15);
        tracker.set_sticky_project(Some(proj.id.clone()), Some(earlier));
        assert_eq!(tracker.sticky_started_at(), Some(earlier));
        // Blok kaydedilince başlangıç ileri alınır.
        tracker.advance_sticky_start(t0 + Duration::seconds(5));
        assert_eq!(tracker.sticky_started_at(), Some(t0 + Duration::seconds(5)));

        for i in 1..9 {
            tracker.tick(&store, t0 + Duration::seconds(i));
        }
        assert_eq!(tracker.sticky_project(), Some("sd-app"));

        // 9. saniyede idle -> Chrome (6..10 sn = 4 sn) kapatılıp sd-app ile kaydedilir, sabitleme kalkar.
        tracker.tick(&store, t0 + Duration::seconds(75));
        assert_eq!(tracker.sticky_project(), None);

        // 76..79: Mail (idle sonrası -> projesiz kalmalı).
        for i in 76..79 {
            tracker.tick(&store, t0 + Duration::seconds(i));
        }

        // 79..82: Notes'ta tekrar sabitle, ardından duraklat -> sabitleme kalkmalı.
        tracker.tick(&store, t0 + Duration::seconds(79));
        let notes_id = tracker.flush_current(&store).unwrap().unwrap();
        tracker.set_sticky_project(Some(proj.id.clone()), Some(t0 + Duration::seconds(79)));
        store.set_project_for(&[notes_id], Some(&proj.id)).unwrap();
        tracker.mark_sticky_assigned(notes_id);
        tracker.tick(&store, t0 + Duration::seconds(80));
        tracker.tick(&store, t0 + Duration::seconds(81));
        tracker.set_privacy(PrivacySettings {
            paused: true,
            ..Default::default()
        });
        assert_eq!(tracker.sticky_project(), None);

        // Devam ettikten sonra Term projesiz kalmalı.
        tracker.set_privacy(PrivacySettings::default());
        for i in 82..85 {
            tracker.tick(&store, t0 + Duration::seconds(i));
        }
        tracker.shutdown(&store, t0 + Duration::seconds(85));

        let sessions = store
            .sessions_between(t0 - Duration::seconds(10), t0 + Duration::seconds(120))
            .unwrap();
        let proj_of = |app: &str| {
            sessions
                .iter()
                .find(|s| s.app_name == app)
                .and_then(|s| s.project_id.clone())
        };
        assert_eq!(proj_of("Code").as_deref(), Some("sd-app"));
        assert_eq!(proj_of("Slack").as_deref(), Some("sd-app"));
        assert_eq!(proj_of("Chrome").as_deref(), Some("sd-app"));
        assert_eq!(proj_of("Mail"), None);
        assert_eq!(proj_of("Notes").as_deref(), Some("sd-app"));
        assert_eq!(proj_of("Term"), None);
    }

    #[test]
    fn sticky_project_clears_after_overnight_sleep_and_when_away_recording_is_off() {
        let store = Store::open_in_memory().unwrap();
        let proj = crate::classify::Tag {
            id: "sd-app".into(),
            kind: crate::classify::TagKind::Project,
            name: "SD App".into(),
            color: 1,
        };
        store.upsert_tag(&proj, 0).unwrap();

        let config = EngineConfig {
            idle_threshold: Duration::seconds(60),
            min_session: Duration::seconds(1),
            max_gap: Duration::seconds(120),
            max_away: Some(Duration::seconds(300)),
        };
        let privacy = PrivacySettings {
            idle_max_minutes: 0,
            ..PrivacySettings::default()
        };
        let windows = vec![
            win("Code"),
            win("Code"),
            win("Code"),
            win("Mail"),
            win("Notes"),
        ];
        // 3. tikte boşta eşiği aşılır (idle=70s), ardından kullanıcı döner (idle=0);
        // `idle_max_minutes = 0` olduğu için boşta kaydı (away row) yazılmaz ama sabitleme düşmeli.
        let idles = vec![0, 0, 70, 0, 0];
        let mut tracker = Tracker::new(Script(windows.into(), idles.into()), config, privacy);
        let t0 = Utc.timestamp_opt(1_700_000_000, 0).unwrap();

        tracker.tick(&store, t0);
        let cid = tracker.flush_current(&store).unwrap().unwrap();
        tracker.set_sticky_project(Some(proj.id.clone()), Some(t0));
        store.set_project_for(&[cid], Some(&proj.id)).unwrap();
        tracker.mark_sticky_assigned(cid);
        tracker.tick(&store, t0 + Duration::seconds(2));
        assert_eq!(tracker.sticky_project(), Some("sd-app"));

        // Boşta eşiği aşılıp dönülünce away satırı üretilmese de sabitleme kalkar.
        tracker.tick(&store, t0 + Duration::seconds(75));
        assert_eq!(tracker.sticky_project(), None);
        tracker.tick(&store, t0 + Duration::seconds(80));
        tracker.tick(&store, t0 + Duration::seconds(85));
        tracker.shutdown(&store, t0 + Duration::seconds(90));

        let sessions = store
            .sessions_between(t0 - Duration::seconds(10), t0 + Duration::seconds(120))
            .unwrap();
        let mail = sessions.iter().find(|s| s.app_name == "Mail").unwrap();
        assert_eq!(mail.project_id, None);

        // 8 saatlik uyku (> max_away) durumunda Engine away_ended işaretini set etmeli.
        let mut engine = Engine::new(EngineConfig {
            max_gap: Duration::seconds(120),
            max_away: Some(Duration::seconds(300)),
            ..EngineConfig::default()
        });
        let c0 = crate::engine::Clocks {
            uptime: Some(std::time::Duration::from_secs(10)),
            elapsed: Some(std::time::Duration::from_secs(10)),
        };
        let c1 = crate::engine::Clocks {
            uptime: Some(std::time::Duration::from_secs(12)),
            elapsed: Some(std::time::Duration::from_secs(10 + 8 * 3600)),
        };
        engine.tick_with_clocks(t0, c0, win("Code"), 0);
        engine.tick_with_clocks(t0 + Duration::hours(8), c1, win("Mail"), 0);
        assert!(engine.take_away_ended(), "uyku sonrası away_ended dönmeli");
    }

    #[test]
    fn transient_wake_while_afk_does_not_start_phantom_passive_session() {
        let store = Store::open_in_memory().unwrap();
        // 0..10: aktif, 10..400: AFK, 400..420: AFK iken ekran kısa süre uyanık tutuluyor.
        let n = 420usize;
        let idles: VecDeque<u64> = (0..n as u64)
            .map(|i| if i < 10 { 0 } else { i - 9 })
            .collect();
        let mut tracker = Tracker::new(
            Awake(Script(vec![win("Browser"); n].into(), idles), 0, |i| {
                i >= 400
            }),
            EngineConfig {
                idle_threshold: Duration::seconds(300),
                ..EngineConfig::default()
            },
            PrivacySettings {
                count_watching: true,
                ..PrivacySettings::default()
            },
        );
        let t0 = Utc.timestamp_opt(1_700_000_000, 0).unwrap();
        for i in 0..n {
            let obs = tracker.observe();
            if i >= 400 {
                assert_eq!(
                    obs.passive, None,
                    "AFK iken geçici uyandırma pasif sayılmamalı"
                );
                assert!(obs.idle >= 300, "AFK iken boşta süresi sıfırlanmamalı");
            }
            tracker.record(&store, t0 + Duration::seconds(i as i64), obs);
        }
    }
}
