//! Zaman çizelgesi: günün projeye atanmış süresini firmaya gönderilecek iş kayıtlarına
//! (tarih, başlangıç, saat, tür, açıklama, taraf, birim) dönüştürür.
//!
//! Her zaman çizelgesi ([`Timesheet`]) bir firmanın dosyasıdır (Excel ya da Google Sheets) ve
//! yalnızca kendisine bağlanan projelerin işini alır: Togg'un tablosuna yalnızca Togg'a bağlı
//! projelerin süresi yazılır. Bir proje en çok bir zaman çizelgesine bağlanır.
//!
//! Takvimdeki blok zaman çizelgesindeki satırdır: raporda (gün, hafta, ay) yapılan atama ve
//! düzenlemeler doğrudan satırlara yansır. Yalnızca bir projeye düşen süre iş sayılır; projesi
//! olan bloğun içindeki (birkaç dakikalık, [`crate::blocks::SWITCH_MIN`]'den kısa) atanmamış
//! süre de o projenindir. Aynı projedeki ardışık oturumlar
//! (bilgisayarda, uzakta ya da görüşmede), aradaki boşluk `MERGE_GAP`'i geçmedikçe tek kayıt
//! olur; türü en çok süreninkidir. Kaydın gerçek süresi boşluklar değil, oturumların toplam
//! süresidir. Firmaya giden saat bu sürenin çeyrek saate
//! yuvarlanmışıdır ([`round_quarter`]); gerçek süre kayıtta ayrıca saklanır.
//!
//! Takvimden gelen ve bir projeye düşen toplantılar kendi kaydı olur (konusu açıklama,
//! çevrim içiyse Online, değilse F2F). Toplantı süresince takip edilen iş sayılmaz: aynı
//! saat iki kez yazılmasın.
//!
//! Yalnızca zaman çizelgesine gönderilen takvim bloklarının işi satır olur ([`Sent`]); projesi
//! belli toplantılar kendiliğinden girer. Öneriler canlıdır: gönderilen bloğun satırı blok
//! değiştikçe değişir. Düzenlenen, birleştirilen, gizlenen ya da aktarılan satır kaydedilir ve
//! kapsadığı takip aralıklarını ([`TimesheetEntry::coverage`]) saklar; bu aralıklar yeni
//! önerilerden düşülür ([`propose`]).
//! Sonradan atanan iş kaydedilmiş satırlara dokunmadan yeni satır olarak gelir, aynı iş iki kez
//! yazılmaz.
//!
//! Firmanın dosyasındaki satırlar ([`FileRow`]) da okunur: Kum'un aktardığı satırlar dosyadaki
//! satırlarıyla eşlenir ([`link_file_rows`]), Kum dışında girilen satırlar ayrıca gösterilir.
//! Aktarılmış satır düzenlenince değişiklik dosyadaki satırına da yazılır.

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Duration, Local, NaiveDate, NaiveTime, TimeZone, Timelike, Utc};
use serde::{Deserialize, Serialize};

use crate::classify::Classifier;
use crate::model::Session;

/// Aynı proje ve türdeki iki oturum arasında bundan kısa boşluk kaydı bölmez.
pub const MERGE_GAP: Duration = Duration::minutes(15);
/// Bundan kısa kayıt önerilmez (bir mesaja bakmak gibi kısa geçişler).
pub const MIN_ENTRY: Duration = Duration::minutes(5);
/// Kaydedilmiş bir satırın hemen ardından (ya da önünden) kalan süre bundan kısaysa önerilmez:
/// satır kaydedilirken süren işin ya da aktarırken saati yuvarlamaktan (0,83 → 0,75) kalan birkaç
/// dakika yeni iş değildir.
pub const MIN_REMAINDER: Duration = Duration::minutes(15);
/// Kaydedilmiş satırın aralıklarında projenin süresi bundan fazla azaldıysa satır "takipte
/// değişti" sayılır (iş raporda başka projeye ya da projesize alınmış).
pub const STALE_SLACK: Duration = Duration::minutes(1);

/// Çalışma türü; şablondaki "Type" sütunu.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum EntryKind {
    /// Bilgisayarda tek başına çalışma.
    Working,
    /// Çevrim içi toplantı (Zoom, Teams, Meet…).
    Online,
    /// Yüz yüze (bilgisayar dışında; elle girilen kayıt).
    F2F,
}

impl EntryKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::Working => "Working",
            Self::Online => "Online",
            Self::F2F => "F2F",
        }
    }
}

/// Zaman çizelgesi ayarları (cihazlar arasında eşitlenir; bkz. [`crate::sync::SYNCED_SETTINGS`]).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TimesheetConfig {
    /// Firmaların zaman çizelgeleri; her biri yalnızca kendi projelerinin işini alır.
    pub timesheets: Vec<Timesheet>,
    /// Apps Script'in yalnızca Kum'dan gelen istekleri kabul etmesi için anahtar (bütün
    /// tablolarda aynı).
    pub sheet_token: String,
    /// Çevrim içi toplantı sayılan uygulamalar (kimlik ya da exe adı, `*` öneki olabilir).
    pub meeting_apps: Vec<String>,
    /// Bir adam-günün saati (adam-gün = saat / bu değer).
    pub day_hours: f64,
}

/// Bir firmanın zaman çizelgesi: kayıtların yazıldığı dosya ve oraya giden projeler.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Timesheet {
    pub id: String,
    /// Raporun gittiği firma (örn. "Togg").
    pub company: String,
    /// "Consultant" sütunu.
    pub consultant: String,
    /// Kayıtların ekleneceği Excel dosyası.
    pub file_path: Option<String>,
    /// Doluysa kayıtlar Excel yerine bu Google Sheets tablosuna, tabloya eklenen Apps Script
    /// web uygulaması (`…/exec`) üzerinden yazılır.
    pub sheet_url: Option<String>,
    /// Tablonun kendisi (docs.google.com bağlantısı; açmak için).
    pub sheet_link: Option<String>,
    /// "Parties" varsayılanı (örn. kendi firman).
    pub default_party: String,
    /// Bu çizelgeye giden projeler; birim ("Togg Division"), taraf ve hazır açıklamalarıyla.
    pub projects: Vec<ProjectMapping>,
    /// Dosyadaki birimler (şablondan): satırın birimi bunlardan seçilebilir.
    pub divisions: Vec<String>,
    /// Dosyadaki taraflar (şablondan / açılır listeden): satırın tarafı bunlardan seçilir.
    #[serde(default)]
    pub parties: Vec<String>,
    /// Özel şablon sütun eşlemesi (alan adı → dosyadaki başlık).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub column_map: Option<HashMap<String, String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMapping {
    pub project_id: String,
    /// Projenin satırlarına yazılan birim; boşsa proje adı kullanılır.
    pub division: String,
    /// Bu projenin "Parties" varsayılanı; boşsa genel varsayılan.
    pub party: Option<String>,
    /// Hazır açıklama: önerinin başlıklardan açıklaması çıkmazsa bu yazılır.
    #[serde(default)]
    pub default_details: Option<String>,
}

impl Default for TimesheetConfig {
    fn default() -> Self {
        Self {
            timesheets: Vec::new(),
            sheet_token: String::new(),
            day_hours: 8.0,
            meeting_apps: [
                "us.zoom.xos",
                "zoom.exe",
                "com.microsoft.teams*",
                "ms-teams.exe",
                "teams.exe",
                "com.cisco.webexmeetingsapp",
                "com.webex.meetingmanager",
                "webex.exe",
                "com.apple.FaceTime",
            ]
            .map(String::from)
            .to_vec(),
        }
    }
}

impl TimesheetConfig {
    pub fn timesheet(&self, id: &str) -> Option<&Timesheet> {
        self.timesheets.iter().find(|t| t.id == id)
    }

    /// Projenin bağlı olduğu zaman çizelgesi.
    pub fn timesheet_of(&self, project: &str) -> Option<&Timesheet> {
        self.timesheets.iter().find(|t| t.includes(project))
    }

    /// Kaydetmeden önce: her çizelgenin (tekil) kimliği olur, bir proje yalnızca ilk
    /// çizelgesinde kalır, birimler kırpılır ve tekrarlanmaz.
    pub fn normalize(&mut self) {
        let mut ids = HashSet::new();
        let mut projects = HashSet::new();
        for sheet in &mut self.timesheets {
            if sheet.id.trim().is_empty() || !ids.insert(sheet.id.clone()) {
                sheet.id = uuid::Uuid::new_v4().to_string();
                ids.insert(sheet.id.clone());
            }
            sheet
                .projects
                .retain(|m| projects.insert(m.project_id.clone()));
            let mut divisions: Vec<String> = Vec::new();
            for d in sheet.divisions.drain(..) {
                let d = d.trim();
                if !d.is_empty() && !divisions.iter().any(|x| x.eq_ignore_ascii_case(d)) {
                    divisions.push(d.to_string());
                }
            }
            sheet.divisions = divisions;
            let mut parties: Vec<String> = Vec::new();
            for p in sheet.parties.drain(..) {
                let p = p.trim();
                if !p.is_empty() && !parties.iter().any(|x| x.eq_ignore_ascii_case(p)) {
                    parties.push(p.to_string());
                }
            }
            sheet.parties = parties;
        }
    }
}

impl Timesheet {
    /// Kayıtların yazılacağı dosya ya da tablo seçili.
    pub fn has_target(&self) -> bool {
        self.file_path.is_some() || self.sheet_url.is_some()
    }

    /// Proje bu çizelgeye gidiyor mu?
    pub fn includes(&self, project: &str) -> bool {
        self.projects.iter().any(|m| m.project_id == project)
    }

    pub fn mapping(&self, project: &str) -> Option<&ProjectMapping> {
        self.projects.iter().find(|m| m.project_id == project)
    }
}

/// Önerilen ya da düzenlenmiş bir iş kaydı.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimesheetEntry {
    pub date: NaiveDate,
    /// Yerel başlangıç saati.
    pub start: NaiveTime,
    /// Firmaya yazılan saat (önerilerde çeyrek saate yuvarlanmış; elle değiştirilebilir).
    pub hours: f64,
    /// Takip edilen gerçek süre (saat, yuvarlanmamış); elle eklenen satırda yok.
    #[serde(default)]
    pub actual_hours: Option<f64>,
    pub kind: EntryKind,
    pub details: String,
    pub party: String,
    pub project_id: String,
    pub division: String,
    /// Satırın kapsadığı takip aralıkları (unix ms, `[başlangıç, bitiş)`, sıralı ve ayrık); bu
    /// süre yeniden önerilmez. Boş: elle eklenen satır. `None`: önceki sürümde kaydedilmiş,
    /// aralıkları bilinmeyen satır; işi saatiyle düşülür ([`without_legacy`]).
    #[serde(default)]
    pub coverage: Option<Vec<[i64; 2]>>,
}

impl TimesheetEntry {
    /// Gerçek süre; bilinmiyorsa yazılan saat.
    pub fn worked(&self) -> f64 {
        self.actual_hours.unwrap_or(self.hours)
    }

    /// Takip edilen aralıklar; elle eklenen ve eski satırda boş.
    pub fn spans(&self) -> Vec<Interval> {
        self.coverage
            .as_deref()
            .map(from_coverage)
            .unwrap_or_default()
    }

    /// Satırın işinin sürdüğü sayılan son an (henüz gönderilmez). Yazılan saat yuvarlanmıştır:
    /// bitiş, kapsadığı son takip aralığından. Takipten gelen (`live`, kaydedilmemiş) satıra son
    /// işinden sonra [`MERGE_GAP`] dolmadan dönülen iş eklenir, o zamana kadar sürüyor sayılır;
    /// kaydedilmiş satır yalnızca bitişine kadar (ör. süren toplantı). Aralığı olmayan (elle
    /// eklenen ya da eski) satırda yerel başlangıç + saat.
    pub fn open_until(&self, live: bool) -> DateTime<Utc> {
        if let Some(end) = self.spans().iter().map(|s| s.1).max() {
            return end + if live { MERGE_GAP } else { Duration::zero() };
        }
        let start = crate::local_datetime_utc(self.date.and_time(self.start));
        start + Duration::milliseconds((self.hours * 3_600_000.0).round() as i64)
    }
}

/// Saati en yakın çeyrek saate yuvarlar (en az 0,25).
pub fn round_quarter(hours: f64) -> f64 {
    ((hours * 4.0).round() / 4.0).max(0.25)
}

/// Takvimden (Outlook) bir toplantı; tekrarlayanların her biri ayrı.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Meeting {
    /// Takvimdeki kimlik; tekrarlayan toplantının hepsinde aynı.
    pub uid: String,
    pub start: DateTime<Utc>,
    pub end: DateTime<Utc>,
    pub subject: String,
    pub location: String,
    /// Teams, Zoom, Meet… bağlantısı var.
    pub online: bool,
    /// Düzenleyenin e-posta adresi (küçük harf). Outlook yayımlanan takvime katılımcıları
    /// yalnızca "Tüm ayrıntılar" düzeyinde yazar; çoğu zaman yoktur. Arayüze gönderilmez.
    #[serde(skip)]
    pub organizer: Option<String>,
    /// Katılımcıların e-posta adresleri (küçük harf, düzenleyen dahil olabilir).
    #[serde(skip)]
    pub attendees: Vec<String>,
    /// Katılımcı LCV durumları (`e-posta → ACCEPTED | DECLINED | TENTATIVE | NEEDS-ACTION`).
    #[serde(skip)]
    pub attendee_status: HashMap<String, String>,
    /// Outlook `X-MICROSOFT-CDO-BUSYSTATUS:TENTATIVE` ya da `STATUS:TENTATIVE`.
    #[serde(skip)]
    pub tentative: bool,
    /// Takvim varsayılan projesinden otomatik atanan proje (kural yoksa kullanılır).
    #[serde(skip)]
    pub calendar_project_id: Option<String>,
    /// Davet metninden çıkarılan Microsoft Teams kiracı kimliği (`tenantId` / `Tid`, küçük harf UUID).
    #[serde(skip)]
    pub teams_tenant_id: Option<String>,
    /// Takvimin kendi baskın Teams kiracısından farklı bir kurum tarafından düzenlenmiş toplantı mı?
    #[serde(skip)]
    pub external_tenant: bool,
    /// Davet metninden gündem (Teams bloğu, bağlantılar atılmış); yoksa boş.
    pub agenda: String,
}

/// Takvim toplantısından satır önerisine taşınan katılımcı ve kiracı ipuçları.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MeetingSignal {
    pub subject: String,
    pub organizer: Option<String>,
    pub attendees: Vec<String>,
    pub teams_tenant_id: Option<String>,
    pub external_tenant: bool,
}

/// Geçmişte kaydedilmiş ya da gönderilmiş bir çizelge satırının birim ve taraf özeti.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistoricalRow {
    pub date: NaiveDate,
    pub exported: bool,
    pub project_id: String,
    pub kind: EntryKind,
    pub details: String,
    pub party: String,
    pub division: String,
}

/// Satır önerilerinde birim (`division`) ve taraf (`party`) çıkarımı için geçmiş kayıtlar ve
/// kullanıcının kendi kurum ipuçları.
#[derive(Debug, Clone, Default)]
pub struct RowHints {
    /// Kullanıcının kendi e-posta alan adları (küçük harf, örn. `"adba.com.tr"`).
    pub own_domains: HashSet<String>,
    /// Kullanıcının kendi kurumunun Microsoft Teams kiracı kimliği (küçük harf UUID).
    pub own_teams_tenant: Option<String>,
    /// Geçmişte kaydedilmiş/gönderilmiş (gizlenmemiş) satırlar.
    pub history: Vec<HistoricalRow>,
}

impl Meeting {
    /// Bu toplantı kullanıcının LCV'sinde "Katıldım" (`ACCEPTED` / Outlook `BUSY`) görünüyor mu?
    pub fn is_accepted(&self, owner_email: Option<&str>) -> bool {
        let owner = owner_email
            .map(|e| e.trim().to_lowercase())
            .filter(|e| !e.is_empty());
        if let Some(ref email) = owner {
            if let Some(stat) = self.attendee_status.get(email) {
                return stat == "ACCEPTED";
            }
            if self.organizer.as_deref() == Some(email.as_str()) {
                return !self.tentative;
            }
        }
        if self.tentative {
            return false;
        }
        // E-posta verilmediyse yalnızca başkasının ACCEPTED olması kullanıcının katıldığı
        // anlamına gelmez; ancak hiç katılımcı durumu yoksa (Outlook BUSY) kabul sayılır.
        if owner.is_none() && !self.attendee_status.is_empty() {
            return !self
                .attendee_status
                .values()
                .all(|s| s == "DECLINED" || s == "NEEDS-ACTION");
        }
        true
    }

    /// Kullanıcının açıkça reddettiği (`DECLINED`) toplantı mı?
    pub fn is_declined(&self, owner_email: Option<&str>) -> bool {
        let owner = owner_email
            .map(|e| e.trim().to_lowercase())
            .filter(|e| !e.is_empty());
        if let Some(ref email) = owner {
            return self
                .attendee_status
                .get(email)
                .is_some_and(|s| s == "DECLINED");
        }
        false
    }

    /// Birim ve taraf çıkarımı için toplantının katılımcı/kiracı özeti.
    pub fn signal(&self) -> MeetingSignal {
        MeetingSignal {
            subject: self.subject.trim().to_string(),
            organizer: self.organizer.clone(),
            attendees: self.attendees.clone(),
            teams_tenant_id: self.teams_tenant_id.clone(),
            external_tenant: self.external_tenant,
        }
    }
}

/// Toplantıların proje kuralları bu uygulama kimliğiyle denenir (yalnızca başlık kuralları uyar).
pub const CALENDAR_APP_ID: &str = "kum.calendar";

/// Bir toplantının zaman çizelgesindeki yeri.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MeetingProject {
    Project(String),
    /// Kullanıcı bu toplantıyı (serisini) zaman çizelgesine almamayı seçti.
    Ignored,
    /// Ne elle atandı ne de bir proje kuralına uyuyor.
    Unassigned,
}

/// Elle atama (toplantı serisi → proje, `None`: yoksay) önce gelir; yoksa konusu proje
/// kurallarına (örn. başlıkta "Togg") göre sınıflandırılır.
pub fn meeting_project(
    meeting: &Meeting,
    classifier: &Classifier,
    assigned: &HashMap<String, Option<String>>,
) -> MeetingProject {
    match assigned.get(&meeting.uid) {
        Some(Some(project)) => MeetingProject::Project(project.clone()),
        Some(None) => MeetingProject::Ignored,
        None => classifier
            .classify_parts(CALENDAR_APP_ID, &meeting.subject)
            .project
            .or_else(|| meeting.calendar_project_id.clone())
            .map_or(MeetingProject::Unassigned, MeetingProject::Project),
    }
}

pub type Interval = (DateTime<Utc>, DateTime<Utc>);

/// `pieces`'ten `cut` aralığını çıkarır.
pub fn subtract(pieces: Vec<Interval>, cut: Interval) -> Vec<Interval> {
    let mut out = Vec::with_capacity(pieces.len() + 1);
    for (a, b) in pieces {
        if cut.1 <= a || cut.0 >= b {
            out.push((a, b));
            continue;
        }
        if cut.0 > a {
            out.push((a, cut.0));
        }
        if cut.1 < b {
            out.push((cut.1, b));
        }
    }
    out
}

/// Aralıkları sıralar; üst üste binen ya da bitişik olanları birleştirir, boşları atar.
pub fn coalesce(mut spans: Vec<Interval>) -> Vec<Interval> {
    spans.retain(|(a, b)| b > a);
    spans.sort();
    let mut out: Vec<Interval> = Vec::with_capacity(spans.len());
    for (a, b) in spans {
        match out.last_mut() {
            Some(last) if a <= last.1 => last.1 = last.1.max(b),
            _ => out.push((a, b)),
        }
    }
    out
}

/// Aralıklar → satırda saklanan biçim (unix ms).
pub fn to_coverage(spans: &[Interval]) -> Vec<[i64; 2]> {
    spans
        .iter()
        .map(|(a, b)| [a.timestamp_millis(), b.timestamp_millis()])
        .collect()
}

/// Satırda saklanan biçim → aralıklar.
pub fn from_coverage(coverage: &[[i64; 2]]) -> Vec<Interval> {
    let at = |ms: i64| Utc.timestamp_millis_opt(ms).single().unwrap_or_default();
    coverage.iter().map(|[a, b]| (at(*a), at(*b))).collect()
}

/// Aralıkların toplam süresi.
pub fn total(spans: &[Interval]) -> Duration {
    spans.iter().fold(Duration::zero(), |t, (a, b)| {
        t + (*b - *a).max(Duration::zero())
    })
}

/// `(a, b)` ile `spans`'in kesişimi (`spans` ayrık olmalı).
fn intersect(a: DateTime<Utc>, b: DateTime<Utc>, spans: &[Interval]) -> Vec<Interval> {
    spans
        .iter()
        .map(|&(c, d)| (a.max(c), b.min(d)))
        .filter(|(x, y)| y > x)
        .collect()
}

/// Tarayıcıda Google Meet / Teams sekmesi de toplantıdır.
const MEETING_TITLES: &[&str] = &["google meet", "meet - ", "microsoft teams", "zoom meeting"];

pub(crate) fn kind_of(session: &Session, config: &TimesheetConfig) -> EntryKind {
    // Elle eklenen ve projeye atanan boşta süre bilgisayar dışında geçmiştir.
    if session.is_manual() || session.is_idle() {
        return EntryKind::F2F;
    }
    let id = session.app_id.to_lowercase();
    let title = session.title.to_lowercase();
    let meeting = config
        .meeting_apps
        .iter()
        .any(|p| crate::classify::app_matches(&p.to_lowercase(), &id))
        || MEETING_TITLES.iter().any(|t| title.contains(t));
    if meeting {
        EntryKind::Online
    } else {
        EntryKind::Working
    }
}

/// Pencere başlığından açıklama önerisi: uygulama ve tarayıcı ekleri atılır.
pub(crate) fn clean_title(title: &str, app_name: &str) -> String {
    let mut t = title
        .trim()
        .trim_start_matches(['●', '•', '*'])
        .trim()
        .to_string();
    for sep in [" — ", " – ", " - "] {
        for suffix in [
            app_name,
            "Figma",
            "Google Chrome",
            "Safari",
            "Microsoft Edge",
            "Visual Studio Code",
        ] {
            if let Some(rest) = t.strip_suffix(&format!("{sep}{suffix}")) {
                t = rest.trim().to_string();
            }
        }
    }
    t
}

/// Açıklamada en çok bu kadar pencere başlığı.
const MAX_DETAIL_TITLES: usize = 3;
/// İlkinden sonraki başlık, kaydın en az bu oranını kaplıyorsa açıklamaya girer.
const DETAIL_SHARE: f64 = 0.2;
/// Açıklamanın en uzun hali (karakter).
const MAX_DETAILS: usize = 160;
/// Açıklama sayılmayan başlıklar (küçük harf).
pub(crate) const GENERIC_TITLES: &[&str] = &[
    "new tab",
    "yeni sekme",
    "untitled",
    "adsız",
    "başlıksız",
    "start page",
    "başlangıç sayfası",
    "home",
];

/// Kaydın pencere başlıklarından açıklama: başlıklarda geçen iş anahtarları (Jira gibi,
/// `ABC-123`) başta, ardından süreye göre en önemli başlıklar. Tamamen yerel, kural tabanlı:
/// tek başlık varsa açıklama odur.
pub fn describe(titles: HashMap<String, Duration>) -> String {
    let mut titles: Vec<(String, Duration)> = titles
        .into_iter()
        .filter(|(t, _)| {
            !t.is_empty() && !GENERIC_TITLES.contains(&crate::search::fold(t).as_str())
        })
        .collect();
    titles.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    let total = titles
        .iter()
        .map(|(_, d)| d.num_seconds())
        .sum::<i64>()
        .max(1) as f64;

    let mut keys: Vec<String> = Vec::new();
    for (t, _) in &titles {
        for key in issue_keys(t) {
            if !keys.contains(&key) {
                keys.push(key);
            }
        }
    }
    keys.truncate(3);

    let mut picked: Vec<String> = Vec::new();
    for (i, (t, d)) in titles.iter().enumerate() {
        if picked.len() >= MAX_DETAIL_TITLES
            || (i > 0 && (d.num_seconds() as f64) < total * DETAIL_SHARE)
        {
            break;
        }
        let mut text = t.clone();
        for key in &keys {
            text = text.replace(key.as_str(), "");
        }
        let text = text
            .trim_matches(|c: char| {
                c.is_whitespace() || matches!(c, ':' | '-' | '|' | '·' | '[' | ']')
            })
            .to_string();
        let lower = crate::search::fold(&text);
        let duplicate = picked.iter().any(|p| {
            let p = crate::search::fold(p);
            p.contains(&lower) || lower.contains(&p)
        });
        if !text.is_empty() && !duplicate {
            picked.push(text);
        }
    }

    let body = picked.join("; ");
    let out = match (keys.is_empty(), body.is_empty()) {
        (true, _) => body,
        (false, true) => keys.join(", "),
        (false, false) => format!("{}: {body}", keys.join(", ")),
    };
    if out.chars().count() > MAX_DETAILS {
        let cut: String = out.chars().take(MAX_DETAILS - 1).collect();
        format!("{}…", cut.trim_end())
    } else {
        out
    }
}

/// Başlıktaki iş anahtarları: büyük harfle başlayan 2-10 büyük harf/rakam, tire, rakamlar
/// (`PROJ-12`, `ABC2-7`).
pub(crate) fn issue_keys(title: &str) -> Vec<String> {
    title
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '-'))
        .filter_map(|word| {
            let (prefix, number) = word.split_once('-')?;
            let ok = (2..=10).contains(&prefix.len())
                && prefix.starts_with(|c: char| c.is_ascii_uppercase())
                && prefix
                    .chars()
                    .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
                && (1..=6).contains(&number.len())
                && number.chars().all(|c| c.is_ascii_digit());
            ok.then(|| word.to_string())
        })
        .collect()
}

/// Zaman çizelgesine giren süre parçası: projesi belli bir oturumdan ya da toplantıdan.
#[derive(Debug, Clone, PartialEq)]
pub struct Piece {
    pub project: String,
    pub kind: EntryKind,
    pub start: DateTime<Utc>,
    pub end: DateTime<Utc>,
    /// Açıklamaya giden başlık: temizlenmiş pencere başlığı ya da toplantı konusu.
    pub title: String,
    /// Takvim toplantısının sırası (her toplantı kendi kaydıdır); oturumda `None`.
    pub meeting: Option<usize>,
    /// Takvim bloğu burada elle bölündü ([`crate::blocks::Activity::block_start`]): projenin
    /// açık kaydı kapanır, yeni satır başlar.
    pub block_start: bool,
    /// Parçanın takvim bloğu zaman çizelgesine gönderildi ([`Sent`]); toplantıda her zaman.
    /// Gönderilmeyen parça öneri olmaz.
    pub sent: bool,
    /// Oturumun takvim bloğu katılınan toplantının saatinde ([`named_by`]): bloğun satırının
    /// açıklaması yalnızca toplantının konusudur, pencere başlıkları değil.
    pub meeting_name: Option<String>,
    /// Oturumun takvim bloğu (başı, sonu); toplantıda `None`. Kaydedilmiş satırın artığı
    /// yalnızca satırla aynı bloktaki iştir ([`propose`]).
    pub block: Option<Interval>,
    /// Parçanın ilişkili olduğu takvim toplantısının katılımcı/kiracı ipuçları.
    pub meeting_signal: Option<MeetingSignal>,
}

/// Zaman çizelgesine gönderilen takvim blokları: yalnızca bunların işi (ve projesi belli
/// toplantılar) canlı öneri olur. Blok, gönderilen aralıklardan (`spans`) biriyle kesişiyorsa
/// ya da `before`'dan önce başlıyorsa (bloklar seçilerek gönderilmeden önceki iş; `off`
/// aralıklarıyla kesişen, çizelgeden çıkarılanlar hariç) gönderilmiştir. Aralık bloğun
/// gönderildiği andaki halidir; blok sonradan uzasa da kısalsa da onunla kesiştikçe satırı
/// bloğu izler.
#[derive(Debug, Clone, PartialEq)]
pub struct Sent {
    pub spans: Vec<Interval>,
    pub off: Vec<Interval>,
    pub before: DateTime<Utc>,
}

impl Sent {
    /// Her blok gönderilmiş (seçerek göndermeden önceki davranış).
    pub fn all() -> Self {
        Self {
            spans: Vec::new(),
            off: Vec::new(),
            before: DateTime::<Utc>::MAX_UTC,
        }
    }

    /// `[start, end)` bloğu gönderildi mi?
    pub fn block(&self, start: DateTime<Utc>, end: DateTime<Utc>) -> bool {
        self.chosen(start, end) || (start < self.before && !touches(&self.off, start, end))
    }

    /// `[start, end)` bloğu "Zaman çizelgesine gönder" ile bilerek gönderildi mi (seçerek
    /// göndermeden önceki iş değil)?
    pub fn chosen(&self, start: DateTime<Utc>, end: DateTime<Utc>) -> bool {
        touches(&self.spans, start, end)
    }
}

fn touches(spans: &[Interval], start: DateTime<Utc>, end: DateTime<Utc>) -> bool {
    spans.iter().any(|&(a, b)| a < end && start < b)
}

/// Günün zaman çizelgesine giren süresi: projesi belli toplantılar ([`meeting_project`]) ve
/// oturumlar, `day_start`–`day_end` (yerel gün) sınırına kırpılmış. Üst üste binen
/// toplantılarda ortak süre ilkine yazılır; toplantı süresince takip edilen iş toplantının
/// kaydında sayılır (aynı saat iki kez yazılmasın). Bilerek gönderilen ([`Sent::chosen`])
/// projeli bloğun içinde ise blok önce gelir: toplantının yalnızca bloğun dışında kalan kısmı
/// toplantının kaydıdır. Satırı katılınan toplantının saatinde olan blok toplantının adını
/// taşır ([`named_by`]).
///
/// Takvimdeki blok zaman çizelgesindeki satırdır: projesi olan bloğun ([`crate::blocks`])
/// içinde kalan kısa atanmamış süre de o projenin işidir (takvimde bloğun süresine girer);
/// daha uzun atanmamış süre zaten ayrı, projesiz bloktur. Başka projeye
/// ya da projesize atanmış süre bloğun projesine geçmez.
pub fn pieces(
    sessions: &[Session],
    meetings: &[(Meeting, String)],
    classifier: &Classifier,
    config: &TimesheetConfig,
    day_start: DateTime<Utc>,
    day_end: DateTime<Utc>,
) -> Vec<Piece> {
    let held: Vec<Meeting> = meetings.iter().map(|(m, _)| m.clone()).collect();
    pieces_with(
        sessions,
        meetings,
        &held,
        classifier,
        config,
        (day_start, day_end),
        &Sent::all(),
    )
}

/// [`pieces`]; oturumların parçası, takvim bloğu `sent`'te gönderilmişse gönderilmiştir.
/// `held` katılınan (yoksayılmamış, projesi belli olsun olmasın) toplantılardır: içinde
/// geçtikleri bloğun satırına adını verirler ([`named_by`]).
pub fn pieces_with(
    sessions: &[Session],
    meetings: &[(Meeting, String)],
    held: &[Meeting],
    classifier: &Classifier,
    config: &TimesheetConfig,
    (day_start, day_end): Interval,
    sent: &Sent,
) -> Vec<Piece> {
    let classes: Vec<_> = sessions.iter().map(|s| classifier.classify(s)).collect();
    let all = day_blocks(sessions, &classes, day_start, day_end);
    let sent_blocks: Vec<Interval> = all
        .iter()
        .filter(|b| sent.block(b.start, b.end))
        .map(|b| (b.start, b.end))
        .collect();
    // Bilerek gönderilen blok çizelgede kendi satırıdır: içine düşen toplantı süresi bloğundur.
    let block_spans: Vec<Interval> = all.iter().map(|b| (b.start, b.end)).collect();
    let chosen: Vec<Interval> = all
        .iter()
        .filter(|b| b.project_id.is_some() && sent.chosen(b.start, b.end))
        .map(|b| (b.start, b.end))
        .collect();
    let mut sorted: Vec<&(Meeting, String)> = meetings.iter().collect();
    sorted.sort_by_key(|(m, _)| (m.start, m.end));
    let mut covered: Vec<Interval> = Vec::new();
    let mut out = Vec::new();
    for (i, (m, project)) in sorted.into_iter().enumerate() {
        let span = (m.start.max(day_start), m.end.min(day_end));
        if span.1 <= span.0 {
            continue;
        }
        let outside = chosen.iter().fold(vec![span], |p, &c| subtract(p, c));
        let parts = covered.iter().fold(outside.clone(), |p, &c| subtract(p, c));
        covered.extend(outside);
        let kind = if m.online {
            EntryKind::Online
        } else {
            EntryKind::F2F
        };
        let sig = m.signal();
        out.extend(parts.into_iter().map(|(start, end)| Piece {
            project: project.clone(),
            kind,
            start,
            end,
            title: m.subject.clone(),
            meeting: Some(i),
            block_start: false,
            sent: true,
            meeting_name: None,
            block: None,
            meeting_signal: Some(sig.clone()),
        }));
    }
    /// Projeli blok: başı, sonu, projesi, (katılınan toplantının saatindeyse) adı ve ipucu.
    type ProjectBlock = (
        DateTime<Utc>,
        DateTime<Utc>,
        String,
        Option<String>,
        Option<MeetingSignal>,
    );
    let blocks: Vec<ProjectBlock> = all
        .into_iter()
        .filter_map(|b| {
            let name = named_by(held, (b.start, b.end), &covered);
            let sig = name
                .as_ref()
                .and_then(|_| dominant_signal(held, (b.start, b.end), &covered));
            Some((b.start, b.end, b.project_id?, name, sig))
        })
        .collect();
    for (s, class) in sessions.iter().zip(&classes) {
        let (a, b) = (s.started_at.max(day_start), s.ended_at.min(day_end));
        if b <= a {
            continue;
        }
        // Projesi olan süre kendi projesinin; atanmamış süre içinde geçtiği bloğun projesinin.
        let owned: Vec<(DateTime<Utc>, DateTime<Utc>, String)> = match &class.project {
            Some(p) => vec![(a, b, p.clone())],
            None if s.project_id.as_deref() == Some(crate::classify::NO_PROJECT) => continue,
            None => blocks
                .iter()
                .filter_map(|(c, d, p, _, _)| {
                    let (x, y) = (a.max(*c), b.min(*d));
                    (y > x).then(|| (x, y, p.clone()))
                })
                .collect(),
        };
        let kind = kind_of(s, config);
        let title = clean_title(&s.title, &s.app_name);
        for (a, b, project) in owned {
            let parts = covered.iter().fold(vec![(a, b)], |p, &c| subtract(p, c));
            out.extend(parts.into_iter().map(|(start, end)| {
                let matched_block = blocks
                    .iter()
                    .find(|(c, d, p, _, _)| *c < end && start < *d && *p == project);
                Piece {
                    project: project.clone(),
                    kind,
                    start,
                    end,
                    title: title.clone(),
                    meeting: None,
                    block_start: crate::blocks::Activity::starts_block(s, start),
                    // Oturum tek bir bloğun içindedir: parçası o bloğun durumunu alır.
                    sent: sent_blocks.iter().any(|&(c, d)| c < end && start < d),
                    // Bloğun adı yalnızca o bloğun projesinin satırına gider.
                    meeting_name: matched_block.and_then(|(_, _, _, name, _)| name.clone()),
                    block: block_spans
                        .iter()
                        .copied()
                        .find(|&(c, d)| c < end && start < d),
                    meeting_signal: matched_block.and_then(|(_, _, _, _, sig)| sig.clone()),
                }
            }));
        }
    }
    out
}

/// Gün planının uygulandığı günlerde zaman çizelgesine giren süre: onaylı her plan bloğu
/// (aralığı, projesi, adı) tek bir satırdır, başka hesap yoktur (docs/gun-plani.md, kural 6).
/// Açıklama bloğun adıdır; adı yoksa bloktaki en uzun süren pencere başlığı. Tür, bloğun en az
/// yarısını kaplayan takvim toplantısından gelir (çevrim içi: Online, değilse F2F); yoksa
/// bilgisayarda çalışma. Projesi olmayan blok buraya hiç gelmez.
pub fn plan_pieces(
    blocks: &[(Interval, String, String)],
    sessions: &[Session],
    meetings: &[Meeting],
) -> Vec<Piece> {
    blocks
        .iter()
        .filter(|((a, b), project, _)| b > a && !project.is_empty())
        .map(|&((start, end), ref project, ref note)| {
            let overlap = |a: DateTime<Utc>, b: DateTime<Utc>| {
                (b.min(end) - a.max(start)).max(Duration::zero())
            };
            let mut titles: HashMap<String, Duration> = HashMap::new();
            for s in sessions {
                let d = overlap(s.started_at, s.ended_at);
                if d > Duration::zero() {
                    *titles
                        .entry(clean_title(&s.title, &s.app_name))
                        .or_insert(Duration::zero()) += d;
                }
            }
            let title = if note.trim().is_empty() {
                titles
                    .into_iter()
                    .filter(|(t, _)| !t.is_empty())
                    .max_by(|a, b| a.1.cmp(&b.1).then(b.0.cmp(&a.0)))
                    .map(|(t, _)| t)
                    .unwrap_or_default()
            } else {
                note.trim().to_string()
            };
            let matched_meeting = meetings
                .iter()
                .filter(|m| overlap(m.start, m.end) * 2 >= end - start)
                .max_by_key(|m| overlap(m.start, m.end));
            let kind = matched_meeting.map_or(EntryKind::Working, |m| {
                if m.online {
                    EntryKind::Online
                } else {
                    EntryKind::F2F
                }
            });
            let meeting_name = if !note.trim().is_empty() {
                Some(note.trim().to_string())
            } else {
                matched_meeting
                    .map(|m| m.subject.trim().to_string())
                    .filter(|s| !s.is_empty())
            };
            Piece {
                project: project.clone(),
                kind,
                start,
                end,
                title: title.clone(),
                meeting: None,
                block_start: true,
                sent: true,
                meeting_name,
                block: Some((start, end)),
                meeting_signal: matched_meeting.map(Meeting::signal),
            }
        })
        .collect()
}

/// `block`'a adını veren toplantılar: bloğun satırına giren (kendi kaydına yazılmayan, `covered`
/// dışındaki) süresi toplantının ya da bloğun yarısından çok olanlar; bloğun ucuna değen ya da
/// yarısı bloğun dışında kalan toplantı ad vermez. Birden çoksa açıklama gibi bloktaki süreleriyle özetlenir ([`describe`]); yoksa `None`.
pub fn named_by(held: &[Meeting], (start, end): Interval, covered: &[Interval]) -> Option<String> {
    let mut titles: HashMap<String, Duration> = HashMap::new();
    for m in held {
        let (a, b) = (m.start.max(start), m.end.min(end));
        if b <= a {
            continue;
        }
        let inside = total(&covered.iter().fold(vec![(a, b)], |p, &c| subtract(p, c)));
        if inside * 2 <= (m.end - m.start).min(end - start) {
            continue;
        }
        *titles.entry(m.subject.clone()).or_insert(Duration::zero()) += inside;
    }
    let name = describe(titles);
    (!name.is_empty()).then_some(name)
}

/// `block`'a adını veren en baskın toplantının katılımcı/kiracı ipucu.
fn dominant_signal(
    held: &[Meeting],
    (start, end): Interval,
    covered: &[Interval],
) -> Option<MeetingSignal> {
    let mut best: Option<(&Meeting, Duration)> = None;
    for m in held {
        let (a, b) = (m.start.max(start), m.end.min(end));
        if b <= a {
            continue;
        }
        let inside = total(&covered.iter().fold(vec![(a, b)], |p, &c| subtract(p, c)));
        if inside * 2 <= (m.end - m.start).min(end - start) {
            continue;
        }
        if best.is_none_or(|(_, d)| inside > d) {
            best = Some((m, inside));
        }
    }
    best.map(|(m, _)| m.signal())
}

/// Günün takvim blokları (raporla aynı hesap).
fn day_blocks(
    sessions: &[Session],
    classes: &[crate::classify::Classification],
    day_start: DateTime<Utc>,
    day_end: DateTime<Utc>,
) -> Vec<crate::blocks::WorkBlock> {
    let mut items: Vec<crate::blocks::Activity> = sessions
        .iter()
        .zip(classes)
        .filter_map(|(s, class)| {
            let (a, b) = (s.started_at.max(day_start), s.ended_at.min(day_end));
            (b > a).then(|| crate::blocks::Activity {
                start: a,
                end: b,
                app_id: &s.app_id,
                app_name: &s.app_name,
                category: class.category.as_deref(),
                project: class.project.as_deref(),
                block_start: crate::blocks::Activity::starts_block(s, a),
            })
        })
        .collect();
    items.sort_by_key(|i| i.start);
    crate::blocks::analyze(&items).blocks
}

/// Parçalardan `sheet`'e bağlı projelerin iş kaydı önerileri; başlangıca göre sıralı.
/// Gönderilmemiş parçalar ([`Piece::sent`]) yokmuş gibidir.
/// `saved` proje başına kaydedilmiş (silinmişler dahil) satırların aralıklarıdır, satır satır:
/// bu süre yeniden önerilmez. Kaydedilmiş satırın artığı `MIN_REMAINDER`'dan kısaysa önerilmez:
/// satır kaydedilirken süren işin birkaç dakikası (satıra `MERGE_GAP`'ten yakın, satırla aynı
/// takvim bloğundaki oturumlar; başka bloğun işi kısa da olsa kendi satırıdır) ya da
/// bir kısmı kaydedilmiş toplantının uzayan ucu yeni iş sayılmaz. Satırın ilk ve son aralığı
/// arasındaki boşluklara düşen süre ise satır kaydedilirken projenin değildi (raporda sonradan
/// atandı): en az `MIN_ENTRY` ise kısa da olsa önerilir. Kaydedilmiş toplantının ardından gelen
/// ayrı bir toplantı da kısa da olsa önerilir.
pub fn propose(
    pieces: &[Piece],
    project_names: &HashMap<String, String>,
    sheet: &Timesheet,
    saved: &HashMap<String, Vec<Vec<Interval>>>,
) -> Vec<TimesheetEntry> {
    propose_with(pieces, project_names, sheet, saved, &RowHints::default())
}

/// [`propose`]; ek olarak geçmiş çizelge satırlarından ve toplantı katılımcı/kiracı ipuçlarından
/// satırın birim (`division`) ve taraf (`party`) alanlarını çıkarır.
pub fn propose_with(
    pieces: &[Piece],
    project_names: &HashMap<String, String>,
    sheet: &Timesheet,
    saved: &HashMap<String, Vec<Vec<Interval>>>,
    hints: &RowHints,
) -> Vec<TimesheetEntry> {
    struct Run {
        project: String,
        kind: EntryKind,
        /// Türlere göre süre: oturum kaydının türü en çok sürenidir.
        kinds: HashMap<EntryKind, Duration>,
        meeting: bool,
        start: DateTime<Utc>,
        end: DateTime<Utc>,
        worked: Duration,
        titles: HashMap<String, Duration>,
        /// Katılınan toplantının saatindeki blokların adları ([`Piece::meeting_name`]): varsa
        /// açıklama yalnızca bunlardır.
        names: HashMap<String, Duration>,
        spans: Vec<Interval>,
        /// Parçalarından biri kaydedilmiş bir satırca kısaltıldı.
        trimmed: bool,
        /// Parçalarının takvim blokları.
        blocks: Vec<Interval>,
        /// Parçanın ilişkili olduğu takvim toplantısının katılımcı/kiracı ipucu.
        signal: Option<MeetingSignal>,
    }
    impl Run {
        fn new(p: &Piece, at: DateTime<Utc>) -> Self {
            Self {
                project: p.project.clone(),
                kind: p.kind,
                kinds: HashMap::new(),
                meeting: p.meeting.is_some(),
                start: at,
                end: at,
                worked: Duration::zero(),
                titles: HashMap::new(),
                names: HashMap::new(),
                spans: Vec::new(),
                trimmed: false,
                blocks: Vec::new(),
                signal: p.meeting_signal.clone(),
            }
        }

        fn add(&mut self, a: DateTime<Utc>, b: DateTime<Utc>, p: &Piece, trimmed: bool) {
            *self.kinds.entry(p.kind).or_insert(Duration::zero()) += b - a;
            self.trimmed |= trimmed;
            self.end = self.end.max(b);
            // Toplantı uygulamasının başlığı ("Zoom Meeting") açıklama değildir; takvimden gelen
            // toplantının konusu ise açıklamadır.
            if p.kind != EntryKind::Online || p.meeting.is_some() {
                *self
                    .titles
                    .entry(p.title.clone())
                    .or_insert(Duration::zero()) += b - a;
            }
            if let Some(name) = &p.meeting_name {
                *self.names.entry(name.clone()).or_insert(Duration::zero()) += b - a;
            }
            if self.signal.is_none() {
                self.signal = p.meeting_signal.clone();
            }
            self.spans.push((a, b));
            self.worked = total(&coalesce(self.spans.clone()));
            if let Some(block) = p.block
                && !self.blocks.contains(&block)
            {
                self.blocks.push(block);
            }
        }

        /// Oturum kaydının türü en çok sürenidir; eşitlikte bilgisayarda çalışma.
        fn settle_kind(&mut self) {
            self.kind = [EntryKind::Working, EntryKind::Online, EntryKind::F2F]
                .into_iter()
                .max_by_key(|k| {
                    (
                        self.kinds.get(k).copied().unwrap_or_default(),
                        *k == EntryKind::Working,
                    )
                })
                .unwrap_or(self.kind);
        }
    }

    // Proje başına kaydedilmiş süre ve satırların kapladığı aralıklar (ilk aralığın başından
    // sonuncunun sonuna).
    let cuts: HashMap<&str, (Vec<Interval>, Vec<Interval>)> = saved
        .iter()
        .map(|(project, rows)| {
            let hulls = rows
                .iter()
                .filter_map(|spans| {
                    Some((
                        spans.iter().map(|s| s.0).min()?,
                        spans.iter().map(|s| s.1).max()?,
                    ))
                })
                .collect();
            (project.as_str(), (coalesce(rows.concat()), hulls))
        })
        .collect();
    let none: Vec<Interval> = Vec::new();
    type PiecePart<'a> = (DateTime<Utc>, DateTime<Utc>, &'a Piece, bool, bool);
    let mut parts: Vec<PiecePart<'_>> = pieces
        .iter()
        .filter(|p| p.sent && sheet.includes(&p.project))
        .flat_map(|p| {
            let left = cuts
                .get(p.project.as_str())
                .map_or(&none, |c| &c.0)
                .iter()
                .fold(vec![(p.start, p.end)], |v, &c| subtract(v, c));
            let trimmed = total(&left) < p.end - p.start;
            left.into_iter()
                .enumerate()
                .map(move |(idx, (a, b))| (a, b, p, trimmed, p.block_start && idx == 0))
        })
        .collect();
    parts.sort_by_key(|(a, _, _, _, _)| *a);

    // Her toplantı kendi kaydı; oturumlarda her proje için açık kayıt, araya başka iş girse de
    // boşluk kısaysa sürer. Takvimdeki blok gibi bilgisayarda, uzakta ve görüşmede geçen süre
    // aynı kayıttadır.
    let mut meetings: Vec<(usize, Run)> = Vec::new();
    let mut open: HashMap<String, Run> = HashMap::new();
    let mut runs: Vec<Run> = Vec::new();
    for (a, b, p, trimmed, starts_block) in parts {
        if let Some(i) = p.meeting {
            match meetings.iter_mut().find(|(j, _)| *j == i) {
                Some((_, run)) => run.add(a, b, p, trimmed),
                None => {
                    let mut run = Run::new(p, a);
                    run.add(a, b, p, trimmed);
                    meetings.push((i, run));
                }
            }
            continue;
        }
        let key = p.project.clone();
        if let Some(run) = open.get(&key)
            && (a - run.end > MERGE_GAP || starts_block)
        {
            let mut run = open.remove(&key).expect("az önce bulundu");
            run.settle_kind();
            runs.push(run);
        }
        open.entry(key)
            .or_insert_with(|| Run::new(p, a))
            .add(a, b, p, trimmed);
    }
    for run in open.values_mut() {
        run.settle_kind();
    }
    runs.extend(open.into_values());
    // Toplantı, aynı projede gönderilmiş bir bloğun iki yanına taşıyorsa (blok toplantının
    // içinde) kalan parçaları bloğun iki yanından tek bir toplantı satırında toplanır ve bloğun
    // satırıyla üst üste biner. Böyle toplantı satırı o bloğun satırına katılır: tek satır,
    // toplantının başından sonuna, adı toplantının. Blok toplantının bir ucuna taşıyorsa kalan
    // tek parçadır, bloğun ardından (ya da önünden) kendi satırıdır.
    for (_, m) in meetings {
        let inside = runs.iter_mut().find(|r| {
            r.project == m.project
                && !r.meeting
                && m.start < r.start
                && r.end < m.end
                && m.spans.iter().any(|s| s.1 <= r.start)
                && m.spans.iter().any(|s| s.0 >= r.end)
        });
        match inside {
            Some(r) => {
                let subject = m
                    .titles
                    .iter()
                    .max_by_key(|(_, d)| **d)
                    .map(|(t, _)| t.clone());
                r.start = r.start.min(m.start);
                r.end = r.end.max(m.end);
                r.worked += m.worked;
                for (k, d) in m.kinds {
                    *r.kinds.entry(k).or_insert(Duration::zero()) += d;
                }
                r.settle_kind();
                r.names.clear();
                if let Some(subject) = subject {
                    r.names.insert(subject, r.worked);
                }
                if m.signal.is_some() {
                    r.signal = m.signal;
                }
                r.spans.extend(m.spans);
                r.trimmed |= m.trimmed;
            }
            None => runs.push(m),
        }
    }

    // Kaydedilmiş satırlar düşülmeden oturum kümeleri (önerilerin satır kaydedilmeden önceki
    // hali): proje, aralıklar.
    let mut whole: Vec<(&str, Vec<Interval>)> = Vec::new();
    {
        let mut sessions: Vec<&Piece> = pieces
            .iter()
            .filter(|p| p.sent && p.meeting.is_none() && sheet.includes(&p.project))
            .collect();
        sessions.sort_by_key(|p| p.start);
        let mut open: HashMap<&str, (usize, DateTime<Utc>)> = HashMap::new();
        for p in sessions {
            // Öneriler gibi: araya `MERGE_GAP`'ten uzun boşluk ya da elle bölme girince yeni küme.
            let (i, end) = match open.get(p.project.as_str()) {
                Some(&(i, end)) if p.start - end <= MERGE_GAP && !p.block_start => {
                    (i, end.max(p.end))
                }
                _ => {
                    whole.push((p.project.as_str(), Vec::new()));
                    (whole.len() - 1, p.end)
                }
            };
            whole[i].1.push((p.start, p.end));
            open.insert(p.project.as_str(), (i, end));
        }
    }
    let touches = |a: &[Interval], b: &[Interval]| {
        a.iter()
            .any(|&(x, y)| b.iter().any(|&(c, d)| x < d && c < y))
    };

    // Kaydedilmiş satırın artığı mı: oturumlarda satırla aynı kümedeki iş (satır kaydedilirken
    // süren işin birkaç dakikası), toplantıda aynı toplantının ucu. Kaydedilmeden önce de ayrı
    // satır olan iş (toplantının ya da elle bölünmüş bloğun yanındaki) artık değildir. Satırın
    // kapladığı aralığa sonradan atanmış en az `MIN_ENTRY` iş de artık değildir. Başka takvim
    // bloğundaki iş de artık değildir: gönderilen her blok kendi satırına girer (yakında
    // kaydedilmiş satır olsa da kısa blok kaybolmaz).
    let remainder = |r: &Run| {
        if r.meeting {
            return r.trimmed;
        }
        cuts.get(r.project.as_str()).is_some_and(|(cut, hulls)| {
            let near = whole
                .iter()
                .filter(|(p, spans)| *p == r.project && touches(spans, &r.spans))
                .any(|(_, spans)| touches(spans, cut));
            let inside: Duration = r
                .spans
                .iter()
                .flat_map(|&(a, b)| hulls.iter().map(move |&(c, d)| (a.max(c), b.min(d))))
                .filter(|(a, b)| b > a)
                .map(|(a, b)| b - a)
                .sum();
            let same_block = r
                .blocks
                .iter()
                .all(|b| touches(cut, std::slice::from_ref(b)));
            near && same_block && inside < MIN_ENTRY
        })
    };
    let mut out: Vec<TimesheetEntry> = runs
        .into_iter()
        .filter(|r| r.worked >= MIN_ENTRY && (r.worked >= MIN_REMAINDER || !remainder(r)))
        .map(|r| {
            let mapping = sheet.mapping(&r.project);
            let name = project_names.get(&r.project).cloned().unwrap_or_default();
            let base_division = mapping
                .map(|m| m.division.trim())
                .filter(|d| !d.is_empty())
                .map_or(name, str::to_string);
            let explicit_project_party = mapping
                .and_then(|m| m.party.as_deref())
                .map(str::trim)
                .filter(|p| !p.is_empty());
            let base_party = explicit_project_party
                .map(str::to_string)
                .unwrap_or_else(|| sheet.default_party.clone());
            // Kullanıcının plan bloğuna/toplantıya yazdığı tekil ad bozulmadan (köşeli parantez
            // kırpılmadan veya "Home" gibi adlar silinmeden) korunur.
            let details = if r.names.len() == 1 && r.blocks.len() == 1 {
                r.names
                    .into_keys()
                    .next()
                    .map(|s| s.trim().to_string())
                    .unwrap_or_default()
            } else {
                describe(if r.names.is_empty() {
                    r.titles
                } else {
                    r.names
                })
            };
            // Hazır açıklama yalnızca boş kalan açıklamayı doldurur: başlıklardan çıkan metin
            // (iş anahtarı, belge adı) projenin genel metninden daha bilgilendiricidir; boş
            // satır ise aktarılamaz. Doldurulan metin elle değiştirilebilir.
            let details = match mapping.and_then(|m| m.default_details.as_deref()) {
                Some(text) if details.trim().is_empty() => text.trim().to_string(),
                _ => details,
            };
            let local = r.start.with_timezone(&Local);
            let date = local.date_naive();
            let (division, party) = infer_division_and_party(
                &RowInferenceInput {
                    project_id: &r.project,
                    date,
                    kind: r.kind,
                    details: &details,
                    signal: r.signal.as_ref(),
                    base_division: &base_division,
                    base_party: &base_party,
                    has_explicit_project_party: explicit_project_party.is_some(),
                },
                sheet,
                hints,
            );
            let worked = r.worked.num_seconds() as f64 / 3600.0;
            TimesheetEntry {
                date,
                start: local.time().with_nanosecond(0).unwrap_or(local.time()),
                hours: round_quarter(worked),
                actual_hours: Some(worked),
                kind: r.kind,
                details,
                party,
                project_id: r.project,
                division,
                coverage: Some(to_coverage(&coalesce(r.spans))),
            }
        })
        .collect();
    out.sort_by(|a, b| a.start.cmp(&b.start).then(a.division.cmp(&b.division)));
    out
}

struct RowInferenceInput<'a> {
    project_id: &'a str,
    date: NaiveDate,
    kind: EntryKind,
    details: &'a str,
    signal: Option<&'a MeetingSignal>,
    base_division: &'a str,
    base_party: &'a str,
    has_explicit_project_party: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MeetingPartySignal {
    External,
    InternalOnly,
    Unknown,
}

fn norm_row_key(text: &str) -> String {
    crate::search::fold(text)
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// Başlıkta ya da birim adında iç koordinasyon toplantısı (`Int Sync`, `Internal Sync`,
/// `Int.Work.Sync.`, `İç Sync`) geçiyor mu?
pub(crate) fn has_internal_sync_cue(text: &str) -> bool {
    let folded = crate::search::fold(text);
    let words: Vec<&str> = folded
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect();
    words
        .windows(2)
        .any(|w| matches!(w, ["int" | "internal" | "ic", "sync"]))
        || words
            .windows(3)
            .any(|w| matches!(w, ["int" | "internal", "work", "sync"]))
}

fn internal_sync_division(sheet: &Timesheet) -> Option<String> {
    sheet
        .divisions
        .iter()
        .find(|d| has_internal_sync_cue(d))
        .cloned()
        .or_else(|| {
            sheet
                .projects
                .iter()
                .map(|m| m.division.trim())
                .find(|d| !d.is_empty() && has_internal_sync_cue(d))
                .map(str::to_string)
        })
}

fn canonical_division(sheet: &Timesheet, base_division: &str, candidate: &str) -> Option<String> {
    let c = candidate.trim();
    if c.is_empty() {
        return None;
    }
    if c.eq_ignore_ascii_case(base_division) {
        return Some(base_division.to_string());
    }
    if let Some(d) = sheet.divisions.iter().find(|d| d.eq_ignore_ascii_case(c)) {
        return Some(d.clone());
    }
    if let Some(m) = sheet
        .projects
        .iter()
        .find(|m| !m.division.trim().is_empty() && m.division.trim().eq_ignore_ascii_case(c))
    {
        return Some(m.division.trim().to_string());
    }
    sheet.divisions.is_empty().then(|| c.to_string())
}

fn canonical_party(sheet: &Timesheet, base_party: &str, candidate: &str) -> Option<String> {
    let c = candidate.trim();
    if c.is_empty() {
        return None;
    }
    if c.eq_ignore_ascii_case(base_party) {
        return Some(base_party.to_string());
    }
    if let Some(p) = sheet.parties.iter().find(|p| p.eq_ignore_ascii_case(c)) {
        return Some(p.clone());
    }
    let company = sheet.company.trim();
    if !company.is_empty() && c.eq_ignore_ascii_case(company) {
        return Some(company.to_string());
    }
    sheet.parties.is_empty().then(|| c.to_string())
}

/// Çizelgenin varsayılan (iç) tarafı dışındaki müşteri/karşı taraf değeri (örn. `"Togg"`).
fn external_party_of(sheet: &Timesheet, base_party: &str) -> Option<String> {
    let company = sheet.company.trim();
    if !company.is_empty() && !company.eq_ignore_ascii_case(base_party) {
        if let Some(p) = sheet
            .parties
            .iter()
            .find(|p| p.eq_ignore_ascii_case(company))
        {
            return Some(p.clone());
        }
        let folded_company = crate::search::fold(company);
        if !folded_company.is_empty()
            && let Some(p) = sheet.parties.iter().find(|p| {
                !p.eq_ignore_ascii_case(base_party)
                    && crate::search::fold(p).contains(&folded_company)
            })
        {
            return Some(p.clone());
        }
        if sheet.parties.is_empty() {
            return Some(company.to_string());
        }
    }
    let others: Vec<&String> = sheet
        .parties
        .iter()
        .filter(|p| !p.eq_ignore_ascii_case(base_party))
        .collect();
    if others.len() == 1 {
        return Some(others[0].clone());
    }
    (!company.is_empty() && !company.eq_ignore_ascii_case(base_party)).then(|| company.to_string())
}

fn meeting_party_signal(
    sig: &MeetingSignal,
    sheet: &Timesheet,
    base_party: &str,
    hints: &RowHints,
) -> MeetingPartySignal {
    let mut biz_domains: Vec<String> = Vec::new();
    for email in sig.attendees.iter().chain(&sig.organizer) {
        if let Some(d) = crate::meeting_suggest::domain_of(email)
            && !crate::meeting_suggest::is_public_domain(&d)
            && !biz_domains.contains(&d)
        {
            biz_domains.push(d);
        }
    }

    let company = sheet.company.trim();
    let company_label = (!company.is_empty() && !company.eq_ignore_ascii_case(base_party))
        .then(|| crate::search::fold(company))
        .filter(|c| c.chars().count() >= 3);
    if let Some(ref cl) = company_label
        && biz_domains.iter().any(|d| {
            d.split('.')
                .next()
                .is_some_and(|first| crate::search::fold(first) == *cl)
        })
    {
        return MeetingPartySignal::External;
    }

    let mut own_domains = hints.own_domains.clone();
    let base_label = crate::search::fold(base_party.trim());
    if base_label.chars().count() >= 3 {
        for d in &biz_domains {
            if d.split('.')
                .next()
                .is_some_and(|first| crate::search::fold(first) == base_label)
            {
                own_domains.insert(d.clone());
            }
        }
    }
    if let Some(ref cl) = company_label {
        own_domains.retain(|d| {
            !d.split('.')
                .next()
                .is_some_and(|first| crate::search::fold(first) == *cl)
        });
    }

    if !own_domains.is_empty() && !biz_domains.is_empty() {
        if biz_domains.iter().any(|d| !own_domains.contains(d)) {
            return MeetingPartySignal::External;
        }
        if !sig.attendees.is_empty() && biz_domains.iter().all(|d| own_domains.contains(d)) {
            return MeetingPartySignal::InternalOnly;
        }
    }

    if sig.external_tenant {
        return MeetingPartySignal::External;
    }
    if let (Some(own_tid), Some(tid)) = (&hints.own_teams_tenant, &sig.teams_tenant_id)
        && !own_tid.eq_ignore_ascii_case(tid)
    {
        return MeetingPartySignal::External;
    }
    MeetingPartySignal::Unknown
}

fn best_vote(votes: HashMap<String, (f64, NaiveDate)>) -> Option<String> {
    votes
        .into_iter()
        .max_by(|a, b| {
            a.1.0
                .total_cmp(&b.1.0)
                .then(a.1.1.cmp(&b.1.1))
                .then_with(|| b.0.cmp(&a.0))
        })
        .map(|(k, _)| k)
}

fn infer_division_and_party(
    inp: &RowInferenceInput<'_>,
    sheet: &Timesheet,
    hints: &RowHints,
) -> (String, String) {
    let is_meeting = inp.kind != EntryKind::Working;
    let details_key = norm_row_key(inp.details);
    let subject_key = inp
        .signal
        .map(|s| norm_row_key(&s.subject))
        .filter(|k| !k.is_empty() && *k != details_key);

    let mut div_votes: HashMap<String, (f64, NaiveDate)> = HashMap::new();
    let mut party_votes: HashMap<String, (f64, NaiveDate)> = HashMap::new();

    if !details_key.is_empty() || subject_key.is_some() {
        for h in &hints.history {
            if h.project_id != inp.project_id || (h.kind != EntryKind::Working) != is_meeting {
                continue;
            }
            if h.date == inp.date && !h.exported {
                continue;
            }
            let hk = norm_row_key(&h.details);
            if hk.is_empty() || (hk != details_key && subject_key.as_deref() != Some(hk.as_str())) {
                continue;
            }
            let days_ago = (inp.date - h.date).num_days().abs() as f64;
            let weight = 1.0 / (1.0 + days_ago / 60.0);
            if let Some(div) = canonical_division(sheet, inp.base_division, &h.division) {
                let slot = div_votes.entry(div).or_insert((0.0, h.date));
                slot.0 += weight;
                slot.1 = slot.1.max(h.date);
            }
            if let Some(pty) = canonical_party(sheet, inp.base_party, &h.party) {
                let slot = party_votes.entry(pty).or_insert((0.0, h.date));
                slot.0 += weight;
                slot.1 = slot.1.max(h.date);
            }
        }
    }

    let hist_division = best_vote(div_votes);
    let hist_party = best_vote(party_votes);
    let sync_cue = has_internal_sync_cue(inp.details)
        || inp
            .signal
            .is_some_and(|s| has_internal_sync_cue(&s.subject));

    let division = if sync_cue && let Some(int_div) = internal_sync_division(sheet) {
        match &hist_division {
            Some(hd) if !hd.eq_ignore_ascii_case(inp.base_division) => hd.clone(),
            _ => int_div,
        }
    } else {
        hist_division.unwrap_or_else(|| inp.base_division.to_string())
    };

    let party = if inp.has_explicit_project_party {
        inp.base_party.to_string()
    } else {
        let sig_state = if is_meeting {
            inp.signal
                .map(|s| meeting_party_signal(s, sheet, inp.base_party, hints))
                .unwrap_or(MeetingPartySignal::Unknown)
        } else {
            MeetingPartySignal::Unknown
        };
        match sig_state {
            MeetingPartySignal::External => match &hist_party {
                Some(hp) if !hp.eq_ignore_ascii_case(inp.base_party) => hp.clone(),
                _ => external_party_of(sheet, inp.base_party)
                    .unwrap_or_else(|| inp.base_party.to_string()),
            },
            MeetingPartySignal::InternalOnly => inp.base_party.to_string(),
            MeetingPartySignal::Unknown => {
                if sync_cue {
                    match hist_party {
                        Some(hp) if !hp.eq_ignore_ascii_case(inp.base_party) => hp,
                        _ => inp.base_party.to_string(),
                    }
                } else {
                    hist_party.unwrap_or_else(|| inp.base_party.to_string())
                }
            }
        }
    };

    (division, party)
}

/// Aralıkları bilinmeyen eski satırların (önceki sürümde onaylanan ya da aktarılan) işini
/// önerilerden düşer: aynı gün ve saatte (dakikasıyla) başlayan öneri varsa eski satırın gerçek
/// süresi (yoksa yazılan saat) önce ondan düşülür (türü elle değiştirilmiş toplantı satırı yine
/// kendi toplantısını kapsar); kalanı her (proje, tür) için o türün en erken önerilerinden
/// düşülür. Yalnızca artan süre kalır (eski + önerilen = takip edilen); kalanın saati yeniden
/// yuvarlanır. Satırın saati ya da süresi elle değiştirilmiş olsa da iş ikinci kez önerilmez.
/// Kısmen düşülen önerinin kalanı `MIN_REMAINDER`'dan kısaysa atılır, değilse başlangıcı ve
/// aralıkları düşülen süre kadar ileri alınır.
pub fn without_legacy(
    proposed: &[TimesheetEntry],
    legacy: &[TimesheetEntry],
) -> Vec<TimesheetEntry> {
    let min_rest = MIN_REMAINDER.num_seconds() as f64 / 3600.0;
    let mut sorted: Vec<&TimesheetEntry> = proposed.iter().collect();
    sorted.sort_by_key(|e| e.start);
    let minute = |t: NaiveTime| (t.hour(), t.minute());
    // Önerilerden düşülen süre; aynı saatte başlayan eski satırlar önce.
    let mut used: Vec<f64> = vec![0.0; sorted.len()];
    let mut budget: HashMap<(&str, EntryKind), f64> = HashMap::new();
    for x in legacy {
        let mut left = x.worked();
        if let Some(i) = sorted.iter().enumerate().position(|(i, e)| {
            e.project_id == x.project_id
                && e.date == x.date
                && minute(e.start) == minute(x.start)
                && used[i] < e.worked()
        }) {
            let take = left.min(sorted[i].worked() - used[i]);
            used[i] += take;
            left -= take;
        }
        *budget.entry((x.project_id.as_str(), x.kind)).or_default() += left;
    }
    let mut out = Vec::new();
    for (e, before) in sorted.into_iter().zip(used) {
        let left = budget.entry((e.project_id.as_str(), e.kind)).or_default();
        let more = left.min(e.worked() - before);
        *left -= more;
        let used = before + more;
        let rest = e.worked() - used;
        if used == 0.0 {
            out.push(e.clone());
        } else if rest >= min_rest {
            let shift = Duration::seconds((used * 3600.0).round() as i64);
            let (shifted, wrapped) = e.start.overflowing_add_signed(shift);
            let start = if wrapped > 0 {
                NaiveTime::from_hms_opt(23, 59, 0).unwrap()
            } else {
                shifted
            };
            out.push(TimesheetEntry {
                start,
                hours: round_quarter(rest),
                actual_hours: Some(rest),
                coverage: e
                    .coverage
                    .as_deref()
                    .map(|c| to_coverage(&skip_front(&from_coverage(c), shift))),
                ..e.clone()
            });
        }
    }
    out.sort_by(|a, b| a.start.cmp(&b.start).then(a.division.cmp(&b.division)));
    out
}

/// Aralıkların ilk `skip` kadarını atar.
fn skip_front(spans: &[Interval], mut skip: Duration) -> Vec<Interval> {
    let mut out = Vec::new();
    for &(a, b) in spans {
        let len = b - a;
        if skip >= len {
            skip -= len;
        } else {
            out.push((a + skip, b));
            skip = Duration::zero();
        }
    }
    out
}

/// `spans` aralıklarında projenin bugün hâlâ zaman çizelgesine giren süresi ve aralıkları.
/// Kaydedilmiş satırın aralıklarındaki süre azaldıysa iş raporda başka projeye ya da projesize
/// alınmış (ya da toplantı değişmiş) demektir.
pub fn still_covered(pieces: &[Piece], project: &str, spans: &[Interval]) -> Vec<Interval> {
    let spans = coalesce(spans.to_vec());
    coalesce(
        pieces
            .iter()
            .filter(|p| p.project == project)
            .flat_map(|p| intersect(p.start, p.end, &spans))
            .collect(),
    )
}

/// Kaydedilmiş satır takipte değiştiyse projede kalan süre (saat): satırın aralıklarındaki
/// süre `STALE_SLACK`'ten fazla azalmış. Elle eklenen ve eski satırlar değişmez.
pub fn stale_hours(pieces: &[Piece], entry: &TimesheetEntry) -> Option<f64> {
    stale_hours_with(pieces, entry, &[])
}

/// [`stale_hours`]; `taken` aralıkları (aynı işi kapsayan, önce gelen satırlarınki) da düşülür.
pub fn stale_hours_with(
    pieces: &[Piece],
    entry: &TimesheetEntry,
    taken: &[Interval],
) -> Option<f64> {
    let spans = entry.spans();
    if spans.is_empty() {
        return None;
    }
    let left = total(&left_of(pieces, entry, taken));
    let hours = left.num_seconds() as f64 / 3600.0;
    (total(&spans) - left > STALE_SLACK).then_some(hours)
}

/// Takipte değişen satırın yeni hali: aralıkları projede kalan süreye iner, gerçek süre ve
/// (yuvarlanmış) saat ondan hesaplanır; başlangıç elle değiştirilmediyse ilk kalan ana kayar.
/// Projede `MIN_ENTRY`'den az süre kaldıysa `None` (birkaç saniye çeyrek saate yuvarlanıp
/// satır olarak kalmasın; öneriler de bu kadar kısa satır çıkarmaz).
pub fn refreshed(pieces: &[Piece], entry: &TimesheetEntry) -> Option<TimesheetEntry> {
    refreshed_with(pieces, entry, &[])
}

/// [`refreshed`]; `taken` aralıkları (aynı işi kapsayan, önce gelen satırlarınki) da düşülür.
pub fn refreshed_with(
    pieces: &[Piece],
    entry: &TimesheetEntry,
    taken: &[Interval],
) -> Option<TimesheetEntry> {
    narrowed(entry, left_of(pieces, entry, taken))
}

/// Satırın aralıklarında projede hâlâ kalan ve `taken`ın kapsamadığı süre.
fn left_of(pieces: &[Piece], entry: &TimesheetEntry, taken: &[Interval]) -> Vec<Interval> {
    taken.iter().fold(
        still_covered(pieces, &entry.project_id, &entry.spans()),
        |left, &cut| subtract(left, cut),
    )
}

/// Satırın aralıkları `left`e (satırın aralıklarının ayrık, sıralı bir parçası) indiğinde yeni
/// hali ([`refreshed`] gibi); `MIN_ENTRY`'den az süre kaldıysa `None`.
pub fn narrowed(entry: &TimesheetEntry, left: Vec<Interval>) -> Option<TimesheetEntry> {
    let spans = entry.spans();
    if total(&left) < MIN_ENTRY {
        return None;
    }
    let first = *left.first()?;
    let worked = total(&left).num_seconds() as f64 / 3600.0;
    let start = match spans.first() {
        Some((was, _)) if minute(was.with_timezone(&Local).time()) == minute(entry.start) => {
            first.0.with_timezone(&Local).time().with_nanosecond(0)?
        }
        _ => entry.start,
    };
    Some(TimesheetEntry {
        start,
        hours: round_quarter(worked),
        actual_hours: Some(worked),
        coverage: Some(to_coverage(&left)),
        ..entry.clone()
    })
}

fn minute(t: NaiveTime) -> (u32, u32) {
    (t.hour(), t.minute())
}

/// Firmanın dosyasındaki (Excel ya da Sheets) bir kayıt satırı: Kum'un aktardığı ya da elle
/// girilmiş.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRow {
    /// Dosyadaki satır numarası (yazarken ipucu; satır kaymışsa içeriğinden bulunur).
    pub row: u32,
    pub date: NaiveDate,
    pub start: Option<NaiveTime>,
    pub hours: Option<f64>,
    #[serde(default)]
    pub invalid_hours: bool,
    #[serde(default)]
    pub suggested_hours: Option<f64>,
    pub kind: String,
    pub details: String,
    pub party: String,
    pub division: String,
    pub consultant: String,
}

impl FileRow {
    /// Kum'un satırının dosyadaki hali (`row`: bilinen satır numarası ya da 0).
    pub fn of(e: &TimesheetEntry, row: u32) -> Self {
        Self {
            row,
            date: e.date,
            start: Some(e.start),
            hours: Some(e.hours),
            invalid_hours: false,
            suggested_hours: None,
            kind: e.kind.label().to_string(),
            details: e.details.trim().to_string(),
            party: e.party.trim().to_string(),
            division: e.division.trim().to_string(),
            consultant: String::new(),
        }
    }

    fn same_start(&self, e: &TimesheetEntry) -> bool {
        self.date == e.date && self.start.map(minute) == Some(minute(e.start))
    }

    /// Kum'un satırıyla birebir aynı (dosyaya yazıldığı gibi duruyor).
    pub fn matches(&self, e: &TimesheetEntry) -> bool {
        self.same_start(e)
            && self.hours.is_some_and(|h| (h - e.hours).abs() < 1e-6)
            && self.kind.trim() == e.kind.label()
            && self.details.trim() == e.details.trim()
            && self.party.trim() == e.party.trim()
            && self.division.trim().eq_ignore_ascii_case(e.division.trim())
    }

    /// Kum'un satırı dosyada değiştirilmiş hali olabilir: aynı gün ve başlangıç; açıklama aynı
    /// (birimi dosyada değiştirilmiş olabilir) ya da tür ve birim aynı. Yalnızca türü tutan,
    /// birimi başka bir satır aynı saatte elle girilmiş başka bir iştir; eşlenseydi değerleri
    /// Kum'daki kaydın üzerine yazılırdı ([`FileRow::apply`]).
    fn near(&self, e: &TimesheetEntry) -> bool {
        self.same_start(e)
            && (self.details.trim() == e.details.trim()
                || (self.kind.trim() == e.kind.label()
                    && self.division.trim().eq_ignore_ascii_case(e.division.trim())))
    }

    /// Kum'un satırı dosyadaki değerleriyle (tür tanınmıyorsa ya da başlangıç ya da saat boşsa
    /// `None`). Proje, gerçek süre ve aralıklar Kum'da kalır.
    pub fn apply(&self, e: &TimesheetEntry) -> Option<TimesheetEntry> {
        let kind = match self.kind.trim() {
            "Working" => EntryKind::Working,
            "Online" => EntryKind::Online,
            "F2F" => EntryKind::F2F,
            _ => return None,
        };
        Some(TimesheetEntry {
            date: self.date,
            start: self.start?,
            hours: self.hours.filter(|h| *h > 0.0 && *h <= 24.0)?,
            kind,
            details: self.details.trim().to_string(),
            party: self.party.trim().to_string(),
            division: self.division.trim().to_string(),
            ..e.clone()
        })
    }
}

/// Dosyanın satırlarını Kum'un aktardığı satırlarla eşler: her dosya satırı için eşlendiği
/// Kum satırının sırası. Önce birebir aynı olanlar, sonra dosyada değiştirilmiş olabilecekler
/// ([`FileRow::near`]); bir satır en çok bir satırla eşlenir. Eşlenmeyen dosya satırı Kum dışında
/// girilmiştir; eşlenmeyen Kum satırı dosyada silinmiş ya da başlangıcı değiştirilmiştir.
pub fn link_file_rows(rows: &[FileRow], entries: &[&TimesheetEntry]) -> Vec<Option<usize>> {
    let mut out = vec![None; rows.len()];
    let mut used = vec![false; entries.len()];
    let passes: [fn(&FileRow, &TimesheetEntry) -> bool; 2] = [FileRow::matches, FileRow::near];
    for pass in passes {
        for (i, row) in rows.iter().enumerate() {
            if out[i].is_some() {
                continue;
            }
            if let Some(j) = (0..entries.len()).find(|&j| !used[j] && pass(row, entries[j])) {
                used[j] = true;
                out[i] = Some(j);
            }
        }
    }
    out
}

/// Birleştirme reddedilir: satırlar aynı güne ve projeye ait değil ya da ikiden az.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum MergeError {
    #[error("birleştirmek için en az iki satır seç")]
    TooFew,
    #[error("yalnızca aynı günün satırları birleştirilir")]
    Days,
    #[error("yalnızca aynı projenin satırları birleştirilir")]
    Projects,
}

/// Satırları tek satırda birleştirir (aynı gün ve proje): en erken başlangıç, toplam süre ve
/// aralıklar; tür, taraf ve birim en çok saati olanınki (eşitlikte erkenin), açıklamalar
/// sırayla ve tekrarsız. Saat, satırların saati süreden yuvarlandıysa toplam sürenin
/// yuvarlanmışıdır (küçük parçaların ayrı ayrı yukarı yuvarlanması birikmesin); biri elle
/// değiştirildiyse saatlerin toplamı. Aralıkları bilinmeyen eski satır varsa sonuç da öyledir
/// (işi saatiyle düşülmeye devam eder).
pub fn merge(rows: &[TimesheetEntry]) -> Result<TimesheetEntry, MergeError> {
    let mut rows: Vec<&TimesheetEntry> = rows.iter().collect();
    rows.sort_by_key(|e| e.start);
    let (Some(first), true) = (rows.first().copied(), rows.len() >= 2) else {
        return Err(MergeError::TooFew);
    };
    if rows.iter().any(|e| e.date != first.date) {
        return Err(MergeError::Days);
    }
    if rows.iter().any(|e| e.project_id != first.project_id) {
        return Err(MergeError::Projects);
    }
    let rounded = rows
        .iter()
        .all(|e| (e.hours - round_quarter(e.worked())).abs() < 1e-9);
    let per_row_spans = rows
        .iter()
        .map(|e| e.coverage.as_deref().map(from_coverage))
        .collect::<Option<Vec<_>>>();
    // Elle eklenen satırların kaplaması boştur (`Some(vec![])`); tüm satırların dolu
    // kaplaması yoksa çakışmasız toplamı yalnızca kaplama üzerinden hesaplamak elle
    // eklenen saati siler.
    let all_tracked = per_row_spans
        .as_ref()
        .is_some_and(|all| all.iter().all(|s| !s.is_empty()));
    let coalesced = per_row_spans.map(|all| coalesce(all.concat()));
    // Tüm birleştirilen satırların dolu kaplama aralığı biliniyorsa çakışan kısımlar iki kez sayılmaz.
    let worked: f64 = match &coalesced {
        Some(spans) if all_tracked && !spans.is_empty() => {
            total(spans).num_milliseconds() as f64 / 3_600_000.0
        }
        _ => rows.iter().map(|e| e.worked()).sum(),
    };
    let hours = if rounded {
        round_quarter(worked)
    } else {
        rows.iter().map(|e| e.hours).sum()
    };
    let mut details: Vec<&str> = Vec::new();
    for e in &rows {
        let d = e.details.trim();
        if !d.is_empty() && !details.iter().any(|x| x.to_lowercase() == d.to_lowercase()) {
            details.push(d);
        }
    }
    let coverage = coalesced.map(|spans| to_coverage(&spans));
    Ok(TimesheetEntry {
        date: first.date,
        start: first.start,
        hours,
        actual_hours: rows
            .iter()
            .any(|e| e.actual_hours.is_some())
            .then_some(worked),
        kind: dominant(&rows, |e| e.kind),
        details: details.join("; "),
        party: dominant(&rows, |e| e.party.clone()),
        project_id: first.project_id.clone(),
        division: dominant(&rows, |e| e.division.clone()),
        coverage,
    })
}

/// Satırların saatine göre en ağır değer; eşitlikte ilk görülen (satırlar başlangıca göre sıralı).
fn dominant<K: PartialEq>(rows: &[&TimesheetEntry], key: impl Fn(&TimesheetEntry) -> K) -> K {
    let mut totals: Vec<(K, f64)> = Vec::new();
    for e in rows {
        let k = key(e);
        match totals.iter_mut().find(|(x, _)| *x == k) {
            Some((_, h)) => *h += e.hours,
            None => totals.push((k, e.hours)),
        }
    }
    let mut best = 0;
    for (i, (_, h)) in totals.iter().enumerate().skip(1) {
        if *h > totals[best].1 + 1e-9 {
            best = i;
        }
    }
    totals.swap_remove(best).0
}

#[cfg(test)]
mod tests;
