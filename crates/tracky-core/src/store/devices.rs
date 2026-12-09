//! Bilgisayarlar: adları (eşitlenen `device:<kimlik>` ayarları) ve raporda hangi sürenin
//! hangi bilgisayardan geldiği.

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{Result, Store, StoreError};
pub use crate::blocks::BlockDevice;
use crate::model::Session;
pub use crate::report::DeviceTotal;
use crate::report::Report;

/// Bilgisayar adlarının ayar anahtarı öneki; değer [`DeviceInfo`]. Eşitlenir (her bilgisayar
/// kendi satırını yazar, ad başka bilgisayardan da değiştirilebilir).
pub const DEVICE_KEY_PREFIX: &str = "device:";

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeviceInfo {
    pub name: String,
    /// `macos`, `windows` ...
    #[serde(default)]
    pub os: String,
    /// Model ailesi ("Mac Studio", "MacBook Pro" ...); bilinmiyorsa boş. Arayüz ikonu buna göre seçer.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub model: String,
    /// Bu andan beri görüşmeleri kaydediyor ([`crate::calls`]); kaydetmiyorsa boş. Bu
    /// bilgisayarda geçen toplantıya katılım ancak bundan sonrası için yargılanır.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub calls_from: Option<DateTime<Utc>>,
    /// "Bu Mac Hakkında"daki görsel (`data:image/png;base64,...`); bilinmiyorsa boş.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub icon: String,
    /// Kum sürümü ("0.9.74"); sürümünü yazmayan (0.9.74'ten eski) bilgisayarda boş. Eski
    /// sürüm kaydı yeniden yazarken bu alanı düşürür; bilgisayar her açılışta yeniden yazar.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub version: String,
}

/// Kayıtlı bir bilgisayar (ayarlarda listelemek ve yeniden adlandırmak için).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownDevice {
    pub id: String,
    pub name: String,
    pub os: String,
    pub model: String,
    pub icon: String,
    pub current: bool,
    /// Kum sürümü; bilinmiyorsa (0.9.74'ten eski) boş.
    pub version: String,
    /// Bu bilgisayarın kaydettiği son süre.
    pub last_seen: Option<DateTime<Utc>>,
    /// Son [`OUTDATED_ACTIVE_DAYS`] günde kullanılmış ve bu bilgisayardan eski sürümde: eşitlenen
    /// yeni bilgileri okuyamaz, o bilgisayarda da güncellenmeli.
    pub outdated: bool,
}

/// Bundan uzun süredir kayıt yapmayan bilgisayarın sürümü uyarı sayılmaz (artık kullanılmıyor).
pub const OUTDATED_ACTIVE_DAYS: i64 = 14;

/// `a` sürümü `b`'den eski mi? Sürümü bilinmeyen (boş) en eskidir; sayı olmayan parça 0 sayılır.
pub fn older_version(a: &str, b: &str) -> bool {
    let parts = |v: &str| -> Vec<u64> { v.split('.').map(|p| p.parse().unwrap_or(0)).collect() };
    match (a.trim(), b.trim()) {
        (_, "") => false,
        ("", _) => true,
        (a, b) => parts(a) < parts(b),
    }
}

/// Başka bir bilgisayarda son birkaç dakikada kaydedilmiş aktif çalışma özeti.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteActivity {
    pub device_id: String,
    pub device_name: String,
    pub model: String,
    pub app_name: String,
    pub project_name: Option<String>,
    pub project_color: Option<u8>,
    pub last_seen: DateTime<Utc>,
}

impl Store {
    /// Bu bilgisayarı adıyla kaydeder; zaten kayıtlıysa (adı başka yerden verilmiş olabilir)
    /// adına dokunmaz, yalnızca modelini ve görselini günceller (boş gelen değer kayıtlıyı
    /// silmez).
    pub fn register_device(&self, name: &str, os: &str, model: &str, icon: &str) -> Result<()> {
        let key = format!("{DEVICE_KEY_PREFIX}{}", self.device_id);
        let (model, icon) = (model.trim(), icon.trim());
        if let Some(mut info) = self.setting::<DeviceInfo>(&key)? {
            let before = info.clone();
            if !model.is_empty() {
                info.model = model.into();
            }
            if !icon.is_empty() {
                info.icon = icon.into();
            }
            if info != before {
                self.save_setting(&key, &info)?;
            }
            return Ok(());
        }
        let name = name.trim();
        let name = if name.is_empty() {
            default_name(os)
        } else {
            name
        };
        self.save_setting(
            &key,
            &DeviceInfo {
                name: name.into(),
                os: os.into(),
                model: model.into(),
                icon: icon.into(),
                ..DeviceInfo::default()
            },
        )
    }

    /// Bu bilgisayarın Kum sürümünü kaydına yazar: öteki bilgisayarlar geride kalanı görür
    /// ([`KnownDevice::outdated`]). Sürüm değiştiyse eski sürümün okuyamayıp atladığı satırların
    /// tabloları bir sonraki eşitlemede baştan çekilir ([`crate::sync::refetch_skipped`]).
    /// [`Store::register_device`]'dan sonra çağrılır; sürüm değişti mi döner.
    pub fn record_app_version(&self, version: &str) -> Result<bool> {
        let key = format!("{DEVICE_KEY_PREFIX}{}", self.device_id);
        // Kaydı yoksa (adı yazılamadı) adsız kayıt açılmaz; sürüm bir sonraki açılışta yazılır.
        let Some(mut info) = self.setting::<DeviceInfo>(&key)? else {
            return Ok(false);
        };
        if info.version == version {
            return Ok(false);
        }
        info.version = version.into();
        self.save_setting(&key, &info)?;
        crate::sync::refetch_skipped(self)?;
        Ok(true)
    }

    /// Bir bilgisayarın adını değiştirir (bu ya da başka bir bilgisayar).
    pub fn rename_device(&self, id: &str, name: &str) -> Result<()> {
        let name = name.trim();
        if name.is_empty() {
            return Err(StoreError::Invalid("bilgisayar adı boş".into()));
        }
        Uuid::parse_str(id).map_err(|e| StoreError::Invalid(e.to_string()))?;
        let key = format!("{DEVICE_KEY_PREFIX}{id}");
        // Adı hiç kaydedilmemiş bilgisayarın türü tahminden gelir.
        let mut info = self
            .resolve_names(&[id.to_string()])?
            .remove(id)
            .unwrap_or_default();
        info.name = name.into();
        self.save_setting(&key, &info)
    }

    /// Kayıtlı bilgisayarlar ve kaydı olmayan ama oturumu bulunanlar (tahmini adla).
    pub fn known_devices(&self) -> Result<Vec<KnownDevice>> {
        self.known_devices_at(Utc::now())
    }

    fn known_devices_at(&self, now: DateTime<Utc>) -> Result<Vec<KnownDevice>> {
        let seen: HashMap<String, i64> = self
            .conn
            .prepare(
                "SELECT device_id, MAX(ended_at) FROM sessions WHERE deleted_at IS NULL
                 GROUP BY device_id",
            )?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        let mut ids: HashSet<String> = seen.keys().cloned().collect();
        ids.extend(self.device_names()?.into_keys());
        let own = self.device_id.to_string();
        ids.insert(own.clone());
        let names = self.resolve_names(&ids.into_iter().collect::<Vec<_>>())?;
        let mine = names
            .get(&own)
            .map(|i| i.version.clone())
            .unwrap_or_default();
        let active_since = now - chrono::Duration::days(OUTDATED_ACTIVE_DAYS);
        let mut out: Vec<KnownDevice> = names
            .into_iter()
            .map(|(id, info)| {
                let current = id == own;
                let last_seen = seen.get(&id).map(|ms| super::from_ms(*ms));
                KnownDevice {
                    outdated: !current
                        && last_seen.is_some_and(|t| t >= active_since)
                        && older_version(&info.version, &mine),
                    current,
                    id,
                    name: info.name,
                    os: info.os,
                    model: info.model,
                    icon: info.icon,
                    version: info.version,
                    last_seen,
                }
            })
            .collect();
        out.sort_by(|a, b| b.current.cmp(&a.current).then(a.name.cmp(&b.name)));
        Ok(out)
    }

    /// `device:` ayarlarındaki adlar.
    fn device_names(&self) -> Result<HashMap<String, DeviceInfo>> {
        let rows: Vec<(String, String)> = self
            .conn
            .prepare("SELECT key, value FROM settings WHERE key LIKE 'device:%'")?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        Ok(rows
            .into_iter()
            .filter_map(|(key, value)| {
                let id = key.strip_prefix(DEVICE_KEY_PREFIX)?.to_string();
                Some((id, serde_json::from_str(&value).ok()?))
            })
            .collect())
    }

    /// Bilgisayarların görünen adları. Adı kaydedilmemiş (eski sürüm) bilgisayarın türü
    /// uygulama yollarından tahmin edilir; aynı adlar kimliğin başıyla ayrılır.
    fn resolve_names(&self, ids: &[String]) -> Result<HashMap<String, DeviceInfo>> {
        let known = self.device_names()?;
        let mut out: HashMap<String, DeviceInfo> = HashMap::new();
        for id in ids {
            let info = match known.get(id) {
                Some(info) => info.clone(),
                None => {
                    let windows: bool = self.conn.query_row(
                        "SELECT EXISTS (SELECT 1 FROM sessions WHERE device_id = ?1
                           AND substr(app_id, 2, 2) = ':\\')",
                        params![id],
                        |r| r.get(0),
                    )?;
                    let os = if windows { "windows" } else { "macos" };
                    DeviceInfo {
                        name: default_name(os).into(),
                        os: os.into(),
                        ..DeviceInfo::default()
                    }
                }
            };
            out.insert(id.clone(), info);
        }
        let mut seen: HashMap<String, usize> = HashMap::new();
        for info in out.values() {
            *seen.entry(info.name.clone()).or_default() += 1;
        }
        for (id, info) in &mut out {
            if seen[&info.name] > 1 {
                let short: String = id.chars().take(4).collect();
                info.name = format!("{} ({short})", info.name);
            }
        }
        Ok(out)
    }

    /// Başka cihazlarda `within_secs` saniye içinde son etkinliği görülen en güncel oturumlar.
    pub fn other_active_devices(
        &self,
        now: DateTime<Utc>,
        within_secs: i64,
    ) -> Result<Vec<RemoteActivity>> {
        let cutoff = super::ms(now - chrono::Duration::seconds(within_secs.max(1)));
        let now_ms = super::ms(now);
        let own = self.device_id.to_string();
        let mut stmt = self.conn.prepare(
            "SELECT device_id, id, app_id, app_name, title, url, domain, started_at, ended_at,
                    category_id, project_id, passive
             FROM sessions
             WHERE deleted_at IS NULL AND device_id != ?1 AND ended_at >= ?2
               AND started_at <= ?3 AND app_id != ?4
               AND app_id != ?5 AND app_id NOT LIKE ?6
             ORDER BY ended_at DESC",
        )?;
        let manual_prefix = format!("{}/%", crate::model::MANUAL_APP_ID);
        let rows = stmt
            .query_map(
                params![
                    own,
                    cutoff,
                    now_ms,
                    crate::model::IDLE_APP_ID,
                    crate::model::MANUAL_APP_ID,
                    manual_prefix
                ],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        crate::model::Session {
                            id: uuid::Uuid::parse_str(&r.get::<_, String>(1)?)
                                .unwrap_or_else(|_| uuid::Uuid::nil()),
                            app_id: r.get(2)?,
                            app_name: r.get(3)?,
                            title: r.get(4)?,
                            url: r.get(5)?,
                            domain: r.get(6)?,
                            started_at: super::from_ms(r.get(7)?),
                            ended_at: super::from_ms(r.get(8)?),
                            category_id: r.get(9)?,
                            project_id: r.get(10)?,
                            block_from: None,
                            passive: r.get::<_, i64>(11)? != 0,
                        },
                    ))
                },
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if rows.is_empty() {
            return Ok(Vec::new());
        }
        let mut latest: Vec<(String, crate::model::Session)> = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for (dev, s) in rows {
            if seen.insert(dev.clone()) {
                latest.push((dev, s));
            }
        }
        let ids: Vec<String> = latest.iter().map(|(d, _)| d.clone()).collect();
        let names = self.resolve_names(&ids)?;
        let tags = self.tags()?;
        let classifier = crate::classify::Classifier::new(&tags, &self.rules()?);
        let tag_by_id: HashMap<&str, &crate::classify::Tag> =
            tags.iter().map(|t| (t.id.as_str(), t)).collect();

        Ok(latest
            .into_iter()
            .map(|(dev, s)| {
                let info = names.get(&dev);
                let proj = classifier
                    .classify(&s)
                    .project
                    .and_then(|pid| tag_by_id.get(pid.as_str()).copied());
                RemoteActivity {
                    device_name: info
                        .map(|i| i.name.clone())
                        .filter(|n| !n.is_empty())
                        .unwrap_or_else(|| "Diğer cihaz".into()),
                    model: info.map(|i| i.model.clone()).unwrap_or_default(),
                    device_id: dev,
                    app_name: s.app_name,
                    project_name: proj.map(|t| t.name.clone()),
                    project_color: proj.map(|t| t.color),
                    last_seen: s.ended_at,
                }
            })
            .collect())
    }

    /// [`Store::report`]; `device` verilirse yalnızca o bilgisayarın kaydettiği süre. Aralıkta
    /// birden çok bilgisayar varsa rapor bilgisayar başına toplamları (filtresiz) ve
    /// blokların bilgisayar dağılımını da taşır.
    pub fn report_for_device(
        &self,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
        day_starts: &[DateTime<Utc>],
        with_timeline: bool,
        device: Option<&str>,
    ) -> Result<Report> {
        let raw = self.sessions_with_devices_between(from, to)?;
        let device_of: HashMap<Uuid, String> = raw.iter().map(|(s, d)| (s.id, d.clone())).collect();
        let all: Vec<Session> = raw.into_iter().map(|(s, _)| s).collect();
        let merged_all = crate::model::merge_devices(all.clone());
        let sessions = match device {
            Some(d) => crate::model::merge_devices(
                all.into_iter()
                    .filter(|s| device_of.get(&s.id).is_some_and(|x| x == d))
                    .collect(),
            ),
            None => merged_all.clone(),
        };
        let mut report = self.build_report(&sessions, from, to, day_starts, with_timeline)?;

        let totals = seconds_by_device(&merged_all, &device_of, from, to);
        if totals.len() < 2 {
            return Ok(report);
        }
        let ids: Vec<String> = totals.keys().cloned().collect();
        let names = self.resolve_names(&ids)?;
        let own = self.device_id.to_string();
        let mut devices: Vec<DeviceTotal> = totals
            .into_iter()
            .map(|(id, seconds)| {
                let info = &names[&id];
                DeviceTotal {
                    current: id == own,
                    name: info.name.clone(),
                    os: info.os.clone(),
                    model: info.model.clone(),
                    id,
                    seconds,
                }
            })
            .collect();
        devices.sort_by(|a, b| b.seconds.cmp(&a.seconds).then(a.name.cmp(&b.name)));
        report.devices = devices;
        for block in &mut report.work.blocks {
            let mut per: Vec<BlockDevice> =
                seconds_by_device(&sessions, &device_of, block.start, block.end)
                    .into_iter()
                    .filter(|(_, secs)| *secs > 0)
                    .map(|(id, seconds)| {
                        let info = names.get(&id);
                        BlockDevice {
                            name: info.map_or_else(String::new, |i| i.name.clone()),
                            os: info.map_or_else(String::new, |i| i.os.clone()),
                            model: info.map_or_else(String::new, |i| i.model.clone()),
                            id,
                            seconds,
                        }
                    })
                    .collect();
            per.sort_by(|a, b| b.seconds.cmp(&a.seconds).then(a.name.cmp(&b.name)));
            // Bir dakikadan kısa kırıntılar (başka bilgisayarda bir bildirime bakmak) dağılımı
            // kalabalıklaştırmasın; en büyük pay her zaman kalır.
            let mut first = true;
            per.retain(|d| std::mem::take(&mut first) || d.seconds >= MIN_BLOCK_SHARE_SECS);
            block.devices = per;
        }
        Ok(report)
    }
}

/// Birleştirilmiş (çakışmasız) oturumlarda `[from, to)` içindeki çalışma süresi, bilgisayar başına.
fn seconds_by_device(
    sessions: &[Session],
    device_of: &HashMap<Uuid, String>,
    from: DateTime<Utc>,
    to: DateTime<Utc>,
) -> HashMap<String, i64> {
    let mut ms: HashMap<String, i64> = HashMap::new();
    for s in sessions.iter().filter(|s| s.counts_as_work()) {
        let span = (s.ended_at.min(to) - s.started_at.max(from)).num_milliseconds();
        if span <= 0 {
            continue;
        }
        if let Some(d) = device_of.get(&s.id) {
            *ms.entry(d.clone()).or_default() += span;
        }
    }
    ms.into_iter().map(|(d, v)| (d, v / 1000)).collect()
}

/// Blok kartında gösterilen en kısa bilgisayar payı.
const MIN_BLOCK_SHARE_SECS: i64 = 60;

fn default_name(os: &str) -> &'static str {
    match os {
        "windows" => "Windows PC",
        "macos" => "Mac",
        "linux" => "Linux",
        _ => "Bilgisayar",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{Duration, TimeZone};

    fn t(secs: i64) -> DateTime<Utc> {
        Utc.timestamp_opt(1_700_000_000, 0).unwrap() + Duration::seconds(secs)
    }

    fn session(app_id: &str, from: i64, to: i64) -> Session {
        Session {
            id: Uuid::new_v4(),
            app_id: app_id.into(),
            app_name: app_id.into(),
            title: String::new(),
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

    /// Oturumu başka bir bilgisayarınmış gibi kaydeder.
    fn foreign(store: &Store, s: &Session, device: &str) {
        store.upsert_session(s).unwrap();
        store
            .conn
            .execute(
                "UPDATE sessions SET device_id = ?1 WHERE id = ?2",
                params![device, s.id.to_string()],
            )
            .unwrap();
    }

    const WIN: &str = "00000000-0000-4000-8000-0000000000aa";

    #[test]
    fn single_device_reports_carry_no_device_info() {
        let store = Store::open_in_memory().unwrap();
        store.upsert_session(&session("code", 0, 600)).unwrap();
        let r = store
            .report_for_device(t(0), t(3600), &[t(0)], true, None)
            .unwrap();
        assert!(r.devices.is_empty());
        assert!(r.work.blocks.iter().all(|b| b.devices.is_empty()));
    }

    #[test]
    fn devices_are_named_totalled_and_filterable() {
        let store = Store::open_in_memory().unwrap();
        store
            .register_device("Mac Studio", "macos", "Mac Studio", "")
            .unwrap();
        store.upsert_session(&session("code", 0, 600)).unwrap();
        // Adı kaydedilmemiş Windows bilgisayarı: türü uygulama yolundan tahmin edilir.
        foreign(&store, &session(r"C:\Figma.exe", 600, 1800), WIN);

        let r = store
            .report_for_device(t(0), t(3600), &[t(0)], true, None)
            .unwrap();
        let names: Vec<(&str, i64, bool)> = r
            .devices
            .iter()
            .map(|d| (d.name.as_str(), d.seconds, d.current))
            .collect();
        assert_eq!(
            names,
            vec![("Windows PC", 1200, false), ("Mac Studio", 600, true)]
        );
        let block_devices: i64 = r
            .work
            .blocks
            .iter()
            .flat_map(|b| &b.devices)
            .map(|d| d.seconds)
            .sum();
        assert_eq!(block_devices, 1800);

        // Filtre: yalnızca Windows'un süresi; bilgisayar listesi filtresiz kalır.
        let only = store
            .report_for_device(t(0), t(3600), &[t(0)], true, Some(WIN))
            .unwrap();
        assert_eq!(only.total_seconds, 1200);
        assert_eq!(only.devices.len(), 2);

        store.rename_device(WIN, "Ofis PC").unwrap();
        let r = store
            .report_for_device(t(0), t(3600), &[t(0)], true, None)
            .unwrap();
        assert_eq!(r.devices[0].name, "Ofis PC");
        assert_eq!(r.devices[0].os, "windows");
    }

    #[test]
    fn registering_keeps_a_name_given_elsewhere() {
        let store = Store::open_in_memory().unwrap();
        let own = store.device_id().to_string();
        store.rename_device(&own, "Çalışma Mac'i").unwrap();
        store
            .register_device(
                "Kaan's Mac Studio",
                "macos",
                "Mac Studio",
                "data:image/png;base64,AA==",
            )
            .unwrap();
        let devices = store.known_devices().unwrap();
        assert_eq!(devices[0].name, "Çalışma Mac'i");
        assert_eq!(devices[0].model, "Mac Studio");
        assert!(devices[0].current);

        // Yeniden adlandırma modeli silmez; boş model kayıtlısını ezmez.
        store.rename_device(&own, "Stüdyo").unwrap();
        store.register_device("x", "macos", "", "").unwrap();
        let devices = store.known_devices().unwrap();
        assert_eq!(devices[0].model, "Mac Studio");
        assert_eq!(devices[0].icon, "data:image/png;base64,AA==");
    }

    #[test]
    fn versions_compare_by_number() {
        assert!(older_version("0.9.9", "0.9.10"));
        assert!(older_version("0.9.73", "0.10.0"));
        assert!(older_version("", "0.9.74"));
        assert!(!older_version("0.9.74", "0.9.74"));
        assert!(!older_version("1.0.0", "0.9.74"));
        // Bu bilgisayarın sürümü bilinmiyorsa kimse eski sayılmaz.
        assert!(!older_version("", ""));
        assert!(!older_version("0.9.1", ""));
    }

    #[test]
    fn a_computer_in_use_on_an_older_version_is_outdated() {
        let store = Store::open_in_memory().unwrap();
        store.register_device("Mac", "macos", "", "").unwrap();
        store.record_app_version("0.9.74").unwrap();
        store.upsert_session(&session("code", 0, 600)).unwrap();
        const OLD: &str = "00000000-0000-4000-8000-0000000000bb";
        const UNKNOWN: &str = "00000000-0000-4000-8000-0000000000cc";
        for (id, name, version) in [
            (WIN, "PC", "0.9.74"),
            (OLD, "Air", "0.9.70"),
            (UNKNOWN, "Eski", ""),
        ] {
            let info = DeviceInfo {
                name: name.into(),
                os: "macos".into(),
                version: version.into(),
                ..DeviceInfo::default()
            };
            store
                .save_setting(&format!("{DEVICE_KEY_PREFIX}{id}"), &info)
                .unwrap();
            foreign(&store, &session("code", 600, 1200), id);
        }
        let outdated = |now| -> Vec<String> {
            store
                .known_devices_at(now)
                .unwrap()
                .into_iter()
                .filter(|d| d.outdated)
                .map(|d| d.name)
                .collect()
        };
        assert_eq!(outdated(t(86_400)), ["Air", "Eski"]);
        // Haftalardır kullanılmayan bilgisayar uyarı sayılmaz.
        assert!(outdated(t(30 * 86_400)).is_empty());
        let mine = store.known_devices().unwrap().remove(0);
        // Kaydı olmayan bilgisayara adsız kayıt açılmaz.
        let bare = Store::open_in_memory().unwrap();
        assert!(!bare.record_app_version("0.9.74").unwrap());
        assert!(bare.known_devices().unwrap()[0].version.is_empty());
        assert!(mine.current && !mine.outdated);
        assert_eq!(mine.version, "0.9.74");
        assert_eq!(mine.last_seen, Some(t(600)));
    }
}
