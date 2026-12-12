//! Arka plan takip iş parçacığı ve arayüzle paylaşılan durum.

use std::sync::Mutex;
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::time::Duration;

use chrono::{DateTime, Datelike, Days, Local, NaiveDate, Timelike, Utc};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;
use tracky_core::{
    Classifier, Coach, EngineConfig, Goals, Nudge, PrivacySettings, Report, Store, Tracker,
    UsageTotal,
};

use crate::tray;

/// Arayüze ve menü çubuğuna yansıyan anlık durum.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub paused: bool,
    pub current: Option<Current>,
    pub today_seconds: i64,
    /// Bugünün onaylanıp kaydedilmiş (projeli) zaman bloklarının toplam süresi (saniye).
    pub today_plan_seconds: i64,
    /// Menü çubuğundan sabitlenmiş proje (duraklatılana ya da boşta kalınana kadar sürer).
    pub sticky_project_id: Option<String>,
    /// Sabit proje oturumunun başlangıç zamanı (menü çubuğundan zaman bloğu kaydetmek için).
    pub sticky_started_at: Option<DateTime<Utc>>,
    /// Başka cihazlarda son birkaç dakikada etkinliği görülen oturumlar.
    pub other_devices: Vec<tracky_core::store::RemoteActivity>,
    /// macOS Erişilebilirlik izni eksik ya da geri alınmış.
    pub needs_permission: bool,
    pub error: Option<String>,
    /// Süreli duraklatmanın bitişi.
    pub paused_until: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Current {
    pub app_name: String,
    pub title: String,
    /// Şu anki oturumun başlangıç zamanı.
    pub started_at: DateTime<Utc>,
    /// Bu uygulamada bugün geçen toplam süre.
    pub app_seconds_today: i64,
    /// Şu anki oturumun (kurallara ya da elle atamaya göre) projesi.
    pub project: Option<CurrentProject>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrentProject {
    pub id: String,
    pub name: String,
    pub color: u8,
    /// Bu projede bugün geçen toplam süre.
    pub seconds_today: i64,
}

/// Hedef ve hatırlatıcı ayarlarının anahtarı.
pub const GOALS_KEY: &str = "goals";
/// Süreli duraklatmanın bitişi (yoksa süresiz).
pub const PAUSE_UNTIL_KEY: &str = "pause_until";
/// Haftalık özetin en son gösterildiği haftanın pazartesisi.
const WEEKLY_SENT_KEY: &str = "weekly_summary_week";
/// Aktarım hatırlatmasının en son yapıldığı haftanın pazartesisi.
const EXPORT_REMINDED_KEY: &str = "export_reminder_week";
/// Gün sonu özetinin en son gösterildiği gün.
const DAY_SUMMARY_SENT_KEY: &str = "day_summary_day";
/// Günlük hedef bildiriminin en son gösterildiği gün.
const GOAL_NOTIFIED_KEY: &str = "goal_notified_day";
/// Bildirilen bütçe eşikleri (anahtar → seviye); her eşik bir kez, yeniden açılışta da.
const BUDGET_NOTIFIED_KEY: &str = "budget_notified";
/// Yeni haftada bu kadar çalışılınca geçen haftanın özeti gösterilir.
const WEEKLY_AFTER_SECS: i64 = 5 * 60;
/// Geçen hafta bundan az çalışıldıysa özet gösterilmez (örn. ilk kurulum).
const WEEKLY_MIN_SECS: i64 = 60 * 60;

pub enum Command {
    SetPrivacy(PrivacySettings),
    /// Duraklatma ve süreli duraklatma bitişi tek atomik iletide: iki ayrı ileti yarışmaz.
    SetPause {
        privacy: PrivacySettings,
        until: Option<DateTime<Utc>>,
    },
    SetGoals(Goals),
    /// Devam eden oturuma anında proje atar ve duraklatılana ya da boşta kalınana kadar sabitler.
    /// `retro_minutes` verilirse son o kadar dakikadaki oturumlar da aynı projeye atanır.
    AssignCurrent {
        project_id: Option<String>,
        retro_minutes: Option<u32>,
        reply: std::sync::mpsc::SyncSender<Result<bool, String>>,
    },
    /// Menü çubuğundan zaman bloğu kaydedilince sonraki bloğun başlangıcını ileri taşır.
    AdvanceStickyStart(DateTime<Utc>),
    /// Verilen proje arşivlendiyse sabit proje işaretini kaldırır.
    ClearStickyIf(String),
    /// Menü çubuğu ve durum bilgisini hemen yeniler (ör. gün planı kaydedilince).
    Refresh,
    Shutdown,
}

pub struct Shared {
    pub store: Mutex<Store>,
    pub status: Mutex<Status>,
}

/// Durum (menü çubuğu, toplamlar) bu kadar gözlemde bir yeniden hesaplanır.
const REFRESH_EVERY: u32 = 5;
/// Kategori limitleri bu kadar gözlemde bir denetlenir (rapor sınıflandırması gerekir).
const LIMITS_EVERY: u32 = 30;
/// Sözleşme bütçeleri bu kadar gözlemde bir (~10 dk) denetlenir: tüm geçmiş toplanır.
const BUDGETS_EVERY: u32 = 600;

/// Bu bilgisayarın görüşmeleri kaydedip kaydetmediğini işler (mikrofonu kullanan uygulama
/// macOS'ta güç beyanlarından, Windows'ta gizlilik kaydından okunur): kaydetmeyen bilgisayarda
/// geçen toplantı yargılanmaz. Windows'ta sinyal bu bilgisayarda bir görüşmede görülene kadar
/// yargılanmaz (okuma çalışmıyorsa toplantılar yanlışlıkla "katılmadın" sayılmasın); o zamana
/// kadar `true` döner, görüşme görülünce [`prove_call_detection`] açar.
fn mark_call_detection(app: &AppHandle, privacy: &PrivacySettings) -> bool {
    let shared = app.state::<Shared>();
    let store = shared.store.lock().unwrap_or_else(|e| e.into_inner());
    let wanted = cfg!(any(target_os = "macos", windows)) && privacy.detect_calls;
    let proven = cfg!(target_os = "macos") || store.has_own_calls().unwrap_or(false);
    if let Err(e) = store.set_call_detection(wanted && proven) {
        log_error!("görüşme kaydı durumu yazılamadı: {e}");
    }
    wanted && !proven
}

/// İlk görüşme kaydedildiyse görüşme kaydını açar ([`mark_call_detection`]); açtıysa `true`.
fn prove_call_detection(store: &tracky_core::Store) -> bool {
    if !store.has_own_calls().unwrap_or(false) {
        return false;
    }
    match store.set_call_detection(true) {
        Ok(()) => {
            log_info!("görüşme algılama bu bilgisayarda çalışıyor; toplantı katılımı yargılanır");
            true
        }
        Err(e) => {
            log_error!("görüşme kaydı durumu yazılamadı: {e}");
            false
        }
    }
}

/// Son gözlemde girdi olmadan geçen süre (saniye); video ya da görüşme sürerken 0. Güncelleme
/// kimse bilgisayar başında değilken kurulsun diye ([`crate::updater`]).
static IDLE_SECS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
/// [`IDLE_SECS`]'in ölçüldüğü an (unix saniye).
static IDLE_SEEN_AT: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);
/// Bundan eski ölçüm bilinmiyor sayılır (0): uykudan uyanınca ilk gözleme kadar uykudan önceki
/// boşluk, takip bir platform çağrısında takılınca da eski değer okunmasın.
const IDLE_FRESH_SECS: i64 = 5;

pub fn idle_seconds() -> u64 {
    use std::sync::atomic::Ordering::Relaxed;
    let age = Utc::now().timestamp() - IDLE_SEEN_AT.load(Relaxed);
    if (0..=IDLE_FRESH_SECS).contains(&age) {
        IDLE_SECS.load(Relaxed)
    } else {
        0
    }
}

fn record_idle(secs: u64) {
    use std::sync::atomic::Ordering::Relaxed;
    IDLE_SECS.store(secs, Relaxed);
    IDLE_SEEN_AT.store(Utc::now().timestamp(), Relaxed);
}

/// Takibi çalıştırır ([`run`]). Takip beklenmedik bir hatayla (panik) çökerse günlüğe yazılır
/// ([`crate::applog::install_panic_hook`]), bir kez bildirilir ve ayarlar yeniden okunup takip
/// yeniden başlar; yoksa takip sessizce durur ve süre kaybolurdu. Üst üste çökerse bekleme
/// uzar (en çok bir dakika); beklerken kapanış isteği gelirse çıkar.
pub fn supervise(
    app: AppHandle,
    privacy: PrivacySettings,
    goals: Goals,
    pause_until: Option<DateTime<Utc>>,
    rx: Receiver<Command>,
) {
    let mut start = (privacy, goals, pause_until);
    let mut crashes = 0u32;
    loop {
        let (privacy, goals, pause_until) = start;
        let run = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            run(app.clone(), privacy, goals, pause_until, &rx)
        }));
        if run.is_ok() {
            return;
        }
        crashes += 1;
        log_error!("takip çöktü ({crashes}. kez); yeniden başlatılıyor");
        if crashes == 1 {
            let _ = app
                .notification()
                .builder()
                .title("Takip yeniden başlatıldı")
                .body("Beklenmedik bir hata takibi durdurdu; Kum takibi yeniden başlattı. Ayrıntı: Ayarlar → Sorun giderme.")
                .show();
        }
        let wait = Duration::from_secs(2u64.saturating_pow(crashes.min(6)).min(60));
        match rx.recv_timeout(wait) {
            Ok(Command::Shutdown) | Err(RecvTimeoutError::Disconnected) => return,
            // Beklerken gelen ayar ve duraklatma depoya da yazıldı: aşağıda yeniden okunur.
            _ => {}
        }
        start = current_settings(&app);
    }
}

/// Depodaki güncel gizlilik, hedef ve süreli duraklatma (takip yeniden başlarken).
fn current_settings(app: &AppHandle) -> (PrivacySettings, Goals, Option<DateTime<Utc>>) {
    let shared = app.state::<Shared>();
    let store = shared.store.lock().unwrap_or_else(|e| e.into_inner());
    let privacy = store.privacy_settings().unwrap_or_default();
    let goals = store
        .setting::<Goals>(GOALS_KEY)
        .ok()
        .flatten()
        .unwrap_or_default();
    let pause_until = store
        .setting::<Option<DateTime<Utc>>>(PAUSE_UNTIL_KEY)
        .ok()
        .flatten()
        .flatten()
        .filter(|_| privacy.paused);
    (privacy, goals, pause_until)
}

/// `rx` kapanana ya da `Shutdown` gelene kadar saniyede bir gözlem yapar.
fn run(
    app: AppHandle,
    privacy: PrivacySettings,
    mut goals: Goals,
    mut pause_until: Option<DateTime<Utc>>,
    rx: &Receiver<Command>,
) {
    let mut awaiting_call = mark_call_detection(&app, &privacy);
    let mut tracker = Tracker::new(
        tracky_platform::provider(),
        EngineConfig::default(),
        privacy,
    );
    let mut coach = Coach::new();
    let (mut weekly_sent, mut export_reminded): (Option<NaiveDate>, Option<NaiveDate>) = {
        let shared = app.state::<Shared>();
        let store = shared.store.lock().unwrap_or_else(|e| e.into_inner());
        // Gün içinde yeniden açıldı: bugün gösterilmiş bildirimler tekrarlanmasın. Açılış saatine
        // göre tahmin edilmez; yoksa 18.00'den sonra açılan günün özeti hiç gösterilmezdi.
        if let Some(day) = store
            .setting::<NaiveDate>(DAY_SUMMARY_SENT_KEY)
            .ok()
            .flatten()
        {
            coach.mark_summary_sent(day);
        }
        if let Some(day) = store.setting::<NaiveDate>(GOAL_NOTIFIED_KEY).ok().flatten() {
            coach.mark_goal_notified(day);
        }
        (
            store.setting(WEEKLY_SENT_KEY).ok().flatten(),
            store.setting(EXPORT_REMINDED_KEY).ok().flatten(),
        )
    };
    let mut limits_primed = false;
    let mut project_goals_primed = false;
    let mut budgets_checked = false;
    let mut tray_cache_at: Option<std::time::Instant> = None;
    let mut ticks = 0u32;
    // Günlüğe yalnızca değişimler yazılır (her saniye değil).
    let mut logged_error: Option<String> = None;
    let mut logged_permission = true;
    loop {
        let mut force = false;
        let handle_cmd = |cmd: Command,
                          awaiting_call: &mut bool,
                          tracker: &mut Tracker<tracky_platform::SystemProvider>,
                          goals: &mut Goals,
                          pause_until: &mut Option<DateTime<Utc>>,
                          force: &mut bool,
                          tray_cache_at: &mut Option<std::time::Instant>|
         -> bool {
            match cmd {
                Command::SetPrivacy(p) => {
                    *awaiting_call = mark_call_detection(&app, &p);
                    tracker.set_privacy(p);
                }
                Command::SetPause { privacy, until } => {
                    // Duraklatmadan önce henüz diske yazılmamış aktif oturuma sabitlenmiş projeyi
                    // yaz ki `set_privacy` sabitlemeyi temizlediğinde son saniyeler kaybolmasın.
                    if privacy.paused
                        && let Some(pid) = tracker.sticky_project().map(str::to_string)
                    {
                        let shared = app.state::<Shared>();
                        let store = shared.store.lock().unwrap_or_else(|e| e.into_inner());
                        if let Ok(Some(id)) = tracker.flush_current(&store) {
                            let _ = store.set_project_for(&[id], Some(&pid));
                        }
                    }
                    *awaiting_call = mark_call_detection(&app, &privacy);
                    tracker.set_privacy(privacy);
                    *pause_until = until;
                    *force = true;
                }
                Command::SetGoals(g) => {
                    *goals = g;
                    *tray_cache_at = None;
                    *force = true;
                }
                Command::AssignCurrent {
                    project_id,
                    retro_minutes,
                    reply,
                } => {
                    let clearing = project_id
                        .as_deref()
                        .is_none_or(|p| p == tracky_core::NO_PROJECT);
                    let mut undo_snap = None;
                    let res = {
                        let shared = app.state::<Shared>();
                        let store = shared.store.lock().unwrap_or_else(|e| e.into_inner());
                        let now = Utc::now();
                        let cur_start = tracker.current().map(|s| s.started_at);
                        let retro_from = retro_minutes
                            .filter(|&m| m > 0)
                            .map(|m| now - chrono::Duration::minutes(i64::from(m.min(180))));
                        let same_sticky =
                            !clearing && tracker.sticky_project() == project_id.as_deref();
                        // Aynı proje geriye dönük süre olmadan yeniden seçildiyse `AdvanceStickyStart`
                        // ile ileri alınan başlangıcı geri çekme.
                        let sticky_start = if same_sticky && retro_from.is_none() {
                            None
                        } else {
                            match (cur_start, retro_from) {
                                (Some(a), Some(b)) => Some(a.min(b)),
                                (Some(a), None) => Some(a),
                                (None, Some(b)) => Some(b),
                                (None, None) => Some(now),
                            }
                        };
                        match tracker.flush_current(&store) {
                            Ok(Some(id)) => {
                                if let Some(from) = retro_from {
                                    let snap_from = if cur_start.is_some_and(|c| c < from) {
                                        from
                                    } else {
                                        cur_start.map_or(from, |c| c.min(from))
                                    };
                                    undo_snap = store.snapshot_range(snap_from, now).ok();
                                }
                                let write_res = store.atomic(|s| {
                                    match retro_from {
                                        // Mevcut oturum `retro_from`'dan önce başladıysa yalnızca
                                        // `[retro_from, now)` dilimini bölüp ata (tüm eski oturumu ezme).
                                        Some(from) if cur_start.is_some_and(|c| c < from) => {
                                            s.set_project_between(
                                                from,
                                                now,
                                                project_id.as_deref(),
                                            )?;
                                        }
                                        Some(from) => {
                                            s.set_project_for(&[id], project_id.as_deref())?;
                                            s.set_project_between(
                                                from,
                                                now,
                                                project_id.as_deref(),
                                            )?;
                                        }
                                        None => {
                                            s.set_project_for(&[id], project_id.as_deref())?;
                                        }
                                    }
                                    Ok(())
                                });
                                write_res
                                    .map(|()| {
                                        tracker
                                            .set_sticky_project(project_id.clone(), sticky_start);
                                        if tracker.sticky_project().is_some() {
                                            tracker.mark_sticky_assigned(id);
                                        }
                                        true
                                    })
                                    .map_err(|e| e.to_string())
                            }
                            Ok(None) => {
                                if clearing && tracker.sticky_project().is_some() {
                                    tracker.set_sticky_project(None, None);
                                    Ok(true)
                                } else {
                                    Ok(false)
                                }
                            }
                            Err(e) => Err(e.to_string()),
                        }
                    };
                    if res.as_ref().is_ok_and(|&assigned| assigned) {
                        if let Some(snap) = undo_snap {
                            let undo = crate::edits::record(
                                &app,
                                vec![crate::edits::UndoOp::Sessions(snap)],
                            );
                            if let Some(m) = retro_minutes.filter(|&m| m > 0) {
                                app.state::<crate::edits::UndoLog>()
                                    .label(undo, format!("Son {m} dk projeye eklendi"));
                            }
                        }
                        *force = true;
                        let _ = app.emit("changed", ());
                        crate::sync::soon(&app);
                    }
                    let _ = reply.send(res);
                }
                Command::AdvanceStickyStart(at) => {
                    tracker.advance_sticky_start(at);
                    *force = true;
                }
                Command::ClearStickyIf(id) => {
                    if tracker.sticky_project() == Some(id.as_str()) {
                        tracker.set_sticky_project(None, None);
                        *force = true;
                    }
                }
                Command::Refresh => {
                    *tray_cache_at = None;
                    *force = true;
                }
                Command::Shutdown => return false,
            }
            true
        };
        match rx.recv_timeout(Duration::from_secs(1)) {
            Ok(cmd) => {
                if !handle_cmd(
                    cmd,
                    &mut awaiting_call,
                    &mut tracker,
                    &mut goals,
                    &mut pause_until,
                    &mut force,
                    &mut tray_cache_at,
                ) {
                    break;
                }
                // Kuyrukta birikmiş komutları da işle (atomik durum).
                while let Ok(next_cmd) = rx.try_recv() {
                    if !handle_cmd(
                        next_cmd,
                        &mut awaiting_call,
                        &mut tracker,
                        &mut goals,
                        &mut pause_until,
                        &mut force,
                        &mut tray_cache_at,
                    ) {
                        let shared = app.state::<Shared>();
                        let store = shared.store.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(e) = tracker.shutdown(&store, Utc::now()) {
                            log_error!("{e}");
                        }
                        return;
                    }
                }
            }
            Err(RecvTimeoutError::Disconnected) => break,
            Err(RecvTimeoutError::Timeout) => {}
        }

        // Süreli duraklatma doldu: takibe kendiliğinden devam et (updated_at ilerletmeden).
        if pause_until.is_some_and(|t| Utc::now() >= t) {
            pause_until = None;
            let shared = app.state::<Shared>();
            let store = shared.store.lock().unwrap_or_else(|e| e.into_inner());
            if let Ok(privacy) = store.set_paused_local(false) {
                let _ = store.save_setting(PAUSE_UNTIL_KEY, &None::<DateTime<Utc>>);
                tracker.set_privacy(privacy);
            }
            force = true;
        }

        // Platform çağrıları kilit dışında: yanıt vermeyen bir uygulama arayüzü kilitlemesin.
        let observation = tracker.observe_with_overlay(tray::popover_focused());
        let obs_idle = observation.idle();
        record_idle(obs_idle);
        let shared = app.state::<Shared>();
        let store = shared.store.lock().unwrap_or_else(|e| e.into_inner());
        let now = Utc::now();
        // Gece yarısı yarışı olmasın: bu tikteki tüm sorgular ve koç denetimleri aynı `now`dan türetilir.
        let local = now.with_timezone(&Local);
        let today = local.date_naive();
        let day_start = local_midnight(today);
        let week = week_start(today);
        let outcome = tracker.record(&store, now, observation);
        ticks = ticks.wrapping_add(1);
        if awaiting_call && ticks.is_multiple_of(LIMITS_EVERY) && prove_call_detection(&store) {
            awaiting_call = false;
        }
        if !force
            && !outcome.changed
            && outcome.error.is_none()
            && !ticks.is_multiple_of(REFRESH_EVERY)
        {
            continue;
        }
        // Menü çubuğu bütçe/hedef önbelleği ana iş parçacığı DIŞINDA güncellenir.
        if tray_cache_at.is_none_or(|at| at.elapsed() >= Duration::from_secs(60)) {
            if let Ok(budgets) = store.budgets(now) {
                let links = store.project_clients().unwrap_or_default();
                let goal_hours = (goals.daily_hours > 0.0 && goals.daily_hours <= 24.0)
                    .then_some(goals.daily_hours);
                tray::set_cache(budgets, links, goal_hours);
            }
            tray_cache_at = Some(std::time::Instant::now());
        }
        let totals = store.app_totals(day_start, now).unwrap_or_default();
        let day_end = local_midnight(today.checked_add_days(Days::new(1)).unwrap_or(today));
        let plan_seconds = today_plan_seconds(&store, day_start, day_end);
        let other_devices = store.other_active_devices(now, 5 * 60).unwrap_or_default();
        let project = tracker
            .current()
            .and_then(|s| current_project(&store, s, tracker.sticky_project(), day_start, now));
        let check_limits =
            !goals.limits.is_empty() && (!limits_primed || ticks.is_multiple_of(LIMITS_EVERY));
        let category_totals =
            check_limits.then(|| store.category_totals(day_start, now).unwrap_or_default());
        let check_projects = !goals.project_goals.is_empty()
            && (!project_goals_primed || ticks.is_multiple_of(LIMITS_EVERY));
        let project_totals = check_projects.then(|| {
            let mut totals = store
                .project_totals(local_midnight(week), now)
                .unwrap_or_default();
            // Arşivdeki projelerin hedefi bildirilmez.
            let archived = store.archived_projects().unwrap_or_default();
            totals.retain(|id, _| !archived.contains(id));
            totals
        });
        let budget_alerts = if !budgets_checked || ticks.is_multiple_of(BUDGETS_EVERY) {
            budgets_checked = true;
            due_budget_alerts(&store, now)
        } else {
            Vec::new()
        };
        let limit_names: std::collections::HashMap<String, String> =
            if check_limits || check_projects {
                store
                    .tags()
                    .unwrap_or_default()
                    .into_iter()
                    .map(|t| (t.id, t.name))
                    .collect()
            } else {
                Default::default()
            };
        drop(store);
        let cur_domain = tracker.current().and_then(|s| s.domain.clone());
        let status = Status {
            paused: tracker.privacy().paused,
            current: tracker.current().map(|s| Current {
                app_name: s.app_name.clone(),
                title: s.title.clone(),
                started_at: s.started_at,
                app_seconds_today: app_seconds(&totals, &s.app_id),
                project,
            }),
            today_seconds: totals.iter().map(|t| t.seconds).sum(),
            today_plan_seconds: plan_seconds,
            sticky_project_id: tracker.sticky_project().map(str::to_string),
            sticky_started_at: tracker.sticky_started_at(),
            other_devices,
            needs_permission: !tracky_platform::permissions().all_granted(),
            error: outcome.error,
            paused_until: pause_until.filter(|_| tracker.privacy().paused),
        };
        if status.error != logged_error {
            match &status.error {
                Some(e) => log_error!("takip: {e}"),
                None => log_info!("takip hatası düzeldi"),
            }
            logged_error = status.error.clone();
        }
        if status.needs_permission == logged_permission {
            logged_permission = !status.needs_permission;
            if status.needs_permission {
                log_error!("izin eksik: {:?}", tracky_platform::permissions());
            } else {
                log_info!("izinler tamam");
            }
        }
        // Menü güncellemesi ana iş parçacığında çalışıp sonucunu bekler; burada
        // beklersek kapanışta (ana iş parçacığı bizi beklerken) kilitlenirdik.
        let minute = local.hour() * 60 + local.minute();
        // Kullanıcı 1+ dakikadır boşta ise mola serisini uzatma (mola verince seri doğru sıfırlansın).
        let active = status.current.is_some() && !status.paused && obs_idle < 60;
        for nudge in coach.observe(&goals, now, active, today, status.today_seconds) {
            if matches!(nudge, Nudge::GoalReached { .. }) {
                remember_day(&app, GOAL_NOTIFIED_KEY, today);
            }
            notify(&app, &nudge, &limit_names);
        }
        let fg_cur = status
            .current
            .as_ref()
            .filter(|_| !status.paused && obs_idle < 60)
            .map(|c| (c.app_name.as_str(), c.title.as_str(), cur_domain.as_deref()));
        if let Some(nudge) = coach.observe_focus_guard(&goals, now, local.hour() as u8, fg_cur) {
            notify(&app, &nudge, &limit_names);
        }
        if coach
            .observe_summary(&goals, today, minute, status.today_seconds)
            .is_some()
        {
            remember_day(&app, DAY_SUMMARY_SENT_KEY, today);
            notify_day_summary(&app, &goals, day_start, now);
        }
        if goals.weekly_summary
            && status.today_seconds >= WEEKLY_AFTER_SECS
            && weekly_sent != Some(week)
        {
            weekly_sent = Some(week);
            notify_week_summary(&app, week);
        }
        if let Some(at) = goals.export_reminder_at
            && export_reminded != Some(week)
            && tracky_core::export_reminder_due(today, minute, at)
        {
            export_reminded = Some(week);
            // Önerileri hesaplamak (takvim dahil) saniyelik takibi bekletmesin.
            let handle = app.clone();
            let _ = std::thread::Builder::new()
                .name("kum-export-reminder".into())
                .spawn(move || notify_unexported(&handle, week, today));
        }
        if let Some(used) = project_totals {
            if std::mem::replace(&mut project_goals_primed, true) {
                for nudge in coach.observe_project_goals(&goals, week, &used) {
                    notify(&app, &nudge, &limit_names);
                }
            } else {
                // Hafta içinde yeniden açıldı: dolmuş hedefleri tekrar bildirme.
                coach.prime_project_goals(&goals, week, &used);
            }
        }
        for (alert, name, day_hours) in &budget_alerts {
            notify_budget(&app, alert, name, *day_hours);
        }
        if let Some(used) = category_totals {
            if std::mem::replace(&mut limits_primed, true) {
                for nudge in coach.observe_limits(&goals, today, &used) {
                    notify(&app, &nudge, &limit_names);
                }
            } else {
                // Gün içinde yeniden açıldı: geçilmiş eşikleri tekrar bildirme.
                coach.prime_limits(&goals, today, &used);
            }
        }

        let (handle, snapshot) = (app.clone(), status.clone());
        let _ = app.run_on_main_thread(move || tray::update(&handle, &snapshot));
        let _ = app.emit("status", &status);
        *shared.status.lock().unwrap_or_else(|e| e.into_inner()) = status;
    }

    let shared = app.state::<Shared>();
    let store = shared.store.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(e) = tracker.shutdown(&store, Utc::now()) {
        log_error!("{e}");
    }
}

/// Günde bir kez gösterilen bildirimin gününü kaydeder (yeniden açılışta tekrarlanmasın).
fn remember_day(app: &AppHandle, key: &str, day: NaiveDate) {
    let shared = app.state::<Shared>();
    let store = shared.store.lock().unwrap_or_else(|e| e.into_inner());
    if let Err(e) = store.save_setting(key, &day) {
        log_error!("bildirim günü kaydedilemedi: {e}");
    }
}

fn notify(app: &AppHandle, nudge: &Nudge, names: &std::collections::HashMap<String, String>) {
    let name = |id: &str| names.get(id).cloned().unwrap_or_else(|| "Kategori".into());
    let (title, body) = match nudge {
        Nudge::TakeBreak { minutes } => (
            "Mola zamanı".to_string(),
            format!(
                "{} kesintisiz çalışıyorsun. Birkaç dakika ara ver, gözlerini dinlendir.",
                format_duration(minutes * 60)
            ),
        ),
        Nudge::GoalReached { seconds } => (
            "Günlük hedefe ulaştın".to_string(),
            format!("Bugün {} çalıştın. Tebrikler!", format_duration(*seconds)),
        ),
        Nudge::LimitNear {
            category_id,
            limit,
            used,
        } => (
            format!("{} limitine yaklaştın", name(category_id)),
            format!(
                "Bugün {} / {} kullandın. {} kaldı.",
                format_duration(*used),
                format_duration(*limit),
                format_duration(limit - used)
            ),
        ),
        Nudge::LimitReached { category_id, limit } => (
            format!("{} limiti doldu", name(category_id)),
            format!("Bugünkü {} sınırına ulaştın.", format_duration(*limit)),
        ),
        // İçeriği rapordan hazırlanır: notify_day_summary.
        Nudge::DaySummary => return,
        Nudge::ProjectGoalReached { project_id, target } => (
            format!("{} haftalık hedefi doldu", name(project_id)),
            format!("Bu hafta {} çalıştın. Tebrikler!", format_duration(*target)),
        ),
        Nudge::FocusGuard { target, minutes } => (
            "Odak koruması".to_string(),
            format!("{minutes} dakikadır {target} üzerinde zaman geçiriyorsun — işe dönelim mi?"),
        ),
    };
    match nudge {
        Nudge::TakeBreak { .. } | Nudge::FocusGuard { .. } => {}
        Nudge::ProjectGoalReached { .. } => crate::navigate_on_focus(app, "week"),
        _ => crate::navigate_on_focus(app, "day"),
    }
    if let Err(e) = app.notification().builder().title(title).body(body).show() {
        log_error!("bildirim gösterilemedi: {e}");
    }
}

/// Yeni geçilen bütçe eşikleri: (uyarı, proje ya da müşteri adı, gün saati). Bildirilen eşikler
/// hemen kaydedilir (bildirim gösterilemese de tekrarlanmaz).
fn due_budget_alerts(
    store: &Store,
    now: DateTime<Utc>,
) -> Vec<(tracky_core::budget::BudgetAlert, String, f64)> {
    let budgets = match store.budgets(now) {
        Ok(b) => b,
        Err(e) => {
            log_error!("bütçeler hesaplanamadı: {e}");
            return Vec::new();
        }
    };
    let mut notified: std::collections::BTreeMap<String, tracky_core::budget::BudgetLevel> = store
        .setting(BUDGET_NOTIFIED_KEY)
        .ok()
        .flatten()
        .unwrap_or_default();
    let before = notified.clone();
    let archived = store.archived_projects().unwrap_or_default();
    let alerts = tracky_core::budget::budget_alerts(&budgets, &archived, &mut notified);
    if notified != before
        && let Err(e) = store.save_setting(BUDGET_NOTIFIED_KEY, &notified)
    {
        log_error!("bütçe bildirimi kaydedilemedi: {e}");
    }
    if alerts.is_empty() {
        return Vec::new();
    }
    let tags = store.tags().unwrap_or_default();
    let clients = store.clients().unwrap_or_default();
    alerts
        .into_iter()
        .map(|a| {
            let name = if a.client {
                clients
                    .iter()
                    .find(|c| c.id == a.id)
                    .map(|c| c.name.clone())
            } else {
                tags.iter().find(|t| t.id == a.id).map(|t| t.name.clone())
            };
            (a, name.unwrap_or_else(|| "Proje".into()), budgets.day_hours)
        })
        .collect()
}

/// Bütçenin %80'i ya da tamamı kullanıldı.
fn notify_budget(
    app: &AppHandle,
    alert: &tracky_core::budget::BudgetAlert,
    name: &str,
    day_hours: f64,
) {
    use tracky_core::budget::{BudgetLevel, format_days};
    let days = |secs: i64| format_days(secs as f64 / (day_hours * 3600.0));
    let (title, body) = match alert.level {
        BudgetLevel::Near => (
            format!("{name} bütçesinin %80'i doldu"),
            format!(
                "{} / {} adam-gün kullanıldı; {} adam-gün kaldı.",
                days(alert.used_seconds),
                days(alert.budget_seconds),
                days(alert.budget_seconds - alert.used_seconds)
            ),
        ),
        BudgetLevel::Reached => (
            format!("{name} bütçesi doldu"),
            format!(
                "Anlaşılan {} adam-günün tamamı kullanıldı ({} adam-gün).",
                days(alert.budget_seconds),
                days(alert.used_seconds)
            ),
        ),
    };
    crate::navigate_on_focus(app, if alert.client { "clients" } else { "projects" });
    if let Err(e) = app.notification().builder().title(title).body(body).show() {
        log_error!("bildirim gösterilemedi: {e}");
    }
}

/// Gün sonu özeti bildirimi; içerik bugünün raporundan.
fn notify_day_summary(
    app: &AppHandle,
    goals: &Goals,
    day_start: DateTime<Utc>,
    now: DateTime<Utc>,
) {
    let report = {
        let shared = app.state::<Shared>();
        let store = shared.store.lock().unwrap_or_else(|e| e.into_inner());
        store.report(day_start, now, &[day_start], false)
    };
    crate::navigate_on_focus(app, "day");
    let result = match report {
        Ok(r) => app
            .notification()
            .builder()
            .title("Bugünün özeti")
            .body(day_summary_body(&r, goals))
            .show(),
        Err(e) => {
            log_error!("gün özeti hazırlanamadı: {e}");
            return;
        }
    };
    if let Err(e) = result {
        log_error!("bildirim gösterilemedi: {e}");
    }
}

/// Toplam süre, hedef yüzdesi ve en çok zaman alan kategori.
fn day_summary_body(report: &Report, goals: &Goals) -> String {
    let mut first = format!("{} çalıştın", format_duration(report.total_seconds));
    let target = goals.daily_seconds();
    if target > 0 {
        first += &format!(" · hedef %{}", report.total_seconds * 100 / target);
    }
    let second = top_category(report);
    join_lines(first, second.into_iter().collect())
}

/// "En çok: Geliştirme (4sa)"
fn top_category(report: &Report) -> Option<String> {
    let top = report.categories.iter().max_by_key(|b| b.seconds)?;
    let name = top
        .id
        .as_ref()
        .and_then(|id| report.tags.iter().find(|t| &t.id == id))
        .map_or("Kategorisiz", |t| t.name.as_str());
    Some(format!("En çok: {name} ({})", format_duration(top.seconds)))
}

/// İlk satır ve (varsa) ` · ` ile birleştirilmiş ikinci satır.
fn join_lines(first: String, second: Vec<String>) -> String {
    if second.is_empty() {
        first
    } else {
        format!("{first}\n{}", second.join(" · "))
    }
}

/// Haftanın pazartesisi.
fn week_start(day: NaiveDate) -> NaiveDate {
    day - Days::new(u64::from(day.weekday().num_days_from_monday()))
}

/// Geçen haftanın (`week`'ten önceki 7 gün) özeti; gösterildiği hafta kaydedilir.
fn notify_week_summary(app: &AppHandle, week: NaiveDate) {
    let reports = {
        let shared = app.state::<Shared>();
        let store = shared.store.lock().unwrap_or_else(|e| e.into_inner());
        // Uygulama yeniden açılınca aynı hafta için tekrar gösterilmesin.
        let _ = store.save_setting(WEEKLY_SENT_KEY, &week);
        let range = |first: NaiveDate| {
            let starts: Vec<_> = (0..7u64)
                .map(|i| local_midnight(first + Days::new(i)))
                .collect();
            store.report(
                starts[0],
                local_midnight(first + Days::new(7)),
                &starts,
                false,
            )
        };
        range(week - Days::new(7)).and_then(|last| Ok((last, range(week - Days::new(14))?)))
    };
    let (last, before) = match reports {
        Ok(r) => r,
        Err(e) => {
            log_error!("haftalık özet hazırlanamadı: {e}");
            return;
        }
    };
    if last.total_seconds < WEEKLY_MIN_SECS {
        return;
    }
    crate::navigate_on_focus(app, "last-week");
    let result = app
        .notification()
        .builder()
        .title("Geçen haftanın özeti")
        .body(week_summary_body(&last, before.total_seconds))
        .show();
    if let Err(e) = result {
        log_error!("bildirim gösterilemedi: {e}");
    }
}

/// Bu hafta zaman çizelgesine aktarılmamış günleri hatırlatır (hiç yoksa sessiz kalır).
fn notify_unexported(app: &AppHandle, week: NaiveDate, today: NaiveDate) {
    let days = crate::timesheet::unexported_days(app, week, today);
    {
        let shared = app.state::<Shared>();
        let store = shared.store.lock().unwrap_or_else(|e| e.into_inner());
        // Uygulama yeniden açılınca aynı hafta için tekrar hatırlatılmasın.
        let _ = store.save_setting(EXPORT_REMINDED_KEY, &week);
    }
    let Some(body) = unexported_body(&days) else {
        return;
    };
    crate::navigate_on_focus(app, "timesheet");
    let result = app
        .notification()
        .builder()
        .title("Zaman çizelgesi")
        .body(body)
        .show();
    if let Err(e) = result {
        log_error!("bildirim gösterilemedi: {e}");
    }
}

fn unexported_body(days: &[NaiveDate]) -> Option<String> {
    let names: Vec<&str> = days
        .iter()
        .map(|d| WEEKDAYS[d.weekday().num_days_from_monday() as usize])
        .collect();
    match names.as_slice() {
        [] => None,
        [one] => Some(format!(
            "{one} gününün kayıtları henüz aktarılmadı. Zaman çizelgesinden gözden geçirip aktarabilirsin."
        )),
        _ => Some(format!(
            "Bu hafta {} gün henüz aktarılmadı: {}. Zaman çizelgesinden gözden geçirip aktarabilirsin.",
            names.len(),
            names.join(", ")
        )),
    }
}

const WEEKDAYS: [&str; 7] = [
    "Pazartesi",
    "Salı",
    "Çarşamba",
    "Perşembe",
    "Cuma",
    "Cumartesi",
    "Pazar",
];

/// Toplam, önceki haftaya göre değişim, en çok kategori ve en yoğun gün.
fn week_summary_body(report: &Report, previous_seconds: i64) -> String {
    let mut first = format!("{} çalıştın", format_duration(report.total_seconds));
    if previous_seconds > 0 {
        let pct = (report.total_seconds - previous_seconds) * 100 / previous_seconds;
        let sign = if pct >= 0 { "+" } else { "-" };
        first += &format!(" · önceki haftaya göre {sign}%{}", pct.abs());
    }
    let mut second: Vec<String> = top_category(report).into_iter().collect();
    if let Some(busiest) = report
        .days
        .iter()
        .filter(|d| d.seconds > 0)
        .max_by_key(|d| d.seconds)
    {
        let day = busiest
            .start
            .with_timezone(&Local)
            .weekday()
            .num_days_from_monday();
        second.push(format!("En yoğun gün: {}", WEEKDAYS[day as usize]));
    }
    join_lines(first, second)
}

/// Bugünün onaylanıp kaydedilmiş (projeli) zaman bloklarının toplam süresi (saniye).
/// Çakışan bloklar iki kez sayılmaz (`plan_between_non_overlapping`).
fn today_plan_seconds(store: &Store, day_start: DateTime<Utc>, day_end: DateTime<Utc>) -> i64 {
    let Ok(blocks) = store.plan_between_non_overlapping(day_start, day_end) else {
        return 0;
    };
    let Ok(tags) = store.tags() else {
        return 0;
    };
    let valid_tags: std::collections::HashSet<&str> = tags.iter().map(|t| t.id.as_str()).collect();
    blocks
        .iter()
        .filter_map(|b| {
            let pid = b.project_id.as_deref()?;
            if pid == tracky_core::NO_PROJECT || !valid_tags.contains(pid) {
                return None;
            }
            let a = b.start.max(day_start);
            let z = b.end.min(day_end);
            let ms = (z - a).num_milliseconds();
            (ms > 0).then_some((ms + 500) / 1000)
        })
        .sum()
}

/// Şu anki oturumun projesi ve projenin bugünkü süresi; projeye düşmüyorsa `None`.
fn current_project(
    store: &Store,
    session: &tracky_core::Session,
    sticky: Option<&str>,
    day_start: DateTime<Utc>,
    now: DateTime<Utc>,
) -> Option<CurrentProject> {
    let tags = store.tags().ok()?;
    let archived = store.archived_projects().unwrap_or_default();
    let mut session = session.clone();
    if let Ok(Some(pid)) = store.session_project(session.id) {
        if !archived.contains(&pid) {
            session.project_id = Some(pid);
        }
    } else if let Some(pid) = sticky
        && !archived.contains(pid)
    {
        session.project_id = Some(pid.to_string());
    }
    let id = Classifier::new(&tags, &store.rules().ok()?)
        .classify(&session)
        .project?;
    let tag = tags.into_iter().find(|t| t.id == id)?;
    // Projesi olmayan oturumlarda bugünün oturumları yeniden sınıflandırılmaz.
    let seconds_today = store
        .project_totals(day_start, now)
        .ok()?
        .get(&id)
        .copied()
        .unwrap_or(0);
    Some(CurrentProject {
        id,
        name: tag.name,
        color: tag.color,
        seconds_today,
    })
}

fn app_seconds(totals: &[UsageTotal], app_id: &str) -> i64 {
    totals
        .iter()
        .find(|t| t.key == app_id)
        .map_or(0, |t| t.seconds)
}

/// Günün yerel başlangıcı. Gece yarısı yaz saati geçişine denk gelip hiç
/// yaşanmıyorsa (örn. Şili, Paraguay) o günün ilk geçerli saati.
pub fn local_midnight(date: chrono::NaiveDate) -> DateTime<Utc> {
    (0..4)
        .filter_map(|h| {
            date.and_hms_opt(h, 0, 0)?
                .and_local_timezone(Local)
                .earliest()
        })
        .next()
        .map(|t| t.with_timezone(&Utc))
        .unwrap_or_else(|| date.and_hms_opt(0, 0, 0).unwrap_or_default().and_utc())
}

/// "23dk", "1sa 5dk", "<1dk"
pub fn format_duration(secs: i64) -> String {
    let (h, m) = (secs / 3600, secs % 3600 / 60);
    match (h, m) {
        (0, 0) => "<1dk".into(),
        (0, m) => format!("{m}dk"),
        (h, 0) => format!("{h}sa"),
        (h, m) => format!("{h}sa {m}dk"),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        IDLE_SEEN_AT, day_summary_body, format_duration, idle_seconds, record_idle,
        unexported_body, week_start, week_summary_body,
    };
    use chrono::{Local, NaiveDate, TimeZone, Utc};
    use tracky_core::report::Bucket;
    use tracky_core::report::DayBucket;
    use tracky_core::{Goals, Report, Tag, TagKind};

    #[test]
    fn a_stale_idle_reading_does_not_count() {
        record_idle(700);
        assert_eq!(idle_seconds(), 700);
        // Uykudan önceki (ya da takılan takibin) ölçümü.
        IDLE_SEEN_AT.fetch_sub(3600, std::sync::atomic::Ordering::Relaxed);
        assert_eq!(idle_seconds(), 0);
    }

    #[test]
    fn formats_durations() {
        assert_eq!(format_duration(30), "<1dk");
        assert_eq!(format_duration(23 * 60 + 5), "23dk");
        assert_eq!(format_duration(3600), "1sa");
        assert_eq!(format_duration(3600 + 5 * 60), "1sa 5dk");
    }

    #[test]
    fn day_summary_names_top_category() {
        let mut report = Report {
            total_seconds: 6 * 3600,
            categories: vec![
                Bucket {
                    id: None,
                    seconds: 600,
                },
                Bucket {
                    id: Some("dev".into()),
                    seconds: 4 * 3600,
                },
            ],
            tags: vec![Tag {
                id: "dev".into(),
                kind: TagKind::Category,
                name: "Geliştirme".into(),
                color: 1,
            }],
            ..Default::default()
        };
        assert_eq!(
            day_summary_body(&report, &Goals::default()),
            "6sa çalıştın · hedef %75\nEn çok: Geliştirme (4sa)"
        );
        let no_goal = Goals {
            daily_hours: 0.0,
            ..Goals::default()
        };
        report.categories.clear();
        assert_eq!(day_summary_body(&report, &no_goal), "6sa çalıştın");
    }

    #[test]
    fn unexported_reminder_names_the_days() {
        let d = |day| NaiveDate::from_ymd_opt(2026, 9, day).unwrap();
        assert_eq!(unexported_body(&[]), None);
        assert!(
            unexported_body(&[d(28)])
                .unwrap()
                .starts_with("Pazartesi gününün")
        );
        let body = unexported_body(&[d(28), d(30)]).unwrap();
        assert!(body.contains("2 gün"), "{body}");
        assert!(body.contains("Pazartesi, Çarşamba"), "{body}");
    }

    #[test]
    fn week_starts_on_monday() {
        let d = |y, m, day| NaiveDate::from_ymd_opt(y, m, day).unwrap();
        assert_eq!(week_start(d(2026, 10, 3)), d(2026, 9, 28)); // cumartesi
        assert_eq!(week_start(d(2026, 9, 28)), d(2026, 9, 28)); // pazartesi
        assert_eq!(week_start(d(2026, 10, 4)), d(2026, 9, 28)); // pazar
    }

    #[test]
    fn week_summary_compares_and_names_busiest_day() {
        let day = |d: u32, secs: i64| DayBucket {
            // Yerel öğle: hangi saat diliminde çalışırsa çalışsın aynı güne düşer.
            start: Local
                .with_ymd_and_hms(2026, 9, d, 12, 0, 0)
                .unwrap()
                .with_timezone(&Utc),
            seconds: secs,
            categories: vec![],
        };
        let mut report = Report {
            total_seconds: 30 * 3600,
            days: vec![day(21, 4 * 3600), day(22, 9 * 3600), day(23, 0)],
            ..Default::default()
        };
        assert_eq!(
            week_summary_body(&report, 25 * 3600),
            "30sa çalıştın · önceki haftaya göre +%20\nEn yoğun gün: Salı"
        );
        assert_eq!(
            week_summary_body(&report, 40 * 3600),
            "30sa çalıştın · önceki haftaya göre -%25\nEn yoğun gün: Salı"
        );
        report.days.clear();
        assert_eq!(week_summary_body(&report, 0), "30sa çalıştın");
    }
}
