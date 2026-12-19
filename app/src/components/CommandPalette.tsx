import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  CalendarDays,
  CalendarPlus,
  ClockArrowDown,
  CornerDownLeft,
  FileSpreadsheet,
  Pause,
  Search,
  Sparkles,
} from "lucide-react";
import { api, type Tag } from "../api";
import { addDays, parseIsoDate } from "../lib/dates";
import { friendlyError, notifyChanged, notifyUndone, toast } from "../lib/feedback";
import { announceAssigned, announcePlanChanged, draw, fromApi, toApi } from "../lib/plan";
import { fold } from "../lib/search";
import { formatDurationLabel, formatMinutes, parseSmartAction, type SmartAction } from "../lib/smartActions";
import { answerSmartQuery, looksLikeSmartQuery, type SmartAnswer } from "../lib/smartQuery";
import { useFocusTrap } from "../lib/useFocusTrap";
import { cn } from "../lib/utils";

export type Command = {
  id: string;
  label: string;
  group: string;
  icon?: ReactNode;
  /** Sağda kısayol ya da ek bilgi. */
  hint?: string;
  /** Aramada etiketin yanında bakılan sözcükler. */
  keywords?: string;
  run: () => void;
};

/** Sorgunun harfleri sırayla geçiyor mu? Sözcük başı ve bitişik eşleşme daha yüksek puan. */
function score(text: string, query: string): number {
  if (!query) return 1;
  const i = text.indexOf(query);
  if (i === 0) return 100;
  if (i > 0) return text[i - 1] === " " ? 80 : 60;
  let t = 0;
  let points = 0;
  for (const ch of query) {
    const at = text.indexOf(ch, t);
    if (at < 0) return 0;
    points += at === t ? 3 : 1;
    t = at + 1;
  }
  return points;
}

/**
 * ⌘K komut paleti: sayfalar, eylemler ve projeler tek kutudan; yazınca süzülür. Eşleşme
 * yoksa (ya da en sonda) yazılanı aramak için bir satır çıkar.
 */
export function CommandPalette({
  open,
  onClose,
  commands,
  projects = [],
  defaultDay,
  onOpenDay,
  onOpenTimesheetDay,
  onSearch,
}: {
  open: boolean;
  onClose: () => void;
  commands: Command[];
  projects?: Tag[];
  /** Gün takvimi açıksa saat aralığı bu güne varsayılır. */
  defaultDay?: string;
  onOpenDay?: (dateIso: string) => void;
  onOpenTimesheetDay?: (dateIso: string) => void;
  /** Yazılanı pencere başlıklarında ara. */
  onSearch: (query: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [answer, setAnswer] = useState<SmartAnswer | null>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useFocusTrap(dialog, open, { initialFocus: input });

  const smartAction = useMemo(
    () => (open ? parseSmartAction(query, projects, new Date(), defaultDay) : null),
    [open, query, projects, defaultDay],
  );

  useEffect(() => {
    if (open) {
      setQuery("");
      setActive(0);
      setAnswer(null);
      // Açılış animasyonu başlarken odak kaybolmasın.
      requestAnimationFrame(() => input.current?.focus());
    }
  }, [open]);

  // Doğal dille soru sorulduğunda (ör. "bu ay kaç saat", "kalan bütçe", "geçen ay ADBA") anlık yanıt.
  useEffect(() => {
    const isActionOnly =
      smartAction?.kind === "add-plan" || smartAction?.kind === "assign-recent" || smartAction?.kind === "pause";
    if (!open || isActionOnly || !looksLikeSmartQuery(query)) {
      setAnswer(null);
      return;
    }
    let live = true;
    const id = setTimeout(() => {
      answerSmartQuery(query).then(
        (a) => live && setAnswer(a),
        () => live && setAnswer(null),
      );
    }, 180);
    return () => {
      live = false;
      clearTimeout(id);
    };
  }, [open, query, smartAction]);

  const results = useMemo(() => {
    const q = fold(query.trim());
    const found = commands
      .map((c) => ({ c, s: Math.max(score(fold(c.label), q), score(fold(c.keywords ?? ""), q) * 0.8) }))
      .filter((r) => r.s > 0)
      .sort((a, b) => (q ? b.s - a.s : 0))
      .map((r) => r.c);
    if (smartAction) {
      found.unshift(buildSmartCommand(smartAction, onOpenDay, onOpenTimesheetDay));
    }
    if (query.trim()) {
      found.push({
        id: "search",
        label: `“${query.trim()}” için pencerelerde ara`,
        group: "Ara",
        icon: <Search />,
        run: () => onSearch(query.trim()),
      });
    }
    return found;
  }, [commands, query, onSearch, smartAction, onOpenDay, onOpenTimesheetDay]);

  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  if (!open) return null;

  function run(c: Command) {
    onClose();
    c.run();
  }

  // Sorgu boşken gruplanmış, yazınca puana göre tek liste.
  const grouped = !query.trim();
  let lastGroup = "";

  return (
    <div
      ref={dialog}
      tabIndex={-1}
      className="fixed inset-0 z-[90] outline-none"
      role="dialog"
      aria-label="Komut paleti"
      aria-modal
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div
        className="absolute inset-0 animate-in bg-black/25 backdrop-blur-[2px] duration-150 fade-in-0 dark:bg-black/45"
        onPointerDown={onClose}
      />
      <div className="absolute inset-x-0 top-[14%] mx-auto w-[min(560px,calc(100%-2rem))] animate-in overflow-hidden rounded-2xl border bg-popover/95 text-popover-foreground shadow-2xl backdrop-blur-xl duration-150 fade-in-0 zoom-in-[0.98] slide-in-from-top-2">
        <div className="flex items-center gap-3 border-b px-4">
          <Search className="size-4 shrink-0 text-muted-foreground" />
          <input
            ref={input}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Sayfa, komut ya da soru (ör. 14-15 Trumore toplantı, son 30 dk, bu ay kaç saat)…"
            className="h-12 min-w-0 flex-1 bg-transparent text-[14px] outline-none placeholder:text-muted-foreground"
            aria-label="Komut ara"
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActive((a) => Math.min(results.length - 1, a + 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActive((a) => Math.max(0, a - 1));
              } else if (e.key === "Enter") {
                e.preventDefault();
                const c = results[active];
                if (c) run(c);
              } else if (e.key === "Escape") {
                e.preventDefault();
                onClose();
              }
            }}
          />
          <kbd className="rounded border bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">esc</kbd>
        </div>
        <div ref={list} className="max-h-[min(420px,60vh)] overflow-y-auto p-1.5" role="listbox">
          {answer && (
            <div className="mx-1 mb-1.5 flex items-center justify-between gap-3 rounded-xl border border-primary/25 bg-primary/8 px-3.5 py-2.5">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-[11px] font-medium text-primary">
                  <Sparkles className="size-3 shrink-0" />
                  <span className="truncate">{answer.title}</span>
                </div>
                {answer.detail && <div className="mt-0.5 text-[11px] text-muted-foreground">{answer.detail}</div>}
              </div>
              <div className="shrink-0 text-sm font-semibold text-foreground tabular">{answer.value}</div>
            </div>
          )}
          {results.length === 0 && <p className="px-3 py-6 text-center text-xs text-muted-foreground">Sonuç yok</p>}
          {results.map((c, i) => {
            const header = grouped && c.group !== lastGroup;
            lastGroup = c.group;
            return (
              <div key={c.id}>
                {header && (
                  <div className="px-2.5 pt-2.5 pb-1 text-[10px] font-semibold tracking-wide text-muted-foreground uppercase">
                    {c.group}
                  </div>
                )}
                <button
                  type="button"
                  data-index={i}
                  role="option"
                  aria-selected={i === active}
                  onMouseMove={() => setActive(i)}
                  onClick={() => run(c)}
                  className={cn(
                    "flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-[13px] [&_svg]:size-4 [&_svg]:shrink-0",
                    i === active ? "bg-primary text-primary-foreground" : "text-foreground",
                  )}
                >
                  <span className={cn(i === active ? "text-primary-foreground" : "text-muted-foreground")}>
                    {c.icon}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{c.label}</span>
                  {!grouped && (
                    <span
                      className={cn(
                        "text-[11px]",
                        i === active ? "text-primary-foreground/70" : "text-muted-foreground",
                      )}
                    >
                      {c.group}
                    </span>
                  )}
                  {c.hint && (
                    <kbd
                      className={cn(
                        "rounded px-1.5 py-0.5 text-[10px] font-medium",
                        i === active ? "bg-white/20 text-primary-foreground" : "bg-muted text-muted-foreground",
                      )}
                    >
                      {c.hint}
                    </kbd>
                  )}
                  {i === active && <CornerDownLeft className="size-3.5! opacity-70" />}
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/** Doğal dille ayrıştırılmış eylemi doğrudan çalıştırılabilir komut satırına çevirir. */
function buildSmartCommand(
  action: SmartAction,
  onOpenDay?: (dateIso: string) => void,
  onOpenTimesheetDay?: (dateIso: string) => void,
): Command {
  switch (action.kind) {
    case "add-plan": {
      const rangeText = `${formatMinutes(action.startMin)}–${formatMinutes(action.endMin)}`;
      const noteSuffix = action.note ? ` · ${action.note}` : "";
      return {
        id: "smart:add-plan",
        label: `Plan ekle: ${action.project.name} (${action.dayLabel} ${rangeText})${noteSuffix}`,
        group: "Hızlı eylem",
        icon: <CalendarPlus />,
        run: () => {
          const dayStart = parseIsoDate(action.dateIso);
          const dayEnd = addDays(dayStart, 1);
          const startDate = new Date(
            dayStart.getFullYear(),
            dayStart.getMonth(),
            dayStart.getDate(),
            Math.floor(action.startMin / 60),
            action.startMin % 60,
          );
          const endDate = new Date(
            dayStart.getFullYear(),
            dayStart.getMonth(),
            dayStart.getDate(),
            Math.floor(action.endMin / 60),
            action.endMin % 60,
          );
          const startMs = startDate.getTime();
          const endMs = endDate.getTime();
          const rangeStartIso = dayStart.toISOString();
          const rangeEndIso = dayEnd.toISOString();
          api
            .getPlan(rangeStartIso, rangeEndIso)
            .then((existing) => {
              const existingSlots = existing.map(fromApi);
              const next = draw(existingSlots, startMs, endMs, action.project.id, action.note);
              if (next.length === existingSlots.length) {
                toast("Bu aralıkta zaten onaylı plan bloğu var", { tone: "error" });
                return null;
              }
              return api.savePlan(rangeStartIso, rangeEndIso, next.map(toApi), []);
            })
            .then((res) => {
              if (!res) return;
              announcePlanChanged();
              notifyChanged();
              const msg = `Plan eklendi: ${action.project.name} (${rangeText})`;
              if (res.undo) void api.labelUndo(res.undo, msg);
              toast(msg, {
                tone: "success",
                action: res.undo
                  ? {
                      label: "Geri al",
                      run: () => {
                        void api.undo(res.undo).then(
                          () => {
                            notifyUndone(res.undo);
                            announcePlanChanged();
                            notifyChanged();
                            toast("Plan bloğu geri alındı");
                          },
                          (e) => toast(friendlyError(e), { tone: "error" }),
                        );
                      },
                    }
                  : undefined,
              });
              onOpenDay?.(action.dateIso);
            })
            .catch((e) => toast(friendlyError(e), { tone: "error" }));
        },
      };
    }
    case "assign-recent": {
      const dur = formatDurationLabel(action.minutes);
      return {
        id: "smart:assign-recent",
        label: `Son ${dur} → ${action.project.name} projesine ata`,
        group: "Hızlı eylem",
        icon: <ClockArrowDown />,
        run: () => {
          const now = Date.now();
          const start = now - action.minutes * 60_000;
          api
            .setRangeProject(new Date(start).toISOString(), new Date(now).toISOString(), action.project.id)
            .then((res) => {
              announceAssigned({ start, end: now, projectId: action.project.id });
              notifyChanged();
              const msg = `Son ${dur} → ${action.project.name}`;
              if (res.undo) void api.labelUndo(res.undo, msg);
              toast(msg, {
                tone: "success",
                action: res.undo
                  ? {
                      label: "Geri al",
                      run: () => {
                        void api.undo(res.undo).then(
                          () => {
                            notifyUndone(res.undo);
                            notifyChanged();
                            toast("Atama geri alındı");
                          },
                          (e) => toast(friendlyError(e), { tone: "error" }),
                        );
                      },
                    }
                  : undefined,
              });
            })
            .catch((e) => toast(friendlyError(e), { tone: "error" }));
        },
      };
    }
    case "pause": {
      const dur = formatDurationLabel(action.minutes);
      return {
        id: "smart:pause",
        label: `Takibi ${dur} duraklat`,
        group: "Hızlı eylem",
        icon: <Pause />,
        run: () => {
          api.pauseFor(action.minutes).then(
            () => toast(`Takip ${dur} duraklatıldı`, { tone: "success" }),
            (e) => toast(friendlyError(e), { tone: "error" }),
          );
        },
      };
    }
    case "go-timesheet":
      return {
        id: "smart:go-timesheet",
        label: `Zaman çizelgesinde aç: ${action.dayLabel}`,
        group: "Hızlı eylem",
        icon: <FileSpreadsheet />,
        run: () => onOpenTimesheetDay?.(action.dateIso),
      };
    case "go-day":
      return {
        id: "smart:go-day",
        label: `Güne git: ${action.dayLabel}`,
        group: "Hızlı eylem",
        icon: <CalendarDays />,
        run: () => onOpenDay?.(action.dateIso),
      };
  }
}
