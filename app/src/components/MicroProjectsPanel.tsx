import { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Layers, Pencil, Plus, Sparkles, Trash2, X } from "lucide-react";
import { api, formatDuration, type MicroProject, type PlanBlock, type Tag, type TimesheetEntry } from "../api";
import { addDays, formatDate, formatTime, today } from "../lib/dates";
import { friendlyError, notifyChanged, useChanged } from "../lib/feedback";
import { periodRanges, periodWord, timesheetRows, type Period } from "../lib/insights";
import { aggregateMicroProjects, suggestMicroProjects, type MatchedBlock } from "../lib/microProjects";
import { cn } from "../lib/utils";
import { ErrorText } from "./settings";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

const COLORS = [1, 2, 3, 4, 5, 6, 7, 8] as const;

function nextMicroColor(items: MicroProject[]): number {
  const counts = new Map<number, number>();
  for (const c of COLORS) counts.set(c, 0);
  for (const m of items) counts.set(m.color, (counts.get(m.color) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => a[1] - b[1])[0]?.[0] ?? 1;
}

function parseKeywords(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function useMicroProjectData(projectId: string, period: Period, includeSuggestions: boolean) {
  const [items, setItems] = useState<MicroProject[]>([]);
  const [curBlocks, setCurBlocks] = useState<PlanBlock[]>([]);
  const [prevBlocks, setPrevBlocks] = useState<PlanBlock[]>([]);
  const [curTs, setCurTs] = useState<TimesheetEntry[]>([]);
  const [prevTs, setPrevTs] = useState<TimesheetEntry[]>([]);
  const [recentBlocks, setRecentBlocks] = useState<PlanBlock[]>([]);
  const [recentTs, setRecentTs] = useState<TimesheetEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  useChanged(() => setVersion((v) => v + 1));

  const ranges = useMemo(() => {
    const now = new Date();
    const { cur, prev, versus } = periodRanges(period, now);
    const curStart = cur.start;
    const curEnd = addDays(cur.start, cur.days);
    const prevStart = prev.start;
    const prevEnd = prev.until ?? addDays(prev.start, prev.days);
    return { curStart, curEnd, curDays: cur.days, prevStart, prevEnd, prevDays: prev.days, versus };
  }, [period]);

  useEffect(() => {
    let live = true;
    const start180 = addDays(today(), -180);
    const endTomorrow = addDays(today(), 1);
    const soft = <T,>(p: Promise<T>, fb: T) => p.catch(() => fb);
    Promise.all([
      api.microProjects(),
      api.getPlan(ranges.curStart.toISOString(), ranges.curEnd.toISOString()),
      api.getPlan(ranges.prevStart.toISOString(), ranges.prevEnd.toISOString()),
      soft(timesheetRows(ranges.curStart, ranges.curDays), [] as TimesheetEntry[]),
      soft(timesheetRows(ranges.prevStart, ranges.prevDays), [] as TimesheetEntry[]),
      includeSuggestions
        ? api.getPlan(start180.toISOString(), endTomorrow.toISOString())
        : Promise.resolve([] as PlanBlock[]),
      includeSuggestions
        ? soft(timesheetRows(start180, 181), [] as TimesheetEntry[])
        : Promise.resolve([] as TimesheetEntry[]),
    ]).then(
      ([all, cur, prev, cTs, pTs, rec, recTs]) => {
        if (!live) return;
        setItems(all[projectId] ?? []);
        setCurBlocks(cur);
        setPrevBlocks(prev);
        setCurTs(cTs);
        setPrevTs(pTs);
        setRecentBlocks(rec);
        setRecentTs(recTs);
        setLoading(false);
        setError(null);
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
  }, [projectId, ranges, includeSuggestions, version]);

  const report = useMemo(
    () =>
      aggregateMicroProjects(
        curBlocks,
        prevBlocks,
        projectId,
        items,
        +ranges.curStart,
        +ranges.curEnd,
        +ranges.prevStart,
        +ranges.prevEnd,
        curTs,
        prevTs,
      ),
    [curBlocks, prevBlocks, curTs, prevTs, projectId, items, ranges],
  );

  const suggestions = useMemo(
    () => (includeSuggestions ? suggestMicroProjects(recentBlocks, projectId, items, recentTs) : []),
    [includeSuggestions, recentBlocks, recentTs, projectId, items],
  );

  const save = useCallback(
    async (next: MicroProject[]) => {
      setError(null);
      try {
        const all = await api.saveMicroProjects(projectId, next);
        setItems(all[projectId] ?? []);
        notifyChanged();
      } catch (e) {
        setError(friendlyError(e));
      }
    },
    [projectId],
  );

  return { items, report, suggestions, loading, error, versus: ranges.versus, save };
}

/** Proje detayı "Genel bakış" sekmesinde kompakt mikro proje özeti. */
export function MicroProjectsSummary({
  project,
  period,
  onOpenTab,
}: {
  project: Tag;
  period: Period;
  onOpenTab: () => void;
}) {
  const { items, report, loading } = useMicroProjectData(project.id, period, false);
  if (loading || items.length === 0) return null;

  return (
    <div className="space-y-3 rounded-xl border bg-card p-4 shadow-xs">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold">
          <Layers className="size-3.5 text-muted-foreground" />
          <span>Mikro projeler · {periodWord(period)}</span>
        </div>
        <Button variant="ghost" size="sm" className="h-6 px-2 text-[11px] text-muted-foreground" onClick={onOpenTab}>
          Yönet
          <ChevronRight className="size-3" />
        </Button>
      </div>
      {report.totalSeconds === 0 ? (
        <p className="text-xs text-muted-foreground">Bu dönemde {project.name} için kayıtlı zaman bloğu yok.</p>
      ) : (
        <div className="space-y-2">
          {report.rows.map((r) => (
            <div key={r.micro.id} className="space-y-1 text-xs">
              <div className="flex items-center gap-2">
                <i className="size-2 shrink-0 rounded-full" style={{ background: `var(--c${r.micro.color})` }} />
                <span className="min-w-0 flex-1 truncate font-medium">{r.micro.name}</span>
                <span className="text-[11px] text-muted-foreground tabular">%{Math.round(r.share * 100)}</span>
                <span className="w-16 text-right font-medium tabular">{formatDuration(r.seconds)}</span>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                <div
                  className="bar-grow-x h-full rounded-full transition-[width] duration-500 ease-[var(--ease-out-expo)]"
                  style={{
                    width: `${r.seconds > 0 ? Math.max(3, r.share * 100) : 0}%`,
                    background: `var(--c${r.micro.color})`,
                  }}
                />
              </div>
            </div>
          ))}
          {report.other.seconds > 0 && (
            <div className="flex items-center gap-2 pt-0.5 text-[11px] text-muted-foreground">
              <i className="size-2 shrink-0 rounded-full bg-muted-foreground/40" />
              <span className="min-w-0 flex-1 truncate">Diğer / Genel</span>
              <span className="tabular">%{Math.round(report.other.share * 100)}</span>
              <span className="w-16 text-right tabular">{formatDuration(report.other.seconds)}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Proje detayı "Mikro projeler" sekmesi: oluşturma, zaman bloklarından otomatik öneri ve takip. */
export function MicroProjectsPanel({ project, period }: { project: Tag; period: Period }) {
  const { items, report, suggestions, loading, error, save } = useMicroProjectData(project.id, period, true);
  const [name, setName] = useState("");
  const [keywords, setKeywords] = useState("");
  const [budgetHours, setBudgetHours] = useState("");
  const [color, setColor] = useState<number>(1);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!editingId) setColor(nextMicroColor(items));
  }, [items, editingId]);

  function startEdit(mp: MicroProject) {
    setEditingId(mp.id);
    setName(mp.name);
    setKeywords(mp.keywords.join(", "));
    setBudgetHours(mp.budgetHours ? String(mp.budgetHours) : "");
    setColor(mp.color);
  }

  function resetForm() {
    setEditingId(null);
    setName("");
    setKeywords("");
    setBudgetHours("");
    setColor(nextMicroColor(items));
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    try {
      const parsedBudget = Number(budgetHours.replace(",", "."));
      const budget = Number.isFinite(parsedBudget) && parsedBudget > 0 ? parsedBudget : null;
      const entry: MicroProject = {
        id: editingId ?? crypto.randomUUID(),
        name: trimmed,
        keywords: parseKeywords(keywords),
        color,
        budgetHours: budget,
      };
      const next = editingId ? items.map((m) => (m.id === editingId ? entry : m)) : [...items, entry];
      await save(next);
      resetForm();
    } finally {
      setSaving(false);
    }
  }

  async function addSuggestion(suggestedName: string) {
    if (saving) return;
    setSaving(true);
    try {
      const entry: MicroProject = {
        id: crypto.randomUUID(),
        name: suggestedName,
        keywords: [],
        color: nextMicroColor(items),
        budgetHours: null,
      };
      await save([...items, entry]);
    } finally {
      setSaving(false);
    }
  }

  async function addAllSuggestions() {
    if (saving || suggestions.length === 0) return;
    setSaving(true);
    try {
      const next = [...items];
      for (const s of suggestions) {
        next.push({
          id: crypto.randomUUID(),
          name: s.name,
          keywords: s.keywords,
          color: nextMicroColor(next),
          budgetHours: null,
        });
      }
      await save(next);
    } finally {
      setSaving(false);
    }
  }

  async function remove(id: string) {
    if (saving) return;
    setSaving(true);
    try {
      await save(items.filter((m) => m.id !== id));
      if (editingId === id) resetForm();
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-4">
      <ErrorText>{error}</ErrorText>

      {/* Mikro proje ekleme / düzenleme formu */}
      <form onSubmit={submit} className="space-y-3 rounded-xl border bg-card p-4 shadow-xs">
        <div className="flex items-center justify-between gap-2">
          <div className="text-xs font-semibold">
            {editingId ? "Mikro projeyi düzenle" : `${project.name} altına mikro proje ekle`}
          </div>
          {editingId && (
            <Button type="button" variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={resetForm}>
              <X className="size-3" /> Vazgeç
            </Button>
          )}
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1.2fr)_minmax(0,1.4fr)_110px_auto]">
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Ad (ör. Pitchdeck, SD App, Trumore Charging)"
            className="h-8 text-xs"
          />
          <Input
            value={keywords}
            onChange={(e) => setKeywords(e.target.value)}
            placeholder="Ek anahtar sözcükler (virgülle, isteğe bağlı)"
            className="h-8 text-xs"
          />
          <Input
            value={budgetHours}
            onChange={(e) => setBudgetHours(e.target.value)}
            placeholder="Bütçe (sa)"
            inputMode="decimal"
            className="h-8 text-xs"
          />
          <Button type="submit" size="sm" className="h-8 px-3 text-xs" disabled={!name.trim() || saving}>
            <Plus className="size-3.5" />
            {editingId ? "Kaydet" : "Ekle"}
          </Button>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
          <div className="flex items-center gap-1.5">
            <span>Renk:</span>
            {COLORS.map((c) => (
              <button
                key={c}
                type="button"
                onClick={() => setColor(c)}
                aria-label={`Renk ${c}`}
                className={cn(
                  "size-4 rounded-full transition-transform",
                  color === c
                    ? "scale-110 ring-2 ring-foreground ring-offset-2 ring-offset-card"
                    : "opacity-75 hover:opacity-100",
                )}
                style={{ background: `var(--c${c})` }}
              />
            ))}
          </div>
          <span>Zaman bloğu notunda mikro proje adı veya anahtar sözcükleri geçince süre otomatik toplanır.</span>
        </div>
      </form>

      {/* Zaman bloklarından otomatik önerilen mikro projeler */}
      {suggestions.length > 0 && (
        <div className="space-y-2 rounded-xl border border-dashed bg-muted/25 p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <Sparkles className="size-3.5 text-brand-2" />
              <span>Zaman bloklarından ve çizelgeden otomatik öneriler</span>
            </div>
            {suggestions.length >= 2 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={saving}
                className="h-6 px-2 text-[11px]"
                onClick={() => void addAllSuggestions()}
              >
                <Plus className="size-3" /> Tümünü ekle ({suggestions.length})
              </Button>
            )}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {suggestions.map((s) => (
              <button
                key={s.name}
                type="button"
                disabled={saving}
                onClick={() => void addSuggestion(s.name)}
                className="inline-flex items-center gap-1.5 rounded-full border bg-card px-2.5 py-1 text-xs transition-colors hover:border-primary/50 hover:bg-accent disabled:opacity-50"
              >
                <Plus className="size-3 text-primary" />
                <span className="font-medium">{s.name}</span>
                <span className="text-[11px] text-muted-foreground tabular">
                  {formatDuration(s.seconds)} · {s.blockCount} blok
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Mikro proje listesi ve süre dağılımı */}
      {loading ? (
        <div className="skeleton h-32 rounded-xl" />
      ) : items.length === 0 ? (
        <div className="rounded-xl border border-dashed p-6 text-center text-xs text-muted-foreground">
          Henüz mikro proje tanımlanmadı. Yukarıdan ekleyebilir veya zaman bloklarından önerilenlere tek tıkla
          ekleyebilirsin.
        </div>
      ) : (
        <div className="space-y-2.5">
          {report.rows.map((r) => {
            const open = expanded === r.micro.id;
            const diff = r.seconds - r.prevSeconds;
            const budgetSec = r.micro.budgetHours ? r.micro.budgetHours * 3600 : null;
            const budgetPct = budgetSec ? Math.min(999, Math.round((r.seconds / budgetSec) * 100)) : null;
            return (
              <div key={r.micro.id} className="overflow-hidden rounded-xl border bg-card shadow-xs">
                <div className="flex flex-wrap items-center gap-3 p-3.5">
                  <button
                    type="button"
                    onClick={() => setExpanded(open ? null : r.micro.id)}
                    className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                  >
                    {open ? (
                      <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <i className="size-2.5 shrink-0 rounded-full" style={{ background: `var(--c${r.micro.color})` }} />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-sm font-semibold">{r.micro.name}</span>
                        {r.micro.keywords.length > 0 && (
                          <span className="truncate text-[11px] text-muted-foreground">
                            ({r.micro.keywords.join(", ")})
                          </span>
                        )}
                      </div>
                      <div className="mt-1 flex items-center gap-2">
                        <div className="h-1.5 w-32 overflow-hidden rounded-full bg-muted">
                          <div
                            className="bar-grow-x h-full rounded-full transition-[width] duration-500 ease-[var(--ease-out-expo)]"
                            style={{
                              width: `${r.seconds > 0 ? Math.max(4, r.share * 100) : 0}%`,
                              background: `var(--c${r.micro.color})`,
                            }}
                          />
                        </div>
                        <span className="text-[11px] text-muted-foreground tabular">
                          %{Math.round(r.share * 100)} · {r.blocks.length} blok
                        </span>
                        {budgetPct !== null && (
                          <span
                            className={cn(
                              "rounded-full px-1.5 py-0.5 text-[10px] font-medium tabular",
                              budgetPct >= 100
                                ? "bg-destructive/12 text-destructive"
                                : budgetPct >= 80
                                  ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                                  : "bg-muted text-muted-foreground",
                            )}
                          >
                            Bütçe %{budgetPct} ({r.micro.budgetHours} sa)
                          </span>
                        )}
                      </div>
                    </div>
                  </button>

                  <div className="flex items-center gap-2">
                    <div className="text-right">
                      <div className="text-sm font-semibold tabular">{formatDuration(r.seconds)}</div>
                      {diff !== 0 && r.prevSeconds > 0 && (
                        <div
                          className={cn(
                            "text-[10px] tabular",
                            diff > 0 ? "text-emerald-600 dark:text-emerald-400" : "text-amber-600 dark:text-amber-400",
                          )}
                        >
                          {diff > 0 ? `+${formatDuration(diff)}` : `-${formatDuration(-diff)}`}
                        </div>
                      )}
                    </div>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-7 text-muted-foreground hover:text-foreground"
                      title="Düzenle"
                      onClick={() => startEdit(r.micro)}
                    >
                      <Pencil className="size-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-7 text-muted-foreground hover:text-destructive"
                      title="Sil"
                      onClick={() => void remove(r.micro.id)}
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                </div>
                {open && (
                  <BlockList blocks={r.blocks} emptyText={`Bu dönemde ${r.micro.name} ile eşleşen zaman bloğu yok.`} />
                )}
              </div>
            );
          })}

          {report.other.blocks.length > 0 && (
            <div className="overflow-hidden rounded-xl border border-dashed bg-card/60">
              <button
                type="button"
                onClick={() => setExpanded(expanded === "__other" ? null : "__other")}
                className="flex w-full items-center gap-2.5 p-3.5 text-left"
              >
                {expanded === "__other" ? (
                  <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                ) : (
                  <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
                )}
                <i className="size-2.5 shrink-0 rounded-full bg-muted-foreground/40" />
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium text-muted-foreground">Diğer / Eşleşmeyen bloklar</div>
                  <div className="text-[11px] text-muted-foreground tabular">
                    %{Math.round(report.other.share * 100)} · {report.other.blocks.length} blok
                  </div>
                </div>
                <span className="text-sm font-medium text-muted-foreground tabular">
                  {formatDuration(report.other.seconds)}
                </span>
              </button>
              {expanded === "__other" && <BlockList blocks={report.other.blocks} emptyText="" />}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function BlockList({ blocks, emptyText }: { blocks: MatchedBlock[]; emptyText: string }) {
  if (blocks.length === 0) {
    return <div className="border-t bg-muted/20 px-4 py-3 text-xs text-muted-foreground">{emptyText}</div>;
  }
  return (
    <ul className="divide-y border-t bg-muted/15">
      {blocks.slice(0, 40).map((b) => (
        <li key={b.id} className="flex items-center gap-3 px-4 py-2 text-xs">
          <span className="w-20 shrink-0 text-[11px] text-muted-foreground tabular">
            {formatDate(new Date(b.start))}
          </span>
          <span className="w-24 shrink-0 text-[11px] text-muted-foreground tabular">
            {formatTime(new Date(b.start))}–{formatTime(new Date(b.end))}
          </span>
          <span className="min-w-0 flex-1 truncate">
            {b.note || <em className="text-muted-foreground">Not yok</em>}
          </span>
          <span className="shrink-0 font-medium tabular">{formatDuration(b.seconds)}</span>
        </li>
      ))}
    </ul>
  );
}
