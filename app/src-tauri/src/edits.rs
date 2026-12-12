//! Geri alınabilir düzenlemeler ve atanmamış süreyi gözden geçirme komutları.
//!
//! Her düzenleme öncesinin durumunu bir geri alma kaydına yazar ve arayüze kaydın numarasını
//! döndürür; arayüz "Geri al" bildiriminde bu numarayla [`undo`] çağırır. Kayıtlar yalnızca
//! bellekte tutulur (uygulama kapanınca silinir), en yenileri saklanır.

use std::sync::Mutex;

use chrono::{DateTime, Days, NaiveDate, Utc};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tracky_core::inbox::{RulePreview, Unassigned};
use tracky_core::learn::RuleCandidate;
use tracky_core::store::EditSnapshot;
use tracky_core::{NO_PROJECT, Rule, RuleField, Store};

use crate::lock;
use crate::tracking::{Shared, local_midnight};

type CmdResult<T> = Result<T, String>;

/// Saklanan en çok geri alma kaydı.
const MAX_UNDO: usize = 50;
/// Kural önizlemesi bu kadar günlük geçmişe bakar.
const PREVIEW_DAYS: i64 = 30;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// Bir düzenlemeyi geri almak için gerekenler.
pub enum UndoOp {
    Sessions(EditSnapshot),
    AddedRule(String),
    DeletedRule(Rule),
    DeletedTag {
        id: String,
        at: DateTime<Utc>,
    },
    /// Projenin önceki arşiv anı (`None`: arşivde değildi).
    Archived {
        id: String,
        previous: Option<DateTime<Utc>>,
    },
    /// Gün planının `[from, to)` aralığındaki önceki blokları.
    Plan {
        from: DateTime<Utc>,
        to: DateTime<Utc>,
        blocks: Vec<tracky_core::store::PlanBlock>,
    },
    /// Projesiz plan bloklarına otomatik/toplu proje ataması: geri alınınca projesiz yapılır.
    PlanBlockProjects {
        blocks: Vec<(String, DateTime<Utc>, DateTime<Utc>)>,
    },
    /// Otomatik öğrenilen kural: geri alınınca kural silinir, `auto_learned_rule_ids`
    /// temizlenir ve aynı öneri anahtarı yoksayılır (tekrar öğrenmesin).
    AutoLearnedRule {
        id: String,
        key: String,
    },
}

/// Bir geri alma kaydı.
struct Entry {
    id: u64,
    at: DateTime<Utc>,
    /// Arayüzün gösterdiği ileti ("Silindi", "LOY'a atandı"…); [`label_undo`] ile gelir.
    label: Option<String>,
    ops: Vec<UndoOp>,
}

impl Entry {
    fn snaps(&self) -> impl Iterator<Item = &EditSnapshot> {
        self.ops.iter().filter_map(|op| match op {
            UndoOp::Sessions(s) => Some(s),
            _ => None,
        })
    }

    fn plan_spans(&self) -> Vec<(DateTime<Utc>, DateTime<Utc>)> {
        let mut out = Vec::new();
        for op in &self.ops {
            match op {
                UndoOp::Plan { from, to, .. } => out.push((*from, *to)),
                UndoOp::PlanBlockProjects { blocks } => {
                    for (_, from, to) in blocks {
                        out.push((*from, *to));
                    }
                }
                _ => {}
            }
        }
        out
    }
}

/// Geri alma kayıtları: son verilen numara ve kayıtlar, eskiden yeniye.
#[derive(Default)]
struct Entries {
    last: u64,
    list: Vec<Entry>,
}

impl Entries {
    /// `i`'inci kayıt geri alınamaz: aynı süreye ya da aynı gün planına dokunan daha yeni
    /// bir düzenleme duruyor.
    fn blocked(&self, i: usize) -> bool {
        self.list[i + 1..].iter().any(|later| {
            later
                .snaps()
                .any(|l| self.list[i].snaps().any(|s| s.touches(l)))
                || later.plan_spans().into_iter().any(|(la, lb)| {
                    self.list[i]
                        .plan_spans()
                        .into_iter()
                        .any(|(sa, sb)| sa < lb && la < sb)
                })
        })
    }
}

#[derive(Default)]
pub struct UndoLog(Mutex<Entries>);

impl UndoLog {
    /// Kaydı ekler, numarasını döndürür.
    pub fn push(&self, ops: Vec<UndoOp>) -> u64 {
        let mut log = lock(&self.0);
        log.last += 1;
        let id = log.last;
        log.list.push(Entry {
            id,
            at: Utc::now(),
            label: None,
            ops,
        });
        if log.list.len() > MAX_UNDO {
            log.list.remove(0);
        }
        id
    }

    /// Kayda arayüzdeki iletisini ekler (kayıt yoksa bir şey yapmaz).
    pub fn label(&self, id: u64, label: String) {
        if let Some(e) = lock(&self.0).list.iter_mut().find(|e| e.id == id) {
            e.label = Some(label);
        }
    }

    /// Kaydı çıkarır. Aynı süreye dokunan daha yeni bir düzenleme duruyorsa çıkarılmaz
    /// (`Err`): önce o geri alınmalı.
    fn take(&self, id: u64) -> Result<Option<Entry>, ()> {
        let mut log = lock(&self.0);
        let Some(i) = log.list.iter().position(|e| e.id == id) else {
            return Ok(None);
        };
        if log.blocked(i) {
            return Err(());
        }
        Ok(Some(log.list.remove(i)))
    }

    /// Geri alma başarısız olduysa (hiçbiri uygulanmadı) kaydı aynı numarayla yerine koyar;
    /// kullanıcı "Geri al"ı yeniden deneyebilir.
    fn put_back(&self, entry: Entry) {
        let mut log = lock(&self.0);
        let i = log.list.partition_point(|e| e.id < entry.id);
        log.list.insert(i, entry);
        if log.list.len() > MAX_UNDO {
            log.list.remove(0);
        }
    }

    /// Geri alınabilecek kayıtlar, en yeni önce.
    fn history(&self) -> Vec<HistoryItem> {
        let log = lock(&self.0);
        (0..log.list.len())
            .rev()
            .map(|i| {
                let e = &log.list[i];
                HistoryItem {
                    id: e.id,
                    at: e.at,
                    label: e.label.clone(),
                    blocked: log.blocked(i),
                }
            })
            .collect()
    }
}

/// Değişiklik geçmişindeki bir satır.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryItem {
    id: u64,
    at: DateTime<Utc>,
    label: Option<String>,
    /// Aynı süreye dokunan daha yeni bir değişiklik var: önce o geri alınmalı.
    blocked: bool,
}

/// Değişiklik sayısı ve geri alma numarası.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Edited {
    pub changed: usize,
    pub undo: u64,
    /// Elle atamadan sonra: atanan süre bir alışkanlığa dönüştüyse önerilen kural
    /// (bildirimde "Kural yap").
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suggestion: Option<RuleCandidate>,
}

impl Edited {
    pub fn new(changed: usize, undo: u64) -> Self {
        Self {
            changed,
            undo,
            suggestion: None,
        }
    }
}

pub const AUTO_LEARN_KEY: &str = "auto_learn_rules";
pub const AUTO_LEARNED_IDS_KEY: &str = "auto_learned_rule_ids";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoLearnedRule {
    pub rule_id: String,
    pub undo: u64,
    pub key: String,
    pub pattern: String,
    pub project_name: String,
}

fn auto_learn_enabled(store: &Store) -> bool {
    store
        .setting::<bool>(AUTO_LEARN_KEY)
        .ok()
        .flatten()
        .unwrap_or(true)
}

fn auto_learned_ids(store: &Store) -> Vec<String> {
    store
        .setting::<Vec<String>>(AUTO_LEARNED_IDS_KEY)
        .ok()
        .flatten()
        .unwrap_or_default()
}

fn record_auto_learned_id(store: &Store, id: &str) {
    let mut ids = auto_learned_ids(store);
    if !ids.iter().any(|x| x == id) {
        ids.push(id.to_string());
    }
    // Arşivdeki projelerin kuralları dahil silinmemiş kuralları koru.
    if let Ok(rules) = store.all_rules() {
        let live: std::collections::HashSet<&str> = rules.iter().map(|r| r.id.as_str()).collect();
        ids.retain(|x| live.contains(x.as_str()));
    }
    let _ = store.save_setting(AUTO_LEARNED_IDS_KEY, &ids);
}

fn remove_auto_learned_id(store: &Store, id: &str) {
    let mut ids = auto_learned_ids(store);
    let before = ids.len();
    ids.retain(|x| x != id);
    if ids.len() != before {
        let _ = store.save_setting(AUTO_LEARNED_IDS_KEY, &ids);
    }
}

/// İki Mac aynı alışkanlığı çevrimdışı / eşzamanlı öğrendiğinde çift kural oluşmasın diye
/// aday anahtarından deterministik UUID üretir.
fn deterministic_rule_id(candidate_key: &str) -> String {
    use sha2::{Digest, Sha256};
    let hash = Sha256::digest(format!("kum-auto-rule:{candidate_key}").as_bytes());
    let mut b = [0u8; 16];
    b.copy_from_slice(&hash[..16]);
    b[6] = (b[6] & 0x0f) | 0x50;
    b[8] = (b[8] & 0x3f) | 0x80;
    uuid::Uuid::from_bytes(b).to_string()
}

/// Yüksek güvenli bir adayı otomatik kural olarak kaydeder (çağıran kilidi bıraktıktan sonra
/// isterse `"auto-learned-rule"` olayını yayar).
fn commit_auto_learned(
    app: &AppHandle,
    store: &Store,
    candidate: &RuleCandidate,
) -> Option<AutoLearnedRule> {
    let mut rule = candidate.rule();
    rule.id = deterministic_rule_id(&candidate.key);
    if let Err(e) = store.upsert_rule(&rule) {
        log_error!("otomatik kural kaydedilemedi: {e}");
        return None;
    }
    record_auto_learned_id(store, &rule.id);
    let undo = record(
        app,
        vec![UndoOp::AutoLearnedRule {
            id: rule.id.clone(),
            key: candidate.key.clone(),
        }],
    );
    let label = format!(
        "Otomatik kural: \"{}\" → {}",
        candidate.pattern, candidate.project_name
    );
    app.state::<UndoLog>().label(undo, label);
    let payload = AutoLearnedRule {
        rule_id: rule.id,
        undo,
        key: candidate.key.clone(),
        pattern: candidate.pattern.clone(),
        project_name: candidate.project_name.clone(),
    };
    log_info!(
        "otomatik kural öğrenildi: \"{}\" → {}",
        payload.pattern,
        payload.project_name
    );
    Some(payload)
}

/// Elle `project_id` projesine atamadan sonra önerilecek kural (`[from, to)` içinde, `ids`
/// verilirse yalnızca o oturumlar). Otomatik öğrenme açıksa ve aday yüksek güvenliyse kuralı
/// doğrudan ekler ve bildirim gönderir; değilse elle onay için öneri döndürür.
pub fn rule_suggestion_after(
    app: &AppHandle,
    project_id: Option<&str>,
    from: DateTime<Utc>,
    to: DateTime<Utc>,
    ids: Option<&[uuid::Uuid]>,
) -> Option<RuleCandidate> {
    let project = project_id.filter(|p| *p != NO_PROJECT)?;
    let (candidate, learned) = {
        let shared = app.state::<Shared>();
        let store = lock(&shared.store);
        let candidate = store
            .rule_suggestion_after(Utc::now(), project, from, to, ids)
            .ok()
            .flatten()?;
        if auto_learn_enabled(&store) && candidate.is_high_confidence() {
            if let Some(payload) = commit_auto_learned(app, &store, &candidate) {
                (None, Some(payload))
            } else {
                (Some(candidate), None)
            }
        } else {
            (Some(candidate), None)
        }
    };
    if let Some(payload) = learned {
        let _ = app.emit("auto-learned-rule", &payload);
        crate::sync::soon(app);
    }
    candidate
}

#[tauri::command]
pub async fn get_auto_learn(app: AppHandle) -> CmdResult<bool> {
    Ok(auto_learn_enabled(&lock(&app.state::<Shared>().store)))
}

#[tauri::command]
pub async fn set_auto_learn(app: AppHandle, enabled: bool) -> CmdResult<()> {
    lock(&app.state::<Shared>().store)
        .save_setting(AUTO_LEARN_KEY, &enabled)
        .map_err(err)
}

/// Otomatik öğrenilip hâlâ etkin olan kuralların kimlikleri.
#[tauri::command]
pub async fn get_auto_learned_rule_ids(app: AppHandle) -> CmdResult<Vec<String>> {
    let shared = app.state::<Shared>();
    let store = lock(&shared.store);
    let ids = auto_learned_ids(&store);
    let rules = store.rules().map_err(err)?;
    let live: std::collections::HashSet<&str> = rules.iter().map(|r| r.id.as_str()).collect();
    Ok(ids
        .into_iter()
        .filter(|id| live.contains(id.as_str()))
        .collect())
}

/// Son 30 günün elle atamalarından tüm yüksek güvenli kuralları yinelemeli olarak öğrenir:
/// her kural eklendikten sonra kalan adaylar güncel kural kümesine göre yeniden değerlendirilir
/// (çakışan ya da gölgelenen kural eklenmez, 5 öğe sınırına takılmaz).
#[tauri::command]
pub async fn auto_learn_now(app: AppHandle) -> CmdResult<Vec<AutoLearnedRule>> {
    let app_for_sync = app.clone();
    let learned =
        tauri::async_runtime::spawn_blocking(move || -> CmdResult<Vec<AutoLearnedRule>> {
            let mut learned = Vec::new();
            for _ in 0..20 {
                let shared = app.state::<Shared>();
                let store = lock(&shared.store);
                let next = store
                    .all_rule_suggestions(Utc::now())
                    .map_err(err)?
                    .into_iter()
                    .find(|c| c.is_high_confidence());
                let Some(candidate) = next else {
                    break;
                };
                let Some(item) = commit_auto_learned(&app, &store, &candidate) else {
                    break;
                };
                learned.push(item);
            }
            Ok(learned)
        })
        .await
        .map_err(err)??;
    if !learned.is_empty() {
        crate::sync::soon(&app_for_sync);
    }
    Ok(learned)
}

pub fn record(app: &AppHandle, ops: Vec<UndoOp>) -> u64 {
    app.state::<UndoLog>().push(ops)
}

fn apply(store: &Store, op: &UndoOp) -> tracky_core::store::Result<()> {
    match op {
        UndoOp::Sessions(snap) => store.restore_snapshot(snap),
        UndoOp::AddedRule(id) => store.delete_rule(id),
        UndoOp::AutoLearnedRule { id, key } => {
            store.delete_rule(id)?;
            remove_auto_learned_id(store, id);
            store.dismiss_rule_suggestion(key)
        }
        UndoOp::DeletedRule(rule) => store.restore_rule(rule),
        UndoOp::DeletedTag { id, at } => store.restore_tag(id, *at),
        UndoOp::Archived { id, previous } => store.set_tag_archived_at(id, *previous),
        UndoOp::Plan { from, to, blocks } => store.replace_plan(*from, *to, blocks).map(|_| ()),
        UndoOp::PlanBlockProjects { blocks } => {
            let ids: Vec<String> = blocks.iter().map(|(id, _, _)| id.clone()).collect();
            store.clear_plan_blocks_project(&ids)
        }
    }
}

/// Düzenlemeyi geri alır (en son yapılan önce).
#[tauri::command]
pub async fn undo(app: AppHandle, id: u64) -> CmdResult<()> {
    let shared = app.state::<Shared>();
    let store = lock(&shared.store);
    let log = app.state::<UndoLog>();
    let entry = log
        .take(id)
        .map_err(|()| "Bu aralıkta daha sonra yapılan bir değişiklik var; önce onu geri al.")?
        .ok_or("Bu değişiklik artık geri alınamıyor.")?;
    undo_ops(&store, &entry.ops).map_err(|e| {
        log.put_back(entry);
        err(e)
    })?;
    drop(store);
    let _ = app
        .state::<crate::Worker>()
        .tx
        .send(crate::tracking::Command::Refresh);
    let _ = app.emit("changed", ());
    Ok(())
}

/// Geri alma kaydına arayüzün gösterdiği iletiyi ekler (değişiklik geçmişinde görünür).
#[tauri::command]
pub fn label_undo(app: AppHandle, id: u64, label: String) {
    let label: String = label.chars().take(200).collect();
    app.state::<UndoLog>().label(id, label);
}

/// Bu açılışta yapılan, hâlâ geri alınabilecek değişiklikler (en yeni önce).
#[tauri::command]
pub fn undo_history(app: AppHandle) -> Vec<HistoryItem> {
    app.state::<UndoLog>().history()
}

/// İşlemleri sondan başa, tek işlemde (transaction) uygular: biri başarısız olursa hiçbiri
/// kalmaz.
fn undo_ops(store: &Store, ops: &[UndoOp]) -> tracky_core::store::Result<()> {
    store.atomic(|store| ops.iter().rev().try_for_each(|op| apply(store, op)))
}

fn range(start: &str, days: u32) -> CmdResult<(DateTime<Utc>, DateTime<Utc>)> {
    let first = NaiveDate::parse_from_str(start, "%Y-%m-%d").map_err(err)?;
    let from = local_midnight(first);
    let to = local_midnight(first + Days::new(days.clamp(1, 92).into())).min(Utc::now());
    Ok((from, to.max(from)))
}

/// `start` gününden itibaren `days` günün atanmamış süresi.
#[tauri::command]
pub async fn get_unassigned(app: AppHandle, start: String, days: u32) -> CmdResult<Unassigned> {
    let (from, to) = range(&start, days)?;
    lock(&app.state::<Shared>().store)
        .unassigned(from, to)
        .map_err(err)
}

/// Bir grubu (ya da içindeki bir başlığı) projeye atar; `rule` verilirse önce kural eklenir
/// (kural geçmişe de uygulanır; kurala uymayan oturumlar elle atanır).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn assign_unassigned(
    app: AppHandle,
    start: String,
    days: u32,
    key: String,
    title: Option<String>,
    project_id: Option<String>,
    rule: Option<(RuleField, String)>,
) -> CmdResult<Edited> {
    let (from, to) = range(&start, days)?;
    let shared = app.state::<Shared>();
    let store = lock(&shared.store);
    let with_rule = rule.is_some();
    let (changed, ops, ids) = store
        .atomic(|store| {
            assign(
                store,
                from,
                to,
                &key,
                title.as_deref(),
                project_id.as_deref(),
                rule,
            )
        })
        .map_err(err)?;
    drop(store);
    let mut edited = Edited::new(changed, record(&app, ops));
    // Kuralla atandıysa öneri gereksiz.
    if !with_rule && changed > 0 {
        edited.suggestion =
            rule_suggestion_after(&app, project_id.as_deref(), from, to, Some(&ids));
    }
    Ok(edited)
}

/// [`assign_unassigned`]'ın depo tarafı; çağıran tek işlemde çalıştırır (kural eklenip
/// oturumlar atanamazsa kural da kalmaz).
fn assign(
    store: &Store,
    from: DateTime<Utc>,
    to: DateTime<Utc>,
    key: &str,
    title: Option<&str>,
    project_id: Option<&str>,
    rule: Option<(RuleField, String)>,
) -> tracky_core::store::Result<(usize, Vec<UndoOp>, Vec<uuid::Uuid>)> {
    let mut ops = Vec::new();
    if let (Some(project), Some((field, pattern))) = (project_id, rule) {
        let id = uuid::Uuid::new_v4().to_string();
        store.upsert_rule(&Rule {
            id: id.clone(),
            tag_id: project.to_string(),
            field,
            pattern,
        })?;
        ops.push(UndoOp::AddedRule(id));
    }
    let ids = store.unassigned_sessions(from, to, key, title)?;
    let snap = store.snapshot_sessions(&ids)?;
    let changed = store.set_project_for(&ids, project_id)?;
    ops.push(UndoOp::Sessions(snap));
    Ok((changed, ops, ids))
}

/// Arama sonuçlarındaki oturumları (ve verilirse yalnızca seçilen `[app_id, title]` pencerelerini)
/// toplu olarak bir projeye atar; `None` kurallara döndürür. Geri alınabilir.
#[tauri::command]
pub async fn assign_search_results(
    app: AppHandle,
    query: String,
    start: String,
    days: u32,
    project_id: Option<String>,
    windows: Option<Vec<(String, String)>>,
) -> CmdResult<Edited> {
    let first = NaiveDate::parse_from_str(&start, "%Y-%m-%d").map_err(err)?;
    let from = local_midnight(first);
    let to = local_midnight(first + Days::new(days.clamp(1, 366).into()))
        .min(Utc::now())
        .max(from);
    let shared = app.state::<Shared>();
    let store = lock(&shared.store);
    let (changed, ops) = store
        .atomic(|store| {
            let ids = store.search_sessions(&query, from, to, windows.as_deref())?;
            if ids.is_empty() {
                return Ok((0, Vec::new()));
            }
            let snap = store.snapshot_sessions(&ids)?;
            let changed = store.set_project_for(&ids, project_id.as_deref())?;
            Ok((changed, vec![UndoOp::Sessions(snap)]))
        })
        .map_err(err)?;
    drop(store);
    Ok(Edited::new(
        changed,
        if ops.is_empty() { 0 } else { record(&app, ops) },
    ))
}

/// Takvim bloğundaki bir pencereyi (uygulama + başlık, `[from, to)` içinde) projeye atar;
/// `None` elle atamayı kaldırıp kurallara bırakır. Geri alınabilir.
#[tauri::command]
pub async fn assign_window(
    app: AppHandle,
    from: DateTime<Utc>,
    to: DateTime<Utc>,
    app_id: String,
    title: String,
    project_id: Option<String>,
) -> CmdResult<Edited> {
    let shared = app.state::<Shared>();
    let store = lock(&shared.store);
    let (changed, ops, ids) = store
        .atomic(|store| {
            let ids = store.window_sessions(from, to, &app_id, &title)?;
            let snap = store.snapshot_sessions(&ids)?;
            let changed = store.set_project_for(&ids, project_id.as_deref())?;
            Ok((changed, vec![UndoOp::Sessions(snap)], ids))
        })
        .map_err(err)?;
    drop(store);
    let mut edited = Edited::new(changed, record(&app, ops));
    if changed > 0 {
        edited.suggestion =
            rule_suggestion_after(&app, project_id.as_deref(), from, to, Some(&ids));
    }
    Ok(edited)
}

/// Grubu atanmamış listesinde gösterme ya da yeniden göster.
#[tauri::command]
pub async fn ignore_unassigned(app: AppHandle, key: String, ignored: bool) -> CmdResult<()> {
    lock(&app.state::<Shared>().store)
        .set_unassigned_ignored(&key, ignored)
        .map_err(err)
}

/// Yoksayılan gruplar.
#[tauri::command]
pub async fn ignored_unassigned(app: AppHandle) -> CmdResult<Vec<String>> {
    lock(&app.state::<Shared>().store)
        .ignored_unassigned()
        .map_err(err)
}

/// Son 30 günün elle atamalarından öğrenilen kural önerileri (Gözden geçir).
#[tauri::command]
pub async fn rule_suggestions(app: AppHandle) -> CmdResult<Vec<RuleCandidate>> {
    lock(&app.state::<Shared>().store)
        .rule_suggestions(Utc::now())
        .map_err(err)
}

/// Kural önerisini bir daha gösterme.
#[tauri::command]
pub async fn dismiss_rule_suggestion(app: AppHandle, key: String) -> CmdResult<()> {
    lock(&app.state::<Shared>().store)
        .dismiss_rule_suggestion(&key)
        .map_err(err)
}

/// Kural eklenseydi son 30 günde ne değişirdi?
#[tauri::command]
pub async fn preview_rule(
    app: AppHandle,
    tag_id: String,
    field: RuleField,
    pattern: String,
) -> CmdResult<RulePreview> {
    let rule = Rule {
        id: String::new(),
        tag_id,
        field,
        pattern,
    };
    lock(&app.state::<Shared>().store)
        .preview_rule(&rule, Utc::now(), PREVIEW_DAYS)
        .map_err(err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tracky_core::{Session, Tag, TagKind};

    fn t(min: i64) -> DateTime<Utc> {
        DateTime::from_timestamp(1_700_000_000 + min * 60, 0).unwrap()
    }

    fn tag(store: &Store, kind: TagKind) -> String {
        let tag = Tag {
            id: uuid::Uuid::new_v4().to_string(),
            kind,
            name: "kum".into(),
            color: 1,
        };
        store.upsert_tag(&tag, 0).unwrap();
        tag.id
    }

    fn session(title: &str, from: i64, to: i64) -> Session {
        Session {
            id: uuid::Uuid::new_v4(),
            app_id: "com.apple.Safari".into(),
            app_name: "Safari".into(),
            title: title.into(),
            url: None,
            domain: None,
            started_at: t(from),
            ended_at: t(to),
            category_id: None,
            project_id: None,
            block_from: None,
            passive: false,
        }
    }

    fn projects(store: &Store) -> Vec<Option<String>> {
        let mut v: Vec<_> = store
            .sessions_between(t(-10), t(100))
            .unwrap()
            .into_iter()
            .map(|s| s.project_id)
            .collect();
        v.sort();
        v
    }

    #[test]
    fn failed_undo_changes_nothing_and_can_be_retried() {
        let store = Store::open_in_memory().unwrap();
        let p = tag(&store, TagKind::Project);
        let rule = store.rules().unwrap()[0].clone();
        store.upsert_session(&session("Plan", 0, 30)).unwrap();
        let ids: Vec<_> = store
            .sessions_between(t(0), t(30))
            .unwrap()
            .iter()
            .map(|s| s.id)
            .collect();
        let snap = store.snapshot_sessions(&ids).unwrap();
        store.set_project_for(&ids, Some(&p)).unwrap();

        // Sondan başa: kural silinir, oturum geri döner, sonra var olmayan etiketin geri
        // getirilmesi başarısız olur. Hiçbiri kalmamalı.
        let ops = vec![
            UndoOp::DeletedTag {
                id: "yok".into(),
                at: Utc::now(),
            },
            UndoOp::Sessions(snap),
            UndoOp::AddedRule(rule.id.clone()),
        ];
        assert!(undo_ops(&store, &ops).is_err());
        assert!(store.rules().unwrap().iter().any(|r| r.id == rule.id));
        assert_eq!(projects(&store), vec![Some(p.clone())]);

        // Sorunlu işlem olmadan yeniden denenince hepsi uygulanır.
        assert!(undo_ops(&store, &ops[1..]).is_ok());
        assert!(store.rules().unwrap().iter().all(|r| r.id != rule.id));
        assert_eq!(projects(&store), vec![None]);

        let log = UndoLog::default();
        let (older, newer) = (log.push(Vec::new()), log.push(Vec::new()));
        let failed = log.push(Vec::new());
        let taken = log.take(failed).unwrap().unwrap();
        log.put_back(taken);
        assert!(matches!(log.take(failed), Ok(Some(_))));
        assert!(matches!(log.take(older), Ok(Some(_))));
        assert!(matches!(log.take(newer), Ok(Some(_))));
        assert!(matches!(log.take(newer), Ok(None)));

        // Aynı süreye dokunan düzenlemeler sondan başa geri alınır.
        let at = |min: i64| chrono::DateTime::<Utc>::UNIX_EPOCH + chrono::Duration::minutes(min);
        let wide = store.snapshot_range(at(0), at(60)).unwrap();
        let inner = store.snapshot_range(at(15), at(30)).unwrap();
        let apart = store.snapshot_range(at(120), at(180)).unwrap();
        let older = log.push(vec![UndoOp::Sessions(wide)]);
        let newer = log.push(vec![UndoOp::Sessions(inner)]);
        let other = log.push(vec![UndoOp::Sessions(apart)]);
        assert!(
            log.take(older).is_err(),
            "yenisi dururken eskisi geri alınmaz"
        );
        assert!(
            matches!(log.take(other), Ok(Some(_))),
            "başka aralık engellemez"
        );
        assert!(matches!(log.take(newer), Ok(Some(_))));
        assert!(matches!(log.take(older), Ok(Some(_))));

        // Geçmiş: en yeni önce, iletisiyle; aynı süreye dokunan eskisi engelli görünür.
        let wide = store.snapshot_range(at(0), at(60)).unwrap();
        let inner = store.snapshot_range(at(15), at(30)).unwrap();
        let older = log.push(vec![UndoOp::Sessions(wide)]);
        let newer = log.push(vec![UndoOp::Sessions(inner)]);
        log.label(older, "LOY'a atandı".into());
        log.label(newer, "Silindi".into());
        let items = log.history();
        assert_eq!(items.len(), 2);
        assert_eq!(
            (items[0].id, items[0].label.as_deref()),
            (newer, Some("Silindi"))
        );
        assert_eq!(items[1].label.as_deref(), Some("LOY'a atandı"));
        assert!(!items[0].blocked && items[1].blocked);
        log.take(newer).unwrap();
        assert!(
            !log.history()[0].blocked,
            "yenisi geri alınınca eskisi açılır"
        );
    }

    #[test]
    fn failed_assign_does_not_leave_the_rule() {
        let store = Store::open_in_memory().unwrap();
        store.upsert_session(&session("Plan", 0, 30)).unwrap();
        let rules = store.rules().unwrap().len();
        // Kategoriye kural eklenebilir ama oturumlara proje olarak verilemez: atama başarısız
        // olur, kural da geri alınmalı.
        let category = tag(&store, TagKind::Category);
        let rule = Some((RuleField::Title, "LOY-".to_string()));
        let out = store.atomic(|s| {
            assign(
                s,
                t(0),
                t(60),
                "app:com.apple.Safari",
                None,
                Some(&category),
                rule.clone(),
            )
        });
        assert!(out.is_err());
        assert_eq!(store.rules().unwrap().len(), rules);

        let p = tag(&store, TagKind::Project);
        let (changed, ops, _) = store
            .atomic(|s| assign(s, t(0), t(60), "app:com.apple.Safari", None, Some(&p), rule))
            .unwrap();
        assert_eq!(changed, 1);
        assert_eq!(store.rules().unwrap().len(), rules + 1);
        assert_eq!(projects(&store), vec![Some(p)]);
        undo_ops(&store, &ops).unwrap();
        assert_eq!(store.rules().unwrap().len(), rules);
        assert_eq!(projects(&store), vec![None]);
    }

    #[test]
    fn archiving_can_be_undone() {
        let store = Store::open_in_memory().unwrap();
        let kum = store.accept_project_suggestion("Kum").unwrap();
        let snap = store.archive_project(&kum.id).unwrap();
        assert!(store.archived_projects().unwrap().contains(&kum.id));
        // archive_project komutunun kaydettiği işlemler.
        let ops = vec![
            UndoOp::Archived {
                id: kum.id.clone(),
                previous: None,
            },
            UndoOp::Sessions(snap),
        ];
        assert!(undo_ops(&store, &ops).is_ok());
        assert!(store.archived_projects().unwrap().is_empty());
        assert!(store.rules().unwrap().iter().any(|r| r.tag_id == kum.id));

        // Arşivden çıkarmanın geri alınması önceki arşiv anına döner.
        store.archive_project(&kum.id).unwrap();
        let previous = store.unarchive_project(&kum.id).unwrap();
        assert!(previous.is_some());
        let ops = vec![UndoOp::Archived {
            id: kum.id.clone(),
            previous,
        }];
        assert!(undo_ops(&store, &ops).is_ok());
        assert_eq!(store.tag_extras().unwrap()[&kum.id].archived_at, previous);
    }
}
