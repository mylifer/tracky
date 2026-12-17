//! Çalışma ritmi (haftanın günü × saat ısı haritası) ve proje parçalanma maliyeti.
//!
//! Mevcut çalışma bloklarından ([`crate::blocks::WorkBlock`]) iki içgörü çıkarır:
//! 1. **Ritim ısı haritası (7×24):** günün hangi saatlerinde en kesintisiz (derin) çalışma
//!    blokları çıktığı ve hangi saatlerde bağlam değişiminin yoğunlaştığı.
//! 2. **Parçalanma maliyeti:** aynı toplam süreyi alan iki projeden hangisinin uzun, temiz
//!    bloklarda, hangisinin kısa ve sık bölünen parçalarda geçtiği.

use std::collections::HashMap;

use chrono::{DateTime, Datelike, Duration, Local, Timelike, Utc};
use serde::Serialize;

use crate::blocks::{Activity, WorkBlock, analyze};
use crate::classify::Classifier;
use crate::model::Session;

/// Bu süreden uzun ve bağlam değişimi düşük bloklar "derin çalışma" sayılır.
const DEEP_BLOCK_SECS: i64 = 25 * 60;
/// Derin çalışma için saat başına en çok bağlam değişimi.
const DEEP_MAX_SWITCHES_PER_HOUR: f64 = 12.0;

/// Haftanın bir günü (0 = Pazartesi .. 6 = Pazar) ve bir saat dilimi (0..23).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RhythmCell {
    pub weekday: u8,
    pub hour: u8,
    pub active_seconds: i64,
    pub deep_seconds: i64,
    pub switches: u32,
}

/// Bir projenin parçalanma profili.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFragmentation {
    pub project_id: String,
    pub total_seconds: i64,
    pub block_count: u32,
    pub avg_block_seconds: i64,
    pub switches_per_hour: f64,
    /// 0 (en temiz uzun bloklar) – 100 (çok parçalı kısa bloklar ve sık bağlam değişimi).
    pub score: u8,
    /// "Temiz bloklar" | "Dengeli" | "Parçalı"
    pub label: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RhythmReport {
    /// Yalnızca verisi olan (gün, saat) hücreleri.
    pub cells: Vec<RhythmCell>,
    /// En yüksek kesintisiz derin çalışma süresine sahip en çok 3 saat (0..23, sıralı).
    pub peak_hours: Vec<u8>,
    /// Toplam aktif süre (saniye) ve bunun derin çalışma oranı (0.0–1.0).
    pub total_seconds: i64,
    pub deep_seconds: i64,
    /// Projeler, parçalanma skoruna göre (en parçalı üstte).
    pub projects: Vec<ProjectFragmentation>,
}

/// `[from, to)` aralığındaki oturumlardan çalışma ritmi ve parçalanma raporu üretir.
pub fn build(
    sessions: &[Session],
    classifier: &Classifier,
    from: DateTime<Utc>,
    to: DateTime<Utc>,
) -> RhythmReport {
    let classified: Vec<_> = sessions
        .iter()
        .filter(|s| s.counts_as_work())
        .filter_map(|s| {
            let a = s.started_at.max(from);
            let b = s.ended_at.min(to);
            if b <= a {
                return None;
            }
            let class = classifier.classify(s);
            Some((a, b, s, class.category, class.project))
        })
        .collect();

    // Blokları `report::build` ve `project_stats::build` gibi yerel gece yarısından böl:
    // gece yarısını aşan çalışma iki güne ayrı düşsün, derin çalışma süresi tutarlı olsun.
    let mut blocks = Vec::new();
    let mut day_cursor = from;
    while day_cursor < to {
        let local_day = day_cursor.with_timezone(&Local).date_naive();
        let next_day = local_day
            .succ_opt()
            .map(crate::local_midnight_utc)
            .filter(|&t| t > day_cursor)
            .unwrap_or(to)
            .min(to);
        let items: Vec<Activity<'_>> = classified
            .iter()
            .filter_map(|(a, b, s, cat, proj)| {
                let da = (*a).max(day_cursor);
                let db = (*b).min(next_day);
                if db <= da {
                    return None;
                }
                Some(Activity {
                    start: da,
                    end: db,
                    app_id: &s.app_id,
                    app_name: &s.app_name,
                    category: cat.as_deref(),
                    project: proj.as_deref(),
                    block_start: Activity::starts_block(s, da),
                })
            })
            .collect();
        blocks.extend(analyze(&items).blocks);
        day_cursor = next_day;
    }
    from_blocks(&blocks)
}

fn is_deep(b: &WorkBlock) -> bool {
    if b.active_seconds < DEEP_BLOCK_SECS {
        return false;
    }
    let hours = b.active_seconds as f64 / 3600.0;
    (b.switches as f64 / hours) <= DEEP_MAX_SWITCHES_PER_HOUR
}

/// Çalışma bloklarından 7×24 hücreler, en verimli saatler ve proje parçalanma skorları.
pub fn from_blocks(blocks: &[WorkBlock]) -> RhythmReport {
    // (weekday 0..7, hour 0..24) -> (active_secs_f64, deep_secs_f64, switches_f64)
    let mut grid: HashMap<(u8, u8), (f64, f64, f64)> = HashMap::new();
    let mut by_hour_deep = [0.0f64; 24];
    let mut total_seconds = 0i64;
    let mut deep_seconds = 0i64;

    // project_id -> (total_secs, block_count, total_switches)
    let mut proj: HashMap<String, (i64, u32, u32)> = HashMap::new();

    for b in blocks {
        if b.active_seconds <= 0 || b.end <= b.start {
            continue;
        }
        let deep = is_deep(b);
        total_seconds += b.active_seconds;
        if deep {
            deep_seconds += b.active_seconds;
        }

        if let Some(ref pid) = b.project_id {
            let entry = proj.entry(pid.clone()).or_default();
            entry.0 += b.active_seconds;
            entry.1 += 1;
            entry.2 += b.switches;
        }

        // Bloğu yerel saat diliminde saat dilimlerine bölerek dağıt; yaz saati geri
        // alınmasında (belirsiz saat) `with_minute(0)` başarısız olmasın diye saatin kalan
        // milisaniyesi üzerinden ilerle.
        let wall_ms = (b.end - b.start).num_milliseconds().max(1) as f64;
        let mut cursor = b.start;
        while cursor < b.end {
            let local = cursor.with_timezone(&Local);
            let past_ms = i64::from(local.minute() * 60 + local.second()) * 1000
                + i64::from(local.nanosecond() / 1_000_000);
            let step_ms = (3_600_000 - past_ms).max(1);
            let slice_end = (cursor + Duration::milliseconds(step_ms)).min(b.end);
            let share = (slice_end - cursor).num_milliseconds().max(0) as f64 / wall_ms;
            let secs = b.active_seconds as f64 * share;
            let sw = f64::from(b.switches) * share;
            let wd = local.weekday().num_days_from_monday() as u8;
            let hr = local.hour() as u8;
            let cell = grid.entry((wd, hr)).or_default();
            cell.0 += secs;
            if deep {
                cell.1 += secs;
                by_hour_deep[hr as usize] += secs;
            }
            cell.2 += sw;
            cursor = slice_end;
        }
    }

    let mut cells: Vec<RhythmCell> = grid
        .into_iter()
        .filter_map(|((weekday, hour), (a, d, sw))| {
            let active_seconds = a.round() as i64;
            if active_seconds <= 0 {
                return None;
            }
            Some(RhythmCell {
                weekday,
                hour,
                active_seconds,
                deep_seconds: d.round() as i64,
                switches: sw.round() as u32,
            })
        })
        .collect();
    cells.sort_by_key(|c| (c.weekday, c.hour));

    // En yüksek derin çalışma süresine sahip en çok 3 saat.
    let mut ranked_hours: Vec<(u8, i64)> = by_hour_deep
        .iter()
        .enumerate()
        .map(|(h, &s)| (h as u8, s.round() as i64))
        .filter(|(_, s)| *s > 0)
        .collect();
    ranked_hours.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    let mut peak_hours: Vec<u8> = ranked_hours.into_iter().take(3).map(|(h, _)| h).collect();
    peak_hours.sort_unstable();

    let mut projects: Vec<ProjectFragmentation> = proj
        .into_iter()
        .filter(|(_, (secs, _, _))| *secs >= 15 * 60)
        .map(|(project_id, (total, count, switches))| {
            let avg = total / i64::from(count.max(1));
            let hours = (total as f64 / 3600.0).max(0.01);
            let sw_hr = switches as f64 / hours;
            // Ortalama blok kısalığı (%65 ağırlık: 60+ dk = 0, 10 dk = 100) +
            // saat başına bağlam değişimi (%35 ağırlık: 4/sa = 0, 30+/sa = 100).
            let short_pen = ((3600.0 - avg as f64).clamp(0.0, 3000.0) / 3000.0) * 65.0;
            let switch_pen = ((sw_hr - 4.0).clamp(0.0, 26.0) / 26.0) * 35.0;
            let score = (short_pen + switch_pen).round().clamp(0.0, 100.0) as u8;
            let label = if score < 35 {
                "Temiz bloklar"
            } else if score < 65 {
                "Dengeli"
            } else {
                "Parçalı"
            }
            .to_string();
            ProjectFragmentation {
                project_id,
                total_seconds: total,
                block_count: count,
                avg_block_seconds: avg,
                switches_per_hour: (sw_hr * 10.0).round() / 10.0,
                score,
                label,
            }
        })
        .collect();
    projects.sort_by(|a, b| {
        b.score
            .cmp(&a.score)
            .then(b.total_seconds.cmp(&a.total_seconds))
    });

    RhythmReport {
        cells,
        peak_hours,
        total_seconds,
        deep_seconds,
        projects,
    }
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;

    use super::*;

    fn block(start_h: u32, mins: i64, switches: u32, project: Option<&str>) -> WorkBlock {
        let start = Utc.with_ymd_and_hms(2026, 10, 5, start_h, 0, 0).unwrap();
        let end = start + Duration::minutes(mins);
        WorkBlock {
            start,
            end,
            active_seconds: mins * 60,
            category_id: None,
            project_id: project.map(String::from),
            switches,
            top_apps: Vec::new(),
            devices: Vec::new(),
            sent: None,
        }
    }

    #[test]
    fn clean_long_blocks_score_lower_fragmentation_than_short_choppy_blocks() {
        let blocks = vec![
            // Proje A: 2 tane 60 dakikalık temiz blok
            block(9, 60, 3, Some("clean")),
            block(10, 60, 2, Some("clean")),
            // Proje B: 6 tane 10 dakikalık çok bölen blok
            block(14, 10, 8, Some("choppy")),
            block(14, 10, 7, Some("choppy")),
            block(15, 10, 9, Some("choppy")),
            block(15, 10, 8, Some("choppy")),
            block(16, 10, 6, Some("choppy")),
            block(16, 10, 7, Some("choppy")),
        ];
        let r = from_blocks(&blocks);
        assert_eq!(r.projects.len(), 2);
        assert_eq!(r.projects[0].project_id, "choppy");
        assert_eq!(r.projects[1].project_id, "clean");
        assert!(r.projects[0].score > r.projects[1].score + 40);
        assert_eq!(r.projects[0].label, "Parçalı");
        assert_eq!(r.projects[1].label, "Temiz bloklar");
    }
}
