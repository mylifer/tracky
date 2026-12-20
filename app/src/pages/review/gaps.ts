import { addDays, formatTime, isoDate, parseIsoDate, today } from "../../lib/dates";
import { planApplies, planSince, subtract } from "../../lib/plan";
import { UNASSIGNED_MIN } from "../../lib/timesheet";
import {
  api,
  NO_PROJECT,
  type PlanBlock,
  type Report,
  type Tag,
  type Unassigned,
  type WindowSpan,
  type WorkBlock,
} from "../../api";

/** Bir boşluğun içinde kullanılan uygulama/site özeti. */
export type GapApp = {
  key: string;
  kind: "site" | "app";
  appId: string;
  appName: string;
  domain: string | null;
  label: string;
  pattern: string;
  title: string;
  seconds: number;
};

/** Günün zaman çizelgesinde tek tıkla atanabilecek, işle ilişkili atanmamış aralık. */
export type ReviewGap = {
  id: string;
  day: string;
  start: number;
  end: number;
  startIso: string;
  endIso: string;
  seconds: number;
  apps: GapApp[];
  before: Tag | null;
  after: Tag | null;
  likely: string | null;
  /** Kum'un bu aralığı neden iş akışıyla ilişkilendirdiği (kısa gerekçe). */
  relation: string | null;
};

/** Dikey gün şeridinde gösterilen atanmış / planlanmış proje bloğu. */
export type TimelineBlock = {
  id: string;
  start: number;
  end: number;
  seconds: number;
  project: Tag;
  apps: string[];
  tooltip: string;
};

/** Tek bir günün takvim + boşluk özeti. */
export type DayReview = {
  day: string;
  label: string;
  shortLabel: string;
  startMs: number;
  endMs: number;
  assignedBlocks: TimelineBlock[];
  gaps: ReviewGap[];
  totalSeconds: number;
  unassignedSeconds: number;
};

/** 5 dakikadan kısa boşlukla art arda gelen atanmamış pencereler tek boşluk sayılır. */
const GAP_MERGE_MS = 5 * 60_000;
/** Önceki/sonraki komşu proje bloğu en fazla 60 dk mesafede aranır. */
const NEIGHBOR_MAX_MS = 60 * 60_000;
/** Anlamlı boşluk alt sınırı (15 dk): kısa geçiş gürültüleri elenir. */
const MIN_GAP_SECONDS = UNASSIGNED_MIN;

/** Gece yarısını aşan `[start, end)` aralığını yerel gün sınırlarında dilimlere ayırır (DST güvenli). */
function splitByLocalDay(start: number, end: number): { day: string; start: number; end: number }[] {
  const out: { day: string; start: number; end: number }[] = [];
  let cur = start;
  while (cur < end) {
    const d = new Date(cur);
    const nextMidnight = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
    const sliceEnd = nextMidnight > cur ? Math.min(end, nextMidnight) : end;
    out.push({ day: isoDate(d), start: cur, end: sliceEnd });
    if (sliceEnd <= cur) break;
    cur = sliceEnd;
  }
  return out;
}

/**
 * Rapor pencereleri, çalışma blokları ve onaylı plan bloklarından gün bazlı dikey zaman şeridi
 * ile yalnızca **planla kaplanmamış, anlamlı (≥ 15 dk) ve bir projeyle ilişki kurulabilen**
 * boşlukları üretir.
 */
export function buildDayReviews(
  windows: WindowSpan[],
  blocks: WorkBlock[],
  tags: Map<string, Tag>,
  ignoredKeys: Set<string> = new Set(),
  planBlocks: PlanBlock[] = [],
  likelyByKey: Map<string, string> = new Map(),
): DayReview[] {
  const daySet = new Set<string>();
  const assignedByDay = new Map<string, TimelineBlock[]>();
  const plannedIntervalsByDay = new Map<string, { start: number; end: number }[]>();
  const unassignedByDay = new Map<string, { start: number; end: number; w: WindowSpan }[]>();

  // 1. Onaylı plan blokları: gün şeridinde birinci kaynak ve boşluklardan düşülecek kaplama.
  for (const pb of planBlocks) {
    const rawS = +new Date(pb.start);
    const rawE = +new Date(pb.end);
    if (!(rawE > rawS)) continue;
    for (const { day, start: s, end: e } of splitByLocalDay(rawS, rawE)) {
      if (!planApplies(parseIsoDate(day))) continue;
      if (pb.projectId) {
        const list = plannedIntervalsByDay.get(day);
        if (list) list.push({ start: s, end: e });
        else plannedIntervalsByDay.set(day, [{ start: s, end: e }]);
      }
      if (!pb.projectId || pb.projectId === NO_PROJECT) continue;
      const project = tags.get(pb.projectId);
      if (!project) continue;
      daySet.add(day);
      const secs = Math.round((e - s) / 1000);
      const note = pb.note.trim();
      const tooltip = `${formatTime(new Date(s))}–${formatTime(new Date(e))} · ${project.name}${note ? ` (${note})` : ""}`;
      const tb: TimelineBlock = {
        id: `plan:${pb.id}:${day}`,
        start: s,
        end: e,
        seconds: secs,
        project,
        apps: note ? [note] : [],
        tooltip,
      };
      const list = assignedByDay.get(day);
      if (list) list.push(tb);
      else assignedByDay.set(day, [tb]);
    }
  }

  // 2. Ham atanmış çalışma blokları (plan bloğuyla çakışmayanlar — eski günler veya plansız günler).
  for (const b of blocks) {
    if (!b.projectId || b.projectId === NO_PROJECT) continue;
    const project = tags.get(b.projectId);
    if (!project) continue;
    const rawS = +new Date(b.start);
    const rawE = +new Date(b.end);
    if (!(rawE > rawS)) continue;
    for (const { day, start: s, end: e } of splitByLocalDay(rawS, rawE)) {
      const cut = plannedIntervalsByDay.get(day) ?? [];
      const pieces = cut.length > 0 ? subtract(s, e, cut) : ([[s, e]] as [number, number][]);
      for (const [ps, pe] of pieces) {
        if (pe - ps < 60_000) continue;
        daySet.add(day);
        const apps = b.topApps.slice(0, 3).map((a) => a.appName);
        const tooltip = `${formatTime(new Date(ps))}–${formatTime(new Date(pe))} · ${project.name}${apps.length ? ` (${apps.join(", ")})` : ""}`;
        const tb: TimelineBlock = {
          id: `work:${ps}-${pe}`,
          start: ps,
          end: pe,
          seconds: Math.round((pe - ps) / 1000),
          project,
          apps,
          tooltip,
        };
        const list = assignedByDay.get(day);
        if (list) list.push(tb);
        else assignedByDay.set(day, [tb]);
      }
    }
  }

  // 3. Atanmamış pencereler — plan bloklarıyla kaplanmış kısımlar çıkarılır!
  for (const w of windows) {
    if (w.projectId) continue;
    const key = w.domain ? `site:${w.domain}` : `app:${w.appId}`;
    if (ignoredKeys.has(key)) continue;
    const rawS = +new Date(w.start);
    const rawE = +new Date(w.end);
    if (!(rawE > rawS)) continue;
    for (const { day, start: s, end: e } of splitByLocalDay(rawS, rawE)) {
      const cut = plannedIntervalsByDay.get(day) ?? [];
      const pieces = cut.length > 0 ? subtract(s, e, cut) : ([[s, e]] as [number, number][]);
      for (const [ps, pe] of pieces) {
        if (pe <= ps) continue;
        daySet.add(day);
        const list = unassignedByDay.get(day);
        if (list) list.push({ start: ps, end: pe, w });
        else unassignedByDay.set(day, [{ start: ps, end: pe, w }]);
      }
    }
  }

  const todayIso = isoDate(today());
  const days = [...daySet].sort();

  return days.map((day) => {
    const assigned = (assignedByDay.get(day) ?? []).sort((a, b) => a.start - b.start);
    const rawUn = (unassignedByDay.get(day) ?? []).sort((a, b) => a.start - b.start);

    // Ardışık atanmamış pencereleri tek zaman boşluğunda birleştir.
    const clusters: { start: number; end: number; spans: { start: number; end: number; w: WindowSpan }[] }[] = [];
    for (const item of rawUn) {
      const prev = clusters[clusters.length - 1];
      if (prev && item.start - prev.end <= GAP_MERGE_MS) {
        prev.end = Math.max(prev.end, item.end);
        prev.spans.push(item);
      } else {
        clusters.push({ start: item.start, end: item.end, spans: [item] });
      }
    }

    const gaps: ReviewGap[] = [];
    for (const c of clusters) {
      const byApp = new Map<string, GapApp & { titles: Map<string, number> }>();
      let totalSecs = 0;
      for (const { start: ws, end: we, w } of c.spans) {
        const secs = Math.max(1, Math.round((we - ws) / 1000));
        totalSecs += secs;
        const kind: "site" | "app" = w.domain ? "site" : "app";
        const key = w.domain ? `site:${w.domain}` : `app:${w.appId}`;
        const label = w.domain ?? w.appName;
        const pattern = w.domain ?? w.appId;
        const title = w.title.trim();
        let entry = byApp.get(key);
        if (!entry) {
          entry = {
            key,
            kind,
            appId: w.appId,
            appName: w.appName,
            domain: w.domain,
            label,
            pattern,
            title,
            seconds: 0,
            titles: new Map(),
          };
          byApp.set(key, entry);
        }
        entry.seconds += secs;
        if (title) entry.titles.set(title, (entry.titles.get(title) ?? 0) + secs);
      }

      // 15 dk altındaki kısa geçiş gürültülerini atla.
      if (totalSecs < MIN_GAP_SECONDS) continue;

      const apps: GapApp[] = [...byApp.values()]
        .map(({ titles, ...rest }) => {
          let bestTitle = rest.title;
          let bestSecs = -1;
          for (const [t, s] of titles) {
            if (s > bestSecs) {
              bestSecs = s;
              bestTitle = t;
            }
          }
          return { ...rest, title: bestTitle };
        })
        .sort((a, b) => b.seconds - a.seconds);

      // Hemen öncesi ve sonrası proje bloğu (hem plan hem ham çalışma bloklarından).
      let before: { gap: number; tag: Tag } | null = null;
      let after: { gap: number; tag: Tag } | null = null;
      for (const b of assigned) {
        if (b.end <= c.start + 60_000) {
          const d = Math.max(0, c.start - b.end);
          if (d <= NEIGHBOR_MAX_MS && (!before || d < before.gap)) before = { gap: d, tag: b.project };
        }
        if (b.start >= c.end - 60_000) {
          const d = Math.max(0, b.start - c.end);
          if (d <= NEIGHBOR_MAX_MS && (!after || d < after.gap)) after = { gap: d, tag: b.project };
        }
      }

      // Arka plan algoritmasının (`inbox::unassigned`) bulduğu olası proje ilişkisi.
      let algoLikely: string | null = null;
      for (const a of apps) {
        const hit = likelyByKey.get(a.key);
        if (hit && tags.has(hit)) {
          algoLikely = hit;
          break;
        }
      }

      const likely =
        before && after && before.tag.id === after.tag.id
          ? before.tag.id
          : (before?.tag.id ?? after?.tag.id ?? algoLikely);

      // Hiçbir projeyle ilişki kurulamayan alakasız/boş aralıkları gösterme.
      if (!likely) continue;

      const likelyTag = tags.get(likely);
      const relation =
        before && after && before.tag.id === after.tag.id
          ? `${before.tag.name} arasında`
          : before
            ? `${before.tag.name} devamı`
            : after
              ? `${after.tag.name} öncesi`
              : likelyTag
                ? `${likelyTag.name} ile ilişkili`
                : null;

      gaps.push({
        id: `${day}:${c.start}:${c.end}`,
        day,
        start: c.start,
        end: c.end,
        startIso: new Date(c.start).toISOString(),
        endIso: new Date(c.end).toISOString(),
        seconds: totalSecs,
        apps,
        before: before?.tag ?? null,
        after: after?.tag ?? null,
        likely,
        relation,
      });
    }

    // Dikey gün şeridi saat aralığı (gece yarısı aşımı ve yaz saati/DST güvenli)
    const d = parseIsoDate(day);
    const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const dayEnd = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
    let minH = 9;
    let maxH = 18;
    for (const item of [...assigned, ...gaps]) {
      const cs = Math.max(dayStart, item.start);
      const ce = Math.min(dayEnd, item.end);
      const sh = new Date(cs).getHours();
      if (sh < minH) minH = sh;
      if (ce >= dayEnd) {
        maxH = 24;
      } else {
        const ed = new Date(ce);
        const eh = ed.getHours() + (ed.getMinutes() > 0 || ed.getSeconds() > 0 ? 1 : 0);
        if (eh > maxH) maxH = Math.min(24, eh);
      }
    }
    const endH = Math.max(minH + 2, maxH);
    const startMs = new Date(d.getFullYear(), d.getMonth(), d.getDate(), minH).getTime();
    const endMs = endH >= 24 ? dayEnd : new Date(d.getFullYear(), d.getMonth(), d.getDate(), endH).getTime();

    const assignedSecs = assigned.reduce((a, b) => a + b.seconds, 0);
    const unassignedSecs = gaps.reduce((a, g) => a + g.seconds, 0);
    const label =
      day === todayIso
        ? `Bugün · ${d.toLocaleDateString("tr-TR", { day: "numeric", month: "long" })}`
        : d.toLocaleDateString("tr-TR", { weekday: "short", day: "numeric", month: "long" }).replace(/\.$/, "");
    const shortLabel =
      day === todayIso
        ? "Bugün"
        : d.toLocaleDateString("tr-TR", { weekday: "short", day: "numeric" }).replace(/\.$/, "");

    return {
      day,
      label,
      shortLabel,
      startMs,
      endMs,
      assignedBlocks: assigned,
      gaps,
      totalSeconds: assignedSecs + unassignedSecs,
      unassignedSeconds: unassignedSecs,
    };
  });
}

/**
 * Gözden geçir sayfasında gerçekten gösterilen (≥ 15 dk, planla kaplanmamış, aktif bir projeyle
 * ilişkili) toplam boşluk süresi (saniye). Kenar çubuğu rozeti, Bugün → Sırada ve Rapor → Özet
 * kartı bu hesabı paylaşır; Gözden geçir temizken hiçbir yerde yanıltıcı uyarı çıkmaz.
 */
export function reviewGapSeconds(
  report: Report,
  planBlocks: PlanBlock[],
  unassigned: Unassigned | null,
  ignored: string[],
  activeTags?: Tag[],
): number {
  const sourceTags = activeTags ?? report.tags;
  if (!sourceTags.some((t) => t.kind === "project" && !t.archived)) return 0;
  const tagMap = new Map(report.tags.map((t) => [t.id, t]));
  const likelyByKey = new Map(
    (unassigned?.groups ?? []).flatMap((g) => (g.likelyProject ? ([[g.key, g.likelyProject]] as const) : [])),
  );
  const days = buildDayReviews(report.windows, report.work.blocks, tagMap, new Set(ignored), planBlocks, likelyByKey);
  const secs = days.reduce((sum, d) => sum + d.unassignedSeconds, 0);
  return secs >= UNASSIGNED_MIN ? secs : 0;
}

/** Yalnızca Gün planının geçerli olduğu (`planSince()` ve sonrası) aralık için plan bloklarını getirir. */
export function fetchPlanForRange(startDate: Date, days: number): Promise<PlanBlock[]> {
  const endDate = addDays(startDate, days);
  const since = planSince();
  if (+endDate <= since) return Promise.resolve([]);
  const clampedStart = +startDate < since ? new Date(since) : startDate;
  return api.getPlan(clampedStart.toISOString(), endDate.toISOString()).catch(() => []);
}

/** Verilen dönem için Gözden geçir'de gösterilecek gerçek boşluk süresini (saniye) getirir. */
export async function fetchReviewGapSeconds(start: string, days: number): Promise<number> {
  const startDate = parseIsoDate(start);
  const [report, planBlocks, unassigned, ignored, tax] = await Promise.all([
    api.report(start, days, true),
    fetchPlanForRange(startDate, days),
    api.unassigned(start, days).catch(() => null),
    api.ignoredUnassigned().catch(() => [] as string[]),
    api.taxonomy().catch(() => null),
  ]);
  return reviewGapSeconds(report, planBlocks, unassigned, ignored, tax?.tags);
}
