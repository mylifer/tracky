use super::*;
use crate::classify::{Client, Tag};
use crate::model::Session;
use crate::store::Unsent;
use chrono::{Duration, Local, TimeZone};

/// 2026-03-02 (yerel) 09:00'dan `min` dakika sonra.
fn t(min: i64) -> DateTime<Utc> {
    Local
        .with_ymd_and_hms(2026, 3, 2, 9, 0, 0)
        .unwrap()
        .with_timezone(&Utc)
        + Duration::minutes(min)
}

fn day() -> NaiveDate {
    NaiveDate::from_ymd_opt(2026, 3, 2).unwrap()
}

fn work(store: &Store, title: &str, from: i64, to: i64, project: Option<&str>) {
    let s = Session {
        id: Uuid::new_v4(),
        app_id: "com.figma.Desktop".into(),
        app_name: "Figma".into(),
        title: title.into(),
        url: None,
        domain: None,
        started_at: t(from),
        ended_at: t(to),
        category_id: None,
        project_id: None,
        block_from: None,
        passive: false,
    };
    store.upsert_session(&s).unwrap();
    if let Some(p) = project {
        store.set_project_between(t(from), t(to), Some(p)).unwrap();
    }
}

fn project(store: &Store, id: &str, name: &str) {
    store
        .upsert_tag(
            &Tag {
                id: id.into(),
                kind: TagKind::Project,
                name: name.into(),
                color: 1,
            },
            0,
        )
        .unwrap();
}

fn sheet(id: &str, projects: &[&str]) -> Timesheet {
    Timesheet {
        id: id.into(),
        company: id.into(),
        default_party: "AKSU".into(),
        sheet_url: Some("https://script.google.com/macros/s/x/exec".into()),
        projects: projects
            .iter()
            .map(|p| ProjectMapping {
                project_id: (*p).into(),
                division: String::new(),
                party: None,
                default_details: None,
            })
            .collect(),
        ..Default::default()
    }
}

/// Günün satırları: (kimlik var mı, başlangıç, gerçek dakika, açıklama).
fn rows(store: &Store, sheet: &Timesheet) -> (Vec<DayRow>, usize) {
    let ctx = store.timesheet_context().unwrap();
    let pieces = store.timesheet_pieces(&ctx, t(-540), t(900), &[]).unwrap();
    let d = store.timesheet_day(&ctx, sheet, day(), &pieces).unwrap();
    (d.rows, d.hidden)
}

fn short(rows: &[DayRow]) -> Vec<(bool, String, i64, String)> {
    rows.iter()
        .map(|r| {
            (
                r.id.is_some(),
                r.entry.start.format("%H:%M").to_string(),
                (r.entry.worked() * 60.0).round() as i64,
                r.entry.details.clone(),
            )
        })
        .collect()
}

#[test]
fn rows_are_live_until_touched_and_later_work_is_added() {
    let store = Store::open_in_memory().unwrap();
    project(&store, "toya", "Toya");
    project(&store, "kum", "Kum");
    work(&store, "Lavanta", 0, 60, Some("toya"));
    work(&store, "Kum geliştirme", 60, 120, Some("kum"));
    work(&store, "Rapor", 180, 240, Some("toya"));
    let toya = sheet("toya", &["toya"]);

    // Yalnızca Toya'un işi; hepsi canlı öneri.
    let (r, _) = rows(&store, &toya);
    assert_eq!(
        short(&r),
        [
            (false, "09:00".into(), 60, "Lavanta".into()),
            (false, "12:00".into(), 60, "Rapor".into())
        ]
    );
    // Açıklama düzenlenince satır kaydedilir; anahtarı değişmez.
    let key = r[1].key.clone();
    let id = store
        .save_timesheet_entry(
            None,
            &TimesheetEntry {
                details: "Aylık rapor".into(),
                ..r[1].entry.clone()
            },
        )
        .unwrap();
    // Eski listeyle ikinci kez kaydedilirse aynı satır güncellenir.
    let again = store
        .save_timesheet_entry(
            None,
            &TimesheetEntry {
                details: "Aylık rapor v2".into(),
                ..r[1].entry.clone()
            },
        )
        .unwrap();
    assert_eq!(again, id);
    let (r, _) = rows(&store, &toya);
    assert_eq!(r[1].id.as_deref(), Some(id.as_str()));
    assert_eq!(r[1].key, key);
    assert_eq!(r[1].entry.details, "Aylık rapor v2");

    // Raporda sonradan Toya'a atanan iş yeni satır olur; kaydedilene dokunulmaz.
    work(&store, "Toplantı notu", 250, 280, Some("toya"));
    work(&store, "Analiz", -120, -60, Some("toya"));
    let (r, _) = rows(&store, &toya);
    assert_eq!(
        short(&r),
        [
            (false, "07:00".into(), 60, "Analiz".into()),
            (false, "09:00".into(), 60, "Lavanta".into()),
            (true, "12:00".into(), 60, "Aylık rapor v2".into()),
            (false, "13:10".into(), 30, "Toplantı notu".into())
        ]
    );

    // Kum'un çizelgesinde yalnızca Kum.
    let (r, _) = rows(&store, &sheet("kisisel", &["kum"]));
    assert_eq!(
        short(&r),
        [(false, "10:00".into(), 60, "Kum geliştirme".into())]
    );
}

#[test]
fn dismissed_rows_stay_hidden_and_come_back() {
    let store = Store::open_in_memory().unwrap();
    project(&store, "toya", "Toya");
    work(&store, "Lavanta", 0, 60, Some("toya"));
    let toya = sheet("toya", &["toya"]);
    let (r, _) = rows(&store, &toya);
    let id = store.dismiss_timesheet_entry(None, &r[0].entry).unwrap();
    let (r, hidden) = rows(&store, &toya);
    assert!(r.is_empty());
    assert_eq!(hidden, 1);
    // Gizleme geri alınınca (silinince) öneri yeniden gelir.
    store.delete_timesheet_entry(&id).unwrap();
    assert_eq!(rows(&store, &toya).0.len(), 1);
    // Kaydedilmiş satır gizlenip geri getirilir.
    let (r, _) = rows(&store, &toya);
    let id = store.save_timesheet_entry(None, &r[0].entry).unwrap();
    store
        .dismiss_timesheet_entry(Some(&id), &r[0].entry)
        .unwrap();
    assert_eq!(rows(&store, &toya).1, 1);
    assert_eq!(
        store.restore_hidden(&toya, day()).unwrap(),
        vec![id.clone()]
    );
    let (r, hidden) = rows(&store, &toya);
    assert_eq!((r.len(), hidden), (1, 0));
    assert_eq!(r[0].id.as_deref(), Some(id.as_str()));
    // Gizlenen satır başka yerde (öneri modeli, müşteri raporu) sayılmaz.
    store
        .dismiss_timesheet_entry(Some(&id), &r[0].entry)
        .unwrap();
    assert!(store.timesheet_entries(day(), day()).unwrap().is_empty());
}

#[test]
fn assigning_time_again_brings_back_a_deleted_rows_work() {
    let store = Store::open_in_memory().unwrap();
    project(&store, "toya", "Toya");
    project(&store, "kum", "Kum");
    work(&store, "Lavanta", 0, 60, Some("toya"));
    let toya = sheet("toya", &["toya"]);
    let (r, _) = rows(&store, &toya);
    let id = store.dismiss_timesheet_entry(None, &r[0].entry).unwrap();
    assert!(rows(&store, &toya).0.is_empty());
    // Başka projeye atamak silinmiş satıra dokunmaz.
    store.set_project_between(t(0), t(10), Some("kum")).unwrap();
    let spans = |store: &Store| store.timesheet_entry(&id).unwrap().unwrap().entry.spans();
    assert_eq!(spans(&store), vec![(t(0), t(60))]);
    store.set_project_between(t(0), t(10), None).unwrap();
    // Raporda yeniden projeye atanan yarım saat geri gelir; kalanı silinmiş kalır.
    store
        .set_project_between(t(30), t(60), Some("toya"))
        .unwrap();
    let (r, hidden) = rows(&store, &toya);
    assert_eq!((r.len(), hidden), (1, 1));
    assert_eq!(r[0].entry.spans(), vec![(t(30), t(60))]);
    // Bütün aralık atanınca silinmiş satır kalmaz.
    store
        .set_project_between(t(0), t(60), Some("toya"))
        .unwrap();
    let (r, hidden) = rows(&store, &toya);
    assert_eq!((r.len(), hidden), (1, 0));
    assert_eq!(r[0].entry.spans(), vec![(t(0), t(60))]);
}

#[test]
fn a_deleted_meeting_leaves_its_time_to_an_overlapping_one() {
    let store = Store::open_in_memory().unwrap();
    project(&store, "toya", "Toya");
    let toya = sheet("toya", &["toya"]);
    let meeting = |uid: &str, subject: &str, from: i64, to: i64, online: bool| Meeting {
        uid: uid.into(),
        start: t(from),
        end: t(to),
        subject: subject.into(),
        online,
        ..Meeting::default()
    };
    let meetings = [
        meeting("plan", "Haftalık plan", 0, 60, true),
        meeting("ux", "Checkout UX", 30, 60, false),
    ];
    store.assign_meeting("plan", Some("toya")).unwrap();
    store.assign_meeting("ux", Some("toya")).unwrap();
    let rows = |store: &Store| {
        let ctx = store.timesheet_context().unwrap();
        let pieces = store
            .timesheet_pieces(&ctx, t(-540), t(900), &meetings)
            .unwrap();
        let d = store.timesheet_day(&ctx, &toya, day(), &pieces).unwrap();
        d.rows
            .into_iter()
            .map(|r| ((r.entry.worked() * 60.0).round() as i64, r.entry.details))
            .collect::<Vec<_>>()
    };
    // Önce başlayan toplantı çakışan yarım saati alır.
    assert_eq!(rows(&store), [(60, "Haftalık plan".to_string())]);
    // Planlama çizelgeden silindi (yapılmadı): süresi ikinci toplantıya kalır.
    let ctx = store.timesheet_context().unwrap();
    let pieces = store
        .timesheet_pieces(&ctx, t(-540), t(900), &meetings)
        .unwrap();
    let r = store
        .timesheet_day(&ctx, &toya, day(), &pieces)
        .unwrap()
        .rows;
    store.dismiss_timesheet_entry(None, &r[0].entry).unwrap();
    assert_eq!(rows(&store), [(30, "Checkout UX".to_string())]);
    // Kalan toplantı, silinen satırın aralığına düşse de kaydedilir.
    let pieces = store
        .timesheet_pieces(&ctx, t(-540), t(900), &meetings)
        .unwrap();
    let r = store
        .timesheet_day(&ctx, &toya, day(), &pieces)
        .unwrap()
        .rows;
    store.save_timesheet_entry(None, &r[0].entry).unwrap();
    assert_eq!(rows(&store), [(30, "Checkout UX".to_string())]);
    // Aralıkları bilinmeyen eski satır da aynı saatte başlayan toplantısıyla eşlenir.
    store
        .conn
        .execute("UPDATE timesheet_entries SET coverage = NULL", [])
        .unwrap();
    assert_eq!(rows(&store), [(30, "Checkout UX".to_string())]);
}

#[test]
fn work_in_a_deleted_meeting_can_be_saved() {
    let store = Store::open_in_memory().unwrap();
    project(&store, "toya", "Toya");
    let toya = sheet("toya", &["toya"]);
    let meetings = [Meeting {
        uid: "ux".into(),
        start: t(30),
        end: t(60),
        subject: "UX gösterimi".into(),
        online: true,
        ..Meeting::default()
    }];
    store.assign_meeting("ux", Some("toya")).unwrap();
    work(&store, "Lavanta", 0, 90, Some("toya"));
    let rows = |store: &Store| {
        let ctx = store.timesheet_context().unwrap();
        let pieces = store
            .timesheet_pieces(&ctx, t(-540), t(900), &meetings)
            .unwrap();
        store
            .timesheet_day(&ctx, &toya, day(), &pieces)
            .unwrap()
            .rows
    };
    let r = rows(&store);
    let meeting = r
        .iter()
        .find(|r| r.entry.details == "UX gösterimi")
        .unwrap();
    store.dismiss_timesheet_entry(None, &meeting.entry).unwrap();
    // Toplantı yapılmadı: saati işe kalır ve iş tek satır olarak kaydedilir.
    let r = rows(&store);
    assert_eq!(short(&r), [(false, "09:00".into(), 90, "Lavanta".into())]);
    let id = store.save_timesheet_entry(None, &r[0].entry).unwrap();
    let r = rows(&store);
    assert_eq!(short(&r), [(true, "09:00".into(), 90, "Lavanta".into())]);
    assert_eq!(r[0].id.as_deref(), Some(id.as_str()));
    // Toplantı geri getirilince işi zaten satırda olan saati ikinci kez yazmaz.
    assert_eq!(
        store.restore_hidden(&toya, day()).unwrap().len(),
        1,
        "geri getirilir"
    );
    let r = rows(&store);
    assert_eq!(short(&r), [(true, "09:00".into(), 90, "Lavanta".into())]);
    assert_eq!(
        store.timesheet_entries(day(), day()).unwrap().len(),
        1,
        "işi tamamen satırda olan toplantı gizli kalır: {r:?}"
    );
}

#[test]
fn a_restored_row_leaves_saved_work_alone() {
    let store = Store::open_in_memory().unwrap();
    project(&store, "toya", "Toya");
    let toya = sheet("toya", &["toya"]);
    let meetings = [Meeting {
        uid: "ux".into(),
        start: t(30),
        end: t(90),
        subject: "UX gösterimi".into(),
        online: true,
        ..Meeting::default()
    }];
    store.assign_meeting("ux", Some("toya")).unwrap();
    work(&store, "Lavanta", 0, 60, Some("toya"));
    let rows = |store: &Store| {
        let ctx = store.timesheet_context().unwrap();
        let pieces = store
            .timesheet_pieces(&ctx, t(-540), t(900), &meetings)
            .unwrap();
        store
            .timesheet_day(&ctx, &toya, day(), &pieces)
            .unwrap()
            .rows
    };
    let r = rows(&store);
    let meeting = r
        .iter()
        .find(|r| r.entry.details == "UX gösterimi")
        .unwrap();
    let hidden = store.dismiss_timesheet_entry(None, &meeting.entry).unwrap();
    // Toplantının ilk yarım saati iş olarak kaydedildi; toplantı geri gelince kalan yarım saat.
    let r = rows(&store);
    assert_eq!(short(&r), [(false, "09:00".into(), 60, "Lavanta".into())]);
    store.save_timesheet_entry(None, &r[0].entry).unwrap();
    store
        .undismiss_timesheet_entries(std::slice::from_ref(&hidden))
        .unwrap();
    let r = rows(&store);
    assert_eq!(
        short(&r),
        [
            (true, "09:00".into(), 60, "Lavanta".into()),
            (true, "10:00".into(), 30, "UX gösterimi".into())
        ]
    );
    assert_eq!(r[1].entry.hours, 0.5);
}

#[test]
fn a_row_moved_onto_saved_work_does_not_write_it_twice() {
    let store = Store::open_in_memory().unwrap();
    project(&store, "toya", "Toya");
    project(&store, "kum", "Kum");
    work(&store, "Lavanta", 0, 60, Some("toya"));
    let toya = sheet("toya", &["toya", "kum"]);
    let (r, _) = rows(&store, &toya);
    store.save_timesheet_entry(None, &r[0].entry).unwrap();
    // İşin yarısı raporda Kum'a alındı, Kum satırı kaydedildi; sonra Toya'a geri taşındı.
    store
        .set_project_between(t(30), t(60), Some("kum"))
        .unwrap();
    let (r, _) = rows(&store, &toya);
    let kum = r.iter().find(|r| r.entry.project_id == "kum").unwrap();
    let id = store.save_timesheet_entry(None, &kum.entry).unwrap();
    store
        .set_project_between(t(30), t(60), Some("toya"))
        .unwrap();
    store
        .save_timesheet_entry(
            Some(&id),
            &TimesheetEntry {
                project_id: "toya".into(),
                ..kum.entry.clone()
            },
        )
        .unwrap();
    // Toya'un satırı zaten o yarım saati kapsıyor: taşınan satır kalmaz.
    let (r, _) = rows(&store, &toya);
    assert_eq!(short(&r), [(true, "09:00".into(), 60, "Lavanta".into())]);
    assert_eq!(r[0].stale, None);
}

#[test]
fn deleting_the_rest_of_a_longer_meeting_keeps_the_saved_part() {
    let store = Store::open_in_memory().unwrap();
    project(&store, "toya", "Toya");
    let toya = sheet("toya", &["toya"]);
    let meeting = |to: i64| Meeting {
        uid: "plan".into(),
        start: t(0),
        end: t(to),
        subject: "Haftalık plan".into(),
        online: true,
        ..Meeting::default()
    };
    store.assign_meeting("plan", Some("toya")).unwrap();
    let day_rows = |store: &Store, m: &Meeting| {
        let ctx = store.timesheet_context().unwrap();
        let pieces = store
            .timesheet_pieces(&ctx, t(-540), t(900), std::slice::from_ref(m))
            .unwrap();
        store
            .timesheet_day(&ctx, &toya, day(), &pieces)
            .unwrap()
            .rows
    };
    // Bir saatlik toplantı kaydedildi.
    let short = meeting(60);
    let r = day_rows(&store, &short);
    let saved = store.save_timesheet_entry(None, &r[0].entry).unwrap();
    // Toplantı uzadı: artığı ayrı satır olarak gelir ve silinir.
    let long = meeting(90);
    let r = day_rows(&store, &long);
    let rest = r.iter().find(|r| r.id.is_none()).expect("artık önerilir");
    store.dismiss_timesheet_entry(None, &rest.entry).unwrap();
    // Kaydedilen saat yerinde kalır, eskimez; toplantı "yapılmadı" sayılmaz.
    let r = day_rows(&store, &long);
    let kept: Vec<_> = r.iter().filter_map(|r| r.id.clone()).collect();
    assert_eq!(kept, [saved]);
    assert!(r.iter().all(|r| r.stale.is_none()), "{r:?}");
    assert!(
        r.iter().all(|r| r.id.is_some()),
        "silinen artık geri gelmez: {r:?}"
    );
}

#[test]
fn merging_live_and_saved_rows_and_undoing_it() {
    let store = Store::open_in_memory().unwrap();
    project(&store, "toya", "Toya");
    work(&store, "Lavanta", 0, 20, Some("toya"));
    work(&store, "Rapor", 60, 70, Some("toya"));
    work(&store, "Lavanta", 120, 140, Some("toya"));
    let toya = sheet("toya", &["toya"]);
    let (r, _) = rows(&store, &toya);
    assert_eq!(r.len(), 3);
    // Ortadaki düzenlendi (kaydedildi), diğer ikisi canlı.
    let saved = TimesheetEntry {
        details: "Haftalık rapor".into(),
        ..r[1].entry.clone()
    };
    let mid = store.save_timesheet_entry(None, &saved).unwrap();
    let input: Vec<(Option<String>, TimesheetEntry)> = vec![
        (None, r[0].entry.clone()),
        (Some(mid.clone()), r[1].entry.clone()),
        (None, r[2].entry.clone()),
    ];
    let (merged, removed) = store.merge_timesheet_entries(&input).unwrap();
    let (r2, _) = rows(&store, &toya);
    assert_eq!(
        short(&r2),
        [(true, "09:00".into(), 50, "Lavanta; Haftalık rapor".into())]
    );
    assert_eq!(r2[0].entry.hours, 0.75);
    assert_eq!(r2[0].key, r[0].key);
    assert_eq!(removed, vec![(mid.clone(), saved.clone())]);
    // Geri al: kaydedilmiş satır aynen, canlılar canlı.
    store.unmerge_timesheet_entries(&merged, &removed).unwrap();
    let (r3, _) = rows(&store, &toya);
    assert_eq!(
        short(&r3),
        [
            (false, "09:00".into(), 20, "Lavanta".into()),
            (true, "10:00".into(), 10, "Haftalık rapor".into()),
            (false, "11:00".into(), 20, "Lavanta".into())
        ]
    );
    assert!(store.unmerge_timesheet_entries(&merged, &removed).is_err());
}

#[test]
fn work_moved_to_another_project_marks_the_row_stale() {
    let store = Store::open_in_memory().unwrap();
    project(&store, "toya", "Toya");
    project(&store, "kum", "Kum");
    work(&store, "Lavanta", 0, 60, Some("toya"));
    let toya = sheet("toya", &["toya"]);
    let (r, _) = rows(&store, &toya);
    let id = store
        .save_timesheet_entry(
            None,
            &TimesheetEntry {
                details: "Lavanta ekranları".into(),
                ..r[0].entry.clone()
            },
        )
        .unwrap();
    assert_eq!(rows(&store, &toya).0[0].stale, None);
    // İlk yarım saat raporda Kum'a alındı.
    store.set_project_between(t(0), t(30), Some("kum")).unwrap();
    let (r, _) = rows(&store, &toya);
    assert_eq!(r.len(), 1, "Kum'un işi Toya'a önerilmez");
    assert_eq!(r[0].stale, Some(0.5));
    let ctx = store.timesheet_context().unwrap();
    let pieces = store.timesheet_pieces(&ctx, t(-540), t(900), &[]).unwrap();
    assert!(store.refresh_timesheet_entry(&id, &pieces).unwrap());
    let (r, _) = rows(&store, &toya);
    assert_eq!(
        short(&r),
        [(true, "09:30".into(), 30, "Lavanta ekranları".into())]
    );
    assert_eq!(r[0].stale, None);
    // Kalanı da gidince güncelleme satırı siler.
    store
        .set_project_between(t(30), t(60), Some("kum"))
        .unwrap();
    let pieces = store.timesheet_pieces(&ctx, t(-540), t(900), &[]).unwrap();
    assert!(!store.refresh_timesheet_entry(&id, &pieces).unwrap());
    assert!(rows(&store, &toya).0.is_empty());
}

#[test]
fn exported_rows_stay_with_their_sheet_and_cannot_change() {
    let store = Store::open_in_memory().unwrap();
    project(&store, "toya", "Toya");
    work(&store, "Lavanta", 0, 60, Some("toya"));
    let toya = sheet("toya", &["toya"]);
    let (r, _) = rows(&store, &toya);
    let id = store.save_timesheet_entry(None, &r[0].entry).unwrap();
    store
        .mark_timesheet_exported(std::slice::from_ref(&id), Utc::now(), &toya.id, "")
        .unwrap();
    assert!(store.save_timesheet_entry(Some(&id), &r[0].entry).is_err());
    assert!(
        store
            .dismiss_timesheet_entry(Some(&id), &r[0].entry)
            .is_err()
    );
    assert_eq!(store.reset_timesheet_day(&toya, day()).unwrap(), 0);
    // Proje başka çizelgeye taşınsa da aktarılan satır gittiği çizelgede görünür.
    let (r, _) = rows(&store, &toya);
    assert!(r[0].exported);
    assert!(rows(&store, &sheet("yeni", &["toya"])).0.is_empty());
    // Aktarılan iş yeniden önerilmez; birleştirilemez.
    assert_eq!(r.len(), 1);
    assert!(
        store
            .merge_timesheet_entries(&vec![(Some(id.clone()), r[0].entry.clone()); 2])
            .is_err()
    );
    // Aktarım geri alınınca satır yeniden düzenlenebilir.
    store
        .unmark_timesheet_exported(std::slice::from_ref(&id))
        .unwrap();
    assert!(store.save_timesheet_entry(Some(&id), &r[0].entry).is_ok());
}

#[test]
fn exported_rows_follow_their_file_row() {
    let store = Store::open_in_memory().unwrap();
    project(&store, "toya", "Toya");
    work(&store, "Lavanta", 0, 60, Some("toya"));
    let toya = sheet("toya", &["toya"]);
    let (r, _) = rows(&store, &toya);
    let id = store.save_timesheet_entry(None, &r[0].entry).unwrap();
    // Aktarılmamış satır bu yoldan değişmez.
    assert!(
        store
            .save_exported_entry(&id, &r[0].entry, false, None)
            .is_err()
    );
    store
        .mark_timesheet_exported(std::slice::from_ref(&id), Utc::now(), &toya.id, "")
        .unwrap();
    let edited = TimesheetEntry {
        details: "Lavanta ekranları".into(),
        hours: 1.25,
        coverage: Some(Vec::new()),
        ..r[0].entry.clone()
    };
    store
        .save_exported_entry(&id, &edited, false, None)
        .unwrap();
    let saved = store.timesheet_entry(&id).unwrap().unwrap();
    assert!(saved.exported_at.is_some());
    assert_eq!(
        (saved.entry.details.as_str(), saved.entry.hours),
        ("Lavanta ekranları", 1.25)
    );
    assert_eq!(
        saved.entry.coverage, r[0].entry.coverage,
        "aralıklar istenmedikçe değişmez"
    );
    assert!(
        store
            .save_exported_entry(
                &id,
                &TimesheetEntry {
                    hours: 0.0,
                    ..edited.clone()
                },
                false,
                None
            )
            .is_err()
    );

    // Aktarılmış satır da takipte değişir (iş raporda projesize alındı).
    store
        .set_project_between(t(0), t(30), Some(crate::classify::NO_PROJECT))
        .unwrap();
    let (r, _) = rows(&store, &toya);
    assert_eq!(r[0].stale, Some(0.5));

    // Dosyadan kaldırılınca gizlenir; geri getirilince yeniden gönderilebilir.
    store.withdraw_exported_entry(&id, true).unwrap();
    let (r, hidden) = rows(&store, &toya);
    assert_eq!(hidden, 1);
    assert!(r.is_empty(), "aralıkları yeniden önerilmez: {r:?}");
    store.restore_hidden(&toya, day()).unwrap();
    let (r, _) = rows(&store, &toya);
    assert_eq!(
        (r[0].id.as_deref(), r[0].exported),
        (Some(id.as_str()), false)
    );
    store
        .mark_timesheet_exported(std::slice::from_ref(&id), Utc::now(), &toya.id, "")
        .unwrap();
    store.withdraw_exported_entry(&id, false).unwrap();
    assert!(store.timesheet_entry(&id).unwrap().is_none());
}

#[test]
fn manual_rows_and_reset() {
    let store = Store::open_in_memory().unwrap();
    project(&store, "toya", "Toya");
    work(&store, "Lavanta", 0, 60, Some("toya"));
    let toya = sheet("toya", &["toya"]);
    let manual = TimesheetEntry {
        date: day(),
        start: NaiveTime::from_hms_opt(14, 0, 0).unwrap(),
        hours: 1.0,
        actual_hours: None,
        kind: EntryKind::F2F,
        details: "Atölye".into(),
        party: "AKSU".into(),
        project_id: "toya".into(),
        division: "Toya".into(),
        coverage: None,
    };
    let id = store.save_timesheet_entry(None, &manual).unwrap();
    // Elle eklenen satır aralıksızdır: takipteki işi düşmez.
    assert_eq!(
        store.timesheet_entry(&id).unwrap().unwrap().entry.coverage,
        Some(Vec::new())
    );
    let (r, _) = rows(&store, &toya);
    assert_eq!(r.len(), 2);
    let (live, _) = rows(&store, &toya);
    store
        .save_timesheet_entry(
            None,
            &TimesheetEntry {
                details: "x".into(),
                ..live[0].entry.clone()
            },
        )
        .unwrap();
    // Yeniden öner: düzenlemeler ve elle eklenenler gider, iş yeniden öneri olur.
    assert_eq!(store.reset_timesheet_day(&toya, day()).unwrap(), 2);
    let (r, _) = rows(&store, &toya);
    assert_eq!(short(&r), [(false, "09:00".into(), 60, "Lavanta".into())]);
    assert!(
        store
            .save_timesheet_entry(
                None,
                &TimesheetEntry {
                    hours: 0.0,
                    ..manual
                }
            )
            .is_err()
    );
}

#[test]
fn legacy_rows_are_still_subtracted_by_hours() {
    let store = Store::open_in_memory().unwrap();
    project(&store, "toya", "Toya");
    work(&store, "Lavanta", 0, 60, Some("toya"));
    work(&store, "Rapor", 120, 150, Some("toya"));
    let toya = sheet("toya", &["toya"]);
    // Önceki sürümde onaylanıp aktarılmış bir saatlik satır (aralığı yok).
    let (r, _) = rows(&store, &toya);
    let old = TimesheetEntry {
        coverage: None,
        ..r[0].entry.clone()
    };
    store.insert_entry("eski", &old).unwrap();
    store
        .mark_timesheet_exported(&["eski".into()], Utc::now(), &toya.id, "")
        .unwrap();
    let (r, _) = rows(&store, &toya);
    assert_eq!(
        short(&r),
        [
            (true, "09:00".into(), 60, "Lavanta".into()),
            (false, "11:00".into(), 30, "Rapor".into())
        ]
    );
}

#[test]
fn single_timesheet_moves_to_its_company() {
    let store = Store::open_in_memory().unwrap();
    // Şablondan gelen birim projeleri silinmiş; iş "Toya" projesinde, birim satırda seçiliyor.
    project(&store, "toya", "Toya");
    project(&store, "kum", "tracky");
    project(&store, "sync", "Int.Work.Sync.");
    store.delete_tag("sync").unwrap();
    let aksu = Client {
        id: "aksu".into(),
        name: "AKSU".into(),
    };
    store.upsert_client(&aksu, 0).unwrap();
    store.set_project_client("toya", Some("aksu")).unwrap();
    store
        .save_setting(
            TIMESHEET_KEY,
            &serde_json::json!({
                "company": "Toya",
                "consultant": "Kaan",
                "filePath": "/tmp/sablon.xlsx",
                "sheetUrl": "https://script.google.com/macros/s/x/exec",
                "sheetLink": null,
                "sheetToken": "anahtar",
                "defaultParty": "AKSU",
                "projects": [
                    {"projectId": "sync", "division": "Int.Work.Sync.", "party": null},
                    {"projectId": "yok", "division": "Tulpara", "party": null}
                ],
                "meetingApps": ["us.zoom.xos"],
                "dayHours": 7.5
            }),
        )
        .unwrap();
    let row = |project: &str, division: &str| TimesheetEntry {
        date: day(),
        start: NaiveTime::from_hms_opt(10, 0, 0).unwrap(),
        hours: 1.0,
        actual_hours: Some(1.0),
        kind: EntryKind::Online,
        details: "Toplantı".into(),
        party: "AKSU".into(),
        project_id: project.into(),
        division: division.into(),
        coverage: None,
    };
    store
        .insert_entry("a", &row("sync", "Int.Work.Sync."))
        .unwrap();
    store.insert_entry("b", &row("kum-eski", "tracky")).unwrap();
    store.insert_entry("c", &row("toya", "Toya")).unwrap();
    store
        .mark_timesheet_exported(&["a".into(), "b".into()], Utc::now(), "", "")
        .unwrap();
    store
        .conn
        .execute("UPDATE timesheet_entries SET timesheet_id = NULL", [])
        .unwrap();

    store.migrate_timesheets().unwrap();
    let config = store.timesheet_config().unwrap();
    assert_eq!(
        (
            config.sheet_token.as_str(),
            config.day_hours,
            config.meeting_apps.len()
        ),
        ("anahtar", 7.5, 1)
    );
    let [toya] = &config.timesheets[..] else {
        panic!("tek çizelge: {config:?}");
    };
    assert_eq!(toya.id, first_timesheet_id());
    assert_eq!(
        (
            toya.company.as_str(),
            toya.consultant.as_str(),
            toya.sheet_url.is_some()
        ),
        ("Toya", "Kaan", true)
    );
    // Yalnızca Toya projesi; kişisel proje (tracky) girmez.
    let projects: Vec<&str> = toya
        .projects
        .iter()
        .map(|m| m.project_id.as_str())
        .collect();
    assert_eq!(projects, ["toya"]);
    assert_eq!(toya.divisions, ["Int.Work.Sync.", "Tulpara"]);
    let saved = store.timesheet_entries(day(), day()).unwrap();
    let by_id = |id: &str| saved.iter().find(|s| s.id == id).unwrap();
    // Silinmiş birim projesine dönmüş satır Toya'a bağlanır; birimi korunur.
    assert_eq!(
        (
            by_id("a").entry.project_id.as_str(),
            by_id("a").entry.division.as_str()
        ),
        ("toya", "Int.Work.Sync.")
    );
    assert_eq!(by_id("a").timesheet_id.as_deref(), Some(toya.id.as_str()));
    // Toya'a gitmiş başka projenin satırı orada görünmeye devam eder, projesi değişmez.
    assert_eq!(by_id("b").entry.project_id, "kum-eski");
    assert_eq!(by_id("b").timesheet_id.as_deref(), Some(toya.id.as_str()));
    assert_eq!(by_id("c").timesheet_id, None);

    // Bir kez çalışır.
    store.migrate_timesheets().unwrap();
    assert_eq!(store.timesheet_config().unwrap(), config);
}

#[test]
fn nothing_to_move_without_a_timesheet() {
    let store = Store::open_in_memory().unwrap();
    store.migrate_timesheets().unwrap();
    assert!(
        store
            .setting::<serde_json::Value>(TIMESHEET_KEY)
            .unwrap()
            .is_none()
    );
    store
        .save_setting(TIMESHEET_KEY, &serde_json::json!({ "dayHours": 6 }))
        .unwrap();
    store.migrate_timesheets().unwrap();
    let config = store.timesheet_config().unwrap();
    assert!(config.timesheets.is_empty());
    assert_eq!(config.day_hours, 6.0);
    assert!(!config.meeting_apps.is_empty());
}

#[test]
fn meeting_suggester_learns_from_assigned_series_and_skips_archived() {
    let store = Store::open_in_memory().unwrap();
    let tag = |id: &str, name: &str| crate::classify::Tag {
        id: id.into(),
        kind: TagKind::Project,
        name: name.into(),
        color: 1,
    };
    store.upsert_tag(&tag("p1", "Portal"), 0).unwrap();
    let series = |uid: &str, subject: &str| Meeting {
        uid: uid.into(),
        start: chrono::Utc::now(),
        end: chrono::Utc::now() + chrono::Duration::hours(1),
        subject: subject.into(),
        attendees: vec!["me@kum.dev".into(), "ali@acme.com".into()],
        ..Meeting::default()
    };
    // İç toplantı: kullanıcının kendi alan adı en sık geçen olur.
    let mut internal = series("c", "Ekip");
    internal.attendees.truncate(1);
    let all = [
        series("a", "Planlama"),
        series("b", "Retro"),
        internal,
        series("new", "Yeni konu"),
    ];
    store.assign_meeting("a", Some("p1")).unwrap();
    store.assign_meeting("b", Some("p1")).unwrap();
    let got = store
        .meeting_suggester(&all)
        .unwrap()
        .suggest(&all[3])
        .unwrap();
    assert_eq!(got.project_id, "p1");
    assert_eq!(got.reason, "katılımcılar @acme.com");
    // Arşivlenen proje önerilmez.
    store.archive_project("p1").unwrap();
    assert_eq!(
        store.meeting_suggester(&all).unwrap().suggest(&all[3]),
        None
    );
}

#[test]
fn meetings_follow_calls_and_skipped_ones_leave_their_time() {
    use crate::calls::Call;
    use crate::store::DEVICE_KEY_PREFIX;
    use crate::store::devices::DeviceInfo;

    let store = Store::open_in_memory().unwrap();
    project(&store, "toya", "Toya");
    project(&store, "tulpara", "Tulpara");
    let toya = sheet("toya", &["toya", "tulpara"]);
    let meeting = |uid: &str, subject: &str, from: i64, to: i64| Meeting {
        uid: uid.into(),
        start: t(from),
        end: t(to),
        subject: subject.into(),
        online: true,
        ..Meeting::default()
    };
    let meetings = [
        meeting("plan", "Haftalık plan", 0, 60),
        meeting("ux", "Checkout UX", 120, 180),
    ];
    store.assign_meeting("plan", Some("toya")).unwrap();
    store.assign_meeting("ux", Some("toya")).unwrap();
    // Planlama süresince görüşme yok, başka projede çalışıldı; UX görüşmesi yarım saat sürdü.
    work(&store, "Tulpara deck", -10, 60, Some("tulpara"));
    store
        .upsert_call(&Call {
            id: Uuid::new_v4(),
            app_id: "com.microsoft.teams2".into(),
            started_at: t(119),
            ended_at: t(150),
        })
        .unwrap();
    let rows = |store: &Store| {
        let ctx = store.timesheet_context().unwrap();
        let pieces = store
            .timesheet_pieces(&ctx, t(-540), t(900), &meetings)
            .unwrap();
        let d = store.timesheet_day(&ctx, &toya, day(), &pieces).unwrap();
        d.rows
            .into_iter()
            .map(|r| ((r.entry.worked() * 60.0).round() as i64, r.entry.details))
            .collect::<Vec<_>>()
    };
    // Bu bilgisayar görüşmeleri kaydetmiyordu: planlama davetteki gibi.
    store.register_device("Mac", "macos", "", "").unwrap();
    assert_eq!(
        rows(&store),
        [
            (10, "Tulpara deck".to_string()),
            (60, "Haftalık plan".to_string()),
            (30, "Checkout UX".to_string()),
        ]
    );
    // Kaydediyordu: planlamaya katılınmadı, süre Tulpara'a kalır.
    let key = format!("{DEVICE_KEY_PREFIX}{}", store.device_id());
    let mut info: DeviceInfo = store.setting(&key).unwrap().unwrap();
    info.calls_from = Some(t(-600));
    store.save_setting(&key, &info).unwrap();
    assert_eq!(
        rows(&store),
        [
            (70, "Tulpara deck".to_string()),
            (30, "Checkout UX".to_string()),
        ]
    );
    // "Katıldım" denince geri gelir.
    let plan = crate::attendance::key(&meetings[0]);
    store.answer_meeting(&plan, Some(true)).unwrap();
    assert_eq!(rows(&store)[1], (60, "Haftalık plan".to_string()));
    store.answer_meeting(&plan, None).unwrap();
    assert_eq!(rows(&store).len(), 2);
}

#[test]
fn work_saved_on_two_computers_is_marked_until_refreshed() {
    let store = Store::open_in_memory().unwrap();
    project(&store, "toya", "Toya");
    work(&store, "Lavanta", 0, 90, Some("toya"));
    let toya = sheet("toya", &["toya"]);
    let (r, _) = rows(&store, &toya);
    let id = store.save_timesheet_entry(None, &r[0].entry).unwrap();
    // Öteki bilgisayarda eşitlenmeden kaydedilen satır: aynı işin son yarım saati.
    let other = TimesheetEntry {
        start: NaiveTime::from_hms_opt(10, 0, 0).unwrap(),
        hours: 0.5,
        actual_hours: Some(0.5),
        coverage: Some(timesheet::to_coverage(&[(t(60), t(90))])),
        ..r[0].entry.clone()
    };
    store.insert_entry("zz-other", &other).unwrap();
    // Sonra gelen satırda tekrarlanan süre takipte değişmiş sayılır (gönderilmez).
    let (r, _) = rows(&store, &toya);
    let stale: Vec<_> = r.iter().map(|r| (r.id.clone().unwrap(), r.stale)).collect();
    assert_eq!(stale, [(id.clone(), None), ("zz-other".into(), Some(0.0))]);
    // Güncellenince o süre düşülür: işi kalmayan satır silinir.
    let ctx = store.timesheet_context().unwrap();
    let pieces = store.timesheet_pieces(&ctx, t(-540), t(900), &[]).unwrap();
    assert!(!store.refresh_timesheet_entry("zz-other", &pieces).unwrap());
    let (r, _) = rows(&store, &toya);
    assert_eq!(short(&r), [(true, "09:00".into(), 90, "Lavanta".into())]);
    assert_eq!(r[0].stale, None);
}

/// Bloklar `min` dakikada seçerek gönderilmeye başlandı: ondan önce başlayan bloklar gönderilmiş
/// sayılır.
fn opt_in_at(store: &Store, min: i64) {
    store.set_selective_since(t(min)).unwrap();
}

fn send(store: &Store, from: i64, to: i64, project: Option<&str>) {
    store
        .send_block((t(from), t(to)), project, &[t(-540), t(900)], &[])
        .unwrap();
}

fn remove(store: &Store, from: i64, to: i64, project: Option<&str>) -> Unsent {
    store
        .remove_block((t(from), t(to)), project, &[t(-540), t(900)], &[])
        .unwrap()
}

#[test]
fn only_sent_blocks_become_rows_and_rows_follow_their_block() {
    let store = Store::open_in_memory().unwrap();
    project(&store, "toya", "Toya");
    opt_in_at(&store, -60);
    work(&store, "Lavanta", 0, 60, Some("toya"));
    work(&store, "Rapor", 180, 240, Some("toya"));
    let toya = sheet("toya", &["toya"]);
    // Gönderilmeyen blok satır olmaz.
    assert!(rows(&store, &toya).0.is_empty());

    // Gönderilen blok satır olur; öteki gönderilmedikçe gelmez.
    send(&store, 0, 60, Some("toya"));
    assert_eq!(
        short(&rows(&store, &toya).0),
        [(false, "09:00".into(), 60, "Lavanta".into())]
    );

    // Blok uzayınca (ya da içine iş atanınca) satırı da uzar.
    work(&store, "Lavanta", 60, 90, Some("toya"));
    assert_eq!(
        short(&rows(&store, &toya).0),
        [(false, "09:00".into(), 90, "Lavanta".into())]
    );

    // Kısaltılan bloğun kesilen kısmı ayrı blok olur ve gönderilmemiş sayılır.
    store
        .resize_block(t(0), t(90), t(0), t(45), "Toya", None, Some("toya"))
        .unwrap();
    assert_eq!(
        short(&rows(&store, &toya).0),
        [(false, "09:00".into(), 45, "Lavanta".into())]
    );

    // Çizelgeden çıkan bloğun satırı gider.
    assert_eq!(remove(&store, 0, 45, Some("toya")), Unsent::default());
    assert!(rows(&store, &toya).0.is_empty());
}

#[test]
fn blocks_before_opting_in_stay_in_the_timesheet() {
    let store = Store::open_in_memory().unwrap();
    project(&store, "toya", "Toya");
    work(&store, "Lavanta", 0, 60, Some("toya"));
    work(&store, "Rapor", 180, 240, Some("toya"));
    let toya = sheet("toya", &["toya"]);
    opt_in_at(&store, 120);
    assert_eq!(
        short(&rows(&store, &toya).0),
        [(false, "09:00".into(), 60, "Lavanta".into())]
    );
    // Bilgisayarlar farklı zamanlarda güncellenir: en erken geçen geçerli.
    store
        .conn
        .execute(
            "INSERT INTO timesheet_marks (id, kind, started_at, ended_at, updated_at)
             VALUES ('since:other', 'since', ?1, ?1, ?1)",
            [ms(t(-60))],
        )
        .unwrap();
    assert!(rows(&store, &toya).0.is_empty());
}

#[test]
fn meetings_enter_without_sending_and_a_sent_block_comes_first() {
    let store = Store::open_in_memory().unwrap();
    project(&store, "toya", "Toya");
    opt_in_at(&store, -60);
    work(&store, "Lavanta", 0, 90, Some("toya"));
    let toya = sheet("toya", &["toya"]);
    let meetings = [Meeting {
        uid: "plan".into(),
        start: t(60),
        end: t(120),
        subject: "Haftalık plan".into(),
        online: true,
        ..Meeting::default()
    }];
    store.assign_meeting("plan", Some("toya")).unwrap();
    let ctx = store.timesheet_context().unwrap();
    let day_rows = || {
        let pieces = store
            .timesheet_pieces(&ctx, t(-540), t(900), &meetings)
            .unwrap();
        short(
            &store
                .timesheet_day(&ctx, &toya, day(), &pieces)
                .unwrap()
                .rows,
        )
    };
    assert_eq!(
        day_rows(),
        [(false, "10:00".into(), 60, "Haftalık plan".into())]
    );
    // Bilerek gönderilen blok tek satırdır: içine düşen toplantı süresi bloğun, toplantının
    // yalnızca dışında kalan kısmı toplantının satırı.
    send(&store, 0, 90, Some("toya"));
    assert_eq!(
        day_rows(),
        [
            (false, "09:00".into(), 90, "Lavanta".into()),
            (false, "10:30".into(), 30, "Haftalık plan".into())
        ]
    );
    // Çizelgeden çıkan bloğun yerinde toplantı yeniden bütün.
    remove(&store, 0, 90, Some("toya"));
    assert_eq!(
        day_rows(),
        [(false, "10:00".into(), 60, "Haftalık plan".into())]
    );
}

#[test]
fn a_sent_block_takes_the_name_of_an_attended_meeting() {
    let store = Store::open_in_memory().unwrap();
    project(&store, "toya", "Toya");
    opt_in_at(&store, -60);
    work(&store, "Lavanta", 0, 90, Some("toya"));
    let toya = sheet("toya", &["toya"]);
    // Projesi olmayan toplantı: çizelgeye kendisi girmez, saatindeki bloğa adını verir.
    let meetings = [Meeting {
        uid: "musteri".into(),
        start: t(10),
        end: t(70),
        subject: "Müşteri görüşmesi".into(),
        online: true,
        ..Meeting::default()
    }];
    let ctx = store.timesheet_context().unwrap();
    let day_rows = || {
        let pieces = store
            .timesheet_pieces(&ctx, t(-540), t(900), &meetings)
            .unwrap();
        short(
            &store
                .timesheet_day(&ctx, &toya, day(), &pieces)
                .unwrap()
                .rows,
        )
    };
    send(&store, 0, 90, Some("toya"));
    assert_eq!(
        day_rows(),
        [(false, "09:00".into(), 90, "Müşteri görüşmesi".into())]
    );
    // Katılınmayan toplantı ad vermez.
    store
        .answer_meeting(&crate::attendance::key(&meetings[0]), Some(false))
        .unwrap();
    assert_eq!(day_rows(), [(false, "09:00".into(), 90, "Lavanta".into())]);
}

#[test]
fn sending_again_brings_back_a_deleted_row() {
    let store = Store::open_in_memory().unwrap();
    project(&store, "toya", "Toya");
    opt_in_at(&store, -60);
    work(&store, "Lavanta", 0, 60, Some("toya"));
    let toya = sheet("toya", &["toya"]);
    send(&store, 0, 60, Some("toya"));
    let (r, _) = rows(&store, &toya);
    store.dismiss_timesheet_entry(None, &r[0].entry).unwrap();
    assert_eq!(rows(&store, &toya).1, 1);
    remove(&store, 0, 60, Some("toya"));
    send(&store, 0, 60, Some("toya"));
    assert_eq!(
        short(&rows(&store, &toya).0),
        [(false, "09:00".into(), 60, "Lavanta".into())]
    );
}

#[test]
fn report_blocks_tell_whether_they_were_sent() {
    let store = Store::open_in_memory().unwrap();
    project(&store, "toya", "Toya");
    project(&store, "kum", "Kum");
    opt_in_at(&store, -60);
    work(&store, "Lavanta", 0, 60, Some("toya"));
    work(&store, "Kum", 120, 180, Some("kum"));
    work(&store, "Rapor", 240, 300, Some("toya"));
    store
        .save_timesheet_config(&TimesheetConfig {
            timesheets: vec![sheet("toya", &["toya"])],
            ..Default::default()
        })
        .unwrap();
    send(&store, 0, 60, Some("toya"));
    let report = store.report(t(-540), t(900), &[t(-540)], true).unwrap();
    let sent: Vec<_> = report
        .work
        .blocks
        .iter()
        .map(|b| (b.project_id.as_deref(), b.sent))
        .collect();
    // Çizelgeye bağlı olmayan projenin bloğunda bilgi yok.
    assert_eq!(
        sent,
        [
            (Some("toya"), Some(true)),
            (Some("kum"), None),
            (Some("toya"), Some(false))
        ]
    );
}

#[test]
fn removing_a_block_hides_its_rows_and_undo_brings_them_back() {
    let store = Store::open_in_memory().unwrap();
    project(&store, "toya", "Toya");
    work(&store, "Lavanta", 0, 60, Some("toya"));
    work(&store, "Rapor", 90, 150, Some("toya"));
    let toya = sheet("toya", &["toya"]);
    store
        .save_timesheet_config(&TimesheetConfig {
            timesheets: vec![toya.clone()],
            ..Default::default()
        })
        .unwrap();
    // Seçerek göndermeden önceki blok: satırı canlı. Düzenlenen satır da kaydedilir.
    opt_in_at(&store, 180);
    let (r, _) = rows(&store, &toya);
    assert_eq!(r.len(), 2);
    store
        .save_timesheet_entry(
            None,
            &TimesheetEntry {
                details: "Rapor yazımı".into(),
                ..r[1].entry.clone()
            },
        )
        .unwrap();
    // Çıkarılan blokların satırları gider: canlı satır gönderilmemiş sayıldığı için, düzenlenen
    // satır gizlenerek.
    let gone = remove(&store, 0, 150, Some("toya"));
    assert_eq!(gone.hidden.len(), 1);
    assert_eq!(rows(&store, &toya), (Vec::new(), 1));
    let report = store.report(t(-540), t(900), &[t(-540)], true).unwrap();
    assert!(report.work.blocks.iter().all(|b| b.sent == Some(false)));
    // Geri alınca aynen geri gelir.
    store.restore_block((t(0), t(150)), &gone.hidden).unwrap();
    assert_eq!(
        short(&rows(&store, &toya).0),
        [
            (false, "09:00".into(), 60, "Lavanta".into()),
            (true, "10:30".into(), 60, "Rapor yazımı".into())
        ]
    );
}

/// Gün planı günü (1 Kasım 2026 sonrası): satırlar yalnızca onaylı plan bloklarıdır.
#[test]
fn plan_days_take_rows_only_from_confirmed_blocks() {
    use crate::store::PlanBlock;
    let store = Store::open_in_memory().unwrap();
    project(&store, "toya", "Toya");
    project(&store, "tru", "Tulpara");
    let date = NaiveDate::from_ymd_opt(2026, 11, 10).unwrap();
    let n = |min: i64| {
        Local
            .with_ymd_and_hms(2026, 11, 10, 9, 0, 0)
            .unwrap()
            .with_timezone(&Utc)
            + Duration::minutes(min)
    };
    // Ham kayıt bütün sabahı Toya'a yazıyor (kural 9: plan ham kayda dokunmaz).
    let session = Session {
        id: Uuid::new_v4(),
        app_id: "com.figma.Desktop".into(),
        app_name: "Figma".into(),
        title: "Tulpara Onboarding UI/UX".into(),
        url: None,
        domain: None,
        started_at: n(0),
        ended_at: n(240),
        category_id: None,
        project_id: Some("toya".into()),
        block_from: None,
        passive: false,
    };
    store.upsert_session(&session).unwrap();
    store
        .set_project_between(n(0), n(240), Some("toya"))
        .unwrap();
    let block = |a: i64, b: i64, p: Option<&str>, note: &str| PlanBlock {
        id: String::new(),
        start: n(a),
        end: n(b),
        project_id: p.map(str::to_string),
        note: note.into(),
    };
    let (from, to) = (n(-540), n(900));
    store
        .replace_plan(
            from,
            to,
            &[
                // Bitişik iki Tulpara bloğu: iki satır (kural 6).
                block(0, 60, Some("tru"), "Onboarding akışı"),
                block(60, 120, Some("tru"), ""),
                // Projesiz blok satır olmaz (V4).
                block(120, 180, None, "Mola"),
            ],
        )
        .unwrap();
    // Onaylanmamış takvim toplantısı satır olmaz (kural 1).
    let meeting = Meeting {
        uid: "m".into(),
        start: n(200),
        end: n(230),
        subject: "Haftalık".into(),
        online: true,
        ..Meeting::default()
    };
    store.assign_meeting("m", Some("tru")).unwrap();
    let ctx = store.timesheet_context().unwrap();
    let pieces = store.timesheet_pieces(&ctx, from, to, &[meeting]).unwrap();
    let tru = sheet("tru", &["tru"]);
    let rows = store.timesheet_day(&ctx, &tru, date, &pieces).unwrap().rows;
    assert_eq!(
        short(&rows),
        [
            (false, "09:00".into(), 60, "Onboarding akışı".into()),
            (false, "10:00".into(), 60, "Tulpara Onboarding UI/UX".into()),
        ]
    );
    // Ham kayıt Toya dese de Toya'un çizelgesine plan dışında satır gitmez.
    let toya = sheet("toya", &["toya"]);
    assert!(
        store
            .timesheet_day(&ctx, &toya, date, &pieces)
            .unwrap()
            .rows
            .is_empty()
    );
    // Plan ham kayda yazmadı.
    let raw = store.sessions_between(n(0), n(240)).unwrap();
    assert_eq!(raw[0].project_id.as_deref(), Some("toya"));
    // Ham kaydın blokları "gönderilmedi" diye çizelge sütununa düşmez: çizelge plandan gelir.
    store
        .save_timesheet_config(&TimesheetConfig {
            timesheets: vec![toya, tru],
            ..Default::default()
        })
        .unwrap();
    let report = store.report(from, to, &[from], true).unwrap();
    assert!(!report.work.blocks.is_empty());
    assert!(report.work.blocks.iter().all(|b| b.sent.is_none()));
}

#[test]
fn reset_day_reproposes_division_and_party_from_history_and_attendees() {
    let store = Store::open_in_memory().unwrap();
    project(&store, "tru", "Tulpara");
    store
        .save_setting(
            "calendar_sources",
            &serde_json::json!([{
                "url": "https://outlook.office365.com/owa/calendar/x/calendar.ics",
                "email": "ksoylu@aksu.com.tr",
                "onlyAccepted": true
            }]),
        )
        .unwrap();
    let toya_sheet = Timesheet {
        id: "toya".into(),
        company: "Toya".into(),
        consultant: "Kaan".into(),
        default_party: "AKSU".into(),
        projects: vec![ProjectMapping {
            project_id: "tru".into(),
            division: String::new(),
            party: None,
            default_details: None,
        }],
        divisions: vec!["Tulpara".into(), "Int.Work.Sync.".into()],
        parties: vec!["AKSU".into(), "Toya".into()],
        ..Timesheet::default()
    };
    store
        .save_timesheet_config(&TimesheetConfig {
            timesheets: vec![toya_sheet.clone()],
            ..Default::default()
        })
        .unwrap();

    // Geçmiş haftalarda Fri Plan check → Int.Work.Sync. olarak aktarılmış.
    for d in ["2026-11-16", "2026-11-23", "2026-11-30"] {
        let id = format!("hist-{d}");
        store
            .insert_entry(
                &id,
                &TimesheetEntry {
                    date: NaiveDate::parse_from_str(d, "%Y-%m-%d").unwrap(),
                    start: NaiveTime::from_hms_opt(15, 0, 0).unwrap(),
                    hours: 1.0,
                    actual_hours: Some(1.0),
                    kind: EntryKind::Online,
                    details: "Fri Plan check & Weekly delivery plan".into(),
                    party: "AKSU".into(),
                    project_id: "tru".into(),
                    division: "Int.Work.Sync.".into(),
                    coverage: None,
                },
            )
            .unwrap();
        store
            .mark_timesheet_exported(&[id], Utc::now(), "toya", "Kaan")
            .unwrap();
    }

    // Plan günü: 21 Aralık 2026.
    let n = |min: i64| {
        chrono::TimeZone::with_ymd_and_hms(&Utc, 2026, 12, 21, 9, 0, 0).unwrap()
            + Duration::minutes(min)
    };
    let date = n(0).with_timezone(&chrono::Local).date_naive();
    let (from, to) = (n(-540), n(900));
    store
        .replace_plan(
            from,
            to,
            &[
                crate::store::PlanBlock {
                    id: "b1".into(),
                    start: n(0),
                    end: n(120),
                    project_id: Some("tru".into()),
                    note: "Tulpara Checkout UI/UX".into(),
                },
                crate::store::PlanBlock {
                    id: "b2".into(),
                    start: n(390),
                    end: n(420),
                    project_id: Some("tru".into()),
                    note: "SD App // Dosya Kasa".into(),
                },
                crate::store::PlanBlock {
                    id: "b3".into(),
                    start: n(420),
                    end: n(480),
                    project_id: Some("tru".into()),
                    note: "Fri Plan check & Weekly delivery plan".into(),
                },
            ],
        )
        .unwrap();

    // Önceden eski mantıkla AKSU / Tulpara olarak kaydedilmiş satırlar var; Sıfırla ile silinir.
    store
        .insert_entry(
            "stale-fri",
            &TimesheetEntry {
                date,
                start: n(420).with_timezone(&chrono::Local).time(),
                hours: 1.0,
                actual_hours: Some(1.0),
                kind: EntryKind::Online,
                details: "Fri Plan check & Weekly delivery plan".into(),
                party: "AKSU".into(),
                project_id: "tru".into(),
                division: "Tulpara".into(),
                coverage: Some(timesheet::to_coverage(&[(n(420), n(480))])),
            },
        )
        .unwrap();
    assert_eq!(store.reset_timesheet_day(&toya_sheet, date).unwrap(), 1);

    let meetings = [
        Meeting {
            uid: "m-dk".into(),
            start: n(390),
            end: n(420),
            subject: "SD App // Dosya Kasa".into(),
            online: true,
            attendees: vec!["ksoylu@aksu.com.tr".into(), "katilimci@toya.com.tr".into()],
            ..Meeting::default()
        },
        Meeting {
            uid: "m-fri".into(),
            start: n(420),
            end: n(480),
            subject: "Fri Plan check & Weekly delivery plan".into(),
            online: true,
            ..Meeting::default()
        },
    ];

    let ctx = store.timesheet_context().unwrap();
    let pieces = store.timesheet_pieces(&ctx, from, to, &meetings).unwrap();
    let rows = store
        .timesheet_day(&ctx, &toya_sheet, date, &pieces)
        .unwrap()
        .rows;
    let got: Vec<_> = rows
        .iter()
        .map(|r| {
            (
                r.entry.kind,
                r.entry.details.as_str(),
                r.entry.party.as_str(),
                r.entry.division.as_str(),
            )
        })
        .collect();
    assert_eq!(
        got,
        [
            (
                EntryKind::Working,
                "Tulpara Checkout UI/UX",
                "AKSU",
                "Tulpara"
            ),
            (
                EntryKind::Online,
                "SD App // Dosya Kasa",
                "Toya",
                "Tulpara"
            ),
            (
                EntryKind::Online,
                "Fri Plan check & Weekly delivery plan",
                "AKSU",
                "Int.Work.Sync."
            ),
        ]
    );
}
