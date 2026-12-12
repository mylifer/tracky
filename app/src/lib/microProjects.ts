import type { MicroProject, PlanBlock, TimesheetEntry } from "../api";
import { NO_PROJECT } from "../api";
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
  /** Otomatik olarak aynı kümede birleştirilen benzer başlıklar. */
  mergedLabels?: string[];
  /** Kısa açıklama (ör. "3 benzer başlık otomatik birleştirildi"). */
  reason?: string;
};

export type SmartAbsorbSuggestion = {
  targetId: string;
  targetName: string;
  targetColor: number;
  /** Hedef alt projenin anahtar sözcüklerine eklenecek yeni terimler. */
  keywordsToAdd: string[];
  /** Bu öneride yakalanan başlıklar. */
  variants: string[];
  seconds: number;
  blockCount: number;
  reason: string;
  /** Yüksek güvenli eşleşmeler (%85+ ortak geçiş veya doğrudan benzerlik) kullanıcıya sorulmadan otomatik uygulanır. */
  confidence: "high" | "medium";
};

export type SmartExistingMerge = {
  keepId: string;
  keepName: string;
  keepColor: number;
  absorbIds: string[];
  absorbNames: string[];
  reason: string;
};

export type SmartUnassignedTransfer = {
  blockId: string;
  start: string;
  end: string;
  note: string;
  seconds: number;
  matchedMicroId: string | null;
  matchedMicroName: string;
  matchedMicroColor: number;
};

export type SmartMicroAnalysis = {
  /** Mevcut alt projeler arasında tespit edilen çakışan/tekrar gruplar. */
  existingMerges: SmartExistingMerge[];
  /** Mevcut alt projeye katılması önerilen eşleşmeyen başlık kümeleri. */
  absorbSuggestions: SmartAbsorbSuggestion[];
  /** Otomatik kümelenmiş yeni alt proje önerileri. */
  newClusters: MicroSuggestion[];
  /** Projesiz onaylı bloklardan bu projeye otomatik aktarılabilecek olanlar. */
  unassignedTransfers: SmartUnassignedTransfer[];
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

/** Tek başına ayırt edici ürün/alt proje adı olmayan genel görev/toplantı sözcükleri (folded). */
const GENERIC_TOKENS = new Set([
  "toplanti",
  "meeting",
  "sync",
  "standup",
  "daily",
  "haftalik",
  "weekly",
  "gunluk",
  "genel",
  "calisma",
  "working",
  "work",
  "destek",
  "support",
  "inceleme",
  "review",
  "planlama",
  "planning",
  "plan",
  "mola",
  "break",
  "ui",
  "ux",
  "design",
  "tasarim",
  "ekran",
  "ekrani",
  "ekranlari",
  "ana",
  "revizyon",
  "revizyonu",
  "guncelleme",
  "guncellemesi",
  "faz",
  "phase",
  "sprint",
  "prep",
  "final",
  "finalization",
  "demo",
  "mode",
  "app",
  "web",
  "mobile",
  "page",
  "pages",
  "subpage",
  "subpages",
  "intro",
  "debrief",
  "alignment",
  "narrative",
  "session",
  "product",
  "part",
  "version",
  "exec",
  "business",
  "content",
  "visual",
  "communication",
  "gosterimi",
  "gosterim",
  "sunum",
  "hazirlik",
  "check",
  "delivery",
  "internal",
  "task",
  "update",
  "and",
  "for",
  "the",
  "with",
  "from",
  "into",
  "ve",
  "ile",
  "icin",
  "yeni",
  "new",
  "round",
  "int",
  "overview",
  "chart",
  "make",
  "feature",
  "features",
  "paid",
  "flow",
  "akisi",
  "akis",
  "live",
  "watch",
  "stream",
  "kick",
  "youtube",
  "spotify",
  "twitch",
  "netflix",
  "chrome",
  "figma",
  "arc",
  "safari",
  "fri",
  "mon",
  "tue",
  "wed",
  "thu",
  "sat",
  "sun",
]);

/** Son ek olarak kısaltma üretiminde korunabilecek ürün türü sözcükleri (örn. Smart Device App -> SD App). */
const ACRONYM_TAIL_WORDS = new Set(["app", "portal", "web", "mobile", "page", "tool", "platform", "system"]);

/** Rutin toplantı, 1:1 veya tarayıcı eğlence sekmesi gibi alt proje olmayan kalıplar (folded). */
const NOISE_NOTE_PATTERNS = [
  /^(?:1\s*[:/-]\s*1|one\s+on\s+one)\b/,
  /\b(?:weekly\s+(?:delivery\s+)?plan|plan\s+check|internal\s+sync|task\s+update|standup|retrospective|daily\s+sync)\b/,
  /\b(?:watch\s+live|live\s+on\s+kick|twitch|youtube|spotify|netflix)\b/,
];

/** Sondan temizlenecek genel görev/faz/tasarım ekleri (folded karşılaştırma ile; Türkçe ı/İ uyumlu). */
const TRAILING_NOISE_PHRASES: string[][] = [
  ["ui", "ux"],
  ["ux", "gosterimi"],
  ["ux", "gosterim"],
  ["demo", "mode"],
  ["ana", "ekran"],
  ["int", "sync"],
  ["ui", "sync"],
  ["exec", "version"],
  ["business", "part"],
  ["content", "prep"],
  ["visual", "design"],
  ["communication", "design"],
  ["final", "review"],
  ["final", "round"],
  ["product", "session"],
  ["subpages"],
  ["subpage"],
  ["page"],
  ["pages"],
  ["ui"],
  ["ux"],
  ["design"],
  ["tasarim"],
  ["tasarimi"],
  ["sync"],
  ["review"],
  ["intro"],
  ["debrief"],
  ["alignment"],
  ["finalization"],
  ["final"],
  ["working"],
  ["narrative"],
  ["prep"],
  ["revizyon"],
  ["revizyonu"],
  ["guncelleme"],
  ["guncellemesi"],
  ["toplanti"],
  ["meeting"],
  ["planlama"],
  ["planning"],
  ["hazirlik"],
];

function tokenize(folded: string): string[] {
  return folded.split(/[^a-z0-9]+/).filter(Boolean);
}

function compact(folded: string): string {
  return folded.replace(/[^a-z0-9]+/g, "");
}

function isVersionOrNumber(tok: string): boolean {
  return /^(?:\d+|v\d+(?:\.\d+)?|q[1-4]|faz\d+|phase\d+)$/.test(tok);
}

function buildParentTokenSet(parentProjectName?: string, microProjects?: MicroProject[]): Set<string> {
  const set = new Set<string>();
  if (parentProjectName) {
    for (const t of tokenize(fold(parentProjectName))) {
      if (t.length >= 2) set.add(t);
    }
  } else if (microProjects && microProjects.length >= 2) {
    // Ana proje adı verilmediyse ve birden çok alt proje aynı ilk sözcükle başlıyorsa (örn. "Trumore ...") çıkar.
    const counts = new Map<string, number>();
    for (const mp of microProjects) {
      const toks = tokenize(fold(mp.name));
      if (toks.length >= 2 && toks[0].length >= 4 && !GENERIC_TOKENS.has(toks[0])) {
        counts.set(toks[0], (counts.get(toks[0]) ?? 0) + 1);
      }
    }
    for (const [tok, count] of counts) {
      if (count >= 2) set.add(tok);
    }
  }
  return set;
}

function stripParentTokens(tokens: string[], parentSet: Set<string>): string[] {
  if (parentSet.size === 0 || tokens.length <= 1) return tokens;
  const filtered = tokens.filter((t) => !parentSet.has(t));
  return filtered.length > 0 ? filtered : tokens;
}

function distinctiveTokens(folded: string, parentSet?: Set<string>): string[] {
  const toks = tokenize(folded);
  return toks.filter((t) => {
    if (t.length < 2) return false;
    if (GENERIC_TOKENS.has(t)) return false;
    if (isVersionOrNumber(t)) return false;
    if (parentSet?.has(t)) return false;
    return true;
  });
}

/** Sınırlı Damerau-Levenshtein mesafesi (yazım hatası ve harf yer değişimi toleransı). */
function damerauLevenshtein(a: string, b: string, maxDist = 2): number {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;
  if (a === b) return 0;

  const dp: number[][] = Array.from({ length: la + 1 }, () => new Array<number>(lb + 1).fill(0));
  for (let i = 0; i <= la; i++) dp[i][0] = i;
  for (let j = 0; j <= lb; j++) dp[0][j] = j;

  for (let i = 1; i <= la; i++) {
    let rowMin = maxDist + 1;
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
  }
  return dp[la][lb];
}

/** İki ayırt edici sözcüğün yazım hatası veya Türkçe ek ile aynı kök olup olmadığını sınar. */
function tokensFuzzyEqual(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length < 5 || b.length < 5) return false;
  // Türkçe ek toleransı (örn. "pitchdeck" ~ "pitchdecki", "pitchdeckte", "chargingde")
  if (b.startsWith(a) && b.length - a.length <= 4) return true;
  if (a.startsWith(b) && a.length - b.length <= 4) return true;
  // Yazım hatası toleransı (ilk harf aynı olmalı — "share"/"charge" gibi sahte eşleşmeleri önler)
  if (a[0] !== b[0]) return false;
  const maxDist = Math.min(a.length, b.length) >= 8 ? 2 : 1;
  return damerauLevenshtein(a, b, maxDist) <= maxDist;
}

/** Çok sözcüklü ürün adından doğal kısaltmalar üretir (ör. "Smart Device App" -> "sd app", "sd"; "Driver Experience" -> "dx"). */
function deriveAcronymsFromTokens(tokens: string[]): string[] {
  const out = new Set<string>();
  if (tokens.length < 2) return [];

  const last = tokens[tokens.length - 1];
  // 1) "Smart Device App" -> leading ["smart", "device"] + tail "app" => "sd app", "sd"
  if (tokens.length >= 3 && ACRONYM_TAIL_WORDS.has(last)) {
    const lead = tokens.slice(0, -1).filter((t) => !isVersionOrNumber(t));
    if (lead.length >= 2) {
      const ac = lead.map((t) => t[0]).join("");
      if (ac.length >= 2 && !GENERIC_TOKENS.has(ac)) {
        out.add(`${ac} ${last}`);
        out.add(ac);
      }
    }
  }

  // 2) "Driver Experience" -> "dx" (Experience / Exchange -> X kuralı; "ux" genel olduğu için elenir)
  if (tokens.length === 2 && (tokens[1] === "experience" || tokens[1] === "exchange")) {
    const ac = `${tokens[0][0]}x`;
    if (!GENERIC_TOKENS.has(ac)) out.add(ac);
  }

  // 3) 2 ayırt edici uzun sözcük: "Smart Device" -> "sd"
  if (tokens.length === 2 && tokens[0].length >= 4 && tokens[1].length >= 4) {
    if (!GENERIC_TOKENS.has(tokens[0]) && !GENERIC_TOKENS.has(tokens[1])) {
      const ac = `${tokens[0][0]}${tokens[1][0]}`;
      if (!GENERIC_TOKENS.has(ac)) out.add(ac);
    }
  }

  // 4) 3+ sözcük baş harfleri: "Smart Device App" -> "sda"
  if (tokens.length >= 3 && tokens.length <= 5) {
    const ac = tokens.map((t) => t[0]).join("");
    if (ac.length >= 3 && !GENERIC_TOKENS.has(ac)) out.add(ac);
  }

  return [...out];
}

function hasBoundary(haystack: string, idx: number, len: number): boolean {
  const before = idx === 0 ? " " : haystack[idx - 1];
  const after = idx + len >= haystack.length ? " " : haystack[idx + len];
  return !/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after);
}

function hasBoundedSubstring(haystack: string, needle: string): boolean {
  if (!needle) return false;
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, from);
    if (idx < 0) return false;
    if (hasBoundary(haystack, idx, needle.length)) return true;
    from = idx + 1;
  }
  return false;
}

type NeedleSpec = {
  text: string;
  compactKey: string;
  tokens: string[];
  distinctive: string[];
  kind: "explicit" | "core" | "acronym";
  strictBoundary: boolean;
  /** Kısaltmaların gerçek ürün adının uzunluğunu yansıtması için etkin uzunluk. */
  effectiveLen: number;
};

type CompiledMicro = {
  mp: MicroProject;
  needles: NeedleSpec[];
};

function compileMicroProjects(microProjects: MicroProject[], parentProjectName?: string): CompiledMicro[] {
  const parentSet = buildParentTokenSet(parentProjectName, microProjects);
  const raw = microProjects.map((mp) => {
    const seen = new Map<string, NeedleSpec>();
    const add = (text: string, kind: NeedleSpec["kind"], strictBoundary: boolean, effectiveLen = text.length) => {
      const cleaned = text.trim();
      if (cleaned.length < 2) return;
      const prev = seen.get(cleaned);
      if (prev && prev.kind === "explicit") return;
      const toks = tokenize(cleaned);
      seen.set(cleaned, {
        text: cleaned,
        compactKey: compact(cleaned),
        tokens: toks,
        distinctive: distinctiveTokens(cleaned, parentSet),
        kind,
        strictBoundary: strictBoundary || cleaned.length <= 4,
        effectiveLen,
      });
    };

    const explicitSources = [mp.name, ...mp.keywords].map((k) => fold(k.trim())).filter((k) => k.length >= 2);
    for (const src of explicitSources) {
      add(src, "explicit", src.length < 3, src.length);
      const toks = tokenize(src);
      const coreToks = stripParentTokens(toks, parentSet);
      if (coreToks.length < toks.length) {
        const coreText = coreToks.join(" ");
        const coreDist = distinctiveTokens(coreText, parentSet);
        if (coreDist.length > 0 && coreText.length >= 3) {
          add(coreText, "core", coreText.length < 3, coreText.length);
        }
      }
    }

    // Doğal kısaltmaları yalnız ana addan (ve ana proje öneki temizlenmiş biçiminden) türet.
    const nameFold = fold(mp.name.trim());
    const nameToks = tokenize(nameFold);
    const coreNameToks = stripParentTokens(nameToks, parentSet);
    const coreLen = Math.max(8, coreNameToks.join(" ").length);
    for (const ac of deriveAcronymsFromTokens(coreNameToks)) {
      // Multi-word acronym (örn. "sd app") tek harf kısaltmadan daha güçlüdür.
      const effLen = ac.includes(" ") ? Math.min(coreLen, Math.max(10, ac.length + 4)) : Math.min(8, ac.length + 4);
      add(ac, "acronym", true, effLen);
    }

    return { mp, needles: [...seen.values()] };
  });

  // İki farklı alt projenin ortak ürettiği belirsiz 2 harflik örtük kısaltmaları temizle.
  const shortAcronymOwners = new Map<string, number>();
  for (const item of raw) {
    const localShort = new Set<string>();
    for (const n of item.needles) {
      if (n.kind === "acronym" && n.text.length <= 2) localShort.add(n.text);
    }
    for (const s of localShort) {
      shortAcronymOwners.set(s, (shortAcronymOwners.get(s) ?? 0) + 1);
    }
  }
  for (const item of raw) {
    item.needles = item.needles.filter(
      (n) => !(n.kind === "acronym" && n.text.length <= 2 && (shortAcronymOwners.get(n.text) ?? 0) > 1),
    );
  }
  return raw;
}

function scoreNoteAgainstCompiled(
  hay: string,
  compiled: CompiledMicro[],
  parentSet: Set<string>,
): { mp: MicroProject; score: number } | null {
  const hayTokens = tokenize(hay);
  if (hayTokens.length === 0) return null;

  // Başlangıç öznesi: ilk ayırıcıdan (//, -, :) önceki kısım veya ilk 2 sözcük.
  const leadCut = hay.search(/\s*(?:\/\/|[-–—:|·])\s*/);
  const leadEnd = leadCut > 0 ? leadCut : Math.min(hay.length, 24);
  const hayDistinctive = distinctiveTokens(hay, parentSet);

  // Bitişik 1, 2 ve 3 sözcüklü boşluksuz birleşimler ("pitch deck" -> "pitchdeck", "sd app" -> "sdapp").
  const joinedSpans: { key: string; tokenIdx: number }[] = [];
  for (let i = 0; i < hayTokens.length; i++) {
    joinedSpans.push({ key: hayTokens[i], tokenIdx: i });
    if (i + 1 < hayTokens.length) joinedSpans.push({ key: hayTokens[i] + hayTokens[i + 1], tokenIdx: i });
    if (i + 2 < hayTokens.length) {
      joinedSpans.push({ key: hayTokens[i] + hayTokens[i + 1] + hayTokens[i + 2], tokenIdx: i });
    }
  }

  let best: { mp: MicroProject; score: number } | null = null;
  const offer = (mp: MicroProject, score: number) => {
    if (!best || score > best.score) best = { mp, score };
  };

  for (const { mp, needles } of compiled) {
    for (const needle of needles) {
      const kindBonus = needle.kind === "explicit" ? 20 : needle.kind === "core" ? 10 : 0;

      // 1) Doğrudan alt dize eşleşmesi (kelime başı zorunlu + kelime sınırı + konu başı konumu bonusu)
      let from = 0;
      while (from <= hay.length - needle.text.length) {
        const idx = hay.indexOf(needle.text, from);
        if (idx < 0) break;
        from = idx + 1;
        if (idx > 0 && /[a-z0-9]/.test(hay[idx - 1])) continue;
        const exact = hasBoundary(hay, idx, needle.text.length);
        if (needle.strictBoundary && !exact) continue;
        const inLead = idx === 0 || idx < leadEnd;
        const posBonus = idx === 0 ? 45 : inLead ? 20 : 0;
        offer(mp, needle.effectiveLen * 10 + (exact ? 12 : 0) + kindBonus + posBonus);
      }

      // 2) Boşluk/tire duyarsız tam sözcük bloğu eşleşmesi ("Pitch Deck" <-> "Pitchdeck", "SD-App" <-> "SDApp")
      if (needle.compactKey.length >= 4 && !GENERIC_TOKENS.has(needle.compactKey)) {
        for (const span of joinedSpans) {
          if (span.key !== needle.compactKey) continue;
          const posBonus = span.tokenIdx === 0 ? 40 : span.tokenIdx <= 2 ? 18 : 0;
          offer(mp, needle.compactKey.length * 10 + 10 + kindBonus + posBonus);
          break;
        }
      }

      // 3) Yazım hatası ve Türkçe ek toleransı (yalnız ayırt edici >=5 harfli sözcüklerde)
      if (needle.kind !== "acronym" && needle.distinctive.length > 0 && needle.distinctive.length <= 2) {
        const hasLongDistinctive = needle.distinctive.some((d) => d.length >= 5);
        if (hasLongDistinctive && hayDistinctive.length > 0) {
          const allMatched = needle.distinctive.every((d) => hayDistinctive.some((h) => tokensFuzzyEqual(d, h)));
          if (allMatched) {
            const totalChars = needle.distinctive.reduce((s, d) => s + d.length, 0);
            const firstAtLead = hayTokens.slice(0, 2).some((h) => tokensFuzzyEqual(needle.distinctive[0], h));
            offer(mp, totalChars * 8 + kindBonus + (firstAtLead ? 20 : 0));
          }
        }
      }
    }
  }

  return best;
}

/**
 * Zaman bloğu notunu en uygun mikro projeyle akıllı olarak eşleştirir:
 * - Türkçe karakter duyarsız tam/anahtar eşleşme
 * - Ana proje adını temizleyip çekirdek eşleşme ("Trumore Onboarding" <-> "Onboarding UI/UX")
 * - Boşluk/tire duyarsız eşleşme ("Pitchdeck" <-> "Pitch Deck")
 * - Çok sözcüklü adlardan doğal kısaltma ("Smart Device App" <-> "SD App", "Driver Experience" <-> "DX")
 * - Yazım hatası ve Türkçe ek toleransı ("Pitchdek" / "Pitchdeck'i" <-> "Pitchdeck")
 */
export function matchMicroProject(
  note: string,
  microProjects: MicroProject[],
  parentProjectName?: string,
): MicroProject | null {
  const hay = fold(note.trim());
  if (!hay || microProjects.length === 0) return null;
  const parentSet = buildParentTokenSet(parentProjectName, microProjects);
  const compiled = compileMicroProjects(microProjects, parentProjectName);
  return scoreNoteAgainstCompiled(hay, compiled, parentSet)?.mp ?? null;
}

/**
 * Pencere başlığını tüm projelerdeki tanımlı alt projelerle karşılaştırıp otomatik proje ve alt proje adı önerir.
 * Gün planı "Öner" akışında geçmiş örnek olmasa bile yeni pencereleri doğru projeye aktarmak için kullanılır.
 */
export function routeWindowByMicroProjects(
  title: string,
  allMicroProjects: Record<string, MicroProject[]>,
  projectNames?: ReadonlyMap<string, string>,
): { projectId: string; microName: string } | null {
  const hay = fold(title.trim());
  if (!hay) return null;
  let best: { projectId: string; microName: string; score: number } | null = null;
  for (const [projectId, items] of Object.entries(allMicroProjects)) {
    if (!items || items.length === 0) continue;
    const pName = projectNames?.get(projectId);
    const parentSet = buildParentTokenSet(pName, items);
    const compiled = compileMicroProjects(items, pName);
    const hit = scoreNoteAgainstCompiled(hay, compiled, parentSet);
    // Pencere başlıklarında yanlış yönlendirmeyi önlemek için yüksek güven eşiği uygula.
    if (hit && hit.score >= 85 && (!best || hit.score > best.score)) {
      best = { projectId, microName: hit.mp.name, score: hit.score };
    }
  }
  return best ? { projectId: best.projectId, microName: best.microName } : null;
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
  projectName?: string,
  partial = true,
  clipRange?: { fromMs: number; toMs: number },
): MicroSeriesReport {
  const n = Math.max(1, count);
  const buckets: MicroBucket[] = [];

  if (granularity === "week") {
    const curStart = startOfWeek(nowDate);
    for (let i = 0; i < n; i++) {
      const s = addDays(curStart, (i - (n - 1)) * 7);
      const e = addDays(s, 7);
      const isCurrent = partial && i === n - 1;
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
      const isCurrent = partial && i === n - 1;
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

  const fromMs = clipRange ? Math.max(buckets[0].startMs, clipRange.fromMs) : buckets[0].startMs;
  const toMs = clipRange ? Math.min(buckets[n - 1].endMs, clipRange.toMs) : buckets[n - 1].endMs;
  const merged = toMs > fromMs ? mergeBlocks(blocks, tsEntries, projectId, fromMs, toMs) : [];
  const parentSet = buildParentTokenSet(projectName, microProjects);
  const compiled = compileMicroProjects(microProjects, projectName);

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
    const hay = fold(b.note.trim());
    const hit = hay && compiled.length > 0 ? (scoreNoteAgainstCompiled(hay, compiled, parentSet)?.mp ?? null) : null;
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
    const doneEnd = partial ? n - 1 : n;
    const done = firstActive < 0 || firstActive >= doneEnd ? [] : entry.values.slice(firstActive, doneEnd);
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
  if (!Number.isFinite(e.hours) || e.hours <= 0) return null;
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
  const rawStart = +new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m, 0);
  const rawEnd = rawStart + secs * 1000;
  const start = Math.max(rawStart, fromMs);
  const end = Math.min(rawEnd, toMs);
  const clippedSecs = Math.round((end - start) / 1000);
  if (clippedSecs <= 0) return null;
  return {
    id: `ts-${e.date}-${idx}`,
    start,
    end,
    seconds: clippedSecs,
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
  const planDates = new Set<string>();
  for (const b of plan) {
    planDates.add(isoDate(new Date(b.start)));
    if (b.end > b.start) planDates.add(isoDate(new Date(b.end - 1)));
  }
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
  projectName?: string,
): MicroProjectReport {
  const cur = mergeBlocks(curBlocks, curTimesheet, projectId, curFromMs, curToMs);
  const prev = mergeBlocks(prevBlocks, prevTimesheet, projectId, prevFromMs, prevToMs);
  const parentSet = buildParentTokenSet(projectName, microProjects);
  const compiled = compileMicroProjects(microProjects, projectName);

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
    const hay = fold(b.note.trim());
    const hit = hay && compiled.length > 0 ? (scoreNoteAgainstCompiled(hay, compiled, parentSet)?.mp ?? null) : null;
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
    const hay = fold(b.note.trim());
    const hit = hay && compiled.length > 0 ? (scoreNoteAgainstCompiled(hay, compiled, parentSet)?.mp ?? null) : null;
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

/** Ham nottan sondaki genel tasarım/faz/toplantı eklerini Türkçe-duyarsız olarak temizler. */
function cleanSegmentText(seg: string): string {
  const trimmed = seg.trim().replace(/^["'([{\s]+|["')\]}\s.,;!?]+$/g, "");
  if (!trimmed) return "";
  // Orijinal sözcükleri koruyarak sondan gürültü eklerini soy ("SD App Subpages Uı/UX" -> "SD App")
  const words = trimmed.split(/\s+/).filter(Boolean);
  let changed = true;
  while (changed && words.length > 1) {
    changed = false;
    // Sondaki "Faz 1", "Phase 2", "v2", "V9", "2026" gibi sürüm/faz belirteçlerini soy
    const lastFold = fold(words[words.length - 1]);
    const prevFold = words.length >= 2 ? fold(words[words.length - 2]) : "";
    if (
      (prevFold === "faz" || prevFold === "phase" || prevFold === "sprint" || prevFold === "part") &&
      /^#?\d+$/.test(lastFold) &&
      words.length > 2
    ) {
      words.splice(words.length - 2, 2);
      changed = true;
      continue;
    }
    if (isVersionOrNumber(lastFold) && words.length > 1) {
      words.pop();
      changed = true;
      continue;
    }

    // Sondaki 2 veya 1 sözcüklü genel ifadeleri soy (örn. "UI/UX", "Uı/UX", "Design", "Subpages", "Sync")
    const lastSplit = tokenize(lastFold);
    if (lastSplit.length === 2 && lastSplit[0] === "ui" && lastSplit[1] === "ux") {
      words.pop();
      changed = true;
      continue;
    }
    for (const phrase of TRAILING_NOISE_PHRASES) {
      if (words.length <= phrase.length) continue;
      let ok = true;
      for (let k = 0; k < phrase.length; k++) {
        const w = words[words.length - phrase.length + k];
        if (fold(w).replace(/[^a-z0-9]/g, "") !== phrase[k]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        words.splice(words.length - phrase.length, phrase.length);
        changed = true;
        break;
      }
    }
  }
  return words.join(" ").trim();
}

/**
 * Bir nottan en anlamlı alt proje adayını çıkarır; tarayıcı profil eklerini,
 * rutin toplantıları ("1:1", "Weekly delivery plan") ve gürültüyü eler.
 */
function extractSmartCandidate(
  rawNote: string,
  parentSet: Set<string>,
): { label: string; suspiciousNoise: boolean } | null {
  const trimmed = rawNote.trim();
  if (!trimmed) return null;

  const fullFold = fold(trimmed);
  if (NOISE_NOTE_PATTERNS.some((re) => re.test(fullFold))) return null;

  // Tarayıcı profil eki tespiti ("... — Kaan", "... - Google Chrome")
  const hasBrowserProfileSuffix = /\s+—\s+[\p{L}]{2,20}$/u.test(trimmed);
  const withoutProfile = trimmed
    .replace(/\s+—\s+[\p{L}]{2,20}$/u, "")
    .replace(/\s+[-–—|]\s+(?:Google Chrome|Chrome|Arc|Safari|Firefox|Figma|Slack|Notion|Cursor)$/i, "")
    .trim();
  if (!withoutProfile) return null;

  // Parçalara ayır ve en yüksek ayırt edici sinyale sahip parçayı seç ("Toplantı - SD App" -> "SD App")
  const segments = withoutProfile
    .split(/\s*(?:\/\/|\s[-–—]\s|:\s+|\s\|\s|\s·\s)\s*/)
    .map(cleanSegmentText)
    .filter((s) => s.length >= 2 && s.length <= 44 && s.split(/\s+/).length <= 4);

  let bestSeg: { label: string; score: number } | null = null;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const f = fold(seg);
    if (NOISE_NOTE_PATTERNS.some((re) => re.test(f))) continue;
    const dist = distinctiveTokens(f, parentSet);
    if (dist.length === 0) continue;
    // İlk parça hafif öncelikli; ancak ilk parça jenerikse sonraki ayırt edici parça kazanır.
    const score = dist.length * 20 + Math.min(20, dist.join("").length) + (i === 0 ? 5 : 0);
    if (!bestSeg || score > bestSeg.score) {
      bestSeg = { label: seg, score };
    }
  }
  if (!bestSeg) return null;

  // Alfanümerik rastgele model kodu ("H3600P") veya tarayıcı profilinden gelen tek seferlik sekme başlığı mı?
  const dist = distinctiveTokens(fold(bestSeg.label), parentSet);
  const looksLikeCode = dist.length === 1 && /\d/.test(dist[0]) && /[a-z]/.test(dist[0]) && dist[0].length >= 4;
  return {
    label: bestSeg.label,
    suspiciousNoise: hasBrowserProfileSuffix || looksLikeCode,
  };
}

/** İki aday başlığın aynı alt projeye ait olup olmadığını sınar (otomatik kümeleme). */
function areCandidatesSimilar(aLabel: string, bLabel: string, parentSet: Set<string>): boolean {
  const aFold = fold(aLabel);
  const bFold = fold(bLabel);
  if (aFold === bFold) return true;

  const aCoreToks = stripParentTokens(tokenize(aFold), parentSet);
  const bCoreToks = stripParentTokens(tokenize(bFold), parentSet);
  const aCompact = aCoreToks.join("");
  const bCompact = bCoreToks.join("");
  if (aCompact.length >= 2 && aCompact === bCompact) return true;
  if (aCompact.length >= 5 && bCompact.length >= 5 && tokensFuzzyEqual(aCompact, bCompact)) return true;

  // Kısaltma eşleşmesi ("SD App" <-> "Smart Device App", "DX" <-> "Driver Experience")
  const aAcronyms = new Set(deriveAcronymsFromTokens(aCoreToks).map((x) => compact(x)));
  const bAcronyms = new Set(deriveAcronymsFromTokens(bCoreToks).map((x) => compact(x)));
  if (aAcronyms.has(bCompact) || bAcronyms.has(aCompact)) return true;

  const aDist = distinctiveTokens(aFold, parentSet);
  const bDist = distinctiveTokens(bFold, parentSet);
  if (aDist.length === 0 || bDist.length === 0) return false;

  // Tek/çift ayırt edici sözcükte tam veya yazım-toleranslı kapsama ("Charging" <-> "Charging Akışı")
  const [shorter, longer] = aDist.length <= bDist.length ? [aDist, bDist] : [bDist, aDist];
  if (shorter.length === 1 && shorter[0].length >= 2) {
    if (longer.some((t) => tokensFuzzyEqual(shorter[0], t))) return true;
    // Kısaltma tek ayırt edici sözcükte eşleşiyorsa ("sd" <-> "Smart Device App")
    if (aAcronyms.has(shorter[0]) || bAcronyms.has(shorter[0])) return true;
  } else if (shorter.length >= 2) {
    const allIn = shorter.every((s) => longer.some((l) => tokensFuzzyEqual(s, l)));
    if (allIn) return true;
  }

  return false;
}

/** Mevcut iki alt projenin çakışan/tekrar olup olmadığını sınar (farklı ayırt edici kelimeleri ezmez). */
function detectExistingOverlapReason(a: MicroProject, b: MicroProject, parentSet: Set<string>): string | null {
  const aFold = fold(a.name);
  const bFold = fold(b.name);
  if (aFold === bFold) return "Benzer/tekrar alt proje adları";

  const aCoreToks = stripParentTokens(tokenize(aFold), parentSet);
  const bCoreToks = stripParentTokens(tokenize(bFold), parentSet);
  const aCompact = aCoreToks.join("");
  const bCompact = bCoreToks.join("");
  if (aCompact.length >= 2 && aCompact === bCompact) {
    return "Benzer/tekrar alt proje adları";
  }
  if (aCompact.length >= 5 && bCompact.length >= 5 && tokensFuzzyEqual(aCompact, bCompact)) {
    return "Benzer/tekrar alt proje adları";
  }

  const aAc = deriveAcronymsFromTokens(aCoreToks).map(compact);
  const bAc = deriveAcronymsFromTokens(bCoreToks).map(compact);
  if (aAc.includes(bCompact) || bAc.includes(aCompact)) {
    return "Kısaltma ve tam ad aynı alt projeyi gösteriyor";
  }

  const aDist = distinctiveTokens(aFold, parentSet);
  const bDist = distinctiveTokens(bFold, parentSet);
  if (
    aDist.length > 0 &&
    aDist.length === bDist.length &&
    aDist.every((s) => bDist.some((l) => tokensFuzzyEqual(s, l))) &&
    bDist.every((s) => aDist.some((l) => tokensFuzzyEqual(s, l)))
  ) {
    return "Benzer/tekrar alt proje adları";
  }

  // Birinin adı diğerinin açık anahtar sözcükleri arasındaysa veya eşleşiyorsa
  const aAll = [a.name, ...a.keywords].map((s) => compact(fold(s))).filter((s) => s.length >= 3);
  const bAll = [b.name, ...b.keywords].map((s) => compact(fold(s))).filter((s) => s.length >= 3);
  if (aAll.some((k) => bAll.includes(k))) {
    return "Ortak anahtar sözcüklerle çakışıyor";
  }
  return null;
}

class UnionFind {
  private parent: number[];
  constructor(n: number) {
    this.parent = Array.from({ length: n }, (_, i) => i);
  }
  find(x: number): number {
    while (this.parent[x] !== x) {
      this.parent[x] = this.parent[this.parent[x]];
      x = this.parent[x];
    }
    return x;
  }
  union(a: number, b: number) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[rb] = ra;
  }
}

/**
 * Bir projenin tüm bloklarını ve mevcut alt projelerini akıllı olarak analiz eder:
 * 1. `existingMerges`: mevcut alt projeler arasındaki çakışma/tekrarları tespit eder.
 * 2. `absorbSuggestions`: eşleşmeyen not kümelerinden mevcut bir alt projeye katılması gerekenleri bulur
 *    (ortak geçiş istatistiği + kısaltma/benzerlik).
 * 3. `newClusters`: geriye kalan benzer başlıkları otomatik kümeleyip temiz yeni alt proje önerileri üretir.
 * 4. `unassignedTransfers`: projesiz onaylı bloklardan bu projenin alt projeleriyle eşleşenleri listeler.
 */
export function analyzeMicroProjects(
  blocks: PlanBlock[],
  projectId: string,
  existing: MicroProject[],
  tsEntries: TimesheetEntry[] = [],
  projectName?: string,
): SmartMicroAnalysis {
  const parentSet = buildParentTokenSet(projectName, existing);
  const compiled = compileMicroProjects(existing, projectName);

  const matchedSecsByMicro = new Map<string, number>();
  // Co-occurrence: ayırt edici sözcük -> hangi mevcut alt projelerle kaç saniye/blok birlikte geçti
  const tokenCooccur = new Map<string, Map<string, { seconds: number; count: number }>>();
  // Her mevcut alt projenin kendi ayırt edici sözcükleri (co-occurrence gürültüsünü engelle)
  const microOwnTokens = new Map<string, Set<string>>();
  for (const mp of existing) {
    const own = new Set<string>();
    for (const s of [mp.name, ...mp.keywords]) {
      for (const t of distinctiveTokens(fold(s), parentSet)) own.add(t);
    }
    microOwnTokens.set(mp.id, own);
  }

  type Bucket = {
    key: string;
    name: string;
    seconds: number;
    blockCount: number;
    allSuspicious: boolean;
    /** Bu kümede en çok görülen orijinal yazım. */
    labelWeights: Map<string, number>;
  };
  const buckets = new Map<string, Bucket>();
  const planDates = new Set<string>();

  const feedProjectNote = (note: string, secs: number) => {
    const trimmed = note.trim();
    if (!trimmed || secs <= 0) return;
    const hay = fold(trimmed);
    const hit = compiled.length > 0 ? (scoreNoteAgainstCompiled(hay, compiled, parentSet)?.mp ?? null) : null;
    if (hit) {
      matchedSecsByMicro.set(hit.id, (matchedSecsByMicro.get(hit.id) ?? 0) + secs);
      const own = microOwnTokens.get(hit.id)!;
      for (const tok of new Set(distinctiveTokens(hay, parentSet))) {
        if (tok.length < 3 || own.has(tok)) continue;
        let byMp = tokenCooccur.get(tok);
        if (!byMp) tokenCooccur.set(tok, (byMp = new Map()));
        const cur = byMp.get(hit.id) ?? { seconds: 0, count: 0 };
        cur.seconds += secs;
        cur.count += 1;
        byMp.set(hit.id, cur);
      }
      return;
    }

    const extracted = extractSmartCandidate(trimmed, parentSet);
    if (!extracted) return;
    const key = fold(extracted.label);
    const prev = buckets.get(key);
    if (prev) {
      prev.seconds += secs;
      prev.blockCount += 1;
      prev.allSuspicious = prev.allSuspicious && extracted.suspiciousNoise;
      prev.labelWeights.set(extracted.label, (prev.labelWeights.get(extracted.label) ?? 0) + secs);
    } else {
      buckets.set(key, {
        key,
        name: extracted.label,
        seconds: secs,
        blockCount: 1,
        allSuspicious: extracted.suspiciousNoise,
        labelWeights: new Map([[extracted.label, secs]]),
      });
    }
  };

  // Projesiz onaylı bloklardan bu projeye aktarılabilecekleri tara
  const unassignedTransfers: SmartUnassignedTransfer[] = [];
  const projectFold = projectName ? fold(projectName.trim()) : "";

  for (const b of blocks) {
    const startMs = Date.parse(b.start);
    const secs = Math.max(0, Math.round((Date.parse(b.end) - startMs) / 1000));
    if (secs <= 0) continue;

    if (b.projectId === projectId) {
      planDates.add(isoDate(new Date(startMs)));
      const endMs = Date.parse(b.end);
      if (endMs > startMs) planDates.add(isoDate(new Date(endMs - 1)));
      feedProjectNote(b.note ?? "", secs);
    } else if (b.projectId === null && b.projectId !== NO_PROJECT) {
      const note = (b.note ?? "").trim();
      if (!note) continue;
      const hay = fold(note);
      const hit = compiled.length > 0 ? scoreNoteAgainstCompiled(hay, compiled, parentSet) : null;
      if (hit && hit.score >= 85) {
        unassignedTransfers.push({
          blockId: b.id,
          start: b.start,
          end: b.end,
          note,
          seconds: secs,
          matchedMicroId: hit.mp.id,
          matchedMicroName: hit.mp.name,
          matchedMicroColor: hit.mp.color,
        });
      } else if (projectFold.length >= 4 && hasBoundedSubstring(hay, projectFold)) {
        unassignedTransfers.push({
          blockId: b.id,
          start: b.start,
          end: b.end,
          note,
          seconds: secs,
          matchedMicroId: null,
          matchedMicroName: projectName ?? "Proje",
          matchedMicroColor: 1,
        });
      }
    }
  }
  for (const e of tsEntries) {
    if (e.projectId !== projectId || planDates.has(e.date)) continue;
    feedProjectNote(e.details ?? "", Math.round(e.hours * 3600));
  }

  // 1) Mevcut alt projeler arasında çakışma/tekrar tespiti
  const existingMerges: SmartExistingMerge[] = [];
  if (existing.length >= 2) {
    const uf = new UnionFind(existing.length);
    const pairReason = new Map<string, string>();
    for (let i = 0; i < existing.length; i++) {
      for (let j = i + 1; j < existing.length; j++) {
        const reason = detectExistingOverlapReason(existing[i], existing[j], parentSet);
        if (reason) {
          uf.union(i, j);
          pairReason.set(`${i}:${j}`, reason);
        }
      }
    }
    const groups = new Map<number, number[]>();
    for (let i = 0; i < existing.length; i++) {
      const r = uf.find(i);
      const list = groups.get(r) ?? [];
      list.push(i);
      groups.set(r, list);
    }
    for (const idxs of groups.values()) {
      if (idxs.length < 2) continue;
      const sorted = [...idxs].sort((a, b) => {
        const sa = matchedSecsByMicro.get(existing[a].id) ?? 0;
        const sb = matchedSecsByMicro.get(existing[b].id) ?? 0;
        if (sb !== sa) return sb - sa;
        if (existing[b].keywords.length !== existing[a].keywords.length) {
          return existing[b].keywords.length - existing[a].keywords.length;
        }
        return existing[b].name.length - existing[a].name.length;
      });
      const keep = existing[sorted[0]];
      const rest = sorted.slice(1).map((i) => existing[i]);
      let reason = "Benzer alt projeler tespit edildi";
      for (let a = 0; a < idxs.length; a++) {
        for (let b = a + 1; b < idxs.length; b++) {
          const r = pairReason.get(`${Math.min(idxs[a], idxs[b])}:${Math.max(idxs[a], idxs[b])}`);
          if (r) {
            reason = r;
            break;
          }
        }
      }
      existingMerges.push({
        keepId: keep.id,
        keepName: keep.name,
        keepColor: keep.color,
        absorbIds: rest.map((m) => m.id),
        absorbNames: rest.map((m) => m.name),
        reason,
      });
    }
  }

  // 2) Eşleşmeyen adayları Union-Find ile otomatik kümele
  const bucketList = [...buckets.values()].map((b) => {
    // En iyi büyük/küçük harf yazımını seç (Tümü BÜYÜK HARF yerine normal yazımı tercih et)
    let bestLabel = b.name;
    let bestScore = -1;
    for (const [lbl, w] of b.labelWeights) {
      const isAllCaps =
        lbl.length >= 4 && lbl === lbl.toLocaleUpperCase("tr-TR") && lbl !== lbl.toLocaleLowerCase("tr-TR");
      const score = w * (isAllCaps ? 0.6 : 1);
      if (score > bestScore) {
        bestScore = score;
        bestLabel = lbl;
      }
    }
    return { ...b, name: bestLabel };
  });

  const uf = new UnionFind(bucketList.length);
  for (let i = 0; i < bucketList.length; i++) {
    for (let j = i + 1; j < bucketList.length; j++) {
      if (areCandidatesSimilar(bucketList[i].name, bucketList[j].name, parentSet)) {
        uf.union(i, j);
      }
    }
  }

  const clusterGroups = new Map<number, typeof bucketList>();
  for (let i = 0; i < bucketList.length; i++) {
    const r = uf.find(i);
    const list = clusterGroups.get(r) ?? [];
    list.push(bucketList[i]);
    clusterGroups.set(r, list);
  }

  const absorbByTarget = new Map<
    string,
    {
      mp: MicroProject;
      keywordsToAdd: Set<string>;
      variants: Set<string>;
      seconds: number;
      blockCount: number;
      reason: string;
      confidence: "high" | "medium";
    }
  >();
  const newClusters: MicroSuggestion[] = [];

  for (const group of clusterGroups.values()) {
    const totalSeconds = group.reduce((s, x) => s + x.seconds, 0);
    const totalBlocks = group.reduce((s, x) => s + x.blockCount, 0);
    const allSuspicious = group.every((x) => x.allSuspicious);
    if (allSuspicious && totalBlocks < 2) continue;
    if (totalBlocks < 2 && totalSeconds < 3600) continue;

    // Kümenin lider adını seç (en yüksek süre; eşitlikte daha temiz ve özlü ad)
    const ranked = [...group].sort(
      (a, b) => b.seconds - a.seconds || b.blockCount - a.blockCount || a.name.length - b.name.length,
    );
    const canonical = ranked[0].name;
    const allLabels = ranked.map((x) => x.name);

    // 2a) Bu küme mevcut bir alt projeye ait mi? (doğrudan benzerlik veya istatistiksel ortak geçiş)
    let absorbTarget: { mp: MicroProject; keyword: string; reason: string; confidence: "high" | "medium" } | null =
      null;

    for (const mp of existing) {
      if (areCandidatesSimilar(canonical, mp.name, parentSet)) {
        const rawWords = canonical.split(/\s+/).filter(Boolean);
        const strippedWords = rawWords.filter((w) => !parentSet.has(fold(w).replace(/[^a-z0-9]/g, "")));
        const kw =
          strippedWords.length > 0 && strippedWords.length < rawWords.length ? strippedWords.join(" ") : canonical;
        absorbTarget = { mp, keyword: kw, reason: `${mp.name} ile aynı konu tespit edildi`, confidence: "high" };
        break;
      }
    }

    if (!absorbTarget && existing.length > 0) {
      // Ortak geçiş (co-occurrence): kümenin ayırt edici sözcüğü geçmişte ezici çoğunlukla tek bir alt projede mi geçti?
      const distToks = distinctiveTokens(fold(canonical), parentSet);
      for (const tok of distToks) {
        if (tok.length < 3) continue;
        const distMap = tokenCooccur.get(tok);
        if (!distMap) continue;
        let sumSecs = 0;
        let bestMpId: string | null = null;
        let bestSecs = 0;
        let bestCount = 0;
        for (const [mpId, stat] of distMap) {
          sumSecs += stat.seconds;
          if (stat.seconds > bestSecs) {
            bestSecs = stat.seconds;
            bestCount = stat.count;
            bestMpId = mpId;
          }
        }
        const share = sumSecs > 0 ? bestSecs / sumSecs : 0;
        if (bestMpId && share >= 0.75 && (bestCount >= 2 || bestSecs >= 2 * 3600)) {
          const mp = existing.find((m) => m.id === bestMpId);
          if (mp) {
            // Orijinal yazımı koru (örn. "UEP")
            const origTok =
              canonical.split(/\s+/).find((w) => fold(w).replace(/[^a-z0-9]/g, "") === tok) ??
              tok.toLocaleUpperCase("tr-TR");
            absorbTarget = {
              mp,
              keyword: origTok,
              reason: `"${origTok}" geçmiş bloklarda %${Math.round(share * 100)} ${mp.name} ile geçiyor`,
              confidence: share >= 0.85 && bestCount >= 2 ? "high" : "medium",
            };
            break;
          }
        }
      }
    }

    if (absorbTarget) {
      const prev = absorbByTarget.get(absorbTarget.mp.id);
      if (prev) {
        prev.keywordsToAdd.add(absorbTarget.keyword);
        for (const l of allLabels) prev.variants.add(l);
        prev.seconds += totalSeconds;
        prev.blockCount += totalBlocks;
        if (absorbTarget.confidence === "high") prev.confidence = "high";
      } else {
        absorbByTarget.set(absorbTarget.mp.id, {
          mp: absorbTarget.mp,
          keywordsToAdd: new Set([absorbTarget.keyword]),
          variants: new Set(allLabels),
          seconds: totalSeconds,
          blockCount: totalBlocks,
          reason: absorbTarget.reason,
          confidence: absorbTarget.confidence,
        });
      }
      continue;
    }

    // 2b) Yeni akıllı kümelenmiş alt proje önerisi
    // Yalnız kanonik adla zaten eşleşmeyen varyantları anahtar sözcük listesine koy (temiz tut).
    const probe: MicroProject = { id: "__probe__", name: canonical, keywords: [], color: 1 };
    const extraKeywords = allLabels.slice(1).filter((lbl) => !matchMicroProject(lbl, [probe], projectName));
    newClusters.push({
      name: canonical,
      keywords: mergeMicroKeywords(canonical, extraKeywords),
      seconds: totalSeconds,
      blockCount: totalBlocks,
      mergedLabels: allLabels.length > 1 ? allLabels : undefined,
      reason: allLabels.length > 1 ? `${allLabels.length} benzer başlık otomatik birleştirildi` : undefined,
    });
  }

  const absorbSuggestions: SmartAbsorbSuggestion[] = [...absorbByTarget.values()]
    .map((entry) => ({
      targetId: entry.mp.id,
      targetName: entry.mp.name,
      targetColor: entry.mp.color,
      keywordsToAdd: mergeMicroKeywords(entry.mp.name, [...entry.keywordsToAdd]).filter(
        (k) => !entry.mp.keywords.some((ek) => fold(ek) === fold(k)),
      ),
      variants: [...entry.variants],
      seconds: entry.seconds,
      blockCount: entry.blockCount,
      reason: entry.reason,
      confidence: entry.confidence,
    }))
    .filter((a) => a.keywordsToAdd.length > 0)
    .sort((a, b) => b.seconds - a.seconds || b.blockCount - a.blockCount);

  newClusters.sort((a, b) => b.seconds - a.seconds || b.blockCount - a.blockCount);
  unassignedTransfers.sort((a, b) => Date.parse(b.start) - Date.parse(a.start));

  return {
    existingMerges,
    absorbSuggestions,
    newClusters: newClusters.slice(0, 8),
    unassignedTransfers,
  };
}

/**
 * Eşleşmeyen zaman bloğu ve zaman çizelgesi notlarından otomatik kümelenmiş
 * mikro proje önerileri üretir.
 */
export function suggestMicroProjects(
  blocks: PlanBlock[],
  projectId: string,
  existing: MicroProject[],
  tsEntries: TimesheetEntry[] = [],
  projectName?: string,
): MicroSuggestion[] {
  return analyzeMicroProjects(blocks, projectId, existing, tsEntries, projectName).newClusters;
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

/** Çakışan/tekrar mevcut alt projeleri tek alt projede birleştirir. */
export function applyExistingMerge(items: MicroProject[], merge: SmartExistingMerge): MicroProject[] {
  const absorbSet = new Set(merge.absorbIds);
  const absorbed = items.filter((m) => absorbSet.has(m.id));
  if (absorbed.length === 0) return items;
  return items
    .filter((m) => !absorbSet.has(m.id))
    .map((m) => {
      if (m.id !== merge.keepId) return m;
      return {
        ...m,
        keywords: mergeMicroKeywords(
          m.name,
          m.keywords,
          absorbed.map((a) => a.name),
          absorbed.flatMap((a) => a.keywords),
        ),
      };
    });
}

/** Bir absorb önerisini hedef alt projenin anahtar sözcüklerine ekler. */
export function applyAbsorbSuggestion(items: MicroProject[], absorb: SmartAbsorbSuggestion): MicroProject[] {
  return items.map((m) => {
    if (m.id !== absorb.targetId) return m;
    return {
      ...m,
      keywords: mergeMicroKeywords(m.name, m.keywords, absorb.keywordsToAdd),
    };
  });
}

/** Tüm akıllı önerileri (mevcut birleştirme + mevcuta katma + yeni kümeler) tek seferde uygular. */
export function applyAllSmartRecommendations(
  items: MicroProject[],
  analysis: SmartMicroAnalysis,
  nextColor: (list: MicroProject[]) => number,
  makeId: () => string = () => crypto.randomUUID(),
): MicroProject[] {
  let next = [...items];
  const redirected = new Map<string, string>();
  for (const m of analysis.existingMerges) {
    next = applyExistingMerge(next, m);
    for (const id of m.absorbIds) redirected.set(id, m.keepId);
  }
  for (const a of analysis.absorbSuggestions) {
    const targetId = redirected.get(a.targetId) ?? a.targetId;
    next = applyAbsorbSuggestion(next, { ...a, targetId });
  }
  for (const c of analysis.newClusters) {
    next.push({
      id: makeId(),
      name: c.name,
      keywords: c.keywords,
      color: nextColor(next),
      budgetHours: null,
    });
  }
  return next;
}

/** Tek bir eşleşmeyen bloğun notundan mevcut bir alt projeye eklenecek en temiz anahtar sözcüğü çıkarır. */
export function extractKeywordForBlock(note: string, parentProjectName?: string): string {
  const parentSet = buildParentTokenSet(parentProjectName);
  const candidate = extractSmartCandidate(note, parentSet);
  return candidate?.label || note.trim();
}

export type AutoMicroMaintenancePlan = {
  /** Mevcut tekrar birleştirme ve yüksek güvenli katma sonrası güncellenmiş liste (değişiklik yoksa null). */
  nextItems: MicroProject[] | null;
  /** Bu projeye otomatik atanacak projesiz blok kimlikleri. */
  transferBlockIds: string[];
  /** Kullanıcıya tek satır bildirimde gösterilecek özet parçaları. */
  summary: string[];
};

/**
 * Kullanıcıya sormadan %100 yüksek güvenle otomatik uygulanabilecek işlemleri çıkarır:
 * - Mevcut tekrar alt projeleri birleştirme
 * - Yüksek güvenli (%85+ ortak geçiş veya doğrudan benzerlik) başlıkları mevcut alt projeye katma
 * - Alt projelerle kesin eşleşen projesiz blokları ilgili projeye atama
 * Yeni alt proje oluşturma (`newClusters`) kullanıcının isteğine bırakılır.
 */
export function planAutoMicroMaintenance(
  items: MicroProject[],
  analysis: SmartMicroAnalysis,
): AutoMicroMaintenancePlan {
  const highAbsorbs = analysis.absorbSuggestions.filter((a) => a.confidence === "high");
  const hasMicroUpdates = analysis.existingMerges.length > 0 || highAbsorbs.length > 0;
  let nextItems: MicroProject[] | null = null;
  const summary: string[] = [];

  if (hasMicroUpdates) {
    let next = [...items];
    const redirected = new Map<string, string>();
    for (const m of analysis.existingMerges) {
      next = applyExistingMerge(next, m);
      for (const id of m.absorbIds) redirected.set(id, m.keepId);
      summary.push(`${m.absorbNames.join(", ")} → ${m.keepName}`);
    }
    for (const a of highAbsorbs) {
      const targetId = redirected.get(a.targetId) ?? a.targetId;
      next = applyAbsorbSuggestion(next, { ...a, targetId });
      summary.push(`${a.keywordsToAdd.join(", ")} → ${a.targetName}`);
    }
    nextItems = next;
  }

  const transferBlockIds = analysis.unassignedTransfers.map((t) => t.blockId);
  return { nextItems, transferBlockIds, summary };
}

export type AutoProjectTransferGroup = {
  projectId: string;
  projectName: string;
  blockIds: string[];
};

/**
 * Tüm projeler genelinde projesiz (`projectId === null`) onaylı blokları tarar; tanımlı
 * alt projelerle (veya tek bir projenin adıyla) kesin eşleşenleri otomatik atama için gruplar.
 */
export function findUnassignedBlocksToAutoRoute(
  blocks: PlanBlock[],
  allMicroProjects: Record<string, MicroProject[]>,
  projectNames: ReadonlyMap<string, string>,
): AutoProjectTransferGroup[] {
  const byProject = new Map<string, string[]>();
  const projectList = [...projectNames.entries()]
    .map(([id, name]) => ({ id, name, folded: fold(name.trim()) }))
    .filter((p) => p.folded.length >= 4);

  for (const b of blocks) {
    if (b.projectId !== null || b.projectId === NO_PROJECT) continue;
    const note = (b.note ?? "").trim();
    if (!note) continue;

    let targetProjectId = routeWindowByMicroProjects(note, allMicroProjects, projectNames)?.projectId ?? null;
    if (!targetProjectId && projectList.length > 0) {
      const hay = fold(note);
      const hits = projectList.filter((p) => hasBoundedSubstring(hay, p.folded));
      if (hits.length === 1) targetProjectId = hits[0].id;
    }
    if (!targetProjectId) continue;

    const list = byProject.get(targetProjectId) ?? [];
    list.push(b.id);
    byProject.set(targetProjectId, list);
  }

  return [...byProject.entries()].map(([projectId, blockIds]) => ({
    projectId,
    projectName: projectNames.get(projectId) ?? "Proje",
    blockIds,
  }));
}
