//! Tracky çekirdeği: platformdan bağımsız takip motoru, veri modeli ve yerel depolama.
//!
//! Platforma özel kod (aktif pencere / idle tespiti) [`platform::ActivityProvider`]
//! trait'ini uygular; motor ve depolama bu crate'te kalır ki testlerle doğrulanabilsin.

pub mod ai;
pub mod attendance;
pub mod blocks;
pub mod browser;
pub mod budget;
pub mod calendar;
pub mod calls;
pub mod classify;
pub mod client_report;
pub mod coach;
pub mod engine;
pub mod export;
pub mod favicon;
pub mod inbox;
pub mod learn;
pub mod meeting_suggest;
pub mod model;
pub mod platform;
pub mod privacy;
pub mod project_stats;
pub mod report;
pub mod rhythm;
pub mod search;
#[cfg(feature = "store")]
pub mod store;
pub mod suggest;
#[cfg(feature = "store")]
pub mod sync;
pub mod timesheet;
#[cfg(feature = "store")]
pub mod tracker;
pub mod trends;
pub mod url_util;

pub use classify::{Classifier, Client, NO_PROJECT, Rule, RuleField, Tag, TagKind};
pub use coach::{CategoryLimit, Coach, FocusGuard, Goals, Nudge, ProjectGoal, export_reminder_due};
pub use engine::{Engine, EngineConfig};
pub use model::{ActiveWindow, MANUAL_APP_ID, Session};
pub use platform::ActivityProvider;
pub use privacy::PrivacySettings;
pub use report::Report;
#[cfg(feature = "store")]
pub use store::{BackupInfo, SavedEntry, Store, StoreError, UsageTotal};
#[cfg(feature = "store")]
pub use tracker::{TickOutcome, Tracker};

/// Yerel tarih-saati UTC'ye çevirir; yaz saati ileri alınmasında (DST boşluğu) var olmayan
/// anlar bir saat ileri taşınarak ilk geçerli yerel ana oturtulur.
pub fn local_datetime_utc(naive: chrono::NaiveDateTime) -> chrono::DateTime<chrono::Utc> {
    use chrono::{Duration, Local, TimeZone, Utc};
    match Local.from_local_datetime(&naive) {
        chrono::LocalResult::Single(t) => t.with_timezone(&Utc),
        chrono::LocalResult::Ambiguous(a, _) => a.with_timezone(&Utc),
        chrono::LocalResult::None => Local
            .from_local_datetime(&(naive + Duration::hours(1)))
            .earliest()
            .map_or_else(|| naive.and_utc(), |t| t.with_timezone(&Utc)),
    }
}

/// Yerel gece yarısını (`00:00:00`) DST-güvenli biçimde UTC'ye çevirir.
pub fn local_midnight_utc(date: chrono::NaiveDate) -> chrono::DateTime<chrono::Utc> {
    local_datetime_utc(date.and_hms_opt(0, 0, 0).unwrap_or_default())
}
