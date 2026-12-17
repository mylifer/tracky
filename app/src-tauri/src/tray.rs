//! Menü çubuğu (macOS) / sistem tepsisi (Windows) ikonu ve menüsü.

use std::sync::Mutex;

use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, PhysicalPosition, Position, Size, Wry};

use crate::tracking::{Current, Status, format_duration};

const TRAY_ID: &str = "main";
/// Menü çubuğunda yer kaplamaması (ve genişliği sık değişmemesi) için proje ya da uygulama
/// adı bu uzunlukta kesilir.
const MAX_NAME: usize = 18;

/// Durum değiştikçe metni güncellenen menü öğeleri.
///
/// Öğe metodları ana iş parçacığında çalışıp sonucu bekler; bu yüzden kilit
/// tutulurken çağrılmazlar (`items()` bir kopya döndürür), yoksa ana iş
/// parçacığı aynı kilidi beklerken kilitlenme olur.
#[derive(Clone)]
pub struct Items {
    today: MenuItem<Wry>,
    current: MenuItem<Wry>,
    budget: MenuItem<Wry>,
    pause: MenuItem<Wry>,
    pause_for: Submenu<Wry>,
    pub autostart: CheckMenuItem<Wry>,
    update: MenuItem<Wry>,
    sync: MenuItem<Wry>,
}

/// Menü çubuğunda her tick'te SQLite kilitlememek için bütçe & hedef 60 sn önbelleklenir.
type BudgetSnap = (
    tracky_core::budget::Budgets,
    std::collections::HashMap<String, String>,
    Option<f64>,
);
/// Takip iş parçacığının güncellediği bütçe ve günlük hedef anlık görüntüsü: ana iş parçacığı
/// hiçbir zaman `shared.store` kilidini almaz (arayüz donmaz).
static TRAY_CACHE: Mutex<Option<BudgetSnap>> = Mutex::new(None);
/// Popover odağı yitirip gizlendiği an: hemen ardından gelen tray sol tıkında anında tekrar
/// açılmasını (blur → hide → mouse-up → show) engeller.
static LAST_POPOVER_BLUR: Mutex<Option<std::time::Instant>> = Mutex::new(None);
/// Menü çubuğu ikonuna yapılan son sol tık anı: macOS `DoubleClick` olayını her zaman
/// üretmediğinden ardışık iki sol tık (≤ 400 ms) çift tık sayılarak ana pencereyi açar.
static LAST_TRAY_CLICK: Mutex<Option<std::time::Instant>> = Mutex::new(None);
const DOUBLE_CLICK_MS: u64 = 400;
/// Menü çubuğu mini paneli açık ve odaklı mı: açıkken takip aktif oturumu bölmez.
static POPOVER_FOCUSED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn set_cache(
    budgets: tracky_core::budget::Budgets,
    links: std::collections::HashMap<String, String>,
    goal_hours: Option<f64>,
) {
    *TRAY_CACHE.lock().unwrap_or_else(|e| e.into_inner()) = Some((budgets, links, goal_hours));
}

pub fn note_popover_blur() {
    *LAST_POPOVER_BLUR.lock().unwrap_or_else(|e| e.into_inner()) = Some(std::time::Instant::now());
}

pub fn set_popover_focused(focused: bool) {
    POPOVER_FOCUSED.store(focused, std::sync::atomic::Ordering::Relaxed);
}

pub fn popover_focused() -> bool {
    POPOVER_FOCUSED.load(std::sync::atomic::Ordering::Relaxed)
}

fn cached_budget_and_goal() -> Option<BudgetSnap> {
    TRAY_CACHE.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

pub struct TrayItems(pub Mutex<Option<Items>>);

pub fn items(app: &AppHandle) -> Option<Items> {
    app.state::<TrayItems>()
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

pub fn create(app: &AppHandle, autostart: bool) -> tauri::Result<()> {
    let today = MenuItem::with_id(app, "today", "Bugün: —", false, None::<&str>)?;
    let current = MenuItem::with_id(app, "current", "Başlıyor…", false, None::<&str>)?;
    let budget = MenuItem::with_id(app, "budget", "Bütçe: —", false, None::<&str>)?;
    let pause = MenuItem::with_id(app, "toggle_pause", "Duraklat", true, None::<&str>)?;
    let pause_for = Submenu::with_id_and_items(
        app,
        "pause_for",
        "Süreli Duraklat",
        true,
        &[
            &MenuItem::with_id(app, "pause_15", "15 dakika", true, None::<&str>)?,
            &MenuItem::with_id(app, "pause_60", "1 saat", true, None::<&str>)?,
            &MenuItem::with_id(app, "pause_tomorrow", "Yarına kadar", true, None::<&str>)?,
        ],
    )?;
    let open = MenuItem::with_id(app, "open", "Uygulamayı Aç", true, None::<&str>)?;
    let review = MenuItem::with_id(
        app,
        "review",
        "Atanmamış Süreyi Gözden Geçir",
        true,
        None::<&str>,
    )?;
    let timesheet =
        MenuItem::with_id(app, "timesheet", "Zaman Çizelgesini Aç", true, None::<&str>)?;
    let budgets_open = MenuItem::with_id(app, "budgets", "Bütçeleri Aç", true, None::<&str>)?;
    let recent = MenuItem::with_id(
        app,
        "assign_recent",
        "Son Süreyi Projeye Ata…",
        true,
        None::<&str>,
    )?;
    let autostart_item = CheckMenuItem::with_id(
        app,
        "autostart",
        "Başlangıçta Aç",
        true,
        autostart,
        None::<&str>,
    )?;
    let sync = MenuItem::with_id(app, "sync", "Şimdi Eşitle", true, None::<&str>)?;
    let update = MenuItem::with_id(app, "update", "Kum güncel", false, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Kum'dan Çık", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &open,
            &PredefinedMenuItem::separator(app)?,
            &today,
            &current,
            &budget,
            &PredefinedMenuItem::separator(app)?,
            &pause,
            &pause_for,
            &review,
            &timesheet,
            &budgets_open,
            &recent,
            &PredefinedMenuItem::separator(app)?,
            &autostart_item,
            &sync,
            &update,
            &quit,
        ],
    )?;

    TrayIconBuilder::with_id(TRAY_ID)
        .icon_templated(Image::from_bytes(include_bytes!("../icons/tray@2x.png"))?)
        .tooltip("Kum")
        .menu(&menu)
        // Sol tık menü çubuğu mini panelini (popover) açar/kapatır; sağ tık sistem menüsünü açar.
        .show_menu_on_left_click(false)
        .on_menu_event(on_menu_event)
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                rect,
                ..
            } => {
                let now = std::time::Instant::now();
                let is_double = {
                    let mut last = LAST_TRAY_CLICK.lock().unwrap_or_else(|e| e.into_inner());
                    if last.is_some_and(|at| {
                        now.duration_since(at) < std::time::Duration::from_millis(DOUBLE_CLICK_MS)
                    }) {
                        *last = None;
                        true
                    } else {
                        *last = Some(now);
                        false
                    }
                };
                if is_double {
                    open_main_from_tray(tray.app_handle());
                } else {
                    toggle_popover(tray.app_handle(), rect);
                }
            }
            TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => {
                *LAST_TRAY_CLICK.lock().unwrap_or_else(|e| e.into_inner()) = None;
                open_main_from_tray(tray.app_handle());
            }
            _ => {}
        })
        .build(app)?;

    *app.state::<TrayItems>()
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = Some(Items {
        today,
        current,
        budget,
        pause,
        pause_for,
        autostart: autostart_item,
        update,
        sync,
    });
    Ok(())
}

/// Çift tıkta açık mini paneli kapatıp ana pencereyi öne getirir.
fn open_main_from_tray(app: &AppHandle) {
    set_popover_focused(false);
    if let Some(p) = app.get_webview_window("popover") {
        let _ = p.hide();
    }
    crate::show_main_window(app);
}

/// Menü çubuğu ikonunun hemen altında mini paneli açar ya da açıksa kapatır.
fn toggle_popover(app: &AppHandle, rect: tauri::Rect) {
    let Some(win) = app.get_webview_window("popover") else {
        crate::show_main_window(app);
        return;
    };
    if win.is_visible().unwrap_or(false) {
        set_popover_focused(false);
        let _ = win.hide();
        return;
    }
    // İkona tıklandığında mouse-down popover odağını alıp gizler; hemen ardından gelen mouse-up
    // olayı paneli yeniden açmasın.
    if LAST_POPOVER_BLUR
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .is_some_and(|at| at.elapsed() < std::time::Duration::from_millis(250))
    {
        return;
    }
    // Tıklanan menü çubuğu ikonunun bulunduğu monitörü bul (çoklu monitörde yanlış ekrana atmasın).
    let fallback_scale = win.scale_factor().unwrap_or(1.0);
    let raw_pos = |scale: f64| match rect.position {
        Position::Physical(p) => (p.x as f64, p.y as f64),
        Position::Logical(p) => (p.x * scale, p.y * scale),
    };
    let raw_size = |scale: f64| match rect.size {
        Size::Physical(s) => (s.width as f64, s.height as f64),
        Size::Logical(s) => (s.width * scale, s.height * scale),
    };
    let (probe_x, probe_y) = {
        let (rx, ry) = raw_pos(fallback_scale);
        let (rw, rh) = raw_size(fallback_scale);
        (rx + rw / 2.0, ry + rh / 2.0)
    };
    let target_mon = win
        .available_monitors()
        .ok()
        .and_then(|mons| {
            mons.into_iter().find(|m| {
                let p = m.position();
                let s = m.size();
                probe_x >= p.x as f64
                    && probe_x <= (p.x + s.width as i32) as f64
                    && probe_y >= p.y as f64
                    && probe_y <= (p.y + s.height as i32) as f64
            })
        })
        .or_else(|| win.current_monitor().ok().flatten())
        .or_else(|| win.primary_monitor().ok().flatten());
    let scale = target_mon
        .as_ref()
        .map(|m| m.scale_factor())
        .unwrap_or(fallback_scale);
    let win_w = (328.0 * scale).round() as i32;
    let win_h = win
        .outer_size()
        .map(|s| s.height as i32)
        .unwrap_or_else(|_| (370.0 * scale).round() as i32);
    let (rx, ry) = raw_pos(scale);
    let (rw, rh) = raw_size(scale);
    let mut x = (rx + rw / 2.0 - win_w as f64 / 2.0).round() as i32;
    let mut y = (ry + rh + 6.0 * scale).round() as i32;
    if let Some(mon) = target_mon {
        let area = mon.work_area();
        let margin = (8.0 * scale) as i32;
        let min_x = area.position.x + margin;
        let max_x = (area.position.x + area.size.width as i32 - win_w - margin).max(min_x);
        x = x.clamp(min_x, max_x);
        let max_y = area.position.y + area.size.height as i32 - margin;
        if y + win_h > max_y {
            y = (ry as i32 - win_h - (6.0 * scale) as i32).max(area.position.y + margin);
        }
    }
    let _ = win.set_position(Position::Physical(PhysicalPosition::new(x, y)));
    let _ = win.show();
    let _ = win.set_focus();
}

fn on_menu_event(app: &AppHandle, event: MenuEvent) {
    match event.id().as_ref() {
        "toggle_pause" => {
            let paused = crate::lock(&app.state::<crate::tracking::Shared>().status).paused;
            if let Err(e) = crate::set_paused_inner(app, !paused) {
                log_error!("duraklatma değiştirilemedi: {e}");
            }
        }
        "open" => crate::show_main_window(app),
        "review" => crate::navigate(app, "review"),
        "timesheet" => crate::navigate(app, "timesheet"),
        "budgets" => crate::navigate(app, "budgets"),
        "assign_recent" => crate::navigate(app, "assign-recent"),
        "autostart" => {
            let enabled = items(app)
                .and_then(|i| i.autostart.is_checked().ok())
                .unwrap_or(false);
            if let Err(e) = crate::set_autostart_inner(app, enabled) {
                log_error!("otomatik başlatma değiştirilemedi: {e}");
            }
        }
        "update" => {
            // Kurulum (paketi açma, uygulamayı değiştirme) ana iş parçacığını tutmasın.
            let app = app.clone();
            let _ = std::thread::Builder::new()
                .name("kum-install".into())
                .spawn(move || {
                    if let Err(e) = crate::updater::install(&app) {
                        log_error!("güncelleme kurulamadı: {e}");
                    }
                });
        }
        "sync" => crate::sync::sync_now(app.clone()),
        "quit" => app.exit(0),
        "pause_15" | "pause_60" | "pause_tomorrow" => {
            let minutes = match event.id().as_ref() {
                "pause_15" => Some(15),
                "pause_60" => Some(60),
                _ => None,
            };
            if let Err(e) = crate::pause_inner(app, true, Some(crate::pause_end(minutes))) {
                log_error!("duraklatılamadı: {e}");
            }
        }
        _ => {}
    }
}

/// Menü çubuğu metnini ve menüyü duruma göre günceller.
pub fn update(app: &AppHandle, status: &Status) {
    let base_label = label(status);
    let snap = cached_budget_and_goal();
    let goal_hours = snap.as_ref().and_then(|(_, _, g)| *g);
    let today_line = match goal_hours {
        Some(gh) => {
            let focus_pct =
                ((status.today_plan_seconds as f64 / (gh * 3600.0)) * 100.0).round() as i64;
            format!(
                "Bugün: {} / {}sa (%{})",
                format_duration(status.today_plan_seconds),
                tracky_core::budget::format_days(gh),
                focus_pct.clamp(0, 999)
            )
        }
        None => format!("Bugün: {}", format_duration(status.today_plan_seconds)),
    };

    // Aktif projenin (veya bağlı müşterisinin) aylık kalan bütçesi — ilgisiz başka bir
    // müşterinin bütçesini rastgele göstermemek için yalnızca aktif projeye bakılır.
    let active_budget = snap.as_ref().and_then(|(b, links, _)| {
        let pid = status
            .current
            .as_ref()
            .filter(|_| !status.paused)
            .and_then(|c| c.project.as_ref())
            .map(|p| p.id.as_str())?;
        let usage = b.projects.iter().find(|u| u.id == pid).or_else(|| {
            links
                .get(pid)
                .and_then(|cid| b.clients.iter().find(|u| u.id == *cid))
        });
        usage.map(|u| (u.clone(), b.day_hours))
    });

    let (title, budget_line) = if let Some((u, dh)) = active_budget {
        let day_secs = tracky_core::budget::day_seconds(dh);
        let used = u.used_seconds as f64 / day_secs;
        let rem = u.budget_days - used;
        let short_rem = if rem >= 0.0 {
            format!("{} ag", tracky_core::budget::format_days(rem))
        } else {
            format!("+{} ag!", tracky_core::budget::format_days(-rem))
        };
        let detail = if rem >= 0.0 {
            format!(
                "Aylık bütçe: {} / {} ag ({} ag kaldı)",
                tracky_core::budget::format_days(used),
                tracky_core::budget::format_days(u.budget_days),
                tracky_core::budget::format_days(rem)
            )
        } else {
            format!(
                "Aylık bütçe: {} / {} ag ({} ag aşıldı)",
                tracky_core::budget::format_days(used),
                tracky_core::budget::format_days(u.budget_days),
                tracky_core::budget::format_days(-rem)
            )
        };
        let t = if status.paused || status.current.is_none() {
            base_label.clone()
        } else {
            format!("{base_label} · {short_rem}")
        };
        (t, detail)
    } else {
        (base_label.clone(), "Aylık bütçe: tanımlı değil".into())
    };

    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        // macOS'ta ikonun yanında yazı; Windows'ta yazı desteklenmez, ipucu kullanılır.
        let _ = tray.set_title(Some(&title));
        let _ = tray.set_tooltip(Some(format!("Kum — {title}\n{today_line}\n{budget_line}")));
    }
    let Some(items) = items(app) else { return };
    let _ = items.today.set_text(today_line);
    let _ = items.budget.set_text(budget_line);
    let _ = items.current.set_text(match &status.current {
        Some(c) if !status.paused => current_text(c),
        _ => base_label,
    });
    let _ = items.pause_for.set_enabled(!status.paused);
    let _ = items.pause.set_text(if status.paused {
        "Devam Et"
    } else {
        "Duraklat"
    });
}

/// Eşitleme menü öğesi: son eşitleme ya da uzun süren başarısızlık uyarısı.
pub fn set_sync(app: &AppHandle, text: &str) {
    if let Some(items) = items(app) {
        let _ = items.sync.set_text(text);
    }
}

/// Güncelleme menü öğesi: hazırsa tıklanabilir.
pub fn set_update(app: &AppHandle, status: &crate::updater::UpdateStatus) {
    let Some(items) = items(app) else { return };
    match (&status.available, status.ready) {
        (Some(v), true) => {
            let _ = items.update.set_text(format!("Güncellemeyi Yükle (v{v})"));
            let _ = items.update.set_enabled(true);
        }
        (Some(v), false) if status.checking => {
            let _ = items
                .update
                .set_text(format!("Güncelleme indiriliyor (v{v})"));
            let _ = items.update.set_enabled(false);
        }
        _ => {
            let _ = items.update.set_text("Kum güncel");
            let _ = items.update.set_enabled(false);
        }
    }
}

/// Menüdeki "şu an" satırı: uygulama ve başlık; projeye düşüyorsa proje adı önde.
fn current_text(c: &Current) -> String {
    let app = if c.title.is_empty() {
        c.app_name.clone()
    } else {
        format!("{} — {}", c.app_name, truncate(&c.title, 40))
    };
    match &c.project {
        Some(p) => format!("{} · {app}", truncate(&p.name, 30)),
        None => app,
    }
}

/// Menü çubuğu metni: duraklatılmışsa önce o gösterilir; yoksa projeye düşen işte proje ve
/// bugünkü süresi, değilse uygulama.
fn label(status: &Status) -> String {
    if status.paused {
        return match status.paused_until {
            Some(until) => format!(
                "Duraklatıldı · devam {}",
                until.with_timezone(&chrono::Local).format("%H:%M")
            ),
            None => "Duraklatıldı".into(),
        };
    }
    match &status.current {
        Some(c) => match &c.project {
            Some(p) => format!(
                "{} · {}",
                truncate(&p.name, MAX_NAME),
                format_duration(p.seconds_today)
            ),
            None => format!(
                "{} · {}",
                truncate(&c.app_name, MAX_NAME),
                format_duration(c.app_seconds_today)
            ),
        },
        None if status.needs_permission => "İzin gerekli".into(),
        None => "Boşta".into(),
    }
}

fn truncate(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let cut: String = s.chars().take(max - 1).collect();
    format!("{}…", cut.trim_end())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tracking::CurrentProject;

    #[test]
    fn labels() {
        let mut s = Status::default();
        assert_eq!(label(&s), "Boşta");
        s.needs_permission = true;
        assert_eq!(label(&s), "İzin gerekli");
        s.paused = true;
        assert_eq!(label(&s), "Duraklatıldı");
        s.current = Some(Current {
            app_name: "Visual Studio Code Insiders".into(),
            title: String::new(),
            started_at: chrono::Utc::now(),
            app_seconds_today: 23 * 60,
            project: None,
        });
        assert_eq!(label(&s), "Duraklatıldı");
        s.paused = false;
        assert_eq!(label(&s), "Visual Studio Cod… · 23dk");
    }

    #[test]
    fn label_prefers_project() {
        let mut current = Current {
            app_name: "Code".into(),
            title: "main.rs".into(),
            started_at: chrono::Utc::now(),
            app_seconds_today: 23 * 60,
            project: Some(CurrentProject {
                id: "p".into(),
                name: "Müşteri portalı yenileme işi".into(),
                color: 1,
                seconds_today: 5 * 3600 + 20 * 60,
            }),
        };
        let s = Status {
            current: Some(current.clone()),
            ..Status::default()
        };
        assert_eq!(label(&s), "Müşteri portalı y… · 5sa 20dk");
        assert_eq!(
            current_text(&current),
            "Müşteri portalı yenileme işi · Code — main.rs"
        );
        current.project = None;
        assert_eq!(current_text(&current), "Code — main.rs");
    }
}
