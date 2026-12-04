import { api, formatDuration, type Budgets, type ClientContract, type Taxonomy } from "../api";
import { addDays, daysInMonth, isoDate, startOfMonth, startOfWeek, today } from "./dates";
import { fold } from "./search";

export type SmartAnswer = {
  title: string;
  value: string;
  detail?: string;
};

type PeriodSpec = { label: string; start: string; days: number };

function detectPeriod(q: string): PeriodSpec | null {
  const now = today();
  if (q.includes("bugun")) return { label: "Bugün", start: isoDate(now), days: 1 };
  if (q.includes("dun")) return { label: "Dün", start: isoDate(addDays(now, -1)), days: 1 };
  if (q.includes("gecen hafta")) {
    return { label: "Geçen hafta", start: isoDate(addDays(startOfWeek(now), -7)), days: 7 };
  }
  if (q.includes("bu hafta") || q.includes("hafta")) {
    return { label: "Bu hafta", start: isoDate(startOfWeek(now)), days: 7 };
  }
  if (q.includes("gecen ay")) {
    const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    return { label: "Geçen ay", start: isoDate(prev), days: daysInMonth(prev) };
  }
  if (q.includes("bu ay") || q.includes("aylik")) {
    const cur = startOfMonth(now);
    return { label: "Bu ay", start: isoDate(cur), days: daysInMonth(cur) };
  }
  if (q.includes("son 3 ay")) {
    return { label: "Son 3 ay", start: isoDate(addDays(now, -90)), days: 91 };
  }
  if (q.includes("bu yil") || q.includes("yillik")) {
    const jan1 = new Date(now.getFullYear(), 0, 1);
    const days = Math.max(1, Math.round((+now - +jan1) / 86_400_000) + 1);
    return { label: `${now.getFullYear()}`, start: isoDate(jan1), days };
  }
  return null;
}

function fmtAg(v: number): string {
  return (Math.round(v * 10) / 10).toLocaleString("tr-TR", { maximumFractionDigits: 1 });
}

function fmtMoney(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat("tr-TR", { style: "currency", currency, maximumFractionDigits: 0 }).format(amount);
  } catch {
    return `${Math.round(amount).toLocaleString("tr-TR")} ${currency}`;
  }
}

/** Sorgunun doğal dil sorusu olma ihtimali var mı (gereksiz IPC'yi önler). */
export function looksLikeSmartQuery(raw: string): boolean {
  const q = fold(raw.trim());
  if (q.length < 4) return false;
  return (
    q.includes("kac") ||
    q.includes("saat") ||
    q.includes("sure") ||
    q.includes("butce") ||
    q.includes("fatura") ||
    q.includes("toplanti") ||
    q.includes("en cok") ||
    q.includes("bugun") ||
    q.includes("dun") ||
    q.includes("bu hafta") ||
    q.includes("gecen hafta") ||
    q.includes("bu ay") ||
    q.includes("gecen ay") ||
    q.includes("bu yil")
  );
}

/**
 * ⌘K içinde yerel, sıfır maliyetli Türkçe doğal dil soru-cevap motoru.
 * Örn: "bu ay kaç saat", "geçen ay ADBA", "kalan bütçe", "bu hafta toplantı", "bu ay fatura".
 */
export async function answerSmartQuery(raw: string): Promise<SmartAnswer | null> {
  const q = fold(raw.trim());
  if (!looksLikeSmartQuery(q)) return null;

  const [taxonomy, budgets, contracts]: [Taxonomy, Budgets | null, Record<string, ClientContract>] = await Promise.all([
    api.taxonomy(),
    api.budgets().catch(() => null),
    api.clientContracts().catch(() => ({})),
  ]);

  const matchedClient = taxonomy.clients.find((c) => q.includes(fold(c.name)));
  const matchedProject = taxonomy.tags.find((t) => t.kind === "project" && q.includes(fold(t.name)));
  const dayHours = budgets?.dayHours ?? 8;

  // 1. Fatura sorusu
  if (q.includes("fatura") || q.includes("gelir") || q.includes("kdv")) {
    const totals = new Map<string, number>();
    const targetClients = matchedClient ? [matchedClient] : taxonomy.clients;
    for (const c of targetClients) {
      const ct = contracts[c.id];
      if (!ct) continue;
      const days = ct.totalDays ?? (ct.weeklyDays ? ct.weeklyDays * 4.33 : null);
      const base = ct.monthlyInvoice ?? (ct.dailyRate && days ? ct.dailyRate * days : 0);
      const extras = (ct.extraItems ?? []).reduce((s, it) => s + (it.amount || 0), 0);
      const gross = (base + extras) * (1 + (ct.vatRate ?? 20) / 100);
      if (gross > 0) {
        const cur = ct.currency || "TRY";
        totals.set(cur, (totals.get(cur) ?? 0) + gross);
      }
    }
    if (totals.size === 0) return null;
    const isYearly = q.includes("yil");
    const mult = isYearly ? 12 : 1;
    const val = [...totals.entries()].map(([cur, amt]) => fmtMoney(amt * mult, cur)).join(" + ");
    return {
      title: `${matchedClient ? `${matchedClient.name} · ` : ""}${isYearly ? "Yıllık" : "Aylık"} fatura (KDV dahil)`,
      value: val,
      detail: isYearly
        ? `Aylık: ${[...totals.entries()].map(([cur, amt]) => fmtMoney(amt, cur)).join(" + ")}`
        : `Yıllık ×12: ${[...totals.entries()].map(([cur, amt]) => fmtMoney(amt * 12, cur)).join(" + ")}`,
    };
  }

  // 2. Bütçe sorusu
  if (q.includes("butce") || q.includes("kalan")) {
    if (!budgets) return null;
    if (matchedProject) {
      const b = budgets.projects.find((x) => x.id === matchedProject.id);
      if (b) {
        const used = b.usedSeconds / (dayHours * 3600);
        const rem = b.budgetDays - used;
        return {
          title: `${matchedProject.name} · Bu ayki bütçe`,
          value: `${fmtAg(used)} / ${fmtAg(b.budgetDays)} ag`,
          detail: rem >= 0 ? `${fmtAg(rem)} ag kaldı` : `${fmtAg(-rem)} ag aşıldı`,
        };
      }
    }
    const list = matchedClient ? budgets.clients.filter((x) => x.id === matchedClient.id) : budgets.clients;
    if (list.length === 0) return null;
    const usedTotal = list.reduce((s, b) => s + b.usedSeconds / (dayHours * 3600), 0);
    const budgetTotal = list.reduce((s, b) => s + b.budgetDays, 0);
    const rem = budgetTotal - usedTotal;
    return {
      title: matchedClient ? `${matchedClient.name} · Bu ayki bütçe` : "Bu ayki toplam müşteri bütçesi",
      value: `${fmtAg(usedTotal)} / ${fmtAg(budgetTotal)} ag`,
      detail:
        rem >= 0
          ? `${fmtAg(rem)} ag (${fmtAg(rem * dayHours)} sa) kaldı`
          : `${fmtAg(-rem)} ag (${fmtAg(-rem * dayHours)} sa) aşıldı`,
    };
  }

  const period = detectPeriod(q) ?? {
    label: "Bu ay",
    start: isoDate(startOfMonth(today())),
    days: daysInMonth(today()),
  };

  // 3. Toplantı sorusu
  if (q.includes("toplanti")) {
    const meetings = (await api.meetings(period.start, period.days).catch(() => [])).filter((m) => !m.ignored);
    const filtered = matchedProject
      ? meetings.filter((m) => m.projectId === matchedProject.id)
      : matchedClient
        ? meetings.filter((m) => m.projectId && taxonomy.projectClients[m.projectId] === matchedClient.id)
        : meetings;
    const secs = filtered.reduce((s, m) => {
      const d = (Date.parse(m.end) - Date.parse(m.start)) / 1000;
      return s + (d > 0 && d <= 8 * 3600 ? d : 0);
    }, 0);
    return {
      title: `${period.label}${matchedProject ? ` · ${matchedProject.name}` : matchedClient ? ` · ${matchedClient.name}` : ""} toplantıları`,
      value: `${filtered.length} toplantı · ${secs > 0 ? formatDuration(secs) : "0 dk"}`,
    };
  }

  // 4. Süre / en çok proje sorusu
  const report = await api.report(period.start, period.days, false);
  const tagMap = new Map(taxonomy.tags.map((t) => [t.id, t]));

  if (q.includes("en cok")) {
    const top = report.projects.filter((b) => b.id && b.seconds > 0).sort((a, b) => b.seconds - a.seconds)[0];
    if (!top || !top.id) return null;
    const name = tagMap.get(top.id)?.name ?? "Bilinmeyen";
    return {
      title: `${period.label} en çok çalışılan proje`,
      value: `${name} · ${formatDuration(top.seconds)}`,
      detail: `${fmtAg(top.seconds / (dayHours * 3600))} adam-gün`,
    };
  }

  if (matchedProject) {
    const secs = report.projects.find((p) => p.id === matchedProject.id)?.seconds ?? 0;
    return {
      title: `${period.label} · ${matchedProject.name}`,
      value: secs > 0 ? formatDuration(secs) : "0 dk",
      detail: `${fmtAg(secs / (dayHours * 3600))} adam-gün`,
    };
  }

  if (matchedClient) {
    const secs = report.projects
      .filter((p) => p.id && taxonomy.projectClients[p.id] === matchedClient.id)
      .reduce((s, p) => s + p.seconds, 0);
    return {
      title: `${period.label} · ${matchedClient.name}`,
      value: secs > 0 ? formatDuration(secs) : "0 dk",
      detail: `${fmtAg(secs / (dayHours * 3600))} adam-gün`,
    };
  }

  // Genel toplam süre sorusu ("bu ay kaç saat", "bugün kaç saat", vb.)
  if (q.includes("kac") || q.includes("saat") || q.includes("sure") || detectPeriod(q)) {
    const secs = report.totalSeconds;
    return {
      title: `${period.label} toplam çalışma`,
      value: secs > 0 ? formatDuration(secs) : "0 dk",
      detail: `${fmtAg(secs / (dayHours * 3600))} adam-gün`,
    };
  }

  return null;
}
