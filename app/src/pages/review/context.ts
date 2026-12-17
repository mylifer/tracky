import { formatTime, isoDate, parseIsoDate, today } from "../../lib/dates";
import { NO_PROJECT, type Tag, type UnassignedGroup, type WindowSpan, type WorkBlock } from "../../api";

/** Bir atanmamış grubun takvimde geçtiği birleştirilmiş zaman aralığı. */
export type TimeSlot = {
  start: number;
  end: number;
  seconds: number;
  day: string;
  /** Bu aralıktaki en belirgin pencere başlıkları (süreye göre). */
  titles: { title: string; seconds: number }[];
};

/** Aralığın hemen öncesinde ve sonrasında çalışılan projeler. */
export type NeighborContext = {
  before: Tag | null;
  after: Tag | null;
};

/** 5 dakikadan kısa boşlukla art arda gelen aynı grup pencereleri tek aralık sayılır. */
const SLOT_GAP_MS = 5 * 60_000;
/** Önceki/sonraki proje komşusu en fazla 45 dk mesafede aranır. */
const NEIGHBOR_MAX_GAP_MS = 45 * 60_000;

/** Pencerenin atanmamış grup anahtarı (`site:alan` ya da `app:kimlik`). */
export function windowGroupKey(w: Pick<WindowSpan, "appId" | "domain">): string {
  return w.domain ? `site:${w.domain}` : `app:${w.appId}`;
}

/**
 * Rapor pencerelerinden her atanmamış grup için kronolojik zaman aralıklarını çıkarır.
 * Yalnızca projesi olmayan (atanmamış) pencereler dahil edilir.
 */
export function buildGroupSlots(windows: WindowSpan[]): Map<string, TimeSlot[]> {
  const byKey = new Map<string, WindowSpan[]>();
  for (const w of windows) {
    if (w.projectId && w.projectId !== NO_PROJECT) continue;
    const key = windowGroupKey(w);
    const list = byKey.get(key);
    if (list) list.push(w);
    else byKey.set(key, [w]);
  }

  const out = new Map<string, TimeSlot[]>();
  for (const [key, list] of byKey) {
    list.sort((a, b) => +new Date(a.start) - +new Date(b.start));
    const slots: TimeSlot[] = [];
    for (const w of list) {
      const s = +new Date(w.start);
      const e = +new Date(w.end);
      if (!(e > s)) continue;
      const secs = Math.round((e - s) / 1000);
      const day = isoDate(new Date(s));
      const title = w.title.trim();
      const prev = slots[slots.length - 1];
      if (prev && prev.day === day && s - prev.end <= SLOT_GAP_MS) {
        prev.end = Math.max(prev.end, e);
        prev.seconds += secs;
        if (title) {
          const hit = prev.titles.find((t) => t.title === title);
          if (hit) hit.seconds += secs;
          else prev.titles.push({ title, seconds: secs });
        }
      } else {
        slots.push({
          start: s,
          end: e,
          seconds: secs,
          day,
          titles: title ? [{ title, seconds: secs }] : [],
        });
      }
    }
    for (const slot of slots) {
      slot.titles.sort((a, b) => b.seconds - a.seconds);
    }
    // En uzun aralıklar öne gelsin, eşitlikte kronolojik.
    slots.sort((a, b) => b.seconds - a.seconds || a.start - b.start);
    out.set(key, slots);
  }
  return out;
}

/** Bir grubun en belirgin zaman aralığının hemen öncesinde ve sonrasında çalışılan projeler. */
export function findNeighborContext(slots: TimeSlot[], blocks: WorkBlock[], tags: Map<string, Tag>): NeighborContext {
  const main = slots[0];
  if (!main) return { before: null, after: null };

  let before: { gap: number; tag: Tag } | null = null;
  let after: { gap: number; tag: Tag } | null = null;

  for (const b of blocks) {
    if (!b.projectId || b.projectId === NO_PROJECT) continue;
    const tag = tags.get(b.projectId);
    if (!tag) continue;
    const bs = +new Date(b.start);
    const be = +new Date(b.end);
    if (be <= main.start + 60_000) {
      const gap = Math.max(0, main.start - be);
      if (gap <= NEIGHBOR_MAX_GAP_MS && (!before || gap < before.gap)) {
        before = { gap, tag };
      }
    }
    if (bs >= main.end - 60_000) {
      const gap = Math.max(0, bs - main.end);
      if (gap <= NEIGHBOR_MAX_GAP_MS && (!after || gap < after.gap)) {
        after = { gap, tag };
      }
    }
  }
  return { before: before?.tag ?? null, after: after?.tag ?? null };
}

/** Zaman aralığını kısa Türkçe etiketle biçimlendirir (tek günde "09:40–10:15", çok günde "Sal 09:40–10:15"). */
export function formatSlotLabel(slot: TimeSlot, multiDay: boolean): string {
  const timeRange = `${formatTime(new Date(slot.start))}–${formatTime(new Date(slot.end))}`;
  if (!multiDay) return timeRange;
  const tIso = isoDate(today());
  if (slot.day === tIso) return `Bugün ${timeRange}`;
  const d = parseIsoDate(slot.day);
  const wd = d.toLocaleDateString("tr-TR", { weekday: "short" }).replace(/\.$/, "");
  return `${wd} ${timeRange}`;
}

/** Grubun anahtarına göre rapor pencerelerindeki zaman aralıklarını döndürür. */
export function slotsForGroup(group: UnassignedGroup, slotMap: Map<string, TimeSlot[]>): TimeSlot[] {
  return slotMap.get(group.key) ?? [];
}
