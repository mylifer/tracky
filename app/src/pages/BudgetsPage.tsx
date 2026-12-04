import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, Wallet } from "lucide-react";
import { api, type BudgetYearReport, type Client, type ClientContract, type Tag, type Taxonomy } from "../api";
import { Stat } from "../components/charts";
import { ErrorText } from "../components/settings";
import { Button } from "../components/ui/button";
import { friendlyError, useChanged } from "../lib/feedback";
import { clientColor, tagColor } from "../lib/tags";
import { cn } from "../lib/utils";

const MONTHS = ["Oca", "Şub", "Mar", "Nis", "May", "Haz", "Tem", "Ağu", "Eyl", "Eki", "Kas", "Ara"] as const;
const WEEKS_PER_MONTH = 4.33;

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function fmtAg(v: number): string {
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
  if (!c) return 0;
  const days = c.totalDays ?? (c.weeklyDays ? round1(c.weeklyDays * WEEKS_PER_MONTH) : null);
  const base = c.monthlyInvoice ?? (c.dailyRate && days ? c.dailyRate * days : 0);
  const extras = (c.extraItems ?? []).reduce((s, it) => s + (it.amount || 0), 0);
  return (base + extras) * (1 + (c.vatRate ?? 20) / 100);
}

/** Sade durum metni: "+/-" yerine açık Türkçe ("0,5 aşıldı" / "1,5 kaldı" / "Tam"). */
function statusText(used: number, budget: number): { label: string; tone: "over" | "ok" | "under" } {
  const diff = round1(used - budget);
  if (diff > 0.05) return { label: `${fmtAg(diff)} aşıldı`, tone: "over" };
  if (diff < -0.05) return { label: `${fmtAg(-diff)} kaldı`, tone: used / budget >= 0.8 ? "ok" : "under" };
  return { label: "Tam", tone: "ok" };
}

/**
 * Bütçeler sayfası: Google Sheet (veya ilk takip kaydı) başlangıcından itibaren
 * yalnızca kayıtlı ayları gösterir; her ayın ne kadar karşılandığını ve aşıldığını
 * açık Türkçe ifadelerle sunar.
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
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [taxonomy, setTaxonomy] = useState<Taxonomy | null>(null);
  const [contracts, setContracts] = useState<Record<string, ClientContract>>({});
  const [report, setReport] = useState<BudgetYearReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  useChanged(reload);

  useEffect(() => {
    let live = true;
    setLoading(true);
    Promise.all([api.taxonomy(), api.clientContracts(), api.budgetYearReport(year)]).then(
      ([t, c, r]) => {
        if (!live) return;
        setTaxonomy(t);
        setContracts(c);
        setReport(r);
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

  const daySeconds = (report?.dayHours ?? 8) * 3600;
  const endMonth = year < currentYear ? 11 : year > currentYear ? -1 : currentMonth;
  const globalStartMonth = monthOfIso(report?.earliestDate) ?? (endMonth >= 0 ? endMonth : 0);
  const visibleMonths = useMemo(() => {
    if (endMonth < 0) return [];
    const start = Math.min(globalStartMonth, endMonth);
    return Array.from({ length: endMonth - start + 1 }, (_, i) => start + i);
  }, [globalStartMonth, endMonth]);

  const hasSheetSource = report ? Object.keys(report.sheetClients).length > 0 : false;

  const rows = useMemo(() => {
    if (!taxonomy || !report) return [];
    const { clients, tags, projectClients } = taxonomy;
    const projects = tags.filter((t) => t.kind === "project");

    return clients
      .map((client: Client) => {
        const contract = contracts[client.id];
        const monthlyBudget = client.budgetDays ?? contract?.totalDays ?? 0;
        const linked = projects.filter((p) => projectClients[p.id] === client.id);
        const sheetArr = report.sheetClients[client.id];
        const fromSheet = !!sheetArr;

        const monthlyUsed = Array.from({ length: 12 }, (_, m) => {
          if (sheetArr) return (sheetArr[m] ?? 0) / daySeconds;
          const map = report.monthlyProjects[m] ?? {};
          return linked.reduce((s, p) => s + (map[p.id] ?? 0), 0) / daySeconds;
        });

        // Bu müşterinin değerlendirme başlangıç ayı (önce Google Sheet'teki ilk günü, yoksa ilk aktif ayı).
        const firstActiveMonth = monthlyUsed.findIndex((v) => v > 0.04);
        const clientStartMonth =
          monthOfIso(report.clientStartDates[client.id]) ??
          (firstActiveMonth >= 0 ? firstActiveMonth : globalStartMonth);

        const activeMonths = visibleMonths.filter((m) => m >= clientStartMonth);
        const periodUsed = activeMonths.reduce((s, m) => s + monthlyUsed[m], 0);
        const periodBudget = monthlyBudget * activeMonths.length;
        const gross = monthlyGrossOf(contract);
        const currency = contract?.currency || "TRY";

        const projectRows = linked.map((p: Tag) => {
          const pBudget = p.budgetDays ?? 0;
          const pMonthly = Array.from({ length: 12 }, (_, m) => (report.monthlyProjects[m]?.[p.id] ?? 0) / daySeconds);
          const pUsed = activeMonths.reduce((s, m) => s + pMonthly[m], 0);
          return {
            project: p,
            budget: pBudget,
            monthly: pMonthly,
            periodUsed: pUsed,
            periodBudget: pBudget * activeMonths.length,
          };
        });

        return {
          client,
          color: clientColor(clients, client.id),
          monthlyBudget,
          monthlyUsed,
          clientStartMonth,
          startDateIso: report.clientStartDates[client.id] ?? null,
          fromSheet,
          periodUsed,
          periodBudget,
          gross,
          currency,
          projectRows,
        };
      })
      .filter((r) => r.monthlyBudget > 0 || r.periodUsed > 0.04 || r.gross > 0)
      .sort((a, b) => b.monthlyBudget - a.monthlyBudget || b.periodUsed - a.periodUsed);
  }, [taxonomy, contracts, report, daySeconds, visibleMonths, globalStartMonth]);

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

  function toggleExpand(id: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const periodRangeLabel =
    visibleMonths.length === 0
      ? String(year)
      : visibleMonths.length === 1
        ? `${MONTHS[visibleMonths[0]]} ${year}`
        : `${MONTHS[visibleMonths[0]]} – ${MONTHS[visibleMonths[visibleMonths.length - 1]]} ${year}`;

  const periodStatus =
    summary.periodBudgetTotal > 0 ? statusText(summary.periodUsedTotal, summary.periodBudgetTotal) : null;
  const invoiceEntries = [...summary.invoicesByCurrency.entries()];

  return (
    <div className="mx-auto w-full max-w-6xl space-y-5 px-6 pt-2 pb-10">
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
        {report?.earliestDate && (
          <span className="text-xs text-muted-foreground">
            Başlangıç: <strong className="font-medium text-foreground">{fmtIsoDateTr(report.earliestDate)}</strong>
            {hasSheetSource ? " · Google Sheet" : " · Takip kayıtları"}
          </span>
        )}
      </div>

      <ErrorText>{error}</ErrorText>

      {!loading && taxonomy && rows.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-3 rounded-xl border bg-card px-6 py-12 text-center shadow-xs">
          <Wallet className="size-8 text-muted-foreground/60" />
          <div className="space-y-1">
            <div className="text-sm font-medium">Henüz müşteri bütçesi tanımlı değil</div>
            <p className="max-w-md text-xs text-muted-foreground">
              Müşteriler sayfasından aylık adam-gün bütçesi girdiğinde, Google Sheet başlangıç tarihinden itibaren ay ay
              karşılama ve aşım durumunu burada görebilirsin.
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
              value={`${fmtAg(summary.monthlyBudgetTotal)} ag`}
              hint="Her ayın 1'inde yenilenir"
            />
            <Stat
              label={`Dönem toplamı (${periodRangeLabel})`}
              value={
                summary.periodBudgetTotal > 0
                  ? `${fmtAg(summary.periodUsedTotal)} / ${fmtAg(summary.periodBudgetTotal)} ag`
                  : `${fmtAg(summary.periodUsedTotal)} ag`
              }
              hint={periodStatus ? periodStatus.label : "Bütçe girilmemiş"}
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

          <div className="overflow-x-auto rounded-xl border bg-card shadow-xs">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="border-b bg-muted/30 text-[11px] text-muted-foreground">
                  <th className="sticky left-0 z-10 min-w-44 bg-card px-3.5 py-2.5 text-left font-medium">Müşteri</th>
                  {visibleMonths.map((m) => {
                    const isCurrent = year === currentYear && m === currentMonth;
                    return (
                      <th
                        key={m}
                        className={cn(
                          "min-w-24 px-3 py-2.5 text-center font-medium",
                          isCurrent && "bg-primary/5 text-foreground",
                        )}
                      >
                        {MONTHS[m]}
                      </th>
                    );
                  })}
                  <th className="min-w-32 px-3.5 py-2.5 text-right font-medium whitespace-nowrap">Dönem toplamı</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {rows.map((r) => {
                  const isOpen = expanded.has(r.client.id);
                  const hasProjects = r.projectRows.length > 0;
                  const totalStatus = r.periodBudget > 0 ? statusText(r.periodUsed, r.periodBudget) : null;
                  return (
                    <Fragment key={r.client.id}>
                      <tr className="hover:bg-accent/25">
                        <td className="sticky left-0 z-10 bg-card px-3.5 py-3">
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
                            <div className="min-w-0">
                              <div className="truncate font-medium text-foreground">{r.client.name}</div>
                              <div className="text-[11px] text-muted-foreground tabular">
                                {r.monthlyBudget > 0 ? `Aylık ${fmtAg(r.monthlyBudget)} ag` : "Bütçe yok"}
                                {r.startDateIso ? ` · ${fmtIsoDateTr(r.startDateIso)}'ten` : ""}
                              </div>
                            </div>
                          </button>
                        </td>
                        {visibleMonths.map((m) => (
                          <MonthCell
                            key={m}
                            used={r.monthlyUsed[m]}
                            budget={r.monthlyBudget}
                            beforeStart={m < r.clientStartMonth}
                            isCurrent={year === currentYear && m === currentMonth}
                          />
                        ))}
                        <td className="px-3.5 py-3 text-right tabular whitespace-nowrap">
                          <div className="font-medium text-foreground">
                            {r.periodBudget > 0
                              ? `${fmtAg(r.periodUsed)} / ${fmtAg(r.periodBudget)} ag`
                              : r.periodUsed > 0.04
                                ? `${fmtAg(r.periodUsed)} ag`
                                : "—"}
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
                        </td>
                      </tr>
                      {isOpen &&
                        r.projectRows.map((pr) => {
                          const pStatus = pr.periodBudget > 0 ? statusText(pr.periodUsed, pr.periodBudget) : null;
                          return (
                            <tr key={pr.project.id} className="bg-muted/15 text-[11px] hover:bg-accent/20">
                              <td className="sticky left-0 z-10 bg-muted/15 py-2.5 pr-3.5 pl-10">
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
                                  {pr.budget > 0 && (
                                    <span className="text-[10px] text-muted-foreground/70 tabular">
                                      ({fmtAg(pr.budget)} ag/ay)
                                    </span>
                                  )}
                                </button>
                              </td>
                              {visibleMonths.map((m) => (
                                <MonthCell
                                  key={m}
                                  used={pr.monthly[m]}
                                  budget={pr.budget}
                                  beforeStart={m < r.clientStartMonth}
                                  isCurrent={year === currentYear && m === currentMonth}
                                  subtle
                                />
                              ))}
                              <td className="px-3.5 py-2.5 text-right tabular whitespace-nowrap">
                                <div className="text-muted-foreground">
                                  {pr.periodBudget > 0
                                    ? `${fmtAg(pr.periodUsed)} / ${fmtAg(pr.periodBudget)} ag`
                                    : pr.periodUsed > 0.04
                                      ? `${fmtAg(pr.periodUsed)} ag`
                                      : "—"}
                                </div>
                                {pStatus && (
                                  <div
                                    className={cn(
                                      "text-[10px]",
                                      pStatus.tone === "over"
                                        ? "font-medium text-destructive"
                                        : pStatus.tone === "ok"
                                          ? "text-emerald-600 dark:text-emerald-400"
                                          : "text-muted-foreground/80",
                                    )}
                                  >
                                    {pStatus.label}
                                  </div>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

function MonthCell({
  used,
  budget,
  beforeStart,
  isCurrent,
  subtle,
}: {
  used: number;
  budget: number;
  beforeStart: boolean;
  isCurrent: boolean;
  subtle?: boolean;
}) {
  if (beforeStart && used < 0.05) {
    return <td className="px-3 py-2.5 text-center text-muted-foreground/40 tabular">—</td>;
  }

  const hasBudget = budget > 0;
  const st = hasBudget ? statusText(used, budget) : null;
  const toneBg =
    st?.tone === "over"
      ? "bg-destructive/10"
      : st?.tone === "ok"
        ? "bg-emerald-500/10"
        : isCurrent
          ? "bg-primary/5"
          : "";

  return (
    <td className={cn("px-3 py-2.5 text-center tabular whitespace-nowrap", toneBg)}>
      <div className={cn(!subtle && "font-medium text-foreground", subtle && "text-muted-foreground")}>
        {hasBudget ? `${fmtAg(used)} / ${fmtAg(budget)}` : used >= 0.05 ? `${fmtAg(used)} ag` : "—"}
      </div>
      {st && (
        <div
          className={cn(
            "text-[10px]",
            st.tone === "over"
              ? "font-medium text-destructive"
              : st.tone === "ok"
                ? "text-emerald-600 dark:text-emerald-400"
                : "text-muted-foreground",
          )}
        >
          {st.label}
        </div>
      )}
    </td>
  );
}
