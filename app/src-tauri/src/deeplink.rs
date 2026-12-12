//! `kum://` URL şeması — Apple Kısayollar, Raycast ve Stream Deck'ten Kum'u tek tıkla yönetir.
//!
//! Desteklenen adresler:
//! - `kum://pause` / `kum://pause?minutes=30` / `kum://pause?until=tomorrow`
//! - `kum://resume`
//! - `kum://toggle`
//! - `kum://assign` (pencere açar) / `kum://assign?project=Togg&minutes=30` (doğrudan atar)
//! - `kum://pin?project=SD%20App` / `kum://pin?project=SD%20App&minutes=15` (projeyi sabitler)
//! - `kum://unpin` (sabit projeyi kaldırır)
//! - `kum://save-block` / `kum://save-block?note=API%20revizyonu` (mevcut oturumu onaylı blok kaydeder)
//! - `kum://sync`
//! - `kum://open` / `kum://open?view=timesheet` / `kum://timesheet` / `kum://day` / `kum://trends` …

use chrono::{Days, Duration, Local, Utc};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;
use tracky_core::{NO_PROJECT, Tag, TagKind, search::fold, store::PlanBlock};
use url::Url;

use crate::edits::{self, UndoLog, UndoOp};
use crate::tracking::{Command, Shared, local_midnight};
use crate::{
    Worker, lock, navigate, pause_end, pause_inner, set_paused_inner, show_main_window, sync,
};

#[derive(Debug, PartialEq, Eq)]
pub enum PauseMode {
    Indefinite,
    Minutes(u32),
    Tomorrow,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Action {
    Pause(PauseMode),
    Resume,
    Toggle,
    AssignDialog,
    AssignRecent {
        project: String,
        minutes: u32,
    },
    Pin {
        project: String,
        minutes: Option<u32>,
    },
    Unpin,
    SaveBlock {
        note: String,
        project: Option<String>,
        minutes: Option<u32>,
    },
    Sync,
    Navigate(String),
    Open,
}

const KNOWN_VIEWS: &[&str] = &[
    "home",
    "today",
    "day",
    "week",
    "month",
    "last-week",
    "timesheet",
    "review",
    "trends",
    "client-report",
    "projects",
    "categories",
    "clients",
    "budgets",
    "search",
    "settings",
    "palette",
    "history",
    "assign-recent",
];

/// `kum://...` adresini desteklenen bir eyleme çevirir; başka şema ya da geçersizse `None`.
pub fn parse(raw: &str) -> Option<Action> {
    let url = Url::parse(raw.trim()).ok()?;
    if !url.scheme().eq_ignore_ascii_case("kum") {
        return None;
    }
    // `kum://pause` → host = "pause"; `kum:///pause` → path = "/pause"
    let cmd = url
        .host_str()
        .filter(|h| !h.is_empty())
        .or_else(|| {
            url.path_segments()
                .and_then(|mut s| s.find(|p| !p.is_empty()))
        })
        .unwrap_or("open")
        .to_lowercase();

    let query = |name: &str| -> Option<String> {
        url.query_pairs()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.into_owned())
    };

    match cmd.as_str() {
        "pause" => {
            if let Some(until) = query("until")
                && matches!(fold(&until).as_str(), "tomorrow" | "yarin")
            {
                return Some(Action::Pause(PauseMode::Tomorrow));
            }
            if let Some(m) = query("minutes")
                .or_else(|| query("min"))
                .or_else(|| query("dk"))
                .and_then(|s| s.parse::<u32>().ok())
            {
                return Some(Action::Pause(PauseMode::Minutes(m.clamp(1, 24 * 60))));
            }
            Some(Action::Pause(PauseMode::Indefinite))
        }
        "resume" | "start" | "continue" => Some(Action::Resume),
        "toggle" => Some(Action::Toggle),
        "assign" | "assign-recent" => {
            if let Some(project) = query("project")
                .or_else(|| query("proje"))
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
            {
                let minutes = query("minutes")
                    .or_else(|| query("min"))
                    .or_else(|| query("dk"))
                    .and_then(|s| s.parse::<u32>().ok())
                    .unwrap_or(30)
                    .clamp(5, 8 * 60);
                Some(Action::AssignRecent { project, minutes })
            } else {
                Some(Action::AssignDialog)
            }
        }
        "pin" => {
            let project = query("project")
                .or_else(|| query("proje"))
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())?;
            let minutes = query("minutes")
                .or_else(|| query("min"))
                .or_else(|| query("dk"))
                .and_then(|s| s.parse::<u32>().ok())
                .map(|m| m.clamp(1, 180));
            Some(Action::Pin { project, minutes })
        }
        "unpin" => Some(Action::Unpin),
        "save-block" | "save_block" | "block" => {
            let note = query("note")
                .or_else(|| query("not"))
                .map(|s| s.trim().chars().take(140).collect())
                .unwrap_or_default();
            let project = query("project")
                .or_else(|| query("proje"))
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let minutes = query("minutes")
                .or_else(|| query("min"))
                .or_else(|| query("dk"))
                .and_then(|s| s.parse::<u32>().ok())
                .map(|m| m.clamp(5, 8 * 60));
            Some(Action::SaveBlock {
                note,
                project,
                minutes,
            })
        }
        "sync" => Some(Action::Sync),
        "open" => {
            if let Some(view) = query("view")
                .or_else(|| query("page"))
                .map(|s| s.trim().to_lowercase())
                && KNOWN_VIEWS.contains(&view.as_str())
            {
                Some(Action::Navigate(view))
            } else {
                Some(Action::Open)
            }
        }
        other if KNOWN_VIEWS.contains(&other) => Some(Action::Navigate(other.to_string())),
        _ => Some(Action::Open),
    }
}

/// Gelen `kum://` adresini yürütür; desteklenen bir şemaysa `true` döner.
pub fn handle_url(app: &AppHandle, raw: &str) -> bool {
    let Some(action) = parse(raw) else {
        return false;
    };
    log_info!("URL eylemi: {raw} → {action:?}");
    match action {
        Action::Pause(PauseMode::Indefinite) => {
            let _ = set_paused_inner(app, true);
        }
        Action::Pause(PauseMode::Minutes(m)) => {
            let _ = pause_inner(app, true, Some(pause_end(Some(m))));
        }
        Action::Pause(PauseMode::Tomorrow) => {
            let _ = pause_inner(app, true, Some(pause_end(None)));
        }
        Action::Resume => {
            let _ = set_paused_inner(app, false);
        }
        Action::Toggle => {
            let paused = lock(&app.state::<Shared>().store)
                .privacy_settings()
                .map(|p| p.paused)
                .unwrap_or(false);
            let _ = set_paused_inner(app, !paused);
        }
        Action::AssignDialog => {
            navigate(app, "assign-recent");
        }
        Action::AssignRecent { project, minutes } => {
            assign_recent_by_name(app, &project, minutes);
        }
        Action::Pin { project, minutes } => {
            pin_project_by_name(app, &project, minutes);
        }
        Action::Unpin => {
            unpin_current(app);
        }
        Action::SaveBlock {
            note,
            project,
            minutes,
        } => {
            save_block_from_url(app, note, project, minutes);
        }
        Action::Sync => {
            sync::sync_now(app.clone());
        }
        Action::Navigate(target) => {
            navigate(app, &target);
        }
        Action::Open => {
            show_main_window(app);
        }
    }
    true
}

fn assign_recent_by_name(app: &AppHandle, query: &str, minutes: u32) {
    let to = Utc::now();
    let from = to - Duration::minutes(i64::from(minutes));
    let shared = app.state::<Shared>();
    let matched = {
        let store = lock(&shared.store);
        let tags = match store.tags() {
            Ok(t) => t,
            Err(e) => {
                log_error!("kum://assign etiketler okunamadı: {e}");
                return;
            }
        };
        let archived = store.archived_projects().unwrap_or_default();
        let q = fold(query);
        let tag = tags
            .iter()
            .filter(|t| t.kind == TagKind::Project && !archived.contains(&t.id))
            .find(|t| t.id.eq_ignore_ascii_case(query) || fold(&t.name) == q)
            .or_else(|| {
                tags.iter()
                    .filter(|t| t.kind == TagKind::Project && !archived.contains(&t.id))
                    .find(|t| fold(&t.name).contains(&q))
            })
            .cloned();
        let Some(tag) = tag else {
            drop(store);
            notify(app, "Proje bulunamadı", &format!("“{query}” eşleşmedi."));
            return;
        };
        let snap = match store.snapshot_range(from, to) {
            Ok(s) => s,
            Err(e) => {
                log_error!("kum://assign anlık görüntü alınamadı: {e}");
                return;
            }
        };
        match store.set_project_between(from, to, Some(&tag.id)) {
            Ok(changed) => Some((tag.id, tag.name, snap, changed)),
            Err(e) => {
                log_error!("kum://assign atama başarısız: {e}");
                None
            }
        }
    };

    if let Some((tag_id, tag_name, snap, changed)) = matched {
        if changed > 0 {
            let undo = edits::record(app, vec![UndoOp::Sessions(snap)]);
            app.state::<UndoLog>()
                .label(undo, format!("Son {minutes} dk → {tag_name} (kum://)"));
            edits::rule_suggestion_after(app, Some(&tag_id), from, to, None);
            sync::after_command(app, "set_range_project");
            let _ = app.emit("changed", ());
            notify(
                app,
                "Süre atandı",
                &format!("Son {minutes} dk → {tag_name}"),
            );
        } else {
            notify(
                app,
                "Atanacak süre yok",
                &format!("Son {minutes} dk içinde {tag_name} için atanacak oturum bulunamadı."),
            );
        }
    }
}

fn find_project_by_name(store: &tracky_core::Store, query: &str) -> Option<Tag> {
    let tags = store.tags().ok()?;
    let archived = store.archived_projects().unwrap_or_default();
    let q = fold(query);
    tags.iter()
        .filter(|t| t.kind == TagKind::Project && !archived.contains(&t.id))
        .find(|t| t.id.eq_ignore_ascii_case(query) || fold(&t.name) == q)
        .or_else(|| {
            tags.iter()
                .filter(|t| t.kind == TagKind::Project && !archived.contains(&t.id))
                .find(|t| fold(&t.name).contains(&q))
        })
        .cloned()
}

fn pin_project_by_name(app: &AppHandle, query: &str, minutes: Option<u32>) {
    let tag = {
        let shared = app.state::<Shared>();
        let store = lock(&shared.store);
        find_project_by_name(&store, query)
    };
    let Some(tag) = tag else {
        notify(app, "Proje bulunamadı", &format!("“{query}” eşleşmedi."));
        return;
    };
    let (reply, rx) = std::sync::mpsc::sync_channel(1);
    if app
        .state::<Worker>()
        .tx
        .send(Command::AssignCurrent {
            project_id: Some(tag.id.clone()),
            retro_minutes: minutes,
            reply,
        })
        .is_err()
    {
        return;
    }
    match rx.recv_timeout(std::time::Duration::from_secs(5)) {
        Ok(Ok(true)) => {
            let body = match minutes {
                Some(m) => format!("{} (+{m} dk eklendi)", tag.name),
                None => tag.name,
            };
            notify(app, "Proje sabitlendi", &body);
        }
        Ok(Ok(false)) => notify(
            app,
            "Aktif oturum yok",
            "Sabitlenecek aktif çalışma bulunamadı.",
        ),
        _ => {}
    }
}

fn unpin_current(app: &AppHandle) {
    let (reply, rx) = std::sync::mpsc::sync_channel(1);
    if app
        .state::<Worker>()
        .tx
        .send(Command::AssignCurrent {
            project_id: Some(NO_PROJECT.to_string()),
            retro_minutes: None,
            reply,
        })
        .is_err()
    {
        return;
    }
    if matches!(
        rx.recv_timeout(std::time::Duration::from_secs(5)),
        Ok(Ok(true))
    ) {
        notify(
            app,
            "Sabitleme kaldırıldı",
            "Anlık oturum projesiz yapıldı.",
        );
    }
}

fn save_block_from_url(
    app: &AppHandle,
    note: String,
    project_query: Option<String>,
    minutes: Option<u32>,
) {
    let now = Utc::now();
    let today_date = now.with_timezone(&Local).date_naive();
    let day_start = local_midnight(today_date);
    if day_start < tracky_core::store::plan_since() {
        notify(
            app,
            "Blok kaydedilemedi",
            "Bu tarih için plan desteklenmiyor.",
        );
        return;
    }
    let day_end = local_midnight(
        today_date
            .checked_add_days(Days::new(1))
            .unwrap_or(today_date),
    );
    let shared = app.state::<Shared>();
    let status = lock(&shared.status).clone();
    let store = lock(&shared.store);

    let (project_id, project_name, raw_start) = if let Some(q) = project_query.as_deref() {
        let Some(tag) = find_project_by_name(&store, q) else {
            drop(store);
            notify(app, "Proje bulunamadı", &format!("“{q}” eşleşmedi."));
            return;
        };
        let mins = i64::from(minutes.unwrap_or(30));
        (tag.id, tag.name, now - Duration::minutes(mins))
    } else if let Some(cur) = status
        .current
        .as_ref()
        .and_then(|c| c.project.as_ref().map(|p| (c, p)))
    {
        let start = if let Some(m) = minutes {
            now - Duration::minutes(i64::from(m))
        } else if status.sticky_project_id.as_deref() == Some(cur.1.id.as_str()) {
            status.sticky_started_at.unwrap_or(cur.0.started_at)
        } else {
            cur.0.started_at
        };
        (cur.1.id.clone(), cur.1.name.clone(), start)
    } else {
        drop(store);
        notify(app, "Blok kaydedilemedi", "Aktif projeli bir oturum yok.");
        return;
    };

    let snap_ms = 5 * 60 * 1000i64;
    let start_ms = raw_start.max(day_start).timestamp_millis();
    let now_ms = now.timestamp_millis();
    if now_ms - start_ms < snap_ms {
        drop(store);
        notify(
            app,
            "Süre çok kısa",
            "Zaman bloğu için en az 5 dakika gerekli.",
        );
        return;
    }
    let a_ms = (start_ms / snap_ms * snap_ms).max(day_start.timestamp_millis());
    let b_ms = (now_ms / snap_ms * snap_ms).min(day_end.timestamp_millis());
    if b_ms - a_ms < snap_ms {
        drop(store);
        notify(
            app,
            "Süre çok kısa",
            "Zaman bloğu için en az 5 dakika gerekli.",
        );
        return;
    }
    let a = chrono::DateTime::from_timestamp_millis(a_ms).unwrap_or(day_start);
    let b = chrono::DateTime::from_timestamp_millis(b_ms).unwrap_or(now);

    let existing = match store.plan_between(day_start, day_end) {
        Ok(v) => v,
        Err(e) => {
            log_error!("kum://save-block plan okunamadı: {e}");
            return;
        }
    };
    // Mevcut onaylı bloklara dokunmadan en uzun boş aralığı bul.
    let mut free = vec![(a, b)];
    for blk in &existing {
        let mut next = Vec::new();
        for (s, e) in free {
            if blk.end <= s || blk.start >= e {
                next.push((s, e));
            } else {
                if blk.start > s {
                    next.push((s, blk.start));
                }
                if blk.end < e {
                    next.push((blk.end, e));
                }
            }
        }
        free = next;
    }
    let best = free
        .into_iter()
        .max_by_key(|(s, e)| (*e - *s).num_milliseconds());
    let Some((fa, fb)) = best.filter(|(s, e)| (*e - *s).num_milliseconds() >= snap_ms) else {
        drop(store);
        notify(
            app,
            "Bu aralık zaten kayıtlı",
            "Onaylı bloklarla çakışıyor.",
        );
        return;
    };

    let mut updated = existing.clone();
    updated.push(PlanBlock {
        id: uuid::Uuid::new_v4().to_string(),
        start: fa,
        end: fb,
        project_id: Some(project_id.clone()),
        note,
    });
    updated.sort_by_key(|x| x.start);

    // 5 dakikalık ızgaraya yuvarlama yüzünden önceki projenin son dakikalarını çalmamak için
    // ham oturum atamasını yalnızca `raw_start` sonrasına uygula.
    let assign_a = fa.max(raw_start.max(day_start));
    let snap = if fb > assign_a {
        match store.snapshot_range(assign_a, fb) {
            Ok(s) => Some(s),
            Err(e) => {
                log_error!("kum://save-block snapshot alınamadı: {e}");
                return;
            }
        }
    } else {
        None
    };
    let previous = match store.atomic(|s| {
        let previous = s.replace_plan(day_start, day_end, &updated)?;
        if fb > assign_a {
            s.set_project_between(assign_a, fb, Some(&project_id))?;
        }
        Ok(previous)
    }) {
        Ok(res) => res,
        Err(e) => {
            log_error!("kum://save-block kaydedilemedi: {e}");
            return;
        }
    };
    drop(store);

    let mut ops = Vec::with_capacity(2);
    if let Some(snap) = snap {
        ops.push(UndoOp::Sessions(snap));
    }
    ops.push(UndoOp::Plan {
        from: day_start,
        to: day_end,
        blocks: previous,
    });
    let undo = edits::record(app, ops);
    app.state::<UndoLog>()
        .label(undo, format!("{project_name} blok kaydedildi (kum://)"));
    if status.sticky_project_id.as_deref() == Some(project_id.as_str()) {
        let _ = app
            .state::<Worker>()
            .tx
            .send(Command::AdvanceStickyStart(fb));
    }
    let _ = app.state::<Worker>().tx.send(Command::Refresh);
    sync::after_command(app, "save_plan");
    let _ = app.emit("changed", ());
    let dur_min = (fb - fa).num_minutes();
    notify(
        app,
        "Zaman bloğu kaydedildi",
        &format!("{project_name} · {dur_min} dk"),
    );
}

fn notify(app: &AppHandle, title: &str, body: &str) {
    let _ = app.notification().builder().title(title).body(body).show();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_pause_resume_toggle_and_sync() {
        assert_eq!(
            parse("kum://pause"),
            Some(Action::Pause(PauseMode::Indefinite))
        );
        assert_eq!(
            parse("kum://pause?minutes=45"),
            Some(Action::Pause(PauseMode::Minutes(45)))
        );
        assert_eq!(
            parse("kum://pause?dk=99999"),
            Some(Action::Pause(PauseMode::Minutes(24 * 60)))
        );
        assert_eq!(
            parse("kum://pause?until=tomorrow"),
            Some(Action::Pause(PauseMode::Tomorrow))
        );
        assert_eq!(parse("kum://resume"), Some(Action::Resume));
        assert_eq!(parse("kum://toggle"), Some(Action::Toggle));
        assert_eq!(parse("kum://sync"), Some(Action::Sync));
    }

    #[test]
    fn parses_assign_and_navigation() {
        assert_eq!(parse("kum://assign"), Some(Action::AssignDialog));
        assert_eq!(
            parse("kum://assign?project=Togg%20Trumore&minutes=45"),
            Some(Action::AssignRecent {
                project: "Togg Trumore".into(),
                minutes: 45,
            })
        );
        assert_eq!(
            parse("kum://assign?project=Kum"),
            Some(Action::AssignRecent {
                project: "Kum".into(),
                minutes: 30,
            })
        );
        assert_eq!(
            parse("kum://timesheet"),
            Some(Action::Navigate("timesheet".into()))
        );
        assert_eq!(
            parse("kum://open?view=trends"),
            Some(Action::Navigate("trends".into()))
        );
        assert_eq!(parse("kum://open"), Some(Action::Open));
        assert_eq!(parse("https://example.com"), None);
    }

    #[test]
    fn parses_pin_unpin_and_save_block() {
        assert_eq!(
            parse("kum://pin?project=SD%20App"),
            Some(Action::Pin {
                project: "SD App".into(),
                minutes: None,
            })
        );
        assert_eq!(
            parse("kum://pin?proje=SD%20App&dk=15"),
            Some(Action::Pin {
                project: "SD App".into(),
                minutes: Some(15),
            })
        );
        assert_eq!(parse("kum://pin"), None);
        assert_eq!(parse("kum://unpin"), Some(Action::Unpin));
        assert_eq!(
            parse("kum://save-block?note=API%20revizyonu"),
            Some(Action::SaveBlock {
                note: "API revizyonu".into(),
                project: None,
                minutes: None,
            })
        );
        assert_eq!(
            parse("kum://save-block?project=SD%20App&minutes=45&not=Sprint"),
            Some(Action::SaveBlock {
                note: "Sprint".into(),
                project: Some("SD App".into()),
                minutes: Some(45),
            })
        );
    }
}
