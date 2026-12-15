import { useState } from "react";
import type { Budgets, BudgetUsage, Client, Tag, Trends as TrendsData } from "../../api";
import {
  budgetRatio,
  budgetState,
  burnDown,
  formatDays,
  isMonthlyBudget,
  monthlyPace,
  weeksLeft,
} from "../../lib/budget";
import { addDays, formatDate, today } from "../../lib/dates";
import { clientColor, tagColor } from "../../lib/tags";
import { cn } from "../../lib/utils";

/**
 * Sözleşme bütçeleri: her proje ve müşteri için kalan adam-günün dönem boyunca nasıl azaldığı
 * (haftalık süreden geriye doğru hesaplanır), kalan ve bu hızla kaç haftada biteceği.
 */
export function BudgetSection({
  data,
  budgets,
  tags,
  clients,
  links,
  weeks,
}: {
  data: TrendsData;
  budgets: Budgets;
  tags: Map<string, Tag>;
  clients: Client[];
  links: Record<string, string>;
  weeks: number;
}) {
  const weeklyOf = (projectIds: string[]) =>
    data.periods.map((_, i) =>
      projectIds.reduce((sum, id) => sum + (data.projects.find((s) => s.id === id)?.seconds[i] ?? 0), 0),
    );
  const rows = [
    ...budgets.projects.map((u) => {
      const tag = tags.get(u.id);
      return { key: `p:${u.id}`, name: tag?.name ?? "Proje", color: tagColor(tag), usage: u, weekly: weeklyOf([u.id]) };
    }),
    ...budgets.clients.map((u) => ({
      key: `c:${u.id}`,
      name: clients.find((c) => c.id === u.id)?.name ?? "Müşteri",
      color: clientColor(clients, u.id),
      usage: u,
      weekly: weeklyOf(Object.keys(links).filter((p) => links[p] === u.id)),
    })),
  ].sort((a, b) => budgetRatio(b.usage) - budgetRatio(a.usage));
  return (
    <section className="space-y-2">
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)_88px_88px] items-end gap-3 px-4 text-[11px] text-muted-foreground">
        <span className="text-[13px] font-semibold text-foreground">Sözleşme bütçeleri</span>
        <span>Kalan adam-gün, son {weeks} hafta</span>
        <span className="text-right">Kalan</span>
        <span className="text-right" title="Süren hafta hariç son 4 haftanın ortalama hızıyla">
          Bu hızla
        </span>
      </div>
      <ul className="divide-y rounded-xl border bg-card shadow-xs">
        {rows.map(({ key, ...r }) => (
          <BurnRow key={key} {...r} periods={data.periods} dayHours={budgets.dayHours} />
        ))}
      </ul>
      <p className="px-1 text-xs text-muted-foreground">
        Bütçe bugüne kadar yazılan tüm süreyle kıyaslanır; bir adam-gün {String(budgets.dayHours).replace(".", ",")}{" "}
        saat (Zaman çizelgesi ayarı). Müşteri satırı bağlı projelerin toplamıdır.
      </p>
    </section>
  );
}

function BurnRow({
  name,
  color,
  usage,
  weekly,
  periods,
  dayHours,
}: {
  name: string;
  color: string;
  usage: BudgetUsage;
  weekly: number[];
  periods: string[];
  dayHours: number;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const [simPace, setSimPace] = useState<number | null>(null);
  const isMonthly = isMonthlyBudget(usage);
  const ratio = budgetRatio(usage);
  const remaining = usage.budgetSeconds - usage.usedSeconds;
  const days = (v: number) => formatDays(Math.abs(v), dayHours);
  const line = budgetState(usage) === "over" ? "var(--destructive)" : color;

  if (isMonthly) {
    const usedAg = usage.usedSeconds / ((dayHours || 8) * 3600);
    const budgetAg = usage.budgetSeconds / ((dayHours || 8) * 3600);
    const paceInfo = monthlyPace(usedAg, budgetAg);
    const paceLabel =
      paceInfo?.status === "over"
        ? "Aşıldı"
        : paceInfo?.status === "fast"
          ? "Hızlı"
          : paceInfo?.status === "slow"
            ? "Sakin"
            : "Dengede";
    return (
      <li className="space-y-1.5 px-4 py-2.5">
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)_88px_88px] items-center gap-3">
          <span className="flex min-w-0 items-center gap-2">
            <i className="size-2 shrink-0 rounded-full" style={{ background: color }} />
            <span className="min-w-0">
              <span className="flex items-center gap-1.5">
                <span className="truncate text-[13px] font-medium">{name}</span>
                <span className="shrink-0 rounded bg-muted px-1 py-px text-[10px] text-muted-foreground">Aylık</span>
              </span>
              <span className="block text-[11px] text-muted-foreground tabular">
                {days(usage.usedSeconds)} / {days(usage.budgetSeconds)} ag · %{Math.round(ratio * 100)}
              </span>
            </span>
          </span>
          <div className="space-y-1">
            <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
              <div
                className="bar-grow-x h-full rounded-full transition-[width] duration-500 ease-[var(--ease-out-expo)]"
                style={{ width: `${Math.min(100, Math.max(ratio > 0 ? 3 : 0, ratio * 100))}%`, background: line }}
              />
            </div>
            {paceInfo && <p className="truncate text-[11px] text-muted-foreground">{paceInfo.message}</p>}
          </div>
          <span className={cn("text-right text-[13px] tabular", remaining < 0 && "text-destructive")}>
            {remaining < 0 ? `−${days(remaining)}` : days(remaining)} ag
          </span>
          <span className="text-right text-[13px] text-muted-foreground">{paceLabel}</span>
        </div>
      </li>
    );
  }

  const points = burnDown(usage.budgetSeconds, usage.usedSeconds, weekly);
  const top = Math.max(usage.budgetSeconds, ...points);
  const bottom = Math.min(0, ...points);
  const y = (v: number) => 34 - ((v - bottom) / Math.max(1, top - bottom)) * 32;
  const x = (i: number) => (i / Math.max(1, points.length - 1)) * 100;
  const left = weeksLeft(remaining, weekly);
  const remainingDays = Math.max(0, remaining / (dayHours * 3600));
  const actualPace = left && left > 0 ? Math.min(5, Math.max(0.25, Math.round((remainingDays / left) * 4) / 4)) : 1;
  const pace = simPace ?? actualPace;
  const simWeeks = remainingDays > 0 && pace > 0 ? remainingDays / pace : null;
  const finishDate = simWeeks !== null ? formatDate(addDays(today(), Math.round(simWeeks * 7))) : null;
  const status = (v: number) => `${days(v)} ag ${v < 0 ? "aşıldı" : "kaldı"}`;
  // Nokta 0 dönemin başı, i. nokta (i-1). haftanın sonu; son nokta şimdi.
  const pointLabel = (i: number) =>
    i === 0
      ? `${formatDate(new Date(periods[0]))} başı`
      : i === points.length - 1
        ? "şimdi"
        : `${formatDate(addDays(new Date(periods[i - 1]), 6))} sonu`;
  return (
    <li className="space-y-2 px-4 py-2.5">
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)_88px_88px] items-center gap-3">
        <span className="flex min-w-0 items-center gap-2">
          <i className="size-2 shrink-0 rounded-full" style={{ background: color }} />
          <span className="min-w-0">
            <span className="block truncate text-[13px] font-medium">{name}</span>
            <span className="block text-[11px] text-muted-foreground tabular">
              {days(usage.usedSeconds)} / {days(usage.budgetSeconds)} ag · %{Math.round(budgetRatio(usage) * 100)}
            </span>
          </span>
        </span>
        <span className="relative h-9" onMouseLeave={() => setHover(null)}>
          <svg viewBox="0 0 100 36" preserveAspectRatio="none" className="absolute inset-0 size-full overflow-visible">
            {bottom < 0 && (
              <line
                x1={0}
                x2={100}
                y1={y(0)}
                y2={y(0)}
                stroke="var(--border)"
                strokeDasharray="2 2"
                vectorEffect="non-scaling-stroke"
              />
            )}
            <polyline
              points={points.map((v, i) => `${x(i)},${y(v)}`).join(" ")}
              pathLength={1}
              fill="none"
              stroke={line}
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
              className="line-draw"
            />
          </svg>
          {hover !== null && (
            <i
              className="pointer-events-none absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-card transition-[left,top] duration-100 ease-out"
              style={{ left: `${x(hover)}%`, top: `${(y(points[hover]) / 36) * 100}%`, background: line }}
            />
          )}
          <span className="absolute inset-0 flex">
            {points.map((v, i) => (
              <span
                key={i}
                role="img"
                className="h-full flex-1"
                onMouseEnter={() => setHover(i)}
                aria-label={`${pointLabel(i)}: ${status(v)}`}
              />
            ))}
          </span>
        </span>
        {hover !== null ? (
          <span className="col-span-2 text-right text-xs tabular">
            <span className="text-muted-foreground">{pointLabel(hover)} · </span>
            {status(points[hover])}
          </span>
        ) : (
          <>
            <span className={cn("text-right text-[13px] tabular", remaining < 0 && "text-destructive")}>
              {remaining < 0 ? `−${days(remaining)}` : days(remaining)} ag
            </span>
            <span className="text-right text-[13px] text-muted-foreground tabular">
              {left === null ? "—" : left < 1 ? "<1 hafta" : `~${Math.round(left)} hafta`}
            </span>
          </>
        )}
      </div>
      {remaining > 0 && (
        <div className="flex flex-wrap items-center gap-2.5 rounded-lg bg-muted/35 px-2.5 py-1.5 text-[11px] text-muted-foreground">
          <span>Simülatör:</span>
          <input
            type="range"
            min={0.25}
            max={5}
            step={0.25}
            value={pace}
            onChange={(e) => setSimPace(Number(e.target.value))}
            aria-label={`${name} haftalık çalışma hızı`}
            className="h-1.5 w-28 accent-primary"
          />
          <span className="font-medium text-foreground tabular">{pace.toFixed(2).replace(".", ",")} ag/hafta</span>
          {simWeeks !== null && finishDate && (
            <span className="tabular">
              → <b className="text-foreground">{finishDate}</b> (~{simWeeks < 1 ? "<1" : Math.round(simWeeks)} hafta)
            </span>
          )}
          {simPace !== null && (
            <button
              type="button"
              onClick={() => setSimPace(null)}
              className="ml-auto underline underline-offset-2 hover:text-foreground"
            >
              gerçek hıza dön
            </button>
          )}
        </div>
      )}
    </li>
  );
}
