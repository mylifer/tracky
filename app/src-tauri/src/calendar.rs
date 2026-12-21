//! Takvimler (ICS): yayımlanan bir ya da birden çok .ics bağlantısı (Outlook, Google,
//! müşteri takvimleri) arka planda okunur, toplantılar zaman çizelgesi önerilerine girer.
//! Son okunan dosyalar diske de yazılır; çevrim dışı açılışta toplantılar yine görünür.
//! Bağlantılar eşitlenen bir ayardır: başka bilgisayarda değişince ya da kaldırılınca
//! burada da hemen yeniden okunur ([`on_synced_settings`]).

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tracky_core::calendar::Calendar;
use tracky_core::timesheet::Meeting;

use crate::lock;
use crate::tracking::Shared;

const URL_KEY: &str = "calendar_url";
const URLS_KEY: &str = "calendar_urls";
const SOURCES_KEY: &str = "calendar_sources";

fn default_true() -> bool {
    true
}

/// Tek bir ICS takvim bağlantısı ve (isteğe bağlı) otomatik proje + LCV kuralı.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarSource {
    pub url: String,
    #[serde(default)]
    pub label: Option<String>,
    /// Doluysa bu takvimdeki toplantılar kurala uymasa bile doğrudan bu projeye yazılır.
    #[serde(default)]
    pub project_id: Option<String>,
    /// LCV (`PARTSTAT=ACCEPTED`) denetimi için bu iş hesabının e-postası (isteğe bağlı).
    #[serde(default)]
    pub email: Option<String>,
    /// Yalnızca LCV'de "Katıldım" (`ACCEPTED` / Outlook `BUSY`) olan toplantıları otomatik ata.
    #[serde(default = "default_true")]
    pub only_accepted: bool,
}

impl CalendarSource {
    fn from_url(url: String) -> Self {
        Self {
            url,
            label: None,
            project_id: None,
            email: None,
            only_accepted: true,
        }
    }
}
/// Arka planda bu aralıkla yeniden okunur.
const INTERVAL: Duration = Duration::from_secs(15 * 60);
/// Okunamazsa bu aralıklarla yeniden denenir, sonra olağan aralığa dönülür.
const RETRY: &[Duration] = &[
    Duration::from_secs(60),
    Duration::from_secs(2 * 60),
    Duration::from_secs(5 * 60),
    Duration::from_secs(10 * 60),
];
/// Outlook büyük takvimi yavaş üretir: bağlantı kısa, indirme uzun bekler (60 sn yetmiyordu).
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const TIMEOUT: Duration = Duration::from_secs(180);
/// Yıllarca geçmişi olan takvim birkaç MB olabilir.
const MAX_BYTES: u64 = 64 * 1024 * 1024;

type CmdResult<T> = Result<T, String>;

pub enum CalendarCommand {
    Now,
    Shutdown,
}

pub struct CalendarState {
    tx: Mutex<Sender<CalendarCommand>>,
    calendars: Mutex<Vec<(String, Arc<Calendar>)>>,
    /// Bellekteki takvimlerin bağlantıları (eşitlemeyle gelen bağlantılarla karşılaştırılır).
    source: Mutex<Vec<String>>,
    last: Mutex<Option<LastFetch>>,
    /// Son başarılı okuma; açılışta önbellek dosyasının zamanı.
    last_ok: Mutex<Option<DateTime<Utc>>>,
    /// Takvimi değiştirenleri (yenileme, bağlantı değişikliği) sıraya koyar: yenileme
    /// bağlantıyı bunu tutarken yeniden denetler, kaldırılan takvim geri yazılmaz. Yalnızca
    /// bu dosyada ve her zaman önce alınır (depo ve takvim kilitlerinden önce).
    update: Mutex<()>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LastFetch {
    at: DateTime<Utc>,
    ok: bool,
    message: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarStatus {
    url: Option<String>,
    urls: Vec<String>,
    sources: Vec<CalendarSource>,
    /// Takvimlerdeki toplam etkinlik sayısı (tekrarlar açılmadan).
    events: usize,
    last: Option<LastFetch>,
    /// Son başarılı okuma: okunamıyorsa toplantılar bu andaki takvimlerden.
    last_ok: Option<DateTime<Utc>>,
    /// Zaman çizelgesine alınmaması seçilen toplantı serisi sayısı.
    ignored: usize,
}

fn cache_path_for(app: &AppHandle, url: &str) -> Option<PathBuf> {
    use sha2::{Digest, Sha256};
    let hash = Sha256::digest(url.trim().as_bytes());
    let mut hex = String::with_capacity(12);
    for b in &hash[..6] {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    app.path()
        .app_data_dir()
        .ok()
        .map(|d| d.join(format!("calendar-{hex}.ics")))
}

fn legacy_cache_path(app: &AppHandle, index: usize) -> Option<PathBuf> {
    let name = if index == 0 {
        "calendar.ics".to_string()
    } else {
        format!("calendar-{index}.ics")
    };
    app.path().app_data_dir().ok().map(|d| d.join(name))
}

fn saved_urls(app: &AppHandle) -> Vec<String> {
    let shared = app.state::<Shared>();
    let store = lock(&shared.store);
    if let Ok(Some(list)) = store.setting::<Vec<String>>(URLS_KEY) {
        let clean: Vec<String> = list
            .into_iter()
            .map(|u| u.trim().to_string())
            .filter(|u| !u.is_empty())
            .collect();
        if !clean.is_empty() {
            return clean;
        }
    }
    store
        .setting::<Option<String>>(URL_KEY)
        .ok()
        .flatten()
        .flatten()
        .map(|u| u.trim().to_string())
        .filter(|u| !u.is_empty())
        .into_iter()
        .collect()
}

fn save_urls(app: &AppHandle, urls: &[String]) -> CmdResult<()> {
    let shared = app.state::<Shared>();
    let store = lock(&shared.store);
    let first = urls.first().cloned();
    store
        .save_setting(URL_KEY, &first)
        .map_err(|e| e.to_string())?;
    store
        .save_setting(URLS_KEY, &urls)
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn saved_sources(app: &AppHandle) -> Vec<CalendarSource> {
    let shared = app.state::<Shared>();
    let store = lock(&shared.store);
    if let Ok(Some(list)) = store.setting::<Vec<CalendarSource>>(SOURCES_KEY) {
        let clean: Vec<CalendarSource> = list
            .into_iter()
            .filter(|s| !s.url.trim().is_empty())
            .collect();
        if !clean.is_empty() {
            return clean;
        }
    }
    drop(store);
    saved_urls(app)
        .into_iter()
        .map(CalendarSource::from_url)
        .collect()
}

fn save_sources(app: &AppHandle, sources: &[CalendarSource]) -> CmdResult<()> {
    let urls: Vec<String> = sources.iter().map(|s| s.url.clone()).collect();
    save_urls(app, &urls)?;
    let shared = app.state::<Shared>();
    let store = lock(&shared.store);
    store
        .save_setting(SOURCES_KEY, &sources)
        .map_err(|e| e.to_string())?;
    Ok(())
}
/// `webcal://` (Outlook'un "abone ol" bağlantısı) da kabul edilir.
fn normalize(url: &str) -> CmdResult<String> {
    let url = url.trim();
    let url = match url.strip_prefix("webcal://") {
        Some(rest) => format!("https://{rest}"),
        None => url.to_string(),
    };
    if !url.starts_with("https://") {
        return Err(
            "Bağlantı https:// ya da webcal:// ile başlamalı (Outlook → Ayarlar → Takvim → \
                    Paylaşılan takvimler → Takvim yayımla → ICS)"
                .into(),
        );
    }
    Ok(url)
}

/// Okuma hatasının iletisi; zaman aşımı ne kadar beklendiğini söyler.
fn describe(e: ureq::Error) -> String {
    match e {
        ureq::Error::Timeout(_) => format!(
            "Takvim okunamadı: sunucu {} saniyede yanıt vermedi",
            TIMEOUT.as_secs()
        ),
        e => format!("Takvim okunamadı: {e}"),
    }
}

fn fetch(url: &str) -> CmdResult<String> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_connect(Some(CONNECT_TIMEOUT))
        .timeout_global(Some(TIMEOUT))
        .build()
        .into();
    let mut resp = agent.get(url).call().map_err(describe)?;
    let status = resp.status().as_u16();
    let text = resp
        .body_mut()
        .with_config()
        .limit(MAX_BYTES)
        .read_to_string()
        .map_err(describe)?;
    if status >= 400 {
        return Err(format!(
            "Takvim okunamadı (HTTP {status}); bağlantı kaldırılmış ya da yayım durdurulmuş olabilir"
        ));
    }
    if !text.contains("BEGIN:VCALENDAR") {
        return Err(
            "Bağlantı bir takvim (.ics) döndürmedi; HTML değil ICS bağlantısını kopyala".into(),
        );
    }
    Ok(text)
}

/// Okunamadığında sıradaki deneme ne zaman: önce kısa aralıklarla, sonra olağan aralıkla.
fn retry_after(failures: usize) -> Duration {
    match failures {
        0 => INTERVAL,
        n => RETRY.get(n - 1).copied().unwrap_or(INTERVAL),
    }
}

fn cleanup_caches_except(app: &AppHandle, keep_urls: &[String]) {
    let Ok(dir) = app.path().app_data_dir() else {
        return;
    };
    let keep: HashSet<PathBuf> = keep_urls
        .iter()
        .filter_map(|u| cache_path_for(app, u))
        .collect();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if (name == "calendar.ics" || (name.starts_with("calendar-") && name.ends_with(".ics")))
                && !keep.contains(&path)
            {
                let _ = std::fs::remove_file(path);
            }
        }
    }
}

/// Bağlantılardan okur, ayrıştırır, önbelleğe yazar. Hata durumunda eski takvimler kalır.
/// Bağlantı yoksa ya da en az biri okunduysa `true`.
fn refresh(app: &AppHandle) -> bool {
    let state = app.state::<CalendarState>();
    let urls = saved_urls(app);
    if urls.is_empty() {
        let update = lock(&state.update);
        if saved_urls(app).is_empty() && !lock(&state.source).is_empty() {
            forget(app);
            drop(update);
            let _ = app.emit("calendar", status(app));
        }
        return true;
    }
    let mut fetched: Vec<(usize, String, Calendar)> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    for (i, url) in urls.iter().enumerate() {
        match fetch(url) {
            Ok(text) => {
                let cal = Calendar::parse(&text);
                fetched.push((i, text, cal));
            }
            Err(e) => errors.push(e.replace(url, "<takvim bağlantısı>")),
        }
    }
    let _update = lock(&state.update);
    if saved_urls(app) != urls {
        return true;
    }
    let failing = lock(&state.last).as_ref().is_some_and(|l| !l.ok);
    let last = if errors.is_empty() {
        let mut cals = Vec::with_capacity(fetched.len());
        let mut total = 0;
        for (i, text, cal) in fetched {
            if let Some(url) = urls.get(i) {
                if let Some(path) = cache_path_for(app, url) {
                    let _ = std::fs::write(path, &text);
                }
                total += cal.len();
                cals.push((url.clone(), Arc::new(cal)));
            }
        }
        cleanup_caches_except(app, &urls);
        *lock(&state.calendars) = cals;
        *lock(&state.source) = urls;
        if failing {
            log_info!("takvimler yeniden okundu ({total} etkinlik)");
        }
        *lock(&state.last_ok) = Some(Utc::now());
        LastFetch {
            at: Utc::now(),
            ok: true,
            message: format!("{total} etkinlik"),
        }
    } else if !fetched.is_empty() {
        // Kısmi başarı: okunanlar güncellenir, diğerleri URL anahtarına göre önbellekten korunur.
        let prev_map: std::collections::HashMap<String, Arc<Calendar>> =
            lock(&state.calendars).iter().cloned().collect();
        let mut fetched_map: std::collections::HashMap<String, Arc<Calendar>> =
            std::collections::HashMap::new();
        for (i, text, cal) in fetched {
            if let Some(url) = urls.get(i) {
                if let Some(path) = cache_path_for(app, url) {
                    let _ = std::fs::write(path, &text);
                }
                fetched_map.insert(url.clone(), Arc::new(cal));
            }
        }
        let next: Vec<(String, Arc<Calendar>)> = urls
            .iter()
            .filter_map(|url| {
                fetched_map
                    .remove(url)
                    .or_else(|| prev_map.get(url).cloned())
                    .map(|cal| (url.clone(), cal))
            })
            .collect();
        let total: usize = next.iter().map(|(_, c)| c.len()).sum();
        *lock(&state.calendars) = next;
        *lock(&state.source) = urls;
        *lock(&state.last_ok) = Some(Utc::now());
        if !failing {
            log_error!("{}", errors.join("; "));
        }
        LastFetch {
            at: Utc::now(),
            ok: false,
            message: format!("{total} etkinlik ({})", errors[0]),
        }
    } else {
        if !failing {
            log_error!("{}", errors.join("; "));
        }
        LastFetch {
            at: Utc::now(),
            ok: false,
            message: errors.into_iter().next().unwrap_or_default(),
        }
    };
    let ok = last.ok;
    *lock(&state.last) = Some(last);
    drop(_update);
    let _ = app.emit("calendar", status(app));
    ok
}

fn status(app: &AppHandle) -> CalendarStatus {
    let state = app.state::<CalendarState>();
    let events: usize = lock(&state.calendars).iter().map(|(_, c)| c.len()).sum();
    let ignored = lock(&app.state::<Shared>().store)
        .meeting_assignments()
        .map(|a| a.values().filter(|p| p.is_none()).count())
        .unwrap_or(0);
    let sources = saved_sources(app);
    let urls: Vec<String> = sources.iter().map(|s| s.url.clone()).collect();
    CalendarStatus {
        url: urls.first().cloned(),
        urls,
        sources,
        events,
        last: lock(&state.last).clone(),
        last_ok: *lock(&state.last_ok),
        ignored,
    }
}

/// `[from, to)` ile kesişen toplantılar; takvim bağlı değilse boş.
/// Takvime varsayılan proje bağlandıysa ve (istendiyse) LCV "Katıldım" ise `calendar_project_id`
/// doldurulur; açıkça reddedilen (`DECLINED`) toplantılar atlanır.
pub fn meetings(app: &AppHandle, from: DateTime<Utc>, to: DateTime<Utc>) -> Vec<Meeting> {
    let calendars = lock(&app.state::<CalendarState>().calendars).clone();
    let sources = saved_sources(app);
    // Birden çok takvim bağlıysa (örn. kendi iş takvimin + müşteri takvimi), birincil/genel
    // takvimin baskın Teams kiracısı kullanıcının kendi kurumu kabul edilir.
    let primary_own_tenant: Option<String> = calendars
        .iter()
        .find(|(url, cal)| {
            cal.own_tenant_id().is_some()
                && sources
                    .iter()
                    .find(|s| &s.url == url)
                    .is_none_or(|s| s.project_id.is_none())
        })
        .or_else(|| {
            calendars
                .iter()
                .find(|(_, cal)| cal.own_tenant_id().is_some())
        })
        .and_then(|(_, cal)| cal.own_tenant_id().map(str::to_string));
    let mut seen: std::collections::HashMap<(String, DateTime<Utc>, DateTime<Utc>), usize> =
        std::collections::HashMap::new();
    let mut out: Vec<Meeting> = Vec::new();
    for (url, cal) in calendars {
        let src = sources.iter().find(|s| s.url == url);
        for mut m in cal.meetings(from, to) {
            if let (Some(own_tid), Some(tid)) = (&primary_own_tenant, &m.teams_tenant_id) {
                m.external_tenant = own_tid != tid;
            }
            if let Some(src) = src {
                if src.only_accepted && m.is_declined(src.email.as_deref()) {
                    continue;
                }
                if let Some(ref pid) = src.project_id
                    && !pid.is_empty()
                    && (!src.only_accepted || m.is_accepted(src.email.as_deref()))
                {
                    m.calendar_project_id = Some(pid.clone());
                }
            }
            let key = (m.uid.clone(), m.start, m.end);
            if let Some(&idx) = seen.get(&key) {
                // İlk takvimde varsayılan proje yoksa sonraki takvimin projesini koru.
                if out[idx].calendar_project_id.is_none() && m.calendar_project_id.is_some() {
                    out[idx].calendar_project_id = m.calendar_project_id;
                }
            } else {
                seen.insert(key, out.len());
                out.push(m);
            }
        }
    }
    out.sort_by_key(|m| (m.start, m.end));
    out
}

/// Takvimlerdeki her seriden bir örnek (toplantı önerileri geçmişten öğrenir); takvim bağlı
/// değilse boş.
pub fn series(app: &AppHandle) -> Vec<Meeting> {
    let calendars = lock(&app.state::<CalendarState>().calendars).clone();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for (_, cal) in calendars {
        for m in cal.series() {
            if seen.insert(m.uid.clone()) {
                out.push(m);
            }
        }
    }
    out
}

fn run(app: AppHandle, rx: Receiver<CalendarCommand>) {
    // Önce son okunan dosyalar: ağ beklenmeden toplantılar görünsün. `cals` dizisi her zaman
    // `urls`/`sources` ile bire bir aynı dizinde tutulur (eksik dosya varsa boş takvim).
    let urls = saved_urls(&app);
    if !urls.is_empty() {
        let mut cals = Vec::with_capacity(urls.len());
        let mut any_loaded = false;
        let mut newest: Option<DateTime<Utc>> = None;
        for (i, url) in urls.iter().enumerate() {
            let path = cache_path_for(&app, url)
                .filter(|p| p.exists())
                .or_else(|| legacy_cache_path(&app, i).filter(|p| p.exists()));
            if let Some(path) = path
                && let Ok(text) = std::fs::read_to_string(&path)
            {
                any_loaded = true;
                cals.push((url.clone(), Arc::new(Calendar::parse(&text))));
                if let Ok(m) = std::fs::metadata(&path).and_then(|m| m.modified()) {
                    let t = DateTime::<Utc>::from(m);
                    newest = Some(newest.map_or(t, |prev| prev.max(t)));
                }
            } else {
                cals.push((url.clone(), Arc::new(Calendar::parse(""))));
            }
        }
        if any_loaded {
            let state = app.state::<CalendarState>();
            let _update = lock(&state.update);
            if saved_urls(&app) == urls {
                *lock(&state.calendars) = cals;
                *lock(&state.source) = urls;
                *lock(&state.last_ok) = newest;
            }
        }
    }
    let mut failures = 0;
    loop {
        failures = if refresh(&app) { 0 } else { failures + 1 };
        match rx.recv_timeout(retry_after(failures)) {
            Ok(CalendarCommand::Now) | Err(RecvTimeoutError::Timeout) => {}
            Ok(CalendarCommand::Shutdown) | Err(RecvTimeoutError::Disconnected) => return,
        }
    }
}

pub fn start(app: &tauri::App) -> std::io::Result<()> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.manage(CalendarState {
        tx: Mutex::new(tx),
        calendars: Mutex::new(Vec::new()),
        source: Mutex::new(Vec::new()),
        last: Mutex::new(None),
        last_ok: Mutex::new(None),
        update: Mutex::new(()),
    });
    let handle = app.handle().clone();
    std::thread::Builder::new()
        .name("kum-calendar".into())
        .spawn(move || run(handle, rx))
        .map(drop)
}

/// Eşitlemeyle ayarlar geldikten sonra: bağlantılar başka bilgisayarda değiştiyse ya da
/// kaldırıldıysa takvimler hemen yeniden okunur.
pub fn on_synced_settings(app: &AppHandle) {
    let state = app.state::<CalendarState>();
    if saved_urls(app) != *lock(&state.source) {
        let _ = lock(&state.tx).send(CalendarCommand::Now);
    }
}

/// Takvimleri bellekten ve diskten kaldırır. Çağıran [`CalendarState::update`] kilidini tutar.
fn forget(app: &AppHandle) {
    let state = app.state::<CalendarState>();
    lock(&state.calendars).clear();
    lock(&state.source).clear();
    *lock(&state.last) = None;
    *lock(&state.last_ok) = None;
    cleanup_caches_except(app, &[]);
}

pub fn shutdown(app: &AppHandle) {
    let _ = lock(&app.state::<CalendarState>().tx).send(CalendarCommand::Shutdown);
}

#[tauri::command]
pub async fn calendar_status(app: AppHandle) -> CalendarStatus {
    status(&app)
}

/// Tek bağlantıyı kaydeder (önce bir kez okuyup doğrular); `None` tüm bağlantıları kaldırır.
#[tauri::command]
pub async fn set_calendar_url(app: AppHandle, url: Option<String>) -> CmdResult<CalendarStatus> {
    let state = app.state::<CalendarState>();
    match url.filter(|u| !u.trim().is_empty()) {
        Some(url) => {
            let url = normalize(&url)?;
            let check = url.clone();
            let text = tauri::async_runtime::spawn_blocking(move || fetch(&check))
                .await
                .map_err(|e| e.to_string())??;
            let cal = Calendar::parse(&text);
            let _update = lock(&state.update);
            if let Some(path) = cache_path_for(&app, &url) {
                let _ = std::fs::write(path, &text);
            }
            cleanup_caches_except(&app, std::slice::from_ref(&url));
            *lock(&state.last_ok) = Some(Utc::now());
            save_sources(&app, &[CalendarSource::from_url(url.clone())])?;
            *lock(&state.last) = Some(LastFetch {
                at: Utc::now(),
                ok: true,
                message: format!("{} etkinlik", cal.len()),
            });
            *lock(&state.calendars) = vec![(url.clone(), Arc::new(cal))];
            *lock(&state.source) = vec![url];
        }
        None => {
            let _update = lock(&state.update);
            save_sources(&app, &[])?;
            forget(&app);
        }
    }
    let status = status(&app);
    let _ = app.emit("calendar", status.clone());
    crate::sync::soon(&app);
    Ok(status)
}

/// Yeni bir ICS takvim bağlantısı ekler (önce okuyup doğrular).
#[tauri::command]
pub async fn add_calendar_url(app: AppHandle, url: String) -> CmdResult<CalendarStatus> {
    let url = normalize(&url)?;
    let existing = saved_urls(&app);
    if existing.iter().any(|u| u == &url) {
        return Err("Bu takvim bağlantısı zaten ekli.".into());
    }
    let check = url.clone();
    let text = tauri::async_runtime::spawn_blocking(move || fetch(&check))
        .await
        .map_err(|e| e.to_string())??;
    let cal = Calendar::parse(&text);
    let state = app.state::<CalendarState>();
    let _update = lock(&state.update);
    let mut sources = saved_sources(&app);
    if sources.iter().any(|s| s.url == url) {
        return Ok(status(&app));
    }
    if let Some(path) = cache_path_for(&app, &url) {
        let _ = std::fs::write(path, &text);
    }
    sources.push(CalendarSource::from_url(url.clone()));
    let urls: Vec<String> = sources.iter().map(|s| s.url.clone()).collect();
    save_sources(&app, &sources)?;
    let mut cals = lock(&state.calendars);
    cals.retain(|(u, _)| u != &url);
    cals.push((url, Arc::new(cal)));
    let total: usize = cals.iter().map(|(_, c)| c.len()).sum();
    drop(cals);
    *lock(&state.source) = urls;
    *lock(&state.last_ok) = Some(Utc::now());
    *lock(&state.last) = Some(LastFetch {
        at: Utc::now(),
        ok: true,
        message: format!("{total} etkinlik"),
    });
    drop(_update);
    let status = status(&app);
    let _ = app.emit("calendar", status.clone());
    crate::sync::soon(&app);
    Ok(status)
}

/// Belirli bir ICS takvim bağlantısını kaldırır.
#[tauri::command]
pub async fn remove_calendar_url(app: AppHandle, url: String) -> CmdResult<CalendarStatus> {
    let state = app.state::<CalendarState>();
    let _update = lock(&state.update);
    let mut sources = saved_sources(&app);
    let pos = sources.iter().position(|s| s.url == url);
    if let Some(i) = pos {
        sources.remove(i);
        save_sources(&app, &sources)?;
        if sources.is_empty() {
            forget(&app);
        } else {
            let urls: Vec<String> = sources.iter().map(|s| s.url.clone()).collect();
            let mut cals = lock(&state.calendars);
            cals.retain(|(u, _)| u != &url);
            drop(cals);
            *lock(&state.source) = urls.clone();
            cleanup_caches_except(&app, &urls);
            let _ = lock(&state.tx).send(CalendarCommand::Now);
        }
    }
    drop(_update);
    let status = status(&app);
    let _ = app.emit("calendar", status.clone());
    crate::sync::soon(&app);
    Ok(status)
}

/// Bir takvim bağlantısının adını, otomatik atanacak projesini, LCV e-postasını ve
/// "yalnızca katıldıklarım" seçeneğini günceller.
#[tauri::command]
pub async fn update_calendar_source(
    app: AppHandle,
    mut source: CalendarSource,
) -> CmdResult<CalendarStatus> {
    source.label = source
        .label
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    source.project_id = source
        .project_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    source.email = source
        .email
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());
    let state = app.state::<CalendarState>();
    let _update = lock(&state.update);
    let mut sources = saved_sources(&app);
    if let Some(slot) = sources.iter_mut().find(|s| s.url == source.url) {
        *slot = source;
        save_sources(&app, &sources)?;
    }
    drop(_update);
    let status = status(&app);
    let _ = app.emit("calendar", status.clone());
    crate::sync::soon(&app);
    Ok(status)
}

#[tauri::command]
pub fn refresh_calendar(app: AppHandle) {
    let _ = lock(&app.state::<CalendarState>().tx).send(CalendarCommand::Now);
}

/// Yoksayılan toplantıları geri getirir.
#[tauri::command]
pub async fn restore_ignored_meetings(app: AppHandle) -> CmdResult<CalendarStatus> {
    lock(&app.state::<Shared>().store)
        .restore_ignored_meetings()
        .map_err(|e| e.to_string())?;
    Ok(status(&app))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calendar_links_are_normalized() {
        assert_eq!(
            normalize(" webcal://outlook.office365.com/owa/calendar/x/calendar.ics").unwrap(),
            "https://outlook.office365.com/owa/calendar/x/calendar.ics"
        );
        assert!(normalize("http://example.com/a.ics").is_err());
    }

    #[test]
    fn a_failed_read_is_retried_soon_then_at_the_usual_interval() {
        assert_eq!(retry_after(0), INTERVAL);
        assert_eq!(retry_after(1), Duration::from_secs(60));
        assert_eq!(retry_after(4), Duration::from_secs(10 * 60));
        assert_eq!(retry_after(9), INTERVAL);
    }
}
