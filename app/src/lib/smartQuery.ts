import { api, formatDuration, type Budgets, type ClientContract, type Taxonomy } from "../api";
import { addDays, daysBetween, daysInMonth, isoDate, startOfMonth, startOfWeek, today } from "./dates";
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
    const days = Math.max(1, daysBetween(jan1, now) + 1);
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
    q.includes("kalan") ||
    q.includes("fatura") ||
    q.includes("gelir") ||
    q.includes("kdv") ||
    q.includes("toplanti") ||
    q.includes("en cok") ||
    q.includes("en az") ||
    q.includes("verimli") ||
    q.includes("verimsiz") ||
    q.includes("derin") ||
    q.includes("odak") ||
    q.includes("ritim") ||
    q.includes("uygulama") ||
    q.includes("site") ||
    q.includes("degis") ||
    q.includes("kiyas") ||
    q.includes("hangi") ||
    q.includes("bugun") ||
    q.includes("dun") ||
    q.includes("bu hafta") ||
    q.includes("gecen hafta") ||
    q.includes("bu ay") ||
    q.includes("gecen ay") ||
    q.includes("aylik") ||
    q.includes("son 3 ay") ||
    q.includes("bu yil") ||
    q.includes("yillik")
  );
}

const WEEKDAY_NAMES_TR = ["Pazar", "Pazartesi", "Salı", "Çarşamba", "Perşembe", "Cuma", "Cumartesi"];

/** En uzun ada öncelik vererek sözcük başı sınırı ile eşleştirir. */
function matchNamed<T extends { name: string }>(q: string, list: T[]): T | undefined {
  const sorted = [...list].filter((x) => x.name.trim().length > 0).sort((a, b) => b.name.length - a.name.length);
  let fallback: T | undefined;
  for (const item of sorted) {
    const needle = fold(item.name.trim());
    let from = 0;
    while (from <= q.length - needle.length) {
      const idx = q.indexOf(needle, from);
      if (idx < 0) break;
      from = idx + 1;
      const before = idx === 0 ? " " : q[idx - 1];
      const after = idx + needle.length >= q.length ? " " : q[idx + needle.length];
      if (/[a-z0-9]/.test(before)) continue;
      if (!/[a-z0-9]/.test(after)) return item;
      if (!fallback && needle.length >= 3) fallback = item;
    }
  }
  return fallback;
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

  const matchedClient = matchNamed(q, taxonomy.clients);
  const matchedProject = matchNamed(
    q,
    taxonomy.tags.filter((t) => t.kind === "project"),
  );
  const dayHours = budgets?.dayHours ?? 8;

  // 1. Fatura sorusu
  if (q.includes("fatura") || q.includes("gelir") || q.includes("kdv")) {
    const monthlyTotals = new Map<string, number>();
    const totalOnlyTotals = new Map<string, number>();
    const targetClients = matchedClient ? [matchedClient] : taxonomy.clients;
    for (const c of targetClients) {
      const ct = contracts[c.id];
      if (!ct) continue;
      const days = ct.totalDays ?? (ct.weeklyDays ? Math.round(ct.weeklyDays * 4.33 * 10) / 10 : null);
      const base = ct.monthlyInvoice ?? (ct.dailyRate && days ? ct.dailyRate * days : 0);
      const extras = (ct.extraItems ?? []).reduce((s, it) => s + (it.amount || 0), 0);
      const gross = (base + extras) * (1 + (ct.vatRate ?? 20) / 100);
      if (gross > 0) {
        const cur = ct.currency || "TRY";
        if (ct.period === "total") {
          totalOnlyTotals.set(cur, (totalOnlyTotals.get(cur) ?? 0) + gross);
        } else {
          monthlyTotals.set(cur, (monthlyTotals.get(cur) ?? 0) + gross);
        }
      }
    }
    if (monthlyTotals.size === 0 && totalOnlyTotals.size === 0) return null;
    if (monthlyTotals.size === 0) {
      const val = [...totalOnlyTotals.entries()].map(([cur, amt]) => fmtMoney(amt, cur)).join(" + ");
      return {
        title: `${matchedClient ? `${matchedClient.name} · ` : ""}Toplam sözleşme tutarı (KDV dahil)`,
        value: val,
      };
    }
    const isYearly = q.includes("yil");
    const mult = isYearly ? 12 : 1;
    const val = [...monthlyTotals.entries()].map(([cur, amt]) => fmtMoney(amt * mult, cur)).join(" + ");
    const totalNote =
      totalOnlyTotals.size > 0
        ? ` · Tek seferlik sözleşme: ${[...totalOnlyTotals.entries()].map(([cur, amt]) => fmtMoney(amt, cur)).join(" + ")}`
        : "";
    return {
      title: `${matchedClient ? `${matchedClient.name} · ` : ""}${isYearly ? "Yıllık" : "Aylık"} fatura (KDV dahil)`,
      value: val,
      detail:
        (isYearly
          ? `Aylık: ${[...monthlyTotals.entries()].map(([cur, amt]) => fmtMoney(amt, cur)).join(" + ")}`
          : `Yıllık ×12: ${[...monthlyTotals.entries()].map(([cur, amt]) => fmtMoney(amt * 12, cur)).join(" + ")}`) +
        totalNote,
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
        const periodLabel = b.period === "monthly" ? "Bu ayki bütçe" : "Toplam bütçe";
        return {
          title: `${matchedProject.name} · ${periodLabel}`,
          value: `${fmtAg(used)} / ${fmtAg(b.budgetDays)} ag`,
          detail: rem >= 0 ? `${fmtAg(rem)} ag kaldı` : `${fmtAg(-rem)} ag aşıldı`,
        };
      }
      const cid = taxonomy.projectClients[matchedProject.id];
      const cb = cid ? budgets.clients.find((x) => x.id === cid) : undefined;
      if (!cb) return null;
      const used = cb.usedSeconds / (dayHours * 3600);
      const rem = cb.budgetDays - used;
      const periodLabel = cb.period === "monthly" ? "Bu ayki bütçe" : "Toplam bütçe";
      const cname = taxonomy.clients.find((c) => c.id === cid)?.name ?? "Müşteri";
      return {
        title: `${matchedProject.name} (${cname}) · ${periodLabel}`,
        value: `${fmtAg(used)} / ${fmtAg(cb.budgetDays)} ag`,
        detail: rem >= 0 ? `${fmtAg(rem)} ag kaldı` : `${fmtAg(-rem)} ag aşıldı`,
      };
    }
    const list = matchedClient ? budgets.clients.filter((x) => x.id === matchedClient.id) : budgets.clients;
    if (list.length === 0) return null;
    const usedTotal = list.reduce((s, b) => s + b.usedSeconds / (dayHours * 3600), 0);
    const budgetTotal = list.reduce((s, b) => s + b.budgetDays, 0);
    const rem = budgetTotal - usedTotal;
    const allMonthly = list.every((b) => b.period === "monthly");
    const allTotal = list.every((b) => b.period === "total");
    const label = allMonthly ? "Bu ayki bütçe" : allTotal ? "Toplam bütçe" : "Bütçe";
    return {
      title: matchedClient
        ? `${matchedClient.name} · ${label}`
        : `Toplam müşteri bütçesi (${allMonthly ? "bu ay" : "karma"})`,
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

  // 3. En verimli / en verimsiz gün analizi ("son 3 ayda en verimli günüm", "en verimsiz gün")
  if (q.includes("verimli") || q.includes("verimsiz")) {
    if (q.includes("saat")) {
      const rhythm = await api.rhythm(period.days, period.start).catch(() => null);
      if (rhythm && rhythm.peakHours.length > 0) {
        const deepPct = rhythm.totalSeconds > 0 ? Math.round((rhythm.deepSeconds / rhythm.totalSeconds) * 100) : 0;
        const hrs = rhythm.peakHours
          .slice(0, 3)
          .map((h) => `${String(h).padStart(2, "0")}:00`)
          .join(", ");
        return {
          title: `${period.label} en verimli saatlerin`,
          value: hrs,
          detail: `Derin odak oranı: %${deepPct} (${formatDuration(rhythm.deepSeconds)})`,
        };
      }
    }
    const r = await api.report(period.start, period.days, false);
    const byWd = Array.from({ length: 7 }, () => ({ secs: 0, count: 0 }));
    for (const d of r.days) {
      if (d.seconds <= 0) continue;
      const dt = new Date(d.start);
      const wd = dt.getDay();
      byWd[wd].secs += d.seconds;
      byWd[wd].count += 1;
    }
    const ranked = byWd
      .map((x, wd) => ({ wd, avg: x.count > 0 ? x.secs / x.count : 0, count: x.count }))
      .filter((x) => x.count > 0)
      .sort((a, b) => b.avg - a.avg);
    const wantLeast = q.includes("verimsiz") || q.includes("en az");
    if (ranked.length === 0) {
      return {
        title: `${period.label} ${wantLeast ? "en düşük tempolu" : "en verimli"} günün`,
        value: "Kayıt yok",
      };
    }
    const pick = wantLeast ? ranked[ranked.length - 1] : ranked[0];
    const other = ranked.length >= 2 ? (wantLeast ? ranked[0] : ranked[ranked.length - 1]) : null;
    return {
      title: `${period.label} ${wantLeast ? "en düşük tempolu" : "en verimli"} günün`,
      value: `${WEEKDAY_NAMES_TR[pick.wd]} · ort. ${formatDuration(pick.avg)}`,
      detail: other
        ? `${pick.count} günün ortalaması · ${wantLeast ? "En yoğun" : "En sakin"}: ${WEEKDAY_NAMES_TR[other.wd]} (${formatDuration(other.avg)})`
        : `${pick.count} günün ortalaması`,
    };
  }

  // 4. Derin odak / ritim analizi ("derin odak oranım", "odak sürem")
  if (q.includes("derin") || q.includes("odak") || q.includes("ritim")) {
    const rhythm = await api.rhythm(period.days, period.start).catch(() => null);
    if (rhythm && rhythm.totalSeconds > 0) {
      const deepPct = Math.round((rhythm.deepSeconds / rhythm.totalSeconds) * 100);
      const peak = rhythm.peakHours
        .slice(0, 2)
        .map((h) => `${String(h).padStart(2, "0")}:00`)
        .join("–");
      return {
        title: `${period.label} derin çalışma oranı`,
        value: `%${deepPct} · ${formatDuration(rhythm.deepSeconds)}`,
        detail: `Toplam ${formatDuration(rhythm.totalSeconds)}${peak ? ` · Zirve saatler: ${peak}` : ""}`,
      };
    }
  }

  // 5. Geçen aya göre değişim / kıyas ("geçen aya göre nasıl", "geçen aya göre değişim")
  if (
    (q.includes("gecen ay") && (q.includes("gore") || q.includes("degis") || q.includes("kiyas"))) ||
    q.includes("aylik degisim")
  ) {
    const now = new Date();
    const todayStart = today();
    const curStart = startOfMonth(todayStart);
    const prevStart = new Date(todayStart.getFullYear(), todayStart.getMonth() - 1, 1);
    const elapsedDays = Math.max(1, todayStart.getDate());
    const prevDays = Math.min(elapsedDays, daysInMonth(prevStart));
    const prevCut = addDays(prevStart, prevDays - 1);
    prevCut.setHours(now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds());
    const [curRep, prevRep] = await Promise.all([
      api.report(isoDate(curStart), elapsedDays, false),
      api.report(isoDate(prevStart), prevDays, false, prevCut.toISOString()),
    ]);
    const diff = curRep.totalSeconds - prevRep.totalSeconds;
    const pct = prevRep.totalSeconds > 0 ? Math.round((diff / prevRep.totalSeconds) * 100) : null;
    return {
      title: `Bu ay vs geçen ay (ilk ${elapsedDays} gün)`,
      value: `${diff >= 0 ? "+" : "−"}${formatDuration(Math.abs(diff))}${pct !== null ? ` (${pct >= 0 ? "+" : ""}%${pct})` : ""}`,
      detail: `Bu ay ${formatDuration(curRep.totalSeconds)} · Geçen ay aynı dönem ${formatDuration(prevRep.totalSeconds)}`,
    };
  }

  // 6. Hangi müşteri en çok toplantı yiyor
  if (q.includes("toplanti") && (q.includes("hangi") || q.includes("musteri")) && !matchedClient && !matchedProject) {
    const [meetings, rep] = await Promise.all([
      api.meetings(period.start, period.days).catch(() => []),
      api.report(period.start, period.days, false),
    ]);
    const nowMs = Date.now();
    const meetByClient = new Map<string, { secs: number; count: number }>();
    for (const m of meetings.filter((x) => !x.ignored && x.attendance?.status !== "skipped" && x.projectId)) {
      const cid = taxonomy.projectClients[m.projectId!];
      if (!cid) continue;
      const startMs = Date.parse(m.attendance?.start ?? m.start);
      const endMs = Math.min(Date.parse(m.attendance?.end ?? m.end), nowMs);
      const d = (endMs - startMs) / 1000;
      if (d <= 0 || d > 8 * 3600) continue;
      const cur = meetByClient.get(cid) ?? { secs: 0, count: 0 };
      cur.secs += d;
      cur.count += 1;
      meetByClient.set(cid, cur);
    }
    const ranked = [...meetByClient.entries()].sort((a, b) => b[1].secs - a[1].secs);
    if (ranked.length === 0) {
      return {
        title: `${period.label} en çok toplantı yiyen müşteri`,
        value: "Kayıt yok",
        detail: "Müşteriye bağlı projede toplantı bulunamadı",
      };
    }
    const [cid, info] = ranked[0];
    const cname = taxonomy.clients.find((c) => c.id === cid)?.name ?? "Müşteri";
    const totalClientSecs = rep.projects
      .filter((p) => p.id && taxonomy.projectClients[p.id] === cid)
      .reduce((s, p) => s + p.seconds, 0);
    const share = totalClientSecs > 0 ? Math.round((info.secs / totalClientSecs) * 100) : null;
    return {
      title: `${period.label} en çok toplantı yiyen müşteri`,
      value: `${cname} · ${formatDuration(info.secs)}`,
      detail: `${info.count} toplantı${share !== null ? ` · müşteri süresinin %${share}’i` : ""}`,
    };
  }

  // 7. En çok kullanılan uygulama / site
  if ((q.includes("uygulama") || q.includes("site")) && (q.includes("en cok") || q.includes("hangi"))) {
    const rep = await api.report(period.start, period.days, q.includes("site"));
    if (q.includes("site")) {
      const byDom = new Map<string, number>();
      for (const w of rep.windows ?? []) {
        const dom = w.domain?.trim().toLowerCase();
        if (!dom) continue;
        const secs = (Date.parse(w.end) - Date.parse(w.start)) / 1000;
        if (secs > 0) byDom.set(dom, (byDom.get(dom) ?? 0) + secs);
      }
      const top = [...byDom.entries()].sort((a, b) => b[1] - a[1]);
      if (top.length === 0) {
        return { title: `${period.label} en çok gezilen site`, value: "Kayıt yok" };
      }
      const rest = top
        .slice(1, 3)
        .map(([d, s]) => `${d} (${formatDuration(s)})`)
        .join(" · ");
      return {
        title: `${period.label} en çok gezilen site`,
        value: `${top[0][0]} · ${formatDuration(top[0][1])}`,
        detail: rest ? `Sonrakiler: ${rest}` : undefined,
      };
    } else {
      const top = rep.apps.filter((a) => a.appId !== "kum.idle").sort((a, b) => b.seconds - a.seconds);
      if (top.length === 0) {
        return { title: `${period.label} en çok kullanılan uygulama`, value: "Kayıt yok" };
      }
      const rest = top
        .slice(1, 3)
        .map((a) => `${a.appName} (${formatDuration(a.seconds)})`)
        .join(" · ");
      return {
        title: `${period.label} en çok kullanılan uygulama`,
        value: `${top[0].appName} · ${formatDuration(top[0].seconds)}`,
        detail: rest ? `Sonrakiler: ${rest}` : undefined,
      };
    }
  }

  // 8. Toplantı sorusu
  if (q.includes("toplanti")) {
    const nowMs = Date.now();
    const meetings = (await api.meetings(period.start, period.days).catch(() => [])).filter(
      (m) => !m.ignored && m.attendance?.status !== "skipped",
    );
    const filtered = matchedProject
      ? meetings.filter((m) => m.projectId === matchedProject.id)
      : matchedClient
        ? meetings.filter((m) => m.projectId && taxonomy.projectClients[m.projectId] === matchedClient.id)
        : meetings;
    let validCount = 0;
    const secs = filtered.reduce((s, m) => {
      const startMs = Date.parse(m.attendance?.start ?? m.start);
      const endMs = Math.min(Date.parse(m.attendance?.end ?? m.end), nowMs);
      const d = (endMs - startMs) / 1000;
      if (d > 0 && d <= 8 * 3600) {
        validCount += 1;
        return s + d;
      }
      return s;
    }, 0);
    return {
      title: `${period.label}${matchedProject ? ` · ${matchedProject.name}` : matchedClient ? ` · ${matchedClient.name}` : ""} toplantıları`,
      value: `${validCount} toplantı · ${secs > 0 ? formatDuration(secs) : "0 dk"}`,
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
