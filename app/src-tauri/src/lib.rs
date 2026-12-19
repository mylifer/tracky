//! Kum masaüstü uygulaması: menü çubuğunda yaşayan zaman takipçisi.

#[macro_use]
mod applog;
mod ai;
mod backup;
mod calendar;
mod client_report;
mod commands;
mod deeplink;
#[cfg(target_os = "macos")]
mod dock;
mod edits;
mod effects;
mod google;
mod icons;
mod retention;
mod secrets;
mod shortcut;
mod sync;
mod timesheet;
mod tracking;
mod tray;
mod updater;

use std::sync::Mutex;
use std::sync::mpsc::{self, Sender};
use std::thread::JoinHandle;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, RunEvent, WindowEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tracky_core::Store;

use tracking::{Command, Shared, Status};
use tray::TrayItems;

/// Otomatik başlatmada pencere açılmasın diye verilen argüman.
const HIDDEN_ARG: &str = "--hidden";
const ONBOARDED_KEY: &str = "onboarded";
/// Otomatik başlatma ilk çalıştırmada bir kez açılır; sonra kullanıcının seçimi korunur.
const AUTOSTART_INIT_KEY: &str = "autostart_initialized";
/// Görünüm tercihi: "system", "light" ya da "dark".
const THEME_KEY: &str = "theme";
/// Uygulama simgesi: "kobalt" (paketteki varsayılan), "kum", "kobalt-solid", "kum-solid" ya da "siyah".
/// Cihaza özgüdür, eşitlenmez.
const APP_ICON_KEY: &str = "app_icon";
/// macOS'ta simge önbelleğinin en son hangi paket simgesi için sıfırlandığı (simgenin
/// SHA-256 özetinin başı; `dock::refresh_icon_cache`).
#[cfg(target_os = "macos")]
const ICON_CACHE_KEY: &str = "icon_cache_digest";
/// Simgeler çalışırken macOS'ta Dock'a, Windows'ta pencereye (görev çubuğu) uygulanır.
/// Kobalt paketteki varsayılan simgedir (`icon.icns` / `icon.png`).
const KOBALT_ICON: &[u8] = include_bytes!("../icons/app-icon-kobalt.png");
const KUM_ICON: &[u8] = include_bytes!("../icons/app-icon-kum.png");
const KOBALT_SOLID_ICON: &[u8] = include_bytes!("../icons/app-icon-kobalt-solid.png");
const KUM_SOLID_ICON: &[u8] = include_bytes!("../icons/app-icon-kum-solid.png");
const SIYAH_ICON: &[u8] = include_bytes!("../icons/app-icon-siyah.png");
const BEYAZ_ICON: &[u8] = include_bytes!("../icons/app-icon-beyaz.png");

/// Takip iş parçacığına erişim; kapanışta son oturumun yazılmasını bekleriz.
pub(crate) struct Worker {
    pub(crate) tx: Sender<Command>,
    handle: Mutex<Option<JoinHandle<()>>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppStatus {
    platform: &'static str,
    accessibility: bool,
    onboarded: bool,
    autostart: bool,
    /// Pencere malzemesi: "vibrancy", "mica" ya da "none".
    effect: &'static str,
    /// Görünüm tercihi: "system", "light" ya da "dark".
    theme: String,
    /// Uygulama simgesi: "kobalt", "kum", "kobalt-solid", "kum-solid" ya da "siyah".
    app_icon: String,
    tracking: Status,
}

#[tauri::command]
async fn get_status(app: AppHandle) -> Result<AppStatus, String> {
    let shared = app.state::<Shared>();
    let (onboarded, theme, app_icon) = {
        let store = lock(&shared.store);
        (
            store
                .setting::<bool>(ONBOARDED_KEY)
                .map_err(|e| e.to_string())?
                .unwrap_or(false),
            theme_setting(&store),
            app_icon_setting(&store),
        )
    };
    Ok(AppStatus {
        platform: std::env::consts::OS,
        accessibility: tracky_platform::permissions().accessibility,
        onboarded,
        autostart: app.autolaunch().is_enabled().unwrap_or(false),
        effect: app.state::<effects::WindowEffect>().0,
        theme,
        app_icon,
        tracking: lock(&shared.status).clone(),
    })
}

fn theme_setting(store: &Store) -> String {
    store
        .setting::<String>(THEME_KEY)
        .ok()
        .flatten()
        .filter(|t| matches!(t.as_str(), "light" | "dark"))
        .unwrap_or_else(|| "system".into())
}

/// Pencerenin (ve macOS vibrancy / Windows Mica malzemesinin) temasını uygular.
fn apply_theme(app: &AppHandle, theme: &str) {
    let theme = match theme {
        "light" => Some(tauri::Theme::Light),
        "dark" => Some(tauri::Theme::Dark),
        _ => None,
    };
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_theme(theme);
    }
    if let Some(popover) = app.get_webview_window("popover") {
        let _ = popover.set_theme(theme);
    }
}

/// Başka cihazdan ayar geldikten sonra: takibin ve pencerenin kullandığı ayarları yeniden
/// okur (diğerleri her kullanımda depodan okunur).
pub(crate) fn reload_synced_settings(app: &AppHandle) {
    let shared = app.state::<Shared>();
    let (privacy, goals, theme) = {
        let store = lock(&shared.store);
        (
            store.privacy_settings().ok(),
            store
                .setting::<tracky_core::Goals>(tracking::GOALS_KEY)
                .ok()
                .map(Option::unwrap_or_default),
            theme_setting(&store),
        )
    };
    let tx = &app.state::<Worker>().tx;
    if let Some(privacy) = privacy {
        let _ = tx.send(Command::SetPrivacy(privacy));
    }
    if let Some(goals) = goals {
        let _ = tx.send(Command::SetGoals(goals));
    }
    apply_theme(app, &theme);
    calendar::on_synced_settings(app);
    let _ = app.emit("settings-changed", ());
}

/// Görünüm tercihini kaydeder ve pencereye uygular.
#[tauri::command]
async fn set_theme(app: AppHandle, theme: String) -> Result<(), String> {
    let theme = match theme.as_str() {
        "light" | "dark" => theme,
        _ => "system".to_string(),
    };
    lock(&app.state::<Shared>().store)
        .save_setting(THEME_KEY, &theme)
        .map_err(|e| e.to_string())?;
    apply_theme(&app, &theme);
    Ok(())
}

fn normalize_app_icon(icon: &str) -> &'static str {
    match icon {
        "kobalt" => "kobalt",
        "kum" => "kum",
        "kobalt-solid" => "kobalt-solid",
        "kum-solid" => "kum-solid",
        "siyah" => "siyah",
        "beyaz" => "beyaz",
        _ => "kobalt",
    }
}

fn app_icon_bytes(icon: &str) -> &'static [u8] {
    match icon {
        "kum" => KUM_ICON,
        "kobalt-solid" => KOBALT_SOLID_ICON,
        "kum-solid" => KUM_SOLID_ICON,
        "siyah" => SIYAH_ICON,
        "beyaz" => BEYAZ_ICON,
        _ => KOBALT_ICON,
    }
}

fn app_icon_setting(store: &Store) -> String {
    store
        .setting::<String>(APP_ICON_KEY)
        .ok()
        .flatten()
        .map(|i| normalize_app_icon(&i).into())
        .unwrap_or_else(|| "kobalt".into())
}

/// Seçilen simgeyi uygular: macOS'ta Dock ve Finder (bkz. `dock::set_finder_icon`),
/// Windows'ta pencere ve görev çubuğu (kısayollarda paketteki simge görünür). Varsayılan Kobalt
/// için de Dock'a görsel açıkça verilir (bkz. `dock::set_app_icon`).
fn apply_app_icon(app: &AppHandle, icon: &str, force: bool) {
    let icon = normalize_app_icon(icon);
    let png = app_icon_bytes(icon);
    #[cfg(target_os = "macos")]
    {
        let custom = (icon != "kobalt").then_some(png);
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            dock::set_app_icon(png);
            dock::set_finder_icon(&handle, custom, force);
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = force;
        let Some(window) = app.get_webview_window("main") else {
            return;
        };
        if let Ok(image) = tauri::image::Image::from_bytes(png) {
            let _ = window.set_icon(image);
        }
    }
}

/// Uygulama simgesini kaydeder ve hemen uygular.
#[tauri::command]
async fn set_app_icon(app: AppHandle, icon: String) -> Result<(), String> {
    let icon = normalize_app_icon(&icon).to_string();
    lock(&app.state::<Shared>().store)
        .save_setting(APP_ICON_KEY, &icon)
        .map_err(|e| e.to_string())?;
    apply_app_icon(&app, &icon, true);
    Ok(())
}

/// Kullanıcının isteğiyle macOS simge önbelleğini, Finder'ı ve Dock'u yeniler (otomatik çağrılmaz).
#[tauri::command]
fn refresh_finder_icons() {
    #[cfg(target_os = "macos")]
    dock::refresh_icon_cache(&["Finder", "Dock"]);
}

/// Menü çubuğu mini panelini kapatır ve ana pencereyi (isteğe bağlı bir sayfayla) açar.
#[tauri::command]
fn open_from_popover(app: AppHandle, target: Option<String>) {
    tray::set_popover_focused(false);
    if let Some(p) = app.get_webview_window("popover") {
        let _ = p.hide();
    }
    if let Some(t) = target {
        navigate(&app, &t);
    } else {
        show_main_window(&app);
    }
}

/// macOS'ta sistem izin penceresini gösterir.
#[tauri::command]
fn request_accessibility() -> bool {
    tracky_platform::request_permissions().accessibility
}

/// Sistem Ayarları > Gizlilik ve Güvenlik > Erişilebilirlik bölümünü açar.
#[tauri::command]
fn open_accessibility_settings() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    std::process::Command::new("open")
        .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
async fn set_autostart(app: AppHandle, enabled: bool) -> Result<(), String> {
    set_autostart_inner(&app, enabled)
}

#[tauri::command]
async fn set_paused(app: AppHandle, paused: bool) -> Result<(), String> {
    set_paused_inner(&app, paused)
}

/// `minutes` dakika duraklatır; `None` yarına (yerel gece yarısına) kadar.
#[tauri::command]
async fn pause_for(app: AppHandle, minutes: Option<u32>) -> Result<(), String> {
    pause_inner(&app, true, Some(pause_end(minutes)))
}

pub(crate) fn pause_end(minutes: Option<u32>) -> chrono::DateTime<chrono::Utc> {
    match minutes {
        Some(m) => chrono::Utc::now() + chrono::Duration::minutes(i64::from(m.clamp(1, 24 * 60))),
        None => {
            let tomorrow = chrono::Local::now().date_naive() + chrono::Days::new(1);
            tracking::local_midnight(tomorrow)
        }
    }
}

#[tauri::command]
async fn complete_onboarding(app: AppHandle) -> Result<(), String> {
    lock(&app.state::<Shared>().store)
        .save_setting(ONBOARDED_KEY, &true)
        .map_err(|e| e.to_string())
}

/// Kum'un kendi izinleriyle ham gözlem; başlık okunamıyorsa nedenini gösterir.
#[tauri::command]
async fn diagnose() -> String {
    tracky_platform::diagnose()
}

pub(crate) fn set_autostart_inner(app: &AppHandle, enabled: bool) -> Result<(), String> {
    let manager = app.autolaunch();
    let result = if enabled {
        manager.enable()
    } else {
        manager.disable()
    };
    result.map_err(|e| e.to_string())?;
    if let Some(items) = tray::items(app) {
        let _ = items.autostart.set_checked(enabled);
    }
    Ok(())
}

/// Duraklatma gizlilik ayarının parçasıdır; kalıcıdır ve uygulama yeniden açıldığında korunur.
pub(crate) fn set_paused_inner(app: &AppHandle, paused: bool) -> Result<(), String> {
    pause_inner(app, paused, None)
}

/// `until` verilirse takip o ana kadar duraklar, sonra kendiliğinden sürer.
pub(crate) fn pause_inner(
    app: &AppHandle,
    paused: bool,
    until: Option<chrono::DateTime<chrono::Utc>>,
) -> Result<(), String> {
    let until = until.filter(|_| paused);
    let shared = app.state::<Shared>();
    let privacy = {
        let store = lock(&shared.store);
        // `set_paused_local`: `settings.privacy.updated_at`'i ilerletmeden yalnızca bu cihazın
        // `paused` durumunu günceller (başka Mac'teki daha yeni gizlilik ayarlarını ezmez).
        let privacy = store.set_paused_local(paused).map_err(|e| e.to_string())?;
        store
            .save_setting(tracking::PAUSE_UNTIL_KEY, &until)
            .map_err(|e| e.to_string())?;
        privacy
    };
    app.state::<Worker>()
        .tx
        .send(Command::SetPause { privacy, until })
        .map_err(|e| e.to_string())?;
    let status = {
        let mut status = lock(&shared.status);
        status.paused = paused;
        status.paused_until = until;
        if paused {
            status.current = None;
        }
        status.clone()
    };
    let _ = app.emit("status", &status);
    let (handle, snap) = (app.clone(), status);
    let _ = app.run_on_main_thread(move || tray::update(&handle, &snap));
    Ok(())
}

pub(crate) fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Bildirimden sonra pencere bu kadar süre içinde odaklanırsa bildirimin sayfası açılır.
const PENDING_NAV_FOR: std::time::Duration = std::time::Duration::from_secs(10 * 60);

/// Bildirime tıklanınca ya da soğuk açılışta `kum://` ile açılacak sayfa.
#[derive(Default)]
pub(crate) struct PendingNav(Mutex<Option<(String, std::time::Instant)>>);

/// Bildirim gösterilirken çağrılır: pencere yakında odaklanırsa `target` açılır.
pub(crate) fn navigate_on_focus(app: &AppHandle, target: &'static str) {
    *lock(&app.state::<PendingNav>().0) = Some((target.to_string(), std::time::Instant::now()));
}

/// Pencereyi gösterip arayüzde `target` sayfasını açar (gün, hafta, zaman çizelgesi…).
/// Arayüz henüz hazır değilse (soğuk açılış `kum://...`) bekleyen hedefe de yazar.
pub(crate) fn navigate(app: &AppHandle, target: &str) {
    *lock(&app.state::<PendingNav>().0) = Some((target.to_string(), std::time::Instant::now()));
    show_main_window(app);
    let _ = app.emit("navigate", target);
}

/// Arayüz açıldığında bekleyen soğuk açılış hedefini alır (varsa).
#[tauri::command]
fn take_pending_nav(app: AppHandle) -> Option<String> {
    let pending = lock(&app.state::<PendingNav>().0).take()?;
    (pending.1.elapsed() < PENDING_NAV_FOR).then_some(pending.0)
}

/// Arka plan işlerini durdurur; takip süren oturumu yazıp bitene kadar beklenir. Olağan
/// kapanışta ve Windows'ta güncelleme kurulumundan önce (kurulum süreci kendisi sonlandırır,
/// `RunEvent::Exit` gelmez) çağrılır; ikinci çağrı bir şey yapmaz.
pub(crate) fn shutdown_workers(app: &AppHandle) {
    sync::shutdown(app);
    calendar::shutdown(app);
    let worker = app.state::<Worker>();
    let _ = worker.tx.send(Command::Shutdown);
    // Kilit join'den önce bırakılır; takip iş parçacığı bitmeyi beklerken tutulmasın.
    let handle = lock(&worker.handle).take();
    if let Some(handle) = handle {
        let _ = handle.join();
    }
}

pub(crate) fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    // Yalnızca menü çubuğunda yaşar (Dock'ta yer almaz); pencere menü çubuğundan açılır.
    #[cfg(target_os = "macos")]
    app.set_activation_policy(tauri::ActivationPolicy::Accessory);
    effects::apply(app);
    #[cfg(target_os = "macos")]
    dock::install(app.handle());

    let dir = app.path().app_data_dir()?;
    std::fs::create_dir_all(&dir)?;
    applog::init(dir.clone());
    applog::install_panic_hook();
    secrets::init(&dir);
    log_info!(
        "Kum {} açıldı ({} {})",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS,
        std::env::consts::ARCH
    );
    if let Err(e) = backup::apply_pending_restore(&dir) {
        log_error!("yedek geri yüklenemedi: {e}");
    }
    backup::backup_before_migration(&dir);
    let store = match Store::open(dir.join(backup::DB_FILE)) {
        Ok(store) => store,
        // Geri yüklenen veritabanı açılamıyorsa öncekine dön; yoksa her açılışta çökerdi.
        Err(e) if backup::undo_restore(&dir).unwrap_or(false) => {
            log_error!("geri yüklenen veritabanı açılamadı, önceki veritabanına dönüldü: {e}");
            Store::open(dir.join(backup::DB_FILE))?
        }
        Err(e) => return Err(e.into()),
    };
    // Eşitleme başlamadan: geri yüklenen veritabanının eşitleme durumunu sıfırla.
    if let Err(e) = backup::finish_restore(&dir, &store) {
        log_error!("geri yükleme sonrası eşitleme durumu sıfırlanamadı: {e}");
    }

    // Takvimde süreler hangi bilgisayardan geldiğiyle gösterilsin: bu bilgisayarın adı.
    if let Err(e) = store.register_device(
        &commands::computer_name(),
        std::env::consts::OS,
        &commands::computer_model(),
        &commands::computer_icon(),
    ) {
        log_error!("bilgisayar adı kaydedilemedi: {e}");
    }
    // Öteki bilgisayarlar bu bilgisayarın geride kaldığını görsün; güncellemeden sonra eski
    // sürümün okuyamadığı satırlar yeniden çekilsin.
    match store.record_app_version(env!("CARGO_PKG_VERSION")) {
        Ok(true) => log_info!("sürüm kaydedildi: {}", env!("CARGO_PKG_VERSION")),
        Ok(false) => {}
        Err(e) => log_error!("sürüm kaydedilemedi: {e}"),
    }

    if store.setting::<bool>(AUTOSTART_INIT_KEY)?.is_none() {
        if let Err(e) = app.autolaunch().enable() {
            log_error!("otomatik başlatma açılamadı: {e}");
        }
        store.save_setting(AUTOSTART_INIT_KEY, &true)?;
    }
    let privacy = store.privacy_settings()?;
    let goals = store
        .setting::<tracky_core::Goals>(tracking::GOALS_KEY)?
        .unwrap_or_default();
    let onboarded = store.setting::<bool>(ONBOARDED_KEY)?.unwrap_or(false);
    let pause_until = store
        .setting::<Option<chrono::DateTime<chrono::Utc>>>(tracking::PAUSE_UNTIL_KEY)?
        .flatten()
        .filter(|_| privacy.paused);
    apply_theme(app.handle(), &theme_setting(&store));
    apply_app_icon(app.handle(), &app_icon_setting(&store), false);
    // Paket simgesi her değiştiğinde bir kez: yeni simge bildirimlerde de görünsün.
    #[cfg(target_os = "macos")]
    {
        use sha2::Digest;
        let digest: String = sha2::Sha256::digest(KOBALT_ICON)[..8]
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        if store.setting::<String>(ICON_CACHE_KEY)?.as_deref() != Some(digest.as_str()) {
            dock::refresh_icon_cache(&[]);
            store.save_setting(ICON_CACHE_KEY, &digest)?;
        }
    }

    app.manage(Shared {
        store: Mutex::new(store),
        status: Mutex::new(Status {
            paused: privacy.paused,
            ..Default::default()
        }),
    });
    app.manage(TrayItems(Mutex::new(None)));
    app.manage(edits::UndoLog::default());
    app.manage(PendingNav::default());
    // Önceki oturumda zaman çizelgesi aktarımı yarıda kaldıysa: dosyaya yazılan satırlar
    // gönderildi sayılır (arka planda; dosya okuması açılışı bekletmesin).
    let handle = app.handle().clone();
    tauri::async_runtime::spawn(async move {
        timesheet::export::recover_interrupted_export(&handle).await;
    });
    tray::create(app.handle(), app.autolaunch().is_enabled().unwrap_or(false))?;

    let (tx, rx) = mpsc::channel();
    let handle = app.handle().clone();
    let worker = std::thread::Builder::new()
        .name("kum-tracker".into())
        .spawn(move || tracking::supervise(handle, privacy, goals, pause_until, rx))?;
    app.manage(Worker {
        tx,
        handle: Mutex::new(Some(worker)),
    });
    sync::start(app)?;
    calendar::start(app)?;
    backup::start(app)?;
    shortcut::init(app.handle());
    updater::start(app);
    commands::check_data_later(app.handle());

    // Karşılama tamamlanmadıysa ya da izin eksikse pencereyi göster;
    // otomatik başlatmada (--hidden) yalnızca menü çubuğunda kal.
    let launched_hidden = std::env::args().any(|a| a == HIDDEN_ARG);
    let needs_setup = !onboarded || !tracky_platform::permissions().all_granted();
    if needs_setup || !launched_hidden {
        show_main_window(app.handle());
    }
    for arg in std::env::args().skip(1) {
        deeplink::handle_url(app.handle(), &arg);
    }
    Ok(())
}

/// Komutu çalıştırır; eşitlenen veriyi değiştiren komuttan sonra birkaç saniye içinde eşitlenir
/// ([`sync::after_command`]).
fn with_sync_soon(
    handler: impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
    move |invoke| {
        let command = invoke.message.command().to_string();
        let app = invoke.message.webview().app_handle().clone();
        let handled = handler(invoke);
        sync::after_command(&app, &command);
        handled
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tracky_sync::realtime::ensure_tls_provider();
    let builder = tauri::Builder::default();
    #[cfg(any(target_os = "macos", windows))]
    let builder = builder.plugin(shortcut::plugin());
    let builder = builder
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            let mut handled = false;
            for arg in &args {
                if deeplink::handle_url(app, arg) {
                    handled = true;
                }
            }
            if !handled {
                show_main_window(app);
            }
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec![HIDDEN_ARG]),
        ))
        .invoke_handler(with_sync_soon(tauri::generate_handler![
            applog::log_client,
            applog::diagnostics,
            applog::reveal_log,
            get_status,
            request_accessibility,
            open_accessibility_settings,
            set_autostart,
            set_paused,
            pause_for,
            complete_onboarding,
            diagnose,
            set_theme,
            set_app_icon,
            refresh_finder_icons,
            open_from_popover,
            take_pending_nav,
            commands::get_report,
            commands::list_devices,
            commands::data_health,
            commands::repair_data,
            commands::rename_device,
            icons::app_icon,
            icons::site_icon,
            commands::app_titles_between,
            commands::get_taxonomy,
            commands::save_tag,
            commands::delete_tag,
            commands::save_client,
            commands::delete_client,
            commands::set_project_client,
            commands::archive_project,
            commands::unarchive_project,
            commands::set_project_budget,
            commands::set_client_budget,
            commands::get_client_contracts,
            commands::save_client_contract,
            commands::get_micro_projects,
            commands::save_micro_projects,
            commands::get_budgets,
            commands::get_budget_year_report,
            commands::add_rule,
            commands::test_rules,
            commands::audit_rules,
            commands::rhythm,
            commands::delete_rule,
            commands::assign_app_category,
            commands::known_apps,
            commands::get_suggestions,
            commands::search,
            commands::set_range_project,
            commands::set_block_project,
            commands::assign_current_project,
            commands::advance_sticky_start,
            edits::undo,
            edits::label_undo,
            edits::undo_history,
            commands::range_apps,
            shortcut::shortcut_status,
            shortcut::set_shortcut_enabled,
            edits::get_unassigned,
            edits::assign_unassigned,
            edits::assign_search_results,
            edits::assign_window,
            edits::ignore_unassigned,
            edits::ignored_unassigned,
            edits::preview_rule,
            edits::rule_suggestions,
            edits::dismiss_rule_suggestion,
            edits::get_auto_learn,
            edits::set_auto_learn,
            edits::auto_learn_now,
            edits::get_auto_learned_rule_ids,
            client_report::client_report,
            client_report::timesheet_rows,
            client_report::export_client_report,
            timesheet::get_timesheet_config,
            timesheet::closed_days,
            timesheet::set_day_closed,
            timesheet::save_timesheet_config,
            timesheet::timesheet_days,
            timesheet::pending_timesheet_days,
            timesheet::save_timesheet_entry,
            timesheet::dismiss_timesheet_entry,
            timesheet::send_block_to_timesheet,
            timesheet::remove_block_from_timesheet,
            timesheet::resend_block_to_timesheet,
            timesheet::undismiss_timesheet_entries,
            timesheet::restore_hidden_entries,
            timesheet::delete_timesheet_entry,
            timesheet::merge_timesheet_entries,
            timesheet::unmerge_timesheet_entries,
            timesheet::refresh_timesheet_entries,
            timesheet::reset_timesheet_day,
            timesheet::timesheet_details,
            timesheet::setup::pick_timesheet_file,
            timesheet::setup::import_timesheet_template,
            timesheet::export::export_timesheet,
            timesheet::export::undo_last_export,
            timesheet::assign_meeting,
            timesheet::calendar_meetings,
            timesheet::answer_meeting,
            timesheet::setup::sheet_script,
            timesheet::setup::connect_sheet,
            timesheet::setup::disconnect_sheet,
            timesheet::setup::open_timesheet,
            timesheet::setup::remove_timesheet,
            timesheet::sheet_rows,
            timesheet::save_sheet_row,
            timesheet::delete_sheet_row,
            timesheet::restore_sheet_row,
            timesheet::fix_invalid_sheet_hours,
            timesheet::fix_all_invalid_sheet_hours,
            timesheet::delete_duplicate_sheet_rows,
            google::google_status,
            google::google_connect,
            google::google_cancel,
            google::google_disconnect,
            ai::get_ai_settings,
            ai::save_ai_settings,
            ai::test_ai_connection,
            ai::ai_write_details,
            calendar::calendar_status,
            calendar::set_calendar_url,
            calendar::add_calendar_url,
            calendar::remove_calendar_url,
            calendar::update_calendar_source,
            calendar::refresh_calendar,
            calendar::restore_ignored_meetings,
            commands::get_trends,
            commands::get_project_stats,
            commands::export_search,
            commands::accept_project_suggestion,
            commands::accept_category_suggestion,
            commands::dismiss_suggestion,
            commands::set_range_category,
            commands::delete_range,
            commands::add_manual_entry,
            commands::resize_block,
            commands::get_plan,
            commands::get_plan_examples,
            commands::save_plan,
            commands::assign_plan_blocks_project,
            commands::get_privacy,
            commands::save_privacy,
            commands::default_excluded_urls,
            commands::get_goals,
            commands::save_goals,
            commands::export_csv,
            backup::backup_status,
            retention::get_retention,
            retention::set_retention,
            backup::backup_now,
            backup::open_backup_folder,
            backup::pick_backup,
            backup::restore_backup,
            sync::sync_status,
            sync::sync_configure,
            sync::sync_sign_in,
            sync::sync_sign_out,
            sync::sync_disconnect,
            sync::sync_now,
            sync::sync_check_schema,
            updater::update_status,
            updater::check_update,
            updater::install_update,
            updater::set_auto_update,
            updater::whats_new,
            updater::dismiss_whats_new,
        ]))
        .setup(setup);
    // macOS: "Küçült" (⌘M) pencereyi Dock'a değil Kum'un simgesine alır (dock.rs).
    #[cfg(target_os = "macos")]
    let builder = builder
        .menu(dock::menu)
        .on_menu_event(|app, event| dock::on_menu_event(app, &event));
    let app = builder
        .on_window_event(|window, event| {
            // Pencereyi kapatmak uygulamayı kapatmaz; takip menü çubuğunda sürer.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
            if window.label() == "popover" {
                match event {
                    WindowEvent::Focused(true) => tray::set_popover_focused(true),
                    WindowEvent::Focused(false) => {
                        tray::set_popover_focused(false);
                        tray::note_popover_blur();
                        let _ = window.hide();
                    }
                    _ => {}
                }
                return;
            }
            if let WindowEvent::Focused(true) = event {
                let app = window.app_handle();
                sync::on_focus(app);
                let pending = lock(&app.state::<PendingNav>().0).take();
                if let Some((target, at)) = pending
                    && at.elapsed() < PENDING_NAV_FOR
                {
                    let _ = app.emit("navigate", target);
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("Kum başlatılamadı");

    app.run(|app, event| {
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        if let RunEvent::Opened { urls } = event {
            for u in urls {
                deeplink::handle_url(app, u.as_str());
            }
            return;
        }
        // Pencere kapalıyken Dock simgesine tıklanınca pencereyi göster.
        #[cfg(target_os = "macos")]
        if let RunEvent::Reopen { .. } = event {
            show_main_window(app);
            return;
        }
        if let RunEvent::Exit = event {
            shutdown_workers(app);
        }
    });
}

#[cfg(test)]
mod tls_tests {
    /// Tam uygulama ikilisinde (`kum`) Cargo özellik birleşimi hem `aws-lc-rs` hem `ring`
    /// sağlayıcısını etkinleştirir. `wss://` üzerinden Realtime dinleyicisi bağlanırken
    /// `rustls` paniklememeli, normal ağ/TLS hatası döndürmelidir.
    #[test]
    fn realtime_wss_handshake_does_not_panic_under_unified_rustls_features() {
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = server.local_addr().unwrap().port();
        let accept_thread = std::thread::spawn(move || {
            if let Ok((stream, _)) = server.accept() {
                drop(stream);
            }
        });

        let cfg = tracky_sync::Config {
            url: format!("https://localhost:{port}"),
            anon_key: "anon".into(),
            schema: None,
        };
        let mut token = || Some("jwt".to_string());
        let stop = || false;
        let mut on_nudge = |_: &str| {};
        let mut on_joined = || {};

        let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            tracky_sync::realtime::listen(tracky_sync::realtime::Listen {
                config: &cfg,
                user_id: "u1",
                token: &mut token,
                stop: &stop,
                on_nudge: &mut on_nudge,
                on_joined: &mut on_joined,
            })
        }));
        let _ = accept_thread.join();
        assert!(
            res.is_ok(),
            "kum-realtime WSS bağlantısı rustls CryptoProvider paniği fırlattı"
        );
        assert!(res.unwrap().is_err());
    }
}
