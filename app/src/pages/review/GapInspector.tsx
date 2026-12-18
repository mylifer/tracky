import { useEffect, useMemo, useState } from "react";
import { AppWindow, Ban, CheckCircle2, ChevronLeft, ChevronRight, Globe, Zap } from "lucide-react";
import { formatDuration, NO_PROJECT, type RuleField, type Tag } from "../../api";
import { ProjectSelect } from "../../components/ProjectSelect";
import { formatTime } from "../../lib/dates";
import { readRecent } from "../../lib/projectOptions";
import { tagColor } from "../../lib/tags";
import { cn } from "../../lib/utils";
import type { GapApp, ReviewGap } from "./gaps";

const CHOICES = 3;

export function pickGapChoices(projects: Tag[], likely: string | null, projectSeconds: Record<string, number>): Tag[] {
  const byId = new Map(projects.filter((p) => !p.archived).map((p) => [p.id, p]));
  const ranked = [...byId.values()].sort((a, b) => (projectSeconds[b.id] ?? 0) - (projectSeconds[a.id] ?? 0));
  const ids = [...(likely ? [likely] : []), ...readRecent(), ...ranked.map((p) => p.id)];
  return [...new Set(ids)].flatMap((id) => byId.get(id) ?? []).slice(0, CHOICES);
}

/**
 * Sağ bölme: seçili atanmamış boşluğun ayrıntılı müfettişi.
 * Saat aralığı, önceki/sonraki proje komşuları, uygulama/pencere dökümü ve tek tık boyama.
 */
export function GapInspector({
  gap,
  gapIndex,
  gapCount,
  projects,
  projectSeconds,
  nextIncompleteDay,
  onPrev,
  onNext,
  onPaint,
  onJumpDay,
}: {
  gap: ReviewGap | null;
  gapIndex: number;
  gapCount: number;
  projects: Tag[];
  projectSeconds: Record<string, number>;
  /** Bu gün bittiyse eksik boşluğu olan başka bir gün (varsa hızlı geçiş butonu). */
  nextIncompleteDay: { day: string; label: string; count: number } | null;
  onPrev: () => void;
  onNext: () => void;
  onPaint: (gap: ReviewGap, projectId: string, rule: [RuleField, string] | null) => Promise<void>;
  onJumpDay: (day: string) => void;
}) {
  const [auto, setAuto] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => setAuto(false), [gap?.id]);

  const choices = useMemo(
    () => (gap ? pickGapChoices(projects, gap.likely, projectSeconds) : []),
    [gap, projects, projectSeconds],
  );

  if (!gap) {
    return (
      <section className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-dashed bg-card/50 px-6 py-14 text-center">
        <div className="grid size-12 place-items-center rounded-2xl bg-gradient-to-br from-emerald-400 to-teal-500 text-white shadow-md shadow-emerald-500/20">
          <CheckCircle2 className="size-6" />
        </div>
        <div>
          <p className="text-[15px] font-semibold">Bu gün tamamen temiz</p>
          <p className="mt-1 text-xs text-muted-foreground">Soldaki gün şeridinde atanmamış hiçbir boşluk kalmadı.</p>
        </div>
        {nextIncompleteDay && (
          <button
            type="button"
            onClick={() => onJumpDay(nextIncompleteDay.day)}
            className="mt-1 rounded-lg border bg-card px-3 py-1.5 text-xs font-medium hover:bg-accent"
          >
            {nextIncompleteDay.label} ({nextIncompleteDay.count} boşluk) →
          </button>
        )}
      </section>
    );
  }

  const singleApp: GapApp | null = gap.apps.length === 1 ? gap.apps[0] : null;
  const activeCount = projects.filter((p) => !p.archived).length;
  const timeRange = `${formatTime(new Date(gap.start))}–${formatTime(new Date(gap.end))}`;

  async function choose(projectId: string) {
    if (!gap || busy) return;
    setBusy(true);
    try {
      const rule: [RuleField, string] | null =
        auto && singleApp && projectId !== NO_PROJECT && singleApp.pattern.trim()
          ? [singleApp.kind === "site" ? "domain" : "app", singleApp.pattern.trim()]
          : null;
      await onPaint(gap, projectId, rule);
      setAuto(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      aria-label="Seçili boşluk ayrıntısı"
      className="flex flex-col justify-between gap-4 rounded-2xl border bg-card p-5 shadow-xs"
    >
      <div className="space-y-4">
        {/* Başlık: saat aralığı + Önce / Sonra bağlamı */}
        <div className="flex flex-wrap items-start justify-between gap-3 border-b pb-3.5">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span>{gap.relation ?? "Seçili boşluk"}</span>
              {gapCount > 1 && (
                <span className="inline-flex items-center gap-0.5 tabular">
                  <button
                    type="button"
                    aria-label="Önceki boşluk"
                    onClick={onPrev}
                    className="rounded p-0.5 hover:bg-accent hover:text-foreground"
                  >
                    <ChevronLeft className="size-3.5" />
                  </button>
                  <span className="px-1 font-medium text-foreground">
                    {gapIndex + 1} / {gapCount}
                  </span>
                  <button
                    type="button"
                    aria-label="Sonraki boşluk"
                    onClick={onNext}
                    className="rounded p-0.5 hover:bg-accent hover:text-foreground"
                  >
                    <ChevronRight className="size-3.5" />
                  </button>
                </span>
              )}
            </div>
            <div className="text-lg font-semibold tracking-tight tabular">
              {timeRange} <span className="font-normal text-muted-foreground">· {formatDuration(gap.seconds)}</span>
            </div>
          </div>

          <div className="space-y-1 text-right text-xs">
            <div className="flex items-center justify-end gap-1.5 text-muted-foreground">
              <span>Önce:</span>
              {gap.before ? (
                <span className="inline-flex items-center gap-1 font-medium text-foreground">
                  <i className="size-2 rounded-full" style={{ background: tagColor(gap.before) }} aria-hidden />
                  {gap.before.name}
                </span>
              ) : (
                <span>—</span>
              )}
            </div>
            <div className="flex items-center justify-end gap-1.5 text-muted-foreground">
              <span>Sonra:</span>
              {gap.after ? (
                <span className="inline-flex items-center gap-1 font-medium text-foreground">
                  <i className="size-2 rounded-full" style={{ background: tagColor(gap.after) }} aria-hidden />
                  {gap.after.name}
                </span>
              ) : (
                <span>—</span>
              )}
            </div>
          </div>
        </div>

        {/* Uygulama / Pencere Dökümü */}
        <div className="space-y-2.5">
          <div className="text-xs font-medium text-muted-foreground">
            Bu aralıkta kullanılan uygulamalar ({gap.apps.length})
          </div>
          <ul className="space-y-2.5">
            {gap.apps.slice(0, 6).map((a) => {
              const Icon = a.kind === "site" ? Globe : AppWindow;
              const pct = Math.max(4, Math.min(100, (a.seconds / Math.max(1, gap.seconds)) * 100));
              return (
                <li key={a.key} className="space-y-1">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="shrink-0 font-medium text-foreground">{a.label}</span>
                      {a.title && a.title !== a.label && (
                        <span className="truncate text-muted-foreground">· {a.title}</span>
                      )}
                    </div>
                    <span className="shrink-0 font-semibold text-foreground/85 tabular">
                      {formatDuration(a.seconds)}
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div className="h-full rounded-full bg-primary/75" style={{ width: `${pct}%` }} />
                  </div>
                </li>
              );
            })}
            {gap.apps.length > 6 && (
              <li className="text-[11px] text-muted-foreground">+{gap.apps.length - 6} uygulama daha</li>
            )}
          </ul>
        </div>
      </div>

      {/* Alt Aksiyon Çubuğu: Tek tıkla boya */}
      <div className="space-y-2.5 border-t pt-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>Tek tıkla bu boşluğu boya:</span>
          {singleApp && (
            <button
              type="button"
              disabled={busy}
              aria-pressed={auto}
              onClick={() => setAuto((v) => !v)}
              className={cn(
                "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                auto
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
            >
              <Zap className="size-3" />
              {singleApp.label} için bundan sonra otomatik yaz
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {choices.map((p, i) => {
            const isLikely = p.id === gap.likely;
            return (
              <button
                key={p.id}
                type="button"
                disabled={busy}
                onClick={() => void choose(p.id)}
                title={`${p.name} projesine ata (${i + 1})`}
                className={cn(
                  "inline-flex h-9 max-w-[180px] items-center gap-2 rounded-xl border px-3 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50",
                  isLikely
                    ? "border-primary/70 bg-primary/12 text-foreground hover:bg-primary/18"
                    : "border-border bg-background text-foreground/85 hover:bg-accent hover:text-foreground",
                )}
              >
                <i className="size-2.5 shrink-0 rounded-full" style={{ background: tagColor(p) }} aria-hidden />
                <span className="truncate">{p.name}</span>
                <kbd className="rounded border bg-muted/60 px-1 font-mono text-[10px] text-muted-foreground">
                  {i + 1}
                </kbd>
              </button>
            );
          })}

          {activeCount > choices.length && (
            <ProjectSelect
              value=""
              placeholder="Başka proje…"
              projects={projects}
              className="h-9 w-36 text-xs"
              onChange={(id) => id && void choose(id)}
            />
          )}

          <button
            type="button"
            disabled={busy}
            onClick={() => void choose(NO_PROJECT)}
            title="Bu aralığı iş dışı (projesiz) olarak işaretle"
            className="ml-auto inline-flex h-9 items-center gap-1.5 rounded-xl border border-border bg-background px-3 text-xs font-medium text-muted-foreground transition-colors outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50"
          >
            <Ban className="size-3.5" />
            İş dışı
          </button>
        </div>
      </div>
    </section>
  );
}
