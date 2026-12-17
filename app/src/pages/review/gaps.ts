import { formatTime, isoDate, parseIsoDate, today } from "../../lib/dates";
import { NO_PROJECT, type Tag, type WindowSpan, type WorkBlock } from "../../api";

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

/** Günün zaman çizelgesinde tek tıkla atanabilecek bir atanmamış aralık. */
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
};

/** Dikey gün şeridinde gösterilen atanmış proje bloğu. */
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
/** 30 saniyeden kısa tekil anlık geçişler gürültü oluşturmasın. */
const MIN_GAP_SECONDS = 30;

/**
 * Rapor pencereleri ve çalışma bloklarından gün bazlı dikey zaman şeridi + atanmamış boşluklar üretir.
 * `ignoredKeys` içindeki site/uygulama pencereleri boşluk hesabından hariç tutulur.
 */
export function buildDayReviews(
  windows: WindowSpan[],
  blocks: WorkBlock[],
  tags: Map<string, Tag>,
  ignoredKeys: Set<string> = new Set(),
): DayReview[] {
  const daySet = new Set<string>();
  const assignedByDay = new Map<string, TimelineBlock[]>();
  const unassignedByDay = new Map<string, WindowSpan[]>();

  for (const b of blocks) {
    if (!b.projectId || b.projectId === NO_PROJECT) continue;
    const project = tags.get(b.projectId);
    if (!project) continue;
    const s = +new Date(b.start);
    const e = +new Date(b.end);
    if (!(e > s)) continue;
    const day = isoDate(new Date(s));
    daySet.add(day);
    const apps = b.topApps.slice(0, 3).map((a) => a.appName);
    const tooltip = `${formatTime(new Date(s))}–${formatTime(new Date(e))} · ${project.name}${apps.length ? ` (${apps.join(", ")})` : ""}`;
    const tb: TimelineBlock = {
      id: `${b.start}-${b.end}`,
      start: s,
      end: e,
      seconds: b.activeSeconds,
      project,
      apps,
      tooltip,
    };
    const list = assignedByDay.get(day);
    if (list) list.push(tb);
    else assignedByDay.set(day, [tb]);
  }

  for (const w of windows) {
    if (w.projectId) continue; // Hem projeye atanmış hem de NO_PROJECT ("İş dışı") olanlar hariç
    const key = w.domain ? `site:${w.domain}` : `app:${w.appId}`;
    if (ignoredKeys.has(key)) continue;
    const s = +new Date(w.start);
    const e = +new Date(w.end);
    if (!(e > s)) continue;
    const day = isoDate(new Date(s));
    daySet.add(day);
    const list = unassignedByDay.get(day);
    if (list) list.push(w);
    else unassignedByDay.set(day, [w]);
  }

  const todayIso = isoDate(today());
  const days = [...daySet].sort();

  return days.map((day) => {
    const assigned = (assignedByDay.get(day) ?? []).sort((a, b) => a.start - b.start);
    const rawUn = (unassignedByDay.get(day) ?? []).sort((a, b) => +new Date(a.start) - +new Date(b.start));

    // Ardışık atanmamış pencereleri tek zaman boşluğunda birleştir.
    const clusters: { start: number; end: number; spans: WindowSpan[] }[] = [];
    for (const w of rawUn) {
      const s = +new Date(w.start);
      const e = +new Date(w.end);
      const prev = clusters[clusters.length - 1];
      if (prev && s - prev.end <= GAP_MERGE_MS) {
        prev.end = Math.max(prev.end, e);
        prev.spans.push(w);
      } else {
        clusters.push({ start: s, end: e, spans: [w] });
      }
    }

    const gaps: ReviewGap[] = [];
    for (const c of clusters) {
      const byApp = new Map<string, GapApp & { titles: Map<string, number> }>();
      let totalSecs = 0;
      for (const w of c.spans) {
        const secs = Math.max(1, Math.round((+new Date(w.end) - +new Date(w.start)) / 1000));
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

      if (totalSecs < MIN_GAP_SECONDS && clusters.length > 1) continue;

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

      // Hemen öncesi ve sonrası proje bloğu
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

      const likely =
        before && after && before.tag.id === after.tag.id ? before.tag.id : (before?.tag.id ?? after?.tag.id ?? null);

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
      });
    }

    // Dikey gün şeridi saat aralığı (en az 09:00–18:00 veya etkinliklere göre genişler)
    const d = parseIsoDate(day);
    const day0 = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    let minH = 9;
    let maxH = 18;
    for (const item of [...assigned, ...gaps]) {
      const sh = new Date(item.start).getHours();
      const ed = new Date(item.end);
      const eh = ed.getHours() + (ed.getMinutes() > 0 || ed.getSeconds() > 0 ? 1 : 0);
      if (sh < minH) minH = sh;
      if (eh > maxH) maxH = Math.min(24, eh);
    }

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
      startMs: day0 + minH * 3600_000,
      endMs: day0 + Math.max(minH + 2, maxH) * 3600_000,
      assignedBlocks: assigned,
      gaps,
      totalSeconds: assignedSecs + unassignedSecs,
      unassignedSeconds: unassignedSecs,
    };
  });
}
