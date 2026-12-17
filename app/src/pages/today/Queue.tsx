import { useMemo, type ReactNode } from "react";
import { ChevronRight, FileSpreadsheet, FolderKanban, Inbox, Tags, Wallet } from "lucide-react";
import { formatDuration } from "../../api";
import { Card, CardContent } from "../../components/ui/card";
import { budgetRatio, budgetState, formatDays, isMonthlyBudget, monthlyPace } from "../../lib/budget";
import { parseIsoDate } from "../../lib/dates";
import { tagMap } from "../../lib/tags";
import { UNASSIGNED_MIN } from "../../lib/timesheet";
import { cn } from "../../lib/utils";
import { capitalize, Label, type TodayData, type TodayProps } from "./shared";

const dayName = new Intl.DateTimeFormat("tr-TR", { weekday: "long" });

type Task = {
  key: string;
  icon: ReactNode;
  tone: "brand" | "primary" | "warn";
  title: string;
  detail?: string;
  action: string;
  run: () => void;
};

/** Sırada: bekleyen işler, her biri tek tıkla ilgili sayfada açılır. */
export function Queue({
  data,
  todayIso,
  onReview,
  onNavigate,
}: {
  data: TodayData;
  todayIso: string;
  onReview: TodayProps["onReview"];
  onNavigate: TodayProps["onNavigate"];
}) {
  const tags = useMemo(() => tagMap(data.week?.tags ?? data.report.tags), [data]);
  const tasks: Task[] = [];
  const u = data.unassigned;
  // Proje kullanılmıyorsa her süre atanmamıştır; uyarı gürültü olur.
  const hasProjects = data.report.tags.some((t) => t.kind === "project");
  if (u && hasProjects && u.totalSeconds + u.idleSeconds >= UNASSIGNED_MIN) {
    const top = u.groups[0];
    const likely = top?.likelyProject ? tags.get(top.likelyProject)?.name : undefined;
    tasks.push({
      key: "unassigned",
      icon: <Inbox />,
      tone: "brand",
      title:
        u.totalSeconds > 0
          ? `${formatDuration(u.totalSeconds)} projeye atanmamış${u.idleSeconds > 0 ? `, ${formatDuration(u.idleSeconds)} boşta` : ""}`
          : `${formatDuration(u.idleSeconds)} boşta süre atanmamış`,
      detail: top ? `En çok: ${top.label}${likely ? ` (önerilen: ${likely})` : ""}` : undefined,
      action: "Gözden geçir",
      run: () => onReview({ start: todayIso, days: 1 }),
    });
  }
  // Bugün sürüyor: yalnızca önceki günler bekleyen sayılır.
  const pending = data.pending.filter((d) => d < todayIso);
  if (pending.length > 0)
    tasks.push({
      key: "pending",
      icon: <FileSpreadsheet />,
      tone: "primary",
      title:
        pending.length === 1
          ? `${capitalize(dayName.format(parseIsoDate(pending[0])))} zaman çizelgesine aktarılmadı`
          : `${pending.length} gün zaman çizelgesine aktarılmadı`,
      detail: pending.length > 1 ? pending.map((d) => dayName.format(parseIsoDate(d))).join(", ") : undefined,
      action: "Çizelgeyi aç",
      run: () => onNavigate("timesheet"),
    });
  for (const b of data.budgets?.clients ?? []) {
    const clientName = data.clients.find((c) => c.id === b.id)?.name;
    if (!clientName) continue;
    const dayHours = data.budgets?.dayHours ?? 8;
    if (!isMonthlyBudget(b)) {
      const state = budgetState(b);
      if (state === "ok") continue;
      tasks.push({
        key: `pace-${b.id}`,
        icon: <Wallet />,
        tone: "warn",
        title: `${clientName} toplam bütçesi ${state === "over" ? "aşıldı" : `%${Math.round(budgetRatio(b) * 100)} doldu`}`,
        detail: `${formatDays(b.usedSeconds, dayHours)} / ${formatDays(b.budgetSeconds, dayHours)} adam-gün`,
        action: "Bütçeler",
        run: () => onNavigate("budgets"),
      });
      continue;
    }
    const usedAg = b.usedSeconds / (dayHours * 3600);
    const pace = monthlyPace(usedAg, b.budgetDays);
    if (!pace || pace.status === "on_track") continue;
    tasks.push({
      key: `pace-${b.id}`,
      icon: <Wallet />,
      tone: "warn",
      title:
        pace.status === "over"
          ? `${clientName} aylık bütçesi aşıldı`
          : pace.status === "fast"
            ? `${clientName} bütçesi hızlı tükeniyor`
            : `${clientName} aylık hedefin gerisinde`,
      detail: pace.message,
      action: "Bütçeler",
      run: () => onNavigate("budgets"),
    });
  }
  for (const b of data.budgets?.projects ?? []) {
    const state = budgetState(b);
    if (state === "ok") continue;
    const name = tags.get(b.id)?.name;
    if (!name) continue;
    const dayHours = data.budgets?.dayHours ?? 8;
    tasks.push({
      key: `budget-${b.id}`,
      icon: <Wallet />,
      tone: "warn",
      title: `${name} bütçesi ${state === "over" ? "aşıldı" : `%${Math.round(budgetRatio(b) * 100)} doldu`}`,
      detail: `${formatDays(b.usedSeconds, dayHours)} / ${formatDays(b.budgetSeconds, dayHours)} adam-gün`,
      action: "Projeler",
      run: () => onNavigate("projects"),
    });
  }
  const s = data.suggestions;
  if (s && s.projects.length > 0)
    tasks.push({
      key: "projects",
      icon: <FolderKanban />,
      tone: "primary",
      title: `${s.projects.length} proje önerisi`,
      detail: s.projects
        .slice(0, 3)
        .map((p) => p.name)
        .join(", "),
      action: "Bak",
      run: () => onNavigate("projects"),
    });
  if (s && s.categories.length > 0)
    tasks.push({
      key: "categories",
      icon: <Tags />,
      tone: "primary",
      title: `${s.categories.length} kategori önerisi`,
      action: "Bak",
      run: () => onNavigate("categories"),
    });

  return (
    <Card className="gap-1 py-3">
      <CardContent>
        <div className="flex items-center gap-1.5 pb-1">
          <Label>Sırada</Label>
          {tasks.length > 0 && <span className="text-[11px] text-muted-foreground tabular">· {tasks.length}</span>}
        </div>
        {tasks.length === 0 ? (
          <p className="py-1.5 text-xs text-muted-foreground">
            Bekleyen iş yok: süre projelere atanmış, günler aktarılmış.
          </p>
        ) : (
          <ul className="divide-y">
            {tasks.map((t) => (
              <li key={t.key}>
                <button
                  onClick={t.run}
                  className="group flex w-full items-center gap-3 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  <span
                    className={cn(
                      "grid size-7 shrink-0 place-items-center rounded-lg [&_svg]:size-3.5",
                      t.tone === "brand"
                        ? "bg-brand text-white shadow-sm shadow-brand-2/30"
                        : t.tone === "warn"
                          ? "bg-amber-500/15 text-amber-700 dark:text-amber-400"
                          : "bg-primary/10 text-primary",
                    )}
                  >
                    {t.icon}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs font-semibold">{t.title}</span>
                    {t.detail && <span className="block truncate text-[11px] text-muted-foreground">{t.detail}</span>}
                  </span>
                  <span className="flex shrink-0 items-center gap-0.5 text-xs text-muted-foreground group-hover:text-foreground">
                    {t.action}
                    <ChevronRight className="size-3.5 transition-transform group-hover:translate-x-0.5" />
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
