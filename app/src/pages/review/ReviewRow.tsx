import { useMemo, useState } from "react";
import { AppWindow, Globe, X, Zap } from "lucide-react";
import { formatDuration, type RuleField, type Tag, type UnassignedGroup } from "../../api";
import { ProjectSelect } from "../../components/ProjectSelect";
import { readRecent } from "../../lib/projectOptions";
import { tagColor } from "../../lib/tags";
import { cn } from "../../lib/utils";

/** Satırda gösterilen hızlı proje düğmesi sayısı. */
const CHOICES = 3;

/**
 * Hızlı proje seçenekleri: önce olası proje (öncesinde/sonrasında çalışılan), sonra son
 * seçilenler, sonra dönemde en çok süre alan projeler.
 */
export function pickRowChoices(projects: Tag[], likely: string | null, projectSeconds: Record<string, number>): Tag[] {
  const byId = new Map(projects.filter((p) => !p.archived).map((p) => [p.id, p]));
  const ranked = [...byId.values()].sort((a, b) => (projectSeconds[b.id] ?? 0) - (projectSeconds[a.id] ?? 0));
  const ids = [...(likely ? [likely] : []), ...readRecent(), ...ranked.map((p) => p.id)];
  return [...new Set(ids)].flatMap((id) => byId.get(id) ?? []).slice(0, CHOICES);
}

/** Tek bir atanmamış site/uygulama satırı: ad, süre, tek tık proje seçimi, kural ve gizle. */
export function ReviewRow({
  group,
  projects,
  projectSeconds,
  first,
  onAssign,
  onIgnore,
}: {
  group: UnassignedGroup;
  projects: Tag[];
  projectSeconds: Record<string, number>;
  /** İlk satır klavye kısayollarını (1–3) alır. */
  first: boolean;
  onAssign: (projectId: string, rule: [RuleField, string] | null) => Promise<void>;
  onIgnore: () => void;
}) {
  const choices = useMemo(
    () => pickRowChoices(projects, group.likelyProject, projectSeconds),
    [group.likelyProject, projects, projectSeconds],
  );
  const field: RuleField = group.kind === "site" ? "domain" : "app";
  const [auto, setAuto] = useState(false);
  const [busy, setBusy] = useState(false);

  async function choose(projectId: string) {
    if (busy) return;
    setBusy(true);
    try {
      const rule: [RuleField, string] | null = auto && group.pattern.trim() ? [field, group.pattern.trim()] : null;
      await onAssign(projectId, rule);
    } finally {
      setBusy(false);
    }
  }

  const Icon = group.kind === "site" ? Globe : AppWindow;
  const topTitle = group.items[0]?.title?.trim();
  const baseSub = group.kind === "site" ? group.appName : "Uygulama";
  const subtitle = topTitle && topTitle !== group.label ? `${baseSub} · ${topTitle}` : baseSub;
  const activeCount = projects.filter((p) => !p.archived).length;

  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 transition-colors hover:bg-muted/35">
      <div
        className={cn(
          "grid size-8 shrink-0 place-items-center rounded-lg",
          group.kind === "site"
            ? "bg-sky-500/12 text-sky-600 dark:text-sky-400"
            : "bg-violet-500/12 text-violet-600 dark:text-violet-400",
        )}
      >
        <Icon className="size-4" />
      </div>

      <div className="min-w-[160px] flex-1">
        <div className="flex items-baseline gap-2">
          <span className="truncate text-[13px] font-semibold" title={group.label}>
            {group.label}
          </span>
          <span className="shrink-0 text-xs font-semibold text-muted-foreground tabular">
            {formatDuration(group.seconds)}
          </span>
        </div>
        <div className="truncate text-xs text-muted-foreground" title={subtitle}>
          {subtitle}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {choices.map((p, i) => {
          const isLikely = p.id === group.likelyProject;
          return (
            <button
              key={p.id}
              type="button"
              disabled={busy}
              onClick={() => void choose(p.id)}
              title={
                auto
                  ? `${p.name} projesine ata ve bundan sonra otomatik yaz`
                  : first
                    ? `${p.name} projesine ata (${i + 1})`
                    : `${p.name} projesine ata`
              }
              className={cn(
                "inline-flex h-8 max-w-[160px] items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50",
                isLikely
                  ? "border-primary/60 bg-primary/10 text-foreground hover:bg-primary/15"
                  : "border-border bg-background text-foreground/85 hover:bg-accent hover:text-foreground",
              )}
            >
              <i className="size-2 shrink-0 rounded-full" style={{ background: tagColor(p) }} aria-hidden />
              <span className="truncate">{p.name}</span>
              {first && (
                <kbd className="ml-0.5 rounded border bg-muted/60 px-1 font-mono text-[10px] text-muted-foreground">
                  {i + 1}
                </kbd>
              )}
            </button>
          );
        })}

        {activeCount > choices.length && (
          <ProjectSelect
            value=""
            placeholder="Diğer…"
            projects={projects}
            className="h-8 w-32 text-xs"
            onChange={(id) => id && void choose(id)}
          />
        )}

        <button
          type="button"
          disabled={busy}
          aria-pressed={auto}
          aria-label="Bundan sonra da otomatik yaz"
          title={
            auto
              ? "Açık: proje seçince bundan sonra da otomatik bu projeye yazılır"
              : "Açarsan proje seçtiğinde bundan sonra da otomatik yazılır"
          }
          onClick={() => setAuto((v) => !v)}
          className={cn(
            "grid size-8 shrink-0 place-items-center rounded-lg border transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50",
            auto
              ? "border-primary bg-primary text-primary-foreground"
              : "border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground",
          )}
        >
          <Zap className="size-3.5" />
        </button>

        <button
          type="button"
          disabled={busy}
          aria-label={`${group.label} öğesini gizle`}
          title="İş değil / Listeden gizle"
          onClick={onIgnore}
          className="grid size-8 shrink-0 place-items-center rounded-lg text-muted-foreground transition-colors outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50"
        >
          <X className="size-3.5" />
        </button>
      </div>
    </li>
  );
}
