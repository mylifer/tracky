//! Kategoriler, projeler ve oturumları bunlara bağlayan kurallar.
//!
//! Sınıflandırma kayıt anında değil sorgu anında yapılır; böylece bir kural
//! değiştiğinde geçmiş veriler de yeni kurala göre raporlanır.

use serde::{Deserialize, Serialize};

use crate::model::Session;

/// Kategori bir uygulama grubudur (İletişim, Geliştirme...); proje ise
/// pencere başlığından tanınan, uygulamalar arası bir iştir (örn. "fintrack").
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TagKind {
    Category,
    Project,
}

impl TagKind {
    pub fn as_str(self) -> &'static str {
        match self {
            TagKind::Category => "category",
            TagKind::Project => "project",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "category" => Some(TagKind::Category),
            "project" => Some(TagKind::Project),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tag {
    pub id: String,
    pub kind: TagKind,
    pub name: String,
    /// Kategorik paletteki sabit yuva (1-8). Renk sıraya göre değil varlığa göre atanır.
    pub color: u8,
}

/// Müşteri: projeler bir müşteriye bağlanabilir (raporda müşteri bazında toplam).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Client {
    pub id: String,
    pub name: String,
}

/// Kuralın neye baktığı.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuleField {
    /// Uygulama kimliği eşitliği (macOS bundle id ya da Windows exe adı/yolu).
    /// Sonu `*` ile biten desen önek eşleşmesidir (örn. `com.jetbrains.*`).
    App,
    /// Pencere başlığı deseni içeriyor mu (büyük/küçük harf duyarsız).
    Title,
    /// Tarayıcıdaki adres: `github.com` alan adına ve alt alan adlarına, `github.com/firma`
    /// yalnızca o yolun altına uyar ([`crate::url_util::pattern_matches`]).
    Domain,
}

impl RuleField {
    pub fn as_str(self) -> &'static str {
        match self {
            RuleField::App => "app",
            RuleField::Title => "title",
            RuleField::Domain => "domain",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "app" => Some(RuleField::App),
            "title" => Some(RuleField::Title),
            "domain" => Some(RuleField::Domain),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rule {
    pub id: String,
    pub tag_id: String,
    pub field: RuleField,
    pub pattern: String,
}

/// Kuralların baktığı alanlar, küçük harfe çevrilmiş (başlık [`crate::search::fold`] ile).
struct Subject<'a> {
    app_id: &'a str,
    title: &'a str,
    /// Tarayıcı adresinin `alan/yol` biçimi ([`crate::url_util::host_path`]).
    address: Option<&'a str>,
}

impl Rule {
    pub fn matches(&self, app_id: &str, title: &str) -> bool {
        self.matches_lower(
            &self.prepared_pattern(),
            &Subject {
                app_id: &app_id.to_lowercase(),
                title: &crate::search::fold(title),
                address: None,
            },
        )
    }

    /// Karşılaştırmaya hazır desen: başlık deseni Türkçe I/İ/ı farkı gözetmeden
    /// ([`crate::search::fold`]), adres deseni adresle aynı `alan/yol` biçiminde
    /// ([`crate::url_util::normalize_pattern`]; eski sürümde kaydedilmiş desenler de),
    /// uygulama deseni yalnızca küçük harfe çevrilir.
    pub fn prepared_pattern(&self) -> String {
        match self.field {
            RuleField::Title => crate::search::fold(&self.pattern),
            RuleField::Domain => crate::url_util::normalize_pattern(&self.pattern)
                .unwrap_or_else(|| self.pattern.to_lowercase()),
            RuleField::App => self.pattern.to_lowercase(),
        }
    }

    /// Oturum (adresiyle birlikte) kurala uyuyor mu? `pattern` kuralın
    /// [`Rule::prepared_pattern`] ile hazırlanmış desenidir.
    pub fn matches_session(&self, pattern: &str, session: &Session) -> bool {
        let address = session.url.as_deref().and_then(crate::url_util::host_path);
        self.matches_lower(
            pattern,
            &Subject {
                app_id: &session.app_id.to_lowercase(),
                title: &crate::search::fold(&session.title),
                address: address.as_deref(),
            },
        )
    }

    /// Desen ve girdiler önceden küçük harfe çevrilmiş olarak (sınıflandırıcı
    /// desenleri bir kez çevirir, her oturum için değil).
    fn matches_lower(&self, pattern: &str, subject: &Subject) -> bool {
        match self.field {
            RuleField::App => app_matches(pattern, subject.app_id),
            RuleField::Title => !pattern.is_empty() && subject.title.contains(pattern),
            RuleField::Domain => subject
                .address
                .is_some_and(|a| crate::url_util::pattern_matches(pattern, a)),
        }
    }
}

/// Daha yüksek öncelikli `earlier` kuralı, `later` kuralının eşleştiği her oturumda mutlaka
/// eşleşiyorsa `later` tamamen gölgeleniyordur.
fn rule_shadows(earlier: &Rule, pat_e: &str, later: &Rule, pat_l: &str) -> bool {
    if earlier.field != later.field {
        return false;
    }
    if pat_e == pat_l {
        return true;
    }
    match earlier.field {
        RuleField::Title => !pat_e.is_empty() && pat_l.contains(pat_e),
        RuleField::App => {
            if let Some(prefix) = pat_e.strip_suffix('*') {
                !prefix.is_empty() && pat_l.starts_with(prefix)
            } else {
                false
            }
        }
        RuleField::Domain => crate::url_util::pattern_matches(pat_e, pat_l),
    }
}

/// Windows'ta `app_id` tam exe yoludur; desen yalnızca exe adı da olabilir.
/// İkisi de küçük harfli gelir.
pub(crate) fn app_matches(pattern: &str, id: &str) -> bool {
    let exe = id.rsplit(['\\', '/']).next().unwrap_or(id);
    match pattern.strip_suffix('*') {
        Some(prefix) if !prefix.is_empty() => id.starts_with(prefix) || exe.starts_with(prefix),
        Some(_) => false,
        None => id == pattern || exe == pattern,
    }
}

/// Oturuma elle verilen "proje yok": proje kuralına uysa da bir projeye sayılmaz. Senkronize
/// edilen sütun UUID olduğu için boş UUID.
pub const NO_PROJECT: &str = "00000000-0000-0000-0000-000000000000";

/// Bir oturumun kategorisi ve projesi.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Classification {
    pub category: Option<String>,
    pub project: Option<String>,
}

/// Kural simülatöründe eşleşen tek bir kural.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleMatch {
    pub rule: Rule,
    pub kind: TagKind,
    /// Kendi türünde (kategori ya da proje) öncelik sırasına göre ilk eşleşen mi?
    pub winner: bool,
}

/// Bir pencere/adres için hangi kuralların öncelik sırasıyla eşleştiği.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleExplanation {
    pub category: Option<String>,
    pub project: Option<String>,
    pub matches: Vec<RuleMatch>,
}

/// Kural denetiminde bulunan sorun türü.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuleAuditReason {
    /// Daha yüksek öncelikli başka bir kural tarafından tamamen gölgeleniyor.
    Shadowed,
    /// İncelenen dönemde hiçbir oturumla eşleşmedi.
    Unused,
}

/// Kural denetçisinin işaretlediği tek bir kural.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleAuditIssue {
    pub rule: Rule,
    pub kind: TagKind,
    pub reason: RuleAuditReason,
    /// Gölgeleniyorsa onu ezen yüksek öncelikli kural.
    pub shadowed_by: Option<Rule>,
    pub matched_sessions: usize,
}

/// Son `days` günlük kural denetimi özeti.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleAuditReport {
    pub days: u32,
    pub issues: Vec<RuleAuditIssue>,
}

type ClassifyKey = (String, String, Option<String>);

/// Kuralları önceliğe göre dizer: adres ve başlık kuralları uygulama kurallarından
/// daha özeldir ve önce denenir (örn. Safari'de "Google E-Tablolar" → Ofis).
pub struct Classifier {
    /// (kural, [`Rule::prepared_pattern`] ile hazırlanmış desen)
    category_rules: Vec<(Rule, String)>,
    project_rules: Vec<(Rule, String)>,
    /// Var olan kategoriler: silinmiş bir kategoriye verilmiş elle atama yok sayılır.
    categories: std::collections::HashSet<String>,
    /// Var olan projeler: silinmiş bir projeye verilmiş elle atama yok sayılır.
    projects: std::collections::HashSet<String>,
    /// Aynı `(app_id, title, address)` üçlüsünü 100k+ oturumda tekrar kural taramasından kurtarır.
    cache: std::cell::RefCell<std::collections::HashMap<ClassifyKey, Classification>>,
}

impl Classifier {
    pub fn new(tags: &[Tag], rules: &[Rule]) -> Self {
        let kind_of = |tag_id: &str| tags.iter().find(|t| t.id == tag_id).map(|t| t.kind);
        let mut category_rules = Vec::new();
        let mut project_rules = Vec::new();
        for rule in rules {
            match kind_of(&rule.tag_id) {
                Some(TagKind::Category) => category_rules.push(rule.clone()),
                Some(TagKind::Project) => project_rules.push(rule.clone()),
                None => {}
            }
        }
        // Kararlı sıralama: adres kuralları (yolu olan önce: daha özel), başlık kuralları,
        // sonra tam uygulama kuralları, sonra önek (`*`) kuralları; aynı türdekilerin kendi
        // sırası korunur. Böylece tek bir uygulamaya verilen kategori, onu da kapsayan önek
        // kuralını (örn. `com.jetbrains.*`) ezer. Yol, hazırlanmış desene bakılarak anlaşılır:
        // eski biçimdeki `https://github.com` deseninin yolu yoktur.
        let lowered = |rules: Vec<Rule>| -> Vec<(Rule, String)> {
            let mut list: Vec<(Rule, String)> = rules
                .into_iter()
                .map(|r| {
                    let pattern = r.prepared_pattern();
                    (r, pattern)
                })
                .collect();
            list.sort_by_key(|(r, p)| match r.field {
                RuleField::Domain => (0, !p.contains('/')),
                RuleField::Title => (1, false),
                RuleField::App => (2, p.ends_with('*')),
            });
            list
        };
        Self {
            category_rules: lowered(category_rules),
            project_rules: lowered(project_rules),
            categories: tags
                .iter()
                .filter(|t| t.kind == TagKind::Category)
                .map(|t| t.id.clone())
                .collect(),
            projects: tags
                .iter()
                .filter(|t| t.kind == TagKind::Project)
                .map(|t| t.id.clone())
                .collect(),
            cache: std::cell::RefCell::new(std::collections::HashMap::new()),
        }
    }

    /// Elle verilen kategori ve proje (hâlâ varsa) kurallardan önce gelir. [`NO_PROJECT`]
    /// kurala uysa da projesiz demektir.
    pub fn classify(&self, session: &Session) -> Classification {
        let address = session.url.as_deref().and_then(crate::url_util::host_path);
        let key = (
            session.app_id.clone(),
            session.title.clone(),
            address.clone(),
        );
        let mut class = if let Some(hit) = self.cache.borrow().get(&key) {
            hit.clone()
        } else {
            let computed = self.classify_with(&session.app_id, &session.title, address.as_deref());
            self.cache.borrow_mut().insert(key, computed.clone());
            computed
        };
        if let Some(id) = &session.category_id
            && self.categories.contains(id)
        {
            class.category = Some(id.clone());
        }
        match session.project_id.as_deref() {
            Some(NO_PROJECT) => class.project = None,
            Some(id) if self.projects.contains(id) => class.project = Some(id.to_string()),
            _ => {}
        }
        class
    }

    pub fn classify_parts(&self, app_id: &str, title: &str) -> Classification {
        self.classify_with(app_id, title, None)
    }

    /// Verilen uygulama, başlık ve adres için eşleşen bütün kuralları öncelik sırasıyla döndürür.
    pub fn explain(&self, app_id: &str, title: &str, url: Option<&str>) -> RuleExplanation {
        let address = url.and_then(|u| {
            let trimmed = u.trim();
            if trimmed.is_empty() {
                None
            } else {
                crate::url_util::host_path(trimmed)
                    .or_else(|| crate::url_util::normalize_pattern(trimmed))
                    .filter(|s| !s.is_empty())
            }
        });
        let (app_id, title) = (
            app_id.trim().to_lowercase(),
            crate::search::fold(title.trim()),
        );
        let subject = Subject {
            app_id: &app_id,
            title: &title,
            address: address.as_deref(),
        };
        let mut matches = Vec::new();
        let mut category = None;
        for (rule, pattern) in &self.category_rules {
            if rule.matches_lower(pattern, &subject) {
                let winner = category.is_none();
                if winner {
                    category = Some(rule.tag_id.clone());
                }
                matches.push(RuleMatch {
                    rule: rule.clone(),
                    kind: TagKind::Category,
                    winner,
                });
            }
        }
        let mut project = None;
        for (rule, pattern) in &self.project_rules {
            if rule.matches_lower(pattern, &subject) {
                let winner = project.is_none();
                if winner {
                    project = Some(rule.tag_id.clone());
                }
                matches.push(RuleMatch {
                    rule: rule.clone(),
                    kind: TagKind::Project,
                    winner,
                });
            }
        }
        RuleExplanation {
            category,
            project,
            matches,
        }
    }

    /// Verilen oturumlara bakarak çakışan (gölgelenen) ve hiç eşleşmeyen kuralları raporlar.
    pub fn audit(&self, sessions: &[Session], days: u32) -> RuleAuditReport {
        // Benzersiz `(app_id, title, address)` üçlülerine indirgeyip taramayı hızlandır.
        let mut counts: std::collections::HashMap<ClassifyKey, usize> =
            std::collections::HashMap::new();
        for s in sessions {
            if s.is_idle() {
                continue;
            }
            let key = (
                s.app_id.to_lowercase(),
                crate::search::fold(&s.title),
                s.url.as_deref().and_then(crate::url_util::host_path),
            );
            *counts.entry(key).or_default() += 1;
        }
        let subjects: Vec<(ClassifyKey, usize)> = counts.into_iter().collect();

        let mut issues = Vec::new();
        for (rules, kind) in [
            (&self.project_rules, TagKind::Project),
            (&self.category_rules, TagKind::Category),
        ] {
            let n = rules.len();
            let mut matched = vec![0usize; n];
            let mut won = vec![0usize; n];
            let mut lost_to: Vec<Option<usize>> = vec![None; n];

            for ((app_id, title, address), cnt) in &subjects {
                let subject = Subject {
                    app_id,
                    title,
                    address: address.as_deref(),
                };
                let mut first_winner: Option<usize> = None;
                for (i, (rule, pattern)) in rules.iter().enumerate() {
                    if rule.matches_lower(pattern, &subject) {
                        matched[i] += *cnt;
                        match first_winner {
                            None => {
                                first_winner = Some(i);
                                won[i] += *cnt;
                            }
                            Some(w) => {
                                if lost_to[i].is_none() {
                                    lost_to[i] = Some(w);
                                }
                            }
                        }
                    }
                }
            }

            for (i, (rule, pat_i)) in rules.iter().enumerate() {
                let static_shadow = rules[..i]
                    .iter()
                    .find(|(earlier, pat_j)| rule_shadows(earlier, pat_j, rule, pat_i))
                    .map(|(r, _)| r.clone());
                if let Some(by) = static_shadow {
                    issues.push(RuleAuditIssue {
                        rule: rule.clone(),
                        kind,
                        reason: RuleAuditReason::Shadowed,
                        shadowed_by: Some(by),
                        matched_sessions: matched[i],
                    });
                } else if matched[i] > 0 && won[i] == 0 {
                    issues.push(RuleAuditIssue {
                        rule: rule.clone(),
                        kind,
                        reason: RuleAuditReason::Shadowed,
                        shadowed_by: lost_to[i].map(|w| rules[w].0.clone()),
                        matched_sessions: matched[i],
                    });
                } else if matched[i] == 0 {
                    issues.push(RuleAuditIssue {
                        rule: rule.clone(),
                        kind,
                        reason: RuleAuditReason::Unused,
                        shadowed_by: None,
                        matched_sessions: 0,
                    });
                }
            }
        }
        RuleAuditReport { days, issues }
    }

    /// `address` tarayıcı adresinin `alan/yol` biçimidir ([`crate::url_util::host_path`]).
    fn classify_with(&self, app_id: &str, title: &str, address: Option<&str>) -> Classification {
        let (app_id, title) = (app_id.to_lowercase(), crate::search::fold(title));
        let subject = Subject {
            app_id: &app_id,
            title: &title,
            address,
        };
        let first = |rules: &[(Rule, String)]| {
            rules
                .iter()
                .find(|(r, p)| r.matches_lower(p, &subject))
                .map(|(r, _)| r.tag_id.clone())
        };
        Classification {
            category: first(&self.category_rules),
            project: first(&self.project_rules),
        }
    }

    /// Uygulamanın kendi kategorisi (yalnızca uygulama kuralları; listede göstermek için).
    pub fn app_category(&self, app_id: &str) -> Option<String> {
        let app_id = app_id.to_lowercase();
        let subject = Subject {
            app_id: &app_id,
            title: "",
            address: None,
        };
        self.category_rules
            .iter()
            .find(|(r, p)| r.field == RuleField::App && r.matches_lower(p, &subject))
            .map(|(r, _)| r.tag_id.clone())
    }
}

/// Varsayılan kayıtlar için ad tabanlı (v5) kimlik; her cihazda aynıdır.
pub(crate) fn default_id(name: &str) -> String {
    const NAMESPACE: uuid::Uuid = uuid::Uuid::from_u128(0x6b75_6d00_7472_6163_6b79_0000_0000_0001);
    uuid::Uuid::new_v5(&NAMESPACE, name.as_bytes()).to_string()
}

/// Varsayılan kategorinin kimliği (`DEFAULT_CATEGORIES` adıyla).
pub fn default_category_id(name: &str) -> String {
    default_id(&format!("category:{name}"))
}

/// İlk açılışta eklenen kategoriler: (ad, renk yuvası, uygulama desenleri, başlık desenleri).
pub const DEFAULT_CATEGORIES: &[(&str, u8, &[&str], &[&str])] = &[
    (
        "Geliştirme",
        1,
        &[
            "com.microsoft.VSCode",
            "Code.exe",
            "com.todesktop.230313mzl4w4u92",
            "Cursor.exe",
            "com.apple.Terminal",
            "com.googlecode.iterm2",
            "dev.warp.Warp-Stable",
            "WindowsTerminal.exe",
            "powershell.exe",
            "cmd.exe",
            "com.apple.dt.Xcode",
            "com.jetbrains.*",
            "idea64.exe",
            "devenv.exe",
            "com.github.GitHubClient",
            "GitHubDesktop.exe",
        ],
        &["GitHub", "Stack Overflow", "localhost"],
    ),
    (
        "İletişim",
        2,
        &[
            "com.tinyspeck.slackmacgap",
            "slack.exe",
            "com.microsoft.teams2",
            "ms-teams.exe",
            "net.whatsapp.WhatsApp",
            "WhatsApp.exe",
            "com.apple.mail",
            "com.microsoft.Outlook",
            "OUTLOOK.EXE",
            "olk.exe",
            "ru.keepcoder.Telegram",
            "Telegram.exe",
            "com.hnc.Discord",
            "Discord.exe",
            "us.zoom.xos",
            "Zoom.exe",
            "com.apple.MobileSMS",
            "com.apple.FaceTime",
        ],
        &["Gmail", "Outlook", "WhatsApp", "Google Meet"],
    ),
    (
        "Tasarım",
        3,
        &[
            "com.figma.Desktop",
            "Figma.exe",
            "com.bohemiancoding.sketch3",
            "com.adobe.Photoshop*",
            "Photoshop.exe",
            "com.adobe.illustrator",
            "Illustrator.exe",
            "tw.ogdesign.eagle",
            "Eagle.exe",
            "com.seriflabs.*",
        ],
        &["Figma", "Canva", "Dribbble", "Behance"],
    ),
    (
        "Belgeler",
        4,
        &[
            "com.microsoft.Excel",
            "EXCEL.EXE",
            "com.microsoft.Word",
            "WINWORD.EXE",
            "com.microsoft.Powerpoint",
            "POWERPNT.EXE",
            "com.apple.iWork.*",
            "notion.id",
            "Notion.exe",
            "md.obsidian",
            "Obsidian.exe",
            "com.apple.Notes",
            "com.apple.Preview",
        ],
        &[
            "Google E-Tablolar",
            "Google Sheets",
            "Google Dokümanlar",
            "Google Docs",
            "Google Slaytlar",
            "Google Slides",
            "Notion",
        ],
    ),
    (
        "Sosyal & Eğlence",
        5,
        &[
            "com.spotify.client",
            "Spotify.exe",
            "com.apple.Music",
            "com.apple.TV",
        ],
        &[
            "/ X",
            "X'te ",
            "YouTube",
            "Instagram",
            "Facebook",
            "Reddit",
            "TikTok",
            "Netflix",
            "Twitch",
            "Ekşi Sözlük",
        ],
    ),
];

#[cfg(test)]
mod tests {
    use super::*;

    fn tag(id: &str, kind: TagKind) -> Tag {
        Tag {
            id: id.into(),
            kind,
            name: id.into(),
            color: 1,
        }
    }

    fn rule(tag: &str, field: RuleField, pattern: &str) -> Rule {
        Rule {
            id: format!("{tag}-{pattern}"),
            tag_id: tag.into(),
            field,
            pattern: pattern.into(),
        }
    }

    #[test]
    fn app_patterns() {
        let r = rule("dev", RuleField::App, "Code.exe");
        assert!(r.matches(
            r"C:\Users\k\AppData\Local\Programs\Microsoft VS Code\Code.exe",
            ""
        ));
        assert!(r.matches("code.exe", ""));
        assert!(!r.matches("com.microsoft.VSCode", ""));
        let r = rule("dev", RuleField::App, "com.jetbrains.*");
        assert!(r.matches("com.jetbrains.intellij", ""));
        assert!(!r.matches("com.apple.Safari", ""));
        assert!(!rule("x", RuleField::App, "*").matches("anything", ""));
    }

    #[test]
    fn title_rules_win_over_app_rules_and_projects_are_independent() {
        let tags = [
            tag("browse", TagKind::Category),
            tag("docs", TagKind::Category),
            tag("fintrack", TagKind::Project),
        ];
        let rules = [
            rule("browse", RuleField::App, "com.apple.Safari"),
            rule("docs", RuleField::Title, "google e-tablolar"),
            rule("fintrack", RuleField::Title, "fintrack"),
            rule("ghost", RuleField::App, "com.apple.Safari"), // silinmiş etiket
        ];
        let c = Classifier::new(&tags, &rules);
        assert_eq!(
            c.classify_parts("com.apple.Safari", "Bütçe - Google E-Tablolar"),
            Classification {
                category: Some("docs".into()),
                project: None
            }
        );
        assert_eq!(
            c.classify_parts("com.apple.Safari", "fintrack-os PR #12"),
            Classification {
                category: Some("browse".into()),
                project: Some("fintrack".into())
            }
        );
        assert_eq!(
            c.app_category("com.apple.Safari").as_deref(),
            Some("browse")
        );
        assert_eq!(
            c.classify_parts("com.other", "x"),
            Classification::default()
        );
    }

    #[test]
    fn title_rules_ignore_turkish_i_casing() {
        let tags = [tag("ist", TagKind::Project), tag("ilik", TagKind::Category)];
        let rules = [
            rule("ist", RuleField::Title, "istanbul"),
            rule("ilik", RuleField::Title, "ILIK"),
        ];
        let c = Classifier::new(&tags, &rules);
        let class = c.classify_parts("com.other", "İstanbul Ofis — ılık");
        assert_eq!(class.project.as_deref(), Some("ist"));
        assert_eq!(class.category.as_deref(), Some("ilik"));
        assert!(rules[0].matches("com.other", "İSTANBUL"));
        assert!(rule("x", RuleField::Title, "İstanbul").matches("x", "istanbul"));
        assert!(rules[1].matches("x", "ılık hava"));
        let mut s = Session::start(
            crate::model::ActiveWindow {
                app_id: "com.other".into(),
                app_name: "Other".into(),
                title: "ILIK".into(),
                url: None,
            },
            chrono::Utc::now(),
        );
        assert!(rules[1].matches_session(&rules[1].prepared_pattern(), &s));
        s.title = "soğuk".into();
        assert!(!rules[1].matches_session(&rules[1].prepared_pattern(), &s));
    }

    #[test]
    fn domain_rules_match_the_browser_address_first() {
        let tags = [
            tag("browse", TagKind::Category),
            tag("dev", TagKind::Category),
            tag("togg", TagKind::Project),
            tag("kum", TagKind::Project),
        ];
        let rules = [
            rule("browse", RuleField::App, "com.apple.Safari"),
            rule("dev", RuleField::Domain, "github.com"),
            rule("togg", RuleField::Domain, "togg.com"),
            rule("togg", RuleField::Title, "kum"), // yolu olan adres kuralı bunu ezer
            rule("kum", RuleField::Domain, "github.com/mylifer/tracky"),
        ];
        let c = Classifier::new(&tags, &rules);
        let mut s = Session::start(
            crate::model::ActiveWindow {
                app_id: "com.apple.Safari".into(),
                app_name: "Safari".into(),
                title: "kum: issues".into(),
                url: Some("https://github.com/mylifer/tracky/issues?q=1".into()),
            },
            chrono::Utc::now(),
        );
        assert_eq!(
            c.classify(&s),
            Classification {
                category: Some("dev".into()),
                project: Some("kum".into())
            }
        );
        // Eski biçimde yazılmış (şemalı) desen yolu olan kuralı ezmez.
        let legacy = [
            rule("dev", RuleField::Domain, "https://github.com"),
            rule("kum", RuleField::Domain, "github.com/mylifer/tracky"),
        ];
        let tags_legacy = [tag("dev", TagKind::Project), tag("kum", TagKind::Project)];
        let legacy_c = Classifier::new(&tags_legacy, &legacy);
        assert_eq!(legacy_c.classify(&s).project.as_deref(), Some("kum"));
        s.url = Some("https://jira.togg.com/browse/X-1".into());
        assert_eq!(c.classify(&s).project.as_deref(), Some("togg"));
        assert_eq!(c.classify(&s).category.as_deref(), Some("browse"));
        // Adres yoksa adres kuralları uymaz.
        s.url = None;
        s.title = "Haberler".into();
        assert_eq!(c.classify(&s).category.as_deref(), Some("browse"));
        assert_eq!(c.classify(&s).project, None);
    }

    #[test]
    fn defaults_use_distinct_color_slots() {
        let mut slots: Vec<u8> = DEFAULT_CATEGORIES.iter().map(|c| c.1).collect();
        slots.dedup();
        assert_eq!(slots.len(), DEFAULT_CATEGORIES.len());
        assert!(slots.iter().all(|s| (1..=8).contains(s)));
    }
}
