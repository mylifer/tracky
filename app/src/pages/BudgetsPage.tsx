import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Gauge,
  Loader2,
  Trash2,
  Wallet,
} from "lucide-react";
import {
  api,
  type BudgetYearReport,
  type Client,
  type ClientContract,
  type DuplicateSheetRow,
  type InvalidSheetRow,
  type Tag,
  type Taxonomy,
} from "../api";
import { Stat } from "../components/charts";
import { ErrorText } from "../components/settings";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { monthlyPace } from "../lib/budget";
import { CHANGED, friendlyError, notifyChanged, toast, useChanged } from "../lib/feedback";
import { clientColor, tagColor } from "../lib/tags";
import { cn } from "../lib/utils";

const MONTHS_FULL = [
  "Ocak",
  "Şubat",
  "Mart",
  "Nisan",
  "Mayıs",
  "Haziran",
  "Temmuz",
  "Ağustos",
  "Eylül",
  "Ekim",
  "Kasım",
  "Aralık",
] as const;

const MONTHS_SHORT = ["Oca", "Şub", "Mar", "Nis", "May", "Haz", "Tem", "Ağu", "Eyl", "Eki", "Kas", "Ara"] as const;
const WEEKS_PER_MONTH = 4.33;

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function fmtNum(v: number): string {
  return round1(v).toLocaleString("tr-TR", { maximumFractionDigits: 1 });
}

function fmtIsoDateTr(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  if (!y || !m || !d) return iso;
  return new Intl.DateTimeFormat("tr-TR", { day: "numeric", month: "long", year: "numeric" }).format(
    new Date(y, m - 1, d),
  );
}

function monthOfIso(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const m = Number(iso.split("-")[1]);
  return m >= 1 && m <= 12 ? m - 1 : null;
}

function fmtMoney(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat("tr-TR", {
      style: "currency",
      currency,
      maximumFractionDigits: 0,
    }).format(amount);
  } catch {
    return `${Math.round(amount).toLocaleString("tr-TR")} ${currency}`;
  }
}

function monthlyGrossOf(c: ClientContract | undefined): number {
  if (!c || c.period === "total") return 0;
  const days = c.totalDays ?? (c.weeklyDays ? round1(c.weeklyDays * WEEKS_PER_MONTH) : null);
  const base = c.monthlyInvoice ?? (c.dailyRate && days ? c.dailyRate * days : 0);
  const extras = (c.extraItems ?? []).reduce((s, it) => s + (it.amount || 0), 0);
  return (base + extras) * (1 + (c.vatRate ?? 20) / 100);
}

/** Sade durum metni: açık Türkçe ("0,5 ag aşıldı" / "1,5 ag kaldı" / "Tam"). */
function statusText(usedAg: number, budgetAg: number): { label: string; tone: "over" | "ok" | "under" } {
  const diff = round1(usedAg - budgetAg);
  if (diff > 0.05) return { label: `${fmtNum(diff)} ag aşıldı`, tone: "over" };
  if (diff < -0.05) return { label: `${fmtNum(-diff)} ag kaldı`, tone: usedAg / budgetAg >= 0.8 ? "ok" : "under" };
  return { label: "Tam", tone: "ok" };
}

type BudgetsSnapshot = {
  taxonomy: Taxonomy;
  contracts: Record<string, ClientContract>;
  report: BudgetYearReport;
  version: number;
  at: number;
};

const budgetsCache = new Map<number, BudgetsSnapshot>();
let budgetsVersion = 0;
const BUDGETS_FRESH_MS = 60_000;
if (typeof window !== "undefined") {
  window.addEventListener(CHANGED, () => {
    budgetsVersion += 1;
  });
}

/**
 * Bütçeler sayfası: her müşteri için yatay kaydırma gerektirmeyen dikey ay-ay tablo;
 * çalışılan & beklenen adam-gün, çalışılan & beklenen saat, ilerleme çubuğu ve açık durum.
 */
export default function BudgetsPage({
  onOpenClients,
  onOpenProject,
}: {
  onOpenClients: () => void;
  onOpenProject: (id: string) => void;
}) {
  const now = new Date();
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth();

  const [year, setYear] = useState(currentYear);
  const [openProjects, setOpenProjects] = useState<Set<string>>(new Set());
  const [showInvalid, setShowInvalid] = useState(false);
  const [showDuplicates, setShowDuplicates] = useState(false);
  const [fixDrafts, setFixDrafts] = useState<Record<string, string>>({});
  const [fixingKey, setFixingKey] = useState<string | null>(null);
  const [deletingDupKey, setDeletingDupKey] = useState<string | null>(null);
  const initial = budgetsCache.get(year);
  const [taxonomy, setTaxonomy] = useState<Taxonomy | null>(() => initial?.taxonomy ?? null);
  const [contracts, setContracts] = useState<Record<string, ClientContract>>(() => initial?.contracts ?? {});
  const [report, setReport] = useState<BudgetYearReport | null>(() => initial?.report ?? null);
  const [reportYear, setReportYear] = useState<number>(() => (initial ? year : 0));
  const activeReport = reportYear === year ? report : null;
  const [loading, setLoading] = useState(() => !initial);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => {
    budgetsVersion += 1;
    setTick((t) => t + 1);
  }, []);
  useChanged(reload);

  useEffect(() => {
    const cached = budgetsCache.get(year);
    if (cached) {
      setTaxonomy(cached.taxonomy);
      setContracts(cached.contracts);
      setReport(cached.report);
      setReportYear(year);
      setError(null);
      setLoading(false);
      if (cached.version === budgetsVersion && Date.now() - cached.at < BUDGETS_FRESH_MS) return;
    } else {
      setLoading(true);
    }

    let live = true;
    const fetchVersion = budgetsVersion;
    Promise.all([api.taxonomy(), api.clientContracts(), api.budgetYearReport(year)]).then(
      ([t, c, r]) => {
        if (!live) return;
        budgetsCache.set(year, { taxonomy: t, contracts: c, report: r, version: fetchVersion, at: Date.now() });
        setTaxonomy(t);
        setContracts(c);
        setReport(r);
        setReportYear(year);
        setError(null);
        setLoading(false);
      },
      (e) => {
        if (!live) return;
        setError(friendlyError(e));
        setLoading(false);
      },
    );
    return () => {
      live = false;
    };
  }, [year, tick]);

  const dayHours = activeReport?.dayHours ?? 8;
  const daySeconds = dayHours * 3600;
  const endMonth = year < currentYear ? 11 : year > currentYear ? -1 : currentMonth;
  const globalStartMonth = monthOfIso(activeReport?.earliestDate) ?? (endMonth >= 0 ? endMonth : 0);
  const hasSheetSource = activeReport ? Object.keys(activeReport.sheetClients).length > 0 : false;

  const rows = useMemo(() => {
    if (!taxonomy || !activeReport || endMonth < 0) return [];
    const { clients, tags, projectClients } = taxonomy;
    const projects = tags.filter((t) => t.kind === "project");

    return clients
      .map((client: Client) => {
        const contract = contracts[client.id];
        const isTotalContract = contract?.period === "total";
        const budgetDays = client.budgetDays ?? contract?.totalDays ?? 0;
        const monthlyBudget = isTotalContract ? 0 : budgetDays;
        const linked = projects.filter((p) => projectClients[p.id] === client.id);
        const sheetArr = activeReport.sheetClients[client.id];

        const monthlyUsed = Array.from({ length: 12 }, (_, m) => {
          if (sheetArr) return (sheetArr[m] ?? 0) / daySeconds;
          const map = activeReport.monthlyProjects[m] ?? {};
          return linked.reduce((s, p) => s + (map[p.id] ?? 0), 0) / daySeconds;
        });

        const firstActiveMonth = monthlyUsed.findIndex((v) => v > 0.04);
        const clientStartMonth =
          monthOfIso(activeReport.clientStartDates[client.id]) ??
          (firstActiveMonth >= 0 ? firstActiveMonth : globalStartMonth);

        const start = Math.min(clientStartMonth, endMonth);
        const activeMonths = Array.from({ length: endMonth - start + 1 }, (_, i) => start + i);
        const periodUsed = activeMonths.reduce((s, m) => s + monthlyUsed[m], 0);
        const periodBudget = isTotalContract ? budgetDays : monthlyBudget * activeMonths.length;
        const gross = monthlyGrossOf(contract);
        const currency = contract?.currency || "TRY";

        // Tek projeli müşteride Google Sheet saatleri doğrudan o projeye yansıtılır.
        const projectRows = linked.map((p: Tag) => {
          const pBudget = p.budgetDays ?? 0;
          const pMonthly =
            sheetArr && linked.length === 1
              ? monthlyUsed
              : Array.from({ length: 12 }, (_, m) => (activeReport.monthlyProjects[m]?.[p.id] ?? 0) / daySeconds);
          const pUsed = activeMonths.reduce((s, m) => s + pMonthly[m], 0);
          return {
            project: p,
            budget: pBudget,
            periodUsed: pUsed,
            periodBudget: pBudget * activeMonths.length,
          };
        });

        return {
          client,
          color: clientColor(clients, client.id),
          monthlyBudget,
          monthlyUsed,
          activeMonths,
          startDateIso: activeReport.clientStartDates[client.id] ?? null,
          periodUsed,
          periodBudget,
          gross,
          currency,
          projectRows,
        };
      })
      .filter((r) => r.monthlyBudget > 0 || r.periodBudget > 0 || r.periodUsed > 0.04 || r.gross > 0)
      .sort(
        (a, b) => b.monthlyBudget - a.monthlyBudget || b.periodBudget - a.periodBudget || b.periodUsed - a.periodUsed,
      );
  }, [taxonomy, contracts, activeReport, daySeconds, endMonth, globalStartMonth]);

  const summary = useMemo(() => {
    const budgeted = rows.filter((r) => r.monthlyBudget > 0);
    const monthlyBudgetTotal = budgeted.reduce((s, r) => s + r.monthlyBudget, 0);
    const periodUsedTotal = budgeted.reduce((s, r) => s + r.periodUsed, 0);
    const periodBudgetTotal = budgeted.reduce((s, r) => s + r.periodBudget, 0);
    const invoicesByCurrency = new Map<string, number>();
    for (const r of rows) {
      if (r.gross > 0) {
        invoicesByCurrency.set(r.currency, (invoicesByCurrency.get(r.currency) ?? 0) + r.gross);
      }
    }
    return { monthlyBudgetTotal, periodUsedTotal, periodBudgetTotal, invoicesByCurrency };
  }, [rows]);

  function toggleProjects(id: string) {
    setOpenProjects((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function invalidRowKey(inv: InvalidSheetRow): string {
    return `${inv.timesheetId}:${inv.row}:${inv.date}`;
  }

  function invalidDraftOf(inv: InvalidSheetRow): string {
    const key = invalidRowKey(inv);
    if (key in fixDrafts) return fixDrafts[key];
    return inv.suggestedHours != null ? fmtNum(inv.suggestedHours) : "";
  }

  function parseHoursDraft(raw: string): number | null {
    const n = Number(raw.trim().replace(",", "."));
    return Number.isFinite(n) && n > 0 && n <= 24 ? n : null;
  }

  async function handleFixInvalidRow(inv: InvalidSheetRow) {
    const key = invalidRowKey(inv);
    const hours = parseHoursDraft(invalidDraftOf(inv));
    if (hours == null) {
      toast("0 ile 24 arasında geçerli bir saat gir", { tone: "error" });
      return;
    }
    setFixingKey(key);
    try {
      await api.fixInvalidSheetHours(inv.timesheetId, inv.row, inv.date, hours);
      toast(`${inv.company} · Satır ${inv.row} düzeltildi (${fmtNum(hours)} sa)`, { tone: "success" });
      setFixDrafts((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      budgetsCache.delete(year);
      notifyChanged();
    } catch (e) {
      toast(friendlyError(e), { tone: "error" });
    } finally {
      setFixingKey(null);
    }
  }

  async function handleFixAllInvalidRows() {
    const list = activeReport?.invalidRows ?? [];
    const fixes: { timesheetId: string; row: number; date: string; hours: number }[] = [];
    for (const inv of list) {
      const hours = parseHoursDraft(invalidDraftOf(inv));
      if (hours != null) {
        fixes.push({ timesheetId: inv.timesheetId, row: inv.row, date: inv.date, hours });
      }
    }
    if (fixes.length === 0) {
      toast("Düzeltilecek geçerli saat değeri yok; boş satırlara saat gir", { tone: "error" });
      return;
    }
    setFixingKey("__all__");
    try {
      const count = await api.fixAllInvalidSheetHours(fixes);
      toast(`${count} satır tek seferde düzeltildi`, { tone: "success" });
      setFixDrafts({});
      budgetsCache.delete(year);
      notifyChanged();
    } catch (e) {
      toast(friendlyError(e), { tone: "error" });
    } finally {
      setFixingKey(null);
    }
  }

  async function handleDeleteDuplicates(dups: DuplicateSheetRow[], key: string) {
    if (dups.length === 0) return;
    setDeletingDupKey(key);
    try {
      const count = await api.deleteDuplicateSheetRows(
        dups.map((d) => ({ timesheetId: d.timesheetId, row: d.row, date: d.date, details: d.details })),
      );
      toast(count === 1 ? `Satır ${dups[0].row} silindi` : `${count} çift satır silindi`, { tone: "success" });
      setFixDrafts({});
      budgetsCache.delete(year);
      notifyChanged();
    } catch (e) {
      toast(friendlyError(e), { tone: "error" });
    } finally {
      setDeletingDupKey(null);
    }
  }

  const start = Math.min(globalStartMonth, Math.max(0, endMonth));
  const periodRangeLabel =
    endMonth < 0
      ? String(year)
      : start === endMonth
        ? `${MONTHS_SHORT[start]} ${year}`
        : `${MONTHS_SHORT[start]} – ${MONTHS_SHORT[endMonth]} ${year}`;

  const periodStatus =
    summary.periodBudgetTotal > 0 ? statusText(summary.periodUsedTotal, summary.periodBudgetTotal) : null;
  const invoiceEntries = [...summary.invoicesByCurrency.entries()];

  return (
    <div className="w-full space-y-5 px-6 pt-2 pb-10">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-lg font-semibold tracking-tight">Bütçeler</h1>
        <div className="inline-flex items-center gap-1 rounded-lg border bg-card p-0.5">
          <Button
            variant="ghost"
            size="icon-sm"
            className="size-7"
            onClick={() => setYear((y) => y - 1)}
            aria-label="Önceki yıl"
          >
            <ChevronLeft className="size-4" />
          </Button>
          <span className="min-w-14 text-center text-xs font-medium tabular">{year}</span>
          <Button
            variant="ghost"
            size="icon-sm"
            className="size-7"
            onClick={() => setYear((y) => y + 1)}
            disabled={year >= currentYear}
            aria-label="Sonraki yıl"
          >
            <ChevronRight className="size-4" />
          </Button>
        </div>
        {activeReport?.earliestDate && (
          <span className="text-xs text-muted-foreground">
            Başlangıç:{" "}
            <strong className="font-medium text-foreground">{fmtIsoDateTr(activeReport.earliestDate)}</strong>
            {hasSheetSource ? " · Google Sheet" : " · Takip kayıtları"}
          </span>
        )}
      </div>

      <ErrorText>{error}</ErrorText>

      {activeReport?.invalidRows &&
        activeReport.invalidRows.length > 0 &&
        (() => {
          const fixableCount = activeReport.invalidRows.filter(
            (inv) => parseHoursDraft(invalidDraftOf(inv)) != null,
          ).length;
          const fixingAll = fixingKey === "__all__";
          return (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => setShowInvalid((v) => !v)}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left font-medium text-amber-800 dark:text-amber-300"
                >
                  <AlertTriangle className="size-3.5 shrink-0" />
                  <span>
                    Google Sheet'te {activeReport.invalidRows.length} satırda saat hücresi geçersiz veya tarih
                    formatında — tıkla ve düzelt
                  </span>
                  <ChevronDown className={cn("size-3.5 shrink-0 transition-transform", !showInvalid && "-rotate-90")} />
                </button>
                {activeReport.invalidRows.length > 1 && (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={fixingKey !== null || fixableCount === 0}
                    onClick={() => void handleFixAllInvalidRows()}
                    className="h-6 shrink-0 gap-1 px-2.5 text-[11px]"
                  >
                    {fixingAll ? <Loader2 className="size-3 animate-spin" /> : <CheckCheck className="size-3" />}
                    Hepsini düzelt ({fixableCount})
                  </Button>
                )}
              </div>
              {showInvalid && (
                <ul className="mt-2 max-h-60 space-y-1.5 overflow-y-auto border-t border-amber-500/20 pt-2 text-[11px] text-amber-900/85 dark:text-amber-200/90">
                  {activeReport.invalidRows.map((inv, idx) => {
                    const key = invalidRowKey(inv);
                    const draft = invalidDraftOf(inv);
                    const parsed = parseHoursDraft(draft);
                    const busy = fixingKey === key || fixingAll;
                    return (
                      <li
                        key={`${key}-${idx}`}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-md px-1 py-0.5 tabular hover:bg-amber-500/10"
                      >
                        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                          <span className="rounded bg-amber-500/20 px-1.5 py-0.5 font-medium">Satır {inv.row}</span>
                          <span className="font-medium">{inv.company}</span>
                          <span className="text-muted-foreground">· {fmtIsoDateTr(inv.date)}</span>
                          {inv.details && <span className="truncate text-muted-foreground">— {inv.details}</span>}
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <Input
                            type="text"
                            inputMode="decimal"
                            value={draft}
                            disabled={fixingKey !== null}
                            placeholder="saat"
                            aria-label={`Satır ${inv.row} saat`}
                            onChange={(e) => setFixDrafts((prev) => ({ ...prev, [key]: e.target.value }))}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && parsed != null && fixingKey === null) {
                                e.preventDefault();
                                void handleFixInvalidRow(inv);
                              }
                            }}
                            className="h-6 w-16 bg-background/85 px-1.5 text-right text-[11px] text-foreground tabular"
                          />
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            disabled={fixingKey !== null || parsed == null}
                            onClick={() => void handleFixInvalidRow(inv)}
                            className="h-6 gap-1 px-2 text-[11px]"
                          >
                            {busy ? <Loader2 className="size-3 animate-spin" /> : <Check className="size-3" />}
                            Düzelt
                          </Button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          );
        })()}

      {activeReport?.duplicateRows && activeReport.duplicateRows.length > 0 && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setShowDuplicates((v) => !v)}
              className="flex min-w-0 flex-1 items-center gap-2 text-left font-medium text-rose-800 dark:text-rose-300"
            >
              <Copy className="size-3.5 shrink-0" />
              <span>
                Google Sheet'te {activeReport.duplicateRows.length} çift (tekrarlı) satır bulundu — toplamı şişiriyor
                olabilir
              </span>
              <ChevronDown className={cn("size-3.5 shrink-0 transition-transform", !showDuplicates && "-rotate-90")} />
            </button>
            {activeReport.duplicateRows.length > 1 && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={deletingDupKey !== null}
                onClick={() => void handleDeleteDuplicates(activeReport.duplicateRows ?? [], "__all__")}
                className="h-6 shrink-0 gap-1 px-2.5 text-[11px] text-destructive hover:text-destructive"
              >
                {deletingDupKey === "__all__" ? (
                  <Loader2 className="size-3 animate-spin" />
                ) : (
                  <Trash2 className="size-3" />
                )}
                Tüm çiftleri sil ({activeReport.duplicateRows.length})
              </Button>
            )}
          </div>
          {showDuplicates && (
            <ul className="mt-2 max-h-60 space-y-1.5 overflow-y-auto border-t border-rose-500/20 pt-2 text-[11px] text-rose-950/85 dark:text-rose-200/90">
              {activeReport.duplicateRows.map((dup, idx) => {
                const key = `${dup.timesheetId}:${dup.row}:${dup.date}`;
                const busy = deletingDupKey === key || deletingDupKey === "__all__";
                return (
                  <li
                    key={`${key}-${idx}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md px-1 py-0.5 tabular hover:bg-rose-500/10"
                  >
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                      <span className="rounded bg-rose-500/20 px-1.5 py-0.5 font-medium">Satır {dup.row}</span>
                      <span className="text-muted-foreground">(Satır {dup.firstRow} ile aynı)</span>
                      <span className="font-medium">{dup.company}</span>
                      <span className="text-muted-foreground">
                        · {fmtIsoDateTr(dup.date)}
                        {dup.start ? ` ${dup.start}` : ""} · {fmtNum(dup.hours)} sa
                      </span>
                      {dup.details && <span className="truncate text-muted-foreground">— {dup.details}</span>}
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={deletingDupKey !== null}
                      onClick={() => void handleDeleteDuplicates([dup], key)}
                      className="h-6 shrink-0 gap-1 px-2 text-[11px] text-destructive hover:bg-destructive/10 hover:text-destructive"
                    >
                      {busy ? <Loader2 className="size-3 animate-spin" /> : <Trash2 className="size-3" />}
                      Sil
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {!loading && taxonomy && activeReport && rows.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-3 rounded-xl border bg-card px-6 py-12 text-center shadow-xs">
          <Wallet className="size-8 text-muted-foreground/60" />
          <div className="space-y-1">
            <div className="text-sm font-medium">Henüz müşteri bütçesi tanımlı değil</div>
            <p className="max-w-md text-xs text-muted-foreground">
              Müşteriler sayfasından aylık adam-gün bütçesi girdiğinde, Google Sheet başlangıç tarihinden itibaren ay ay
              çalışılan ve beklenen saatleri burada takip edebilirsin.
            </p>
          </div>
          <Button size="sm" onClick={onOpenClients}>
            Müşterilere git
          </Button>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Stat
              label="Aylık bütçe"
              value={`${fmtNum(summary.monthlyBudgetTotal)} ag`}
              hint={`${fmtNum(summary.monthlyBudgetTotal * dayHours)} saat/ay · her ay yenilenir`}
            />
            <Stat
              label={`Dönem toplamı (${periodRangeLabel})`}
              value={
                summary.periodBudgetTotal > 0
                  ? `${fmtNum(summary.periodUsedTotal)} / ${fmtNum(summary.periodBudgetTotal)} ag`
                  : `${fmtNum(summary.periodUsedTotal)} ag`
              }
              hint={
                summary.periodBudgetTotal > 0
                  ? `${fmtNum(summary.periodUsedTotal * dayHours)} / ${fmtNum(summary.periodBudgetTotal * dayHours)} sa · ${periodStatus?.label ?? ""}`
                  : `${fmtNum(summary.periodUsedTotal * dayHours)} saat`
              }
            />
            <Stat
              label="Aylık fatura (KDV dahil)"
              value={
                invoiceEntries.length > 0 ? invoiceEntries.map(([cur, amt]) => fmtMoney(amt, cur)).join(" + ") : "—"
              }
              hint={
                invoiceEntries.length > 0
                  ? `Yıllık: ${invoiceEntries.map(([cur, amt]) => fmtMoney(amt * 12, cur)).join(" + ")}`
                  : "Müşteriler'den fatura gir"
              }
            />
          </div>

          <div className="space-y-4">
            {rows.map((r) => {
              const totalStatus = r.periodBudget > 0 ? statusText(r.periodUsed, r.periodBudget) : null;
              const showProj = openProjects.has(r.client.id);
              const pace =
                year === currentYear && r.monthlyBudget > 0
                  ? monthlyPace(r.monthlyUsed[currentMonth] ?? 0, r.monthlyBudget)
                  : null;
              return (
                <section key={r.client.id} className="overflow-hidden rounded-xl border bg-card shadow-xs">
                  {/* Müşteri kart başlığı */}
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b bg-muted/20 px-4 py-3">
                    <div className="flex items-center gap-2.5">
                      <i className="size-3 shrink-0 rounded-full" style={{ background: r.color }} />
                      <div>
                        <div className="text-sm font-semibold text-foreground">{r.client.name}</div>
                        <div className="text-[11px] text-muted-foreground tabular">
                          {r.monthlyBudget > 0
                            ? `Aylık ${fmtNum(r.monthlyBudget)} ag (${fmtNum(r.monthlyBudget * dayHours)} sa)`
                            : "Bütçe tanımlı değil"}
                          {r.startDateIso ? ` · ${fmtIsoDateTr(r.startDateIso)}'ten` : ""}
                        </div>
                      </div>
                    </div>
                    <div className="text-right tabular">
                      <div className="text-xs font-medium text-foreground">
                        {r.periodBudget > 0
                          ? `${fmtNum(r.periodUsed)} / ${fmtNum(r.periodBudget)} ag`
                          : `${fmtNum(r.periodUsed)} ag`}
                        <span className="ml-1.5 font-normal text-muted-foreground">
                          (
                          {r.periodBudget > 0
                            ? `${fmtNum(r.periodUsed * dayHours)} / ${fmtNum(r.periodBudget * dayHours)} sa`
                            : `${fmtNum(r.periodUsed * dayHours)} sa`}
                          )
                        </span>
                      </div>
                      {totalStatus && (
                        <div
                          className={cn(
                            "text-[11px]",
                            totalStatus.tone === "over"
                              ? "font-medium text-destructive"
                              : totalStatus.tone === "ok"
                                ? "text-emerald-600 dark:text-emerald-400"
                                : "text-muted-foreground",
                          )}
                        >
                          {totalStatus.label}
                        </div>
                      )}
                    </div>
                  </div>
                  {pace && (
                    <div
                      className={cn(
                        "flex items-center gap-2 border-b px-4 py-2 text-[11px]",
                        pace.status === "over"
                          ? "bg-destructive/10 text-destructive"
                          : pace.status === "fast" || pace.status === "slow"
                            ? "bg-amber-500/10 text-amber-800 dark:text-amber-300"
                            : "bg-emerald-500/5 text-emerald-700 dark:text-emerald-400",
                      )}
                    >
                      <Gauge className="size-3.5 shrink-0" />
                      <span>{pace.message}</span>
                    </div>
                  )}

                  {/* Yatay kaydırmasız, ferah dikey ay-ay tablo */}
                  <table className="w-full border-collapse text-xs">
                    <thead>
                      <tr className="border-b text-[11px] text-muted-foreground">
                        <th className="px-4 py-2 text-left font-medium">Ay</th>
                        <th className="px-3 py-2 text-right font-medium">Adam-gün</th>
                        <th className="px-3 py-2 text-right font-medium">Çalışılan / Beklenen saat</th>
                        <th className="hidden px-3 py-2 text-left font-medium sm:table-cell">İlerleme</th>
                        <th className="px-4 py-2 text-right font-medium">Durum</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y">
                      {r.activeMonths.map((m) => {
                        const usedAg = r.monthlyUsed[m];
                        const budgetAg = r.monthlyBudget;
                        const usedHours = usedAg * dayHours;
                        const budgetHours = budgetAg * dayHours;
                        const isCurrent = year === currentYear && m === currentMonth;
                        const st = budgetAg > 0 ? statusText(usedAg, budgetAg) : null;
                        const pct = budgetAg > 0 ? Math.round((usedAg / budgetAg) * 100) : 0;
                        return (
                          <tr key={m} className={cn("hover:bg-accent/25", isCurrent && "bg-primary/5")}>
                            <td className="px-4 py-2.5 font-medium text-foreground">
                              <span>{MONTHS_FULL[m]}</span>
                              {isCurrent && (
                                <span className="ml-1.5 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                                  Bu ay
                                </span>
                              )}
                            </td>
                            <td className="px-3 py-2.5 text-right tabular whitespace-nowrap">
                              <span className="font-medium text-foreground">{fmtNum(usedAg)}</span>
                              {budgetAg > 0 && <span className="text-muted-foreground"> / {fmtNum(budgetAg)} ag</span>}
                            </td>
                            <td className="px-3 py-2.5 text-right tabular whitespace-nowrap">
                              <span className="font-medium text-foreground">{fmtNum(usedHours)} sa</span>
                              {budgetAg > 0 && (
                                <span className="text-muted-foreground"> / {fmtNum(budgetHours)} sa</span>
                              )}
                            </td>
                            <td className="hidden w-36 px-3 py-2.5 sm:table-cell">
                              {budgetAg > 0 ? (
                                <div className="flex items-center gap-2">
                                  <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                                    <div
                                      className={cn(
                                        "bar-grow-x h-full rounded-full transition-[width] duration-500 ease-[var(--ease-out-expo)]",
                                        st?.tone === "over"
                                          ? "bg-destructive"
                                          : st?.tone === "ok"
                                            ? "bg-emerald-500"
                                            : "bg-primary/70",
                                      )}
                                      style={{ width: `${Math.min(100, pct)}%` }}
                                    />
                                  </div>
                                  <span className="w-9 text-right text-[11px] text-muted-foreground tabular">
                                    %{pct}
                                  </span>
                                </div>
                              ) : (
                                <span className="text-muted-foreground/50">—</span>
                              )}
                            </td>
                            <td className="px-4 py-2.5 text-right tabular whitespace-nowrap">
                              {st ? (
                                <span
                                  className={cn(
                                    st.tone === "over"
                                      ? "font-medium text-destructive"
                                      : st.tone === "ok"
                                        ? "font-medium text-emerald-600 dark:text-emerald-400"
                                        : "text-muted-foreground",
                                  )}
                                >
                                  {st.label}
                                </span>
                              ) : (
                                <span className="text-muted-foreground/50">—</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>

                  {/* Bağlı projeler (istenirse açılır) */}
                  {r.projectRows.length > 0 && (
                    <div className="border-t bg-muted/10 px-4 py-2">
                      <button
                        type="button"
                        onClick={() => toggleProjects(r.client.id)}
                        className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground hover:text-foreground"
                      >
                        <ChevronDown className={cn("size-3.5 transition-transform", !showProj && "-rotate-90")} />
                        Bağlı projeler ({r.projectRows.length})
                      </button>
                      {showProj && (
                        <ul className="mt-2 space-y-1.5 pb-1">
                          {r.projectRows.map((pr) => {
                            const pst = pr.periodBudget > 0 ? statusText(pr.periodUsed, pr.periodBudget) : null;
                            return (
                              <li
                                key={pr.project.id}
                                className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-background px-3 py-1.5 text-xs"
                              >
                                <button
                                  type="button"
                                  onClick={() => onOpenProject(pr.project.id)}
                                  className="flex items-center gap-2 font-medium hover:underline"
                                >
                                  <i className="size-2 rounded-full" style={{ background: tagColor(pr.project) }} />
                                  <span>{pr.project.name}</span>
                                  {pr.budget > 0 && (
                                    <span className="text-[11px] font-normal text-muted-foreground tabular">
                                      (aylık {fmtNum(pr.budget)} ag · {fmtNum(pr.budget * dayHours)} sa)
                                    </span>
                                  )}
                                </button>
                                <div className="flex items-center gap-3 tabular">
                                  <span className="text-muted-foreground">
                                    {pr.periodBudget > 0
                                      ? `${fmtNum(pr.periodUsed)} / ${fmtNum(pr.periodBudget)} ag (${fmtNum(pr.periodUsed * dayHours)} / ${fmtNum(pr.periodBudget * dayHours)} sa)`
                                      : `${fmtNum(pr.periodUsed)} ag (${fmtNum(pr.periodUsed * dayHours)} sa)`}
                                  </span>
                                  {pst && (
                                    <span
                                      className={cn(
                                        "text-[11px]",
                                        pst.tone === "over"
                                          ? "font-medium text-destructive"
                                          : pst.tone === "ok"
                                            ? "text-emerald-600 dark:text-emerald-400"
                                            : "text-muted-foreground",
                                      )}
                                    >
                                      {pst.label}
                                    </span>
                                  )}
                                </div>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
