import { useMemo, useState } from "react";
import { AppWindow, ChevronDown, Clock, Globe, X, Zap } from "lucide-react";
import { formatDuration, type RuleField, type Tag, type UnassignedGroup } from "../../api";
import { ProjectSelect } from "../../components/ProjectSelect";
import { readRecent } from "../../lib/projectOptions";
import { tagColor } from "../../lib/tags";
import { cn } from "../../lib/utils";
import { formatSlotLabel, type NeighborContext, type TimeSlot } from "./context";

/** Satırda gösterilen hızlı proje düğmesi sayısı. */
const CHOICES = 3;
/** Satırda doğrudan görünen zaman aralığı etiketi sayısı. */
const MAX_CHIPS = 3;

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

/** Önceki/sonraki proje komşuluğunu tek satırlık net bağlam etiketine çevirir. */
function ContextBadge({ neighbor }: { neighbor: NeighborContext }) {
  const { before, after } = neighbor;
  if (!before && !after) return null;
  const dot = (t: Tag) => (
    <i className="size-1.5 shrink-0 rounded-full" style={{ background: tagColor(t) }} aria-hidden />
  );
  if (before && after && before.id === after.id) {
    return (
      <span className="inline-flex items-center gap-1 rounded-md bg-muted/70 px-1.5 py-0.5 text-[11px] text-foreground">
        {dot(before)}
        <span className="font-medium">{before.name}</span>
        <span className="text-muted-foreground">arasında</span>
      </span>
    );
  }
  if (before && after) {
    return (
      <span className="inline-flex items-center gap-1 rounded-md bg-muted/70 px-1.5 py-0.5 text-[11px] text-foreground">
        {dot(before)}
        <span className="font-medium">{before.name}</span>
        <span className="text-muted-foreground">→</span>
        {dot(after)}
        <span className="font-medium">{after.name}</span>
      </span>
    );
  }
  const single = before ?? after!;
  return (
    <span className="inline-flex items-center gap-1 rounded-md bg-muted/70 px-1.5 py-0.5 text-[11px] text-foreground">
      {dot(single)}
      <span className="font-medium">{single.name}</span>
      <span className="text-muted-foreground">{before ? "sonrası" : "öncesi"}</span>
    </span>
  );
}

/** Tek bir atanmamış site/uygulama satırı: zaman aralıkları, bağlam, pencereler ve tek tık atama. */
export function ReviewRow({
  group,
  projects,
  projectSeconds,
  slots,
  neighbor,
  multiDay,
  first,
  onHover,
  onAssign,
  onIgnore,
}: {
  group: UnassignedGroup;
  projects: Tag[];
  projectSeconds: Record<string, number>;
  slots: TimeSlot[];
  neighbor: NeighborContext;
  multiDay: boolean;
  /** İlk satır klavye kısayollarını (1–3) alır. */
  first: boolean;
  onHover: (slots: TimeSlot[]) => void;
  onAssign: (projectId: string, rule: [RuleField, string] | null) => Promise<void>;
  onIgnore: () => void;
}) {
  const choices = useMemo(
    () => pickRowChoices(projects, group.likelyProject, projectSeconds),
    [group.likelyProject, projects, projectSeconds],
  );
  const field: RuleField = group.kind === "site" ? "domain" : "app";
  const [auto, setAuto] = useState(false);
  const [expanded, setExpanded] = useState(false);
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
  const detailCount = Math.max(slots.length, group.items.length);
  const canExpand = detailCount > 1 || (slots.length === 1 && slots[0].titles.length > 1);

  return (
    <li
      onMouseEnter={() => slots.length > 0 && onHover(slots)}
      onMouseLeave={() => onHover([])}
      className="px-4 py-3 transition-colors hover:bg-muted/35"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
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

        <div className="min-w-[200px] flex-1 space-y-1">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="truncate text-[13px] font-semibold" title={group.label}>
              {group.label}
            </span>
            <span className="shrink-0 text-xs font-semibold text-foreground/80 tabular">
              {formatDuration(group.seconds)}
            </span>
            <ContextBadge neighbor={neighbor} />
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            {slots.slice(0, MAX_CHIPS).map((s, idx) => (
              <span
                key={idx}
                className="inline-flex items-center gap-1 rounded border border-border/80 bg-background px-1.5 py-0.5 text-[11px] text-foreground/85 tabular"
              >
                <Clock className="size-2.5 text-muted-foreground" />
                {formatSlotLabel(s, multiDay)}
              </span>
            ))}
            {slots.length > MAX_CHIPS && (
              <span className="text-[11px] text-muted-foreground tabular">+{slots.length - MAX_CHIPS} aralık</span>
            )}
            <span className="min-w-0 truncate text-[11px]" title={subtitle}>
              {subtitle}
            </span>
            {canExpand && (
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[11px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                Detay
                <ChevronDown className={cn("size-3 transition-transform", expanded && "rotate-180")} />
              </button>
            )}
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
      </div>

      {expanded && (
        <div className="mt-2.5 ml-11 space-y-1 border-t pt-2 text-xs text-muted-foreground">
          {slots.length > 0
            ? slots.slice(0, 8).map((s, idx) => (
                <div key={idx} className="flex items-center gap-2">
                  <span className="w-28 shrink-0 font-medium text-foreground/80 tabular">
                    {formatSlotLabel(s, multiDay)}
                  </span>
                  <span className="min-w-0 flex-1 truncate">
                    {s.titles
                      .slice(0, 2)
                      .map((t) => t.title)
                      .join(" · ") || group.label}
                  </span>
                  <span className="shrink-0 tabular">{formatDuration(s.seconds)}</span>
                </div>
              ))
            : group.items.slice(0, 6).map((item) => (
                <div key={item.title} className="flex items-center justify-between gap-2">
                  <span className="min-w-0 flex-1 truncate">{item.title}</span>
                  <span className="shrink-0 tabular">{formatDuration(item.seconds)}</span>
                </div>
              ))}
        </div>
      )}
    </li>
  );
}
