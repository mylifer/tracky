import { describe, expect, it } from "vitest";
import type { MicroProject, PlanBlock } from "../api";
import { buildModel, relabel } from "./learn";
import {
  aggregateMicroProjects,
  analyzeMicroProjects,
  applyAllSmartRecommendations,
  applyExistingMerge,
  buildMicroSeries,
  findUnassignedBlocksToAutoRoute,
  matchMicroProject,
  mergeSuggestionsIntoExisting,
  mergeSuggestionsIntoNew,
  planAutoMicroMaintenance,
  routeWindowByMicroProjects,
  suggestMicroProjects,
} from "./microProjects";

const MICRO: MicroProject[] = [
  { id: "m1", name: "Pitchdeck", keywords: ["sunum", "deck"], color: 1 },
  { id: "m2", name: "SD App", keywords: ["sd"], color: 2 },
  { id: "m3", name: "Trumore Charging", keywords: ["charging", "şarj"], color: 3 },
];

function blk(id: string, startIso: string, endIso: string, note: string, projectId = "trumore"): PlanBlock {
  return { id, start: startIso, end: endIso, projectId, note };
}

describe("microProjects", () => {
  it("matches Turkish-folded keywords and prefers longest match", () => {
    expect(matchMicroProject("SD App ana ekran revizyonu", MICRO)?.id).toBe("m2");
    expect(matchMicroProject("Şarj istasyonu akışı", MICRO)?.id).toBe("m3");
    expect(matchMicroProject("Yatırımcı Pitchdeck güncelleme", MICRO)?.id).toBe("m1");
    // 2-char keyword "sd" requires word boundary (should not match "usd")
    expect(matchMicroProject("USD fatura kontrolü", MICRO)).toBeNull();
  });

  it("aggregates current and previous period blocks per micro-project", () => {
    const cur = [
      blk("1", "2026-12-08T09:00:00Z", "2026-12-08T10:30:00Z", "SD App - Ana ekran"),
      blk("2", "2026-12-08T11:00:00Z", "2026-12-08T12:00:00Z", "Pitchdeck slaytları"),
      blk("3", "2026-12-08T14:00:00Z", "2026-12-08T14:30:00Z", "Genel toplantı"),
      blk("4", "2026-12-08T15:00:00Z", "2026-12-08T16:00:00Z", "SD App", "other-proj"),
    ];
    const prev = [blk("p1", "2026-12-01T09:00:00Z", "2026-12-01T10:00:00Z", "SD App")];
    const rep = aggregateMicroProjects(
      cur,
      prev,
      "trumore",
      MICRO,
      Date.parse("2026-12-07T00:00:00Z"),
      Date.parse("2026-12-14T00:00:00Z"),
      Date.parse("2026-11-30T00:00:00Z"),
      Date.parse("2026-12-07T00:00:00Z"),
    );
    expect(rep.totalSeconds).toBe(3 * 3600);
    expect(rep.rows[0]).toMatchObject({ micro: { id: "m2" }, seconds: 5400, prevSeconds: 3600 });
    expect(rep.rows[1]).toMatchObject({ micro: { id: "m1" }, seconds: 3600, prevSeconds: 0 });
    expect(rep.other.seconds).toBe(1800);
  });

  it("suggests recurring micro-projects from unmatched time block notes and strips UI/UX suffixes", () => {
    const blocks = [
      blk("1", "2026-12-08T09:00:00Z", "2026-12-08T10:00:00Z", "Trumore Charging UI/UX"),
      blk("2", "2026-12-08T10:00:00Z", "2026-12-08T11:00:00Z", "Trumore Charging: ödeme"),
      blk("3", "2026-12-08T11:00:00Z", "2026-12-08T12:15:00Z", "Pitchdeck"),
      blk("4", "2026-12-08T12:00:00Z", "2026-12-08T13:00:00Z", "Toplantı"),
    ];
    const suggestions = suggestMicroProjects(blocks, "trumore", []);
    expect(suggestions.map((s) => s.name)).toEqual(["Trumore Charging", "Pitchdeck"]);
    expect(suggestions[0]).toMatchObject({ seconds: 7200, blockCount: 2 });
  });

  it("includes timesheet entries on days without plan blocks without double counting", () => {
    const cur = [blk("1", "2026-12-08T09:00:00Z", "2026-12-08T10:00:00Z", "SD App")];
    const ts = [
      // Aynı gün (2026-12-08): plan bloğu zaten var -> çift sayılmamalı
      {
        date: "2026-12-08",
        start: "09:00",
        hours: 1,
        kind: "Online" as const,
        details: "SD App",
        party: "",
        projectId: "trumore",
        division: "",
      },
      // Önceki gün (2026-10-15): plan bloğu yok -> dahil edilmeli
      {
        date: "2026-10-15",
        start: "10:00",
        hours: 2,
        kind: "Online" as const,
        details: "Trumore Charging UI/UX",
        party: "",
        projectId: "trumore",
        division: "",
      },
    ];
    const rep = aggregateMicroProjects(
      cur,
      [],
      "trumore",
      MICRO,
      Date.parse("2026-10-01T00:00:00Z"),
      Date.parse("2026-12-15T00:00:00Z"),
      Date.parse("2026-07-01T00:00:00Z"),
      Date.parse("2026-10-01T00:00:00Z"),
      ts,
      [],
    );
    expect(rep.totalSeconds).toBe(3 * 3600);
    expect(rep.rows.find((r) => r.micro.id === "m3")?.seconds).toBe(2 * 3600);
    expect(rep.rows.find((r) => r.micro.id === "m2")?.seconds).toBe(1 * 3600);
  });

  it("builds weekly and monthly series including the current active week and month", () => {
    const now = new Date(2026, 11, 10); // 10 Aralık 2026 Perşembe (hafta başı: 7 Aralık)
    const blocks = [
      // Güncel hafta (7–13 Ara)
      blk(
        "1",
        new Date(2026, 11, 10, 9, 0).toISOString(),
        new Date(2026, 11, 10, 11, 0).toISOString(),
        "SD App ana ekran",
      ),
      // Önceki hafta (30 Kas–6 Ara)
      blk("2", new Date(2026, 11, 2, 10, 0).toISOString(), new Date(2026, 11, 2, 11, 30).toISOString(), "Pitchdeck"),
      // Önceki ay (Kasım)
      blk(
        "3",
        new Date(2026, 10, 18, 14, 0).toISOString(),
        new Date(2026, 10, 18, 16, 0).toISOString(),
        "Trumore Charging",
      ),
    ];

    const weekly = buildMicroSeries(blocks, [], "trumore", MICRO, "week", 4, now);
    expect(weekly.buckets).toHaveLength(4);
    expect(weekly.buckets[3].current).toBe(true);
    expect(weekly.buckets[3].key).toBe("2026-12-07");
    expect(weekly.currentTotal).toBe(2 * 3600);
    expect(weekly.previousTotal).toBe(5400);
    expect(weekly.rows[0]).toMatchObject({ id: "m2", current: 2 * 3600, total: 2 * 3600 });

    const monthly = buildMicroSeries(blocks, [], "trumore", MICRO, "month", 3, now);
    expect(monthly.buckets).toHaveLength(3);
    expect(monthly.buckets[2].current).toBe(true);
    expect(monthly.buckets[2].key).toBe("2026-12");
    expect(monthly.currentTotal).toBe(2 * 3600 + 5400);
    expect(monthly.previousTotal).toBe(2 * 3600);

    // Geçen ay görünümü (partial = false): son dilim Kasım olur, güncel etiketlenmez
    const lastMonth = buildMicroSeries(
      blocks,
      [],
      "trumore",
      MICRO,
      "month",
      3,
      new Date(2026, 10, 1),
      "Trumore",
      false,
    );
    expect(lastMonth.buckets[2].key).toBe("2026-11");
    expect(lastMonth.buckets[2].current).toBe(false);
    expect(lastMonth.buckets[2].tipLabel).not.toContain("Bu ay");
    expect(lastMonth.currentTotal).toBe(2 * 3600);
  });

  it("merges multiple suggestions into a new or existing micro-project without duplicate keywords", () => {
    const selected = [
      { name: "SD App", keywords: ["sd"], seconds: 7200, blockCount: 4 },
      { name: "Smart Device", keywords: ["sd app"], seconds: 3600, blockCount: 2 },
      { name: "SD Ana Ekran", keywords: [], seconds: 1800, blockCount: 1 },
    ];
    const mergedNew = mergeSuggestionsIntoNew(selected, "SD App", 2, "merged-1");
    expect(mergedNew).toEqual({
      id: "merged-1",
      name: "SD App",
      keywords: ["Smart Device", "SD Ana Ekran", "sd"],
      color: 2,
      budgetHours: null,
    });
    expect(matchMicroProject("Smart Device toplantı", [mergedNew])?.id).toBe("merged-1");

    const updated = mergeSuggestionsIntoExisting(MICRO, "m2", [selected[1], selected[2]]);
    const sd = updated.find((m) => m.id === "m2")!;
    expect(sd.keywords).toEqual(["sd", "Smart Device", "SD Ana Ekran"]);
  });

  it("smartly matches acronyms, parent-stripped cores, compact spacing, typos, and Turkish suffixes", () => {
    const existing: MicroProject[] = [
      { id: "c1", name: "Trumore Charging", keywords: [], color: 1 },
      { id: "c2", name: "Smart Device App", keywords: [], color: 2 },
      { id: "c3", name: "Trumore Onboarding", keywords: [], color: 3 },
      { id: "c4", name: "Trumore Pitchdeck", keywords: [], color: 4 },
      { id: "c5", name: "Driver Experience", keywords: [], color: 5 },
    ];
    // Kısaltma eşleşmesi ("SD App" -> "Smart Device App", "DX" -> "Driver Experience")
    expect(matchMicroProject("SD App Subpages Uı/UX", existing, "Trumore")?.id).toBe("c2");
    expect(matchMicroProject("Togg.com.tr SD App Page UI/UX", existing, "Trumore")?.id).toBe("c2");
    expect(matchMicroProject("SD APP Ana Ekran // UX Gösterimi", existing, "Trumore")?.id).toBe("c2");
    expect(matchMicroProject("SD App Subpages Onboarding", existing, "Trumore")?.id).toBe("c2");
    expect(matchMicroProject("DX Paid Features UI/UX", existing, "Trumore")?.id).toBe("c5");
    // Ana proje öneki temizleme ("Trumore Onboarding" <-> "Onboarding UI/UX", "Trumore Charging" <-> "Charging Faz 1")
    expect(matchMicroProject("Onboarding UI/UX", existing, "Trumore")?.id).toBe("c3");
    expect(matchMicroProject("Charging Faz 1", existing, "Trumore")?.id).toBe("c1");
    // Boşluk/tire duyarsız ("Pitch Deck" <-> "Pitchdeck")
    expect(matchMicroProject("UEP Pitch Deck Design", existing, "Trumore")?.id).toBe("c4");
    expect(matchMicroProject("Trumore UEP // Pitch Deck Review", existing, "Trumore")?.id).toBe("c4");
    // Yazım hatası ve Türkçe ek toleransı
    expect(matchMicroProject("Yatırımcı Pitchdek güncelleme", existing, "Trumore")?.id).toBe("c4");
    expect(matchMicroProject("Pitchdeck'i revize et", existing, "Trumore")?.id).toBe("c4");
    // Kısa kısaltmalar sözcük sınırı olmadan sahte eşleşmemeli
    expect(matchMicroProject("USD fatura kontrolü", existing, "Trumore")).toBeNull();
  });

  it("auto-clusters similar unmatched notes, filters ceremony noise, and detects co-occurring absorptions", () => {
    const existing: MicroProject[] = [{ id: "p1", name: "Trumore Pitchdeck", keywords: ["Pitchdeck"], color: 1 }];
    const blocks: PlanBlock[] = [
      // "UEP" geçmişte Trumore Pitchdeck ile birlikte geçiyor -> co-occurrence öğrenmeli
      blk("1", "2026-12-01T09:00:00Z", "2026-12-01T11:00:00Z", "Trumore UEP Pitchdeck Design"),
      blk("2", "2026-12-02T09:00:00Z", "2026-12-02T11:00:00Z", "UEP Pitch Deck Design"),
      blk("3", "2026-12-03T09:00:00Z", "2026-12-03T11:00:00Z", "Pitchdeck // UEP PRODUCT SESSION"),
      // Eşleşmeyen "Trumore UEP" bloğu -> Trumore Pitchdeck'e katılmalı
      blk("4", "2026-12-04T09:00:00Z", "2026-12-04T11:00:00Z", "Trumore UEP"),
      // Benzer yeni başlıklar tek kümede birleşmeli ("Smart Device App" + "SD App Subpages Uı/UX")
      blk("5", "2026-12-05T09:00:00Z", "2026-12-05T11:00:00Z", "Smart Device App UI/UX"),
      blk("6", "2026-12-05T11:00:00Z", "2026-12-05T12:00:00Z", "SD App Subpages Uı/UX"),
      // Rutin toplantı ve tarayıcı sekme gürültüsü elenmeli
      blk("7", "2026-12-06T09:00:00Z", "2026-12-06T11:00:00Z", "Fri Plan check & Weekly delivery plan"),
      blk("8", "2026-12-06T11:00:00Z", "2026-12-06T12:00:00Z", "1:1 - KB"),
      blk("9", "2026-12-06T12:00:00Z", "2026-12-06T13:10:00Z", "H3600P V9 — Kaan"),
      // Projesiz onaylı blok Trumore Pitchdeck ile eşleşiyor -> unassignedTransfers'ta çıkmalı
      {
        id: "u1",
        start: "2026-12-08T10:00:00Z",
        end: "2026-12-08T11:30:00Z",
        projectId: null,
        note: "Trumore Pitch Deck revizyonu",
      },
    ];

    const analysis = analyzeMicroProjects(blocks, "trumore", existing, [], "Trumore");
    // Co-occurrence tespiti: Trumore UEP -> Trumore Pitchdeck
    expect(analysis.absorbSuggestions).toHaveLength(1);
    expect(analysis.absorbSuggestions[0]).toMatchObject({
      targetId: "p1",
      targetName: "Trumore Pitchdeck",
      keywordsToAdd: ["UEP"],
    });
    // Yeni küme: Smart Device App + SD App tek kümede otomatik birleşti; gürültü elendi
    expect(analysis.newClusters).toHaveLength(1);
    expect(analysis.newClusters[0]).toMatchObject({
      name: "Smart Device App",
      seconds: 3 * 3600,
      blockCount: 2,
      mergedLabels: ["Smart Device App", "SD App"],
    });
    // Projesiz blok aktarımı tespit edildi
    expect(analysis.unassignedTransfers).toHaveLength(1);
    expect(analysis.unassignedTransfers[0]).toMatchObject({
      blockId: "u1",
      matchedMicroId: "p1",
      matchedMicroName: "Trumore Pitchdeck",
    });
  });

  it("detects overlapping existing micro-projects and applies all smart recommendations in one pass", () => {
    const messyExisting: MicroProject[] = [
      { id: "e1", name: "Trumore Charging", keywords: [], color: 1 },
      { id: "e2", name: "Charging", keywords: ["şarj"], color: 2 },
      { id: "e3", name: "Smart Device App", keywords: [], color: 3 },
      { id: "e4", name: "SD App", keywords: ["ana ekran"], color: 4 },
    ];
    const blocks = [
      blk("1", "2026-12-08T09:00:00Z", "2026-12-08T12:00:00Z", "Trumore Charging UI/UX"),
      blk("2", "2026-12-08T13:00:00Z", "2026-12-08T15:00:00Z", "Smart Device App UI/UX"),
      blk("3", "2026-12-08T15:00:00Z", "2026-12-08T16:30:00Z", "Saving Calculator UI/UX"),
    ];

    const analysis = analyzeMicroProjects(blocks, "trumore", messyExisting, [], "Trumore");
    expect(analysis.existingMerges).toHaveLength(2);

    const mergedOnce = applyExistingMerge(messyExisting, analysis.existingMerges[0]);
    expect(mergedOnce).toHaveLength(3);

    let seq = 0;
    const applied = applyAllSmartRecommendations(
      messyExisting,
      analysis,
      () => 5,
      () => `new-${++seq}`,
    );
    expect(applied.map((m) => m.name)).toEqual(["Trumore Charging", "Smart Device App", "Saving Calculator"]);
    expect(applied[0].keywords).toEqual(expect.arrayContaining(["Charging", "şarj"]));
    expect(applied[1].keywords).toEqual(expect.arrayContaining(["SD App", "ana ekran"]));
  });

  it("routes new windows to parent projects and clean micro-project labels via relabel fallback", () => {
    const allMicro: Record<string, MicroProject[]> = {
      trumore: [
        { id: "m1", name: "Trumore Charging", keywords: ["Charging"], color: 1 },
        { id: "m2", name: "Smart Device App", keywords: [], color: 2 },
      ],
    };
    const projectNames = new Map([["trumore", "Trumore"]]);

    expect(routeWindowByMicroProjects("Figma — SD App Subpages v3", allMicro, projectNames)).toEqual({
      projectId: "trumore",
      microName: "Smart Device App",
    });
    expect(routeWindowByMicroProjects("Trumore Charging Payment Flow", allMicro, projectNames)).toEqual({
      projectId: "trumore",
      microName: "Trumore Charging",
    });
    expect(routeWindowByMicroProjects("Random news article", allMicro, projectNames)).toBeNull();

    const emptyModel = buildModel([]);
    const { windows, guessed, names } = relabel(
      emptyModel,
      [
        {
          start: "2026-12-10T09:00:00Z",
          end: "2026-12-10T10:00:00Z",
          appId: "com.figma.Desktop",
          appName: "Figma",
          title: "SD App Subpages v3 – Figma",
          categoryId: null,
          projectId: null,
          domain: null,
        },
        {
          // Başka bir projeye kural ile atanmış pencereyi bozmamalı
          start: "2026-12-10T10:00:00Z",
          end: "2026-12-10T11:00:00Z",
          appId: "com.figma.Desktop",
          appName: "Figma",
          title: "Trumore Charging notes",
          categoryId: null,
          projectId: "other-project",
          domain: null,
        },
      ],
      (w) => {
        const hit = routeWindowByMicroProjects(w.title, allMicro, projectNames);
        return hit ? { projectId: hit.projectId, note: hit.microName } : null;
      },
    );
    expect(guessed).toBe(1);
    expect(windows[0]).toMatchObject({ projectId: "trumore", title: "Smart Device App" });
    expect(windows[1]).toMatchObject({ projectId: "other-project", title: "Trumore Charging notes" });
    expect(names.has("Smart Device App")).toBe(true);
  });

  it("plans automatic zero-click maintenance for high-confidence absorbs, duplicate merges, and unassigned blocks", () => {
    const existing: MicroProject[] = [
      { id: "p1", name: "Trumore Pitchdeck", keywords: ["Pitchdeck"], color: 1 },
      { id: "c1", name: "Trumore Charging", keywords: [], color: 2 },
      { id: "c2", name: "Charging", keywords: ["şarj"], color: 3 },
    ];
    const blocks: PlanBlock[] = [
      blk("1", "2026-12-01T09:00:00Z", "2026-12-01T11:00:00Z", "Trumore UEP Pitchdeck Design"),
      blk("2", "2026-12-02T09:00:00Z", "2026-12-02T11:00:00Z", "UEP Pitch Deck Design"),
      blk("3", "2026-12-03T09:00:00Z", "2026-12-03T11:00:00Z", "Trumore UEP"),
      blk("4", "2026-12-04T09:00:00Z", "2026-12-04T11:00:00Z", "Trumore Charging UI/UX"),
      blk("5", "2026-12-05T09:00:00Z", "2026-12-05T11:00:00Z", "Saving Calculator UI/UX"),
      {
        id: "u1",
        start: "2026-11-05T08:00:00Z",
        end: "2026-11-05T08:45:00Z",
        projectId: null,
        note: "Pitchdeck // UEP // Working Session #2",
      },
    ];
    const analysis = analyzeMicroProjects(blocks, "trumore", existing, [], "Trumore");
    const plan = planAutoMicroMaintenance(existing, analysis);

    // Tekrar mevcut alt proje + %100 ortak geçişli "UEP" otomatik uygulanır; yeni Saving Calculator kullanıcıya bırakılır.
    expect(plan.nextItems).not.toBeNull();
    expect(plan.nextItems!.map((m) => m.name)).toEqual(["Trumore Pitchdeck", "Trumore Charging"]);
    expect(plan.nextItems![0].keywords).toEqual(expect.arrayContaining(["Pitchdeck", "UEP"]));
    expect(plan.nextItems![1].keywords).toEqual(expect.arrayContaining(["Charging", "şarj"]));
    expect(plan.transferBlockIds).toEqual(["u1"]);

    const routed = findUnassignedBlocksToAutoRoute(blocks, { trumore: existing }, new Map([["trumore", "Trumore"]]));
    expect(routed).toEqual([{ projectId: "trumore", projectName: "Trumore", blockIds: ["u1"] }]);
  });

  it("enforces short-word boundaries, preserves distinct sub-projects, and clips custom series accurately", () => {
    const subs: MicroProject[] = [
      { id: "pro", name: "Pro", keywords: [], color: 1 },
      { id: "c1", name: "Charging", keywords: [], color: 2 },
      { id: "c2", name: "Home Charging", keywords: [], color: 3 },
      { id: "c3", name: "Fleet Charging", keywords: [], color: 4 },
    ];
    // 3 harfli "Pro", "Project Kickoff" içinde sahte eşleşmemeli.
    expect(matchMicroProject("Project Kickoff", subs)).toBeNull();
    expect(matchMicroProject("Pro plan tasarımı", subs)?.id).toBe("pro");

    // Farklı ayırt edici sözcüklü mevcut alt projeler ("Home Charging" / "Fleet Charging" / "Charging") otomatik birleştirilmemeli.
    const analysis = analyzeMicroProjects([], "trumore", subs, [], "Trumore");
    expect(analysis.existingMerges).toEqual([]);

    // hasBoundedSubstring: ilk geçiş kelime ortasında olsa da ikinci bağımsız geçişi yakalamalı.
    const unassigned: PlanBlock[] = [
      {
        id: "u-bound",
        start: "2026-12-10T09:00:00Z",
        end: "2026-12-10T10:00:00Z",
        projectId: null,
        note: "MyTrumore - Trumore Design",
      },
    ];
    const routed = findUnassignedBlocksToAutoRoute(unassigned, { trumore: subs }, new Map([["trumore", "Trumore"]]));
    expect(routed[0]?.blockIds).toEqual(["u-bound"]);

    // buildMicroSeries: partial=false tamamlanmış son dönemi de ortalamaya katar; clipRange özel aralığı kırpar.
    const blocks = [
      blk("b1", new Date(2026, 10, 5, 10, 0).toISOString(), new Date(2026, 10, 5, 12, 0).toISOString(), "Charging"),
      blk("b2", new Date(2026, 10, 20, 10, 0).toISOString(), new Date(2026, 10, 20, 14, 0).toISOString(), "Charging"),
    ];
    const fullNov = buildMicroSeries(blocks, [], "trumore", subs, "month", 1, new Date(2026, 10, 15), "Trumore", false);
    expect(fullNov.rows[0].avg).toBe(6 * 3600);
    const clipped = buildMicroSeries(
      blocks,
      [],
      "trumore",
      subs,
      "month",
      1,
      new Date(2026, 10, 15),
      "Trumore",
      false,
      { fromMs: +new Date(2026, 10, 1), toMs: +new Date(2026, 10, 11) },
    );
    expect(clipped.grandTotal).toBe(2 * 3600);
  });
});
