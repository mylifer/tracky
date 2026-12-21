//! Zaman çizelgesi: ayarlar (firmaların çizelgeleri), toplantı atamaları, günün satırları
//! (kaydedilmiş satırlar ve takipten gelen canlı öneriler) ve satırların düzenlenmesi.
//!
//! Canlı öneri ilk kez düzenlenince, birleştirilince, gizlenince ya da aktarılınca kaydedilir;
//! kaydedilen satır kapsadığı takip aralıklarını saklar ve bu aralıklar yeniden önerilmez
//! ([`crate::timesheet::propose`]).

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, NaiveDate, NaiveTime, Utc};
use rusqlite::{OptionalExtension, params};
use serde::Deserialize;
use uuid::Uuid;

use super::{Result, Store, StoreError, from_ms, ms};
use crate::attendance::{self, Attendance};
use crate::classify::{Classifier, TagKind};
use crate::meeting_suggest::{MeetingSuggester, ProjectInfo, SuggestInput};
use crate::timesheet::{
    self, EntryKind, Interval, Meeting, MeetingProject, Piece, ProjectMapping, Timesheet,
    TimesheetConfig, TimesheetEntry,
};

/// Toplantı önerilerinde projelerin kullanımına bakılan dönem (gün; zaman çizelgesi kayıtları).
const SUGGEST_USAGE_DAYS: u64 = 90;

/// Zaman çizelgesi ayarları.
const TIMESHEET_KEY: &str = "timesheet";
/// Takvim toplantı serilerinin elle verilen projesi (UID → proje; `null`: yoksay).
const MEETING_ASSIGNMENTS_KEY: &str = "meeting_assignments";
/// Gözden geçirilip kapatılan günler (YYYY-MM-DD).
const CLOSED_DAYS_KEY: &str = "closed_days";

/// (Projesi belli toplantılar ve projeleri, hiçbir projeye düşmeyen toplantılar).
pub type SplitMeetings = (Vec<(Meeting, String)>, Vec<Meeting>);

/// Önceki sürümün tek zaman çizelgesinin taşındığı çizelgenin kimliği (her cihazda aynı).
pub fn first_timesheet_id() -> String {
    crate::classify::default_id("timesheet:first")
}

/// Kaydedilmiş zaman çizelgesi satırı.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedEntry {
    pub id: String,
    #[serde(flatten)]
    pub entry: TimesheetEntry,
    /// Excel'e ya da Sheets'e aktarıldığı an; doluysa kayıt değiştirilemez.
    pub exported_at: Option<DateTime<Utc>>,
    /// Aktarıldığı zaman çizelgesi.
    pub timesheet_id: Option<String>,
    /// Gizlendi (silindi): gösterilmez, aktarılmaz; aralıkları yeniden önerilmez.
    pub dismissed: bool,
    /// Aktarılmış satırın dosyaya yazıldığı danışman adı (bilinmiyorsa çizelgeninki geçerli).
    pub consultant: Option<String>,
}

/// Günün bir zaman çizelgesindeki satırı: kaydedilmiş ya da takipten gelen (canlı) öneri.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DayRow {
    /// Kaydedilmiş satırın kimliği; canlı öneride `None`.
    pub id: Option<String>,
    /// Sayfadaki kararlı anahtar: canlı öneri kaydedilince de aynı kalır.
    pub key: String,
    pub exported: bool,
    /// Kaydedildikten sonra işin bir kısmı raporda başka projeye (ya da projesize) alındıysa
    /// projede kalan gerçek süre (saat); satır güncellenmeden aktarılmaz.
    pub stale: Option<f64>,
    /// İşin sürdüğü sayılan son an (unix ms, [`TimesheetEntry::open_until`]): o zamana kadar
    /// satır gönderilmez.
    pub open_until: i64,
    #[serde(flatten)]
    pub entry: TimesheetEntry,
}

/// Günün bir zaman çizelgesindeki satırları, başlangıca göre.
#[derive(Debug, Clone, PartialEq)]
pub struct DayRows {
    pub rows: Vec<DayRow>,
    /// Gizlenen satır sayısı.
    pub hidden: usize,
    /// Gizlenen satırların gerçek süresi (saat).
    pub hidden_hours: f64,
}

/// Günün zaman çizelgesine giren süresi ([`Store::timesheet_pieces`]).
#[derive(Debug, Clone, Default)]
pub struct TimesheetPieces {
    pub pieces: Vec<Piece>,
    /// Gün planının uygulandığı bir gün mü (`from >= plan_since()`).
    pub is_plan_day: bool,
    /// Toplantısı yapılmamış sayılan (çizelgeden silinmiş) satırlar.
    skipped: HashSet<String>,
}

impl TimesheetPieces {
    /// Toplantısı yapılmamış sayılan (çizelgeden silinmiş) satırların kimlikleri.
    pub fn skipped(&self) -> &HashSet<String> {
        &self.skipped
    }
}

impl std::ops::Deref for TimesheetPieces {
    type Target = [Piece];

    fn deref(&self) -> &[Piece] {
        &self.pieces
    }
}

/// Satır toplantının satırı mı: aralıkları toplantının içinde ya da (aralıkları bilinmeyen eski
/// satırda) aynı gün ve saatte başlıyor; türü aynı.
fn meeting_row(m: &Meeting, e: &TimesheetEntry) -> bool {
    let kind = if m.online {
        EntryKind::Online
    } else {
        EntryKind::F2F
    };
    if e.kind != kind {
        return false;
    }
    let spans = e.spans();
    if e.coverage.is_some() {
        return !spans.is_empty() && spans.iter().all(|&(a, b)| m.start <= a && b <= m.end);
    }
    let start = m.start.with_timezone(&chrono::Local);
    e.date == start.date_naive()
        && e.start.format("%H:%M").to_string() == start.format("%H:%M").to_string()
}

/// Zaman çizelgesi hesabının ortak girdileri: birkaç gün boyunca bir kez okunur.
pub struct TimesheetContext {
    pub config: TimesheetConfig,
    classifier: Classifier,
    names: HashMap<String, String>,
    assigned: HashMap<String, Option<String>>,
    hints: timesheet::RowHints,
}

impl TimesheetContext {
    /// Kaydedilmiş satırlar düşülmeden önerilenler (açıklamanın otomatik gelip gelmediğini
    /// anlamak için).
    pub fn proposals(&self, sheet: &Timesheet, pieces: &[Piece]) -> Vec<TimesheetEntry> {
        timesheet::propose_with(pieces, &self.names, sheet, &HashMap::new(), &self.hints)
    }

    pub fn classifier(&self) -> &Classifier {
        &self.classifier
    }

    pub fn project_name(&self, id: &str) -> Option<&str> {
        self.names.get(id).map(String::as_str)
    }
}

fn parse_kind(s: &str) -> Option<EntryKind> {
    match s {
        "Working" => Some(EntryKind::Working),
        "Online" => Some(EntryKind::Online),
        "F2F" => Some(EntryKind::F2F),
        _ => None,
    }
}

/// Satırın sayfadaki anahtarı: takipten gelen satırda proje ve ilk aralığın başı (kaydedilince
/// değişmez), diğerlerinde kimliği.
/// Çizelgenin bir günü raporlarda: gün çizelgeye gönderildiyse (aktarılmış satırı varsa)
/// yalnızca gönderilen satırlar, gönderilmediyse hepsi. Gönderilmiş geçmiş günün saati sonradan
/// takipte beliren artıklarla (ör. eşitlenen oturum, yeni kural) değişmez; artık satırlar
/// çizelgede bekler, gönderilince sayılır.
fn sent_day(rows: Vec<DayRow>) -> impl Iterator<Item = DayRow> {
    let sent = rows.iter().any(|r| r.exported);
    rows.into_iter().filter(move |r| !sent || r.exported)
}

fn row_key(id: Option<&str>, e: &TimesheetEntry) -> String {
    match e.coverage.as_deref().and_then(<[_]>::first) {
        Some([start, _]) => format!("{}@{start}", e.project_id),
        None => id.unwrap_or_default().to_string(),
    }
}

/// `s`'den önce gelen, aynı projenin gizlenmemiş satırlarının aralıkları (`all`: günün satırları).
/// İki bilgisayarda eşitlenmeden kaydedilen satırlar aynı işi kapsayabilir: sonra gelende bu süre
/// takipte değişmiş sayılır (gönderilmez, güncellenince düşülür). Önce gelen: gönderilmiş (önce
/// gönderilen), sonra kimliğe göre. Sıra iki bilgisayarda aynı olan alanlardan: ikisi de aynı
/// satırı işaretler.
fn taken(all: &[SavedEntry], s: &SavedEntry) -> Vec<Interval> {
    let rank = |x: &SavedEntry| (x.exported_at.is_none(), x.exported_at, x.id.clone());
    all.iter()
        .filter(|x| {
            x.id != s.id
                && !x.dismissed
                && x.entry.project_id == s.entry.project_id
                && rank(x) < rank(s)
        })
        .flat_map(|x| x.entry.spans())
        .collect()
}

fn overlaps(a: &[Interval], b: &[Interval]) -> bool {
    a.iter()
        .any(|&(x, y)| b.iter().any(|&(c, d)| x < d && c < y))
}

/// Önceki sürümün ayarı: tek dosya, bütün projeler.
#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct LegacyConfig {
    company: String,
    consultant: String,
    file_path: Option<String>,
    sheet_url: Option<String>,
    sheet_link: Option<String>,
    sheet_token: String,
    default_party: String,
    projects: Vec<ProjectMapping>,
    meeting_apps: Option<Vec<String>>,
    day_hours: Option<f64>,
}

const COLUMNS: &str = "id, date, start, hours, kind, details, party, project_id, division,
    exported_at, actual_hours, coverage, timesheet_id, dismissed_at, consultant";

/// Satırın değiştiğini işaretler (eşitlemede gönderilsin): şimdiki an (ms), aynı milisaniyede
/// ikinci değişiklik de öncekinden yeni sayılsın diye en az bir fazlası.
const TOUCH: &str = "updated_at = MAX(updated_at + 1,
    CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))";

/// Satırın durumunun (aktarım, gizlenme, silinme, danışman) değiştiğini işaretler: eşitlemede
/// durum içerikten ayrı birleşir ([`crate::sync`]). `TOUCH` ile birlikte kullanılır.
const STATE: &str = "state_at = MAX(COALESCE(state_at, 0) + 1,
    CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))";

/// Takipten gelen satırın kimliği işinden türetilir (proje ve ilk aralığın başı): aynı öneri
/// iki bilgisayarda kaydedilirse tek satır olur. Elle eklenen satırınki rastgele.
fn new_entry_id(e: &TimesheetEntry) -> String {
    match e.coverage.as_deref().and_then(<[_]>::first) {
        Some(_) => Uuid::new_v5(
            &Uuid::NAMESPACE_URL,
            format!("kum:timesheet:{}", row_key(None, e)).as_bytes(),
        )
        .to_string(),
        None => Uuid::new_v4().to_string(),
    }
}

impl Store {
    /// Kapatılan günler, sıralı.
    pub fn closed_days(&self) -> Result<Vec<String>> {
        Ok(self
            .setting::<Vec<String>>(CLOSED_DAYS_KEY)?
            .unwrap_or_default())
    }

    /// Günü kapatıldı işaretler (`false`: yeniden açar).
    pub fn set_day_closed(&self, date: &str, closed: bool) -> Result<()> {
        let mut days = self.closed_days()?;
        days.retain(|d| d != date);
        if closed {
            days.push(date.to_string());
            days.sort_unstable();
        }
        self.save_setting(CLOSED_DAYS_KEY, &days)
    }

    pub fn timesheet_config(&self) -> Result<TimesheetConfig> {
        Ok(self.setting(TIMESHEET_KEY)?.unwrap_or_default())
    }

    /// Ayarları kaydeder; bir proje yalnızca bir çizelgede kalır ([`TimesheetConfig::normalize`]).
    pub fn save_timesheet_config(&self, config: &TimesheetConfig) -> Result<()> {
        let mut config = config.clone();
        config.normalize();
        self.save_setting(TIMESHEET_KEY, &config)
    }

    /// Önceki sürümün tek zaman çizelgesini firmaya özel çizelgeye taşır (bir kez, açılışta).
    /// Çizelgeye eşlemesi olan (silinmemiş) projeler ve adı ya da müşterisinin adı firmayla
    /// aynı olan projeler girer; eşlemelerin birimleri çizelgenin birimleri olur. Aktarılmış
    /// satırlar bu çizelgeye aktarılmış sayılır. Birim seçilirken satırın projesi silinmiş bir
    /// birim projesine dönmüşse ve çizelgenin tek projesi varsa satır o projeye bağlanır;
    /// yoksa aynı iş yeni önerilerde ikinci kez gelirdi.
    pub(super) fn migrate_timesheets(&self) -> Result<()> {
        let Some(raw) = self.setting::<serde_json::Value>(TIMESHEET_KEY)? else {
            return Ok(());
        };
        if raw.get("timesheets").is_some() {
            return Ok(());
        }
        let old: LegacyConfig = serde_json::from_value(raw)?;
        let defaults = TimesheetConfig::default();
        let mut config = TimesheetConfig {
            timesheets: Vec::new(),
            sheet_token: old.sheet_token,
            meeting_apps: old.meeting_apps.unwrap_or(defaults.meeting_apps),
            day_hours: old.day_hours.unwrap_or(defaults.day_hours),
        };
        let company = old.company.trim().to_string();
        let used = old.file_path.is_some()
            || old.sheet_url.is_some()
            || !company.is_empty()
            || !old.projects.is_empty();
        let tx = self.savepoint()?;
        if used {
            let projects: Vec<crate::classify::Tag> = self
                .tags()?
                .into_iter()
                .filter(|t| t.kind == TagKind::Project)
                .collect();
            let exists = |id: &str| projects.iter().any(|t| t.id == id);
            let clients: HashMap<String, String> = self
                .clients()?
                .into_iter()
                .map(|c| (c.id, c.name))
                .collect();
            let project_clients = self.project_clients()?;
            let mut sheet = Timesheet {
                id: first_timesheet_id(),
                company: old.company,
                consultant: old.consultant,
                file_path: old.file_path,
                sheet_url: old.sheet_url,
                sheet_link: old.sheet_link,
                default_party: old.default_party,
                projects: Vec::new(),
                divisions: Vec::new(),
                parties: Vec::new(),
                column_map: None,
            };
            for m in old.projects {
                sheet.divisions.push(m.division.trim().to_string());
                if exists(&m.project_id) {
                    sheet.projects.push(m);
                }
            }
            // Birimi satırda seçilen tek projeyle çalışılıyordu (örn. "Togg" projesi).
            if !company.is_empty() {
                for t in &projects {
                    let client = project_clients
                        .get(&t.id)
                        .and_then(|c| clients.get(c))
                        .map(|c| c.trim());
                    let named = t.name.trim().eq_ignore_ascii_case(&company)
                        || client.is_some_and(|c| c.eq_ignore_ascii_case(&company));
                    if named && !sheet.includes(&t.id) {
                        sheet.projects.push(ProjectMapping {
                            project_id: t.id.clone(),
                            division: String::new(),
                            party: None,
                            default_details: None,
                        });
                    }
                }
            }
            self.conn.execute(
                &format!(
                    "UPDATE timesheet_entries SET timesheet_id = ?1, {TOUCH}, {STATE}
                     WHERE exported_at IS NOT NULL AND timesheet_id IS NULL"
                ),
                [&sheet.id],
            )?;
            if let [only] = &sheet.projects[..] {
                let orphans: Vec<(String, String)> = self
                    .query_entries("1 = 1", [])?
                    .into_iter()
                    .filter(|s| !exists(&s.entry.project_id))
                    .map(|s| (s.id, s.entry.division))
                    .collect();
                for (id, division) in orphans {
                    let known = sheet
                        .divisions
                        .iter()
                        .any(|d| d.eq_ignore_ascii_case(division.trim()));
                    if known {
                        self.conn.execute(
                            &format!(
                                "UPDATE timesheet_entries SET project_id = ?2, {TOUCH}
                                 WHERE id = ?1"
                            ),
                            params![id, only.project_id],
                        )?;
                    }
                }
            }
            config.timesheets.push(sheet);
        }
        self.save_timesheet_config(&config)?;
        tx.commit()
    }

    /// Toplantı serilerinin elle verilen projeleri (UID → proje; `None`: yoksayıldı).
    pub fn meeting_assignments(&self) -> Result<HashMap<String, Option<String>>> {
        Ok(self.setting(MEETING_ASSIGNMENTS_KEY)?.unwrap_or_default())
    }

    /// Toplantı serisini projeye atar (`None`: zaman çizelgesine alma).
    pub fn assign_meeting(&self, uid: &str, project: Option<&str>) -> Result<()> {
        let mut all = self.meeting_assignments()?;
        all.insert(uid.to_string(), project.map(str::to_string));
        self.save_setting(MEETING_ASSIGNMENTS_KEY, &all)
    }

    /// Yoksayılan toplantıları geri getirir; sayısını döndürür.
    pub fn restore_ignored_meetings(&self) -> Result<usize> {
        let mut all = self.meeting_assignments()?;
        let before = all.len();
        all.retain(|_, p| p.is_some());
        self.save_setting(MEETING_ASSIGNMENTS_KEY, &all)?;
        Ok(before - all.len())
    }

    /// Toplantıları projesine göre ayırır: (projesi belli olanlar, hiçbir projeye düşmeyenler).
    pub fn classify_meetings(&self, meetings: &[Meeting]) -> Result<SplitMeetings> {
        let classifier = Classifier::new(&self.tags()?, &self.rules()?);
        let assigned = self.meeting_assignments()?;
        let (mut known, mut unassigned) = (Vec::new(), Vec::new());
        for m in meetings {
            match timesheet::meeting_project(m, &classifier, &assigned) {
                MeetingProject::Project(p) => known.push((m.clone(), p)),
                MeetingProject::Unassigned => unassigned.push(m.clone()),
                MeetingProject::Ignored => {}
            }
        }
        Ok((known, unassigned))
    }

    /// Toplantı → proje öneri modeli ([`crate::meeting_suggest`]). `series` takvimdeki her
    /// seriden bir örnektir ([`crate::calendar::Calendar::series`]); projesi belli olanlar
    /// (elle atanan ya da kurala uyan) geçmiş olur. Müşterinin projeleri arasında son
    /// [`SUGGEST_USAGE_DAYS`] günün zaman çizelgesi saatlerine göre seçilir.
    pub fn meeting_suggester(&self, series: &[Meeting]) -> Result<MeetingSuggester> {
        let tags = self.tags()?;
        let rules = self.rules()?;
        let classifier = Classifier::new(&tags, &rules);
        let assigned = self.meeting_assignments()?;
        let history: Vec<(Meeting, String)> = series
            .iter()
            .filter_map(
                |m| match timesheet::meeting_project(m, &classifier, &assigned) {
                    MeetingProject::Project(p) => Some((m.clone(), p)),
                    _ => None,
                },
            )
            .collect();
        let client_names: HashMap<String, String> = self
            .clients()?
            .into_iter()
            .map(|c| (c.id, c.name))
            .collect();
        let project_clients = self.project_clients()?;
        let archived = self.archived_projects()?;
        let projects: Vec<ProjectInfo> = tags
            .into_iter()
            .filter(|t| t.kind == TagKind::Project)
            .map(|t| ProjectInfo {
                client: project_clients
                    .get(&t.id)
                    .and_then(|c| client_names.get(c))
                    .cloned(),
                archived: archived.contains(&t.id),
                id: t.id,
                name: t.name,
            })
            .collect();
        let today = chrono::Local::now().date_naive();
        let mut usage: HashMap<String, f64> = HashMap::new();
        for e in self.timesheet_entries(today - chrono::Days::new(SUGGEST_USAGE_DAYS), today)? {
            *usage.entry(e.entry.project_id).or_default() += e.entry.hours;
        }
        Ok(MeetingSuggester::new(&SuggestInput {
            projects: &projects,
            history: &history,
            all: series,
            rules: &rules,
            usage: &usage,
        }))
    }

    /// Zaman çizelgesi hesabının ortak girdileri (ayarlar, sınıflandırma, toplantı atamaları,
    /// birim/taraf öğrenme geçmişi).
    pub fn timesheet_context(&self) -> Result<TimesheetContext> {
        let tags = self.tags()?;
        let mut own_domains = HashSet::new();
        if let Ok(Some(serde_json::Value::Array(sources))) =
            self.setting::<serde_json::Value>("calendar_sources")
        {
            for src in sources {
                if let Some(email) = src.get("email").and_then(|v| v.as_str())
                    && let Some(d) = crate::meeting_suggest::domain_of(email)
                    && !crate::meeting_suggest::is_public_domain(&d)
                {
                    own_domains.insert(d);
                }
            }
        }
        let history = self.historical_timesheet_rows()?;
        Ok(TimesheetContext {
            classifier: Classifier::new(&tags, &self.rules()?),
            names: tags
                .into_iter()
                .filter(|t| t.kind == TagKind::Project)
                .map(|t| (t.id, t.name))
                .collect(),
            config: self.timesheet_config()?,
            assigned: self.meeting_assignments()?,
            hints: timesheet::RowHints {
                own_domains,
                own_teams_tenant: None,
                history,
            },
        })
    }

    fn historical_timesheet_rows(&self) -> Result<Vec<timesheet::HistoricalRow>> {
        let mut stmt = self.conn.prepare(
            "SELECT date, exported_at IS NOT NULL, project_id, kind, details, party, division
             FROM timesheet_entries
             WHERE deleted_at IS NULL AND dismissed_at IS NULL AND TRIM(details) != ''
             ORDER BY date DESC, start DESC
             LIMIT 2000",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, bool>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
            ))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (date, exported, project_id, kind, details, party, division) = row?;
            if let (Ok(date), Some(kind)) = (
                NaiveDate::parse_from_str(&date, "%Y-%m-%d"),
                parse_kind(&kind),
            ) {
                out.push(timesheet::HistoricalRow {
                    date,
                    exported,
                    project_id,
                    kind,
                    details,
                    party,
                    division,
                });
            }
        }
        Ok(out)
    }

    /// Toplantıların katılımı ([`crate::attendance`]; aynı sırayla): görüşmeler, o sıradaki iş ve
    /// görüşme pencereleri, kullanıcının cevapları ve bilgisayarların görüşmeleri kaydedip
    /// kaydetmediğiyle.
    pub fn meeting_attendance(
        &self,
        config: &TimesheetConfig,
        meetings: &[Meeting],
    ) -> Result<Vec<Attendance>> {
        let (Some(from), Some(to)) = (
            meetings.iter().map(|m| m.start).min(),
            meetings.iter().map(|m| m.end).max(),
        ) else {
            return Ok(Vec::new());
        };
        let to = to + attendance::MAX_OVERRUN;
        let calls: Vec<Interval> = self
            .calls_between(from, to)?
            .into_iter()
            .map(|c| (c.started_at, c.ended_at))
            .collect();
        let (mut work, mut windows) = (Vec::new(), Vec::new());
        for s in self.merged_sessions_between(from, to)? {
            let span = (s.started_at, s.ended_at);
            if timesheet::kind_of(&s, config) == EntryKind::Online {
                windows.push((span, s.title));
            } else {
                work.push(span);
            }
        }
        let mut monitored = HashMap::new();
        for m in meetings {
            monitored.insert(attendance::key(m), self.calls_monitored(m.start, m.end)?);
        }
        let answers = self.meeting_answers()?;
        Ok(attendance::assess(
            meetings,
            &attendance::Evidence {
                calls: &calls,
                work: &work,
                windows: &windows,
                answers: &answers,
                monitored: &|m| monitored.get(&attendance::key(m)).copied().unwrap_or(false),
                now: Utc::now(),
            },
        ))
    }

    /// `from`–`to` (yerel gün) arasında zaman çizelgesine giren süre: projesi belli takvim
    /// toplantıları ve oturumlar ([`timesheet::pieces`]); oturumların parçası, bloğu zaman
    /// çizelgesine gönderildiyse gönderilmiştir ([`Self::timesheet_sent`]). Çizelgeden silinmiş satırı olan
    /// toplantı yapılmamış sayılır: süresi çakışan başka toplantıya ya da o saatteki işe kalır.
    pub fn timesheet_pieces(
        &self,
        ctx: &TimesheetContext,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
        meetings: &[Meeting],
    ) -> Result<TimesheetPieces> {
        // Gün planının uygulandığı günlerde satırlar yalnızca onaylı plan bloklarıdır: her blok
        // bir satır; takvim toplantısı ancak onaylanıp blok olunca girer (docs/gun-plani.md).
        if from >= super::plan_since() {
            let blocks: Vec<(timesheet::Interval, String, String)> = self
                .plan_between_non_overlapping(from, to)?
                .into_iter()
                .filter_map(|b| {
                    let project = b.project_id.filter(|p| p != crate::classify::NO_PROJECT)?;
                    Some(((b.start.max(from), b.end.min(to)), project, b.note))
                })
                .collect();
            let sessions = self.merged_sessions_between(from, to)?;
            // Yoksayılan ya da "Katılmadım" denen toplantılar plan bloğunun türünü Online yapmasın.
            let att = self.meeting_attendance(&ctx.config, meetings)?;
            let active_meetings: Vec<(Meeting, String)> = meetings
                .iter()
                .filter(|m| {
                    timesheet::meeting_project(m, &ctx.classifier, &ctx.assigned)
                        != MeetingProject::Ignored
                })
                .map(|m| (m.clone(), String::new()))
                .collect();
            let active_meetings: Vec<Meeting> = attendance::apply(active_meetings, &att)
                .into_iter()
                .map(|(m, _)| m)
                .collect();
            return Ok(TimesheetPieces {
                pieces: timesheet::plan_pieces(&blocks, &sessions, &active_meetings),
                is_plan_day: true,
                skipped: HashSet::new(),
            });
        }
        let day = |t: DateTime<Utc>| t.with_timezone(&chrono::Local).date_naive();
        let (dismissed, kept): (Vec<SavedEntry>, Vec<SavedEntry>) = self
            .saved_rows(day(from), day(to))?
            .into_iter()
            .filter(|s| s.entry.kind != EntryKind::Working)
            .partition(|s| s.dismissed);
        let mut skipped = HashSet::new();
        // Önce katılım/gerçek süre uygulanır: uzayan toplantının silinen satırı da gerçek
        // aralığıyla eşleşsin ve saatindeki iş/toplantıyı serbest bıraksın.
        let att = self.meeting_attendance(&ctx.config, meetings)?;
        let known: Vec<(Meeting, String)> = attendance::apply(
            meetings
                .iter()
                .filter_map(|m| {
                    match timesheet::meeting_project(m, &ctx.classifier, &ctx.assigned) {
                        MeetingProject::Project(p) => Some((m.clone(), p)),
                        _ => None,
                    }
                })
                .collect(),
            &att,
        )
        .into_iter()
        .filter(|(m, p)| {
            let of_meeting = |s: &&SavedEntry| s.entry.project_id == *p && meeting_row(m, &s.entry);
            if kept.iter().any(|s| of_meeting(&s)) {
                return true;
            }
            let rows: Vec<&SavedEntry> = dismissed.iter().filter(of_meeting).collect();
            skipped.extend(rows.iter().map(|s| s.id.clone()));
            rows.is_empty()
        })
        .collect();
        // Projesi olmayan (yoksayılmamış) toplantı da katılındıysa saatindeki bloğun adıdır.
        let open: Vec<(Meeting, String)> = meetings
            .iter()
            .filter(|m| {
                timesheet::meeting_project(m, &ctx.classifier, &ctx.assigned)
                    == MeetingProject::Unassigned
            })
            .map(|m| (m.clone(), String::new()))
            .collect();
        let held: Vec<Meeting> = known
            .iter()
            .chain(&attendance::apply(open, &att))
            .map(|(m, _)| m.clone())
            .collect();
        let sessions = self.merged_sessions_between(from, to)?;
        let sent = self.timesheet_sent(from, to)?;
        let pieces = timesheet::pieces_with(
            &sessions,
            &known,
            &held,
            &ctx.classifier,
            &ctx.config,
            (from, to),
            &sent,
        );
        Ok(TimesheetPieces {
            pieces,
            is_plan_day: false,
            skipped,
        })
    }

    /// Günün `sheet` çizelgesindeki satırları: kaydedilmiş satırlar (aktarılmışsa bu çizelgeye
    /// aktarılanlar, değilse çizelgenin projelerininkiler) ve kaydedilmiş satırların aralıkları
    /// düşülmüş canlı öneriler. `pieces` günün parçalarıdır ([`Self::timesheet_pieces`]).
    pub fn timesheet_day(
        &self,
        ctx: &TimesheetContext,
        sheet: &Timesheet,
        date: NaiveDate,
        pieces: &TimesheetPieces,
    ) -> Result<DayRows> {
        let saved = self.saved_rows(date, date)?;
        Ok(Self::timesheet_day_with_saved(ctx, sheet, saved, pieces))
    }

    fn timesheet_day_with_saved(
        ctx: &TimesheetContext,
        sheet: &Timesheet,
        mut saved: Vec<SavedEntry>,
        pieces: &TimesheetPieces,
    ) -> DayRows {
        // İki cihazda eşitleme sırası farklı olsa bile aynı `base_key` çakışmasında hangi
        // satırın kimliğini alacağı deterministik olsun (`taken` sıralamasıyla aynı).
        saved.sort_by(|a, b| {
            a.exported_at
                .is_none()
                .cmp(&b.exported_at.is_none())
                .then(a.exported_at.cmp(&b.exported_at))
                .then(a.id.cmp(&b.id))
        });
        let mut covered: HashMap<String, Vec<Vec<Interval>>> = HashMap::new();
        let mut legacy = Vec::new();
        // Yapılmamış sayılan toplantının silinmiş satırı başka işi kapsamaz.
        for s in saved.iter().filter(|s| !pieces.skipped.contains(&s.id)) {
            match &s.entry.coverage {
                Some(_) => covered
                    .entry(s.entry.project_id.clone())
                    .or_default()
                    .push(s.entry.spans()),
                None if sheet.includes(&s.entry.project_id) => legacy.push(s.entry.clone()),
                None => {}
            }
        }
        // Plan günlerinde onaylı her plan bloğu tek bir çizelge satırıdır (docs/gun-plani.md, kural 6):
        // bloğun bir kısmı daha önce kaydedilmiş bir satırca kapsanıyorsa, aynı bloğu genişletmek
        // (veya başını geri çekmek) artan kısım için ikinci bir canlı satır üretmez.
        // Ayrı, bitişik (örtüşmeyen) plan blokları kendi satırını üretmeye devam eder.
        if pieces.is_plan_day {
            for p in &pieces.pieces {
                let Some(rows) = covered.get_mut(&p.project) else {
                    continue;
                };
                let span = [(p.start, p.end)];
                if rows.iter().any(|r| overlaps(&span, r)) {
                    rows.push(vec![(p.start, p.end)]);
                }
            }
        }
        let live = timesheet::without_legacy(
            &timesheet::propose_with(pieces, &ctx.names, sheet, &covered, &ctx.hints),
            &legacy,
        );
        let mut rows = Vec::new();
        let mut hidden = 0;
        let mut hidden_hours = 0.0;
        let all = saved.clone();
        let mut used_keys: HashSet<String> = HashSet::new();
        for s in saved {
            let routed = match (&s.exported_at, &s.timesheet_id) {
                (Some(_), Some(t)) => *t == sheet.id,
                _ => sheet.includes(&s.entry.project_id),
            };
            if !routed {
                continue;
            }
            if s.dismissed {
                hidden += 1;
                if !pieces.skipped.contains(&s.id) {
                    hidden_hours += s.entry.worked();
                }
                continue;
            }
            // Aktarılmış satır da takipte değişebilir: güncellenince dosyadaki satırı da değişir.
            let stale = timesheet::stale_hours_with(pieces, &s.entry, &taken(&all, &s));
            let base_key = row_key(Some(&s.id), &s.entry);
            let key = if used_keys.insert(base_key.clone()) {
                base_key
            } else {
                used_keys.insert(s.id.clone());
                s.id.clone()
            };
            rows.push(DayRow {
                key,
                id: Some(s.id),
                exported: s.exported_at.is_some(),
                stale,
                open_until: s.entry.open_until(false).timestamp_millis(),
                entry: s.entry,
            });
        }
        // Plan günlerindeki onaylı bloklar kendiliğinden uzamaz: bitişi geçmiş blok hemen aktarılabilir.
        let is_plan_day = pieces.is_plan_day;
        rows.extend(live.into_iter().map(|entry| {
            let base_key = row_key(None, &entry);
            let key = if used_keys.insert(base_key.clone()) {
                base_key
            } else {
                let mut n = 2usize;
                loop {
                    let candidate = format!("{base_key}#{n}");
                    if used_keys.insert(candidate.clone()) {
                        break candidate;
                    }
                    n += 1;
                }
            };
            DayRow {
                key,
                id: None,
                exported: false,
                stale: None,
                open_until: entry.open_until(!is_plan_day).timestamp_millis(),
                entry,
            }
        }));
        rows.sort_by(|a, b| {
            a.entry
                .start
                .cmp(&b.entry.start)
                .then(a.entry.division.cmp(&b.entry.division))
        });
        DayRows {
            rows,
            hidden,
            hidden_hours,
        }
    }

    /// `days` günlerinde (`day_starts`: yerel gün sınırları, `days.len() + 1` öğe) bütün zaman
    /// çizelgelerinin satırları: kaydedilmiş ve canlı, gizlenenler hariç. Bir çizelgeye
    /// gönderilmiş günde yalnızca gönderilen satırlar sayılır ([`sent_day`]). Artık olmayan bir
    /// çizelgeye aktarılmış satırlar da girer (gönderilmiş iş).
    pub fn timesheet_rows(
        &self,
        days: &[NaiveDate],
        day_starts: &[DateTime<Utc>],
        meetings: &[Meeting],
    ) -> Result<Vec<TimesheetEntry>> {
        let (Some(&first_day), Some(&last_day)) = (days.first(), days.last()) else {
            return Ok(Vec::new());
        };
        if day_starts.len() < days.len() + 1 {
            return Ok(Vec::new());
        }
        let range_from = day_starts[0];
        let range_to = day_starts[days.len()];
        let ctx = self.timesheet_context()?;
        let plan_since = super::plan_since();

        // N+1 yerine tüm aralığın kayıtları tek seferde okunur ve bellekte günlere dağıtılır.
        let mut saved_by_day: HashMap<NaiveDate, Vec<SavedEntry>> = HashMap::new();
        for s in self.saved_rows(first_day, last_day)? {
            saved_by_day.entry(s.entry.date).or_default().push(s);
        }
        let has_sheets = !ctx.config.timesheets.is_empty();
        let all_sessions = if has_sheets {
            self.merged_sessions_between(range_from, range_to)?
        } else {
            Vec::new()
        };
        let all_plan = if has_sheets && range_to > plan_since {
            self.plan_between_non_overlapping(range_from.max(plan_since), range_to)?
        } else {
            Vec::new()
        };
        let all_sent = if has_sheets && range_from < plan_since {
            self.timesheet_sent(range_from, range_to)?
        } else {
            timesheet::Sent::all()
        };

        let mut out = Vec::new();
        for (date, bounds) in days.iter().zip(day_starts.windows(2)) {
            let (from, to) = (bounds[0], bounds[1]);
            let day_saved = saved_by_day.get(date).map(Vec::as_slice).unwrap_or(&[]);

            if has_sheets {
                let todays: Vec<Meeting> = meetings
                    .iter()
                    .filter(|m| m.start < to && m.end > from)
                    .cloned()
                    .collect();
                let day_sessions: Vec<crate::Session> = all_sessions
                    .iter()
                    .filter(|s| s.started_at < to && s.ended_at > from)
                    .cloned()
                    .collect();
                let day_plan_empty =
                    from < plan_since || !all_plan.iter().any(|b| b.start < to && b.end > from);

                // Hiç kayıt, oturum, plan bloğu ve toplantı yoksa günü sıfır maliyetle atla.
                if !day_saved.is_empty()
                    || !day_sessions.is_empty()
                    || !todays.is_empty()
                    || !day_plan_empty
                {
                    let pieces = if from >= plan_since {
                        let blocks: Vec<(timesheet::Interval, String, String)> = all_plan
                            .iter()
                            .filter(|b| b.start < to && b.end > from)
                            .filter_map(|b| {
                                let project = b
                                    .project_id
                                    .as_ref()
                                    .filter(|p| p.as_str() != crate::classify::NO_PROJECT)?
                                    .clone();
                                Some(((b.start.max(from), b.end.min(to)), project, b.note.clone()))
                            })
                            .collect();
                        let att = if todays.is_empty() {
                            Vec::new()
                        } else {
                            self.meeting_attendance(&ctx.config, &todays)?
                        };
                        let active_meetings: Vec<Meeting> = attendance::apply(
                            todays
                                .iter()
                                .filter(|m| {
                                    timesheet::meeting_project(m, &ctx.classifier, &ctx.assigned)
                                        != MeetingProject::Ignored
                                })
                                .map(|m| (m.clone(), String::new()))
                                .collect(),
                            &att,
                        )
                        .into_iter()
                        .map(|(m, _)| m)
                        .collect();
                        TimesheetPieces {
                            pieces: timesheet::plan_pieces(
                                &blocks,
                                &day_sessions,
                                &active_meetings,
                            ),
                            skipped: HashSet::new(),
                            is_plan_day: true,
                        }
                    } else {
                        let (dismissed, kept): (Vec<&SavedEntry>, Vec<&SavedEntry>) = day_saved
                            .iter()
                            .filter(|s| s.entry.kind != EntryKind::Working)
                            .partition(|s| s.dismissed);
                        let mut skipped = HashSet::new();
                        let att = if todays.is_empty() {
                            Vec::new()
                        } else {
                            self.meeting_attendance(&ctx.config, &todays)?
                        };
                        let known: Vec<(Meeting, String)> = attendance::apply(
                            todays
                                .iter()
                                .filter_map(|m| {
                                    match timesheet::meeting_project(
                                        m,
                                        &ctx.classifier,
                                        &ctx.assigned,
                                    ) {
                                        MeetingProject::Project(p) => Some((m.clone(), p)),
                                        _ => None,
                                    }
                                })
                                .collect(),
                            &att,
                        )
                        .into_iter()
                        .filter(|(m, p)| {
                            let of_meeting = |s: &&SavedEntry| {
                                s.entry.project_id == *p && meeting_row(m, &s.entry)
                            };
                            if kept.iter().any(&of_meeting) {
                                return true;
                            }
                            let rows: Vec<&SavedEntry> =
                                dismissed.iter().copied().filter(of_meeting).collect();
                            skipped.extend(rows.iter().map(|s| s.id.clone()));
                            rows.is_empty()
                        })
                        .collect();
                        let open: Vec<(Meeting, String)> = todays
                            .iter()
                            .filter(|m| {
                                timesheet::meeting_project(m, &ctx.classifier, &ctx.assigned)
                                    == MeetingProject::Unassigned
                            })
                            .map(|m| (m.clone(), String::new()))
                            .collect();
                        let held: Vec<Meeting> = known
                            .iter()
                            .chain(&attendance::apply(open, &att))
                            .map(|(m, _)| m.clone())
                            .collect();
                        TimesheetPieces {
                            pieces: timesheet::pieces_with(
                                &day_sessions,
                                &known,
                                &held,
                                &ctx.classifier,
                                &ctx.config,
                                (from, to),
                                &all_sent,
                            ),
                            skipped,
                            is_plan_day: false,
                        }
                    };

                    // Bir proje iki çizelgede olabilir: aynı satır iki kez sayılmasın.
                    let mut seen = HashSet::new();
                    for sheet in &ctx.config.timesheets {
                        let day = Self::timesheet_day_with_saved(
                            &ctx,
                            sheet,
                            day_saved.to_vec(),
                            &pieces,
                        );
                        out.extend(sent_day(day.rows).filter_map(|r| {
                            let key = r.id.clone().unwrap_or_else(|| r.key.clone());
                            seen.insert(key).then_some(r.entry)
                        }));
                    }
                }
            }

            out.extend(
                day_saved
                    .iter()
                    .filter(|s| {
                        !s.dismissed
                            && s.exported_at.is_some()
                            && s.timesheet_id
                                .as_deref()
                                .is_some_and(|t| ctx.config.timesheet(t).is_none())
                    })
                    .map(|s| s.entry.clone()),
            );
        }
        Ok(out)
    }

    /// `[from, to]` tarihleri (dahil) arasındaki kaydedilmiş, gizlenmemiş satırlar (bütün
    /// çizelgeler), tarih ve saate göre.
    pub fn timesheet_entries(&self, from: NaiveDate, to: NaiveDate) -> Result<Vec<SavedEntry>> {
        let mut rows = self.saved_rows(from, to)?;
        rows.retain(|s| !s.dismissed);
        Ok(rows)
    }

    /// Kaydedilmiş satır (gizlenmiş de olabilir).
    pub fn timesheet_entry(&self, id: &str) -> Result<Option<SavedEntry>> {
        Ok(self.query_entries("id = ?1", params![id])?.pop())
    }

    /// Gizlenenler dahil bütün satırlar.
    fn saved_rows(&self, from: NaiveDate, to: NaiveDate) -> Result<Vec<SavedEntry>> {
        self.query_entries(
            "date >= ?1 AND date <= ?2",
            params![from.to_string(), to.to_string()],
        )
    }

    fn query_entries(&self, filter: &str, args: impl rusqlite::Params) -> Result<Vec<SavedEntry>> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {COLUMNS} FROM timesheet_entries WHERE deleted_at IS NULL AND ({filter})
             ORDER BY date, start"
        ))?;
        let rows = stmt.query_map(args, |r| {
            Ok((
                (
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, f64>(3)?,
                    r.get::<_, String>(4)?,
                ),
                (
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                    r.get::<_, String>(8)?,
                ),
                (
                    r.get::<_, Option<i64>>(9)?,
                    r.get::<_, Option<f64>>(10)?,
                    r.get::<_, Option<String>>(11)?,
                    r.get::<_, Option<String>>(12)?,
                    r.get::<_, Option<i64>>(13)?,
                    r.get::<_, Option<String>>(14)?,
                ),
            ))
        })?;
        rows.map(|row| {
            let (
                (id, date, start, hours, kind),
                (details, party, project_id, division),
                (exported, actual, coverage, timesheet_id, dismissed, consultant),
            ) = row?;
            let bad = |what: &str| StoreError::Invalid(format!("zaman çizelgesi {what}: {id}"));
            Ok(SavedEntry {
                entry: TimesheetEntry {
                    date: NaiveDate::parse_from_str(&date, "%Y-%m-%d")
                        .map_err(|_| bad("tarihi"))?,
                    start: NaiveTime::parse_from_str(&start, "%H:%M").map_err(|_| bad("saati"))?,
                    hours,
                    actual_hours: actual,
                    kind: parse_kind(&kind).ok_or_else(|| bad("türü"))?,
                    details,
                    party,
                    project_id,
                    division,
                    coverage: coverage
                        .map(|c| serde_json::from_str(&c))
                        .transpose()
                        .map_err(|_| bad("aralıkları"))?,
                },
                exported_at: exported.map(from_ms),
                timesheet_id,
                dismissed: dismissed.is_some(),
                consultant,
                id,
            })
        })
        .collect()
    }

    /// Satırı kaydeder. Kaydedilmiş satır güncellenir (aktarılmışsa değiştirilemez; aralıkları
    /// değişmez). Yeni satır eklenir: canlı öneri aralıklarıyla, elle eklenen satır aralıksız.
    /// Öneri ikinci kez kaydedilirse (arayüz eski listeyle) aynı satır güncellenir; aralıkları
    /// başka bir satırla kesişiyorsa reddedilir (aynı iş iki kez yazılmasın).
    pub fn save_timesheet_entry(&self, id: Option<&str>, entry: &TimesheetEntry) -> Result<String> {
        if !(entry.hours > 0.0 && entry.hours <= 24.0) {
            return Err(StoreError::Invalid("saat 0 ile 24 arasında olmalı".into()));
        }
        let tx = self.savepoint()?;
        let existing = match id {
            // Başka cihazda silinmiş (ya da birleşmiş) satır eski sayfadan düzenlenince geri
            // canlanmasın: silme diğer cihaza geri yayılır, iş iki kez sayılırdı.
            Some(id) => Some(self.timesheet_entry(id)?.ok_or_else(|| {
                StoreError::Invalid("Satır değişti; sayfa yenilendi, tekrar dene.".into())
            })?),
            None => None,
        };
        let id = match existing {
            Some(saved) => {
                if saved.exported_at.is_some() {
                    return Err(StoreError::Invalid(
                        "Aktarılmış kayıt değiştirilemez".into(),
                    ));
                }
                self.update_entry(&saved.id, entry)?;
                // Başka projeye taşınan satır, o projede zaten bir satırda olan işi almaz; işinin
                // hepsi oradaysa satır kalmaz.
                if saved.entry.project_id != entry.project_id
                    && !saved.dismissed
                    && !self.yield_to_others(&saved.id)?
                {
                    self.remove_entry(&saved.id, true)?;
                }
                saved.id
            }
            None => {
                let coverage = entry.coverage.clone().unwrap_or_default();
                match self.claim_spans(entry, &coverage)? {
                    Some(same) => {
                        self.update_entry(&same, entry)?;
                        same
                    }
                    None => {
                        let id = match id {
                            Some(id) => id.to_string(),
                            None => {
                                let candidate = new_entry_id(entry);
                                let taken = self
                                    .conn
                                    .query_row(
                                        "SELECT 1 FROM timesheet_entries
                                         WHERE id = ?1 AND deleted_at IS NULL",
                                        [&candidate],
                                        |_| Ok(()),
                                    )
                                    .optional()?
                                    .is_some();
                                if taken {
                                    Uuid::new_v4().to_string()
                                } else {
                                    candidate
                                }
                            }
                        };
                        self.insert_entry(
                            &id,
                            &TimesheetEntry {
                                coverage: Some(coverage),
                                ..entry.clone()
                            },
                        )?;
                        id
                    }
                }
            }
        };
        tx.commit()?;
        Ok(id)
    }

    /// Kaydedilmiş satır takipte değiştiyse projede kalan süre ([`timesheet::stale_hours`]);
    /// aynı işi kapsayan, önce gelen satırların süresi de düşülür ([`taken`]).
    pub fn stale_hours(&self, pieces: &[Piece], saved: &SavedEntry) -> Result<Option<f64>> {
        let all = self.saved_rows(saved.entry.date, saved.entry.date)?;
        Ok(timesheet::stale_hours_with(
            pieces,
            &saved.entry,
            &taken(&all, saved),
        ))
    }

    /// Takipte değişen satırın yeni hali ([`timesheet::refreshed`]); aynı işi kapsayan, önce
    /// gelen satırların süresi düşülür ([`taken`]).
    pub fn refreshed(
        &self,
        pieces: &[Piece],
        saved: &SavedEntry,
    ) -> Result<Option<TimesheetEntry>> {
        let all = self.saved_rows(saved.entry.date, saved.entry.date)?;
        Ok(timesheet::refreshed_with(
            pieces,
            &saved.entry,
            &taken(&all, saved),
        ))
    }

    /// Canlı öneriyle aynı aralıkları kapsayan kaydedilmiş (aktarılmamış, gizlenmemiş) satır:
    /// arayüz satırı kaydetmiş ama listesi henüz yenilenmemişse öneri aslında bu satırdır.
    pub fn saved_twin(&self, entry: &TimesheetEntry) -> Result<Option<SavedEntry>> {
        let Some(coverage) = entry.coverage.as_deref().filter(|c| !c.is_empty()) else {
            return Ok(None);
        };
        let spans = timesheet::from_coverage(coverage);
        Ok(self
            .saved_rows(entry.date, entry.date)?
            .into_iter()
            .find(|s| {
                s.entry.project_id == entry.project_id
                    && s.exported_at.is_none()
                    && !s.dismissed
                    && s.entry.spans() == spans
            }))
    }

    /// Takipten gelen satır kaydedilirken: aynı aralıklar zaten kaydedildiyse o satırın kimliği;
    /// aralıklar başka bir satırınkilerle kesişiyorsa hata. Gizlenen satırlar sayılmaz: dosyaya
    /// gitmezler ve yapılmadı sayılan toplantının gizlenen satırının saati işe kalır.
    fn claim_spans(&self, entry: &TimesheetEntry, coverage: &[[i64; 2]]) -> Result<Option<String>> {
        if coverage.is_empty() {
            return Ok(None);
        }
        let spans = timesheet::from_coverage(coverage);
        for s in self.saved_rows(entry.date, entry.date)? {
            if s.dismissed || s.entry.project_id != entry.project_id {
                continue;
            }
            let theirs = s.entry.spans();
            if !overlaps(&spans, &theirs) {
                continue;
            }
            if theirs == spans && s.exported_at.is_none() {
                return Ok(Some(s.id));
            }
            return Err(StoreError::Invalid(
                "Bu satırın işi zaten kaydedilmiş; sayfa yenilendi, tekrar dene.".into(),
            ));
        }
        Ok(None)
    }

    /// Satırı gizler (siler): gösterilmez, aktarılmaz; aralıkları yeniden önerilmez. Canlı
    /// öneri (`id` yok) gizlenmiş olarak kaydedilir. Satırın kimliğini döndürür.
    pub fn dismiss_timesheet_entry(
        &self,
        id: Option<&str>,
        entry: &TimesheetEntry,
    ) -> Result<String> {
        let tx = self.savepoint()?;
        let id = match id {
            Some(id) => id.to_string(),
            None => self.save_timesheet_entry(None, entry)?,
        };
        let n = self.conn.execute(
            &format!(
                "UPDATE timesheet_entries SET dismissed_at = ?2, {TOUCH}, {STATE}
                 WHERE id = ?1 AND exported_at IS NULL AND deleted_at IS NULL"
            ),
            params![id, ms(Utc::now())],
        )?;
        if n == 0 {
            return Err(StoreError::Invalid(
                "Satır bulunamadı ya da aktarılmış; silinemez.".into(),
            ));
        }
        tx.commit()?;
        Ok(id)
    }

    /// `[from, to)` raporda `project`'e atandı: projenin bu aralığı kaplayan silinmiş satırları
    /// aralığı artık kapsamaz (iş yeniden canlı öneri olur); aralığı kalmayan silinmiş satır
    /// tamamen silinir. Değişen satır sayısı.
    pub(crate) fn forget_dismissed(
        &self,
        project: &str,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
    ) -> Result<usize> {
        self.forget_dismissed_except(project, from, to, &HashSet::new())
    }

    /// [`Self::forget_dismissed`]; `keep` satırlarına dokunulmaz.
    pub(crate) fn forget_dismissed_except(
        &self,
        project: &str,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
        keep: &HashSet<String>,
    ) -> Result<usize> {
        let day = |t: DateTime<Utc>| t.with_timezone(&chrono::Local).date_naive();
        let mut n = 0;
        for s in self.saved_rows(day(from), day(to))? {
            if !s.dismissed
                || s.entry.project_id != project
                || s.entry.coverage.is_none()
                || keep.contains(&s.id)
            {
                continue;
            }
            let spans = s.entry.spans();
            let left: Vec<Interval> = spans
                .iter()
                .flat_map(|&span| timesheet::subtract(vec![span], (from, to)))
                .collect();
            if left == spans {
                continue;
            }
            n += if left.is_empty() {
                self.remove_entry(&s.id, false)?
            } else {
                let coverage = serde_json::to_string(&timesheet::to_coverage(&left))?;
                self.set_coverage(&s.id, Some(coverage))?
            };
        }
        Ok(n)
    }

    /// Gizlenen satırları geri getirir. Satır gizliyken işi başka satıra girdiyse (silinen
    /// toplantının saati iş olarak kaydedildi) o süre geri gelen satırdan düşülür; işinin hepsi
    /// başka satırdaysa gizli kalır.
    pub fn undismiss_timesheet_entries(&self, ids: &[String]) -> Result<()> {
        let tx = self.savepoint()?;
        for id in ids {
            let n = self.conn.execute(
                &format!(
                    "UPDATE timesheet_entries SET dismissed_at = NULL, {TOUCH}, {STATE}
                     WHERE id = ?1 AND dismissed_at IS NOT NULL AND deleted_at IS NULL"
                ),
                [id],
            )?;
            if n > 0 && !self.yield_to_others(id)? {
                self.conn.execute(
                    &format!(
                        "UPDATE timesheet_entries SET dismissed_at = ?2, {TOUCH}, {STATE}
                         WHERE id = ?1"
                    ),
                    params![id, ms(Utc::now())],
                )?;
            }
        }
        tx.commit()
    }

    /// Satırın aralıklarından projenin başka (gizlenmemiş) satırlarının kapladığı süre düşülür:
    /// aynı saat iki satıra yazılmasın. Satırda `MIN_ENTRY`'den az iş kaldıysa satıra dokunulmaz
    /// ve `false` döner (çağıran satırı gizler ya da siler).
    fn yield_to_others(&self, id: &str) -> Result<bool> {
        let Some(saved) = self.timesheet_entry(id)? else {
            return Ok(true);
        };
        let spans = saved.entry.spans();
        if spans.is_empty() {
            return Ok(true);
        }
        let left = self
            .saved_rows(saved.entry.date, saved.entry.date)?
            .into_iter()
            .filter(|s| s.id != id && !s.dismissed && s.entry.project_id == saved.entry.project_id)
            .flat_map(|s| s.entry.spans())
            .fold(spans.clone(), timesheet::subtract);
        if left == spans {
            return Ok(true);
        }
        let Some(fresh) = timesheet::narrowed(&saved.entry, left) else {
            return Ok(false);
        };
        self.update_entry(id, &fresh)?;
        self.set_coverage(id, coverage_json(&fresh)?)?;
        Ok(true)
    }

    /// Günün `sheet` çizelgesinde gizlenen satırlarını geri getirir; kimliklerini döndürür.
    pub fn restore_hidden(&self, sheet: &Timesheet, date: NaiveDate) -> Result<Vec<String>> {
        let ids: Vec<String> = self
            .saved_rows(date, date)?
            .into_iter()
            .filter(|s| s.dismissed && sheet.includes(&s.entry.project_id))
            .map(|s| s.id)
            .collect();
        self.undismiss_timesheet_entries(&ids)?;
        Ok(ids)
    }

    /// Satırı tamamen siler (aktarılmamışsa). Canlı öneriyi gizlemek bunu geri alır: öneri yeniden gelir.
    pub fn delete_timesheet_entry(&self, id: &str) -> Result<()> {
        self.remove_entry(id, true)?;
        Ok(())
    }

    /// Satırları birleştirir ([`timesheet::merge`]): kaydedilmiş satırlar (`Some(kimlik)`)
    /// silinir, canlı öneriler (`None`) aralıklarıyla katılır, sonuç yeni satır olur. Yeni
    /// satırın kimliği ve geri almak için silinen satırlar döner.
    #[allow(clippy::type_complexity)]
    pub fn merge_timesheet_entries(
        &self,
        rows: &[(Option<String>, TimesheetEntry)],
    ) -> Result<(String, Vec<(String, TimesheetEntry)>)> {
        let tx = self.savepoint()?;
        let mut entries = Vec::with_capacity(rows.len());
        let mut removed = Vec::new();
        for (id, entry) in rows {
            let Some(id) = id else {
                entries.push(entry.clone());
                continue;
            };
            let saved = self
                .timesheet_entry(id)?
                .filter(|s| !s.dismissed)
                .ok_or_else(|| {
                    StoreError::Invalid("Satır bulunamadı; sayfa yenilendi, tekrar dene.".into())
                })?;
            if saved.exported_at.is_some() {
                return Err(StoreError::Invalid(
                    "Aktarılmış satır birleştirilemez".into(),
                ));
            }
            entries.push(saved.entry.clone());
            removed.push((saved.id, saved.entry));
        }
        let merged = timesheet::merge(&entries).map_err(|e| StoreError::Invalid(e.to_string()))?;
        if !merged.hours.is_finite() || merged.hours <= 0.0 || merged.hours > 24.0 {
            return Err(StoreError::Invalid(
                "Birleştirilen süre 0 ile 24 saat arasında olmalı".into(),
            ));
        }
        for (id, _) in &removed {
            self.remove_entry(id, false)?;
        }
        // Birleşen satır başka bir satırla aynı işi kapsıyorsa (ör. öteki bilgisayarda kaydedildi)
        // reddedilmez: en yeni satır olarak o süre onda takipte değişmiş sayılır ([`taken`]),
        // güncellenince düşülür.
        let id = Uuid::new_v4().to_string();
        self.insert_entry(&id, &merged)?;
        tx.commit()?;
        Ok((id, removed))
    }

    /// Birleştirmeyi geri alır: birleşen satır silinir, önceki satırlar aynen geri gelir.
    pub fn unmerge_timesheet_entries(
        &self,
        merged: &str,
        removed: &[(String, TimesheetEntry)],
    ) -> Result<()> {
        let tx = self.savepoint()?;
        let n = self.remove_entry(merged, true)?;
        if n == 0 {
            return Err(StoreError::Invalid(
                "Birleşen satır aktarılmış ya da silinmiş; geri alınamaz.".into(),
            ));
        }
        for (id, entry) in removed {
            self.insert_entry(id, entry)?;
        }
        tx.commit()
    }

    /// Takipte değişen satırı günceller ([`timesheet::refreshed`]): aralıkları projede kalan
    /// süreye iner; hiç süre kalmadıysa satır silinir (`false`). Aktarılmış, gizlenmiş, elle
    /// eklenen ve eski satırlara dokunulmaz.
    pub fn refresh_timesheet_entry(&self, id: &str, pieces: &[Piece]) -> Result<bool> {
        let Some(saved) = self.timesheet_entry(id)? else {
            return Ok(false);
        };
        if saved.exported_at.is_some() || saved.dismissed || saved.entry.spans().is_empty() {
            return Ok(true);
        }
        match self.refreshed(pieces, &saved)? {
            Some(fresh) => {
                let tx = self.savepoint()?;
                self.update_entry(id, &fresh)?;
                self.set_coverage(id, coverage_json(&fresh)?)?;
                tx.commit()?;
                Ok(true)
            }
            None => {
                self.delete_timesheet_entry(id)?;
                Ok(false)
            }
        }
    }

    /// "Yeniden öner": günün `sheet` çizelgesindeki aktarılmamış satırları (gizlenenler dahil)
    /// siler; iş yeniden canlı öneri olur. Silinen satır sayısı.
    pub fn reset_timesheet_day(&self, sheet: &Timesheet, date: NaiveDate) -> Result<usize> {
        let tx = self.savepoint()?;
        let mut n = 0;
        for s in self.saved_rows(date, date)? {
            if s.exported_at.is_none() && sheet.includes(&s.entry.project_id) {
                n += self.remove_entry(&s.id, false)?;
            }
        }
        tx.commit()?;
        Ok(n)
    }

    /// Aktarılmış satırı dosyadaki satırıyla birlikte değiştirir (dosyaya yazıldıktan sonra):
    /// düzenlenebilir alanlar, `coverage` ise aralıkları da (takipte değişen satır güncellenince).
    /// Satır aktarılmamışsa ya da gizlenmişse hata.
    /// `consultant`: satır dosyaya bu danışman adıyla yazıldı (ya da dosyada öyle okundu).
    pub fn save_exported_entry(
        &self,
        id: &str,
        entry: &TimesheetEntry,
        coverage: bool,
        consultant: Option<&str>,
    ) -> Result<()> {
        if !(entry.hours > 0.0 && entry.hours <= 24.0) {
            return Err(StoreError::Invalid("saat 0 ile 24 arasında olmalı".into()));
        }
        let saved = self
            .timesheet_entry(id)?
            .filter(|s| s.exported_at.is_some() && !s.dismissed)
            .ok_or_else(|| StoreError::Invalid("Aktarılmış satır bulunamadı.".into()))?;
        let tx = self.savepoint()?;
        self.update_entry(&saved.id, entry)?;
        if coverage {
            self.set_coverage(id, coverage_json(entry)?)?;
        }
        if let Some(c) = consultant.map(str::trim).filter(|c| !c.is_empty())
            && saved.consultant.as_deref() != Some(c)
        {
            self.conn.execute(
                &format!(
                    "UPDATE timesheet_entries SET consultant = ?2, {TOUCH}, {STATE}
                     WHERE id = ?1 AND deleted_at IS NULL"
                ),
                params![id, c],
            )?;
        }
        tx.commit()
    }

    /// Aktarılmış satır dosyadan kaldırıldı: satır aktarılmamış olur ve gizlenir (`dismiss`;
    /// aralıkları yeniden önerilmez, "geri getir" ile yeniden gönderilebilir) ya da silinir
    /// (işi projede kalmamış satır).
    pub fn withdraw_exported_entry(&self, id: &str, dismiss: bool) -> Result<()> {
        let tx = self.savepoint()?;
        if dismiss {
            self.conn.execute(
                &format!(
                    "UPDATE timesheet_entries SET exported_at = NULL, timesheet_id = NULL,
                        consultant = NULL, dismissed_at = ?2, {TOUCH}, {STATE}
                     WHERE id = ?1 AND deleted_at IS NULL"
                ),
                params![id, ms(Utc::now())],
            )?;
        } else {
            self.remove_entry(id, false)?;
        }
        tx.commit()
    }

    /// Aktarılan kayıtları `sheet_id` çizelgesine `consultant` danışman adıyla aktarılmış
    /// işaretler.
    pub fn mark_timesheet_exported(
        &self,
        ids: &[String],
        at: DateTime<Utc>,
        sheet_id: &str,
        consultant: &str,
    ) -> Result<()> {
        let tx = self.savepoint()?;
        for id in ids {
            self.conn.execute(
                &format!(
                    "UPDATE timesheet_entries SET exported_at = ?2, timesheet_id = ?3,
                        consultant = NULLIF(TRIM(?4), ''), {TOUCH}, {STATE}
                     WHERE id = ?1 AND deleted_at IS NULL"
                ),
                params![id, ms(at), sheet_id, consultant],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Aktarım geri alınınca kayıtlar yeniden aktarılmamış sayılır.
    pub fn unmark_timesheet_exported(&self, ids: &[String]) -> Result<()> {
        let tx = self.savepoint()?;
        for id in ids {
            self.conn.execute(
                &format!(
                    "UPDATE timesheet_entries SET exported_at = NULL, timesheet_id = NULL,
                        consultant = NULL, {TOUCH}, {STATE}
                     WHERE id = ?1 AND deleted_at IS NULL"
                ),
                params![id],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Satırın düzenlenebilir alanlarını yazar (aralıkları, aktarım ve gizlenme durumu değişmez).
    fn update_entry(&self, id: &str, e: &TimesheetEntry) -> Result<()> {
        self.conn.execute(
            &format!(
                "UPDATE timesheet_entries SET date = ?2, start = ?3, hours = ?4, kind = ?5,
                    details = ?6, party = ?7, project_id = ?8, division = ?9, actual_hours = ?10,
                    {TOUCH}
                 WHERE id = ?1 AND deleted_at IS NULL"
            ),
            params![
                id,
                e.date.to_string(),
                e.start.format("%H:%M").to_string(),
                e.hours,
                e.kind.label(),
                e.details.trim(),
                e.party.trim(),
                e.project_id,
                e.division.trim(),
                e.actual_hours,
            ],
        )?;
        Ok(())
    }

    /// Yeni satır yazar. Aynı kimlikte silinmiş satır varsa (birleştirme geri alınınca) o satır
    /// yeniden canlanır: aktarılmamış, gizlenmemiş, yeni değerlerle.
    fn insert_entry(&self, id: &str, e: &TimesheetEntry) -> Result<()> {
        self.conn.execute(
            "INSERT INTO timesheet_entries
                (id, date, start, hours, kind, details, party, project_id, division, created_at,
                 actual_hours, coverage, updated_at, state_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?10, ?10)
             ON CONFLICT (id) DO UPDATE SET date = excluded.date, start = excluded.start,
                hours = excluded.hours, kind = excluded.kind, details = excluded.details,
                party = excluded.party, project_id = excluded.project_id,
                division = excluded.division, actual_hours = excluded.actual_hours,
                coverage = excluded.coverage, exported_at = NULL, timesheet_id = NULL,
                dismissed_at = NULL, deleted_at = NULL, consultant = NULL,
                updated_at = MAX(timesheet_entries.updated_at + 1, excluded.updated_at),
                state_at = MAX(COALESCE(timesheet_entries.state_at, 0) + 1, excluded.state_at)",
            params![
                id,
                e.date.to_string(),
                e.start.format("%H:%M").to_string(),
                e.hours,
                e.kind.label(),
                e.details.trim(),
                e.party.trim(),
                e.project_id,
                e.division.trim(),
                ms(Utc::now()),
                e.actual_hours,
                coverage_json(e)?,
            ],
        )?;
        Ok(())
    }
}

impl Store {
    /// Satırı siler (`unexported`: yalnızca aktarılmamışsa). Silme yumuşaktır (`deleted_at`):
    /// diğer cihazlara da ulaşır; okumalar silinen satırı görmez. Silinen satır sayısı.
    fn remove_entry(&self, id: &str, unexported: bool) -> Result<usize> {
        let only = if unexported {
            " AND exported_at IS NULL"
        } else {
            ""
        };
        Ok(self.conn.execute(
            &format!(
                "UPDATE timesheet_entries SET deleted_at = ?2, {TOUCH}, {STATE}
                 WHERE id = ?1 AND deleted_at IS NULL{only}"
            ),
            params![id, ms(Utc::now())],
        )?)
    }

    fn set_coverage(&self, id: &str, coverage: Option<String>) -> Result<usize> {
        Ok(self.conn.execute(
            &format!(
                "UPDATE timesheet_entries SET coverage = ?2, {TOUCH}
                 WHERE id = ?1 AND deleted_at IS NULL"
            ),
            params![id, coverage],
        )?)
    }
}

/// Satırın aralıkları veritabanındaki biçimiyle (JSON; eski satırda `NULL`).
fn coverage_json(e: &TimesheetEntry) -> Result<Option<String>> {
    Ok(e.coverage.as_ref().map(serde_json::to_string).transpose()?)
}

#[cfg(test)]
mod tests;
