import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowRight, Check, Sparkles, X } from "lucide-react";
import { api, formatDuration } from "../api";
import { addDays, formatDate, formatTime, today } from "../lib/dates";
import { friendlyError, notifyChanged, toast, useChanged } from "../lib/feedback";
import { useLatest } from "../lib/latest";
import { suggestProjectsForBlocks } from "../lib/microProjects";
import { useTauriEvent } from "../lib/useTauriEvent";
import { Button } from "./ui/button";

/**
 * Projesiz onaylı bloklara proje önerisi. Kum onaylı bloğu kendiliğinden değiştirmez
 * (docs/gun-plani.md, V9): kullanıcı "Ata" demeden hiçbir blok projeye geçmez.
 */
export type BlockSuggestion = {
  blockId: string;
  start: string;
  end: string;
  note: string;
  projectId: string;
  projectName: string;
};

/** "Önerme" denen bloklar; bu bilgisayarda kalır. */
const DISMISSED_KEY = "kum.blockSuggestions.dismissed";
const MAX_DISMISSED = 1000;
/** Bu kadar gün geriye bakılır. */
const LOOK_BACK_DAYS = 180;
/** Listede en çok bu kadar öneri durur; gerisi bunlar bitince gelir. */
const SHOWN = 5;

function readDismissed(): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? "[]");
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function useDismissedBlocks(): [ReadonlySet<string>, (ids: string[]) => void] {
  const [ids, setIds] = useState(readDismissed);
  const dismiss = useCallback((add: string[]) => {
    const next = [...new Set([...readDismissed(), ...add])].slice(-MAX_DISMISSED);
    try {
      localStorage.setItem(DISMISSED_KEY, JSON.stringify(next));
    } catch {
      /* depolama kapalı: yalnızca bu açılışta gizlenir */
    }
    setIds(next);
  }, []);
  return [useMemo(() => new Set(ids), [ids]), dismiss];
}

/** Seçilen önerileri uygular; bildirimden geri alınır. */
export async function assignSuggestedBlocks(items: BlockSuggestion[]): Promise<void> {
  const byProject = new Map<string, BlockSuggestion[]>();
  for (const s of items) byProject.set(s.projectId, [...(byProject.get(s.projectId) ?? []), s]);
  try {
    for (const [projectId, list] of byProject) {
      const moved = await api.assignPlanBlocksProject(
        list.map((s) => s.blockId),
        projectId,
      );
      if (moved === 0) continue;
      const message =
        list.length === 1 ? `"${list[0].note}" → ${list[0].projectName}` : `${moved} blok → ${list[0].projectName}`;
      const undo = (await api.undoHistory().catch(() => []))[0]?.id;
      if (undo !== undefined) api.labelUndo(undo, message).catch(() => {});
      toast(message, { undo });
    }
  } catch (e) {
    toast(friendlyError(e), { tone: "error" });
  } finally {
    notifyChanged();
  }
}

export function BlockSuggestionList({
  title,
  items,
  onAssign,
  onDismiss,
}: {
  title: string;
  items: BlockSuggestion[];
  onAssign: (items: BlockSuggestion[]) => Promise<void>;
  onDismiss: (blockIds: string[]) => void;
}) {
  const [busy, setBusy] = useState(false);
  if (items.length === 0) return null;
  const shown = items.slice(0, SHOWN);

  async function assign(list: BlockSuggestion[]) {
    if (busy) return;
    setBusy(true);
    try {
      await onAssign(list);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      aria-label={title}
      className="space-y-2 rounded-xl border border-brand-2/35 bg-brand-soft/40 p-3.5 text-xs text-foreground"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-1.5 font-semibold">
          <Sparkles className="size-3.5 text-brand-2" />
          {title}
        </h2>
        {shown.length > 1 && (
          <Button variant="outline" size="sm" disabled={busy} onClick={() => void assign(shown)}>
            <Check /> Görünenleri ata ({shown.length})
          </Button>
        )}
      </div>
      <ul className="space-y-1.5">
        {shown.map((s) => (
          <li key={s.blockId} className="flex flex-wrap items-center gap-2 rounded-lg border bg-card px-2.5 py-1.5">
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="truncate font-medium">{s.note}</span>
                <ArrowRight className="size-3 shrink-0" />
                <span className="shrink-0 font-semibold">{s.projectName}</span>
              </span>
              <span className="block text-[11px] opacity-80 tabular">
                {formatDate(new Date(s.start))} · {formatTime(new Date(s.start))}–{formatTime(new Date(s.end))} ·{" "}
                {formatDuration(Math.round((Date.parse(s.end) - Date.parse(s.start)) / 1000))}
              </span>
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              aria-label={`${s.note}: ${s.projectName} projesine ata`}
              onClick={() => void assign([s])}
            >
              Ata
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              aria-label={`${s.note}: önerme`}
              onClick={() => onDismiss([s.blockId])}
            >
              <X /> Önerme
            </Button>
          </li>
        ))}
      </ul>
      {items.length > SHOWN && <p className="text-[11px] opacity-80">{items.length - SHOWN} öneri daha var.</p>}
    </section>
  );
}

/** Bugün sayfası: bütün projeler için öneriler. */
export function BlockSuggestions() {
  const [items, setItems] = useState<BlockSuggestion[]>([]);
  const [dismissed, dismiss] = useDismissedBlocks();
  const begin = useLatest();
  const load = useCallback(async () => {
    const current = begin();
    try {
      const micro = await api.microProjects();
      const hasMicro = Object.values(micro).some((list) => list.length > 0);
      const [taxonomy, blocks] = hasMicro
        ? await Promise.all([
            api.taxonomy(),
            api.getPlan(addDays(today(), -LOOK_BACK_DAYS).toISOString(), addDays(today(), 1).toISOString()),
          ])
        : [null, []];
      if (!current()) return;
      const names = new Map<string, string>();
      for (const t of taxonomy?.tags ?? []) if (t.kind === "project" && !t.archived) names.set(t.id, t.name);
      setItems(
        suggestProjectsForBlocks(blocks, micro, names)
          .filter((s) => names.has(s.projectId))
          .map((s) => ({
            blockId: s.block.id,
            start: s.block.start,
            end: s.block.end,
            note: s.block.note.trim(),
            projectId: s.projectId,
            projectName: s.projectName,
          })),
      );
    } catch {
      // Öneri isteğe bağlıdır: okunamazsa sayfanın gerisi etkilenmez, sonraki değişiklikte yeniden denenir.
    }
  }, [begin]);
  useEffect(() => void load(), [load]);
  useChanged(() => void load());
  useTauriEvent(api.onSync, load);
  return (
    <BlockSuggestionList
      title="Projesiz bloklara öneri"
      items={items.filter((s) => !dismissed.has(s.blockId))}
      onAssign={assignSuggestedBlocks}
      onDismiss={dismiss}
    />
  );
}
