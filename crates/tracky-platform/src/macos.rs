use std::collections::VecDeque;
use std::ffi::c_void;
use std::ptr;
use std::time::{Duration, Instant};

use core_foundation::array::CFArray;
use core_foundation::base::{CFType, CFTypeRef, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
use core_foundation::string::{CFString, CFStringRef};
use core_foundation::url::CFURL;
use core_foundation_sys::array::{CFArrayGetCount, CFArrayGetValueAtIndex, CFArrayRef};
use core_foundation_sys::base::CFGetTypeID;
use core_foundation_sys::dictionary::CFDictionaryGetValue;
use core_foundation_sys::number::{
    CFNumberGetTypeID, CFNumberGetValue, CFNumberRef, kCFNumberFloat64Type, kCFNumberSInt64Type,
};
use objc2_app_kit::NSRunningApplication;
use tracky_core::{ActiveWindow, ActivityProvider};

use crate::address::{AddressCache, looks_like_address};
use crate::{Permissions, PlatformError};

type AXUIElementRef = *const c_void;
type AXError = i32;

const AX_SUCCESS: AXError = 0;
const AX_API_DISABLED: AXError = -25211;

/// `kCGEventSourceStateCombinedSessionState`
const COMBINED_SESSION_STATE: i32 = 0;
/// `kCGEventSourceStateHIDSystemState`
const HID_SYSTEM_STATE: i32 = 1;
/// `kCGAnyInputEventType`
const ANY_INPUT_EVENT: u32 = !0;

/// Yanıt vermeyen bir uygulamaya yapılan AX çağrısı en çok bu kadar bekler (saniye).
/// Sistem varsayılanı 6 sn: donmuş bir uygulama öndeyken saniyelik takip döngüsü ve
/// menü çubuğu her öznitelik için bu kadar takılırdı.
const AX_TIMEOUT_SECS: f32 = 1.0;

/// Tarayıcı adresini ararken erişilebilirlik ağacında en çok bu kadar öğeye bakılır ve
/// en çok bu kadar beklenir; adres çubuğu ve web alanı ağacın üst katlarındadır.
const ADDRESS_MAX_NODES: usize = 300;
const ADDRESS_MAX_DEPTH: u32 = 14;
const ADDRESS_BUDGET: Duration = Duration::from_millis(150);

/// Düz uygulama adı döndüren uygulamalarda (Claude, WhatsApp, Slack, Notion…) aktif sohbet/belge
/// başlığını okumak için erişilebilirlik ağacı sınırları (mesaj gövdesine inilmez).
const HEADING_MAX_NODES: usize = 160;
const HEADING_MAX_DEPTH: u32 = 10;
const HEADING_BUDGET: Duration = Duration::from_millis(25);
const HEADING_CACHE_TTL: Duration = Duration::from_secs(2);

/// Ekran kilitli / ekran koruyucu açıkken öne gelen sistem süreçleri.
const IGNORED_BUNDLES: &[&str] = &["com.apple.loginwindow", "com.apple.ScreenSaver.Engine"];
/// Kısa süreliğine öne gelen sistem panelleri (Denetim Merkezi, Bildirim Merkezi, Dock...).
/// Ayrı bir uygulama sayılmaz; açıkken bir önceki pencerenin oturumu sürer.
const OVERLAY_BUNDLES: &[&str] = &[
    "com.apple.controlcenter",
    "com.apple.controlcenter.helper",
    "com.apple.notificationcenterui",
    "com.apple.dock",
    "com.apple.WindowManager",
    "com.apple.MenuBarAgent",
];

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn AXUIElementCreateSystemWide() -> AXUIElementRef;
    fn AXUIElementCreateApplication(pid: i32) -> AXUIElementRef;
    fn AXUIElementCopyAttributeValue(
        element: AXUIElementRef,
        attribute: CFStringRef,
        value: *mut CFTypeRef,
    ) -> AXError;
    fn AXUIElementGetPid(element: AXUIElementRef, pid: *mut i32) -> AXError;
    fn AXUIElementSetMessagingTimeout(element: AXUIElementRef, timeout: f32) -> AXError;
    fn AXIsProcessTrusted() -> u8;
    fn AXIsProcessTrustedWithOptions(options: CFDictionaryRef) -> u8;
    static kAXTrustedCheckOptionPrompt: CFStringRef;
}

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGEventSourceSecondsSinceLastEventType(state: i32, event_type: u32) -> f64;
    fn CGWindowListCopyWindowInfo(option: u32, relative_to_window: u32) -> CFArrayRef;
    fn CGSessionCopyCurrentDictionary() -> CFDictionaryRef;
    static kCGWindowLayer: CFStringRef;
    static kCGWindowOwnerPID: CFStringRef;
    static kCGWindowAlpha: CFStringRef;
}

#[link(name = "IOKit", kind = "framework")]
unsafe extern "C" {
    fn IOPMCopyAssertionsByProcess(assertions_by_pid: *mut CFDictionaryRef) -> i32;
}

/// `AudioObjectPropertyAddress`
#[repr(C)]
struct AudioPropertyAddress {
    selector: u32,
    scope: u32,
    element: u32,
}

#[link(name = "CoreAudio", kind = "framework")]
unsafe extern "C" {
    fn AudioObjectGetPropertyDataSize(
        object: u32,
        address: *const AudioPropertyAddress,
        qualifier_size: u32,
        qualifier: *const c_void,
        size: *mut u32,
    ) -> i32;
    fn AudioObjectGetPropertyData(
        object: u32,
        address: *const AudioPropertyAddress,
        qualifier_size: u32,
        qualifier: *const c_void,
        size: *mut u32,
        data: *mut c_void,
    ) -> i32;
}

/// `kAudioObjectSystemObject`
const AUDIO_SYSTEM_OBJECT: u32 = 1;
/// `kAudioObjectPropertyScopeGlobal` ('glob')
const AUDIO_SCOPE_GLOBAL: u32 = u32::from_be_bytes(*b"glob");
/// `kAudioHardwarePropertyProcessObjectList` ('prs#'; macOS 14+)
const AUDIO_PROCESS_LIST: u32 = u32::from_be_bytes(*b"prs#");
/// `kAudioProcessPropertyPID` ('ppid')
const AUDIO_PROCESS_PID: u32 = u32::from_be_bytes(*b"ppid");
/// `kAudioProcessPropertyIsRunningInput` ('piri')
const AUDIO_PROCESS_RUNNING_INPUT: u32 = u32::from_be_bytes(*b"piri");

/// Ekranın uykuya geçmesini engelleyen güç beyanları (video oynatma, görüntülü görüşme).
const DISPLAY_ASSERTIONS: &[&str] = &["PreventUserIdleDisplaySleep", "NoDisplaySleepAssertion"];
/// Ekranı izlemeden bağımsız, sürekli açık tutan araçlar (süreç adı); bunlar izleme sayılmaz.
const KEEP_AWAKE_TOOLS: &[&str] = &[
    "caffeinate",
    "Amphetamine",
    "KeepingYouAwake",
    "Lungo",
    "Theine",
    "Caffeine",
    "Owly",
    "Jiggler",
    "Kum",
];

/// `kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements`
const ON_SCREEN_WINDOWS: u32 = (1 << 0) | (1 << 4);

#[derive(Debug, Default)]
struct HeadingCache {
    last: Option<(String, Instant, Option<String>)>,
}

impl HeadingCache {
    fn get(&mut self, app_id: &str, read: impl FnOnce() -> Option<String>) -> Option<String> {
        if let Some((cached_id, at, value)) = &self.last
            && cached_id == app_id
            && at.elapsed() < HEADING_CACHE_TTL
        {
            return value.clone();
        }
        let value = read();
        self.last = Some((app_id.to_string(), Instant::now(), value.clone()));
        value
    }
}

#[derive(Debug, Default)]
pub struct SystemProvider {
    addresses: AddressCache,
    headings: HeadingCache,
    /// Son okunan gerçek pencere ve zamanı; sistem paneli öndeyken bu sürer (uzun duraklatma
    /// sonrasında bayat pencere geri dönmesin diye en fazla 15 sn geçerli).
    last: Option<(ActiveWindow, Instant)>,
}

impl ActivityProvider for SystemProvider {
    type Error = PlatformError;

    fn active_window(&mut self) -> Result<Option<ActiveWindow>, PlatformError> {
        // Arka plan iş parçacığında otomatik serbest bırakma havuzu yok; her
        // gözlemde açılmazsa Objective-C nesneleri zamanla birikir.
        self.active_window_with(&|_| true)
    }

    fn active_window_with(
        &mut self,
        read_title: &dyn Fn(&str) -> bool,
    ) -> Result<Option<ActiveWindow>, PlatformError> {
        if screen_is_locked() {
            self.last = None;
            return Ok(None);
        }
        let observed = objc2::rc::autoreleasepool(|_| {
            active_window(read_title, &mut self.addresses, &mut self.headings)
        });
        match observed {
            Ok(Focus::Overlay) => Ok(self
                .last
                .as_ref()
                .filter(|(_, at)| at.elapsed() < Duration::from_secs(15))
                .map(|(w, _)| w.clone())),
            Ok(Focus::Window(window)) => {
                self.last = window.clone().map(|w| (w, Instant::now()));
                Ok(window)
            }
            Err(e) => {
                self.last = None;
                Err(e)
            }
        }
    }

    fn idle_seconds(&mut self) -> Result<u64, PlatformError> {
        // SAFETY: Saf sorgu; izin gerektirmez.
        let secs = unsafe {
            CGEventSourceSecondsSinceLastEventType(COMBINED_SESSION_STATE, ANY_INPUT_EVENT)
        };
        Ok(secs.max(0.0) as u64)
    }

    fn call_apps(&mut self) -> tracky_core::platform::CallApps {
        call_signals()
    }

    fn display_kept_awake(&mut self) -> bool {
        display_wake_holders().iter().any(|name| {
            !KEEP_AWAKE_TOOLS
                .iter()
                .any(|t| t.eq_ignore_ascii_case(name))
        })
    }
}

/// Bir güç beyanı (`pmset -g assertions`).
struct PowerAssertion {
    kind: String,
    /// Sahibi sürecin adı.
    process: String,
    /// Sahibi süreç.
    pid: Option<i32>,
    /// Beyanı başka süreç adına veren (coreaudiod mikrofonu kullanan uygulama adına verir).
    on_behalf_of: Option<i32>,
    /// Kullanılan kaynaklar ("audio-in" = mikrofon).
    resources: Vec<String>,
}

/// Etkin güç beyanları.
fn power_assertions() -> Vec<PowerAssertion> {
    let mut raw: CFDictionaryRef = ptr::null();
    // SAFETY: Copy kuralı; başarıda sözlük bize geçer.
    if unsafe { IOPMCopyAssertionsByProcess(&mut raw) } != 0 || raw.is_null() {
        return Vec::new();
    }
    // SAFETY: Create kuralı; sahipliği CFDictionary devralır ve bırakır.
    let by_pid: CFDictionary = unsafe { CFDictionary::wrap_under_create_rule(raw) };
    let type_key = CFString::from_static_string("AssertType");
    let name_key = CFString::from_static_string("Process Name");
    let level_key = CFString::from_static_string("AssertLevel");
    let pid_key = CFString::from_static_string("AssertPID");
    let behalf_key = CFString::from_static_string("AssertionOnBehalfOfPID");
    let resources_key = CFString::from_static_string("ResourcesUsed");
    let mut out = Vec::new();
    for list in by_pid.get_keys_and_values().1 {
        // SAFETY: Sözlük yaşadıkça değerleri geçerlidir; türü denetlenir.
        let list = unsafe { CFType::wrap_under_get_rule(list as CFTypeRef) };
        if !list.instance_of::<CFArray>() {
            continue;
        }
        for item in array_items(&list) {
            if !item.instance_of::<CFDictionary>() {
                continue;
            }
            let item = item.as_CFTypeRef() as CFDictionaryRef;
            // SAFETY: Sözlük denetlendi; anahtarlar geçerli.
            let number = |key: &CFString| unsafe { number_i64(item, key.as_concrete_TypeRef()) };
            if number(&level_key) == Some(0) {
                continue;
            }
            let pid = |key: &CFString| number(key).and_then(|p| i32::try_from(p).ok());
            out.push(PowerAssertion {
                kind: dict_string(item, &type_key).unwrap_or_default(),
                process: dict_string(item, &name_key).unwrap_or_default(),
                pid: pid(&pid_key),
                on_behalf_of: pid(&behalf_key),
                resources: dict_value(item, &resources_key)
                    .filter(|v| v.instance_of::<CFArray>())
                    .map(|v| {
                        array_items(&v)
                            .into_iter()
                            .filter_map(|r| r.downcast::<CFString>().map(|s| s.to_string()))
                            .collect()
                    })
                    .unwrap_or_default(),
            });
        }
    }
    out
}

/// CFArray olduğu denetlenmiş değerin öğeleri.
fn array_items(array: &CFType) -> Vec<CFType> {
    let list = array.as_CFTypeRef() as CFArrayRef;
    // SAFETY: Dizi olduğu çağıranca denetlendi; öğeler Get kuralıyla sarılır.
    (0..unsafe { CFArrayGetCount(list) })
        .map(|i| unsafe { CFType::wrap_under_get_rule(CFArrayGetValueAtIndex(list, i)) })
        .collect()
}

/// Ekranı uyanık tutan güç beyanlarının sahibi süreçlerin adları.
fn display_wake_holders() -> Vec<String> {
    power_assertions()
        .into_iter()
        .filter(|a| DISPLAY_ASSERTIONS.contains(&a.kind.as_str()))
        .map(|a| a.process)
        .collect()
}

/// Mikrofonu kullanan ve ekranı uyanık tutan uygulamalar (kimlikleri).
///
/// Mikrofon Core Audio'nun süreç başına "giriş çalışıyor" bilgisinden okunur. Güç beyanındaki
/// `audio-in` yalnızca aygıtın girişi olduğunu söyler: girişi de olan sanal bir çıkış aygıtına
/// (Boom 3D'nin BoomAudio'su) ses çalan tarayıcı da onu taşır ve saatlerce "görüşmede" sayılırdı
/// (18 Ekim'de Firefox 8,5 saat). Süreç bilgisi olmayan macOS'ta (14'ten önce) beyana bakılır.
fn call_signals() -> tracky_core::platform::CallApps {
    let mut out = tracky_core::platform::CallApps::default();
    let push = |list: &mut Vec<String>, pid: Option<i32>| {
        if let Some(id) = pid.and_then(app_id_of_pid)
            && !list.contains(&id)
        {
            list.push(id);
        }
    };
    let capturing = input_pids();
    for a in power_assertions() {
        if DISPLAY_ASSERTIONS.contains(&a.kind.as_str()) {
            push(&mut out.display, a.on_behalf_of.or(a.pid));
        } else if capturing.is_none() && a.resources.iter().any(|r| r == "audio-in") {
            push(&mut out.microphone, a.on_behalf_of.or(a.pid));
        }
    }
    for pid in capturing.unwrap_or_default() {
        push(&mut out.microphone, Some(pid));
    }
    out
}

/// Ses girişi (mikrofon) çalışan süreçler; Core Audio süreç listesini vermiyorsa (macOS 14'ten
/// önce) `None`.
fn input_pids() -> Option<Vec<i32>> {
    let address = |selector| AudioPropertyAddress {
        selector,
        scope: AUDIO_SCOPE_GLOBAL,
        element: 0,
    };
    let list = address(AUDIO_PROCESS_LIST);
    let mut size = 0u32;
    // SAFETY: Adres ve çıktı geçerli; niteleyici yok.
    if unsafe {
        AudioObjectGetPropertyDataSize(AUDIO_SYSTEM_OBJECT, &list, 0, ptr::null(), &mut size)
    } != 0
    {
        return None;
    }
    let mut objects = vec![0u32; size as usize / size_of::<u32>()];
    // SAFETY: Tampon `size` bayt; Core Audio yazdığı bayt sayısını `size`'a koyar.
    if unsafe {
        AudioObjectGetPropertyData(
            AUDIO_SYSTEM_OBJECT,
            &list,
            0,
            ptr::null(),
            &mut size,
            objects.as_mut_ptr().cast(),
        )
    } != 0
    {
        return None;
    }
    objects.truncate(size as usize / size_of::<u32>());
    let read = |object: u32, selector: u32| -> Option<u32> {
        let mut value = 0u32;
        let mut size = size_of::<u32>() as u32;
        // SAFETY: Özellik 4 baytlık tamsayı (`pid_t` ya da `UInt32`); tampon o kadar.
        let status = unsafe {
            AudioObjectGetPropertyData(
                object,
                &address(selector),
                0,
                ptr::null(),
                &mut size,
                (&raw mut value).cast(),
            )
        };
        (status == 0).then_some(value)
    };
    Some(
        objects
            .into_iter()
            .filter(|&o| read(o, AUDIO_PROCESS_RUNNING_INPUT).is_some_and(|v| v != 0))
            .filter_map(|o| read(o, AUDIO_PROCESS_PID).map(|pid| pid as i32))
            .filter(|&pid| pid > 0)
            .collect(),
    )
}

unsafe extern "C" {
    fn proc_pidpath(pid: i32, buffer: *mut c_void, size: u32) -> i32;
}

/// Sürecin ait olduğu uygulamanın kimliği: yardımcı süreç (Chrome Helper, Teams WebView
/// Helper) en dıştaki `.app` paketinin kimliğini alır; oturumlardaki uygulama kimliğiyle aynı.
/// Paket dışındaki süreçte çalıştırılabilir dosyanın yolu.
fn app_id_of_pid(pid: i32) -> Option<String> {
    let mut buf = vec![0u8; 4096];
    // SAFETY: Tampon boyutuyla verildi; dönen değer yazılan bayt sayısıdır.
    let n = unsafe { proc_pidpath(pid, buf.as_mut_ptr().cast(), buf.len() as u32) };
    if n <= 0 {
        return None;
    }
    let path = String::from_utf8_lossy(&buf[..n as usize]).into_owned();
    let Some(i) = path.find(".app/") else {
        return Some(path);
    };
    let bundle = &path[..i + 4];
    let id = CFURL::from_path(bundle, true)
        .and_then(core_foundation::bundle::CFBundle::new)
        .and_then(|b| {
            b.info_dictionary()
                .find(CFString::from_static_string("CFBundleIdentifier"))
                .and_then(|v| v.downcast::<CFString>())
                .map(|s| s.to_string())
        });
    Some(id.unwrap_or(path))
}

/// Sözlükteki değer (Get kuralıyla sarılmış).
fn dict_value(dict: CFDictionaryRef, key: &CFString) -> Option<CFType> {
    // SAFETY: `dict` geçerli bir sözlük; değer sözlük yaşadıkça geçerli (Get kuralı).
    let value = unsafe { CFDictionaryGetValue(dict, key.as_concrete_TypeRef().cast()) };
    // SAFETY: Boş değil.
    (!value.is_null()).then(|| unsafe { CFType::wrap_under_get_rule(value) })
}

/// Sözlükteki metin değeri (türü metin değilse `None`).
fn dict_string(dict: CFDictionaryRef, key: &CFString) -> Option<String> {
    dict_value(dict, key)?
        .downcast::<CFString>()
        .map(|s| s.to_string())
}

/// Sistem geneli öğeye verilen zaman aşımı tüm AX çağrıları için geçerlidir; bir kez yeter.
fn set_ax_timeout() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        // SAFETY: Create kuralı; sistem geneli öğe geçerli.
        let system = unsafe { CFType::wrap_under_create_rule(AXUIElementCreateSystemWide()) };
        // SAFETY: Geçerli öğe; başarısızlık önemsiz (varsayılan süre kalır).
        unsafe { AXUIElementSetMessagingTimeout(system.as_CFTypeRef(), AX_TIMEOUT_SECS) };
    });
}

/// Öndeki odağın gözlemi.
enum Focus {
    /// Öndeki pencere (`None`: yok ya da kilit ekranı).
    Window(Option<ActiveWindow>),
    /// Öne bir sistem paneli geldi ([`OVERLAY_BUNDLES`]).
    Overlay,
}

fn active_window(
    read_title: &dyn Fn(&str) -> bool,
    addresses: &mut AddressCache,
    headings: &mut HeadingCache,
) -> Result<Focus, PlatformError> {
    if !is_trusted() {
        return Err(PlatformError::PermissionDenied);
    }
    set_ax_timeout();
    let Some(pid) = focused_pid()? else {
        return Ok(Focus::Window(None));
    };
    // SAFETY: Create kuralı; sahipliği CFType devralır ve bırakır.
    let app = unsafe { CFType::wrap_under_create_rule(AXUIElementCreateApplication(pid)) };
    let Some(running) = NSRunningApplication::runningApplicationWithProcessIdentifier(pid) else {
        return Ok(Focus::Window(None));
    };

    let bundle_id = running.bundleIdentifier().map(|s| s.to_string());
    match bundle_id.as_deref() {
        Some(id) if IGNORED_BUNDLES.contains(&id) => return Ok(Focus::Window(None)),
        Some(id) if OVERLAY_BUNDLES.contains(&id) => return Ok(Focus::Overlay),
        _ => {}
    }
    let exe_path = running
        .executableURL()
        .and_then(|u| u.path())
        .map(|s| s.to_string());
    let app_id = bundle_id
        .or(exe_path)
        .unwrap_or_else(|| format!("pid:{pid}"));
    let app_name = running
        .localizedName()
        .map(|s| s.to_string())
        .unwrap_or_else(|| app_id.clone());

    // Başlığı okunmayan uygulamanın (gizlilik) adresi de okunmaz.
    let readable = read_title(&app_id);
    let mut title = if readable {
        window_title(&app)?
    } else {
        String::new()
    };
    let is_browser = tracky_core::browser::is_browser(&app_id);
    if readable
        && !is_browser
        && is_generic_title(&title, &app_name)
        && let Some(heading) = headings.get(&app_id, || document_heading(&app, &app_name))
    {
        title = heading;
    }
    let url = if readable && is_browser {
        addresses.get(&app_id, &title, || browser_address(&app))
    } else {
        None
    };

    Ok(Focus::Window(Some(ActiveWindow {
        app_id,
        app_name,
        title,
        url,
    })))
}

/// Tarayıcının öndeki penceresindeki adres. Safari'de web alanının `AXURL` özniteliği (tam
/// adres), Chromium tabanlılarda ve Firefox'ta adres çubuğunun metni (çoğu zaman şemasız)
/// okunur. Ağaç genişlik öncelikli, sınırlı gezilir; web içeriğinin içine inilmez.
fn browser_address(app: &CFType) -> Option<String> {
    let window = ["AXFocusedWindow", "AXMainWindow"]
        .into_iter()
        .find_map(|name| attribute(app, name).ok().flatten())?;
    let started = Instant::now();
    let mut queue = VecDeque::from([(window, 0u32)]);
    let mut visited = 0;
    while let Some((element, depth)) = queue.pop_front() {
        visited += 1;
        if visited > ADDRESS_MAX_NODES || started.elapsed() > ADDRESS_BUDGET {
            break;
        }
        match string_attribute(&element, "AXRole").as_deref() {
            Some("AXWebArea") => {
                let url = attribute(&element, "AXURL")
                    .ok()
                    .flatten()
                    .and_then(|u| u.downcast::<CFURL>())
                    .map(|u| u.get_string().to_string())
                    .filter(|u| looks_like_address(u));
                if url.is_some() {
                    return url;
                }
                continue;
            }
            Some("AXTextField" | "AXComboBox") => {
                let is_search =
                    string_attribute(&element, "AXSubrole").as_deref() == Some("AXSearchField");
                if !is_search
                    && let Some(val) =
                        string_attribute(&element, "AXValue").filter(|v| looks_like_address(v))
                {
                    return Some(val);
                }
                continue;
            }
            _ => {}
        }
        if depth < ADDRESS_MAX_DEPTH {
            queue.extend(children(&element).into_iter().map(|c| (c, depth + 1)));
        }
    }
    None
}

fn string_attribute(element: &CFType, name: &'static str) -> Option<String> {
    attribute(element, name)
        .ok()
        .flatten()
        .and_then(|v| v.downcast::<CFString>())
        .map(|v| v.to_string())
}

/// `AXChildren` dizisinin öğeleri.
fn children(element: &CFType) -> Vec<CFType> {
    let Ok(Some(list)) = attribute(element, "AXChildren") else {
        return Vec::new();
    };
    if !list.instance_of::<CFArray>() {
        return Vec::new();
    }
    let array: CFArrayRef = list.as_CFTypeRef().cast();
    // SAFETY: AXChildren bir CFArray döndürür; öğeler dizinin ömrü boyunca geçerli,
    // Get kuralıyla sarılınca kendi referanslarını tutar.
    unsafe {
        (0..CFArrayGetCount(array))
            .map(|i| CFArrayGetValueAtIndex(array, i))
            .filter(|p| !p.is_null())
            .map(|p| CFType::wrap_under_get_rule(p))
            .collect()
    }
}

/// Uygulamanın öndeki penceresinin başlığı.
///
/// Odaktaki pencere her zaman okunamıyor (bazı uygulamalar -25204 döndürür);
/// sırasıyla ana pencere ve pencere listesinin ilki denenir.
fn window_title(app: &CFType) -> Result<String, PlatformError> {
    for name in ["AXFocusedWindow", "AXMainWindow"] {
        if let Some(window) = attribute(app, name)?
            && let Some(title) = title_of(&window)?
        {
            return Ok(title);
        }
    }
    if let Some(window) = first_window(app)?
        && let Some(title) = title_of(&window)?
    {
        return Ok(title);
    }
    Ok(String::new())
}

fn title_of(window: &CFType) -> Result<Option<String>, PlatformError> {
    Ok(attribute(window, "AXTitle")?
        .and_then(|t| t.downcast::<CFString>())
        .map(|t| t.to_string())
        .filter(|t| !t.is_empty()))
}

/// Pencere başlığı boşsa ya da yalnızca uygulama adının kendisiyse (örn. "Claude", "WhatsApp")
/// içerideki aktif sohbet/belge başlığını aramaya değer.
fn is_generic_title(title: &str, app_name: &str) -> bool {
    let t = title.trim();
    t.is_empty() || tracky_core::search::fold(t) == tracky_core::search::fold(app_name.trim())
}

/// UI düğme/menü metinlerini gerçek sohbet/belge başlığından ayırır.
fn clean_heading_candidate(raw: &str, app_name: &str) -> Option<String> {
    let s = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let len = s.chars().count();
    if !(2..=120).contains(&len) {
        return None;
    }
    let folded = tracky_core::search::fold(&s);
    if folded == tracky_core::search::fold(app_name.trim()) {
        return None;
    }
    const NOISE: &[&str] = &[
        "yeni sohbet",
        "new chat",
        "ara",
        "search",
        "sohbetler",
        "chats",
        "ayarlar",
        "settings",
        "ana sayfa",
        "home",
        "mesajlar",
        "messages",
        "projeler",
        "projects",
        "bildirimler",
        "notifications",
        "kapat",
        "close",
        "geri",
        "back",
        "ileri",
        "forward",
    ];
    if NOISE.contains(&folded.as_str()) {
        return None;
    }
    // Yalnızca rakam, saat (14:30) ya da noktalama ise başlık değildir.
    if !s.chars().any(|c| c.is_alphabetic()) {
        return None;
    }
    Some(s)
}

fn element_text(element: &CFType) -> Option<String> {
    for attr in ["AXTitle", "AXValue", "AXDescription"] {
        if let Some(s) = string_attribute(element, attr) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

/// Düz başlık veren uygulamalarda (Claude, WhatsApp, Slack, Notion, Notlar…) yalnızca üst
/// başlık öğelerinden (`AXWebArea.AXTitle`, `AXHeading`, `AXToolbar` başlığı) aktif sohbet
/// ya da belge adını okur; mesaj gövdelerine (`AXTextArea`) inmez.
fn document_heading(app: &CFType, app_name: &str) -> Option<String> {
    let window = ["AXFocusedWindow", "AXMainWindow"]
        .into_iter()
        .find_map(|name| attribute(app, name).ok().flatten())?;
    let started = Instant::now();
    let mut queue = VecDeque::from([(window, 0u32, false)]);
    let mut visited = 0;
    let mut heading_candidate: Option<String> = None;
    let mut toolbar_candidate: Option<String> = None;

    while let Some((element, depth, in_toolbar)) = queue.pop_front() {
        visited += 1;
        if visited > HEADING_MAX_NODES || started.elapsed() > HEADING_BUDGET {
            break;
        }
        let role = string_attribute(&element, "AXRole");
        match role.as_deref() {
            Some("AXTextArea" | "AXMenuBar" | "AXMenu") => continue,
            Some("AXWebArea") => {
                if let Some(t) = string_attribute(&element, "AXTitle")
                    && let Some(clean) = clean_heading_candidate(&t, app_name)
                {
                    return Some(clean);
                }
            }
            Some("AXHeading") if heading_candidate.is_none() => {
                if let Some(t) = element_text(&element)
                    && let Some(clean) = clean_heading_candidate(&t, app_name)
                {
                    heading_candidate = Some(clean);
                    continue;
                }
                for child in children(&element).into_iter().take(4) {
                    if let Some(t) = element_text(&child)
                        && let Some(clean) = clean_heading_candidate(&t, app_name)
                    {
                        heading_candidate = Some(clean);
                        break;
                    }
                }
                continue;
            }
            Some("AXStaticText" | "AXButton") if in_toolbar && toolbar_candidate.is_none() => {
                if let Some(t) = element_text(&element)
                    && let Some(clean) = clean_heading_candidate(&t, app_name)
                {
                    toolbar_candidate = Some(clean);
                }
                continue;
            }
            _ => {}
        }
        if depth >= HEADING_MAX_DEPTH {
            continue;
        }
        let next_toolbar = in_toolbar || role.as_deref() == Some("AXToolbar");
        for child in children(&element) {
            queue.push_back((child, depth + 1, next_toolbar));
        }
    }
    heading_candidate.or(toolbar_candidate)
}

/// `AXWindows` dizisinin ilk öğesi (öndeki pencere).
fn first_window(app: &CFType) -> Result<Option<CFType>, PlatformError> {
    let Some(list) = attribute(app, "AXWindows")? else {
        return Ok(None);
    };
    if !list.instance_of::<CFArray>() {
        return Ok(None);
    }
    let array: CFArrayRef = list.as_CFTypeRef().cast();
    // SAFETY: AXWindows bir CFArray döndürür; öğe dizinin ömrü boyunca geçerli,
    // Get kuralıyla sarılınca kendi referansını tutar.
    unsafe {
        if CFArrayGetCount(array) == 0 {
            return Ok(None);
        }
        let first = CFArrayGetValueAtIndex(array, 0);
        Ok((!first.is_null()).then(|| CFType::wrap_under_get_rule(first)))
    }
}

/// Odaktaki uygulamanın pid'i.
///
/// Önce sistem geneli AX öğesine sorulur; bazı macOS kurulumlarında bu
/// sürekli `kAXErrorCannotComplete` (-25204) döndürdüğü için ekrandaki
/// en öndeki normal pencerenin sahibine düşülür (izin gerektirmez).
fn focused_pid() -> Result<Option<i32>, PlatformError> {
    // SAFETY: Create kuralı.
    let system = unsafe { CFType::wrap_under_create_rule(AXUIElementCreateSystemWide()) };
    if let Some(app) = attribute(&system, "AXFocusedApplication")? {
        let mut pid = 0;
        // SAFETY: `app` geçerli bir AXUIElement.
        if unsafe { AXUIElementGetPid(app.as_CFTypeRef(), &mut pid) } == AX_SUCCESS {
            return Ok(Some(pid));
        }
    }
    Ok(frontmost_window_pid())
}

/// macOS ekran kilidi açık mı? (`CGSessionCopyCurrentDictionary` → `CGSSessionScreenIsLocked`).
/// Kilit ekranında `AXFocusedApplication` hata verip arkadaki katman-0 uygulamasına düşülmesini önler.
fn screen_is_locked() -> bool {
    // SAFETY: Copy kuralıyla dönen sözlük CFType'a sarılıp bırakılır.
    unsafe {
        let dict = CGSessionCopyCurrentDictionary();
        if dict.is_null() {
            return false;
        }
        let _owner = CFType::wrap_under_create_rule(dict.cast());
        let key = CFString::from_static_string("CGSSessionScreenIsLocked");
        let raw = CFDictionaryGetValue(dict, key.as_concrete_TypeRef().cast());
        if raw.is_null() {
            return false;
        }
        let val = CFType::wrap_under_get_rule(raw);
        val.downcast::<CFBoolean>().is_some_and(bool::from)
    }
}

/// Ekranda öndeden arkaya sıralı pencerelerden ilk görünür normal (katman 0) pencerenin sahibi.
fn frontmost_window_pid() -> Option<i32> {
    // SAFETY: Copy kuralıyla dönen dizi CFType'a sarılıp bırakılır; öğeler
    // dizinin ömrü boyunca geçerlidir ve yalnızca okunur.
    unsafe {
        let list = CGWindowListCopyWindowInfo(ON_SCREEN_WINDOWS, 0);
        if list.is_null() {
            return None;
        }
        let _owner = CFType::wrap_under_create_rule(list.cast());
        for i in 0..CFArrayGetCount(list) {
            let info = CFArrayGetValueAtIndex(list, i).cast();
            let layer = number_i64(info, kCGWindowLayer);
            let alpha = number_f64(info, kCGWindowAlpha).unwrap_or(1.0);
            if layer == Some(0) && alpha > 0.0 {
                return number_i64(info, kCGWindowOwnerPID).map(|p| p as i32);
            }
        }
        None
    }
}

/// SAFETY: `dict` geçerli bir CFDictionary olmalı.
unsafe fn number_i64(dict: CFDictionaryRef, key: CFStringRef) -> Option<i64> {
    let mut out = 0i64;
    let raw = unsafe { CFDictionaryGetValue(dict, key.cast()) };
    if raw.is_null() || unsafe { CFGetTypeID(raw) != CFNumberGetTypeID() } {
        return None;
    }
    let value: CFNumberRef = raw.cast();
    unsafe { CFNumberGetValue(value, kCFNumberSInt64Type, (&raw mut out).cast()) }.then_some(out)
}

/// SAFETY: `dict` geçerli bir CFDictionary olmalı.
unsafe fn number_f64(dict: CFDictionaryRef, key: CFStringRef) -> Option<f64> {
    let mut out = 0f64;
    let raw = unsafe { CFDictionaryGetValue(dict, key.cast()) };
    if raw.is_null() || unsafe { CFGetTypeID(raw) != CFNumberGetTypeID() } {
        return None;
    }
    let value: CFNumberRef = raw.cast();
    unsafe { CFNumberGetValue(value, kCFNumberFloat64Type, (&raw mut out).cast()) }.then_some(out)
}

/// Bir AX özniteliğini okur. Değer yoksa ya da uygulama yanıt vermiyorsa `None`.
fn attribute(element: &CFType, name: &'static str) -> Result<Option<CFType>, PlatformError> {
    match raw_attribute(element, name) {
        Ok(value) => Ok(value),
        Err(AX_API_DISABLED) => Err(PlatformError::PermissionDenied),
        Err(_) => Ok(None),
    }
}

/// Ham AX hata kodunu koruyan okuma (teşhis için).
fn raw_attribute(element: &CFType, name: &'static str) -> Result<Option<CFType>, AXError> {
    let attr = CFString::from_static_string(name);
    let mut value: CFTypeRef = ptr::null();
    // SAFETY: `element` geçerli bir AXUIElement; `value` Copy kuralıyla döner.
    let err = unsafe {
        AXUIElementCopyAttributeValue(
            element.as_CFTypeRef(),
            attr.as_concrete_TypeRef(),
            &mut value,
        )
    };
    match err {
        AX_SUCCESS if value.is_null() => Ok(None),
        // SAFETY: Copy kuralı; sahiplik bize geçti.
        AX_SUCCESS => Ok(Some(unsafe { CFType::wrap_under_create_rule(value) })),
        code => Err(code),
    }
}

/// Her adımın ham sonucunu tek satırda döndürür.
pub fn diagnose() -> String {
    objc2::rc::autoreleasepool(|_| diagnose_inner())
}

fn diagnose_inner() -> String {
    let mut out = format!("izin={}", is_trusted());
    // SAFETY: Saf sorgular.
    let (combined, hid) = unsafe {
        (
            CGEventSourceSecondsSinceLastEventType(COMBINED_SESSION_STATE, ANY_INPUT_EVENT),
            CGEventSourceSecondsSinceLastEventType(HID_SYSTEM_STATE, ANY_INPUT_EVENT),
        )
    };
    out += &format!(" idle(oturum)={combined:.0}s idle(hid)={hid:.0}s");
    out += &format!(" ekran-uyanık={:?}", display_wake_holders());
    out += &format!(" görüşme-sinyali={:?}", call_signals());

    // SAFETY: Create kuralı.
    let system = unsafe { CFType::wrap_under_create_rule(AXUIElementCreateSystemWide()) };
    match raw_attribute(&system, "AXFocusedApplication") {
        Ok(Some(_)) => out += " ax-odak=tamam",
        Ok(None) => out += " ax-odak=yok",
        Err(code) => out += &format!(" ax-odak=HATA({code})"),
    }
    let window_pid = frontmost_window_pid();
    out += &format!(" pencere-listesi-pid={window_pid:?}");
    let pid = match focused_pid() {
        Ok(Some(pid)) => pid,
        Ok(None) => return out + " pid=yok",
        Err(e) => return out + &format!(" pid=HATA({e})"),
    };
    out += &format!(" pid={pid}");
    // SAFETY: Create kuralı.
    let app = unsafe { CFType::wrap_under_create_rule(AXUIElementCreateApplication(pid)) };
    match NSRunningApplication::runningApplicationWithProcessIdentifier(pid) {
        Some(r) => {
            out += &format!(
                " bundle={:?} ad={:?}",
                r.bundleIdentifier().map(|s| s.to_string()),
                r.localizedName().map(|s| s.to_string())
            )
        }
        None => out += " NSRunningApplication=yok",
    }
    for name in ["AXFocusedWindow", "AXMainWindow"] {
        let short = name.trim_start_matches("AX");
        match raw_attribute(&app, name) {
            Ok(Some(w)) => match raw_attribute(&w, "AXTitle") {
                Ok(t) => {
                    let title = t
                        .and_then(|t| t.downcast::<CFString>())
                        .map(|t| t.to_string());
                    out += &format!(" {short}.başlık={title:?}");
                }
                Err(code) => out += &format!(" {short}.başlık=HATA({code})"),
            },
            Ok(None) => out += &format!(" {short}=yok"),
            Err(code) => out += &format!(" {short}=HATA({code})"),
        }
    }
    match first_window(&app) {
        Ok(Some(w)) => out += &format!(" Windows[0].başlık={:?}", title_of(&w)),
        Ok(None) => out += " Windows=boş",
        Err(e) => out += &format!(" Windows=HATA({e})"),
    }
    out += &format!(" → sonuç={:?}", window_title(&app));
    if let Some(r) = NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
        && let Some(id) = r.bundleIdentifier().map(|s| s.to_string())
        && tracky_core::browser::is_browser(&id)
    {
        let started = Instant::now();
        let address = browser_address(&app);
        out += &format!(" adres={address:?} ({} ms)", started.elapsed().as_millis());
    }
    out
}

fn is_trusted() -> bool {
    // SAFETY: Saf sorgu.
    unsafe { AXIsProcessTrusted() != 0 }
}

pub fn permissions() -> Permissions {
    Permissions {
        accessibility: is_trusted(),
    }
}

pub fn request_permissions() -> Permissions {
    // SAFETY: Sistem sabiti; Get kuralı (sahiplik bizde değil).
    let key = unsafe { CFString::wrap_under_get_rule(kAXTrustedCheckOptionPrompt) };
    let options =
        CFDictionary::from_CFType_pairs(&[(key.as_CFType(), CFBoolean::true_value().as_CFType())]);
    // SAFETY: Geçerli bir CFDictionary.
    let accessibility =
        unsafe { AXIsProcessTrustedWithOptions(options.as_concrete_TypeRef()) != 0 };
    Permissions { accessibility }
}

/// Uygulama simgesi: bundle id'den (ya da yürütülebilir dosya yolundan) `.app` paketini
/// bulur, Finder'ın gösterdiği simgeyi `px` noktalık PNG'ye çevirir.
pub fn app_icon(app_id: &str, px: u32) -> Option<Vec<u8>> {
    objc2::rc::autoreleasepool(|_| app_icon_inner(app_id, px))
}

fn app_icon_inner(app_id: &str, px: u32) -> Option<Vec<u8>> {
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::NSString;

    let workspace = NSWorkspace::sharedWorkspace();
    // Kimlik eşitlemeyle başka cihazdan da gelebilir: otomatik bağlanan ağ yollarına
    // (`/net/sunucu/...`) dokunmak bile ağa bağlanır.
    if ["/net/", "/Network/"].iter().any(|p| app_id.starts_with(p)) {
        return None;
    }
    let path = if app_id.starts_with('/') {
        // Paketsiz kimlik yürütülebilir dosyanın yoludur: simge içinde bulunduğu paketin.
        match app_id.find(".app/") {
            Some(i) => app_id[..i + 4].to_string(),
            None => app_id.to_string(),
        }
    } else {
        workspace
            .URLForApplicationWithBundleIdentifier(&NSString::from_str(app_id))?
            .path()?
            .to_string()
    };
    // Olmayan yol için AppKit genel bir belge simgesi döndürür; o simge yanıltıcı olur.
    if !std::path::Path::new(&path).exists() {
        return None;
    }
    png_of(&workspace.iconForFile(&NSString::from_str(&path)), px)
}

/// Bu Mac'in "Bu Mac Hakkında"daki görseli (modeline ve kasa rengine göre) PNG olarak.
pub fn computer_icon(px: u32) -> Option<Vec<u8>> {
    objc2::rc::autoreleasepool(|_| {
        use objc2_app_kit::{NSImage, NSImageNameComputer};
        // SAFETY: AppKit'in sabit görsel adı; süreç boyunca geçerli.
        let image = NSImage::imageNamed(unsafe { NSImageNameComputer })?;
        png_of(&image, px)
    })
}

/// Görseli `px` kenarlı kare olarak PNG'ye çevirir.
fn png_of(image: &objc2_app_kit::NSImage, px: u32) -> Option<Vec<u8>> {
    use objc2::AnyThread;
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep};
    use objc2_foundation::{NSDictionary, NSPoint, NSRect, NSSize};

    let side = f64::from(px);
    let mut rect = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(side, side));
    // SAFETY: `rect` çağrı boyunca yaşar; bağlam ve ipucu verilmez.
    let cg = unsafe { image.CGImageForProposedRect_context_hints(&mut rect, None, None) }?;
    let rep = NSBitmapImageRep::initWithCGImage(NSBitmapImageRep::alloc(), &cg);
    // SAFETY: Boş özellik sözlüğü PNG için geçerlidir.
    let data = unsafe {
        rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &NSDictionary::new())
    }?;
    Some(data.to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generic_titles_are_detected() {
        assert!(is_generic_title("", "Claude"));
        assert!(is_generic_title("  ", "Claude"));
        assert!(is_generic_title("Claude", "Claude"));
        assert!(is_generic_title("claude", "Claude"));
        assert!(!is_generic_title("Trumore Tasarım — Claude", "Claude"));
    }

    #[test]
    fn heading_candidates_filter_ui_chrome_and_keep_real_titles() {
        assert_eq!(
            clean_heading_candidate("  Trumore   Sprint Planı  ", "Claude"),
            Some("Trumore Sprint Planı".into())
        );
        assert_eq!(clean_heading_candidate("Claude", "Claude"), None);
        assert_eq!(clean_heading_candidate("Yeni sohbet", "Claude"), None);
        assert_eq!(clean_heading_candidate("Search", "WhatsApp"), None);
        assert_eq!(clean_heading_candidate("14:30", "WhatsApp"), None);
        assert_eq!(clean_heading_candidate("a", "WhatsApp"), None);
    }
}
