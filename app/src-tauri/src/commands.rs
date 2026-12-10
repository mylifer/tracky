//! Raporlar, kategoriler ve gizlilik ayarları için arayüz komutları.

use chrono::{DateTime, Datelike, Days, Local, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tracky_core::search::SearchResult;
use tracky_core::store::{EditScope, KnownDevice, PlanBlock, PlanExample};
use tracky_core::suggest::Suggestions;
use tracky_core::trends::Trends;
use tracky_core::{
    Client, Goals, PrivacySettings, Report, Rule, RuleField, Tag, TagKind, UsageTotal,
};

use crate::edits::{Edited, UndoOp, record};
use crate::lock;
use crate::tracking::{Command, GOALS_KEY, Shared, local_midnight};

type CmdResult<T> = Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// `start` (YYYY-MM-DD, yerel) gününden başlayan `days` günlük rapor. `until`
/// verilirse rapor o anda kesilir (süren dönemi önceki dönemin aynı noktasıyla kıyaslamak için).
#[tauri::command]
pub async fn get_report(
    app: AppHandle,
    start: String,
    days: u32,
    timeline: bool,
    until: Option<String>,
    device: Option<String>,
) -> CmdResult<Report> {
    let first = NaiveDate::parse_from_str(&start, "%Y-%m-%d").map_err(err)?;
    let days = days.clamp(1, 366);
    let starts: Vec<_> = (0..days)
        .map(|i| local_midnight(first + Days::new(i.into())))
        .collect();
    let mut to = local_midnight(first + Days::new(days.into()));
    if let Some(until) = until {
        to = to.min(parse_time(&until)?.max(starts[0]));
    }
    lock(&app.state::<Shared>().store)
        .report_for_device(starts[0], to, &starts, timeline, device.as_deref())
        .map_err(err)
}

/// Bilinen bilgisayarlar (bu bilgisayar önce).
#[tauri::command]
pub async fn list_devices(app: AppHandle) -> CmdResult<Vec<KnownDevice>> {
    lock(&app.state::<Shared>().store)
        .known_devices()
        .map_err(err)
}

/// Bir bilgisayarın adını değiştirir; ad diğer bilgisayarlara da eşitlenir.
#[tauri::command]
pub async fn rename_device(
    app: AppHandle,
    id: String,
    name: String,
) -> CmdResult<Vec<KnownDevice>> {
    let shared = app.state::<Shared>();
    let store = lock(&shared.store);
    store.rename_device(&id, &name).map_err(err)?;
    store.known_devices().map_err(err)
}

/// Bu bilgisayarın sistemdeki adı (macOS'ta "Bilgisayar Adı", Windows'ta COMPUTERNAME).
pub(crate) fn computer_name() -> String {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("/usr/sbin/scutil")
            .args(["--get", "ComputerName"])
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_default()
    }
    #[cfg(not(target_os = "macos"))]
    {
        std::env::var("COMPUTERNAME").unwrap_or_default()
    }
}

/// Bu bilgisayarın model ailesi ("Mac Studio", "MacBook Air" ...); arayüz cihaz ikonunu buna
/// göre seçer. macOS dışında boş.
pub(crate) fn computer_model() -> String {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("/usr/sbin/system_profiler")
            .args(["SPHardwareDataType", "-json"])
            .output()
            .ok()
            .filter(|o| o.status.success())
            .and_then(|o| serde_json::from_slice::<serde_json::Value>(&o.stdout).ok())
            .and_then(|v| {
                v["SPHardwareDataType"][0]["machine_name"]
                    .as_str()
                    .map(str::to_string)
            })
            .unwrap_or_default()
    }
    #[cfg(not(target_os = "macos"))]
    {
        String::new()
    }
}

/// Bu bilgisayarın "Bu Mac Hakkında" görseli `data:` adresi olarak; diğer bilgisayarlar da
/// bu görseli gösterir (eşitlenir). macOS dışında boş.
pub(crate) fn computer_icon() -> String {
    use base64::Engine as _;
    tracky_platform::computer_icon(DEVICE_ICON_PX)
        .map(|png| {
            format!(
                "data:image/png;base64,{}",
                base64::engine::general_purpose::STANDARD.encode(png)
            )
        })
        .unwrap_or_default()
}

/// Cihaz görselinin çizildiği kenar (piksel); kırpılınca biraz küçülür. Arayüzde en çok
/// 24 noktada, Retina'da 48 pikselde gösterilir.
const DEVICE_ICON_PX: u32 = 96;

/// `start` gününden başlayan `days` günde başlığında ya da uygulama adında `query` geçen süre.
#[tauri::command]
pub async fn search(
    app: AppHandle,
    query: String,
    start: String,
    days: u32,
) -> CmdResult<SearchResult> {
    let first = NaiveDate::parse_from_str(&start, "%Y-%m-%d").map_err(err)?;
    let starts: Vec<_> = (0..days.clamp(1, 366))
        .map(|i| local_midnight(first + Days::new(i.into())))
        .collect();
    let to = local_midnight(first + Days::new(starts.len() as u64)).min(Utc::now());
    lock(&app.state::<Shared>().store)
        .search(&query, starts[0], to.max(starts[0]), &starts)
        .map_err(err)
}

/// Son `weeks` haftanın (pazartesiden; bu hafta dahil, şimdiye kadar) eğilimleri.
#[tauri::command]
pub async fn get_trends(app: AppHandle, weeks: u32) -> CmdResult<Trends> {
    let today = Local::now().date_naive();
    let this_week = today - Days::new(u64::from(today.weekday().num_days_from_monday()));
    let weeks = u64::from(weeks.clamp(1, 52));
    let mut bounds: Vec<_> = (0..weeks)
        .rev()
        .map(|i| local_midnight(this_week - Days::new(7 * i)))
        .collect();
    bounds.push(Utc::now().max(*bounds.last().expect("en az bir hafta")));
    lock(&app.state::<Shared>().store)
        .trends(&bounds)
        .map_err(err)
}

/// Projenin `start` gününden başlayan `days` günlük profili (proje sayfası).
#[tauri::command]
pub async fn get_project_stats(
    app: AppHandle,
    id: String,
    start: String,
    days: u32,
) -> CmdResult<tracky_core::project_stats::ProjectStats> {
    let first = NaiveDate::parse_from_str(&start, "%Y-%m-%d").map_err(err)?;
    let starts: Vec<_> = (0..days.clamp(1, 366))
        .map(|i| local_midnight(first + Days::new(i.into())))
        .collect();
    let to = local_midnight(first + Days::new(starts.len() as u64)).min(Utc::now());
    let offset = |t: DateTime<Utc>| t.with_timezone(&Local).offset().local_minus_utc();
    lock(&app.state::<Shared>().store)
        .project_stats(&id, starts[0], to.max(starts[0]), &starts, offset)
        .map_err(err)
}

#[tauri::command]
pub async fn app_titles_between(
    app: AppHandle,
    app_id: String,
    start: String,
    days: u32,
) -> CmdResult<Vec<UsageTotal>> {
    let first = NaiveDate::parse_from_str(&start, "%Y-%m-%d").map_err(err)?;
    let from = local_midnight(first);
    let to = local_midnight(first + Days::new(days.clamp(1, 366).into()));
    lock(&app.state::<Shared>().store)
        .title_totals(&app_id, from, to)
        .map_err(err)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Taxonomy {
    tags: Vec<TagView>,
    /// Etkin kurallar (arşivdeki projelerinkiler hariç).
    rules: Vec<Rule>,
    clients: Vec<ClientView>,
    /// Proje → müşteri.
    project_clients: std::collections::HashMap<String, String>,
}

/// Etiket, arşiv durumu ve sözleşme bütçesiyle.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagView {
    #[serde(flatten)]
    tag: Tag,
    archived: bool,
    budget_days: Option<f64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientView {
    #[serde(flatten)]
    client: Client,
    budget_days: Option<f64>,
}

#[tauri::command]
pub async fn get_taxonomy(app: AppHandle) -> CmdResult<Taxonomy> {
    let shared = app.state::<Shared>();
    let store = lock(&shared.store);
    let mut extras = store.tag_extras().map_err(err)?;
    let budgets = store.client_budgets().map_err(err)?;
    Ok(Taxonomy {
        tags: store
            .tags()
            .map_err(err)?
            .into_iter()
            .map(|tag| {
                let e = extras.remove(&tag.id).unwrap_or_default();
                TagView {
                    tag,
                    archived: e.archived_at.is_some(),
                    budget_days: e.budget_days,
                }
            })
            .collect(),
        rules: store.rules().map_err(err)?,
        clients: store
            .clients()
            .map_err(err)?
            .into_iter()
            .map(|client| ClientView {
                budget_days: budgets.get(&client.id).copied(),
                client,
            })
            .collect(),
        project_clients: store.project_clients().map_err(err)?,
    })
}

/// Projeyi arşivler (geçmişi korunur, yeni süre toplamaz); geri alma numarasını döndürür.
#[tauri::command]
pub async fn archive_project(app: AppHandle, id: String) -> CmdResult<u64> {
    let snap = lock(&app.state::<Shared>().store)
        .archive_project(&id)
        .map_err(err)?;
    let _ = app
        .state::<crate::Worker>()
        .tx
        .send(Command::ClearStickyIf(id.clone()));
    Ok(record(
        &app,
        vec![
            UndoOp::Archived { id, previous: None },
            UndoOp::Sessions(snap),
        ],
    ))
}

/// Projeyi arşivden çıkarır; geri alma numarasını döndürür.
#[tauri::command]
pub async fn unarchive_project(app: AppHandle, id: String) -> CmdResult<u64> {
    let previous = lock(&app.state::<Shared>().store)
        .unarchive_project(&id)
        .map_err(err)?;
    Ok(record(&app, vec![UndoOp::Archived { id, previous }]))
}

/// Projenin sözleşme bütçesi (adam-gün; `null` kaldırır).
#[tauri::command]
pub async fn set_project_budget(app: AppHandle, id: String, days: Option<f64>) -> CmdResult<()> {
    lock(&app.state::<Shared>().store)
        .set_project_budget(&id, days)
        .map_err(err)
}

/// Müşterinin sözleşme bütçesi (adam-gün; `null` kaldırır).
#[tauri::command]
pub async fn set_client_budget(app: AppHandle, id: String, days: Option<f64>) -> CmdResult<()> {
    lock(&app.state::<Shared>().store)
        .set_client_budget(&id, days)
        .map_err(err)
}

const CLIENT_CONTRACTS_KEY: &str = "client_contracts";
const MICRO_PROJECTS_KEY: &str = "micro_projects";

/// Bir ana projenin (örn. Trumore) altındaki mikro proje tanımı (örn. Pitchdeck, SD App).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MicroProject {
    pub id: String,
    pub name: String,
    /// Zaman bloğu notundan otomatik eşleştirme için anahtar sözcükler (boşsa kendi adı kullanılır).
    #[serde(default)]
    pub keywords: Vec<String>,
    /// Renk yuvası (1..=8).
    #[serde(default = "default_micro_color")]
    pub color: u8,
    /// İsteğe bağlı hedef/bütçe (saat).
    #[serde(default)]
    pub budget_hours: Option<f64>,
}

fn default_micro_color() -> u8 {
    1
}

/// Tüm projelerin altındaki mikro projeler (proje kimliği → mikro projeler).
#[tauri::command]
pub async fn get_micro_projects(
    app: AppHandle,
) -> CmdResult<std::collections::HashMap<String, Vec<MicroProject>>> {
    let shared = app.state::<Shared>();
    let store = lock(&shared.store);
    Ok(store
        .setting::<std::collections::HashMap<String, Vec<MicroProject>>>(MICRO_PROJECTS_KEY)
        .map_err(err)?
        .unwrap_or_default())
}

/// Verilen ana projenin mikro proje listesini kaydeder (cihazlar arasında eşitlenir).
#[tauri::command]
pub async fn save_micro_projects(
    app: AppHandle,
    project_id: String,
    items: Vec<MicroProject>,
) -> CmdResult<std::collections::HashMap<String, Vec<MicroProject>>> {
    let clean: Vec<MicroProject> = items
        .into_iter()
        .filter_map(|mut m| {
            let name = m.name.trim().to_string();
            if name.is_empty() {
                return None;
            }
            m.name = name;
            if m.id.trim().is_empty() {
                m.id = uuid::Uuid::new_v4().to_string();
            }
            m.color = m.color.clamp(1, 8);
            m.keywords = m
                .keywords
                .into_iter()
                .map(|k| k.trim().to_string())
                .filter(|k| !k.is_empty())
                .collect();
            m.budget_hours = m.budget_hours.filter(|h| h.is_finite() && *h > 0.0);
            Some(m)
        })
        .collect();
    let shared = app.state::<Shared>();
    let store = lock(&shared.store);
    let mut all = store
        .setting::<std::collections::HashMap<String, Vec<MicroProject>>>(MICRO_PROJECTS_KEY)
        .map_err(err)?
        .unwrap_or_default();
    if clean.is_empty() {
        all.remove(&project_id);
    } else {
        all.insert(project_id, clean);
    }
    store.save_setting(MICRO_PROJECTS_KEY, &all).map_err(err)?;
    Ok(all)
}

/// Müşteri bazlı detaylı sözleşme/fatura bütçeleri (müşteri kimliği → sözleşme).
#[tauri::command]
pub async fn get_client_contracts(
    app: AppHandle,
) -> CmdResult<std::collections::HashMap<String, tracky_core::budget::ClientContract>> {
    let shared = app.state::<Shared>();
    let store = lock(&shared.store);
    Ok(store
        .setting::<std::collections::HashMap<String, tracky_core::budget::ClientContract>>(
            CLIENT_CONTRACTS_KEY,
        )
        .map_err(err)?
        .unwrap_or_default())
}

/// Müşterinin detaylı sözleşme bütçesini kaydeder ve toplam adam-gün değerini `clients.budget_days`
/// alanına da yazar.
#[tauri::command]
pub async fn save_client_contract(
    app: AppHandle,
    client_id: String,
    contract: Option<tracky_core::budget::ClientContract>,
) -> CmdResult<std::collections::HashMap<String, tracky_core::budget::ClientContract>> {
    let shared = app.state::<Shared>();
    let store = lock(&shared.store);
    let mut all = store
        .setting::<std::collections::HashMap<String, tracky_core::budget::ClientContract>>(
            CLIENT_CONTRACTS_KEY,
        )
        .map_err(err)?
        .unwrap_or_default();
    let total_days = contract.as_ref().and_then(|c| c.total_days);
    match contract {
        Some(mut c) => {
            c.extra_items
                .retain(|i| !i.label.trim().is_empty() && i.amount.is_finite());
            all.insert(client_id.clone(), c);
        }
        None => {
            all.remove(&client_id);
        }
    }
    store
        .atomic(|s| {
            s.set_client_budget(&client_id, total_days)?;
            s.save_setting(CLIENT_CONTRACTS_KEY, &all)
        })
        .map_err(err)?;
    Ok(all)
}

/// Bütçeler ve bugüne kadar harcanan süre.
#[tauri::command]
pub async fn get_budgets(app: AppHandle) -> CmdResult<tracky_core::budget::Budgets> {
    lock(&app.state::<Shared>().store)
        .budgets(Utc::now())
        .map_err(err)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetYearReport {
    pub year: i32,
    pub day_hours: f64,
    /// 12 eleman (0 = Ocak .. 11 = Aralık): proje kimliği -> o aydaki süre (saniye).
    pub monthly_projects: Vec<std::collections::HashMap<String, i64>>,
    /// Google Sheet / Excel çizelgesinden okunan müşteri bazlı 12 aylık süre (saniye).
    pub sheet_clients: std::collections::HashMap<String, Vec<i64>>,
    /// Müşteri kimliği -> değerlendirme başlangıç tarihi ("YYYY-MM-DD", çizelgedeki ilk kayıt).
    pub client_start_dates: std::collections::HashMap<String, String>,
    /// Yıl içindeki en erken kayıt tarihi ("YYYY-MM-DD"; çizelge veya ilk oturum).
    pub earliest_date: Option<String>,
    /// Saat hücresi geçersiz (ör. tarihe dönmüş) Google Sheet / Excel satırları.
    pub invalid_rows: Vec<crate::timesheet::InvalidSheetRow>,
    /// Aynı gün, saat ve açıklamayla birden fazla kez girilmiş satırlar.
    pub duplicate_rows: Vec<crate::timesheet::DuplicateSheetRow>,
}

/// Seçilen yılın 12 ayı için proje & çizelge bazlı süreler (Bütçeler sayfası için).
#[tauri::command]
pub async fn get_budget_year_report(app: AppHandle, year: i32) -> CmdResult<BudgetYearReport> {
    let sheet = crate::timesheet::sheet_year_totals(&app, year).await;
    let shared = app.state::<Shared>();
    let store = lock(&shared.store);
    let day_hours = store.timesheet_config().map_err(err)?.day_hours;
    let monthly_projects = store.monthly_project_totals(year).map_err(err)?;
    let earliest_session = store.earliest_session_date_in_year(year).map_err(err)?;
    let earliest_date = sheet
        .client_start_dates
        .values()
        .min()
        .cloned()
        .or(earliest_session);
    Ok(BudgetYearReport {
        year,
        day_hours,
        monthly_projects,
        sheet_clients: sheet.sheet_clients,
        client_start_dates: sheet.client_start_dates,
        earliest_date,
        invalid_rows: sheet.invalid_rows,
        duplicate_rows: sheet.duplicate_rows,
    })
}

/// Müşteri ekler (`id` yoksa) ya da adını değiştirir; kaydedileni döndürür.
#[tauri::command]
pub async fn save_client(app: AppHandle, id: Option<String>, name: String) -> CmdResult<Client> {
    let shared = app.state::<Shared>();
    let store = lock(&shared.store);
    let client = Client {
        id: id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
        name: name.trim().to_string(),
    };
    let position = store.clients().map_err(err)?.len() as i64;
    store.upsert_client(&client, position).map_err(err)?;
    Ok(client)
}

/// Müşteriyi siler; projeleri kalır, müşterisiz olur.
#[tauri::command]
pub async fn delete_client(app: AppHandle, id: String) -> CmdResult<()> {
    lock(&app.state::<Shared>().store)
        .delete_client(&id)
        .map_err(err)
}

/// Projeyi müşteriye bağlar (`null`: müşterisiz).
#[tauri::command]
pub async fn set_project_client(
    app: AppHandle,
    project_id: String,
    client_id: Option<String>,
) -> CmdResult<()> {
    lock(&app.state::<Shared>().store)
        .set_project_client(&project_id, client_id.as_deref())
        .map_err(err)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagInput {
    id: Option<String>,
    kind: TagKind,
    name: String,
    color: u8,
}

/// Yeni etiket için kimlik üretir; kaydedilen etiketi döndürür.
#[tauri::command]
pub async fn save_tag(app: AppHandle, tag: TagInput) -> CmdResult<Tag> {
    if tag.name.trim().is_empty() {
        return Err("Ad boş olamaz".into());
    }
    let shared = app.state::<Shared>();
    let store = lock(&shared.store);
    let position = store.tags().map_err(err)?.len() as i64;
    let tag = Tag {
        id: tag.id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
        kind: tag.kind,
        name: tag.name.trim().to_string(),
        color: tag.color,
    };
    store.upsert_tag(&tag, position).map_err(err)?;
    Ok(tag)
}

/// Siler; geri alma numarasını döndürür.
#[tauri::command]
pub async fn delete_tag(app: AppHandle, id: String) -> CmdResult<u64> {
    let at = lock(&app.state::<Shared>().store)
        .delete_tag(&id)
        .map_err(err)?;
    Ok(record(&app, vec![UndoOp::DeletedTag { id, at }]))
}

/// Kural ekler; geri alma numarasını döndürür.
#[tauri::command]
pub async fn add_rule(
    app: AppHandle,
    tag_id: String,
    field: RuleField,
    pattern: String,
) -> CmdResult<u64> {
    let id = uuid::Uuid::new_v4().to_string();
    lock(&app.state::<Shared>().store)
        .upsert_rule(&Rule {
            id: id.clone(),
            tag_id,
            field,
            pattern,
        })
        .map_err(err)?;
    Ok(record(&app, vec![UndoOp::AddedRule(id)]))
}

/// Kural denetçisi: son `days` günde (varsayılan 90) çakışan veya hiç eşleşmeyen kurallar.
#[tauri::command]
pub async fn audit_rules(
    app: AppHandle,
    days: Option<u32>,
) -> CmdResult<tracky_core::classify::RuleAuditReport> {
    let days = days.unwrap_or(90);
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        lock(&app.state::<Shared>().store)
            .audit_rules(days)
            .map_err(err)
    })
    .await
    .map_err(err)?
}

/// Kuralı siler; geri alma numarasını döndürür.
#[tauri::command]
pub async fn delete_rule(app: AppHandle, id: String) -> CmdResult<u64> {
    let shared = app.state::<Shared>();
    let store = lock(&shared.store);
    let rule = store.rule_by_id(&id).map_err(err)?;
    store.delete_rule(&id).map_err(err)?;
    drop(store);
    Ok(record(
        &app,
        rule.map(UndoOp::DeletedRule).into_iter().collect(),
    ))
}

#[tauri::command]
pub async fn assign_app_category(
    app: AppHandle,
    app_id: String,
    tag_id: Option<String>,
) -> CmdResult<()> {
    lock(&app.state::<Shared>().store)
        .assign_app_category(&app_id, tag_id.as_deref())
        .map_err(err)
}

pub(crate) fn parse_time(s: &str) -> CmdResult<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(s)
        .map(|t| t.with_timezone(&Utc))
        .map_err(|e| format!("geçersiz zaman {s}: {e}"))
}

/// `[from, to)` aralığının günlerinin yerel sınırları; son öğe son günün bitişi. Gece yarısında
/// biten aralığın bitiş günü katılmaz.
pub(crate) fn local_days(from: DateTime<Utc>, to: DateTime<Utc>) -> Vec<DateTime<Utc>> {
    let day = |t: DateTime<Utc>| t.with_timezone(&Local).date_naive();
    let last = day(to - chrono::Duration::milliseconds(1)).max(day(from));
    day(from)
        .iter_days()
        .take_while(|d| *d <= last + Days::new(1))
        .map(local_midnight)
        .collect()
}

/// `[start, end)` aralığında geri alınabilir bir düzenleme: önce durum saklanır.
fn range_edit(
    app: &AppHandle,
    start: &str,
    end: &str,
    edit: impl FnOnce(
        &tracky_core::Store,
        DateTime<Utc>,
        DateTime<Utc>,
    ) -> tracky_core::store::Result<usize>,
) -> CmdResult<Edited> {
    let (from, to) = (parse_time(start)?, parse_time(end)?);
    let shared = app.state::<Shared>();
    let store = lock(&shared.store);
    let snap = store.snapshot_range(from, to).map_err(err)?;
    let changed = edit(&store, from, to).map_err(err)?;
    drop(store);
    Ok(Edited::new(
        changed,
        record(app, vec![UndoOp::Sessions(snap)]),
    ))
}

/// Takvimdeki bir bloğu (aralıktaki oturumları) kategoriye atar; `None` kurallara döndürür.
#[tauri::command]
pub async fn set_range_category(
    app: AppHandle,
    start: String,
    end: String,
    category_id: Option<String>,
    scope: Option<EditScope>,
) -> CmdResult<Edited> {
    range_edit(&app, &start, &end, |s, from, to| {
        s.set_category_in(from, to, category_id.as_deref(), scope.as_ref())
    })
}

/// Takvimdeki bir bloğu ya da aralığı projeye atar; `None` kurallara döndürür.
#[tauri::command]
pub async fn set_range_project(
    app: AppHandle,
    start: String,
    end: String,
    project_id: Option<String>,
    scope: Option<EditScope>,
) -> CmdResult<Edited> {
    let mut edited = range_edit(&app, &start, &end, |s, from, to| {
        s.set_project_in(from, to, project_id.as_deref(), scope.as_ref())
    })?;
    if edited.changed > 0 {
        let (from, to) = (parse_time(&start)?, parse_time(&end)?);
        edited.suggestion =
            crate::edits::rule_suggestion_after(&app, project_id.as_deref(), from, to, None);
    }
    Ok(edited)
}

/// Gün planının `[start, end)` aralığındaki blokları.
#[tauri::command]
pub async fn get_plan(app: AppHandle, start: String, end: String) -> CmdResult<Vec<PlanBlock>> {
    let (from, to) = (parse_time(&start)?, parse_time(&end)?);
    let shared = app.state::<Shared>();
    let store = lock(&shared.store);
    store.plan_between(from, to).map_err(err)
}

/// Son `days` günde onaylanan projeli blokların içindeki pencereler: öğrenen öneri modelinin
/// örnekleri (docs/gun-plani.md kural 3a). Bilgisayardan çıkmaz.
#[tauri::command]
pub async fn get_plan_examples(app: AppHandle, days: u32) -> CmdResult<Vec<PlanExample>> {
    let to = Utc::now();
    let from = to - chrono::Duration::days(i64::from(days.clamp(1, 365)));
    let shared = app.state::<Shared>();
    let store = lock(&shared.store);
    store.plan_examples(from, to).map_err(err)
}

/// Plan kaydedilirken projesi değişen aralık: oturumları da o projeye geçer.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanAssign {
    start: String,
    end: String,
    project_id: Option<String>,
}

/// Gün planını `[start, end)` için `blocks` yapar ([`tracky_core::Store::replace_plan`]).
/// `assign` aralıklarındaki oturumlar da o projeye geçer: rapor ve zaman çizelgesi planı izler.
/// Plan ve oturumlar birlikte geri alınır.
#[tauri::command]
pub async fn save_plan(
    app: AppHandle,
    start: String,
    end: String,
    blocks: Vec<PlanBlock>,
    assign: Vec<PlanAssign>,
) -> CmdResult<Edited> {
    let (from, to) = (parse_time(&start)?, parse_time(&end)?);
    if from < tracky_core::store::plan_since() {
        return Err(
            "Gün planı 1 Kasım 2026'dan itibaren kullanılır; önceki günler değişmez.".into(),
        );
    }
    let ranges = assign
        .iter()
        .map(|a| {
            Ok((
                parse_time(&a.start)?,
                parse_time(&a.end)?,
                a.project_id.clone(),
            ))
        })
        .collect::<CmdResult<Vec<_>>>()?;
    let shared = app.state::<Shared>();
    let store = lock(&shared.store);
    // Yalnızca `assign` doluysa ham oturum anlık görüntüsü alınır: saf plan düzenlemesi ham
    // kayda dokunmaz; tüm günü anlık görüntülemek başka Mac'ten gelen oturum düzenlemelerini
    // ve gün içindeki diğer geri almaları bozardı.
    let assign_span = ranges.iter().filter(|(a, b, _)| b > a).fold(
        None::<(DateTime<Utc>, DateTime<Utc>)>,
        |acc, (a, b, _)| {
            Some(match acc {
                Some((x, y)) => (x.min(*a), y.max(*b)),
                None => (*a, *b),
            })
        },
    );
    let snap = match assign_span {
        Some((a, b)) => Some(store.snapshot_range(a, b).map_err(err)?),
        None => None,
    };
    let (previous, changed) = store
        .atomic(|s| {
            let previous = s.replace_plan(from, to, &blocks)?;
            let mut n = 0;
            for (a, b, project) in &ranges {
                if b > a {
                    n += s.set_project_in(*a, *b, project.as_deref(), None)?;
                }
            }
            Ok((previous, n))
        })
        .map_err(err)?;
    drop(store);
    let mut ops = Vec::with_capacity(2);
    if let Some(snap) = snap {
        ops.push(UndoOp::Sessions(snap));
    }
    ops.push(UndoOp::Plan {
        from,
        to,
        blocks: previous,
    });
    let _ = app.state::<crate::Worker>().tx.send(Command::Refresh);
    let _ = app.emit("changed", ());
    Ok(Edited::new(changed.max(1), record(&app, ops)))
}

/// Projesiz (`project_id IS NULL`) onaylı plan bloklarını doğrudan ilgili projeye atar.
/// Günün öteki bloklarının zaman aralıklarına dokunmaz; eski üst üste binen bloklar yüzünden
/// engellenmeden otomatik aktarım yapılabilmesini sağlar.
#[tauri::command]
pub async fn assign_plan_blocks_project(
    app: AppHandle,
    block_ids: Vec<String>,
    project_id: String,
) -> CmdResult<usize> {
    let shared = app.state::<Shared>();
    let moved = lock(&shared.store)
        .assign_plan_blocks_project(&block_ids, &project_id)
        .map_err(err)?;
    if moved > 0 {
        let _ = app.state::<crate::Worker>().tx.send(Command::Refresh);
        let _ = app.emit("changed", ());
    }
    Ok(moved)
}

/// Takvim bloğunu projeye atar; `None` kurallara döndürür. Bloklar birleşmez: aynı projeye
/// atanan ardışık bloklar ayrı kalır ([`tracky_core::Store::set_block_project`]).
#[tauri::command]
pub async fn set_block_project(
    app: AppHandle,
    start: String,
    end: String,
    project_id: Option<String>,
) -> CmdResult<Edited> {
    let (from, to) = (parse_time(&start)?, parse_time(&end)?);
    let days = local_days(from, to);
    // Geri alma, atamayla bölünebilecek bağlı blokları da kapsar.
    let (a, z) = lock(&app.state::<Shared>().store)
        .linked_blocks(from, to, &days)
        .map_err(err)?
        .into_iter()
        .fold((from, to), |(a, z), (x, y)| (a.min(x), z.max(y)));
    let mut edited = range_edit(&app, &a.to_rfc3339(), &z.to_rfc3339(), |s, _, _| {
        s.set_block_project(from, to, project_id.as_deref(), &days)
    })?;
    if edited.changed > 0 {
        edited.suggestion =
            crate::edits::rule_suggestion_after(&app, project_id.as_deref(), from, to, None);
    }
    Ok(edited)
}

/// `[start, end)` aralığında kullanılan uygulamalar ("Son süreyi ata" önizlemesi).
#[tauri::command]
pub async fn range_apps(app: AppHandle, start: String, end: String) -> CmdResult<Vec<UsageTotal>> {
    let (from, to) = (parse_time(&start)?, parse_time(&end)?);
    lock(&app.state::<Shared>().store)
        .app_totals(from, to)
        .map_err(err)
}

#[tauri::command]
pub async fn delete_range(
    app: AppHandle,
    start: String,
    end: String,
    scope: Option<EditScope>,
) -> CmdResult<Edited> {
    range_edit(&app, &start, &end, |s, from, to| {
        s.delete_in(from, to, scope.as_ref())
    })
}

/// Takvim bloğunu `[start, end)` aralığından `[new_start, new_end)` aralığına uzatır ya da
/// kısaltır (bkz. [`tracky_core::Store::resize_block`]). Geri alınabilir.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn resize_block(
    app: AppHandle,
    start: String,
    end: String,
    new_start: String,
    new_end: String,
    label: String,
    category_id: Option<String>,
    project_id: Option<String>,
) -> CmdResult<Edited> {
    let (from, to) = (parse_time(&start)?, parse_time(&end)?);
    let (new_from, new_to) = (parse_time(&new_start)?, parse_time(&new_end)?);
    let union = |t: DateTime<Utc>| t.to_rfc3339();
    // Uzatıldığında `resize_block` sonraki MERGE_GAP içindeki bloğu bölebilir: geri alma
    // o bölünmeyi de kapsasın.
    let snap_end = if new_to > to {
        to.max(new_to + tracky_core::timesheet::MERGE_GAP)
    } else {
        to.max(new_to)
    };
    range_edit(
        &app,
        &union(from.min(new_from)),
        &union(snap_end),
        |s, _, _| {
            s.resize_block(
                from,
                to,
                new_from,
                new_to,
                &label,
                category_id.as_deref(),
                project_id.as_deref(),
            )
        },
    )
}

#[tauri::command]
pub async fn add_manual_entry(
    app: AppHandle,
    label: String,
    start: String,
    end: String,
    category_id: Option<String>,
    project_id: Option<String>,
) -> CmdResult<Edited> {
    range_edit(&app, &start, &end, |s, from, to| {
        s.add_manual_session(
            &label,
            from,
            to,
            category_id.as_deref(),
            project_id.as_deref(),
        )
        .map(|_| 1)
    })
}

/// Başlıklardan bulunan projeler ve tanınan uygulama/sitelerden kategori önerileri.
#[tauri::command]
pub async fn get_suggestions(app: AppHandle) -> CmdResult<Suggestions> {
    lock(&app.state::<Shared>().store)
        .suggestions(Utc::now())
        .map_err(err)
}

#[tauri::command]
pub async fn accept_project_suggestion(app: AppHandle, name: String) -> CmdResult<Tag> {
    lock(&app.state::<Shared>().store)
        .accept_project_suggestion(&name)
        .map_err(err)
}

#[tauri::command]
pub async fn accept_category_suggestion(
    app: AppHandle,
    field: RuleField,
    pattern: String,
    category_id: String,
) -> CmdResult<()> {
    lock(&app.state::<Shared>().store)
        .accept_category_suggestion(field, &pattern, &category_id)
        .map_err(err)
}

#[tauri::command]
pub async fn dismiss_suggestion(app: AppHandle, key: String) -> CmdResult<()> {
    lock(&app.state::<Shared>().store)
        .dismiss_suggestion(&key)
        .map_err(err)
}

#[tauri::command]
pub async fn known_apps(app: AppHandle) -> CmdResult<Vec<UsageTotal>> {
    lock(&app.state::<Shared>().store)
        .known_apps(200)
        .map_err(err)
}

#[tauri::command]
pub async fn get_privacy(app: AppHandle) -> CmdResult<PrivacySettings> {
    lock(&app.state::<Shared>().store)
        .privacy_settings()
        .map_err(err)
}

/// Varsayılan takip edilmeyen adresler (listeyi sıfırlamak için).
#[tauri::command]
pub fn default_excluded_urls() -> Vec<String> {
    tracky_core::privacy::default_excluded_urls()
}

/// Duraklatma durumu ayrı yönetilir (menü çubuğu); buradan değiştirilmez.
#[tauri::command]
pub async fn save_privacy(app: AppHandle, settings: PrivacySettings) -> CmdResult<PrivacySettings> {
    let shared = app.state::<Shared>();
    let saved = {
        let store = lock(&shared.store);
        let paused = store.privacy_settings().map_err(err)?.paused;
        let mut settings = settings;
        settings.paused = paused;
        settings.excluded_urls = settings
            .excluded_urls
            .iter()
            .filter_map(|u| tracky_core::url_util::normalize_pattern(u))
            .collect();
        for list in [
            &mut settings.excluded_apps,
            &mut settings.excluded_urls,
            &mut settings.hidden_title_apps,
            &mut settings.title_suffixes,
        ] {
            list.retain(|a| !a.trim().is_empty());
            list.sort_unstable();
            list.dedup();
        }
        store.save_privacy_settings(&settings).map_err(err)?;
        settings
    };
    // Kaydedilen hal döner: geçersiz adres kalıpları ayıklanmış olabilir.
    app.state::<crate::Worker>()
        .tx
        .send(Command::SetPrivacy(saved.clone()))
        .map_err(err)?;
    Ok(saved)
}

#[tauri::command]
pub async fn get_goals(app: AppHandle) -> CmdResult<Goals> {
    Ok(lock(&app.state::<Shared>().store)
        .setting::<Goals>(GOALS_KEY)
        .map_err(err)?
        .unwrap_or_default())
}

#[tauri::command]
pub async fn save_goals(app: AppHandle, goals: Goals) -> CmdResult<()> {
    let goals = Goals {
        daily_hours: goals.daily_hours.clamp(0.0, 24.0),
        break_after_minutes: goals.break_after_minutes.map(|m| m.clamp(10, 240)),
        day_summary_at: goals.day_summary_at.map(|m| m.min(24 * 60 - 1)),
        export_reminder_at: goals.export_reminder_at.map(|m| m.min(24 * 60 - 1)),
        limits: {
            // Kategori başına tek limit; geçersiz süreler atılır.
            let mut seen = std::collections::HashSet::new();
            goals
                .limits
                .into_iter()
                .filter(|l| {
                    (1..=24 * 60).contains(&l.minutes) && seen.insert(l.category_id.clone())
                })
                .collect()
        },
        project_goals: {
            // Proje başına tek hedef; haftada en çok 100 saat.
            let mut seen = std::collections::HashSet::new();
            goals
                .project_goals
                .into_iter()
                .filter(|g| {
                    (1..=100 * 60).contains(&g.minutes) && seen.insert(g.project_id.clone())
                })
                .collect()
        },
        focus_guard: tracky_core::FocusGuard {
            enabled: goals.focus_guard.enabled,
            threshold_minutes: goals.focus_guard.threshold_minutes.clamp(5, 120),
            work_hours_only: goals.focus_guard.work_hours_only,
            work_start_hour: goals.focus_guard.work_start_hour.min(23),
            work_end_hour: goals.focus_guard.work_end_hour.clamp(1, 24),
            distractors: {
                let mut seen = std::collections::HashSet::new();
                goals
                    .focus_guard
                    .distractors
                    .into_iter()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty() && seen.insert(s.to_lowercase()))
                    .take(40)
                    .collect()
            },
        },
        ..goals
    };
    lock(&app.state::<Shared>().store)
        .save_setting(GOALS_KEY, &goals)
        .map_err(err)?;
    app.state::<crate::Worker>()
        .tx
        .send(Command::SetGoals(goals))
        .map_err(err)
}

/// Devam eden (anlık) oturumu verilen projeye atar (`None`: kurallara döner, `NO_PROJECT`: projesiz).
/// `retro_minutes` verilirse son o kadar dakikadaki oturumlar da aynı projeye atanır.
/// Süren oturum varsa `true`, yoksa `false` döner.
#[tauri::command]
pub async fn assign_current_project(
    app: AppHandle,
    project_id: Option<String>,
    retro_minutes: Option<u32>,
) -> CmdResult<bool> {
    let (reply, rx) = std::sync::mpsc::sync_channel(1);
    app.state::<crate::Worker>()
        .tx
        .send(Command::AssignCurrent {
            project_id,
            retro_minutes,
            reply,
        })
        .map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || {
        rx.recv_timeout(std::time::Duration::from_secs(5))
            .map_err(|e| e.to_string())?
    })
    .await
    .map_err(err)?
}

/// Menü çubuğundan zaman bloğu kaydedilince sonraki bloğun başlangıcını `at`'e taşır.
#[tauri::command]
pub fn advance_sticky_start(app: AppHandle, at: String) -> CmdResult<()> {
    let at = parse_time(&at)?;
    app.state::<crate::Worker>()
        .tx
        .send(Command::AdvanceStickyStart(at))
        .map_err(err)
}

/// Tüm kayıtları İndirilenler klasörüne CSV olarak yazar ve dosyayı gösterir.
#[tauri::command]
pub async fn export_csv(app: AppHandle) -> CmdResult<String> {
    let csv = lock(&app.state::<Shared>().store)
        .export_csv()
        .map_err(err)?;
    save_download(&app, "kum", &csv)
}

/// Aramayla eşleşen oturumları (`start`'tan itibaren `days` gün) İndirilenler'e CSV yazar.
#[tauri::command]
pub async fn export_search(
    app: AppHandle,
    query: String,
    start: String,
    days: u32,
) -> CmdResult<String> {
    let first = NaiveDate::parse_from_str(&start, "%Y-%m-%d").map_err(err)?;
    let from = local_midnight(first);
    let to = local_midnight(first + Days::new(days.clamp(1, 366).into())).min(Utc::now());
    let csv = lock(&app.state::<Shared>().store)
        .export_search_csv(&query, from, to.max(from))
        .map_err(err)?;
    save_download(&app, &format!("kum-{}", file_slug(&query)), &csv)
}

/// Dosya adına uygun kısa ad: harf ve rakamlar, gerisi tire ("Müşteri X" → "müşteri-x").
fn file_slug(s: &str) -> String {
    let slug: String = tracky_core::search::fold(s)
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { '-' })
        .collect::<String>()
        .split('-')
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let slug: String = slug.chars().take(40).collect();
    if slug.is_empty() {
        "arama".into()
    } else {
        slug
    }
}

/// İndirilenler'e (yoksa ev dizinine) `ad-tarih.csv` yazar ve dosyayı gösterir.
fn save_download(app: &AppHandle, name: &str, csv: &str) -> CmdResult<String> {
    let dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().home_dir())
        .map_err(err)?;
    let path = dir.join(format!(
        "{name}-{}.csv",
        Local::now().format("%Y-%m-%d-%H%M")
    ));
    std::fs::write(&path, csv).map_err(err)?;
    reveal(&path);
    Ok(path.display().to_string())
}

/// Dosyayı Finder / Gezgin'de seçili gösterir (başarısızlık önemsiz).
pub(crate) fn reveal(path: &std::path::Path) {
    #[cfg(target_os = "macos")]
    let _ = std::process::Command::new("open")
        .arg("-R")
        .arg(path)
        .spawn();
    #[cfg(windows)]
    let _ = std::process::Command::new("explorer")
        .arg(format!("/select,{}", path.display()))
        .spawn();
    #[cfg(not(any(target_os = "macos", windows)))]
    let _ = path;
}

#[cfg(test)]
mod tests {
    use super::file_slug;

    #[test]
    fn file_slugs_are_safe() {
        assert_eq!(file_slug("Müşteri X"), "müşteri-x");
        assert_eq!(file_slug("İSTANBUL / Proje #2"), "istanbul-proje-2");
        assert_eq!(file_slug("../../etc"), "etc");
        assert_eq!(file_slug("  ***  "), "arama");
    }
}

/// Veri denetimi ([`tracky_core::store::Health`]): kayıtlarda olmaması gerekenler.
#[tauri::command]
pub async fn data_health(app: AppHandle) -> CmdResult<tracky_core::store::Health> {
    tauri::async_runtime::spawn_blocking(move || {
        lock(&app.state::<Shared>().store).health().map_err(err)
    })
    .await
    .map_err(err)?
}

/// Denetimin onarılabilen bulgularını onarır; önce yedek alınır.
#[tauri::command]
pub async fn repair_data(app: AppHandle) -> CmdResult<tracky_core::store::Repaired> {
    tauri::async_runtime::spawn_blocking(move || {
        let backup = crate::backup::backup_now_inner(&app)?;
        let done = lock(&app.state::<Shared>().store)
            .repair_health()
            .map_err(err)?;
        crate::sync::soon(&app);
        log_info!(
            "veri onarıldı: {} oturum, {} görüşme (önce yedek: {})",
            done.sessions,
            done.calls,
            backup.name
        );
        Ok(done)
    })
    .await
    .map_err(err)?
}

/// `start` verilirse `[start, start + days)`, verilmezse son `days` gündeki çalışma ritmi
/// (7×24 ısı haritası) ve proje parçalanma maliyeti.
#[tauri::command]
pub async fn rhythm(
    app: AppHandle,
    days: u32,
    start: Option<String>,
) -> CmdResult<tracky_core::rhythm::RhythmReport> {
    let parsed_start = start
        .as_deref()
        .map(|s| {
            NaiveDate::parse_from_str(s, "%Y-%m-%d").map_err(|_| format!("geçersiz tarih: {s}"))
        })
        .transpose()?;
    let clamped = i64::from(if parsed_start.is_some() {
        days.clamp(1, 366)
    } else {
        days.clamp(7, 180)
    });
    tauri::async_runtime::spawn_blocking(move || {
        let (from, to) = match parsed_start {
            Some(d) => {
                let f = local_midnight(d);
                let t =
                    local_midnight(d + chrono::Days::new(clamped as u64)).min(chrono::Utc::now());
                (f, t.max(f))
            }
            None => {
                let t = chrono::Utc::now();
                (t - chrono::Duration::days(clamped), t)
            }
        };
        let shared = app.state::<Shared>();
        lock(&shared.store).rhythm(from, to).map_err(err)
    })
    .await
    .map_err(err)?
}

/// Verilen pencere başlığı, uygulama ya da web adresi için hangi kuralların öncelik sırasıyla
/// eşleşeceğini gösterir (kural test / öncelik simülatörü).
#[tauri::command]
pub async fn test_rules(
    app: AppHandle,
    app_id: String,
    title: String,
    url: Option<String>,
) -> CmdResult<tracky_core::classify::RuleExplanation> {
    let shared = app.state::<Shared>();
    let store = lock(&shared.store);
    let classifier =
        tracky_core::Classifier::new(&store.tags().map_err(err)?, &store.rules().map_err(err)?);
    Ok(classifier.explain(&app_id, &title, url.as_deref()))
}

/// Açılıştan bir süre sonra veriyi bir kez denetler; sorun varsa günlüğe yazar (Ayarlar →
/// Hakkında'dan onarılır).
pub fn check_data_later(app: &AppHandle) {
    let app = app.clone();
    let _ = std::thread::Builder::new()
        .name("kum-health".into())
        .spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(120));
            let health = lock(&app.state::<Shared>().store).health();
            match health {
                Ok(h) if !h.is_clean() => log_info!(
                    "veri denetimi: {} ({} onarılabilir)",
                    h.summary(),
                    h.repairable()
                ),
                Ok(_) => {}
                Err(e) => log_error!("veri denetlenemedi: {e}"),
            }
        });
}
