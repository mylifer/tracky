//! Supabase senkronizasyonu: ayarlar, oturum ve arka plan döngüsü.
//!
//! Bağlantı ayarları ve oturum jetonları yalnızca bu cihazın ayarlarında
//! tutulur; settings tablosundan yalnızca cihazdan bağımsız ayarlar eşitlenir
//! ([`tracky_core::sync::SYNCED_SETTINGS`]). Bağlantı girilmemişse uygulamayla
//! derlenen varsayılan proje kullanılır: yeni cihazda yalnızca giriş yapmak yeter.

use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tracky_core::sync::SyncSummary;
use tracky_sync::{AuthSession, Client, Config};

use crate::lock;
use crate::tracking::Shared;

const CONFIG_KEY: &str = "sync_config";
pub(crate) const AUTH_KEY: &str = "sync_auth";
/// Yerel eşitleme durumunun ait olduğu "proje|kullanıcı".
const OWNER_KEY: &str = "sync_owner";
/// İmleçlerin ilerletildiği eski, tek parça eşitleme şeması
/// ([`tracky_core::sync::legacy_fingerprint`]); parça parça özete geçerken okunur.
const CURSOR_VERSION_KEY: &str = "sync_cursor_version";
/// Tablonun imlecinin ilerletildiği şekil ([`tracky_core::sync::table_fingerprints`]).
const TABLE_SHAPE_PREFIX: &str = "sync_shape:";
/// Arka planda bu aralıkla eşitlenir.
const INTERVAL: Duration = Duration::from_secs(5 * 60);
/// Başarısız eşitlemeden sonra bu kadar beklenip yeniden denenir.
const RETRY: Duration = Duration::from_secs(60);
/// Açılışta takip kendini toparlasın diye ilk eşitlemeden önceki gecikme.
const FIRST: Duration = Duration::from_secs(20);
/// Döngü en geç bu aralıkla uyanıp duvar saatine bakar. Yalnızca `recv_timeout`'a
/// güvenilmez: monoton saat uykuda (ve bazı Windows durumlarında) ilerlemeyebilir,
/// sıradaki eşitleme saatlerce gecikirdi.
const TICK: Duration = Duration::from_secs(30);
/// Pencere odaklanınca son denemeden bu kadar geçtiyse eşitlenir.
const FOCUS_AFTER: Duration = Duration::from_secs(60);
/// Bu kadar süredir eşitlenemiyorsa menü çubuğunda uyarı gösterilir.
const WARN_AFTER: Duration = Duration::from_secs(15 * 60);
/// Düzenlemeden bu kadar sonra eşitlenir: art arda düzenlemeler tek eşitlemede gider.
const SOON: Duration = Duration::from_secs(4);
/// Realtime bağlantısı koparsa yeniden bağlanmadan önce bekleme: üst üste koptukça uzar.
const LISTEN_RETRY: Duration = Duration::from_secs(5);
const LISTEN_RETRY_MAX: Duration = Duration::from_secs(5 * 60);
/// Bundan uzun süren bağlantı sağlam sayılır: koparsa bekleme baştan başlar.
const LISTEN_STABLE: Duration = Duration::from_secs(60);
/// Realtime dinlerken erişim jetonu bu kadar kala yenilenir (kanal jeton bitince kapanır).
const LISTEN_REFRESH_SECS: u64 = 5 * 60;
/// Eşitleme günlüğü (veri klasöründe); bu boyutu aşınca `.1` uzantısına taşınır.
const LOG_FILE: &str = "sync.log";
const LOG_MAX_BYTES: u64 = 512 * 1024;

pub enum SyncCommand {
    Now,
    /// Bir düzenleme yapıldı: birkaç saniye içinde eşitle ve öteki bilgisayarları dürt.
    Soon,
    /// Pencere odaklandı: son deneme yeterince eskiyse eşitle.
    Focus,
    Shutdown,
}

/// Eşitlenen veriyi değiştiren komutlar: biri çalışınca birkaç saniye içinde eşitlenir ve
/// öteki bilgisayarlar dürtülür ([`SyncCommand::Soon`]); yoksa değişiklik sıradaki 5 dakikalık
/// eşitlemeyi beklerdi. Yalnızca okuyan ya da bu bilgisayara özgü olan komutlar yok.
const EDIT_COMMANDS: &[&str] = &[
    "accept_category_suggestion",
    "accept_project_suggestion",
    "add_calendar_url",
    "add_manual_entry",
    "add_rule",
    "answer_meeting",
    "archive_project",
    "assign_app_category",
    "assign_meeting",
    "assign_plan_blocks_project",
    "assign_search_results",
    "assign_unassigned",
    "assign_window",
    "auto_learn_now",
    "connect_sheet",
    "delete_client",
    "delete_range",
    "delete_rule",
    "delete_sheet_row",
    "delete_tag",
    "delete_timesheet_entry",
    "disconnect_sheet",
    "dismiss_rule_suggestion",
    "dismiss_suggestion",
    "dismiss_timesheet_entry",
    "export_timesheet",
    "ignore_unassigned",
    "import_timesheet_template",
    "merge_timesheet_entries",
    "refresh_timesheet_entries",
    "remove_block_from_timesheet",
    "remove_calendar_url",
    "remove_timesheet",
    "rename_device",
    "repair_data",
    "resend_block_to_timesheet",
    "reset_timesheet_day",
    "resize_block",
    "restore_hidden_entries",
    "restore_ignored_meetings",
    "restore_sheet_row",
    "save_ai_settings",
    "save_client",
    "save_client_contract",
    "save_goals",
    "save_micro_projects",
    "save_plan",
    "save_privacy",
    "save_sheet_row",
    "save_tag",
    "save_timesheet_config",
    "save_timesheet_entry",
    "send_block_to_timesheet",
    "set_auto_learn",
    "set_block_project",
    "set_calendar_url",
    "set_client_budget",
    "set_day_closed",
    "set_project_budget",
    "set_project_client",
    "set_range_category",
    "set_range_project",
    "set_theme",
    "unarchive_project",
    "undismiss_timesheet_entries",
    "undo",
    "undo_last_export",
    "unmerge_timesheet_entries",
    "update_calendar_source",
];

/// Komut eşitlenen veriyi değiştiriyorsa birkaç saniye içinde eşitlenir.
pub fn after_command(app: &AppHandle, command: &str) {
    if EDIT_COMMANDS.contains(&command) {
        soon(app);
    }
}

/// Birkaç saniye içinde eşitle ve öteki bilgisayarları dürt. [`after_command`] komut başlarken
/// çalışır: ağ bekleyen bir komut (takvim okuma, Sheets) [`SOON`]'dan uzun sürerse değişikliği
/// eşitlemeden sonra yazar; böyle komutlar bitince bunu da çağırır.
pub fn soon(app: &AppHandle) {
    let _ = lock(&app.state::<SyncWorker>().tx).send(SyncCommand::Soon);
}

pub struct SyncWorker {
    pub tx: Mutex<Sender<SyncCommand>>,
    pub last: Mutex<Option<LastSync>>,
    /// Bir eşitleme sürerken tutulur: hesap değişince imleç sıfırlama, süren
    /// eşitlemenin (eski hesabın) imleçleri yazmasını bekler.
    pub gate: Mutex<()>,
    /// Kesintisiz başarısızlıkların başladığı an (başarılı eşitlemede sıfırlanır).
    pub failing_since: Mutex<Option<DateTime<Utc>>>,
    /// Kapanıyor: Realtime dinleyicisi bağlantıyı kapatıp çıkar.
    pub stopping: AtomicBool,
    /// Anında eşitlemenin (Realtime) durumu; giriş yoksa `None`.
    pub realtime: Mutex<Option<RealtimeStatus>>,
}

/// Anında eşitlemenin durumu (Ayarlar → Senkronizasyon).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RealtimeStatus {
    /// Kanala katılındı: öteki bilgisayarların dürtmeleri duyuluyor.
    pub connected: bool,
    /// Bu durumun başladığı an.
    pub since: DateTime<Utc>,
    /// Bağlanamıyorsa nedeni (değişiklikler 5 dakikada bir eşitlenir).
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LastSync {
    pub at: DateTime<Utc>,
    pub ok: bool,
    pub message: String,
    pub summary: Option<SyncSummary>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    configured: bool,
    url: Option<String>,
    schema: Option<String>,
    email: Option<String>,
    last: Option<LastSync>,
    realtime: Option<RealtimeStatus>,
    /// Sunucuda eksik göç varsa kullanıcıya ana ekranda gösterilecek kısa uyarı.
    schema_warning: Option<String>,
}

type CmdResult<T> = Result<T, String>;

fn load<T: serde::de::DeserializeOwned>(app: &AppHandle, key: &str) -> Option<T> {
    lock(&app.state::<Shared>().store)
        .setting(key)
        .ok()
        .flatten()
}

fn save<T: Serialize>(app: &AppHandle, key: &str, value: &T) -> CmdResult<()> {
    lock(&app.state::<Shared>().store)
        .save_setting(key, value)
        .map_err(|e| e.to_string())
}

/// Ayar kaldırma: JSON `null` kaydedilir, okumada `None` gibi davranır.
fn clear(app: &AppHandle, key: &str) -> CmdResult<()> {
    save(app, key, &serde_json::Value::Null)
}

/// Oturum jetonları anahtar deposunda ([`crate::secrets`]).
fn load_auth(app: &AppHandle) -> Option<AuthSession> {
    crate::secrets::load(&lock(&app.state::<Shared>().store), AUTH_KEY)
}

fn save_auth(app: &AppHandle, auth: &AuthSession) -> CmdResult<()> {
    crate::secrets::save(&lock(&app.state::<Shared>().store), AUTH_KEY, auth)
        .map_err(|e| e.to_string())
}

fn clear_auth(app: &AppHandle) -> CmdResult<()> {
    crate::secrets::clear(&lock(&app.state::<Shared>().store), AUTH_KEY).map_err(|e| e.to_string())
}

/// Derlemede verilen varsayılan Supabase projesi (sürüm iş akışında depo değişkenlerinden).
/// Anon anahtar gizli değildir: satırları RLS korur.
fn default_config() -> Option<Config> {
    let url = option_env!("KUM_SUPABASE_URL")?.trim();
    let anon_key = option_env!("KUM_SUPABASE_ANON_KEY")?.trim();
    (url.starts_with("https://") && !anon_key.is_empty()).then(|| Config {
        url: url.trim_end_matches('/').to_string(),
        anon_key: anon_key.to_string(),
        schema: None,
    })
}

/// Kayıtlı bağlantı; yoksa (ve kullanıcı kaldırmadıysa) varsayılan proje.
fn config(app: &AppHandle) -> Option<Config> {
    match lock(&app.state::<Shared>().store).setting::<serde_json::Value>(CONFIG_KEY) {
        // Hiç girilmemiş: varsayılan. `null`: kullanıcı bağlantıyı kaldırdı.
        Ok(None) => default_config(),
        Ok(Some(v)) => serde_json::from_value(v).ok(),
        Err(_) => None,
    }
}

fn status(app: &AppHandle) -> SyncStatus {
    let config = config(app);
    let auth = load_auth(app);
    let last = lock(&app.state::<SyncWorker>().last).clone();
    let schema_warning = last
        .as_ref()
        .and_then(|l| l.summary.as_ref())
        .and_then(schema_warning_of);
    SyncStatus {
        configured: config.is_some(),
        schema: config.as_ref().and_then(|c| c.schema.clone()),
        url: config.map(|c| c.url),
        realtime: auth
            .is_some()
            .then(|| lock(&app.state::<SyncWorker>().realtime).clone())
            .flatten(),
        email: auth.map(|a| a.email),
        last,
        schema_warning,
    }
}

/// Bir kez eşitler; gerekirse oturumu yeniler. Giriş yoksa `Ok(None)`. `nudge`: bir düzenleme
/// için eşitleniyor; bir şey gönderildiyse öteki bilgisayarlar dürtülür ([`listen`]).
fn sync_once(app: &AppHandle, nudge: bool) -> Result<Option<SyncSummary>, String> {
    let (Some(config), Some(mut auth)) = (config(app), load_auth(app)) else {
        return Ok(None);
    };
    let client = Client::new(config);
    if auth.needs_refresh() {
        auth = refresh(app, &client, &auth)?;
    }
    let store = &app.state::<Shared>().store;
    prepare_tables(&lock(store)).map_err(|e| e.to_string())?;
    let attempt = |auth: &AuthSession| -> (SyncSummary, Option<String>) {
        let (summary, err) =
            tracky_core::sync::run_with_partial(store, &mut client.remote(auth), &auth.user_id);
        (summary, err.map(|e| e.to_string()))
    };
    let (summary, err) = match attempt(&auth) {
        // Jeton beklenenden önce geçersiz kaldıysa bir kez yenileyip tekrar dene.
        (_, Some(e)) if e.contains("[401]") => {
            auth = refresh(app, &client, &auth)?;
            attempt(&auth)
        }
        other => other,
    };
    if nudge && summary.pushed > 0 {
        let writer = lock(store).instance_id().to_string();
        // Dürtülemezse (0017 çalıştırılmamış) öteki bilgisayar 5 dakika içinde yine eşitler.
        if let Err(e) = client.remote(&auth).nudge(&writer) {
            log_line(app, &format!("dürtülemedi: {e}"));
        }
    }
    if let Some(e) = err {
        // Kısmi hatada başarıyla çekilen ayarlar ve veriler yine de canlı duruma yansıtılır.
        if summary.settings_pulled {
            crate::reload_synced_settings(app);
        } else if summary.pulled > 0 {
            let _ = app
                .state::<crate::Worker>()
                .tx
                .send(crate::tracking::Command::Refresh);
        }
        return Err(e);
    }
    Ok(Some(summary))
}

/// Eski sürümün tanımayıp atladığı satırlar (yeni alan, yeni ayar) imleç geçtiği için bir daha
/// çekilmezdi: bir tablonun eşitlenen şekli değişince o tabloyu baştan çek (her sürümde değil,
/// bütün tabloları değil). Baştan çekilen tablolar döner.
fn prepare_tables(
    store: &tracky_core::Store,
) -> Result<Vec<&'static str>, tracky_core::StoreError> {
    let legacy = store
        .setting::<String>(CURSOR_VERSION_KEY)
        .ok()
        .flatten()
        .is_some_and(|v| v == tracky_core::sync::legacy_fingerprint());
    let stored = |table: &str| {
        store
            .setting::<String>(&format!("{TABLE_SHAPE_PREFIX}{table}"))
            .ok()
            .flatten()
    };
    let mut refetched = Vec::new();
    for (table, shape, refetch) in tracky_core::sync::tables_to_refetch(stored, legacy) {
        if refetch {
            store.forget_sync_cursor(table)?;
            refetched.push(table);
        }
        store.save_setting(&format!("{TABLE_SHAPE_PREFIX}{table}"), &shape)?;
    }
    Ok(refetched)
}

/// Yenilemeler sırayla: yenileme jetonu tek kullanımlık, eşitleme ile Realtime dinleyicisi
/// aynı jetonu iki kez harcamasın.
static REFRESHING: Mutex<()> = Mutex::new(());

/// Jetonu yeniler ve kaydeder. Bu arada kullanıcı çıkış yaptıysa ya da başka
/// hesapla girdiyse yazmaz (yoksa çıkış yapan kullanıcı sessizce geri girerdi). Öteki iş
/// parçacığı aynı oturumu az önce yenilediyse onun jetonu kullanılır.
fn refresh(app: &AppHandle, client: &Client, auth: &AuthSession) -> Result<AuthSession, String> {
    let _turn = lock(&REFRESHING);
    if let Some(stored) = load_auth(app)
        && stored.user_id == auth.user_id
        && stored.refresh_token != auth.refresh_token
        && !stored.needs_refresh()
    {
        return Ok(stored);
    }
    let fresh = client.refresh(auth).map_err(|e| e.to_string())?;
    // Karşılaştırma ve kayıt tek kilitte: arada gelen bir çıkış ezilmesin.
    let shared = app.state::<Shared>();
    let store = lock(&shared.store);
    let stored: Option<AuthSession> = crate::secrets::load(&store, AUTH_KEY);
    if stored.map(|s| s.refresh_token) != Some(auth.refresh_token.clone()) {
        return Err("Oturum değişti; eşitleme atlandı".into());
    }
    crate::secrets::save(&store, AUTH_KEY, &fresh).map_err(|e| e.to_string())?;
    Ok(fresh)
}

/// Sunucu şeması eskiyse (müşteriler tablosu ya da sütunu yok, web sitesi kuralı kabul
/// edilmiyor) ne yapılacağını söyler.
fn migration_hint(message: String) -> String {
    let lower = message.to_lowercase();
    if lower.contains("rules_field_check") {
        format!(
            "{message} — Supabase SQL Editor'da supabase/migrations/0006_domain_rules.sql dosyasını bir kez çalıştır"
        )
    } else if lower.contains("client")
        && (lower.contains("does not exist") || lower.contains("could not find"))
    {
        format!(
            "{message} — Supabase SQL Editor'da supabase/migrations/0005_clients.sql dosyasını bir kez çalıştır"
        )
    } else {
        message
    }
}

/// Sunucuda eksik tablo/sütun varsa kısa uyarı metni; her şey tamamsa `None`.
fn schema_warning_of(summary: &SyncSummary) -> Option<String> {
    if !summary.has_schema_warning() {
        return None;
    }
    let mut parts = Vec::new();
    if summary.plan_unavailable {
        parts.push("gün planı (0018)");
    }
    if summary.settings_unavailable {
        parts.push("ayarlar (0008)");
    }
    if summary.timesheet_unavailable {
        parts.push("zaman çizelgesi (0010)");
    }
    if summary.timesheet_outdated {
        parts.push("çizelge durumu (0011)");
    }
    if summary.outdated_schema {
        parts.push("arşiv/bütçe (0007)");
    }
    if summary.calls_unavailable {
        parts.push("görüşmeler (0014)");
    }
    if summary.marks_unavailable {
        parts.push("gönderilen bloklar (0016)");
    }
    Some(format!(
        "Bazı veriler cihazlar arasında eşitlenemiyor: {}. Supabase şemasını güncelle.",
        parts.join(", ")
    ))
}

/// Başarılı eşitlemenin iletisi: sayılar, sunucuda eksik şema ve geride kalan bilgisayarlar.
fn summary_message(summary: &SyncSummary, outdated: Option<String>) -> String {
    let mut m = if summary.skipped > 0 {
        format!(
            "{} gönderildi, {} alındı; {} kayıt bu sürümde okunamadığı için atlandı (Kum'u güncelle)",
            summary.pushed, summary.pulled, summary.skipped
        )
    } else {
        format!("{} gönderildi, {} alındı", summary.pushed, summary.pulled)
    };
    if summary.settings_unavailable {
        m += ". Ayarlar eşitlenmedi: Supabase'de \
              supabase/migrations/0008_settings.sql dosyasını çalıştır";
    }
    if summary.timesheet_unavailable {
        m += ". Zaman çizelgesi satırları eşitlenmedi: Supabase'de \
              supabase/migrations/0010_timesheet_entries.sql dosyasını çalıştır";
    }
    if summary.plan_unavailable {
        m += ". Gün planı blokları eşitlenmedi: Supabase'de \
              supabase/migrations/0018_plan_blocks.sql dosyasını çalıştır";
    }
    if summary.calls_unavailable {
        m += ". Görüşmeler eşitlenmedi: Supabase'de \
              supabase/migrations/0014_calls.sql dosyasını çalıştır";
    }
    if summary.marks_unavailable {
        m += ". Gönderilen bloklar eşitlenmedi: Supabase'de \
              supabase/migrations/0016_timesheet_marks.sql dosyasını çalıştır";
    }
    if summary.timesheet_outdated {
        m += ". Zaman çizelgesi satırlarının durumu eşitlenmedi: Supabase'de \
              supabase/migrations/0011_timesheet_state.sql dosyasını çalıştır";
    }
    if summary.outdated_schema {
        m += ". Proje arşivi ve bütçeler eşitlenmedi: Supabase'de \
              supabase/migrations/0007_archive_budget.sql dosyasını çalıştır";
    }
    if let Some(names) = outdated {
        m += &format!(". {names} eski sürümde: o bilgisayarda Kum'u güncelle");
    }
    m
}

/// Son iki haftada kullanılmış, bu bilgisayardan eski sürümdeki bilgisayarların adları.
fn outdated_devices(app: &AppHandle) -> Option<String> {
    let devices = lock(&app.state::<Shared>().store).known_devices().ok()?;
    let names: Vec<String> = devices
        .into_iter()
        .filter(|d| d.outdated)
        .map(|d| d.name)
        .collect();
    (!names.is_empty()).then(|| names.join(", "))
}

/// Sonucu kaydeder ve bildirir; başarısız olduysa `false` (yakında yeniden denenir).
fn record(app: &AppHandle, result: Result<Option<SyncSummary>, String>) -> bool {
    let last = match result {
        // Giriş yok: denenecek bir şey yok, hata da sayılmaz.
        Ok(None) => {
            *lock(&app.state::<SyncWorker>().failing_since) = None;
            update_tray(app);
            return true;
        }
        Ok(Some(summary)) => LastSync {
            at: Utc::now(),
            ok: true,
            message: summary_message(&summary, outdated_devices(app)),
            summary: Some(summary),
        },
        Err(message) => LastSync {
            at: Utc::now(),
            ok: false,
            message: migration_hint(message),
            summary: None,
        },
    };
    if last.summary.is_some_and(|s| s.settings_pulled) {
        crate::reload_synced_settings(app);
    } else if last.summary.is_some_and(|s| s.pulled > 0) {
        let _ = app
            .state::<crate::Worker>()
            .tx
            .send(crate::tracking::Command::Refresh);
    }
    let ok = last.ok;
    log_line(
        app,
        &format!("{} {}", if ok { "tamam" } else { "HATA" }, last.message),
    );
    {
        let worker = app.state::<SyncWorker>();
        let mut failing = lock(&worker.failing_since);
        *failing = if ok {
            None
        } else {
            Some(failing.unwrap_or(last.at))
        };
        *lock(&worker.last) = Some(last);
    }
    update_tray(app);
    let _ = app.emit("sync", status(app));
    ok
}

/// Arka plan döngüsü: aralıkla, istekle ya da pencere odaklanınca eşitler. Sıradaki
/// eşitlemenin zamanı duvar saatiyle tutulur ve döngü en geç [`TICK`]'te bir ona bakar.
pub fn run(app: AppHandle, rx: Receiver<SyncCommand>) {
    log_line(
        &app,
        &format!("başladı (sürüm {})", env!("CARGO_PKG_VERSION")),
    );
    let mut due = after(FIRST);
    let mut last_attempt: Option<DateTime<Utc>> = None;
    // Düzenlemeden sonraki eşitlemenin zamanı: ilk düzenlemeden en geç `SOON` sonra (art arda
    // düzenlemeler bekletmez, birlikte gider).
    let mut soon: Option<DateTime<Utc>> = None;
    loop {
        // Saat geri alındıysa sıradaki eşitleme geri alınan süre kadar ötelenmesin.
        due = due.min(after(INTERVAL));
        let next = soon.map_or(due, |s| s.min(due));
        let wait = (next - Utc::now()).to_std().unwrap_or_default().min(TICK);
        let go = match rx.recv_timeout(wait) {
            Ok(SyncCommand::Shutdown) | Err(RecvTimeoutError::Disconnected) => break,
            Ok(SyncCommand::Now) => true,
            Ok(SyncCommand::Soon) => {
                soon.get_or_insert_with(|| after(SOON));
                false
            }
            Ok(SyncCommand::Focus) => {
                // Açılıştaki ilk eşitleme ([`FIRST`]) öne çekilmez.
                last_attempt.is_some_and(|t| elapsed(t) >= FOCUS_AFTER)
            }
            Err(RecvTimeoutError::Timeout) => Utc::now() >= next,
        };
        if !go {
            continue;
        }
        let nudge = soon.take().is_some();
        let ok = {
            let worker = app.state::<SyncWorker>();
            let _gate = lock(&worker.gate);
            record(&app, sync_once(&app, nudge))
        };
        last_attempt = Some(Utc::now());
        due = after(if ok { INTERVAL } else { RETRY });
    }
    // Kapanışta beklemeyiz (ağ yavaşsa uygulama kapanmaz gibi görünür);
    // kalan değişiklikler bir sonraki açılışta gönderilir.
}

fn after(d: Duration) -> DateTime<Utc> {
    Utc::now() + chrono::Duration::from_std(d).unwrap_or_default()
}

/// Duvar saatiyle geçen süre (saat geri alındıysa sıfır).
fn elapsed(since: DateTime<Utc>) -> Duration {
    (Utc::now() - since).to_std().unwrap_or_default()
}

/// Eşitleme günlüğüne zaman damgalı bir satır ekler; dosya büyüyünce bir öncekini
/// `.1` olarak saklar. Günlük yazılamazsa eşitleme etkilenmez.
fn log_line(app: &AppHandle, line: &str) {
    use std::io::Write;
    let Ok(dir) = app.path().app_data_dir() else {
        return;
    };
    let path = dir.join(LOG_FILE);
    if std::fs::metadata(&path).is_ok_and(|m| m.len() > LOG_MAX_BYTES) {
        let _ = std::fs::rename(&path, dir.join(format!("{LOG_FILE}.1")));
    }
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    {
        let now = chrono::Local::now().format("%Y-%m-%d %H:%M:%S");
        let _ = writeln!(file, "{now} {line}");
    }
}

/// Menü çubuğundaki eşitleme öğesini son duruma göre yazar.
fn update_tray(app: &AppHandle) {
    let worker = app.state::<SyncWorker>();
    let last = lock(&worker.last).clone();
    let failing = *lock(&worker.failing_since);
    let text = match (last, failing) {
        (_, Some(since)) if elapsed(since) >= WARN_AFTER => {
            let since = since.with_timezone(&chrono::Local).format("%H:%M");
            format!("⚠︎ {since}'den beri eşitlenemiyor — Şimdi Eşitle")
        }
        (Some(last), _) if last.ok => format!(
            "Şimdi Eşitle (son: {})",
            last.at.with_timezone(&chrono::Local).format("%H:%M")
        ),
        _ => "Şimdi Eşitle".to_string(),
    };
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || crate::tray::set_sync(&handle, &text));
}

#[tauri::command]
pub async fn sync_status(app: AppHandle) -> SyncStatus {
    status(&app)
}

#[tauri::command]
pub async fn sync_configure(
    app: AppHandle,
    url: String,
    anon_key: String,
    schema: Option<String>,
) -> CmdResult<SyncStatus> {
    let url = url.trim().trim_end_matches('/').to_string();
    if !url.starts_with("https://") {
        return Err("Adres https:// ile başlamalı (örn. https://abcd.supabase.co)".into());
    }
    if anon_key.trim().is_empty() {
        return Err("Anahtar boş olamaz".into());
    }
    let cfg = Config {
        url,
        anon_key: anon_key.trim().to_string(),
        schema: schema
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && s != "public"),
    };
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || -> CmdResult<()> {
        let worker = handle.state::<SyncWorker>();
        let _gate = lock(&worker.gate);
        save(&handle, CONFIG_KEY, &cfg)?;
        clear_auth(&handle)?;
        *lock(&worker.last) = None;
        *lock(&worker.failing_since) = None;
        *lock(&worker.realtime) = None;
        update_tray(&handle);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())??;
    let st = status(&app);
    let _ = app.emit("sync", &st);
    Ok(st)
}

/// Ağ çağrısı yaptığı için arayüzü kilitlememek adına ayrı iş parçacığında çalışır.
#[tauri::command]
pub async fn sync_sign_in(
    app: AppHandle,
    email: String,
    password: String,
    sign_up: bool,
) -> CmdResult<SyncStatus> {
    let config: Config = config(&app).ok_or("Önce Supabase bağlantısını kaydet")?;
    // Şema da hesabın parçası: başka şemaya geçince imleçler sıfırlanır (şemasızda eskisi gibi).
    let url = match &config.schema {
        Some(schema) => format!("{}#{schema}", config.url),
        None => config.url.clone(),
    };
    let auth = tauri::async_runtime::spawn_blocking(move || {
        let client = Client::new(config);
        let email = email.trim();
        if sign_up {
            client.sign_up(email, &password)
        } else {
            client.sign_in(email, &password)
        }
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;
    // Başka hesap ya da proje: eski imleçler ve "gönderildi" işaretleri bu hesap için
    // anlamsız; her şeyi yeniden gönder ve baştan çek.
    let owner = format!("{url}|{}", auth.user_id);
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || -> CmdResult<()> {
        let app = handle;
        let worker = app.state::<SyncWorker>();
        let _gate = lock(&worker.gate);
        if load::<String>(&app, OWNER_KEY).as_deref() != Some(owner.as_str()) {
            lock(&app.state::<Shared>().store)
                .reset_sync_state()
                .map_err(|e| e.to_string())?;
            save(&app, OWNER_KEY, &owner)?;
        }
        save_auth(&app, &auth)
    })
    .await
    .map_err(|e| e.to_string())??;
    sync_now(app.clone());
    let st = status(&app);
    let _ = app.emit("sync", &st);
    Ok(st)
}

#[tauri::command]
pub async fn sync_sign_out(app: AppHandle) -> CmdResult<SyncStatus> {
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || -> CmdResult<()> {
        let worker = handle.state::<SyncWorker>();
        let _gate = lock(&worker.gate);
        clear_auth(&handle)?;
        *lock(&worker.last) = None;
        *lock(&worker.failing_since) = None;
        *lock(&worker.realtime) = None;
        update_tray(&handle);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())??;
    let st = status(&app);
    let _ = app.emit("sync", &st);
    Ok(st)
}

/// Yedekten geri yüklemeden sonra (açılışta, eşitleme başlamadan): oturumdan çıkılır;
/// kullanıcı yeniden giriş yapınca eşitleme baştan başlar. Hesap bağı kalır: aynı hesapla
/// girince [`Store::reset_sync_state`] geri yüklenen ayarları "en eski" sayıp sunucudakilerle
/// ezdirmesin (bkz. `Store::mark_restored_for_sync`). Bağlantı ayarları (adres, anahtar) kalır.
///
/// [`Store::reset_sync_state`]: tracky_core::Store::reset_sync_state
pub(crate) fn forget_session(store: &tracky_core::Store) -> Result<(), tracky_core::StoreError> {
    crate::secrets::clear(store, AUTH_KEY)
}

/// Bağlantıyı tamamen kaldırır (yerel veriler kalır).
#[tauri::command]
pub async fn sync_disconnect(app: AppHandle) -> CmdResult<SyncStatus> {
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || -> CmdResult<()> {
        let worker = handle.state::<SyncWorker>();
        let _gate = lock(&worker.gate);
        clear_auth(&handle)?;
        clear(&handle, CONFIG_KEY)?;
        *lock(&worker.last) = None;
        *lock(&worker.failing_since) = None;
        *lock(&worker.realtime) = None;
        update_tray(&handle);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())??;
    let st = status(&app);
    let _ = app.emit("sync", &st);
    Ok(st)
}

/// Sunucu şemasının denetimi (Ayarlar → Senkronizasyon): çalıştırılmamış göçler ve
/// çalıştırılacak SQL ([`tracky_core::sync::schema`]).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaReport {
    missing: Vec<MigrationInfo>,
    /// Yoklanamayan göçler (kısıt, yetki).
    unchecked: Vec<MigrationInfo>,
    /// Kopyalanıp SQL Editor'da çalıştırılacak metin; eksik yoksa boş.
    sql: String,
    /// Ayrı şemada kurulum (`kum_schema.sql`).
    schema: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct MigrationInfo {
    file: &'static str,
    effect: &'static str,
}

impl From<&tracky_core::sync::schema::Migration> for MigrationInfo {
    fn from(m: &tracky_core::sync::schema::Migration) -> Self {
        Self {
            file: m.file,
            effect: m.effect,
        }
    }
}

#[tauri::command]
pub async fn sync_check_schema(app: AppHandle) -> CmdResult<SchemaReport> {
    let (Some(config), Some(auth)) = (config(&app), load_auth(&app)) else {
        return Err("Önce Supabase'e giriş yap.".into());
    };
    let schema = config.schema.clone();
    let handle = app.clone();
    let check = tauri::async_runtime::spawn_blocking(move || {
        let client = Client::new(config);
        let mut auth = auth;
        if auth.needs_refresh() {
            auth = refresh(&handle, &client, &auth)?;
        }
        let remote = client.remote(&auth);
        tracky_core::sync::schema::check(&mut |table, column| remote.has_column(table, column))
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(SchemaReport {
        missing: check
            .missing
            .iter()
            .map(|m| MigrationInfo::from(*m))
            .collect(),
        unchecked: check
            .unchecked
            .iter()
            .map(|m| MigrationInfo::from(*m))
            .collect(),
        sql: check.sql(schema.is_some()),
        schema,
    })
}

#[tauri::command]
pub fn sync_now(app: AppHandle) {
    let _ = lock(&app.state::<SyncWorker>().tx).send(SyncCommand::Now);
}

/// Pencere odaklandı: son deneme eskiyse eşitlenir (açıp bakınca veri güncel olsun).
pub fn on_focus(app: &AppHandle) {
    let _ = lock(&app.state::<SyncWorker>().tx).send(SyncCommand::Focus);
}

/// Kapanışta döngüyü ve Realtime dinleyicisini durdurur.
pub fn shutdown(app: &AppHandle) {
    let worker = app.state::<SyncWorker>();
    worker.stopping.store(true, Ordering::Release);
    let _ = lock(&worker.tx).send(SyncCommand::Shutdown);
}

/// Öteki bilgisayarların dürtmelerini dinler (Supabase Realtime): biri düzenlemesini gönderince
/// burada hemen eşitlenir. Giriş yoksa bekler; bağlantı koparsa giderek uzayan aralıklarla
/// yeniden bağlanır. Dinlenemezse eşitleme yine 5 dakikada bir sürer.
/// Anında eşitlemenin durumunu yazar ve arayüze bildirir (değiştiyse).
fn set_realtime(app: &AppHandle, connected: bool, error: Option<String>) {
    {
        let worker = app.state::<SyncWorker>();
        let mut current = lock(&worker.realtime);
        if current
            .as_ref()
            .is_some_and(|c| c.connected == connected && c.error == error)
        {
            return;
        }
        *current = Some(RealtimeStatus {
            connected,
            since: Utc::now(),
            error,
        });
    }
    let _ = app.emit("sync", status(app));
}

fn listen(app: AppHandle) {
    let stopping = || app.state::<SyncWorker>().stopping.load(Ordering::Acquire);
    let mut wait = LISTEN_RETRY;
    let mut reported: Option<String> = None;
    // Bu açılışta bir kez bağlandı mı (günlükte ilk bağlanma ve kopmadan sonraki ayrı yazılır).
    let mut ever_joined = false;
    while !stopping() {
        let (Some(config), Some(auth)) = (config(&app), load_auth(&app)) else {
            std::thread::sleep(TICK);
            continue;
        };
        let own = lock(&app.state::<Shared>().store).instance_id().to_string();
        let user = auth.user_id.clone();
        let client = Client::new(config.clone());
        // Jeton dinlerken de tazelenir; oturum kapanır, başka hesaba geçilir ya da şema/adres değişirse dinleme biter.
        let mut token = || {
            let cfg_now = self::config(&app)?;
            if cfg_now.url != config.url || cfg_now.schema != config.schema {
                return None;
            }
            let current = load_auth(&app).filter(|a| a.user_id == user)?;
            if !current.expires_within(LISTEN_REFRESH_SECS) {
                return Some(current.access_token);
            }
            refresh(&app, &client, &current)
                .ok()
                .map(|a| a.access_token)
                .or(Some(current.access_token))
        };
        let started = std::time::Instant::now();
        let result = tracky_sync::realtime::listen(tracky_sync::realtime::Listen {
            config: &config,
            user_id: &auth.user_id,
            token: &mut token,
            stop: &stopping,
            on_nudge: &mut |writer: &str| {
                if writer != own {
                    sync_now(app.clone());
                }
            },
            on_joined: &mut || {
                if reported.take().is_some() {
                    log_line(&app, "anında eşitleme yeniden bağlandı");
                } else if !ever_joined {
                    log_line(&app, "anında eşitleme bağlandı");
                }
                ever_joined = true;
                set_realtime(&app, true, None);
            },
        });
        match result {
            Ok(tracky_sync::realtime::Ended::Stopped) => {
                wait = LISTEN_RETRY;
            }
            // Uykudan uyandı: bağlantı ölmüştür, beklemeden yeniden kurulur. Uyanıştan sonraki
            // ilk eşitleme de öne çekilir (uyurken öteki bilgisayarlar değişmiş olabilir).
            Ok(tracky_sync::realtime::Ended::Woke) => {
                set_realtime(&app, false, None);
                sync_now(app.clone());
                continue;
            }
            Err(e) => {
                set_realtime(&app, false, Some(e.clone()));
                // Aynı hata her denemede günlüğe yazılmaz.
                if reported.as_deref() != Some(e.as_str()) {
                    log_line(&app, &format!("anında eşitleme dinlenemiyor: {e}"));
                    reported = Some(e);
                }
                wait = if started.elapsed() >= LISTEN_STABLE {
                    LISTEN_RETRY
                } else {
                    (wait * 2).min(LISTEN_RETRY_MAX)
                };
            }
        }
        // Kapanış bekletilmesin: kısa adımlarla bekle.
        let until = std::time::Instant::now() + wait;
        while !stopping() && std::time::Instant::now() < until {
            std::thread::sleep(Duration::from_millis(500));
        }
    }
}

/// Senkronizasyon döngüsünü başlatır.
pub fn start(app: &tauri::App) -> std::io::Result<()> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.manage(SyncWorker {
        tx: Mutex::new(tx),
        last: Mutex::new(None),
        gate: Mutex::new(()),
        failing_since: Mutex::new(None),
        stopping: AtomicBool::new(false),
        realtime: Mutex::new(None),
    });
    let handle = app.handle().clone();
    std::thread::Builder::new()
        .name("kum-sync".into())
        .spawn(move || run(handle, rx))?;
    let handle = app.handle().clone();
    std::thread::Builder::new()
        .name("kum-realtime".into())
        .spawn(move || listen(handle))
        .map(drop)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tracky_core::Store;

    #[test]
    fn only_tables_whose_shape_changed_are_refetched() {
        let store = Store::open_in_memory().unwrap();
        // İlk eşitleme: her tablo baştan çekilir, şekilleri kaydedilir.
        let first = prepare_tables(&store).unwrap();
        assert!(first.contains(&"sessions") && first.contains(&"settings"));
        store
            .save_setting("sync_cursor:sessions", &"2026-10-01T00:00:00Z")
            .unwrap();
        // Şekil aynıysa hiçbir tablonun imleci silinmez.
        assert!(prepare_tables(&store).unwrap().is_empty());
        assert!(
            store
                .setting::<String>("sync_cursor:sessions")
                .unwrap()
                .is_some()
        );
        // Bir tablonun şekli değişince yalnızca o.
        store
            .save_setting(&format!("{TABLE_SHAPE_PREFIX}sessions"), &"eski")
            .unwrap();
        assert_eq!(prepare_tables(&store).unwrap(), ["sessions"]);
        assert!(
            store
                .setting::<String>("sync_cursor:sessions")
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn the_single_legacy_summary_keeps_existing_cursors() {
        let store = Store::open_in_memory().unwrap();
        store
            .save_setting(CURSOR_VERSION_KEY, &tracky_core::sync::legacy_fingerprint())
            .unwrap();
        store
            .save_setting("sync_cursor:sessions", &"2026-10-01T00:00:00Z")
            .unwrap();
        // 0.9.44'ün tek özetiyle eşitlenmiş tablolar baştan çekilmez; sonradan eklenenler çekilir.
        let refetched = prepare_tables(&store).unwrap();
        assert!(!refetched.contains(&"sessions"), "{refetched:?}");
        assert!(refetched.contains(&"timesheet_marks"), "{refetched:?}");
        assert!(
            store
                .setting::<String>("sync_cursor:sessions")
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn edit_commands_are_registered_commands() {
        // Yazım hatası olan ad hiçbir zaman eşitlemeyi tetiklemezdi.
        let handler = include_str!("lib.rs");
        for name in EDIT_COMMANDS {
            let entry = format!("{name},");
            assert!(
                handler.lines().map(str::trim).any(|l| l == entry
                    || l.strip_suffix(entry.as_str())
                        .is_some_and(|p| p.ends_with("::"))),
                "{name} kayıtlı bir komut değil"
            );
        }
        let mut sorted = EDIT_COMMANDS.to_vec();
        sorted.sort_unstable();
        assert_eq!(sorted, EDIT_COMMANDS, "liste alfabetik kalsın");
    }

    #[test]
    fn the_message_names_what_to_do() {
        let ok = SyncSummary {
            pushed: 3,
            pulled: 2,
            ..Default::default()
        };
        assert_eq!(summary_message(&ok, None), "3 gönderildi, 2 alındı");
        let behind = summary_message(&ok, Some("MacBook Air".into()));
        assert!(behind.ends_with("MacBook Air eski sürümde: o bilgisayarda Kum'u güncelle"));
        let skipped = SyncSummary {
            skipped: 4,
            settings_unavailable: true,
            ..ok
        };
        let m = summary_message(&skipped, None);
        assert!(
            m.contains("4 kayıt bu sürümde okunamadığı için atlandı"),
            "{m}"
        );
        assert!(m.contains("0008_settings.sql"), "{m}");
    }

    #[test]
    fn missing_migrations_are_named() {
        assert!(
            migration_hint("new row violates check constraint \"rules_field_check\"".into())
                .contains("0006_domain_rules.sql")
        );
        assert!(
            migration_hint("relation \"clients\" does not exist".into())
                .contains("0005_clients.sql")
        );
        assert_eq!(migration_hint("ağ hatası".into()), "ağ hatası");
    }
}
