use std::collections::HashMap;
use std::ffi::c_void;
use std::iter::once;
use std::path::Path;
use std::ptr;

use tracky_core::{ActiveWindow, ActivityProvider};
use windows_sys::Win32::Foundation::{CloseHandle, HWND, LPARAM};
use windows_sys::Win32::Storage::FileSystem::{
    GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW,
};
use windows_sys::Win32::System::SystemInformation::GetTickCount;
use windows_sys::Win32::System::Threading::{
    OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};
use windows_sys::Win32::System::WindowsProgramming::QueryUnbiasedInterruptTime;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumChildWindows, GetForegroundWindow, GetWindowTextLengthW, GetWindowTextW,
    GetWindowThreadProcessId,
};
use windows_sys::core::BOOL;

use crate::address::{AddressCache, looks_like_address};
use crate::signals::{self, ConsentEntry, Process};
use crate::{Permissions, PlatformError};

/// UWP uygulamalarını barındıran süreç; gerçek uygulama alt penceredir.
const UWP_HOST: &str = "ApplicationFrameHost.exe";
/// Ekran kilitliyken öne gelen süreçler.
const IGNORED_EXES: &[&str] = &["LockApp.exe"];

#[derive(Debug, Default)]
pub struct SystemProvider {
    /// exe yolu -> görünen ad (sürüm bilgisini her saniye okumamak için).
    names: HashMap<String, String>,
    addresses: AddressCache,
    automation: Automation,
    media: Media,
}

impl ActivityProvider for SystemProvider {
    type Error = PlatformError;

    fn active_window(&mut self) -> Result<Option<ActiveWindow>, PlatformError> {
        self.active_window_with(&|_| true)
    }

    fn active_window_with(
        &mut self,
        read_title: &dyn Fn(&str) -> bool,
    ) -> Result<Option<ActiveWindow>, PlatformError> {
        // SAFETY: Parametresiz sorgu.
        let hwnd = unsafe { GetForegroundWindow() };
        if hwnd.is_null() {
            return Ok(None);
        }
        let pid = window_pid(hwnd);
        let Some(mut path) = process_path(pid) else {
            return Ok(None);
        };
        if file_name(&path).eq_ignore_ascii_case(UWP_HOST)
            && let Some(child) = uwp_child_pid(hwnd, pid).and_then(process_path)
        {
            path = child;
        }
        let exe = file_name(&path);
        if IGNORED_EXES.iter().any(|i| i.eq_ignore_ascii_case(exe)) {
            return Ok(None);
        }
        let app_name = self
            .names
            .entry(path.clone())
            .or_insert_with(|| display_name(&path))
            .clone();
        // Başlığı okunmayan uygulamanın (gizlilik) adresi de okunmaz.
        let readable = read_title(&path);
        let title = if readable {
            window_text(hwnd)
        } else {
            String::new()
        };
        let url = if readable && tracky_core::browser::is_browser(&path) {
            let automation = &mut self.automation;
            self.addresses
                .get(&path, &title, || automation.browser_address(hwnd))
        } else {
            None
        };
        Ok(Some(ActiveWindow {
            app_id: path,
            app_name,
            title,
            url,
        }))
    }

    fn idle_seconds(&mut self) -> Result<u64, PlatformError> {
        let mut info = LASTINPUTINFO {
            cbSize: size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        // SAFETY: `info` doğru boyutla başlatıldı.
        if unsafe { GetLastInputInfo(&mut info) } == 0 {
            return Ok(0);
        }
        // Her iki değer de ~49 günde bir taşar; wrapping_sub bunu doğru hesaplar.
        let elapsed_ms = unsafe { GetTickCount() }.wrapping_sub(info.dwTime);
        Ok(u64::from(elapsed_ms / 1000))
    }

    /// Bir uygulama ekranı uyanık tutuyor ve bu bir izleme: video oynuyor, tam ekran (video,
    /// sunum) ya da görüşmede mikrofon açık. Windows ekranı kimin uyanık tuttuğunu söylemez;
    /// ekranı hep açık tutan araç (PowerToys Awake) tek başına sayılmasın diye ikisi birlikte
    /// aranır.
    fn display_kept_awake(&mut self) -> bool {
        // Ekranı kimse uyanık tutmuyorsa öteki sinyallere (medya, süreçler) hiç bakılmaz.
        display_required()
            && (self.media.playing() || foreground_fullscreen() || !microphone_users().is_empty())
    }

    /// Mikrofonu kullanan uygulamalar (Windows'un gizlilik kaydından). Windows ekranı uyanık
    /// tutan uygulamayı söylemez: sessize alınmış görüşme mikrofonu açık tuttuğu sürece sayılır.
    fn call_apps(&mut self) -> tracky_core::platform::CallApps {
        tracky_core::platform::CallApps {
            microphone: microphone_users(),
            display: Vec::new(),
        }
    }

    /// Uyku ve hazırda bekletmede ilerlemeyen kesme saati (100 ns birimi). Takip bir süre
    /// takılınca (yoğun bir sorgu, yavaş bir pencere) bu saat ilerlemeye devam eder; böylece
    /// gecikme uyku sanılıp aradaki çalışma "Boşta" olmaz.
    fn awake_clock(&self) -> Option<std::time::Duration> {
        let mut ticks = 0u64;
        // SAFETY: Çıktı işaretçisi geçerli bir u64'e işaret ediyor.
        (unsafe { QueryUnbiasedInterruptTime(&mut ticks) } != 0)
            .then(|| std::time::Duration::from_nanos(ticks.saturating_mul(100)))
    }
}

pub fn diagnose() -> String {
    let mut provider = SystemProvider::default();
    format!(
        "pencere={:?} idle={:?}s ekran_açık={} medya={} tam_ekran={} mikrofon={:?}",
        provider.active_window(),
        provider.idle_seconds(),
        display_required(),
        provider.media.playing(),
        foreground_fullscreen(),
        microphone_users()
    )
}

/// COM başlatma koruyucusu: `CoInitializeEx` başarılı olduysa bırakılırken `CoUninitialize`
/// çağırır. COM nesnelerinden sonra alan olarak tanımlanmalı ki önce nesneler bırakılsın.
#[derive(Default)]
struct ComGuard(bool);

impl ComGuard {
    fn init(&mut self) {
        use windows::Win32::System::Com::{COINIT_MULTITHREADED, CoInitializeEx};
        if !self.0 {
            // SAFETY: COM bu iş parçacığında başlatılır; yalnızca başarılı olursa `Drop` kapatır.
            self.0 = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok();
        }
    }
}

impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.0 {
            // SAFETY: Bu koruyucunun başlattığı COM oturumu kapatılır.
            unsafe { windows::Win32::System::Com::CoUninitialize() };
        }
    }
}

/// UI Automation istemcisi; ilk kullanımda bir kez oluşturulur.
#[derive(Default)]
struct Automation {
    client: Option<windows::Win32::UI::Accessibility::IUIAutomation>,
    tried: bool,
    com: ComGuard,
}

impl std::fmt::Debug for Automation {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Automation")
            .field("ready", &self.client.is_some())
            .finish()
    }
}

impl Automation {
    /// Tarayıcı penceresindeki adres çubuğunun metni: pencerenin ağacındaki ilk düzenleme
    /// alanı (Chrome, Edge, Brave ve Firefox'ta adres çubuğu, araç çubuğu içerikten önce gelir).
    fn browser_address(&mut self, hwnd: HWND) -> Option<String> {
        use windows::Win32::System::Variant::VARIANT;
        use windows::Win32::UI::Accessibility::{
            IUIAutomationValuePattern, TreeScope_Descendants, UIA_ControlTypePropertyId,
            UIA_EditControlTypeId, UIA_ValuePatternId,
        };
        let client = self.client()?;
        // SAFETY: COM çağrıları bu iş parçacığında başlatılmış COM üzerinde; `hwnd` öndeki
        // pencere (kapanmışsa çağrı hata döner).
        unsafe {
            let root = client
                .ElementFromHandle(windows::Win32::Foundation::HWND(hwnd))
                .ok()?;
            let is_edit = client
                .CreatePropertyCondition(
                    UIA_ControlTypePropertyId,
                    &VARIANT::from(UIA_EditControlTypeId.0),
                )
                .ok()?;
            let edit = root.FindFirst(TreeScope_Descendants, &is_edit).ok()?;
            let value: IUIAutomationValuePattern =
                edit.GetCurrentPatternAs(UIA_ValuePatternId).ok()?;
            let text = value.CurrentValue().ok()?.to_string();
            looks_like_address(&text).then_some(text)
        }
    }

    fn client(&mut self) -> Option<&windows::Win32::UI::Accessibility::IUIAutomation> {
        use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance};
        use windows::Win32::UI::Accessibility::CUIAutomation;
        if !self.tried {
            self.tried = true;
            self.com.init();
            // SAFETY: COM bu iş parçacığında başlatıldı; UI Automation her modelde çalışır.
            self.client =
                unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok() };
        }
        self.client.as_ref()
    }
}

pub fn permissions() -> Permissions {
    Permissions {
        accessibility: true,
    }
}

pub fn request_permissions() -> Permissions {
    permissions()
}

fn window_text(hwnd: HWND) -> String {
    // SAFETY: `hwnd` geçerli; tampon `len + 1` karakter.
    unsafe {
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 {
            return String::new();
        }
        let mut buf = vec![0u16; len as usize + 1];
        let copied = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        String::from_utf16_lossy(&buf[..copied.max(0) as usize])
    }
}

fn window_pid(hwnd: HWND) -> u32 {
    let mut pid = 0;
    // SAFETY: `pid` yazılabilir.
    unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
    pid
}

fn process_path(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    // SAFETY: Tutamaç her yolda kapatılır; tampon boyutu `size` ile verilir.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut buf = vec![0u16; 1024];
        let mut size = buf.len() as u32;
        let ok =
            QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, buf.as_mut_ptr(), &mut size);
        CloseHandle(handle);
        (ok != 0).then(|| String::from_utf16_lossy(&buf[..size as usize]))
    }
}

/// Mikrofon izinlerinin kaydı (kullanıcının): uygulama başına son kullanımın başı ve sonu.
const MIC_CONSENT: &str =
    r"Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone";

/// Mikrofonu şu an kullanan uygulamalar ([`signals::microphone_users`]). Süreçler yalnızca
/// kayıtta süren bir kullanım varsa taranır.
fn microphone_users() -> Vec<String> {
    let entries = consent_entries();
    if !entries.iter().any(ConsentEntry::in_use) {
        return Vec::new();
    }
    signals::microphone_users(&entries, &running_processes())
}

/// Gizlilik kaydındaki mikrofon kullanımları: paketsiz uygulamalar `NonPackaged` altında exe
/// yoluyla, paketliler paket ailesiyle.
fn consent_entries() -> Vec<ConsentEntry> {
    use windows_sys::Win32::System::Registry::HKEY_CURRENT_USER;
    let Some(root) = RegKey::open(HKEY_CURRENT_USER, MIC_CONSENT) else {
        return Vec::new();
    };
    let entry = |key: &RegKey, name: String, packaged: bool| ConsentEntry {
        key: name,
        packaged,
        start: key.qword("LastUsedTimeStart").unwrap_or(0),
        stop: key.qword("LastUsedTimeStop").unwrap_or(0),
    };
    let mut out = Vec::new();
    for name in root.subkeys() {
        let Some(key) = RegKey::open(root.0, &name) else {
            continue;
        };
        if name.eq_ignore_ascii_case("NonPackaged") {
            for app in key.subkeys() {
                if let Some(k) = RegKey::open(key.0, &app) {
                    out.push(entry(&k, app, false));
                }
            }
        } else {
            out.push(entry(&key, name, true));
        }
    }
    out
}

/// Okumak için açılmış kayıt anahtarı; düşünce kapanır.
struct RegKey(windows_sys::Win32::System::Registry::HKEY);

impl RegKey {
    fn open(parent: windows_sys::Win32::System::Registry::HKEY, path: &str) -> Option<RegKey> {
        use windows_sys::Win32::System::Registry::{KEY_READ, RegOpenKeyExW};
        let path = to_wide(path);
        let mut key = ptr::null_mut();
        // SAFETY: Yol NUL ile biten UTF-16; başarıda anahtar bize geçer (Drop kapatır).
        (unsafe { RegOpenKeyExW(parent, path.as_ptr(), 0, KEY_READ, &mut key) } == 0)
            .then_some(RegKey(key))
    }

    /// Alt anahtarların adları.
    fn subkeys(&self) -> Vec<String> {
        use windows_sys::Win32::System::Registry::RegEnumKeyExW;
        let mut out = Vec::new();
        for i in 0.. {
            // Anahtar adı en çok 255 karakter.
            let mut buf = [0u16; 256];
            let mut len = buf.len() as u32;
            // SAFETY: Tampon ve boyutu birlikte verilir; isteğe bağlı çıktılar boş.
            let r = unsafe {
                RegEnumKeyExW(
                    self.0,
                    i,
                    buf.as_mut_ptr(),
                    &mut len,
                    ptr::null(),
                    ptr::null_mut(),
                    ptr::null_mut(),
                    ptr::null_mut(),
                )
            };
            if r != 0 {
                break;
            }
            out.push(String::from_utf16_lossy(&buf[..len as usize]));
        }
        out
    }

    /// 64 bitlik değer (REG_QWORD).
    fn qword(&self, name: &str) -> Option<u64> {
        use windows_sys::Win32::System::Registry::{REG_QWORD, RegQueryValueExW};
        let name = to_wide(name);
        let mut value = 0u64;
        let mut size = size_of::<u64>() as u32;
        let mut kind = 0;
        // SAFETY: Çıktı 8 baytlık değere işaret ediyor, boyutu verildi.
        let r = unsafe {
            RegQueryValueExW(
                self.0,
                name.as_ptr(),
                ptr::null(),
                &mut kind,
                (&mut value as *mut u64).cast(),
                &mut size,
            )
        };
        (r == 0 && kind == REG_QWORD).then_some(value)
    }
}

impl Drop for RegKey {
    fn drop(&mut self) {
        // SAFETY: Anahtar `open` ile açıldı ve bir kez kapatılır.
        unsafe { windows_sys::Win32::System::Registry::RegCloseKey(self.0) };
    }
}

/// Çalışan süreçler: exe yolu ve paketli uygulamada paket ailesi. Açılamayanlar atlanır.
fn running_processes() -> Vec<Process> {
    use windows_sys::Win32::Storage::Packaging::Appx::GetPackageFamilyName;
    use windows_sys::Win32::System::ProcessStatus::K32EnumProcesses;
    let mut pids = vec![0u32; 4096];
    let mut needed = 0u32;
    // SAFETY: Tampon boyutu bayt olarak verilir; `needed` yazılan baytlar.
    if unsafe {
        K32EnumProcesses(
            pids.as_mut_ptr(),
            (pids.len() * size_of::<u32>()) as u32,
            &mut needed,
        )
    } == 0
    {
        return Vec::new();
    }
    pids.truncate(needed as usize / size_of::<u32>());
    let mut out = Vec::new();
    for pid in pids.into_iter().filter(|p| *p != 0) {
        // SAFETY: Tutamaç her yolda kapatılır; tamponlar boyutlarıyla verilir.
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                continue;
            }
            let mut buf = vec![0u16; 1024];
            let mut size = buf.len() as u32;
            let path = (QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_WIN32,
                buf.as_mut_ptr(),
                &mut size,
            ) != 0)
                .then(|| String::from_utf16_lossy(&buf[..size as usize]));
            // Paket ailesi en çok 64 karakter; paketsiz süreçte hata döner.
            let mut family = [0u16; 128];
            let mut len = family.len() as u32;
            let family = (GetPackageFamilyName(handle, &mut len, family.as_mut_ptr()) == 0)
                .then(|| String::from_utf16_lossy(&family[..len.saturating_sub(1) as usize]));
            CloseHandle(handle);
            if let Some(path) = path {
                out.push(Process { path, family });
            }
        }
    }
    out
}

/// Bir uygulama ekranın açık kalmasını istiyor mu (video, sunum, görüşme; ya da ekranı hep
/// açık tutan bir araç)? Sistemin yürütme durumu yönetici izni gerektirmez.
fn display_required() -> bool {
    use windows_sys::Win32::System::Power::{
        CallNtPowerInformation, ES_DISPLAY_REQUIRED, SystemExecutionState,
    };
    let mut state = 0u32;
    // SAFETY: Girdi boş; çıktı 4 baytlık değere işaret ediyor.
    let status = unsafe {
        CallNtPowerInformation(
            SystemExecutionState,
            ptr::null(),
            0,
            (&mut state as *mut u32).cast(),
            size_of::<u32>() as u32,
        )
    };
    status == 0 && state & ES_DISPLAY_REQUIRED != 0
}

/// Öndeki pencere bulunduğu ekranın tamamını kaplıyor mu (tam ekran video, sunum)?
fn foreground_fullscreen() -> bool {
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MONITOR_DEFAULTTONEAREST, MONITORINFO, MonitorFromWindow,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetDesktopWindow, GetShellWindow, GetWindowRect,
    };
    // SAFETY: Parametresiz sorgular; çıktı yapıları boyutlarıyla başlatılır.
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.is_null() || hwnd == GetDesktopWindow() || hwnd == GetShellWindow() {
            return false;
        }
        let mut window: RECT = std::mem::zeroed();
        if GetWindowRect(hwnd, &mut window) == 0 {
            return false;
        }
        let mut info: MONITORINFO = std::mem::zeroed();
        info.cbSize = size_of::<MONITORINFO>() as u32;
        let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        if GetMonitorInfoW(monitor, &mut info) == 0 {
            return false;
        }
        let m = info.rcMonitor;
        signals::covers(
            (window.left, window.top, window.right, window.bottom),
            (m.left, m.top, m.right, m.bottom),
        )
    }
}

/// Sistemin medya oturumları (GSMTC; tarayıcıdaki video da kendini bildirir). Yönetici ilk
/// kullanımda bir kez istenir.
#[derive(Default)]
struct Media {
    manager: Option<windows::Media::Control::GlobalSystemMediaTransportControlsSessionManager>,
    tried: bool,
    com: ComGuard,
}

impl std::fmt::Debug for Media {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Media")
            .field("ready", &self.manager.is_some())
            .finish()
    }
}

impl Media {
    /// Müzik çalar dışında bir medya oturumu oynuyor mu?
    fn playing(&mut self) -> bool {
        use windows::Media::Control::GlobalSystemMediaTransportControlsSessionPlaybackStatus as Status;
        let Some(manager) = self.manager() else {
            return false;
        };
        let Ok(sessions) = manager.GetSessions() else {
            return false;
        };
        let count = sessions.Size().unwrap_or(0);
        (0..count).filter_map(|i| sessions.GetAt(i).ok()).any(|s| {
            let source = s
                .SourceAppUserModelId()
                .map(|id| id.to_string())
                .unwrap_or_default();
            !signals::is_music_app(&source)
                && s.GetPlaybackInfo()
                    .and_then(|p| p.PlaybackStatus())
                    .is_ok_and(|st| st == Status::Playing)
        })
    }

    fn manager(
        &mut self,
    ) -> Option<&windows::Media::Control::GlobalSystemMediaTransportControlsSessionManager> {
        use windows::Media::Control::GlobalSystemMediaTransportControlsSessionManager as Manager;
        if !self.tried {
            self.tried = true;
            self.com.init();
            self.manager = Manager::RequestAsync().and_then(|op| op.join()).ok();
        }
        self.manager.as_ref()
    }
}

/// UWP çerçevesinin içindeki, farklı süreçteki ilk alt pencerenin pid'i.
fn uwp_child_pid(hwnd: HWND, host_pid: u32) -> Option<u32> {
    struct Search {
        host_pid: u32,
        found: Option<u32>,
    }

    unsafe extern "system" fn visit(child: HWND, lparam: LPARAM) -> BOOL {
        // SAFETY: `lparam`, aşağıdaki `search`'e işaret eder ve çağrı boyunca yaşar.
        let search = unsafe { &mut *(lparam as *mut Search) };
        let pid = window_pid(child);
        if pid != 0 && pid != search.host_pid {
            search.found = Some(pid);
            return 0; // aramayı durdur
        }
        1
    }

    let mut search = Search {
        host_pid,
        found: None,
    };
    // SAFETY: Geri çağırma yalnızca bu çağrı süresince çalışır.
    unsafe { EnumChildWindows(hwnd, Some(visit), &mut search as *mut Search as LPARAM) };
    search.found
}

fn file_name(path: &str) -> &str {
    path.rsplit(['\\', '/']).next().unwrap_or(path)
}

/// exe'nin sürüm bilgisindeki "FileDescription" (örn. "Google Chrome"); yoksa dosya adı.
fn display_name(path: &str) -> String {
    file_description(path).unwrap_or_else(|| {
        Path::new(path)
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.to_string())
    })
}

fn file_description(path: &str) -> Option<String> {
    let wide = to_wide(path);
    // SAFETY: Tüm tamponlar Win32'nin döndürdüğü boyutlarla ayrılır ve okunur.
    unsafe {
        let size = GetFileVersionInfoSizeW(wide.as_ptr(), ptr::null_mut());
        if size == 0 {
            return None;
        }
        let mut data = vec![0u8; size as usize];
        if GetFileVersionInfoW(wide.as_ptr(), 0, size, data.as_mut_ptr().cast()) == 0 {
            return None;
        }
        let block = data.as_ptr().cast::<c_void>();

        let mut languages: Vec<(u16, u16)> = Vec::new();
        let mut value: *mut c_void = ptr::null_mut();
        let mut len = 0u32;
        let query = to_wide(r"\VarFileInfo\Translation");
        if VerQueryValueW(block, query.as_ptr(), &mut value, &mut len) != 0 && len >= 4 {
            let pairs = std::slice::from_raw_parts(value as *const u16, (len / 2) as usize);
            languages.extend(
                pairs
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|&[lang, cp]| (lang, cp)),
            );
        }
        // Çeviri tablosu eksik olan exe'ler için yaygın varsayılanlar.
        languages.extend([(0x0409, 0x04B0), (0x0409, 0x04E4)]);

        for (lang, codepage) in languages {
            let query = to_wide(&format!(
                r"\StringFileInfo\{lang:04x}{codepage:04x}\FileDescription"
            ));
            if VerQueryValueW(block, query.as_ptr(), &mut value, &mut len) != 0 && len > 1 {
                let chars = std::slice::from_raw_parts(value as *const u16, len as usize);
                let text = String::from_utf16_lossy(chars);
                let text = text.trim_end_matches('\0').trim();
                if !text.is_empty() {
                    return Some(text.to_string());
                }
            }
        }
        None
    }
}

fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(once(0)).collect()
}

/// `C:\...` biçiminde yerel sürücü yolu mu? Kimlik eşitlemeyle başka cihazdan da gelebilir;
/// `\\sunucu\pay` (UNC) yoluna dokunmak bile ağa bağlanır (ve NTLM kimliğini sızdırır).
fn is_local_drive_path(path: &str) -> bool {
    matches!(path.as_bytes(), [drive, b':', b'\\' | b'/', ..] if drive.is_ascii_alphabetic())
}

/// exe'nin gömülü simgesi `px` piksellik PNG olarak.
pub fn app_icon(app_id: &str, px: u32) -> Option<Vec<u8>> {
    use windows_sys::Win32::Graphics::Gdi::{
        BI_RGB, BITMAPINFO, BITMAPINFOHEADER, DIB_RGB_COLORS, DeleteObject, GetDC, GetDIBits,
        ReleaseDC,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        DestroyIcon, GetIconInfo, HICON, ICONINFO, PrivateExtractIconsW,
    };

    if !is_local_drive_path(app_id) || !Path::new(app_id).exists() {
        return None;
    }
    let wide = to_wide(app_id);
    let side = px as i32;
    let mut icon: HICON = ptr::null_mut();
    let mut id = 0u32;
    // SAFETY: Tek simge istenir; `icon` ve `id` yazılabilir. Alınan simge ve bitmap'ler
    // her yolda bırakılır.
    unsafe {
        let n = PrivateExtractIconsW(wide.as_ptr(), 0, side, side, &mut icon, &mut id, 1, 0);
        if n == 0 || n == u32::MAX || icon.is_null() {
            return None;
        }
        let mut info: ICONINFO = std::mem::zeroed();
        let ok = GetIconInfo(icon, &mut info) != 0;
        DestroyIcon(icon);
        if !ok {
            return None;
        }
        let read = |bitmap| -> Option<(u32, u32, Vec<u8>)> {
            let dc = GetDC(ptr::null_mut());
            let mut probe: BITMAPINFO = std::mem::zeroed();
            probe.bmiHeader.biSize = size_of::<BITMAPINFOHEADER>() as u32;
            let got = GetDIBits(
                dc,
                bitmap,
                0,
                0,
                ptr::null_mut(),
                &mut probe,
                DIB_RGB_COLORS,
            );
            let (w, h) = (
                probe.bmiHeader.biWidth.unsigned_abs(),
                probe.bmiHeader.biHeight.unsigned_abs(),
            );
            if got == 0 || w == 0 || h == 0 || w > 1024 || h > 1024 {
                ReleaseDC(ptr::null_mut(), dc);
                return None;
            }
            let mut header: BITMAPINFO = std::mem::zeroed();
            header.bmiHeader = BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w as i32,
                biHeight: -(h as i32), // yukarıdan aşağı satırlar
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                ..std::mem::zeroed()
            };
            let mut pixels = vec![0u8; (w * h * 4) as usize];
            let lines = GetDIBits(
                dc,
                bitmap,
                0,
                h,
                pixels.as_mut_ptr().cast(),
                &mut header,
                DIB_RGB_COLORS,
            );
            ReleaseDC(ptr::null_mut(), dc);
            (lines == h as i32).then_some((w, h, pixels))
        };
        let color = (!info.hbmColor.is_null())
            .then(|| read(info.hbmColor))
            .flatten();
        let mask = (!info.hbmMask.is_null())
            .then(|| read(info.hbmMask))
            .flatten();
        if !info.hbmColor.is_null() {
            DeleteObject(info.hbmColor);
        }
        if !info.hbmMask.is_null() {
            DeleteObject(info.hbmMask);
        }
        let (w, h, mut rgba) = color?;
        let mask_pixels = mask.and_then(|(mw, mh, mp)| (mw == w && mh == h).then_some(mp));
        // Eski simgelerde alfa kanalı boştur; saydamlık maskeden gelir (beyaz = saydam).
        let has_alpha = rgba.as_chunks::<4>().0.iter().any(|p| p[3] != 0);
        for (i, p) in rgba.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            p.swap(0, 2); // BGRA -> RGBA
            if !has_alpha {
                let opaque = mask_pixels.as_ref().is_none_or(|m| m[i * 4] == 0);
                p[3] = if opaque { 255 } else { 0 };
            }
        }
        encode_png(&rgba, w, h)
    }
}

fn encode_png(rgba: &[u8], w: u32, h: u32) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut encoder = png::Encoder::new(&mut out, w, h);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.write_header().ok()?.write_image_data(rgba).ok()?;
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn app_icon_paths_must_be_local() {
        assert!(is_local_drive_path(r"C:\Program Files\App\app.exe"));
        assert!(is_local_drive_path("d:/tools/x.exe"));
        assert!(!is_local_drive_path(r"\\sunucu\pay\app.exe"));
        assert!(!is_local_drive_path("//sunucu/pay/app.exe"));
        assert!(!is_local_drive_path(r"\\?\UNC\sunucu\pay\app.exe"));
        assert!(!is_local_drive_path("app.exe"));
        assert!(!is_local_drive_path("C:app.exe"));
    }
}
