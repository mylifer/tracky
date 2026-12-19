//! Takvim, rapor ve zaman çizelgesi arasında her zaman doğru olması gerekenler.
//!
//! Rastgele (tohumdan tekrarlanabilir) günler üretilir: kısa pencere geçişleri, molalar, iki
//! bilgisayarın çakışan kayıtları, elle atamalar, projeye atanmış boşta süre, elle bölünmüş
//! bloklar, gece yarısını aşan oturumlar ve takvim toplantıları. Bloklar seçerek gönderilir: bazı
//! günlerde hepsi önceki sürümdeki gibi gönderilmiş sayılır, bazılarında yalnızca gönderilenler
//! (geçiş günün başında ya da ortasında). Her gün üç halde denetlenir:
//! taze; satırların bir kısmı kaydedilmiş, düzenlenmiş, gizlenmiş ve gönderilmiş; ardından işin
//! bir kısmı raporda başka projeye ya da projesize alınmış.
//!
//! Varsayılan 80 gün denetlenir; daha genişi için `KUM_SEEDS=3000`. Bozulan tek bir gün
//! `SEED=588 cargo test -p tracky-core --test invariants one_seed -- --ignored` ile yinelenir.
//!
//! Aynı denetim gerçek veride de çalışır (veritabanı önce geçici bir kopyaya alınır):
//!
//! ```sh
//! KUM_DB=~/Library/Application\ Support/com.kum.app/kum.db \
//! KUM_ICS=~/Library/Application\ Support/com.kum.app/calendar.ics \
//!   cargo test -p tracky-core --test invariants -- --ignored --nocapture
//! ```

use std::collections::HashMap;

use chrono::{DateTime, Datelike, Days, Duration, Local, NaiveDate, TimeZone, Timelike, Utc};
use tracky_core::blocks::WorkBlock;
use tracky_core::calendar::Calendar;
use tracky_core::classify::{NO_PROJECT, Rule, RuleField, Tag, TagKind};
use tracky_core::client_report::ReportSource;
use tracky_core::model::{IDLE_APP_ID, Session};
use tracky_core::store::{DayRow, Store};
use tracky_core::timesheet::{
    EntryKind, Interval, MERGE_GAP, MIN_ENTRY, MIN_REMAINDER, Meeting, ProjectMapping, STALE_SLACK,
    Timesheet, TimesheetConfig, TimesheetEntry, coalesce, round_quarter, total,
};
use uuid::Uuid;

/// Yerel gün başı (yaz saatine geçilen gün gece yarısı yoksa ilk geçerli saat).
fn midnight(d: NaiveDate) -> DateTime<Utc> {
    (0..4)
        .find_map(|h| {
            Local
                .from_local_datetime(&d.and_hms_opt(h, 0, 0)?)
                .earliest()
        })
        .expect("günün başı")
        .with_timezone(&Utc)
}

fn hm(t: DateTime<Utc>) -> String {
    t.with_timezone(&Local).format("%H:%M:%S").to_string()
}

/// İki aralık kümesinin farkı.
fn minus(a: &[Interval], b: &[Interval]) -> Vec<Interval> {
    let mut out = Vec::new();
    for &(x, y) in a {
        let mut parts = vec![(x, y)];
        for &(c, d) in b {
            parts = parts
                .into_iter()
                .flat_map(|(p, q)| {
                    if d <= p || c >= q {
                        vec![(p, q)]
                    } else {
                        [(p, c.max(p)), (d.min(q), q)]
                            .into_iter()
                            .filter(|(s, e)| e > s)
                            .collect()
                    }
                })
                .collect();
        }
        out.extend(parts);
    }
    coalesce(out)
}

fn intersect(a: &[Interval], b: &[Interval]) -> Vec<Interval> {
    let mut out = Vec::new();
    for &(x, y) in a {
        for &(c, d) in b {
            let (s, e) = (x.max(c), y.min(d));
            if e > s {
                out.push((s, e));
            }
        }
    }
    coalesce(out)
}

/// İki aralık kümesi (en çok `slack` farkla) aynı mı.
fn same_spans(a: &[Interval], b: &[Interval], slack: Duration) -> bool {
    total(&minus(a, b)) <= slack && total(&minus(b, a)) <= slack
}

/// Bir günün bütün değişmezleri; bozulanlar metin olarak döner. `fresh`: günde kaydedilmiş satır
/// ve elle bölünmüş blok yok (her iş kümesi ya tam bir satırdır ya da satır olamayacak kadar
/// kısadır). `overlap`: iki satırın çakışabileceği en uzun süre (kaydedildikten sonra işi
/// `STALE_SLACK`'ten az değişen satır "takipte değişti" sayılmaz).
fn check_day(
    store: &Store,
    date: NaiveDate,
    meetings: &[Meeting],
    fresh: bool,
    overlap: Duration,
) -> Vec<String> {
    let mut bad = Vec::new();
    let (from, to) = (midnight(date), midnight(date + Days::new(1)));

    // --- Rapor: toplamlar ve bloklar -------------------------------------------------------
    let r = store.report(from, to, &[from], true).unwrap();
    let total_s = r.total_seconds;
    let sums = [
        (
            "kategori",
            r.categories.iter().map(|b| b.seconds).sum::<i64>(),
            r.categories.len(),
        ),
        (
            "proje",
            r.projects.iter().map(|b| b.seconds).sum(),
            r.projects.len(),
        ),
        (
            "uygulama",
            r.apps.iter().map(|b| b.seconds).sum(),
            r.apps.len(),
        ),
    ];
    for (what, sum, n) in sums {
        // Her kova milisaniyeden saniyeye aşağı yuvarlanır: toplam en çok kova sayısı kadar az.
        if sum > total_s || total_s - sum > n as i64 {
            bad.push(format!(
                "rapor: {what} toplamı {sum} sn, gün toplamı {total_s} sn"
            ));
        }
    }
    if r.days.len() != 1 || (r.days[0].seconds - total_s).abs() > 1 {
        bad.push(format!(
            "rapor: gün kovası {:?} ≠ toplam {total_s}",
            r.days.first().map(|d| d.seconds)
        ));
    }
    // Aynı pencerenin 5 sn'ye kadar boşlukla ardışık kayıtları ekranda tek parça görünür: pencere
    // toplamı gün toplamını en çok pencere başına 5 sn aşar, hiç eksik kalmaz.
    let windows_ms: i64 = r
        .windows
        .iter()
        .map(|w| (w.end - w.start).num_milliseconds())
        .sum();
    if windows_ms / 1000 < total_s - 1 || windows_ms / 1000 > total_s + 5 * r.windows.len() as i64 {
        bad.push(format!(
            "rapor: pencerelerin toplamı {} sn, gün toplamı {total_s}",
            windows_ms / 1000
        ));
    }
    for w in r.windows.windows(2) {
        if w[1].start < w[0].end {
            bad.push(format!(
                "rapor: pencereler çakışıyor {}–{} / {}",
                hm(w[0].start),
                hm(w[0].end),
                hm(w[1].start)
            ));
        }
    }
    let blocks = &r.work.blocks;
    let ctx = store.timesheet_context().unwrap();
    let classifier = ctx.classifier();
    let work_sessions = store.merged_sessions_between(from, to).unwrap();
    let active: i64 = blocks.iter().map(|b| b.active_seconds).sum();
    if active > total_s || total_s - active > blocks.len() as i64 {
        bad.push(format!(
            "blok: etkin toplam {active} sn ≠ gün toplamı {total_s} sn"
        ));
    }
    for (i, b) in blocks.iter().enumerate() {
        if b.start < from || b.end > to || b.end < b.start {
            bad.push(format!(
                "blok {}–{}: gün dışında ya da ters",
                hm(b.start),
                hm(b.end)
            ));
        }
        if b.active_seconds > (b.end - b.start).num_seconds() + 1 {
            bad.push(format!(
                "blok {}–{}: etkin süre aralıktan uzun",
                hm(b.start),
                hm(b.end)
            ));
        }
        if let Some(next) = blocks.get(i + 1)
            && next.start < b.end
        {
            bad.push(format!(
                "blok {}–{} ile {} çakışıyor",
                hm(b.start),
                hm(b.end),
                hm(next.start)
            ));
        }
        // Bloğun adı (projesi), içindeki işin en az yarısının projesi.
        let mut by_project: HashMap<Option<String>, i64> = HashMap::new();
        for x in &work_sessions {
            let ms = (x.ended_at.min(b.end) - x.started_at.max(b.start)).num_milliseconds();
            if ms > 0 {
                *by_project
                    .entry(classifier.classify(x).project)
                    .or_default() += ms;
            }
        }
        let in_block: i64 = by_project.values().sum();
        match &b.project_id {
            Some(p)
                if by_project.get(&Some(p.clone())).copied().unwrap_or(0) * 2 < in_block - 1000 =>
            {
                bad.push(format!(
                    "blok {}–{}: projesi pencerelerinin yarısından azında",
                    hm(b.start),
                    hm(b.end)
                ));
            }
            None => {
                if let Some((p, ms)) = by_project
                    .iter()
                    .find(|(p, ms)| p.is_some() && **ms * 2 > in_block + 1000)
                {
                    bad.push(format!("blok {}–{}: pencerelerin yarısı {p:?} projesinde ({ms} ms) ama blok projesiz", hm(b.start), hm(b.end)));
                }
            }
            _ => {}
        }
    }

    // --- Zaman çizelgesi parçaları ---------------------------------------------------------
    let pieces = store.timesheet_pieces(&ctx, from, to, meetings).unwrap();
    let sessions = store.merged_sessions_between(from, to).unwrap();
    let work = coalesce(
        sessions
            .iter()
            .map(|s| (s.started_at.max(from), s.ended_at.min(to)))
            .filter(|(a, b)| b > a)
            .collect(),
    );
    let mut sorted: Vec<_> = pieces.iter().collect();
    sorted.sort_by_key(|p| (p.start, p.end));
    for w in sorted.windows(2) {
        if w[1].start < w[0].end {
            bad.push(format!(
                "parça: {}–{} ile {}–{} çakışıyor (aynı saat iki kez)",
                hm(w[0].start),
                hm(w[0].end),
                hm(w[1].start),
                hm(w[1].end)
            ));
        }
    }
    for p in pieces.iter() {
        if p.start < from || p.end > to || p.end <= p.start {
            bad.push(format!(
                "parça {}–{}: gün dışında ya da boş",
                hm(p.start),
                hm(p.end)
            ));
        }
        if p.meeting.is_none() && !minus(&[(p.start, p.end)], &work).is_empty() {
            bad.push(format!(
                "parça {}–{}: takip edilmeyen süre",
                hm(p.start),
                hm(p.end)
            ));
        }
        if p.meeting.is_none() {
            // Parçanın projesi oturumunun projesi ya da (atanmamışsa) içinde geçtiği bloğun projesi.
            let s = sessions
                .iter()
                .find(|s| s.started_at <= p.start && p.end <= s.ended_at);
            let own = s.and_then(|s| ctx.classifier().classify(s).project);
            let block = blocks
                .iter()
                .find(|b| b.start <= p.start && p.end <= b.end)
                .and_then(|b| b.project_id.clone());
            let ok = match (&own, s) {
                (Some(o), _) => *o == p.project,
                (None, Some(s)) => {
                    s.project_id.as_deref() != Some(NO_PROJECT)
                        && block.as_deref() == Some(p.project.as_str())
                }
                (None, None) => false,
            };
            if !ok {
                bad.push(format!(
                    "parça {}–{}: projesi {} oturumun ({own:?}) ya da bloğun ({block:?}) değil",
                    hm(p.start),
                    hm(p.end),
                    p.project
                ));
            }
        }
    }
    // Takvimde bloğun "gönderildi" bilgisi (düğmesi) zaman çizelgesindekiyle aynı: içindeki
    // parçalar da gönderilmiş ya da gönderilmemiş. Projesi bir çizelgeye bağlı her blokta var.
    for b in blocks {
        let linked = b
            .project_id
            .as_deref()
            .is_some_and(|p| ctx.config.timesheet_of(p).is_some());
        if linked != b.sent.is_some() {
            bad.push(format!(
                "blok {}–{}: çizelgeye bağlı {linked} ama gönderilme bilgisi {:?}",
                hm(b.start),
                hm(b.end),
                b.sent
            ));
        }
        let Some(sent) = b.sent else { continue };
        if let Some(p) = pieces
            .iter()
            .find(|p| p.meeting.is_none() && b.start <= p.start && p.end <= b.end && p.sent != sent)
        {
            bad.push(format!(
                "blok {}–{} gönderildi {sent} ama parçası {}–{} {}",
                hm(b.start),
                hm(b.end),
                hm(p.start),
                hm(p.end),
                p.sent
            ));
        }
    }
    let mut piece_spans: HashMap<&str, Vec<Interval>> = HashMap::new();
    let mut sent_spans: HashMap<&str, Vec<Interval>> = HashMap::new();
    for p in pieces.iter() {
        piece_spans
            .entry(p.project.as_str())
            .or_default()
            .push((p.start, p.end));
        if p.sent {
            sent_spans
                .entry(p.project.as_str())
                .or_default()
                .push((p.start, p.end));
        }
    }
    let piece_spans: HashMap<&str, Vec<Interval>> = piece_spans
        .into_iter()
        .map(|(k, v)| (k, coalesce(v)))
        .collect();
    let sent_spans: HashMap<&str, Vec<Interval>> = sent_spans
        .into_iter()
        .map(|(k, v)| (k, coalesce(v)))
        .collect();

    // --- Satırlar ---------------------------------------------------------------------------
    let mut rows: Vec<(String, DayRow)> = Vec::new();
    for sheet in &ctx.config.timesheets {
        for row in store
            .timesheet_day(&ctx, sheet, date, &pieces)
            .unwrap()
            .rows
        {
            let e = &row.entry;
            let label = format!(
                "satır [{} {} {} {:.2} sa]",
                if row.id.is_none() {
                    "canlı"
                } else if row.exported {
                    "gönderilmiş"
                } else {
                    "kayıtlı"
                },
                e.start.format("%H:%M:%S"),
                e.project_id,
                e.hours
            );
            if e.date != date {
                bad.push(format!("{label}: başka günün satırı ({})", e.date));
            }
            if !row.exported && !sheet.includes(&e.project_id) {
                bad.push(format!("{label}: projesi bu çizelgeye bağlı değil"));
            }
            if !(e.hours > 0.0 && e.hours.is_finite()) {
                bad.push(format!("{label}: saat geçersiz"));
            }
            let spans = e.spans();
            for w in spans.windows(2) {
                if w[1].0 < w[0].1 {
                    bad.push(format!("{label}: aralıkları sırasız ya da çakışık"));
                }
            }
            if spans.iter().any(|s| s.0 < from || s.1 > to || s.1 <= s.0) {
                bad.push(format!("{label}: aralığı gün dışında ya da boş"));
            }
            if row.id.is_none() {
                let worked = total(&spans).num_milliseconds() as f64 / 3_600_000.0;
                let actual = e.actual_hours.unwrap_or(f64::NAN);
                if (actual - worked).abs() > 1.0 / 3600.0 {
                    bad.push(format!(
                        "{label}: gerçek süre {actual:.4} ≠ aralıkların {worked:.4}"
                    ));
                }
                if (e.hours - round_quarter(actual)).abs() > 1e-9 {
                    bad.push(format!(
                        "{label}: saat yuvarlanmış gerçek süre değil ({})",
                        round_quarter(actual)
                    ));
                }
                if total(&spans) < MIN_ENTRY {
                    bad.push(format!("{label}: MIN_ENTRY'den kısa"));
                }
                match spans.first() {
                    Some(first) => {
                        let start = first
                            .0
                            .with_timezone(&Local)
                            .time()
                            .with_nanosecond(0)
                            .unwrap();
                        if start != e.start {
                            bad.push(format!("{label}: başlangıç ilk aralık değil ({start})"));
                        }
                    }
                    None => bad.push(format!("{label}: takipten gelen satırın aralığı yok")),
                }
                let own = piece_spans
                    .get(e.project_id.as_str())
                    .map_or(&[][..], |v| v.as_slice());
                let outside = minus(&spans, own);
                if !outside.is_empty() {
                    bad.push(format!(
                        "{label}: projesinin olmayan {} sn kapsıyor",
                        total(&outside).num_seconds()
                    ));
                }
                let unsent = minus(
                    &minus(&spans, &outside),
                    sent_spans
                        .get(e.project_id.as_str())
                        .map_or(&[][..], |v| v.as_slice()),
                );
                if !unsent.is_empty() {
                    bad.push(format!(
                        "{label}: zaman çizelgesine gönderilmemiş bloğun {} sn işini kapsıyor",
                        total(&unsent).num_seconds()
                    ));
                }
            }
            rows.push((label, row));
        }
    }
    // Aynı saat iki satıra yazılmaz. Kaydedildikten sonra işi başka projeye alınan satır
    // "takipte değişti" olarak işaretlenir (güncellenmeden gönderilmez, gönderilmişse dosyadaki
    // satırı da güncellenir); yeni projenin satırı yalnızca onunla çakışabilir.
    for i in 0..rows.len() {
        for j in i + 1..rows.len() {
            if rows[i].1.stale.is_some() || rows[j].1.stale.is_some() {
                continue;
            }
            let both = intersect(
                &coalesce(rows[i].1.entry.spans()),
                &coalesce(rows[j].1.entry.spans()),
            );
            if total(&both) > overlap {
                bad.push(format!(
                    "{} ile {} {} sn çakışıyor (çift yazım)",
                    rows[i].0,
                    rows[j].0,
                    total(&both).num_seconds()
                ));
            }
        }
    }

    // --- Taze gün: gönderilen her iş kümesi ya bir satır ya da satır olamayacak kadar kısa ------
    if fresh {
        for sheet in &ctx.config.timesheets {
            for mapping in &sheet.projects {
                let p = mapping.project_id.as_str();
                // Satırların ölçtüğü gibi: oturum parçaları MERGE_GAP'e kadar boşlukla bir küme,
                // her toplantı ayrı küme.
                let mut clusters: Vec<Vec<Interval>> = Vec::new();
                let mut meeting_clusters: HashMap<usize, Vec<Interval>> = HashMap::new();
                // Yalnızca zaman çizelgesine gönderilen blokların işi satır olur.
                let mut own: Vec<_> = pieces.iter().filter(|x| x.project == p && x.sent).collect();
                own.sort_by_key(|x| x.start);
                let mut end = None;
                for x in own {
                    if let Some(m) = x.meeting {
                        meeting_clusters
                            .entry(m)
                            .or_default()
                            .push((x.start, x.end));
                        continue;
                    }
                    match (clusters.last_mut(), end) {
                        (Some(c), Some(e)) if x.start - e <= MERGE_GAP => c.push((x.start, x.end)),
                        _ => clusters.push(vec![(x.start, x.end)]),
                    }
                    end = Some(end.map_or(x.end, |e: DateTime<Utc>| e.max(x.end)));
                }
                clusters.extend(meeting_clusters.into_values());
                let covered: Vec<Interval> = coalesce(
                    rows.iter()
                        .filter(|(_, r)| r.entry.project_id == p)
                        .flat_map(|(_, r)| r.entry.spans())
                        .collect(),
                );
                for c in clusters {
                    let c = coalesce(c);
                    let left = minus(&c, &covered);
                    if left.is_empty() {
                        continue;
                    }
                    if !same_spans(&left, &c, Duration::seconds(1)) {
                        bad.push(format!(
                            "taze: {p} kümesi {}–{} satıra yarım girmiş",
                            hm(c[0].0),
                            hm(c[c.len() - 1].1)
                        ));
                    } else if total(&c) >= MIN_ENTRY {
                        bad.push(format!(
                            "taze: {p} kümesi {}–{} ({} sn) satır olmamış (kayıp iş)",
                            hm(c[0].0),
                            hm(c[c.len() - 1].1),
                            total(&c).num_seconds()
                        ));
                    }
                }
            }
        }
    }

    // --- Müşteri raporu (takip edilen süre) proje toplamlarıyla aynı ----------------------------
    let cr = store
        .client_report(
            vec![date],
            &[from, to],
            None,
            Some(ReportSource::Tracked),
            meetings,
        )
        .unwrap();
    for b in &r.projects {
        let Some(id) = &b.id else { continue };
        let got = cr
            .rows
            .iter()
            .find(|x| &x.project_id == id)
            .map_or(0.0, |x| x.hours[0]);
        // Etiketi silinmiş proje müşteri raporunda yoktur.
        if store.tags().unwrap().iter().any(|t| &t.id == id)
            && (got * 3600.0 - b.seconds as f64).abs() > 1.5
        {
            bad.push(format!(
                "müşteri raporu: {id} {got:.4} sa ≠ rapor {} sn",
                b.seconds
            ));
        }
    }
    bad
}

/// Gün gün raporun blokları, iki günlük raporunkiyle aynı (hafta görünümü = gün görünümleri).
fn check_span(store: &Store, first: NaiveDate, days: u64) -> Vec<String> {
    let starts: Vec<_> = (0..=days).map(|i| midnight(first + Days::new(i))).collect();
    let n = days as usize;
    let all = store
        .report(starts[0], starts[n], &starts[..n], true)
        .unwrap();
    let mut each = Vec::new();
    let mut total_s = 0;
    for i in 0..n {
        let r = store
            .report(starts[i], starts[i + 1], &[starts[i]], true)
            .unwrap();
        total_s += r.total_seconds;
        each.extend(r.work.blocks);
    }
    let mut bad = Vec::new();
    if (all.total_seconds - total_s).abs() > n as i64 {
        bad.push(format!(
            "dönem: toplam {} ≠ günlerin toplamı {total_s}",
            all.total_seconds
        ));
    }
    // Bilgisayar dağılımı yalnızca aralıkta birden çok bilgisayar varsa dolar: tek bilgisayarlı
    // günün görünümünde boş, iki bilgisayarlı haftanınkinde dolu olabilir.
    let strip = |bs: &[tracky_core::blocks::WorkBlock]| {
        bs.iter()
            .cloned()
            .map(|mut b| {
                b.devices.clear();
                b
            })
            .collect::<Vec<_>>()
    };
    let (a, b) = (strip(&all.work.blocks), strip(&each));
    if a != b {
        let diff = a.iter().zip(&b).find(|(x, y)| x != y);
        bad.push(format!(
            "dönem: bloklar gün görünümünden farklı ({} ↔ {}): {diff:?}",
            a.len(),
            b.len()
        ));
    }
    bad
}

// --- Rastgele günler ---------------------------------------------------------------------------

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        // xorshift64*
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
    fn chance(&mut self, p: f64) -> bool {
        (self.next() >> 11) as f64 / (1u64 << 53) as f64 <= p
    }
    fn ms(&mut self, lo: i64, hi: i64) -> Duration {
        Duration::milliseconds(lo + self.below((hi - lo).max(1) as u64) as i64)
    }
    fn pick<'a, T>(&mut self, xs: &'a [T]) -> &'a T {
        &xs[self.below(xs.len() as u64) as usize]
    }
}

const APPS: &[(&str, &str, Option<&str>)] = &[
    ("com.microsoft.VSCode", "Code", Some("dev")),
    ("com.figma.Desktop", "Figma", Some("dev")),
    ("com.tinyspeck.slackmacgap", "Slack", Some("comm")),
    ("us.zoom.xos", "zoom.us", Some("comm")),
    ("com.apple.TV", "TV", Some("fun")),
    ("org.mozilla.firefox", "Firefox", None),
];
const TITLES: &[&str] = &[
    "Alpha ekranları",
    "Alpha — Figma",
    "Beta raporu PROJ-12",
    "Gamma notları",
    "Delta planı",
    "Zoom Meeting",
    "Gelen kutusu",
    "New Tab",
    "",
    "Haberler",
];

struct Day {
    store: Store,
    date: NaiveDate,
    meetings: Vec<Meeting>,
    /// Elle bölünmüş blok var.
    split: bool,
    projects: Vec<String>,
}

fn random_day(seed: u64) -> Day {
    let mut rng = Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1);
    let store = Store::open_in_memory().unwrap();
    let tag = |id: &str, kind, name: &str| Tag {
        id: id.into(),
        kind,
        name: name.into(),
        color: 1,
    };
    for (i, c) in ["dev", "comm", "fun"].iter().enumerate() {
        store
            .upsert_tag(&tag(c, TagKind::Category, c), i as i64)
            .unwrap();
    }
    for (i, (id, word)) in [
        ("alpha", "Alpha"),
        ("beta", "Beta"),
        ("gamma", "Gamma"),
        ("delta", "Delta"),
    ]
    .iter()
    .enumerate()
    {
        store
            .upsert_tag(&tag(id, TagKind::Project, word), 10 + i as i64)
            .unwrap();
        store
            .upsert_rule(&Rule {
                id: format!("r-{id}"),
                tag_id: id.to_string(),
                field: RuleField::Title,
                pattern: word.to_string(),
            })
            .unwrap();
    }
    for (app, _, cat) in APPS {
        if let Some(cat) = cat {
            store.assign_app_category(app, Some(cat)).unwrap();
        }
    }
    let mapping = |p: &str| ProjectMapping {
        project_id: p.into(),
        division: String::new(),
        party: None,
        default_details: None,
    };
    store
        .save_timesheet_config(&TimesheetConfig {
            timesheets: vec![
                Timesheet {
                    id: "togg".into(),
                    default_party: "ADBA".into(),
                    projects: vec![mapping("alpha"), mapping("beta")],
                    ..Default::default()
                },
                Timesheet {
                    id: "other".into(),
                    projects: vec![mapping("delta")],
                    ..Default::default()
                },
            ],
            ..Default::default()
        })
        .unwrap();

    // 2026 Mart'ın rastgele bir günü (geçmiş: süren iş yok).
    let date = NaiveDate::from_ymd_opt(2026, 3, 1 + rng.below(28) as u32).unwrap();
    let (from, to) = (midnight(date), midnight(date + Days::new(1)));
    // Bazen önceki günden taşan oturumla başlar, bazen ertesi güne taşar.
    let mut t = if rng.chance(0.1) {
        from - rng.ms(1_000, 3_600_000)
    } else {
        from + Duration::hours(6) + rng.ms(0, 3 * 3_600_000)
    };
    let end = if rng.chance(0.15) {
        to + Duration::hours(1)
    } else {
        from + Duration::hours(20)
    };
    let mut split = false;
    let mut last_end = t;
    while t < end {
        let len = match rng.below(100) {
            0..50 => rng.ms(200, 5_000),
            50..80 => rng.ms(5_000, 120_000),
            80..95 => rng.ms(120_000, 1_200_000),
            _ => rng.ms(1_200_000, 3_600_000),
        };
        let (app_id, app_name, _) = *rng.pick(APPS);
        let mut s = Session {
            id: Uuid::new_v4(),
            app_id: app_id.into(),
            app_name: app_name.into(),
            title: rng.pick(TITLES).to_string(),
            url: None,
            domain: None,
            started_at: t,
            ended_at: t + len,
            category_id: None,
            project_id: None,
            block_from: None,
            passive: false,
        };
        // İkinci bilgisayar: öncekiyle çakışan kayıt.
        if rng.chance(0.03) {
            s.started_at = (last_end - rng.ms(1_000, 600_000)).max(from - Duration::hours(1));
        }
        if rng.chance(0.05) {
            s.project_id = Some(
                rng.pick(&["alpha", "beta", "gamma", NO_PROJECT])
                    .to_string(),
            );
        }
        if rng.chance(0.03) {
            s.app_id = IDLE_APP_ID.into();
            s.app_name = "Boşta".into();
            s.title = String::new();
            if rng.chance(0.5) {
                s.project_id = Some("alpha".into());
            }
        }
        if rng.chance(0.02) {
            s.block_from = Some(s.started_at);
            split = true;
        }
        last_end = last_end.max(s.ended_at);
        store.upsert_session(&s).unwrap();
        let gap = match rng.below(100) {
            0..70 => rng.ms(0, 3_000),
            70..85 => rng.ms(3_000, 60_000),
            85..95 => rng.ms(60_000, 600_000),
            _ => rng.ms(600_000, 2_400_000),
        };
        t = s.ended_at + gap;
    }

    let mut meetings = Vec::new();
    for i in 0..rng.below(4) {
        let start = from + Duration::hours(8) + rng.ms(0, 9 * 3_600_000);
        meetings.push(Meeting {
            uid: format!("m{i}"),
            start,
            end: start + rng.ms(10 * 60_000, 90 * 60_000),
            subject: rng
                .pick(&[
                    "Alpha sync",
                    "Beta review",
                    "Delta sync",
                    "Kahve",
                    "Gamma demo",
                ])
                .to_string(),
            online: rng.chance(0.6),
            ..Default::default()
        });
    }
    // Bloklar seçerek gönderilir: bazen bütün gün önceki sürümdeki gibi (geçiş sonra), bazen
    // günün başında ya da ortasında geçilmiş; gönderilmemiş blokların bir kısmı gönderilir.
    let mut pick = Rng(seed.wrapping_mul(0xD1B5_4A32_D192_ED03) | 1);
    match pick.below(3) {
        0 => {}
        1 => store
            .set_selective_since(from - Duration::hours(1))
            .unwrap(),
        _ => store
            .set_selective_since(from + Duration::hours(6) + pick.ms(0, 14 * 3_600_000))
            .unwrap(),
    }
    for b in day_blocks(&store, date) {
        if b.sent == Some(false) && pick.chance(0.6) {
            store
                .send_block(
                    (b.start, b.end),
                    b.project_id.as_deref(),
                    &[from, to],
                    &meetings,
                )
                .unwrap();
        }
    }
    Day {
        store,
        date,
        meetings,
        split,
        projects: vec!["alpha".into(), "beta".into(), "delta".into()],
    }
}

/// Günün takvim blokları (gün görünümü).
fn day_blocks(store: &Store, date: NaiveDate) -> Vec<WorkBlock> {
    let from = midnight(date);
    store
        .report(from, midnight(date + Days::new(1)), &[from], true)
        .unwrap()
        .work
        .blocks
}

/// Günün bütün çizelgelerindeki satırları.
fn rows_of(store: &Store, date: NaiveDate, meetings: &[Meeting]) -> Vec<(Timesheet, DayRow)> {
    let ctx = store.timesheet_context().unwrap();
    let (from, to) = (midnight(date), midnight(date + Days::new(1)));
    let pieces = store.timesheet_pieces(&ctx, from, to, meetings).unwrap();
    ctx.config
        .timesheets
        .iter()
        .flat_map(|s| {
            store
                .timesheet_day(&ctx, s, date, &pieces)
                .unwrap()
                .rows
                .into_iter()
                .map(move |r| (s.clone(), r))
        })
        .collect()
}

/// Günün canlı satırlarını kaydeder: her öneri kaydedilebilir olmalı (kaydedilemeyen öneri
/// sayfada hep kalır, gönderilemez).
fn save_live_rows(store: &Store, date: NaiveDate, meetings: &[Meeting]) -> Vec<String> {
    rows_of(store, date, meetings)
        .into_iter()
        .filter(|(_, r)| r.id.is_none())
        .filter_map(|(_, r)| {
            let e = store.save_timesheet_entry(None, &r.entry).err()?;
            Some(format!("öneri {} kaydedilemedi: {e}", r.entry.start))
        })
        .collect()
}

fn covered_by_project(rows: &[(Timesheet, DayRow)]) -> HashMap<String, Vec<Interval>> {
    let mut out: HashMap<String, Vec<Interval>> = HashMap::new();
    for (_, r) in rows {
        out.entry(r.entry.project_id.clone())
            .or_default()
            .extend(r.entry.spans());
    }
    out.into_iter().map(|(k, v)| (k, coalesce(v))).collect()
}

fn run_seed(seed: u64) -> Vec<String> {
    let day = random_day(seed);
    let (store, date, meetings) = (&day.store, day.date, &day.meetings[..]);
    let mut bad: Vec<String> = Vec::new();
    let mut fail =
        |phase: &str, v: Vec<String>| bad.extend(v.into_iter().map(|m| format!("[{phase}] {m}")));

    // 1. Taze gün.
    let exact = Duration::seconds(1);
    fail("taze", check_day(store, date, meetings, !day.split, exact));
    fail(
        "taze",
        check_day(store, date + Days::new(1), &[], !day.split, exact),
    );
    fail("taze", check_span(store, date - Days::new(1), 3));

    // 2. Satırların bir kısmı kaydedilir (bazısı düzenlenerek), bazısı gizlenir, kaydedilenlerin
    //    bir kısmı gönderilir. Takip değişmediği için kapsanan süre yalnızca gizlenenler kadar
    //    azalır; hiçbir satır "takipte değişti" olmaz.
    let mut rng = Rng(seed ^ 0xDEAD_BEEF);
    let before = rows_of(store, date, meetings);
    let mut dismissed_by: HashMap<String, Vec<Interval>> = HashMap::new();
    // Gizlenen toplantı satırı: toplantı yapılmamış sayılır, o saatteki iş yeniden önerilebilir.
    let mut dismissed_meetings: Vec<Interval> = Vec::new();
    let mut saved: Vec<(String, Timesheet)> = Vec::new();
    for (sheet, row) in &before {
        if row.id.is_some() {
            continue;
        }
        match rng.below(10) {
            0..5 => {
                let mut e = row.entry.clone();
                if rng.chance(0.5) {
                    e.details = format!("{} (düzenlendi)", e.details);
                }
                if rng.chance(0.3) {
                    e.hours += 0.25;
                }
                saved.push((store.save_timesheet_entry(None, &e).unwrap(), sheet.clone()));
            }
            5..7 => {
                store.dismiss_timesheet_entry(None, &row.entry).unwrap();
                let spans = row.entry.spans();
                let of_meeting = meetings.iter().any(|m| {
                    let kind = if m.online {
                        EntryKind::Online
                    } else {
                        EntryKind::F2F
                    };
                    row.entry.kind == kind && spans.iter().all(|&(a, b)| m.start <= a && b <= m.end)
                });
                if of_meeting {
                    dismissed_meetings.extend(spans);
                }
                dismissed_by
                    .entry(row.entry.project_id.clone())
                    .or_default()
                    .extend(row.entry.spans());
            }
            _ => {}
        }
    }
    let mut exported = Vec::new();
    for (id, sheet) in &saved {
        if rng.chance(0.5) {
            store
                .mark_timesheet_exported(std::slice::from_ref(id), Utc::now(), &sheet.id, "")
                .unwrap();
            exported.push(id.clone());
        }
    }
    fail("kayıt", check_day(store, date, meetings, false, exact));
    let after = rows_of(store, date, meetings);
    let (was, now) = (covered_by_project(&before), covered_by_project(&after));
    for p in &day.projects {
        let expect = minus(
            was.get(p).map_or(&[][..], |v| v),
            dismissed_by.get(p).map_or(&[][..], |v| v),
        );
        let got = now.get(p).cloned().unwrap_or_default();
        // Kaydedilen ya da gizlenmeyen iş satırlarda kalır (kayıp iş yok). Fazlası yalnızca gizlenen
        // toplantının saatinde ya da onunla aynı satıra giren (eskiden satır olamayacak kadar kısa)
        // işte.
        let lost = minus(&expect, &got);
        let reopened = coalesce(dismissed_meetings.clone());
        let allowed: Vec<Interval> = coalesce(
            after
                .iter()
                .map(|(_, r)| coalesce(r.entry.spans()))
                .filter(|spans| !intersect(spans, &reopened).is_empty())
                .flatten()
                .chain(reopened.iter().copied())
                .collect(),
        );
        let extra = minus(&minus(&got, &expect), &allowed);
        if total(&lost) > Duration::seconds(1) || total(&extra) > Duration::seconds(1) {
            fail(
                "kayıt",
                vec![format!(
                    "{p}: kaydet/gizle sonrası kapsanan süre değişti: kaybolan {} sn ({}), yeni {} sn",
                    total(&lost).num_seconds(),
                    lost.iter()
                        .map(|(a, b)| format!("{}–{}", hm(*a), hm(*b)))
                        .collect::<Vec<_>>()
                        .join(", "),
                    total(&extra).num_seconds()
                )],
            );
        }
    }
    for (_, r) in &after {
        if r.stale.is_some() {
            fail(
                "kayıt",
                vec![format!(
                    "satır {} takip değişmeden 'takipte değişti'",
                    r.entry.start
                )],
            );
        }
    }
    let exported_before: HashMap<String, _> = after
        .iter()
        .filter(|(_, r)| r.exported)
        .map(|(_, r)| (r.id.clone().unwrap(), r.entry.clone()))
        .collect();

    // 3. İşin bir kısmı raporda başka projeye ya da projesize alınır.
    let (from, to) = (midnight(date), midnight(date + Days::new(1)));
    let sessions = store.sessions_between(from, to).unwrap();
    let moved: Vec<Uuid> = sessions
        .iter()
        .filter(|_| rng.chance(0.15))
        .map(|s| s.id)
        .collect();
    let target = *rng.pick(&[NO_PROJECT, "beta", "gamma"]);
    store.set_project_for(&moved, Some(target)).unwrap();
    fail(
        "değişiklik",
        check_day(store, date, meetings, false, STALE_SLACK),
    );
    let ctx = store.timesheet_context().unwrap();
    let pieces = store.timesheet_pieces(&ctx, from, to, meetings).unwrap();
    for (_, r) in rows_of(store, date, meetings) {
        let Some(id) = &r.id else { continue };
        if let Some(e) = exported_before.get(id) {
            if *e != r.entry {
                fail(
                    "değişiklik",
                    vec![format!("gönderilmiş satır {} değişti", e.start)],
                );
            }
            continue;
        }
        if exported_before.contains_key(id) || r.exported {
            continue;
        }
        let spans = coalesce(r.entry.spans());
        let own: Vec<Interval> = coalesce(
            pieces
                .iter()
                .filter(|p| p.project == r.entry.project_id)
                .map(|p| (p.start, p.end))
                .collect(),
        );
        let lost = total(&spans) - total(&intersect(&spans, &own));
        if lost > STALE_SLACK + Duration::seconds(1) && r.stale.is_none() {
            fail(
                "değişiklik",
                vec![format!(
                    "satır {}: {} sn işi gitti ama 'takipte değişti' değil",
                    r.entry.start,
                    lost.num_seconds()
                )],
            );
        }
        if lost.is_zero() && r.stale.is_some() {
            fail(
                "değişiklik",
                vec![format!(
                    "satır {}: işi değişmedi ama 'takipte değişti'",
                    r.entry.start
                )],
            );
        }
    }

    // 4. Kalan bütün öneriler kaydedilebilir (gizlenen toplantının saatine düşenler de); gün
    //    ardından da tutarlı kalır.
    fail("kaydet", save_live_rows(store, date, meetings));
    fail(
        "kaydet",
        check_day(store, date, meetings, false, STALE_SLACK),
    );
    bad
}

#[test]
fn random_days_keep_calendar_report_and_timesheet_consistent() {
    let seeds: u64 = std::env::var("KUM_SEEDS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(80);
    let mut failures = Vec::new();
    for seed in 0..seeds {
        let bad = run_seed(seed);
        if !bad.is_empty() {
            failures.push(format!("tohum {seed}:\n  {}", bad.join("\n  ")));
        }
    }
    assert!(
        failures.is_empty(),
        "{} / {seeds} gün bozuk:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

/// Gerçek verinin bütün günleri (KUM_DB; isteğe bağlı KUM_ICS takvim dosyası).
#[test]
#[ignore = "gerçek veritabanı ister: KUM_DB=…/kum.db"]
fn real_database_is_consistent() {
    let source = std::env::var("KUM_DB").expect("KUM_DB");
    let copy = std::env::temp_dir().join(format!("kum-invariants-{}.db", Uuid::new_v4()));
    Store::copy_database(std::path::Path::new(&source), &copy).unwrap();
    let store = Store::open(&copy).unwrap();
    // Gizlenmiş satırlar: kullanıcının bilerek çıkardığı iş kayıp sayılmaz.
    let db = rusqlite::Connection::open(&copy).unwrap();
    let hidden_on = |date: NaiveDate| -> Vec<String> {
        let mut stmt = db
            .prepare(
                "SELECT id FROM timesheet_entries
                 WHERE deleted_at IS NULL AND dismissed_at IS NOT NULL AND date = ?1",
            )
            .unwrap();
        stmt.query_map([date.to_string()], |r| r.get(0))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    };
    let calendar = std::env::var("KUM_ICS")
        .ok()
        .map(|p| Calendar::parse(&std::fs::read_to_string(p).unwrap()));
    let sessions = store
        .sessions_between(
            Utc.timestamp_opt(0, 0).unwrap(),
            Utc::now() + Duration::days(1),
        )
        .unwrap();
    let day = |t: DateTime<Utc>| t.with_timezone(&Local).date_naive();
    let (first, last) = (day(sessions.first().unwrap().started_at), day(Utc::now()));
    let mut failures = Vec::new();
    let mut date = first;
    while date <= last {
        let (from, to) = (midnight(date), midnight(date + Days::new(1)));
        let meetings = calendar
            .as_ref()
            .map(|c| c.meetings(from, to))
            .unwrap_or_default();
        let mut bad = check_day(&store, date, &meetings, false, STALE_SLACK);
        if date.weekday().num_days_from_monday() == 0 {
            bad.extend(check_span(&store, date, 7));
        }
        // Gönderilen blokların işi bir satırda (satırlar kaydedilmeden önce).
        bad.extend(lost_work(&store, date, &meetings, &hidden_on(date)));
        bad.extend(save_live_rows(&store, date, &meetings));
        if !bad.is_empty() {
            failures.push(format!("{date}:\n  {}", bad.join("\n  ")));
        }
        date = date + Days::new(1);
    }
    drop(store);
    drop(db);
    let _ = std::fs::remove_file(&copy);
    println!("{first} – {last} denetlendi");
    assert!(
        failures.is_empty(),
        "{} gün bozuk:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

/// Tek bir rastgele gün (`SEED`), bozulan günü yinelemek için.
#[test]
#[ignore = "SEED=… ile tek gün"]
fn one_seed() {
    let Ok(seed) = std::env::var("SEED") else {
        println!("SEED verilmedi, atlandı");
        return;
    };
    let seed: u64 = seed.parse().unwrap();
    let bad = run_seed(seed);
    assert!(bad.is_empty(), "{}", bad.join("\n"));
}

// --- Arayüz eylemleri --------------------------------------------------------------------------

/// Bildirimdeki "Geri al".
enum Undo {
    Dismiss {
        id: String,
        live: bool,
    },
    Merge {
        id: String,
        removed: Vec<(String, TimesheetEntry)>,
    },
    Export(Vec<String>),
    /// Takvimde bloğu zaman çizelgesine gönder.
    Send {
        span: Interval,
        project: Option<String>,
    },
    /// Takvimde bloğu zaman çizelgesinden çıkar.
    Remove {
        span: Interval,
        hidden: Vec<String>,
    },
}

/// Satırlarını her adımda yeniden okuyarak (sayfa yenilenmiş gibi) arayüzün sunduğu eylemlerden
/// rastgele birini uygular. Sunulan eylem reddedilmemeli (yoksa satır sayfada takılı kalır) ve gün
/// her adımdan sonra tutarlı kalmalı: aynı saat iki satıra yazılmaz, iş kaybolmaz.
fn run_actions(seed: u64, steps: usize) -> Vec<String> {
    let day = random_day(seed);
    let projects = ["alpha", "beta", "gamma", "delta"].map(String::from);
    act(
        &day.store,
        day.date,
        &day.meetings,
        &projects,
        seed,
        steps,
        Vec::new(),
        true,
    )
}

/// Arayüzün sunduğu eylemlerden rastgele biri (sayfa yenilenmiş gibi satırlar yeniden okunur);
/// `None`: seçilen eylem bu durumda sunulmuyor.
#[allow(clippy::too_many_arguments)]
fn step(
    store: &Store,
    date: NaiveDate,
    meetings: &[Meeting],
    projects: &[String],
    rng: &mut Rng,
    undo: &mut Option<Undo>,
    hidden: &mut Vec<String>,
    log: &mut Vec<String>,
) -> Option<(String, Result<(), String>)> {
    let (from, to) = (midnight(date), midnight(date + Days::new(1)));
    // Raporda ve toplantıda: bir proje, "Projesiz" ya da atamayı kaldırmak ("").
    let mut targets: Vec<&str> = projects.iter().map(String::as_str).collect();
    targets.extend([NO_PROJECT, ""]);
    let rows = rows_of(store, date, meetings);
    let ctx = store.timesheet_context().unwrap();
    let pieces = store.timesheet_pieces(&ctx, from, to, meetings).unwrap();
    let open: Vec<&(Timesheet, DayRow)> = rows.iter().filter(|(_, r)| !r.exported).collect();
    let sent: Vec<&(Timesheet, DayRow)> = rows.iter().filter(|(_, r)| r.exported).collect();
    let pick_open = |rng: &mut Rng| (!open.is_empty()).then(|| *rng.pick(&open));
    let what = |r: &DayRow| {
        format!(
            "{} {} {} {:.2} sa",
            if r.id.is_none() {
                "canlı"
            } else if r.exported {
                "gönderilmiş"
            } else {
                "kayıtlı"
            },
            r.entry.start.format("%H:%M:%S"),
            r.entry.project_id,
            r.entry.worked()
        )
    };
    // (eylem, sonuç); `None`: eylem bu durumda sunulmuyor.
    let blocks = day_blocks(store, date);
    let block_label = |verb: &str, b: &WorkBlock| {
        format!(
            "bloğu {verb} {}–{} {:?}",
            hm(b.start),
            hm(b.end),
            b.project_id
        )
    };
    let done: Option<(String, Result<(), String>)> = match rng.below(18) {
        0 => pick_open(rng).map(|(_, r)| {
            let mut e = r.entry.clone();
            match rng.below(3) {
                0 => e.details = format!("{} (düzenlendi)", e.details),
                1 => e.hours = (e.hours + 0.25).min(24.0),
                _ => e.kind = *rng.pick(&[EntryKind::Working, EntryKind::Online, EntryKind::F2F]),
            }
            let res = store.save_timesheet_entry(r.id.as_deref(), &e).map(|_| ());
            (
                format!("düzenle [{}]", what(r)),
                res.map_err(|e| e.to_string()),
            )
        }),
        1 => pick_open(rng).map(|(_, r)| {
            let res = store.dismiss_timesheet_entry(r.id.as_deref(), &r.entry);
            if let Ok(id) = &res {
                hidden.push(id.clone());
                *undo = Some(Undo::Dismiss {
                    id: id.clone(),
                    live: r.id.is_none(),
                });
            }
            (
                format!("sil [{}]", what(r)),
                res.map(|_| ()).map_err(|e| e.to_string()),
            )
        }),
        // Geri almanın hatası bildirimde görünür (araya başka değişiklik girmiş olabilir);
        // takılma sayılmaz, ama gün yine tutarlı kalmalı.
        2 => undo.take().map(|u| {
            let (label, res) = match u {
                Undo::Dismiss { id, live: true } => {
                    ("geri al: sil (canlı)", store.delete_timesheet_entry(&id))
                }
                Undo::Dismiss { id, live: false } => {
                    ("geri al: sil", store.undismiss_timesheet_entries(&[id]))
                }
                Undo::Merge { id, removed } => (
                    "geri al: birleştir",
                    store.unmerge_timesheet_entries(&id, &removed),
                ),
                Undo::Export(ids) => ("geri al: gönder", store.unmark_timesheet_exported(&ids)),
                Undo::Send { span, project } => (
                    "geri al: bloğu gönder",
                    store
                        .remove_block(span, project.as_deref(), &[from, to], meetings)
                        .map(|u| hidden.extend(u.hidden)),
                ),
                Undo::Remove { span, hidden } => {
                    ("geri al: bloğu çıkar", store.restore_block(span, &hidden))
                }
            };
            if let Err(e) = res {
                log.push(format!("{label} reddedildi (bildirim): {e}"));
            }
            (label.to_string(), Ok(()))
        }),
        3 => {
            let mut groups: HashMap<(String, String), Vec<&DayRow>> = HashMap::new();
            for (s, r) in &open {
                groups
                    .entry((s.id.clone(), r.entry.project_id.clone()))
                    .or_default()
                    .push(r);
            }
            let mut groups: Vec<Vec<&DayRow>> =
                groups.into_values().filter(|g| g.len() >= 2).collect();
            groups.sort_by_key(|g| g[0].key.clone());
            (!groups.is_empty()).then(|| {
                let g = rng.pick(&groups);
                let n = 2 + rng.below(g.len() as u64 - 1) as usize;
                let chosen: Vec<(Option<String>, TimesheetEntry)> = g[..n]
                    .iter()
                    .map(|r| (r.id.clone(), r.entry.clone()))
                    .collect();
                let res = store.merge_timesheet_entries(&chosen);
                let label = format!(
                    "birleştir [{}]",
                    g[..n]
                        .iter()
                        .map(|r| what(r))
                        .collect::<Vec<_>>()
                        .join(" + ")
                );
                match res {
                    Ok((id, removed)) => {
                        *undo = Some(Undo::Merge { id, removed });
                        (label, Ok(()))
                    }
                    Err(e) => (label, Err(e.to_string())),
                }
            })
        }
        4 => {
            let stale: Vec<&(Timesheet, DayRow)> =
                rows.iter().filter(|(_, r)| r.stale.is_some()).collect();
            (!stale.is_empty()).then(|| {
                let (_, r) = *rng.pick(&stale);
                let id = r.id.clone().unwrap();
                let res = if r.exported {
                    let saved = store.timesheet_entry(&id).unwrap().unwrap();
                    match store.refreshed(&pieces, &saved).unwrap() {
                        Some(fresh) => store.save_exported_entry(&id, &fresh, true, None),
                        None => store.withdraw_exported_entry(&id, false),
                    }
                } else {
                    store.refresh_timesheet_entry(&id, &pieces).map(|_| ())
                };
                (
                    format!("güncelle [{}]", what(r)),
                    res.map_err(|e| e.to_string()),
                )
            })
        }
        5 => {
            let sheet = rng.pick(&ctx.config.timesheets).clone();
            // Gönderilebilenler: açıklaması dolu, takipte değişmemiş.
            let ready: Vec<&DayRow> = open
                .iter()
                .filter(|(s, r)| {
                    s.id == sheet.id && !r.entry.details.trim().is_empty() && r.stale.is_none()
                })
                .map(|(_, r)| r)
                .filter(|_| rng.chance(0.7))
                .collect();
            (!ready.is_empty()).then(|| {
                let label = format!(
                    "gönder {} [{}]",
                    sheet.id,
                    ready
                        .iter()
                        .map(|r| what(r))
                        .collect::<Vec<_>>()
                        .join(" + ")
                );
                let res = store.atomic(|s| {
                    let mut ids = Vec::new();
                    for r in &ready {
                        let id = match &r.id {
                            Some(id) => id.clone(),
                            None => match s.saved_twin(&r.entry)? {
                                Some(twin) => twin.id,
                                None => s.save_timesheet_entry(None, &r.entry)?,
                            },
                        };
                        if !ids.contains(&id) {
                            ids.push(id);
                        }
                    }
                    s.mark_timesheet_exported(&ids, Utc::now(), &sheet.id, "")?;
                    Ok(ids)
                });
                match res {
                    Ok(ids) => {
                        *undo = Some(Undo::Export(ids));
                        (label, Ok(()))
                    }
                    Err(e) => (label, Err(e.to_string())),
                }
            })
        }
        6 => {
            let sheet = rng.pick(&ctx.config.timesheets).clone();
            let res = store.reset_timesheet_day(&sheet, date).map(|_| ());
            Some((
                format!("yeniden öner {}", sheet.id),
                res.map_err(|e| e.to_string()),
            ))
        }
        7 => {
            let sheet = rng.pick(&ctx.config.timesheets).clone();
            let res = store.restore_hidden(&sheet, date).map(|_| ());
            Some((
                format!("gizlenenleri geri getir {}", sheet.id),
                res.map_err(|e| e.to_string()),
            ))
        }
        8 => {
            let sheet = rng.pick(&ctx.config.timesheets).clone();
            let p = rng.pick(&sheet.projects).project_id.clone();
            let manual = TimesheetEntry {
                date,
                start: chrono::NaiveTime::from_hms_opt(9, 0, 0).unwrap(),
                hours: 1.0,
                actual_hours: None,
                kind: EntryKind::Working,
                details: String::new(),
                party: sheet.default_party.clone(),
                project_id: p.clone(),
                division: String::new(),
                coverage: Some(Vec::new()),
            };
            let res = store.save_timesheet_entry(None, &manual).map(|_| ());
            Some((format!("elle satır {p}"), res.map_err(|e| e.to_string())))
        }
        // Gün takviminde satırı başka projeye taşı: aralıkları raporda da taşınır.
        9 => pick_open(rng).map(|(_, r)| {
            let target = rng.pick(projects).clone();
            let e = &r.entry;
            let res = (|| {
                if target == e.project_id {
                    return Ok(());
                }
                for (a, b) in e.spans() {
                    store.set_project_between(a, b, Some(&target))?;
                }
                let Some(id) = &r.id else { return Ok(()) };
                match ctx.config.timesheets.iter().find(|s| s.includes(&target)) {
                    None => {
                        hidden.push(store.dismiss_timesheet_entry(Some(id), e)?);
                    }
                    Some(_) => {
                        store.save_timesheet_entry(
                            Some(id),
                            &TimesheetEntry {
                                project_id: target.clone(),
                                ..e.clone()
                            },
                        )?;
                    }
                }
                Ok(())
            })();
            (
                format!("taşı [{}] → {target}", what(r)),
                res.map_err(|e: tracky_core::store::StoreError| e.to_string()),
            )
        }),
        10 => {
            let a = from + Duration::hours(6) + rng.ms(0, 14 * 3_600_000);
            let b = a + rng.ms(60_000, 2 * 3_600_000);
            let p = *rng.pick(&targets);
            let res = store
                .set_project_between(a, b, (!p.is_empty()).then_some(p))
                .map(|_| ());
            Some((
                format!("raporda {}–{} → {p:?}", hm(a), hm(b)),
                res.map_err(|e| e.to_string()),
            ))
        }
        11 => (!meetings.is_empty()).then(|| {
            let m = rng.pick(meetings);
            let p = *rng.pick(&targets);
            let p = if p == NO_PROJECT { "" } else { p };
            let res = store.assign_meeting(&m.uid, (!p.is_empty()).then_some(p));
            (
                format!("toplantı {} → {p:?}", m.subject),
                res.map_err(|e| e.to_string()),
            )
        }),
        12 => (!meetings.is_empty()).then(|| {
            let m = rng.pick(meetings);
            let a = *rng.pick(&[Some(true), Some(false), None]);
            let res = store.answer_meeting(&tracky_core::attendance::key(m), a);
            (
                format!("katılım {} → {a:?}", m.subject),
                res.map_err(|e| e.to_string()),
            )
        }),
        13 => (!sent.is_empty()).then(|| {
            let (_, r) = *rng.pick(&sent);
            let e = TimesheetEntry {
                details: format!("{} (dosyada)", r.entry.details),
                ..r.entry.clone()
            };
            let res = store.save_exported_entry(r.id.as_deref().unwrap(), &e, false, None);
            (
                format!("gönderilmişi düzenle [{}]", what(r)),
                res.map_err(|e| e.to_string()),
            )
        }),
        // Takvimde bloğu zaman çizelgesine gönder.
        15 => {
            let unsent: Vec<&WorkBlock> = blocks.iter().filter(|b| b.sent == Some(false)).collect();
            (!unsent.is_empty()).then(|| {
                let b = *rng.pick(&unsent);
                let span = (b.start, b.end);
                let res = store.send_block(span, b.project_id.as_deref(), &[from, to], meetings);
                if res.is_ok() {
                    *undo = Some(Undo::Send {
                        span,
                        project: b.project_id.clone(),
                    });
                }
                (block_label("gönder", b), res.map_err(|e| e.to_string()))
            })
        }
        // Takvimde bloğu zaman çizelgesinden çıkar.
        16 => {
            let sent_blocks: Vec<&WorkBlock> =
                blocks.iter().filter(|b| b.sent == Some(true)).collect();
            (!sent_blocks.is_empty()).then(|| {
                let b = *rng.pick(&sent_blocks);
                let span = (b.start, b.end);
                match store.remove_block(span, b.project_id.as_deref(), &[from, to], meetings) {
                    Ok(u) => {
                        hidden.extend(u.hidden.iter().cloned());
                        *undo = Some(Undo::Remove {
                            span,
                            hidden: u.hidden,
                        });
                        (block_label("çıkar", b), Ok(()))
                    }
                    Err(e) => (block_label("çıkar", b), Err(e.to_string())),
                }
            })
        }
        // Takvimde bloğu projeye ata: hiçbir blok komşusuyla birleşmez (her blok başı kalır).
        17 => (!blocks.is_empty()).then(|| {
            let b = rng.pick(&blocks);
            let p = *rng.pick(&targets);
            let res = store
                .set_block_project(b.start, b.end, (!p.is_empty()).then_some(p), &[from, to])
                .map_err(|e| e.to_string())
                .and_then(|_| {
                    let after = day_blocks(store, date);
                    // Birleşen blok: başı artık başka bir bloğun içinde. Başındaki projeye atanmış
                    // boşta süre projesiz kalınca iş sayılmaz; blok o zaman birleşmeden kısalır.
                    let lost: Vec<_> = blocks
                        .iter()
                        .filter(|b| after.iter().any(|a| a.start < b.start && b.start < a.end))
                        .map(|b| hm(b.start))
                        .collect();
                    lost.is_empty()
                        .then_some(())
                        .ok_or(format!("birleşen bloklar: {lost:?}"))
                });
            (block_label(&format!("ata {p:?}"), b), res)
        }),
        _ => (!sent.is_empty()).then(|| {
            let (_, r) = *rng.pick(&sent);
            let id = r.id.clone().unwrap();
            let res = store.withdraw_exported_entry(&id, true);
            hidden.push(id);
            (
                format!("gönderilmişi sil [{}]", what(r)),
                res.map_err(|e| e.to_string()),
            )
        }),
    };
    done
}

/// `run_actions`'ın eylemleri `date` gününde; `projects` taşıma ve atama hedefleri. `hidden`:
/// günün önceden gizlenmiş satırları; `whole`: kayıp iş denetlenir (aralıkları bilinmeyen eski
/// satırların günü değil).
#[allow(clippy::too_many_arguments)]
fn act(
    store: &Store,
    date: NaiveDate,
    meetings: &[Meeting],
    projects: &[String],
    seed: u64,
    steps: usize,
    mut hidden: Vec<String>,
    whole: bool,
) -> Vec<String> {
    let mut rng = Rng(seed ^ 0xA5A5_5A5A_1234_5678);
    let mut log: Vec<String> = Vec::new();
    let mut undo: Option<Undo> = None;
    for _ in 0..steps {
        let done = step(
            store,
            date,
            meetings,
            projects,
            &mut rng,
            &mut undo,
            &mut hidden,
            &mut log,
        );
        let Some((label, res)) = done else { continue };
        log.push(label.clone());
        let mut bad = Vec::new();
        if let Err(e) = res {
            bad.push(format!("sunulan eylem reddedildi: {label}: {e}"));
        }
        bad.extend(check_day(store, date, meetings, false, STALE_SLACK));
        if whole {
            bad.extend(lost_work(store, date, meetings, &hidden));
        }
        if !bad.is_empty() {
            return vec![format!(
                "{}\n    adımlar:\n      {}",
                bad.join("\n    "),
                log.join("\n      ")
            )];
        }
    }
    Vec::new()
}

/// Çizelgeye bağlı projelerin gönderilen bloklardaki satıra girmemiş işi: ne bir satırda ne
/// gizlenmiş bir satırda, ve kaydedilmiş satırın artığı sayılamayacak kadar uzun (kayıp iş).
fn lost_work(
    store: &Store,
    date: NaiveDate,
    meetings: &[Meeting],
    hidden: &[String],
) -> Vec<String> {
    let (from, to) = (midnight(date), midnight(date + Days::new(1)));
    let ctx = store.timesheet_context().unwrap();
    let pieces = store.timesheet_pieces(&ctx, from, to, meetings).unwrap();
    let rows = rows_of(store, date, meetings);
    let blocks = store.report(from, to, &[from], true).unwrap().work.blocks;
    let mut bad = Vec::new();
    for sheet in &ctx.config.timesheets {
        for m in &sheet.projects {
            let p = m.project_id.as_str();
            // Zaman çizelgesine gönderilmemiş bloğun işi satırda olmamalı.
            let work = coalesce(
                pieces
                    .iter()
                    .filter(|x| x.project == p && x.sent)
                    .map(|x| (x.start, x.end))
                    .collect(),
            );
            let mut covered: Vec<Interval> = rows
                .iter()
                .filter(|(_, r)| r.entry.project_id == p)
                .flat_map(|(_, r)| r.entry.spans())
                .collect();
            for id in hidden {
                if let Some(s) = store.timesheet_entry(id).unwrap()
                    && s.entry.project_id == p
                {
                    covered.extend(s.entry.spans());
                }
            }
            let left = minus(&work, &coalesce(covered));
            // Satıra girmeyen iş kümeleri (MERGE_GAP'e kadar boşlukla).
            let mut clusters: Vec<Vec<Interval>> = Vec::new();
            for &span in &left {
                match clusters.last_mut() {
                    Some(c) if span.0 - c.last().unwrap().1 <= MERGE_GAP => c.push(span),
                    _ => clusters.push(vec![span]),
                }
            }
            // Gönderilen blok kendi satırıdır: bloğun işi, aynı bloğa değen kaydedilmiş satır
            // yoksa (satır kaydedilirken süren işin artığı değilse) kısa da olsa satıra girer.
            let saved: Vec<Interval> = rows
                .iter()
                .filter(|(_, r)| r.id.is_some() && r.entry.project_id == p)
                .flat_map(|(_, r)| r.entry.spans())
                .chain(
                    hidden
                        .iter()
                        .filter_map(|id| {
                            let s = store.timesheet_entry(id).unwrap()?;
                            (s.entry.project_id == p).then(|| s.entry.spans())
                        })
                        .flatten(),
                )
                .collect();
            // Aralığı bilinmeyen eski satır (önceki sürümde kaydedilen ya da aktarılan) projenin o
            // günkü işinden bilerek düşülür (`without_legacy`): hangi bloğu kapsadığı bilinemez.
            let legacy = rows.iter().any(|(_, r)| {
                r.id.is_some() && r.entry.project_id == p && r.entry.coverage.is_none()
            });
            for b in &blocks {
                if legacy || b.sent != Some(true) || b.project_id.as_deref() != Some(p) {
                    continue;
                }
                let span = [(b.start, b.end)];
                if !intersect(&saved, &span).is_empty() {
                    continue;
                }
                // Satırlar gibi MERGE_GAP'e kadar boşlukla kümelenir: arada başka projenin uzun
                // toplantısı kalınca iki yanındaki birkaç dakikalık kırıntı satır olamaz.
                let mut missing: Vec<Vec<Interval>> = Vec::new();
                for &x in &intersect(&left, &span) {
                    match missing.last_mut() {
                        Some(c) if x.0 - c.last().unwrap().1 <= MERGE_GAP => c.push(x),
                        _ => missing.push(vec![x]),
                    }
                }
                if let Some(c) = missing.iter().find(|c| total(c) >= MIN_ENTRY) {
                    bad.push(format!(
                        "kayıp blok: {p} bloğu {}–{} gönderildi ama {} sn işi satırda değil",
                        hm(b.start),
                        hm(b.end),
                        total(c).num_seconds()
                    ));
                    // Nedenini bulmak için: bloğun parçaları ve projenin o günkü satırları.
                    for x in pieces.iter().filter(|x| x.start < b.end && b.start < x.end) {
                        bad.push(format!(
                            "    parça {} {}–{} gönderildi={} toplantı={}",
                            if x.project == p {
                                "aynı proje"
                            } else {
                                "başka proje"
                            },
                            hm(x.start),
                            hm(x.end),
                            x.sent,
                            x.meeting.is_some()
                        ));
                    }
                    for (_, r) in rows.iter().filter(|(_, r)| r.entry.project_id == p) {
                        bad.push(format!(
                            "    satır {} {:.2} sa {:?} {} {}",
                            r.entry.start,
                            r.entry.hours,
                            r.entry.kind,
                            match (&r.id, r.exported) {
                                (None, _) => "canlı",
                                (Some(_), true) => "aktarılmış",
                                (Some(_), false) => "kayıtlı",
                            },
                            if r.entry.coverage.is_some() {
                                "aralıklı"
                            } else {
                                "ESKİ (aralıksız)"
                            }
                        ));
                    }
                    for m in meetings
                        .iter()
                        .filter(|m| m.start < b.end && b.start < m.end)
                    {
                        bad.push(format!("    toplantı {}–{}", hm(m.start), hm(m.end)));
                    }
                }
            }
            for c in clusters {
                if total(&c) > MIN_REMAINDER + Duration::minutes(1) {
                    bad.push(format!(
                        "kayıp iş: {p} {}–{} ({} sn) hiçbir satırda değil",
                        hm(c[0].0),
                        hm(c[c.len() - 1].1),
                        total(&c).num_seconds()
                    ));
                }
            }
        }
    }
    bad
}

#[test]
fn random_actions_never_get_stuck() {
    let seeds: u64 = std::env::var("KUM_ACTION_SEEDS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(40);
    let first: u64 = std::env::var("KUM_ACTION_FROM")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let mut failures = Vec::new();
    for seed in first..first + seeds {
        let bad = run_actions(seed, 30);
        if !bad.is_empty() {
            failures.push(format!("tohum {seed}:\n  {}", bad.join("\n  ")));
        }
    }
    assert!(
        failures.is_empty(),
        "{} / {seeds} gün bozuk:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

/// Gerçek verinin son günlerinde rastgele arayüz eylemleri (her deneme veritabanının taze bir
/// kopyasında; KUM_DB, isteğe bağlı KUM_ICS; KUM_DAYS gün, gün başına KUM_RUNS deneme).
#[test]
#[ignore = "gerçek veritabanı ister: KUM_DB=…/kum.db"]
fn real_database_survives_random_actions() {
    let source = std::env::var("KUM_DB").expect("KUM_DB");
    let env = |k: &str, d: u64| {
        std::env::var(k)
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(d)
    };
    let (days, runs) = (env("KUM_DAYS", 14), env("KUM_RUNS", 4));
    let calendar = std::env::var("KUM_ICS")
        .ok()
        .map(|p| Calendar::parse(&std::fs::read_to_string(p).unwrap()));
    let today = Local::now().date_naive();
    let mut failures = Vec::new();
    for back in 0..days {
        let date = today - Days::new(back);
        let meetings = calendar
            .as_ref()
            .map(|c| c.meetings(midnight(date), midnight(date + Days::new(1))))
            .unwrap_or_default();
        for run in 0..runs {
            let copy = std::env::temp_dir().join(format!("kum-actions-{}.db", Uuid::new_v4()));
            Store::copy_database(std::path::Path::new(&source), &copy).unwrap();
            let store = Store::open(&copy).unwrap();
            let projects: Vec<String> = store
                .tags()
                .unwrap()
                .into_iter()
                .filter(|t| t.kind == TagKind::Project)
                .map(|t| t.id)
                .collect();
            let db = rusqlite::Connection::open(&copy).unwrap();
            let ids = |filter: &str| -> Vec<String> {
                db.prepare(&format!(
                    "SELECT id FROM timesheet_entries WHERE date = ?1 AND deleted_at IS NULL AND {filter}"
                ))
                .unwrap()
                .query_map([date.to_string()], |r| r.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap()
            };
            let (hidden, legacy) = (ids("dismissed_at IS NOT NULL"), ids("coverage IS NULL"));
            drop(db);
            let bad = act(
                &store,
                date,
                &meetings,
                &projects,
                back * 1000 + run,
                30,
                hidden,
                legacy.is_empty(),
            );
            if !bad.is_empty() {
                failures.push(format!("{date} deneme {run}:\n  {}", bad.join("\n  ")));
            }
            drop(store);
            let _ = std::fs::remove_file(&copy);
        }
    }
    assert!(
        failures.is_empty(),
        "{} deneme bozuk:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

// --- İki bilgisayar ----------------------------------------------------------------------------

fn lock(d: &std::sync::Mutex<Store>) -> std::sync::MutexGuard<'_, Store> {
    d.lock().unwrap()
}

/// Bellek içi Supabase: son yazan (`updated_at`) kazanır, sunucu imleci verir.
#[derive(Default)]
struct FakeRemote {
    rows: HashMap<String, HashMap<String, serde_json::Value>>,
    clock: i64,
}

fn remote_time(v: &serde_json::Value) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(v.as_str().unwrap())
        .unwrap()
        .with_timezone(&Utc)
}

impl tracky_core::sync::Remote for FakeRemote {
    fn push(&mut self, table: &str, rows: &[serde_json::Value]) -> Result<(), String> {
        let t = self.rows.entry(table.into()).or_default();
        for row in rows {
            let id = row["id"].as_str().unwrap().to_string();
            let newer = |old: &serde_json::Value| {
                remote_time(&row["updated_at"]) >= remote_time(&old["updated_at"])
            };
            if t.get(&id).is_none_or(newer) {
                self.clock += 1;
                let mut row = row.clone();
                row["server_updated_at"] = serde_json::Value::String(
                    Utc.timestamp_millis_opt(1_700_000_000_000 + self.clock * 10)
                        .unwrap()
                        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                );
                t.insert(id, row);
            }
        }
        Ok(())
    }

    fn pull(
        &mut self,
        table: &str,
        since: Option<&str>,
        after_id: Option<&str>,
        skip_writer: Option<&str>,
        limit: usize,
    ) -> Result<Vec<serde_json::Value>, String> {
        let since = since.map(|s| remote_time(&serde_json::Value::String(s.into())));
        let mut rows: Vec<serde_json::Value> = self
            .rows
            .get(table)
            .map(|t| t.values().cloned().collect())
            .unwrap_or_default();
        rows.retain(|r| {
            let ts = remote_time(&r["server_updated_at"]);
            let id = r["id"].as_str().unwrap_or_default();
            let after = match (since, after_id) {
                (Some(s), Some(aid)) => ts > s || (ts == s && id > aid),
                (Some(s), None) => ts > s,
                (None, _) => true,
            };
            skip_writer.is_none_or(|w| r.get("writer").and_then(|x| x.as_str()) != Some(w)) && after
        });
        rows.sort_by(|a, b| {
            remote_time(&a["server_updated_at"])
                .cmp(&remote_time(&b["server_updated_at"]))
                .then_with(|| a["id"].as_str().cmp(&b["id"].as_str()))
        });
        rows.truncate(limit);
        Ok(rows)
    }

    fn latest(&mut self, table: &str, since: Option<&str>) -> Result<Option<String>, String> {
        let since = since.map(|s| remote_time(&serde_json::Value::String(s.into())));
        Ok(self
            .rows
            .get(table)
            .into_iter()
            .flat_map(|t| t.values())
            .filter(|r| since.is_none_or(|s| remote_time(&r["server_updated_at"]) > s))
            .filter_map(|r| r["server_updated_at"].as_str().map(str::to_string))
            .max())
    }
}

/// Satırların karşılaştırılabilir hali (iki bilgisayar aynısını görmeli).
fn row_view(store: &Store, date: NaiveDate, meetings: &[Meeting]) -> Vec<String> {
    let mut v: Vec<String> = rows_of(store, date, meetings)
        .into_iter()
        .map(|(s, r)| {
            format!(
                "{} {} {:?} {} {:?} {:?} {:?} {}",
                s.id,
                r.key,
                r.id,
                r.exported,
                r.stale,
                r.entry.coverage,
                r.entry.kind,
                r.entry.details
            )
        })
        .collect();
    v.sort();
    v
}

/// İki bilgisayar aynı günde arayüz eylemleri yapar ve arada eşitlenir: her bilgisayarda sunulan
/// eylem reddedilmez, eşitlemeden sonra ikisi aynı satırları görür ve gün tutarlıdır.
fn run_two_devices(seed: u64, rounds: usize) -> Vec<String> {
    let day = random_day(seed);
    let (date, meetings) = (day.date, day.meetings.clone());
    let projects = ["alpha", "beta", "gamma", "delta"].map(String::from);
    let devices = [
        std::sync::Mutex::new(day.store),
        std::sync::Mutex::new(Store::open_in_memory().unwrap()),
    ];
    let mut remote = FakeRemote::default();
    let sync = |d: &std::sync::Mutex<Store>, remote: &mut FakeRemote| {
        tracky_core::sync::run(d, remote, "u1")
            .map(|_| ())
            .map_err(|e| format!("eşitleme: {e:?}"))
    };
    let mut rng = Rng(seed ^ 0x7777_1234_ABCD_0001);
    let mut state: Vec<(Rng, Option<Undo>)> =
        (0..2).map(|i| (Rng(seed ^ (0xB00 + i)), None)).collect();
    let mut hidden: Vec<String> = Vec::new();
    let mut log: Vec<String> = Vec::new();
    let report = |bad: Vec<String>, log: &[String]| {
        vec![format!(
            "{}\n    adımlar:\n      {}",
            bad.join("\n    "),
            log.join("\n      ")
        )]
    };
    for d in [&devices[0], &devices[1], &devices[0]] {
        if let Err(e) = sync(d, &mut remote) {
            return vec![e];
        }
    }
    for _ in 0..rounds {
        for (i, d) in devices.iter().enumerate() {
            let name = ["A", "B"][i];
            for _ in 0..1 + rng.below(3) {
                let store = lock(d);
                let (r, undo) = &mut state[i];
                let mut local = Vec::new();
                let done = step(
                    &store,
                    date,
                    &meetings,
                    &projects,
                    r,
                    undo,
                    &mut hidden,
                    &mut local,
                );
                log.extend(local.into_iter().map(|l| format!("{name}: {l}")));
                let Some((label, res)) = done else { continue };
                log.push(format!("{name}: {label}"));
                let mut bad = Vec::new();
                if let Err(e) = res {
                    bad.push(format!("{name}: sunulan eylem reddedildi: {label}: {e}"));
                }
                bad.extend(
                    check_day(&store, date, &meetings, false, STALE_SLACK)
                        .into_iter()
                        .map(|b| format!("{name}: {b}")),
                );
                bad.extend(
                    lost_work(&store, date, &meetings, &hidden)
                        .into_iter()
                        .map(|b| format!("{name}: {b}")),
                );
                if !bad.is_empty() {
                    return report(bad, &log);
                }
            }
        }
        // Eşitleme yerleşene kadar (birleşen satır geri gönderilir, öteki cihaz sonraki turda alır).
        for d in [&devices[0], &devices[1]].repeat(4) {
            if let Err(e) = sync(d, &mut remote) {
                return report(vec![e], &log);
            }
        }
        log.push("— eşitlendi —".into());
        let mut bad = Vec::new();
        for (i, d) in devices.iter().enumerate() {
            let store = lock(d);
            let name = ["A", "B"][i];
            bad.extend(
                check_day(&store, date, &meetings, false, STALE_SLACK)
                    .into_iter()
                    .chain(lost_work(&store, date, &meetings, &hidden))
                    .map(|b| format!("{name} (eşitlemeden sonra): {b}")),
            );
        }
        let (a, b) = (
            row_view(&lock(&devices[0]), date, &meetings),
            row_view(&lock(&devices[1]), date, &meetings),
        );
        if a != b {
            let only_a: Vec<&String> = a.iter().filter(|x| !b.contains(x)).collect();
            let only_b: Vec<&String> = b.iter().filter(|x| !a.contains(x)).collect();
            bad.push(format!(
                "eşitlemeden sonra satırlar farklı:\n      yalnız A: {only_a:?}\n      yalnız B: {only_b:?}"
            ));
        }
        if !bad.is_empty() {
            return report(bad, &log);
        }
    }
    Vec::new()
}

#[test]
fn two_devices_stay_consistent() {
    let env = |k: &str, d: u64| {
        std::env::var(k)
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(d)
    };
    let (first, seeds) = (env("KUM_ACTION_FROM", 0), env("KUM_DEVICE_SEEDS", 20));
    let mut failures = Vec::new();
    for seed in first..first + seeds {
        let bad = run_two_devices(seed, 8);
        if !bad.is_empty() {
            failures.push(format!("tohum {seed}:\n  {}", bad.join("\n  ")));
        }
    }
    assert!(
        failures.is_empty(),
        "{} / {seeds} gün bozuk:\n{}",
        failures.len(),
        failures.join("\n")
    );
}
