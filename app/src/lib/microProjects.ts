import type { MicroProject, PlanBlock, TimesheetEntry } from "../api";
import { addDays, addMonths, formatDate, isoDate, parseIsoDate, startOfMonth, startOfWeek, today } from "./dates";
import { fold } from "./search";

export type MatchedBlock = {
  id: string;
  start: number;
  end: number;
  seconds: number;
  note: string;
};

export type MicroProjectSummary = {
  micro: MicroProject;
  seconds: number;
  prevSeconds: number;
  share: number;
  blocks: MatchedBlock[];
};

export type MicroProjectReport = {
  totalSeconds: number;
  rows: MicroProjectSummary[];
  other: {
    seconds: number;
    prevSeconds: number;
    share: number;
    blocks: MatchedBlock[];
  };
};

export type MicroSuggestion = {
  name: string;
  keywords: string[];
  seconds: number;
  blockCount: number;
};

export type MicroGranularity = "week" | "month";

export type MicroBucket = {
  key: string;
  startMs: number;
  endMs: number;
  label: string;
  tipLabel: string;
  current: boolean;
};

export type MicroSeriesRow = {
  id: string;
  name: string;
  color: string;
  /** Her dönemdeki süre (saniye), eskiden yeniye; son öğe güncel hafta/ay. */
  values: number[];
  total: number;
  current: number;
  previous: number;
  avg: number;
};

export type MicroSeriesReport = {
  granularity: MicroGranularity;
  buckets: MicroBucket[];
  rows: MicroSeriesRow[];
  totals: number[];
  grandTotal: number;
  currentTotal: number;
  previousTotal: number;
};

const shortMonthFmt = new Intl.DateTimeFormat("tr-TR", { month: "short" });
const longMonthFmt = new Intl.DateTimeFormat("tr-TR", { month: "long", year: "numeric" });

function capTr(s: string): string {
  return s ? s.charAt(0).toLocaleUpperCase("tr-TR") + s.slice(1) : s;
}

/**
 * Seçilen projenin alt projelerini (subkategorilerini) haftalık veya aylık dilimlere böler;
 * son dilim her zaman güncel hafta veya güncel ayı (bugün dahil) kapsar.
 */
export function buildMicroSeries(
  blocks: PlanBlock[],
  tsEntries: TimesheetEntry[],
  projectId: string,
  microProjects: MicroProject[],
  granularity: MicroGranularity,
  count: number,
  nowDate: Date = today(),
): MicroSeriesReport {
  const n = Math.max(1, count);
  const buckets: MicroBucket[] = [];

  if (granularity === "week") {
    const curStart = startOfWeek(nowDate);
    for (let i = 0; i < n; i++) {
      const s = addDays(curStart, (i - (n - 1)) * 7);
      const e = addDays(s, 7);
      const isCurrent = i === n - 1;
      buckets.push({
        key: isoDate(s),
        startMs: +s,
        endMs: +e,
        label: isCurrent ? "Bu hf" : formatDate(s),
        tipLabel: isCurrent
          ? `${formatDate(s)} – ${formatDate(addDays(s, 6))} (Bu hafta)`
          : `${formatDate(s)} – ${formatDate(addDays(s, 6))}`,
        current: isCurrent,
      });
    }
  } else {
    const curStart = startOfMonth(nowDate);
    for (let i = 0; i < n; i++) {
      const s = addMonths(curStart, i - (n - 1));
      const e = addMonths(s, 1);
      const isCurrent = i === n - 1;
      buckets.push({
        key: `${s.getFullYear()}-${String(s.getMonth() + 1).padStart(2, "0")}`,
        startMs: +s,
        endMs: +e,
        label: capTr(shortMonthFmt.format(s)),
        tipLabel: isCurrent ? `${capTr(longMonthFmt.format(s))} (Bu ay)` : capTr(longMonthFmt.format(s)),
        current: isCurrent,
      });
    }
  }

  const fromMs = buckets[0].startMs;
  const toMs = buckets[n - 1].endMs;
  const merged = mergeBlocks(blocks, tsEntries, projectId, fromMs, toMs);

  const map = new Map<string, { id: string; name: string; color: string; values: number[] }>();
  for (const mp of microProjects) {
    map.set(mp.id, {
      id: mp.id,
      name: mp.name,
      color: `var(--c${mp.color})`,
      values: new Array<number>(n).fill(0),
    });
  }
  const otherValues = new Array<number>(n).fill(0);
  const totals = new Array<number>(n).fill(0);

  for (const b of merged) {
    // Bloğu başlangıç anının düştüğü dönem dilimine ekle (hafta/ay sınırında bölünürse kes).
    const hit = matchMicroProject(b.note, microProjects);
    for (let i = 0; i < n; i++) {
      const a = Math.max(b.start, buckets[i].startMs);
      const z = Math.min(b.end, buckets[i].endMs);
      if (z <= a) continue;
      const secs = Math.round((z - a) / 1000);
      if (secs <= 0) continue;
      totals[i] += secs;
      if (hit) {
        map.get(hit.id)!.values[i] += secs;
      } else {
        otherValues[i] += secs;
      }
    }
  }

  const toRow = (entry: { id: string; name: string; color: string; values: number[] }): MicroSeriesRow => {
    const total = entry.values.reduce((s, v) => s + v, 0);
    const current = entry.values[n - 1] ?? 0;
    const previous = n >= 2 ? (entry.values[n - 2] ?? 0) : 0;
    const firstActive = entry.values.findIndex((v) => v > 0);
    const done = firstActive < 0 ? [] : entry.values.slice(firstActive, n - 1);
    const avg = done.length > 0 ? Math.round(done.reduce((s, v) => s + v, 0) / done.length) : 0;
    return { ...entry, total, current, previous, avg };
  };

  const rows: MicroSeriesRow[] = [...map.values()]
    .map(toRow)
    .sort((a, b) => b.current - a.current || b.total - a.total || a.name.localeCompare(b.name, "tr"));

  const otherRow = toRow({ id: "__other__", name: "Diğer / Genel", color: "var(--c0)", values: otherValues });
  if (otherRow.total > 0) rows.push(otherRow);

  const grandTotal = totals.reduce((s, v) => s + v, 0);
  const currentTotal = totals[n - 1] ?? 0;
  const previousTotal = n >= 2 ? (totals[n - 2] ?? 0) : 0;

  return { granularity, buckets, rows, totals, grandTotal, currentTotal, previousTotal };
}

const GENERIC_NOTES = new Set([
  "toplanti",
  "meeting",
  "sync",
  "standup",
  "daily",
  "haftalik",
  "genel",
  "calisma",
  "destek",
  "inceleme",
  "review",
  "planlama",
  "mola",
]);

function hasBoundary(haystack: string, idx: number, len: number): boolean {
  const before = idx === 0 ? " " : haystack[idx - 1];
  const after = idx + len >= haystack.length ? " " : haystack[idx + len];
  return !/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after);
}

/**
 * Zaman bloğu notunu en uygun mikro projeyle eşleştirir (Türkçe karakter duyarsız).
 * En uzun anahtar sözcük (ve tam sözcük sınırı) kazanır.
 */
export function matchMicroProject(note: string, microProjects: MicroProject[]): MicroProject | null {
  const hay = fold(note.trim());
  if (!hay || microProjects.length === 0) return null;

  let best: { mp: MicroProject; score: number } | null = null;
  for (const mp of microProjects) {
    const needles = [mp.name, ...mp.keywords].map((k) => fold(k.trim())).filter((k) => k.length >= 2);
    for (const needle of needles) {
      let from = 0;
      while (from <= hay.length - needle.length) {
        const idx = hay.indexOf(needle, from);
        if (idx < 0) break;
        from = idx + 1;
        const exact = hasBoundary(hay, idx, needle.length);
        // 2 karakterlik kısa anahtarlarda (örn. "SD") tam sözcük sınırı zorunlu.
        if (needle.length < 3 && !exact) continue;
        const score = needle.length * 10 + (exact ? 5 : 0);
        if (!best || score > best.score) {
          best = { mp, score };
        }
      }
    }
  }
  return best?.mp ?? null;
}

function clipBlocks(blocks: PlanBlock[], projectId: string, fromMs: number, toMs: number): MatchedBlock[] {
  const out: MatchedBlock[] = [];
  for (const b of blocks) {
    if (b.projectId !== projectId) continue;
    const a = Math.max(Date.parse(b.start), fromMs);
    const z = Math.min(Date.parse(b.end), toMs);
    const secs = Math.max(0, Math.round((z - a) / 1000));
    if (secs <= 0) continue;
    out.push({ id: b.id, start: a, end: z, seconds: secs, note: (b.note ?? "").trim() });
  }
  return out.sort((a, b) => b.start - a.start);
}

function timesheetEntryToBlock(e: TimesheetEntry, idx: number, fromMs: number, toMs: number): MatchedBlock | null {
  const secs = Math.round(e.hours * 3600);
  if (secs <= 0) return null;
  const day = parseIsoDate(e.date);
  let h = 9;
  let m = 0;
  if (e.start) {
    const match = e.start.match(/^(\d{1,2}):(\d{2})/);
    if (match) {
      h = Number(match[1]);
      m = Number(match[2]);
    }
  }
  const start = +new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m, 0);
  if (start < fromMs || start >= toMs) return null;
  return {
    id: `ts-${e.date}-${idx}`,
    start,
    end: start + secs * 1000,
    seconds: secs,
    note: (e.details ?? "").trim(),
  };
}

function mergeBlocks(
  blocks: PlanBlock[],
  tsEntries: TimesheetEntry[],
  projectId: string,
  fromMs: number,
  toMs: number,
): MatchedBlock[] {
  const plan = clipBlocks(blocks, projectId, fromMs, toMs);
  if (tsEntries.length === 0) return plan;
  const planDates = new Set(plan.map((b) => isoDate(new Date(b.start))));
  const extra: MatchedBlock[] = [];
  for (let i = 0; i < tsEntries.length; i++) {
    const e = tsEntries[i];
    if (e.projectId !== projectId || planDates.has(e.date)) continue;
    const b = timesheetEntryToBlock(e, i, fromMs, toMs);
    if (b) extra.push(b);
  }
  return [...plan, ...extra].sort((a, b) => b.start - a.start);
}

/**
 * Seçilen dönemdeki (ve kıyas için önceki dönemdeki) onaylı zaman bloklarını
 * (ve onaylı blok olmayan günlerde zaman çizelgesi satırlarını) ana projenin
 * mikro projelerine göre otomatik gruplar.
 */
export function aggregateMicroProjects(
  curBlocks: PlanBlock[],
  prevBlocks: PlanBlock[],
  projectId: string,
  microProjects: MicroProject[],
  curFromMs: number,
  curToMs: number,
  prevFromMs: number,
  prevToMs: number,
  curTimesheet: TimesheetEntry[] = [],
  prevTimesheet: TimesheetEntry[] = [],
): MicroProjectReport {
  const cur = mergeBlocks(curBlocks, curTimesheet, projectId, curFromMs, curToMs);
  const prev = mergeBlocks(prevBlocks, prevTimesheet, projectId, prevFromMs, prevToMs);

  const byId = new Map<string, { micro: MicroProject; seconds: number; prevSeconds: number; blocks: MatchedBlock[] }>();
  for (const mp of microProjects) {
    byId.set(mp.id, { micro: mp, seconds: 0, prevSeconds: 0, blocks: [] });
  }

  let totalSeconds = 0;
  const otherBlocks: MatchedBlock[] = [];
  let otherSeconds = 0;
  let otherPrevSeconds = 0;

  for (const b of cur) {
    totalSeconds += b.seconds;
    const hit = matchMicroProject(b.note, microProjects);
    if (hit) {
      const entry = byId.get(hit.id)!;
      entry.seconds += b.seconds;
      entry.blocks.push(b);
    } else {
      otherSeconds += b.seconds;
      otherBlocks.push(b);
    }
  }

  for (const b of prev) {
    const hit = matchMicroProject(b.note, microProjects);
    if (hit) {
      byId.get(hit.id)!.prevSeconds += b.seconds;
    } else {
      otherPrevSeconds += b.seconds;
    }
  }

  const rows: MicroProjectSummary[] = [...byId.values()]
    .map((x) => ({
      ...x,
      share: totalSeconds > 0 ? x.seconds / totalSeconds : 0,
    }))
    .sort((a, b) => b.seconds - a.seconds || a.micro.name.localeCompare(b.micro.name, "tr"));

  return {
    totalSeconds,
    rows,
    other: {
      seconds: otherSeconds,
      prevSeconds: otherPrevSeconds,
      share: totalSeconds > 0 ? otherSeconds / totalSeconds : 0,
      blocks: otherBlocks,
    },
  };
}

/** Sık geçen genel görev son eklerini atıp gerçek alt proje / ürün adını çıkarır. */
function normalizeCandidate(rawNote: string): string {
  let s = rawNote
    .split(/\s*(?:\/\/|[-–—:|·])\s*/)[0]
    .trim()
    .replace(/^["'([{\s]+|["')\]}\s.,;!?]+$/g, "");
  // Sondaki genel tasarım/toplantı/faz eklerini temizle ("Trumore Charging UI/UX" -> "Trumore Charging")
  s = s
    .replace(
      /\s+(?:ui\/ux|ui|ux|design|tasarim|tasarım|sync|review|intro|debrief|alignment|finalization|final|working|narrative|prep|faz\s*\d+|phase\s*\d+|subpages?|page|demo\s*mode|ana\s*ekran|int\s*sync)$/i,
      "",
    )
    .replace(/\s+(?:ui\/ux|ui|ux|design|subpages?|page)$/i, "")
    .trim();
  return s;
}

/**
 * Eşleşmeyen zaman bloğu ve zaman çizelgesi notlarından tekrar eden konu başlıklarını çıkarıp
 * tek tıkla eklenebilecek mikro proje önerileri üretir.
 */
export function suggestMicroProjects(
  blocks: PlanBlock[],
  projectId: string,
  existing: MicroProject[],
  tsEntries: TimesheetEntry[] = [],
): MicroSuggestion[] {
  const existingNames = new Set(existing.map((m) => fold(m.name)));
  const buckets = new Map<string, { name: string; seconds: number; blockCount: number }>();

  const planDates = new Set<string>();
  const feed = (note: string, secs: number) => {
    const trimmed = note.trim();
    if (!trimmed || secs <= 0) return;
    if (matchMicroProject(trimmed, existing)) return;
    const head = normalizeCandidate(trimmed);
    if (head.length < 2 || head.length > 40) return;
    if (head.split(/\s+/).length > 4) return;
    const key = fold(head);
    if (GENERIC_NOTES.has(key) || existingNames.has(key)) return;
    const prev = buckets.get(key);
    if (prev) {
      prev.seconds += secs;
      prev.blockCount += 1;
    } else {
      buckets.set(key, { name: head, seconds: secs, blockCount: 1 });
    }
  };

  for (const b of blocks) {
    if (b.projectId !== projectId) continue;
    const startMs = Date.parse(b.start);
    const secs = Math.max(0, Math.round((Date.parse(b.end) - startMs) / 1000));
    if (secs > 0) {
      planDates.add(isoDate(new Date(startMs)));
      feed(b.note ?? "", secs);
    }
  }
  for (const e of tsEntries) {
    if (e.projectId !== projectId || planDates.has(e.date)) continue;
    feed(e.details ?? "", Math.round(e.hours * 3600));
  }

  return [...buckets.values()]
    .filter((x) => x.blockCount >= 2 || x.seconds >= 60 * 60)
    .sort((a, b) => b.seconds - a.seconds || b.blockCount - a.blockCount)
    .slice(0, 8)
    .map((x) => ({ ...x, keywords: [] }));
}

/**
 * Anahtar sözcükleri Türkçe duyarsız tekilleştirir; ana adla aynı olanları eler.
 */
export function mergeMicroKeywords(baseName: string, ...groups: string[][]): string[] {
  const baseFold = fold(baseName.trim());
  const seen = new Set<string>(baseFold ? [baseFold] : []);
  const out: string[] = [];
  for (const list of groups) {
    for (const raw of list) {
      const t = raw.trim();
      if (!t) continue;
      const key = fold(t);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(t);
    }
  }
  return out;
}

/** Birden fazla öneriyi tek yeni alt projede birleştirir (diğer öneri adları anahtar sözcük olur). */
export function mergeSuggestionsIntoNew(
  selected: MicroSuggestion[],
  targetName: string,
  color: number,
  id: string,
): MicroProject {
  const name = targetName.trim() || selected[0]?.name.trim() || "";
  const keywords = mergeMicroKeywords(
    name,
    selected.map((s) => s.name),
    selected.flatMap((s) => s.keywords),
  );
  return { id, name, keywords, color, budgetHours: null };
}

/** Seçilen önerileri mevcut bir alt projenin anahtar sözcüklerine katar. */
export function mergeSuggestionsIntoExisting(
  items: MicroProject[],
  targetId: string,
  selected: MicroSuggestion[],
): MicroProject[] {
  return items.map((m) => {
    if (m.id !== targetId) return m;
    return {
      ...m,
      keywords: mergeMicroKeywords(
        m.name,
        m.keywords,
        selected.map((s) => s.name),
        selected.flatMap((s) => s.keywords),
      ),
    };
  });
}
