import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { ChevronLeft, ChevronRight, ChevronDown, Wallet } from "lucide-react";
import { api, type BudgetYearReport, type Client, type ClientContract, type Tag, type Taxonomy } from "../api";
import { Stat } from "../components/charts";
import { ErrorText } from "../components/settings";
import { Button } from "../components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "../components/ui/tabs";
import { friendlyError, useChanged } from "../lib/feedback";
import { clientColor, tagColor } from "../lib/tags";
import { cn } from "../lib/utils";

const MONTHS = ["Oca", "Şub", "Mar", "Nis", "May", "Haz", "Tem", "Ağu", "Eyl", "Eki", "Kas", "Ara"] as const;
const WEEKS_PER_MONTH = 4.33;

type CellMode = "used" | "diff";

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function fmtAg(v: number): string {
  return round1(v).toLocaleString("tr-TR", { maximumFractionDigits: 1 });
}

function fmtSignedAg(v: number): string {
  const r = round1(v);
  if (Math.abs(r) < 0.05) return "0";
  return `${r > 0 ? "+" : "−"}${Math.abs(r).toLocaleString("tr-TR", { maximumFractionDigits: 1 })}`;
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
  if (!c) return 0;
  const days = c.totalDays ?? (c.weeklyDays ? round1(c.weeklyDays * WEEKS_PER_MONTH) : null);
  const base = c.monthlyInvoice ?? (c.dailyRate && days ? c.dailyRate * days : 0);
  const extras = (c.extraItems ?? []).reduce((s, it) => s + (it.amount || 0), 0);
  const net = base + extras;
  return net * (1 + (c.vatRate ?? 20) / 100);
}

/**
 * Bütçeler sayfası: seçilen yılın 12 ayı boyunca her müşterinin (ve bağlı projelerinin)
 * aylık bütçesini ne kadar karşıladığını / aştığını ve yıl içi net dengesini gösterir.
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
  const currentMonth = now.getMonth(); // 0..11

  const [year, setYear] = useState(currentYear);
  const [cellMode, setCellMode] = useState<CellMode>("used");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [taxonomy, setTaxonomy] = useState<Taxonomy | null>(null);
  const [contracts, setContracts] = useState<Record<string, ClientContract>>({});
  const [report, setReport] = useState<BudgetYearReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  useChanged(reload);

  useEffect(() => {
    let live = true;
    Promise.all([api.taxonomy(), api.clientContracts(), api.budgetYearReport(year)]).then(
      ([t, c, r]) => {
        if (!live) return;
        setTaxonomy(t);
        setContracts(c);
        setReport(r);
        setError(null);
      },
      (e) => live && setError(friendlyError(e)),
    );
    return () => {
      live = false;
    };
  }, [year, tick]);

  const daySeconds = (report?.dayHours ?? 8) * 3600;
  // Seçilen yılda kaç ayın bütçesi kıyaslamaya dahil (geçmiş yıl: 12, bu yıl: 0..currentMonth, gelecek yıl: 0).
  const elapsedMonths = year < currentYear ? 12 : year > currentYear ? 0 : currentMonth + 1;

  const rows = useMemo(() => {
    if (!taxonomy || !report) return [];
    const { clients, tags, projectClients } = taxonomy;
    const projects = tags.filter((t) => t.kind === "project");

    return clients
      .map((client: Client) => {
        const contract = contracts[client.id];
        const monthlyBudget = client.budgetDays ?? contract?.totalDays ?? 0;
        const linked = projects.filter((p) => projectClients[p.id] === client.id);
        const monthlyUsed = Array.from({ length: 12 }, (_, m) => {
          const map = report.monthlyProjects[m] ?? {};
          const secs = linked.reduce((s, p) => s + (map[p.id] ?? 0), 0);
          return secs / daySeconds;
        });
        const yearUsed = monthlyUsed.reduce((s, v) => s + v, 0);
        // Sadece aktif olmuş ayları (veya çalışma olan ayları) hesaba kat:
        const activeBudgetMonths =
          monthlyBudget > 0
            ? monthlyUsed.reduce(
                (count, v, m) =>
                  m < elapsedMonths && (v > 0.01 || (m === currentMonth && year === currentYear)) ? count + 1 : count,
                0,
              )
            : 0;
        const expectedBudget = monthlyBudget * elapsedMonths;
        const netDiff = monthlyBudget > 0 ? yearUsed - expectedBudget : 0;
        const gross = monthlyGrossOf(contract);
        const currency = contract?.currency || "TRY";

        const projectRows = linked.map((p: Tag) => {
          const pBudget = p.budgetDays ?? 0;
          const pMonthly = Array.from({ length: 12 }, (_, m) => (report.monthlyProjects[m]?.[p.id] ?? 0) / daySeconds);
          const pYearUsed = pMonthly.reduce((s, v) => s + v, 0);
          const pNet = pBudget > 0 ? pYearUsed - pBudget * elapsedMonths : 0;
          return { project: p, budget: pBudget, monthly: pMonthly, yearUsed: pYearUsed, netDiff: pNet };
        });

        return {
          client,
          contract,
          color: clientColor(clients, client.id),
          monthlyBudget,
          monthlyUsed,
          yearUsed,
          expectedBudget,
          netDiff,
          activeBudgetMonths,
          gross,
          currency,
          projectRows,
        };
      })
      .filter((r) => r.monthlyBudget > 0 || r.yearUsed > 0.01 || r.gross > 0)
      .sort((a, b) => b.monthlyBudget - a.monthlyBudget || b.yearUsed - a.yearUsed);
  }, [taxonomy, contracts, report, daySeconds, elapsedMonths, currentMonth, year, currentYear]);

  const summary = useMemo(() => {
    const budgeted = rows.filter((r) => r.monthlyBudget > 0);
    const monthlyBudgetTotal = budgeted.reduce((s, r) => s + r.monthlyBudget, 0);
    const yearUsedTotal = budgeted.reduce((s, r) => s + r.yearUsed, 0);
    const expectedTotal = monthlyBudgetTotal * elapsedMonths;
    const netDiff = yearUsedTotal - expectedTotal;
    const overMonths = budgeted.reduce(
      (count, r) => count + r.monthlyUsed.filter((u, m) => m < elapsedMonths && u > r.monthlyBudget + 0.05).length,
      0,
    );
    const invoicesByCurrency = new Map<string, number>();
    for (const r of rows) {
      if (r.gross > 0) {
        invoicesByCurrency.set(r.currency, (invoicesByCurrency.get(r.currency) ?? 0) + r.gross);
      }
    }
    return { monthlyBudgetTotal, yearUsedTotal, expectedTotal, netDiff, overMonths, invoicesByCurrency };
  }, [rows, elapsedMonths]);

  function toggleExpand(id: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const invoiceEntries = [...summary.invoicesByCurrency.entries()];

  return (
    <div className="mx-auto w-full max-w-7xl space-y-5 px-6 pt-2 pb-10">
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
        {year !== currentYear && (
          <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => setYear(currentYear)}>
            Bu yıl
          </Button>
        )}
        <div className="flex-1" />
        <Tabs value={cellMode} onValueChange={(v) => setCellMode(v as CellMode)}>
          <TabsList aria-label="Hücre görünümü">
            <TabsTrigger value="used" className="px-2.5 text-xs">
              Gerçekleşen
            </TabsTrigger>
            <TabsTrigger value="diff" className="px-2.5 text-xs">
              Fark (+/-)
            </TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      <ErrorText>{error}</ErrorText>

      {taxonomy && rows.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-3 rounded-xl border bg-card px-6 py-12 text-center shadow-xs">
          <Wallet className="size-8 text-muted-foreground/60" />
          <div className="space-y-1">
            <div className="text-sm font-medium">Henüz müşteri bütçesi tanımlı değil</div>
            <p className="max-w-md text-xs text-muted-foreground">
              Müşteriler sayfasından aylık adam-gün bütçesi ve fatura tutarını tanımladığında, burada yılın 12 ayı
              boyunca karşılama ve aşım durumunu takip edebilirsin.
            </p>
          </div>
          <Button size="sm" onClick={onOpenClients}>
            Müşterilere git
          </Button>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat
              label="Aylık toplam bütçe"
              value={`${fmtAg(summary.monthlyBudgetTotal)} ag`}
              hint={`Yıllık ×12: ${fmtAg(summary.monthlyBudgetTotal * 12)} ag`}
            />
            <Stat
              label={`${year} gerçekleşen`}
              value={`${fmtAg(summary.yearUsedTotal)} ag`}
              hint={`${elapsedMonths} aylık hedef: ${fmtAg(summary.expectedTotal)} ag`}
            />
            <Stat
              label="Yıl içi net denge"
              value={`${fmtSignedAg(summary.netDiff)} ag`}
              hint={
                summary.overMonths > 0
                  ? `${summary.overMonths} ayda bütçe aşıldı`
                  : summary.netDiff > 0.05
                    ? "Bütçe üzerinde"
                    : "Bütçe dahilinde"
              }
            />
            <Stat
              label="Aylık fatura (KDV dahil)"
              value={
                invoiceEntries.length > 0 ? invoiceEntries.map(([cur, amt]) => fmtMoney(amt, cur)).join(" + ") : "—"
              }
              hint={
                invoiceEntries.length > 0
                  ? `Yıllık ×12: ${invoiceEntries.map(([cur, amt]) => fmtMoney(amt * 12, cur)).join(" + ")}`
                  : "Müşteriler'den fatura gir"
              }
            />
          </div>

          <div className="overflow-x-auto rounded-xl border bg-card shadow-xs">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="border-b bg-muted/30 text-[11px] text-muted-foreground">
                  <th className="sticky left-0 z-10 min-w-44 bg-card px-3 py-2.5 text-left font-medium">Müşteri</th>
                  <th className="px-2.5 py-2.5 text-right font-medium whitespace-nowrap">Aylık</th>
                  {MONTHS.map((label, m) => {
                    const isCurrent = year === currentYear && m === currentMonth;
                    return (
                      <th
                        key={label}
                        className={cn(
                          "min-w-14 px-2 py-2.5 text-center font-medium",
                          isCurrent && "bg-primary/5 text-foreground",
                        )}
                      >
                        {label}
                      </th>
                    );
                  })}
                  <th className="px-2.5 py-2.5 text-right font-medium whitespace-nowrap">Toplam</th>
                  <th className="px-3 py-2.5 text-right font-medium whitespace-nowrap">Net denge</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {rows.map((r) => {
                  const isOpen = expanded.has(r.client.id);
                  const hasProjects = r.projectRows.length > 0;
                  return (
                    <Fragment key={r.client.id}>
                      <tr className="hover:bg-accent/30">
                        <td className="sticky left-0 z-10 bg-card px-3 py-2.5 font-medium">
                          <button
                            type="button"
                            className="flex w-full items-center gap-2 text-left"
                            onClick={() => hasProjects && toggleExpand(r.client.id)}
                          >
                            {hasProjects ? (
                              <ChevronDown
                                className={cn(
                                  "size-3.5 shrink-0 text-muted-foreground transition-transform",
                                  !isOpen && "-rotate-90",
                                )}
                              />
                            ) : (
                              <span className="size-3.5 shrink-0" />
                            )}
                            <i className="size-2.5 shrink-0 rounded-full" style={{ background: r.color }} />
                            <span className="truncate">{r.client.name}</span>
                          </button>
                        </td>
                        <td className="px-2.5 py-2.5 text-right text-muted-foreground tabular whitespace-nowrap">
                          {r.monthlyBudget > 0 ? `${fmtAg(r.monthlyBudget)} ag` : "—"}
                        </td>
                        {r.monthlyUsed.map((used, m) => {
                          const isFuture = year === currentYear && m > currentMonth;
                          const isCurrent = year === currentYear && m === currentMonth;
                          return (
                            <MonthCell
                              key={m}
                              used={used}
                              budget={r.monthlyBudget}
                              mode={cellMode}
                              isFuture={isFuture}
                              isCurrent={isCurrent}
                            />
                          );
                        })}
                        <td className="px-2.5 py-2.5 text-right font-medium tabular whitespace-nowrap">
                          {r.yearUsed > 0.04 ? `${fmtAg(r.yearUsed)} ag` : "—"}
                        </td>
                        <td
                          className={cn(
                            "px-3 py-2.5 text-right font-medium tabular whitespace-nowrap",
                            r.monthlyBudget <= 0
                              ? "text-muted-foreground"
                              : r.netDiff > 0.05
                                ? "text-destructive"
                                : "text-emerald-600 dark:text-emerald-400",
                          )}
                        >
                          {r.monthlyBudget > 0 ? `${fmtSignedAg(r.netDiff)} ag` : "—"}
                        </td>
                      </tr>
                      {isOpen &&
                        r.projectRows.map((pr) => (
                          <tr key={pr.project.id} className="bg-muted/15 text-[11px] hover:bg-accent/25">
                            <td className="sticky left-0 z-10 bg-muted/15 py-2 pr-3 pl-9">
                              <button
                                type="button"
                                onClick={() => onOpenProject(pr.project.id)}
                                className="flex items-center gap-1.5 text-left hover:underline"
                              >
                                <i
                                  className="size-2 shrink-0 rounded-full"
                                  style={{ background: tagColor(pr.project) }}
                                />
                                <span className="truncate text-muted-foreground">{pr.project.name}</span>
                              </button>
                            </td>
                            <td className="px-2.5 py-2 text-right text-muted-foreground tabular whitespace-nowrap">
                              {pr.budget > 0 ? `${fmtAg(pr.budget)} ag` : "—"}
                            </td>
                            {pr.monthly.map((used, m) => {
                              const isFuture = year === currentYear && m > currentMonth;
                              const isCurrent = year === currentYear && m === currentMonth;
                              return (
                                <MonthCell
                                  key={m}
                                  used={used}
                                  budget={pr.budget}
                                  mode={cellMode}
                                  isFuture={isFuture}
                                  isCurrent={isCurrent}
                                  subtle
                                />
                              );
                            })}
                            <td className="px-2.5 py-2 text-right text-muted-foreground tabular whitespace-nowrap">
                              {pr.yearUsed > 0.04 ? `${fmtAg(pr.yearUsed)} ag` : "—"}
                            </td>
                            <td
                              className={cn(
                                "px-3 py-2 text-right tabular whitespace-nowrap",
                                pr.budget <= 0
                                  ? "text-muted-foreground"
                                  : pr.netDiff > 0.05
                                    ? "text-destructive"
                                    : "text-emerald-600 dark:text-emerald-400",
                              )}
                            >
                              {pr.budget > 0 ? `${fmtSignedAg(pr.netDiff)} ag` : "—"}
                            </td>
                          </tr>
                        ))}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="flex flex-wrap items-center gap-4 text-[11px] text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <i className="size-2.5 rounded-sm bg-emerald-500/25 ring-1 ring-emerald-500/40" />
              Bütçe karşılandı (%80–%100)
            </span>
            <span className="inline-flex items-center gap-1.5">
              <i className="size-2.5 rounded-sm bg-destructive/20 ring-1 ring-destructive/40" />
              Bütçe aşıldı (&gt;%100)
            </span>
            <span className="inline-flex items-center gap-1.5">
              <i className="size-2.5 rounded-sm bg-muted ring-1 ring-border" />
              Bütçe altında (&lt;%80)
            </span>
            <span className="ml-auto">Bir adam-gün = {String(report?.dayHours ?? 8).replace(".", ",")} saat</span>
          </div>
        </>
      )}
    </div>
  );
}

function MonthCell({
  used,
  budget,
  mode,
  isFuture,
  isCurrent,
  subtle,
}: {
  used: number;
  budget: number;
  mode: CellMode;
  isFuture: boolean;
  isCurrent: boolean;
  subtle?: boolean;
}) {
  if (isFuture && used < 0.05) {
    return (
      <td className={cn("px-2 py-2 text-center text-muted-foreground/40 tabular", isCurrent && "bg-primary/5")}>—</td>
    );
  }
  const hasUsed = used >= 0.05;
  const hasBudget = budget > 0;
  const diff = hasBudget ? used - budget : 0;
  const ratio = hasBudget ? used / budget : 0;
  const isOver = hasBudget && diff > 0.05;
  const isMet = hasBudget && !isOver && ratio >= 0.8;

  const tone = isOver
    ? "bg-destructive/10 text-destructive"
    : isMet
      ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
      : isCurrent
        ? "bg-primary/5"
        : "";

  const title = hasBudget
    ? `Gerçekleşen: ${fmtAg(used)} ag · Bütçe: ${fmtAg(budget)} ag · Fark: ${fmtSignedAg(diff)} ag (%${Math.round(ratio * 100)})`
    : `Gerçekleşen: ${fmtAg(used)} ag`;

  if (!hasUsed && !hasBudget) {
    return <td className={cn("px-2 py-2 text-center text-muted-foreground/40 tabular", tone)}>—</td>;
  }

  return (
    <td className={cn("px-1.5 py-1.5 text-center tabular", tone)} title={title}>
      {mode === "used" ? (
        <div className="leading-tight">
          <div className={cn(!subtle && hasUsed && "font-medium", !hasUsed && "text-muted-foreground/50")}>
            {hasUsed ? fmtAg(used) : "0"}
          </div>
          {hasBudget && (hasUsed || !isFuture) && (
            <div
              className={cn(
                "text-[10px]",
                isOver
                  ? "font-medium text-destructive"
                  : isMet
                    ? "text-emerald-600/80 dark:text-emerald-400/80"
                    : "text-muted-foreground/70",
              )}
            >
              {fmtSignedAg(diff)}
            </div>
          )}
        </div>
      ) : (
        <div className={cn("font-medium", !hasBudget && "font-normal text-muted-foreground/50")}>
          {hasBudget ? fmtSignedAg(diff) : hasUsed ? fmtAg(used) : "—"}
        </div>
      )}
    </td>
  );
}
