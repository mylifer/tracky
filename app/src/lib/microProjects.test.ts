import { describe, expect, it } from "vitest";
import type { MicroProject, PlanBlock } from "../api";
import { buildModel, relabel } from "./learn";
import {
  aggregateMicroProjects,
  analyzeMicroProjects,
  applyAllSmartRecommendations,
  applyExistingMerge,
  buildMicroSeries,
  matchMicroProject,
  mergeSuggestionsIntoExisting,
  mergeSuggestionsIntoNew,
  planAutoMicroMaintenance,
  routeWindowByMicroProjects,
  suggestMicroProjects,
  suggestProjectsForBlocks,
} from "./microProjects";

const MICRO: MicroProject[] = [
  { id: "m1", name: "Pitchdeck", keywords: ["sunum", "deck"], color: 1 },
  { id: "m2", name: "SD App", keywords: ["sd"], color: 2 },
  { id: "m3", name: "Tulpara Checkout", keywords: ["checkout", "kasa"], color: 3 },
];

function blk(id: string, startIso: string, endIso: string, note: string, projectId = "tulpara"): PlanBlock {
  return { id, start: startIso, end: endIso, projectId, note };
}

describe("microProjects", () => {
  it("matches Turkish-folded keywords and prefers longest match", () => {
    expect(matchMicroProject("SD App ana ekran revizyonu", MICRO)?.id).toBe("m2");
    expect(matchMicroProject("Kasa istasyonu akışı", MICRO)?.id).toBe("m3");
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
      "tulpara",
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
      blk("1", "2026-12-08T09:00:00Z", "2026-12-08T10:00:00Z", "Tulpara Checkout UI/UX"),
      blk("2", "2026-12-08T10:00:00Z", "2026-12-08T11:00:00Z", "Tulpara Checkout: ödeme"),
      blk("3", "2026-12-08T11:00:00Z", "2026-12-08T12:15:00Z", "Pitchdeck"),
      blk("4", "2026-12-08T12:00:00Z", "2026-12-08T13:00:00Z", "Toplantı"),
    ];
    const suggestions = suggestMicroProjects(blocks, "tulpara", []);
    expect(suggestions.map((s) => s.name)).toEqual(["Tulpara Checkout", "Pitchdeck"]);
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
        projectId: "tulpara",
        division: "",
      },
      // Önceki gün (2026-10-15): plan bloğu yok -> dahil edilmeli
      {
        date: "2026-10-15",
        start: "10:00",
        hours: 2,
        kind: "Online" as const,
        details: "Tulpara Checkout UI/UX",
        party: "",
        projectId: "tulpara",
        division: "",
      },
    ];
    const rep = aggregateMicroProjects(
      cur,
      [],
      "tulpara",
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
        "Tulpara Checkout",
      ),
    ];

    const weekly = buildMicroSeries(blocks, [], "tulpara", MICRO, "week", 4, now);
    expect(weekly.buckets).toHaveLength(4);
    expect(weekly.buckets[3].current).toBe(true);
    expect(weekly.buckets[3].key).toBe("2026-12-07");
    expect(weekly.currentTotal).toBe(2 * 3600);
    expect(weekly.previousTotal).toBe(5400);
    expect(weekly.rows[0]).toMatchObject({ id: "m2", current: 2 * 3600, total: 2 * 3600 });

    const monthly = buildMicroSeries(blocks, [], "tulpara", MICRO, "month", 3, now);
    expect(monthly.buckets).toHaveLength(3);
    expect(monthly.buckets[2].current).toBe(true);
    expect(monthly.buckets[2].key).toBe("2026-12");
    expect(monthly.currentTotal).toBe(2 * 3600 + 5400);
    expect(monthly.previousTotal).toBe(2 * 3600);

    // Geçen ay görünümü (partial = false): son dilim Kasım olur, güncel etiketlenmez
    const lastMonth = buildMicroSeries(
      blocks,
      [],
      "tulpara",
      MICRO,
      "month",
      3,
      new Date(2026, 10, 1),
      "Tulpara",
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
      { name: "Sahil Defter", keywords: ["sd app"], seconds: 3600, blockCount: 2 },
      { name: "SD Ana Ekran", keywords: [], seconds: 1800, blockCount: 1 },
    ];
    const mergedNew = mergeSuggestionsIntoNew(selected, "SD App", 2, "merged-1");
    expect(mergedNew).toEqual({
      id: "merged-1",
      name: "SD App",
      keywords: ["Sahil Defter", "SD Ana Ekran", "sd"],
      color: 2,
      budgetHours: null,
    });
    expect(matchMicroProject("Sahil Defter toplantı", [mergedNew])?.id).toBe("merged-1");

    const updated = mergeSuggestionsIntoExisting(MICRO, "m2", [selected[1], selected[2]]);
    const sd = updated.find((m) => m.id === "m2")!;
    expect(sd.keywords).toEqual(["sd", "Sahil Defter", "SD Ana Ekran"]);
  });

  it("smartly matches acronyms, parent-stripped cores, compact spacing, typos, and Turkish suffixes", () => {
    const existing: MicroProject[] = [
      { id: "c1", name: "Tulpara Checkout", keywords: [], color: 1 },
      { id: "c2", name: "Sahil Defter App", keywords: [], color: 2 },
      { id: "c3", name: "Tulpara Onboarding", keywords: [], color: 3 },
      { id: "c4", name: "Tulpara Pitchdeck", keywords: [], color: 4 },
      { id: "c5", name: "Dinner Experience", keywords: [], color: 5 },
    ];
    // Kısaltma eşleşmesi ("SD App" -> "Sahil Defter App", "DX" -> "Dinner Experience")
    expect(matchMicroProject("SD App Subpages Uı/UX", existing, "Tulpara")?.id).toBe("c2");
    expect(matchMicroProject("Toya.com.tr SD App Page UI/UX", existing, "Tulpara")?.id).toBe("c2");
    expect(matchMicroProject("SD APP Ana Ekran // UX Gösterimi", existing, "Tulpara")?.id).toBe("c2");
    expect(matchMicroProject("SD App Subpages Onboarding", existing, "Tulpara")?.id).toBe("c2");
    expect(matchMicroProject("DX Paid Features UI/UX", existing, "Tulpara")?.id).toBe("c5");
    // Ana proje öneki temizleme ("Tulpara Onboarding" <-> "Onboarding UI/UX", "Tulpara Checkout" <-> "Checkout Faz 1")
    expect(matchMicroProject("Onboarding UI/UX", existing, "Tulpara")?.id).toBe("c3");
    expect(matchMicroProject("Checkout Faz 1", existing, "Tulpara")?.id).toBe("c1");
    // Boşluk/tire duyarsız ("Pitch Deck" <-> "Pitchdeck")
    expect(matchMicroProject("KVP Pitch Deck Design", existing, "Tulpara")?.id).toBe("c4");
    expect(matchMicroProject("Tulpara KVP // Pitch Deck Review", existing, "Tulpara")?.id).toBe("c4");
    // Yazım hatası ve Türkçe ek toleransı
    expect(matchMicroProject("Yatırımcı Pitchdek güncelleme", existing, "Tulpara")?.id).toBe("c4");
    expect(matchMicroProject("Pitchdeck'i revize et", existing, "Tulpara")?.id).toBe("c4");
    // Kısa kısaltmalar sözcük sınırı olmadan sahte eşleşmemeli
    expect(matchMicroProject("USD fatura kontrolü", existing, "Tulpara")).toBeNull();
  });

  it("auto-clusters similar unmatched notes, filters ceremony noise, and detects co-occurring absorptions", () => {
    const existing: MicroProject[] = [{ id: "p1", name: "Tulpara Pitchdeck", keywords: ["Pitchdeck"], color: 1 }];
    const blocks: PlanBlock[] = [
      // "KVP" geçmişte Tulpara Pitchdeck ile birlikte geçiyor -> co-occurrence öğrenmeli
      blk("1", "2026-12-01T09:00:00Z", "2026-12-01T11:00:00Z", "Tulpara KVP Pitchdeck Design"),
      blk("2", "2026-12-02T09:00:00Z", "2026-12-02T11:00:00Z", "KVP Pitch Deck Design"),
      blk("3", "2026-12-03T09:00:00Z", "2026-12-03T11:00:00Z", "Pitchdeck // KVP PRODUCT SESSION"),
      // Eşleşmeyen "Tulpara KVP" bloğu -> Tulpara Pitchdeck'e katılmalı
      blk("4", "2026-12-04T09:00:00Z", "2026-12-04T11:00:00Z", "Tulpara KVP"),
      // Benzer yeni başlıklar tek kümede birleşmeli ("Sahil Defter App" + "SD App Subpages Uı/UX")
      blk("5", "2026-12-05T09:00:00Z", "2026-12-05T11:00:00Z", "Sahil Defter App UI/UX"),
      blk("6", "2026-12-05T11:00:00Z", "2026-12-05T12:00:00Z", "SD App Subpages Uı/UX"),
      // Rutin toplantı ve tarayıcı sekme gürültüsü elenmeli
      blk("7", "2026-12-06T09:00:00Z", "2026-12-06T11:00:00Z", "Fri Plan check & Weekly delivery plan"),
      blk("8", "2026-12-06T11:00:00Z", "2026-12-06T12:00:00Z", "1:1 - KB"),
      blk("9", "2026-12-06T12:00:00Z", "2026-12-06T13:10:00Z", "H3600P V9 — Kaan"),
      // Projesiz onaylı blok Tulpara Pitchdeck ile eşleşiyor -> unassignedTransfers'ta çıkmalı
      {
        id: "u1",
        start: "2026-12-08T10:00:00Z",
        end: "2026-12-08T11:30:00Z",
        projectId: null,
        note: "Tulpara Pitch Deck revizyonu",
      },
    ];

    const analysis = analyzeMicroProjects(blocks, "tulpara", existing, [], "Tulpara");
    // Co-occurrence tespiti: Tulpara KVP -> Tulpara Pitchdeck
    expect(analysis.absorbSuggestions).toHaveLength(1);
    expect(analysis.absorbSuggestions[0]).toMatchObject({
      targetId: "p1",
      targetName: "Tulpara Pitchdeck",
      keywordsToAdd: ["KVP"],
    });
    // Yeni küme: Sahil Defter App + SD App tek kümede otomatik birleşti; gürültü elendi
    expect(analysis.newClusters).toHaveLength(1);
    expect(analysis.newClusters[0]).toMatchObject({
      name: "Sahil Defter App",
      seconds: 3 * 3600,
      blockCount: 2,
      mergedLabels: ["Sahil Defter App", "SD App"],
    });
    // Projesiz blok aktarımı tespit edildi
    expect(analysis.unassignedTransfers).toHaveLength(1);
    expect(analysis.unassignedTransfers[0]).toMatchObject({
      blockId: "u1",
      matchedMicroId: "p1",
      matchedMicroName: "Tulpara Pitchdeck",
    });
  });

  it("detects overlapping existing micro-projects and applies all smart recommendations in one pass", () => {
    const messyExisting: MicroProject[] = [
      { id: "e1", name: "Tulpara Checkout", keywords: [], color: 1 },
      { id: "e2", name: "Checkout", keywords: ["kasa"], color: 2 },
      { id: "e3", name: "Sahil Defter App", keywords: [], color: 3 },
      { id: "e4", name: "SD App", keywords: ["ana ekran"], color: 4 },
    ];
    const blocks = [
      blk("1", "2026-12-08T09:00:00Z", "2026-12-08T12:00:00Z", "Tulpara Checkout UI/UX"),
      blk("2", "2026-12-08T13:00:00Z", "2026-12-08T15:00:00Z", "Sahil Defter App UI/UX"),
      blk("3", "2026-12-08T15:00:00Z", "2026-12-08T16:30:00Z", "Price Calculator UI/UX"),
    ];

    const analysis = analyzeMicroProjects(blocks, "tulpara", messyExisting, [], "Tulpara");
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
    expect(applied.map((m) => m.name)).toEqual(["Tulpara Checkout", "Sahil Defter App", "Price Calculator"]);
    expect(applied[0].keywords).toEqual(expect.arrayContaining(["Checkout", "kasa"]));
    expect(applied[1].keywords).toEqual(expect.arrayContaining(["SD App", "ana ekran"]));
  });

  it("routes new windows to parent projects and clean micro-project labels via relabel fallback", () => {
    const allMicro: Record<string, MicroProject[]> = {
      tulpara: [
        { id: "m1", name: "Tulpara Checkout", keywords: ["Checkout"], color: 1 },
        { id: "m2", name: "Sahil Defter App", keywords: [], color: 2 },
      ],
    };
    const projectNames = new Map([["tulpara", "Tulpara"]]);

    expect(routeWindowByMicroProjects("Figma — SD App Subpages v3", allMicro, projectNames)).toEqual({
      projectId: "tulpara",
      microName: "Sahil Defter App",
    });
    expect(routeWindowByMicroProjects("Tulpara Checkout Payment Flow", allMicro, projectNames)).toEqual({
      projectId: "tulpara",
      microName: "Tulpara Checkout",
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
          title: "Tulpara Checkout notes",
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
    expect(windows[0]).toMatchObject({ projectId: "tulpara", title: "Sahil Defter App" });
    expect(windows[1]).toMatchObject({ projectId: "other-project", title: "Tulpara Checkout notes" });
    expect(names.has("Sahil Defter App")).toBe(true);
  });

  it("plans automatic zero-click maintenance for high-confidence absorbs and duplicate merges, but only suggests blocks", () => {
    const existing: MicroProject[] = [
      { id: "p1", name: "Tulpara Pitchdeck", keywords: ["Pitchdeck"], color: 1 },
      { id: "c1", name: "Tulpara Checkout", keywords: [], color: 2 },
      { id: "c2", name: "Checkout", keywords: ["kasa"], color: 3 },
    ];
    const blocks: PlanBlock[] = [
      blk("1", "2026-12-01T09:00:00Z", "2026-12-01T11:00:00Z", "Tulpara KVP Pitchdeck Design"),
      blk("2", "2026-12-02T09:00:00Z", "2026-12-02T11:00:00Z", "KVP Pitch Deck Design"),
      blk("3", "2026-12-03T09:00:00Z", "2026-12-03T11:00:00Z", "Tulpara KVP"),
      blk("4", "2026-12-04T09:00:00Z", "2026-12-04T11:00:00Z", "Tulpara Checkout UI/UX"),
      blk("5", "2026-12-05T09:00:00Z", "2026-12-05T11:00:00Z", "Price Calculator UI/UX"),
      {
        id: "u1",
        start: "2026-11-05T08:00:00Z",
        end: "2026-11-05T08:45:00Z",
        projectId: null,
        note: "Pitchdeck // KVP // Working Session #2",
      },
    ];
    const analysis = analyzeMicroProjects(blocks, "tulpara", existing, [], "Tulpara");
    const plan = planAutoMicroMaintenance(existing, analysis);

    // Tekrar mevcut alt proje + %100 ortak geçişli "KVP" otomatik uygulanır; yeni Price Calculator kullanıcıya bırakılır.
    expect(plan.nextItems).not.toBeNull();
    expect(plan.nextItems!.map((m) => m.name)).toEqual(["Tulpara Pitchdeck", "Tulpara Checkout"]);
    expect(plan.nextItems![0].keywords).toEqual(expect.arrayContaining(["Pitchdeck", "KVP"]));
    expect(plan.nextItems![1].keywords).toEqual(expect.arrayContaining(["Checkout", "kasa"]));
    // Onaylı bloklar bakım planına girmez; yalnızca önerilir.
    expect(Object.keys(plan)).toEqual(["nextItems", "summary"]);

    const suggested = suggestProjectsForBlocks(blocks, { tulpara: existing }, new Map([["tulpara", "Tulpara"]]));
    expect(suggested).toEqual([{ block: blocks[5], projectId: "tulpara", projectName: "Tulpara" }]);
  });

  it("enforces short-word boundaries, preserves distinct sub-projects, and clips custom series accurately", () => {
    const subs: MicroProject[] = [
      { id: "pro", name: "Pro", keywords: [], color: 1 },
      { id: "c1", name: "Checkout", keywords: [], color: 2 },
      { id: "c2", name: "Home Checkout", keywords: [], color: 3 },
      { id: "c3", name: "Fleet Checkout", keywords: [], color: 4 },
    ];
    // 3 harfli "Pro", "Project Kickoff" içinde sahte eşleşmemeli.
    expect(matchMicroProject("Project Kickoff", subs)).toBeNull();
    expect(matchMicroProject("Pro plan tasarımı", subs)?.id).toBe("pro");

    // Farklı ayırt edici sözcüklü mevcut alt projeler ("Home Checkout" / "Fleet Checkout" / "Checkout") otomatik birleştirilmemeli.
    const analysis = analyzeMicroProjects([], "tulpara", subs, [], "Tulpara");
    expect(analysis.existingMerges).toEqual([]);

    // hasBoundedSubstring: ilk geçiş kelime ortasında olsa da ikinci bağımsız geçişi yakalamalı.
    const unassigned: PlanBlock[] = [
      {
        id: "u-bound",
        start: "2026-12-10T09:00:00Z",
        end: "2026-12-10T10:00:00Z",
        projectId: null,
        note: "MyTulpara - Tulpara Design",
      },
    ];
    const suggested = suggestProjectsForBlocks(unassigned, { tulpara: subs }, new Map([["tulpara", "Tulpara"]]));
    expect(suggested.map((s) => s.block.id)).toEqual(["u-bound"]);

    // buildMicroSeries: partial=false tamamlanmış son dönemi de ortalamaya katar; clipRange özel aralığı kırpar.
    const blocks = [
      blk("b1", new Date(2026, 10, 5, 10, 0).toISOString(), new Date(2026, 10, 5, 12, 0).toISOString(), "Checkout"),
      blk("b2", new Date(2026, 10, 20, 10, 0).toISOString(), new Date(2026, 10, 20, 14, 0).toISOString(), "Checkout"),
    ];
    const fullNov = buildMicroSeries(blocks, [], "tulpara", subs, "month", 1, new Date(2026, 10, 15), "Tulpara", false);
    expect(fullNov.rows[0].avg).toBe(6 * 3600);
    const clipped = buildMicroSeries(
      blocks,
      [],
      "tulpara",
      subs,
      "month",
      1,
      new Date(2026, 10, 15),
      "Tulpara",
      false,
      { fromMs: +new Date(2026, 10, 1), toMs: +new Date(2026, 10, 11) },
    );
    expect(clipped.grandTotal).toBe(2 * 3600);
  });
});
