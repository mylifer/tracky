//! `kum://` URL şeması — Apple Kısayollar, Raycast ve Stream Deck'ten Kum'u tek tıkla yönetir.
//!
//! Desteklenen adresler:
//! - `kum://pause` / `kum://pause?minutes=30` / `kum://pause?until=tomorrow`
//! - `kum://resume`
//! - `kum://toggle`
//! - `kum://assign` (pencere açar) / `kum://assign?project=Togg&minutes=30` (doğrudan atar)
//! - `kum://sync`
//! - `kum://open` / `kum://open?view=timesheet` / `kum://timesheet` / `kum://day` / `kum://trends` …

use chrono::{Duration, Utc};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;
use tracky_core::{TagKind, search::fold};
use url::Url;

use crate::edits::{self, UndoLog, UndoOp};
use crate::tracking::Shared;
use crate::{lock, navigate, pause_end, pause_inner, set_paused_inner, show_main_window, sync};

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
    AssignRecent { project: String, minutes: u32 },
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
}
