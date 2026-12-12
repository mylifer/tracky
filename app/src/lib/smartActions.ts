import type { Tag } from "../api";
import { addDays, isoDate, parseIsoDate } from "./dates";
import { fold } from "./search";

export type SmartAction =
  | {
      kind: "add-plan";
      dateIso: string;
      dayLabel: string;
      startMin: number;
      endMin: number;
      project: Tag;
      note: string;
    }
  | {
      kind: "assign-recent";
      minutes: number;
      project: Tag;
    }
  | {
      kind: "pause";
      minutes: number;
    }
  | {
      kind: "go-timesheet";
      dateIso: string;
      dayLabel: string;
    }
  | {
      kind: "go-day";
      dateIso: string;
      dayLabel: string;
    };

const MONTHS_TR: Record<string, number> = {
  ocak: 0,
  subat: 1,
  mart: 2,
  nisan: 3,
  mayis: 4,
  haziran: 5,
  temmuz: 6,
  agustos: 7,
  eylul: 8,
  ekim: 9,
  kasim: 10,
  aralik: 11,
};

const WEEKDAYS_TR: Record<string, { jsDay: number; label: string }> = {
  pazar: { jsDay: 0, label: "Pazar" },
  pazartesi: { jsDay: 1, label: "Pazartesi" },
  sali: { jsDay: 2, label: "Salı" },
  carsamba: { jsDay: 3, label: "Çarşamba" },
  persembe: { jsDay: 4, label: "Perşembe" },
  cuma: { jsDay: 5, label: "Cuma" },
  cumartesi: { jsDay: 6, label: "Cumartesi" },
};

const QUESTION_WORDS = ["kac", "sure", "butce", "fatura", "gelir", "kdv", "en cok", "kalan"];

function isProjectWordToken(foldedTok: string, projWords: Set<string>): boolean {
  const cleaned = foldedTok.replace(/[.,;:!?'"()]+$/g, "");
  if (projWords.has(cleaned)) return true;
  const stem = cleaned.split(/['’]/)[0];
  if (stem && projWords.has(stem)) return true;
  for (const pw of projWords) {
    if (pw.length >= 3 && cleaned.startsWith(pw) && /^[a-z]{1,4}$/.test(cleaned.slice(pw.length))) {
      return true;
    }
  }
  return false;
}

export function formatMinutes(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function formatDurationLabel(minutes: number): string {
  if (minutes % 60 === 0) return `${minutes / 60} saat`;
  if (minutes > 60) return `${Math.floor(minutes / 60)} sa ${minutes % 60} dk`;
  return `${minutes} dakika`;
}

function fmtShortDay(d: Date): string {
  return d.toLocaleDateString("tr-TR", { day: "numeric", month: "short" });
}

function parseClock(hStr: string, mStr?: string): number | null {
  const h = Number(hStr);
  const m = mStr ? Number(mStr) : 0;
  if (!Number.isInteger(h) || !Number.isInteger(m)) return null;
  if (h < 0 || h > 24 || m < 0 || m > 59) return null;
  if (h === 24 && m > 0) return null;
  return h * 60 + m;
}

/** Verilen metinde en uzun eşleşen projeyi bulur (Türkçe karakter duyarsız, sözcük başı sınırı zorunlu). */
function findProject(folded: string, projects: Tag[]): { project: Tag; index: number; length: number } | null {
  const sorted = [...projects]
    .filter((p) => p.kind === "project" && p.name.trim().length > 0)
    .sort((a, b) => b.name.length - a.name.length);
  let fallback: { project: Tag; index: number; length: number } | null = null;
  for (const p of sorted) {
    const needle = fold(p.name.trim());
    let from = 0;
    while (from <= folded.length - needle.length) {
      const idx = folded.indexOf(needle, from);
      if (idx < 0) break;
      from = idx + 1;
      const before = idx === 0 ? " " : folded[idx - 1];
      const after = idx + needle.length >= folded.length ? " " : folded[idx + needle.length];
      const leadOk = !/[a-z0-9]/.test(before);
      if (!leadOk) continue;
      const trailOk = !/[a-z0-9]/.test(after);
      if (trailOk) return { project: p, index: idx, length: needle.length };
      // Türkçe ekler sözcük sonuna gelir ("Trumore'a", "Trumorea"): uzun adlarda önek eşleşmesini yedekte tut.
      if (!fallback && needle.length >= 3) {
        fallback = { project: p, index: idx, length: needle.length };
      }
    }
  }
  return fallback;
}

type DayMatch = { dateIso: string; label: string; tokenRe?: RegExp };

function detectDay(folded: string, now: Date): DayMatch | null {
  if (/\bbugun(?:u|e|un|ki)?\b/.test(folded)) {
    return { dateIso: isoDate(now), label: "Bugün", tokenRe: /\bbugun(?:u|e|un|ki)?\b/g };
  }
  if (/\bdun(?:u|e|un|ki)?\b/.test(folded)) {
    const d = addDays(now, -1);
    return { dateIso: isoDate(d), label: `Dün (${fmtShortDay(d)})`, tokenRe: /\bdun(?:u|e|un|ki)?\b/g };
  }
  if (/\byarin(?:i|a|in|ki)?\b/.test(folded)) {
    const d = addDays(now, 1);
    return { dateIso: isoDate(d), label: `Yarın (${fmtShortDay(d)})`, tokenRe: /\byarin(?:i|a|in|ki)?\b/g };
  }
  const isoMatch = folded.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  if (isoMatch) {
    const d = new Date(`${isoMatch[1]}T00:00:00`);
    if (!Number.isNaN(+d) && isoDate(d) === isoMatch[1]) {
      return {
        dateIso: isoMatch[1],
        label: fmtShortDay(d),
        tokenRe: new RegExp(`\\b${isoMatch[1]}\\b`, "g"),
      };
    }
  }
  const dmMatch = folded.match(
    /\b(\d{1,2})\s+(ocak|subat|mart|nisan|mayis|haziran|temmuz|agustos|eylul|ekim|kasim|aralik)\b/,
  );
  if (dmMatch) {
    const day = Number(dmMatch[1]);
    const month = MONTHS_TR[dmMatch[2]];
    if (day >= 1 && day <= 31 && month !== undefined) {
      const d = new Date(now.getFullYear(), month, day);
      if (d.getMonth() === month && d.getDate() === day) {
        return {
          dateIso: isoDate(d),
          label: fmtShortDay(d),
          tokenRe: new RegExp(`\\b${dmMatch[1]}\\s+${dmMatch[2]}\\b`, "g"),
        };
      }
    }
  }
  for (const [key, info] of Object.entries(WEEKDAYS_TR)) {
    const re = new RegExp(`\\b${key}(?:ye|ya|yi|yu|e|a|i|u|gunu|gunune)?\\b`, "g");
    if (re.test(folded)) {
      const diff = (now.getDay() - info.jsDay + 7) % 7;
      const d = addDays(now, -diff);
      return {
        dateIso: isoDate(d),
        label: `${info.label} (${fmtShortDay(d)})`,
        tokenRe: new RegExp(`\\b${key}(?:ye|ya|yi|yu|e|a|i|u|gunu|gunune)?\\b`, "g"),
      };
    }
  }
  return null;
}

function parseDurationMinutes(amountStr: string, unit: string): number | null {
  const num = Number(amountStr.replace(",", "."));
  if (!Number.isFinite(num) || num <= 0) return null;
  const u = fold(unit);
  const mins = u.startsWith("s") ? Math.round(num * 60) : Math.round(num);
  return Math.max(1, Math.min(480, mins));
}

/**
 * ⌘K komut paletinde yazılan Türkçe doğal dil komutlarını ayrıştırır.
 * Örnekler:
 * - "14-15 Trumore toplantı" / "dün 09:30-11 Togg sprint"
 * - "son 30 dk Trumore" / "son 1 saat Kum"
 * - "20 dk duraklat" / "duraklat 45 dk"
 * - "dünü sheets'e gönder"
 * - "düne git" / "pazartesi" / "5 aralık"
 */
export function parseSmartAction(
  raw: string,
  projects: Tag[],
  now: Date = new Date(),
  defaultDayIso?: string,
): SmartAction | null {
  const trimmed = raw.trim();
  if (trimmed.length < 3) return null;
  const folded = fold(trimmed);

  // 1. Plan bloğu ekleme: saat aralığı + proje (+ isteğe bağlı gün ve açıklama)
  // ISO tarihler ("2026-12-01") içindeki "12-01" saat aralığı sanılmasın.
  const withoutIsoDates = folded.replace(/\b20\d{2}-\d{2}-\d{2}\b/g, "          ");
  const rangeRe = /\b(\d{1,2})(?:[:.](\d{2}))?\s*(?:-|–|—|\bile\b)\s*(\d{1,2})(?:[:.](\d{2}))?\b/;
  const rangeExactRe = /^\d{1,2}(?:[:.]\d{2})?\s*(?:-|–|—|\bile\b)\s*\d{1,2}(?:[:.]\d{2})?$/;
  const rangeMatch = withoutIsoDates.match(rangeRe);
  if (rangeMatch) {
    const startMin = parseClock(rangeMatch[1], rangeMatch[2]);
    const endMin = parseClock(rangeMatch[3], rangeMatch[4]);
    if (startMin !== null && endMin !== null && endMin > startMin) {
      const proj = findProject(folded, projects);
      if (proj) {
        const nowIso = isoDate(now);
        const fallbackDay: DayMatch =
          defaultDayIso && defaultDayIso !== nowIso
            ? { dateIso: defaultDayIso, label: fmtShortDay(parseIsoDate(defaultDayIso)) }
            : { dateIso: nowIso, label: "Bugün" };
        const day = detectDay(folded, now) ?? fallbackDay;
        const dayExactRe = day.tokenRe ? new RegExp(`^(?:${day.tokenRe.source})$`) : null;
        // Orijinal metinden tarih, saat aralığı, proje adı ve yardımcı fiilleri temizleyerek açıklamayı çıkar.
        const rawTokens = trimmed.split(/\s+/);
        const projWords = new Set(fold(proj.project.name).split(/\s+/));
        const kept: string[] = [];
        for (let i = 0; i < rawTokens.length; i++) {
          const tok = rawTokens[i];
          const ft = fold(tok);
          // Saat aralığı 1 ("14-15"), 2 ("14- 15" / "14 -15") ya da 3 token ("14 ile 15" / "14 - 15") olabilir.
          if (rangeExactRe.test(ft)) continue;
          if (i + 1 < rawTokens.length && rangeExactRe.test(fold(`${rawTokens[i]} ${rawTokens[i + 1]}`))) {
            i += 1;
            continue;
          }
          if (
            i + 2 < rawTokens.length &&
            rangeExactRe.test(fold(`${rawTokens[i]} ${rawTokens[i + 1]} ${rawTokens[i + 2]}`))
          ) {
            i += 2;
            continue;
          }
          if (dayExactRe && dayExactRe.test(ft)) continue;
          if (i + 1 < rawTokens.length && dayExactRe && dayExactRe.test(fold(`${rawTokens[i]} ${rawTokens[i + 1]}`))) {
            i += 1;
            continue;
          }
          if (isProjectWordToken(ft, projWords)) continue;
          if (/^(ekle|planla|plan|blogu|blok|olustur|yaz|kaydet)$/.test(ft)) continue;
          kept.push(tok);
        }
        return {
          kind: "add-plan",
          dateIso: day.dateIso,
          dayLabel: day.label,
          startMin,
          endMin,
          project: proj.project,
          note: kept.join(" ").trim(),
        };
      }
    }
  }

  // 1b. Başlangıç saati + süre ile plan bloğu: "10:00 45dk SD App toplantı", "dün 09.30 1.5 saat SD App"
  const startDurRe = /\b(\d{1,2})[:.](\d{2})\s+(\d+(?:[.,]\d+)?)\s*(dk|dakika|saat|sa)\b/;
  const startDurExactRe = /^\d{1,2}[:.]\d{2}\s+\d+(?:[.,]\d+)?\s*(?:dk|dakika|saat|sa)$/;
  const startDurMatch = withoutIsoDates.match(startDurRe);
  if (startDurMatch) {
    const startMin = parseClock(startDurMatch[1], startDurMatch[2]);
    const durMin = parseDurationMinutes(startDurMatch[3], startDurMatch[4]);
    if (startMin !== null && durMin !== null) {
      const endMin = Math.min(24 * 60, startMin + durMin);
      const proj = findProject(folded, projects);
      if (proj && endMin > startMin) {
        const nowIso = isoDate(now);
        const fallbackDay: DayMatch =
          defaultDayIso && defaultDayIso !== nowIso
            ? { dateIso: defaultDayIso, label: fmtShortDay(parseIsoDate(defaultDayIso)) }
            : { dateIso: nowIso, label: "Bugün" };
        const day = detectDay(folded, now) ?? fallbackDay;
        const dayExactRe = day.tokenRe ? new RegExp(`^(?:${day.tokenRe.source})$`) : null;
        const rawTokens = trimmed.split(/\s+/);
        const projWords = new Set(fold(proj.project.name).split(/\s+/));
        const kept: string[] = [];
        for (let i = 0; i < rawTokens.length; i++) {
          const tok = rawTokens[i];
          const ft = fold(tok);
          if (i + 1 < rawTokens.length && startDurExactRe.test(fold(`${rawTokens[i]} ${rawTokens[i + 1]}`))) {
            i += 1;
            continue;
          }
          if (
            i + 2 < rawTokens.length &&
            startDurExactRe.test(fold(`${rawTokens[i]} ${rawTokens[i + 1]} ${rawTokens[i + 2]}`))
          ) {
            i += 2;
            continue;
          }
          if (dayExactRe && dayExactRe.test(ft)) continue;
          if (i + 1 < rawTokens.length && dayExactRe && dayExactRe.test(fold(`${rawTokens[i]} ${rawTokens[i + 1]}`))) {
            i += 1;
            continue;
          }
          if (isProjectWordToken(ft, projWords)) continue;
          if (/^(ekle|planla|plan|blogu|blok|olustur|yaz|kaydet)$/.test(ft)) continue;
          kept.push(tok);
        }
        return {
          kind: "add-plan",
          dateIso: day.dateIso,
          dayLabel: day.label,
          startMin,
          endMin,
          project: proj.project,
          note: kept.join(" ").trim(),
        };
      }
    }
  }

  // 2. Son süreyi projeye ata veya doğrudan blok olarak kaydet:
  // "son 30 dk Trumore" (ata) vs "son 45 dk Trumore API revizyonu blok" (onaylı blok oluştur)
  const recentMatch = folded.match(/\bson\s+(\d+(?:[.,]\d+)?)\s*(dk|dakika|saat|sa|s)\b/);
  if (recentMatch) {
    const minutes = parseDurationMinutes(recentMatch[1], recentMatch[2]);
    const proj = findProject(folded, projects);
    if (minutes && proj) {
      if (/\b(blok|blogu|plan|planla)\b/.test(folded)) {
        const curMin = now.getHours() * 60 + now.getMinutes();
        const endMin = Math.min(24 * 60, Math.floor(curMin / 5) * 5);
        const dur = Math.max(5, Math.round(minutes / 5) * 5);
        const startMin = Math.max(0, endMin - dur);
        if (endMin >= 5 && endMin > startMin) {
          const rawTokens = trimmed.split(/\s+/);
          const projWords = new Set(fold(proj.project.name).split(/\s+/));
          const recentExactRe = /^son\s+\d+(?:[.,]\d+)?\s*(?:dk|dakika|saat|sa|s)$/;
          const kept: string[] = [];
          for (let i = 0; i < rawTokens.length; i++) {
            const tok = rawTokens[i];
            const ft = fold(tok);
            if (i + 1 < rawTokens.length && recentExactRe.test(fold(`${rawTokens[i]} ${rawTokens[i + 1]}`))) {
              i += 1;
              continue;
            }
            if (
              i + 2 < rawTokens.length &&
              recentExactRe.test(fold(`${rawTokens[i]} ${rawTokens[i + 1]} ${rawTokens[i + 2]}`))
            ) {
              i += 2;
              continue;
            }
            if (isProjectWordToken(ft, projWords)) continue;
            if (/^(ekle|planla|plan|blogu|blok|olustur|yaz|kaydet)$/.test(ft)) continue;
            kept.push(tok);
          }
          return {
            kind: "add-plan",
            dateIso: isoDate(now),
            dayLabel: "Bugün",
            startMin,
            endMin,
            project: proj.project,
            note: kept.join(" ").trim(),
          };
        }
      }
      return {
        kind: "assign-recent",
        minutes: Math.max(5, minutes),
        project: proj.project,
      };
    }
  }

  // 3. Özel süreyle duraklat: "20 dk duraklat", "duraklat 45 dk", "2 saat mola"
  if (/\b(duraklat|mola|dur)\b/.test(folded)) {
    const durMatch = folded.match(/\b(\d+(?:[.,]\d+)?)\s*(dk|dakika|saat|sa|s)\b/);
    if (durMatch) {
      const minutes = parseDurationMinutes(durMatch[1], durMatch[2]);
      if (minutes) {
        return { kind: "pause", minutes };
      }
    }
  }

  // 4. Zaman çizelgesini aç / Sheets'e gönder: "dünü sheets'e gönder", "bugünü gönder"
  if (
    /\b(gonder|aktar)\b/.test(folded) ||
    (/\b(sheets?e?|cizelge\w*)\b/.test(folded) && /\b(dun\w*|bugun\w*)\b/.test(folded))
  ) {
    const day = detectDay(folded, now) ?? { dateIso: isoDate(now), label: "Bugün" };
    return {
      kind: "go-timesheet",
      dateIso: day.dateIso,
      dayLabel: day.label,
    };
  }

  // 5. Belirli bir güne git: "düne git", "pazartesi", "5 aralık", "2026-12-01"
  const isQuestion = QUESTION_WORDS.some((w) => folded.includes(w)) || /\b(saat|toplanti)\b/.test(folded);
  if (!isQuestion) {
    const day = detectDay(folded, now);
    if (day) {
      // Sadece tarih/gün + isteğe bağlı "git" / "ac" / "goster" içeriyorsa (proje/arama sorgusuyla çakışmasın)
      const leftover = folded
        .replace(day.tokenRe ?? /$^/, "")
        .replace(/\b(git|ac|goster|gunu|gunune|gun)\b/g, "")
        .trim();
      if (leftover.length === 0) {
        return {
          kind: "go-day",
          dateIso: day.dateIso,
          dayLabel: day.label,
        };
      }
    }
  }

  return null;
}
