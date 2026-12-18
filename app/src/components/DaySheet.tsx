import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Loader2, Send } from "lucide-react";
import {
  api,
  type EntryKind,
  type EntryView,
  formatDuration,
  type Report,
  type Tag,
  type Timesheet,
  type TimesheetDay,
  type UnassignedMeeting,
  type WorkBlock,
} from "../api";
import { HATCH } from "./Calendar";
import { sheetEntryAt, sheetSpans } from "./calendar/TimesheetLines";
import { ProjectSelect } from "./ProjectSelect";
import { Button } from "./ui/button";
import { parseIsoDate } from "../lib/dates";
import { planApplies } from "../lib/plan";
import { sendBlock } from "../lib/blockSheet";
import { friendlyError, toast, undoable, useChanged } from "../lib/feedback";
import { tagColor, tagInk, UNASSIGNED } from "../lib/tags";
import { blocked, isStale, needsDetails, running as entryRunning, started } from "../lib/timesheet";
import { useTauriEvent } from "../lib/useTauriEvent";
import { cn } from "../lib/utils";
import { useLatest } from "../lib/latest";
import { defaultDivision, exportNotice, KINDS, num, toRef } from "../pages/timesheet/shared";

/** Bloğun yüksekliği süreyle uzar (dakika başına), kısa işte de okunur, uzun işte sayfayı kaplamaz. */
const PX_PER_MIN = 0.8;
const BLOCK_MIN = 32;
const BLOCK_MAX = 120;
/** Bundan kısa boşluk satırlar arasında gösterilmez. */
const GAP_MIN = 10 * 60_000;
/** Düz metin hücreleri düzenlenebilir alanların yazısıyla aynı hizada başlasın (kenar + iç boşluk). */
const PLAIN = "pl-[15px]";
const hm = new Intl.DateTimeFormat("tr-TR", { hour: "2-digit", minute: "2-digit" });

type Props = {
  day: string;
  report: Report;
  tags: Map<string, Tag>;
  projects: Tag[];
  /** Atama ya da satır değişince takvim de yenilensin. */
  onChanged: () => void;
};

/**
 * Tablodaki bir satır: çizelge satırı, projesiz blok, çizelgeye gitmeyen proje, zaman çizelgesine
 * gönderilmemiş blok ya da toplantı.
 */
type Line =
  | { kind: "entry"; key: string; from: number; to: number; sheetId: string; entry: EntryView }
  | { kind: "unassigned"; key: string; from: number; to: number; app: string }
  | { kind: "off"; key: string; from: number; to: number; projectId: string; app: string }
  | { kind: "unsent"; key: string; from: number; to: number; projectId: string; app: string; block: WorkBlock }
  | { kind: "meeting"; key: string; from: number; to: number; meeting: UnassignedMeeting };

type Sheet = { id: string; info: Timesheet; projects: Set<string>; day: TimesheetDay | null };

/** Projesi olan çizelgeler ve günün satırları. */
async function fetchSheets(day: string): Promise<Sheet[]> {
  const config = await api.timesheetConfig();
  const list = config.timesheets.filter((t) => t.projects.length > 0);
  const days = await Promise.all(list.map((t) => api.timesheetDays(t.id, day, 1)));
  return list.map((t, i) => ({
    id: t.id,
    info: t,
    projects: new Set(t.projects.map((m) => m.projectId)),
    day: days[i][0] ?? null,
  }));
}

/**
 * Tablonun satırları, başlangıca göre sıralı. Projesi belli olmayan toplantılar her çizelgenin
 * gününde aynı listedir: bir kez gösterilir. Satırın bloğu takvimdeki gibi işin gerçek aralığıdır
 * (kapsadığı ilk takip aralığının başından sonuncunun sonuna); yazılan başlangıç ve saat ayrı
 * sütunlarda. Projesiz blok, takvimde bir satırın adını alıyorsa (ör. toplantı satırının
 * içindeki iş) ayrıca listelenmez: süresi çizelgede zaten var. Zaman çizelgesine gönderilmemiş
 * blok soluk görünür, buradan gönderilir.
 *
 * Plan günlerinde (`plan`; docs/gun-plani.md) satırlar yalnızca onaylı plan bloklarından gelir:
 * bilgisayar kaydının blokları (projesiz, çizelge dışı, gönderilmemiş) listelenmez.
 */
export function buildLines(sheets: Omit<Sheet, "info">[] | null, report: Report, plan = false): Line[] {
  const out: Line[] = [];
  const sheetProjects = new Set<string>();
  const meetings = new Set<string>();
  const entries: EntryView[] = [];
  for (const s of sheets ?? []) {
    for (const id of s.projects) sheetProjects.add(id);
    for (const e of s.day?.entries ?? []) {
      entries.push(e);
      const parts = (e.coverage ?? []).filter(([a, b]) => b > a);
      let from: number;
      let to: number;
      if (parts.length > 0) {
        from = Math.min(...parts.map(([a]) => a));
        to = Math.max(...parts.map(([, b]) => b));
      } else {
        const [h, m, sec] = e.start.split(":").map(Number);
        // Yerel saatten: yaz saatine geçilen günde gece yarısından geçen süre saatle aynı değil.
        const d = parseIsoDate(e.date);
        from = +new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m, sec || 0);
        to = from + e.hours * 3600_000;
      }
      out.push({ kind: "entry", key: `e-${e.key}`, from, to, sheetId: s.id, entry: e });
    }
    for (const m of s.day?.meetings ?? []) {
      const key = `m-${m.uid}-${m.start}`;
      if (meetings.has(key)) continue;
      meetings.add(key);
      out.push({ kind: "meeting", key, from: +new Date(m.start), to: +new Date(m.end), meeting: m });
    }
  }
  const spans = sheetSpans(entries);
  for (const b of plan ? [] : report.work.blocks) {
    const from = +new Date(b.start);
    const to = +new Date(b.end);
    const app = b.topApps[0]?.appName ?? "";
    if (!b.projectId) {
      if (!sheetEntryAt(spans, from, to)) out.push({ kind: "unassigned", key: `u-${b.start}`, from, to, app });
    } else if (sheets && !sheetProjects.has(b.projectId))
      out.push({ kind: "off", key: `o-${b.start}`, from, to, projectId: b.projectId, app });
    else if (b.sent === false)
      out.push({ kind: "unsent", key: `s-${b.start}`, from, to, projectId: b.projectId, app, block: b });
  }
  return out.sort((a, b) => a.from - b.from);
}

type EntryRow = Extract<Line, { kind: "entry" }>;

/**
 * Süren iş henüz gönderilmez. Çizelge satırında bitiş yazılan (yuvarlanmış) saatten değil işin
 * kendisinden ([`entryRunning`]); diğer satırlarda aralığından.
 */
const isRunning = (l: Line, now: number) =>
  l.kind === "entry" ? entryRunning(l.entry, new Date(now)) : l.from <= now && l.to > now;

/** Gönderilmeye hazır satırlar: aktarılmamış, başlamış, bitmiş ve eksiği olmayan. */
function readyOf(entries: EntryRow[], now: number) {
  const date = new Date(now);
  return entries.filter((l) => !l.entry.exported && started(l.entry, date) && !isRunning(l, now) && !blocked(l.entry));
}

/**
 * Gün raporunun Çizelge görünümü: her satırın başında süresi kadar uzayan bloğu, yanında zaman
 * çizelgesi satırı (blok = satır, aynı hizada). Satırlar arasındaki boşluklar ayraçla görünür.
 * Satırlar yerinde düzenlenir, projesiz bloklar burada atanır, gün tek düğmeyle gönderilir.
 */
export default function DaySheet({ day, report, tags, projects, onChanged }: Props) {
  const [sheets, setSheets] = useState<Sheet[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const dayRef = useRef(day);
  dayRef.current = day;

  const begin = useLatest();
  const load = useCallback(async () => {
    const current = begin();
    try {
      const list = await fetchSheets(day);
      if (!current()) return;
      setSheets(list);
      setError(null);
    } catch (e) {
      if (current()) setError(friendlyError(e));
    }
  }, [day]);
  useEffect(() => {
    load();
  }, [load, report]);
  useChanged(load);
  useTauriEvent(api.onSync, load);

  // Süren kayıtlar (alandan çıkınca kaydedilen düzenleme): gönderim onları bekler.
  const inFlight = useRef(new Set<Promise<unknown>>());
  const run = async (work: () => Promise<unknown>) => {
    setError(null);
    const p = work();
    inFlight.current.add(p);
    try {
      await p;
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      inFlight.current.delete(p);
      await load();
      onChanged();
    }
  };

  const now = Date.now();
  const planDay = planApplies(parseIsoDate(day));
  const lines = useMemo(() => buildLines(sheets, report, planDay), [sheets, report, planDay]);

  const entries = lines.flatMap((l) => (l.kind === "entry" ? [l] : []));
  const running = (l: Line) => isRunning(l, now);
  const ready = readyOf(entries, now);
  const missing =
    entries.filter((l) => blocked(l.entry)).length +
    lines.filter((l) => l.kind === "unassigned" || l.kind === "meeting").length;
  const allSent = entries.length > 0 && entries.every((l) => l.entry.exported);
  const unsent = lines.filter((l) => l.kind === "unsent").length;

  async function send() {
    if (ready.length === 0) return;
    const targetDay = day;
    const current = begin();
    setSending(true);
    setError(null);
    try {
      // Düğmeye basınca alandan çıkılır ve düzenleme kaydedilir: yazılan hali gitsin. Hazır satırlar
      // kayıttan sonra yeniden okunur (az önce açıklaması yazılan satır da gider).
      await Promise.allSettled([...inFlight.current]);
      const fresh = await fetchSheets(targetDay);
      if (current() && dayRef.current === targetDay) setSheets(fresh);
      const freshEntries = buildLines(fresh, report, planDay).flatMap((l) => (l.kind === "entry" ? [l] : []));
      const bySheet = new Map<string, EntryView[]>();
      for (const l of readyOf(freshEntries, Date.now()))
        bySheet.set(l.sheetId, [...(bySheet.get(l.sheetId) ?? []), l.entry]);
      const sheetPairs = [...bySheet.entries()];
      for (let i = 0; i < sheetPairs.length; i++) {
        const [id, rows] = sheetPairs[i];
        const r = await api.exportTimesheet(id, rows.map(toRef));
        const isLast = i === sheetPairs.length - 1;
        toast(exportNotice(r), {
          tone: "success",
          action: isLast
            ? {
                label: "Geri al",
                run: () =>
                  api.undoLastExport().then(
                    (m) => {
                      toast(m, { tone: "success" });
                      void load();
                      onChanged();
                    },
                    (e) => toast(friendlyError(e), { tone: "error" }),
                  ),
              }
            : undefined,
        });
      }
    } catch (e) {
      if (dayRef.current === targetDay) setError(friendlyError(e));
    } finally {
      setSending(false);
      if (dayRef.current === targetDay) await load();
      onChanged();
    }
  }

  const stats =
    (entries.length === 0
      ? formatDuration(report.totalSeconds)
      : allSent
        ? `${formatDuration(report.totalSeconds)} · gönderildi`
        : `${formatDuration(report.totalSeconds)} · ${ready.length} satır hazır${missing ? `, ${missing} eksik` : ""}`) +
    (unsent ? ` · ${unsent} blok çizelgede değil` : "");
  // Satırlar arasındaki boşluk (mola, toplantı dışı): başlangıca göre sıralı satırların o ana
  // kadarki en geç bitişinden sonraki ilk başlangıca kadar.
  const gaps = new Map<string, number>();
  let reached = 0;
  for (const l of lines) {
    if (reached && l.from - reached >= GAP_MIN) gaps.set(l.key, l.from - reached);
    reached = Math.max(reached, l.to);
  }

  return (
    <>
      {error && <p className="pb-3 text-xs text-destructive selectable">{error}</p>}
      {/* Takvimde lejantın durduğu yer: günün özeti ve gönderme. */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 pb-3">
        <span className="text-xs whitespace-nowrap text-muted-foreground tabular">{stats}</span>
        <Button
          size="sm"
          disabled={sending || ready.length === 0}
          onClick={send}
          title={
            ready.length === 0
              ? "Gönderilecek hazır satır yok"
              : `Hazır ${ready.length} satırı gönder${missing ? ` (${missing} eksik satır gönderilmez)` : ""}`
          }
        >
          {sending ? <Loader2 className="animate-spin" /> : <Send />}
          Günü kapat ve gönder
        </Button>
      </div>
      <div className="overflow-x-auto">
        {!sheets ? (
          <div className="skeleton h-40 rounded-xl" aria-busy />
        ) : lines.length === 0 ? (
          <p className="py-6 text-center text-xs text-muted-foreground">
            {planDay
              ? "Bu gün için satır yok. Satırlar Takvim'deki Plan sütununda onayladığın bloklardan gelir."
              : "Bu gün için satır yok."}
          </p>
        ) : (
          <table className="w-full min-w-[760px] border-collapse text-xs">
            <thead>
              <tr className="text-left text-[11px] text-muted-foreground">
                {["Blok", "Başlangıç", "Saat", "Tür", "Proje", "Açıklama"].map((h) => (
                  <th key={h} className={cn("border-b px-2 py-1.5 font-medium", h === "Blok" && "pl-0")}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="tabular">
              {lines.map((l) => (
                <Fragment key={l.key}>
                  {gaps.has(l.key) && <GapRow ms={gaps.get(l.key)!} />}
                  <Row
                    line={l}
                    tags={tags}
                    projects={projects}
                    sheets={sheets}
                    running={running(l)}
                    run={run}
                    planDay={planDay}
                  />
                </Fragment>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}

/** Satırlar arasındaki boşluk: ince, kesikli bir ayraç. */
function GapRow({ ms }: { ms: number }) {
  return (
    <tr aria-hidden>
      <td colSpan={6} className="py-1 pr-2">
        <div className="flex items-center gap-2 text-[10px] text-muted-foreground">
          <span className="w-[132px] border-t border-dashed" />
          <span className="whitespace-nowrap">{formatDuration(Math.round(ms / 1000))} boşluk</span>
          <span className="flex-1 border-t border-dashed" />
        </div>
      </td>
    </tr>
  );
}

/**
 * Satırın bloğu: süreye göre uzayan, proje renginde kutu. Satırın yüksekliğini o belirler; diğer
 * hücreler ortasına hizalanır.
 */
function BlockCell({ line: l, tag, faded }: { line: Line; tag: Tag | undefined; faded?: boolean }) {
  const minutes = (l.to - l.from) / 60_000;
  const height = Math.round(Math.min(BLOCK_MAX, Math.max(BLOCK_MIN, minutes * PX_PER_MIN)));
  const name =
    l.kind === "meeting" ? l.meeting.subject || "Toplantı" : tag ? tag.name : l.kind === "unassigned" ? "Projesiz" : "";
  return (
    <td className="w-[140px] py-[3px] pr-2 align-top">
      <div
        className={cn(
          "flex h-full flex-col justify-center overflow-hidden rounded-md px-2 text-[10.5px] leading-tight",
          !tag && "border border-dashed border-muted-foreground/50 text-muted-foreground",
          faded && "opacity-45",
        )}
        style={{ height, background: tag ? tagColor(tag) : HATCH, color: tag ? tagInk(tag) : undefined }}
        title={`${hm.format(new Date(l.from))}–${hm.format(new Date(l.to))} · ${name}`}
      >
        <span className="truncate font-semibold">{name}</span>
        {height >= 40 && (
          <span className="truncate opacity-80">
            {hm.format(new Date(l.from))}–{hm.format(new Date(l.to))}
          </span>
        )}
      </div>
    </td>
  );
}

const TD = "border-b px-2 align-middle";

function Row({
  line: l,
  tags,
  projects,
  sheets,
  running,
  run,
  planDay,
}: {
  line: Line;
  tags: Map<string, Tag>;
  projects: Tag[];
  sheets: Sheet[];
  running: boolean;
  run: (work: () => Promise<unknown>) => Promise<void>;
  planDay: boolean;
}) {
  const start = hm.format(new Date(l.from));
  const hours = num.format((l.to - l.from) / 3600_000);
  if (l.kind === "entry")
    return (
      <EntryLine
        line={l}
        tags={tags}
        projects={projects}
        sheets={sheets}
        running={running}
        run={run}
        planDay={planDay}
      />
    );
  if (l.kind === "off" || l.kind === "unsent") {
    const tag = tags.get(l.projectId);
    return (
      <tr className="text-muted-foreground/80">
        <BlockCell line={l} tag={tag} faded />
        <td className={TD}>{start}</td>
        <td className={cn(TD, PLAIN)}>{hours}</td>
        <td className={TD}>
          <Chip kind="Working" />
        </td>
        <td className={TD}>
          <ProjectName tag={tag} />
        </td>
        {l.kind === "unsent" ? (
          <td className={TD}>
            <Button
              size="sm"
              variant="outline"
              className="h-7"
              title="Bu bloğun işi zaman çizelgesinde satır olur; blok değiştikçe satırı da değişir"
              onClick={() => run(() => sendBlock(l.block, () => {}))}
            >
              <Send />
              Zaman çizelgesine gönder
            </Button>
          </td>
        ) : (
          <td className={cn(TD, PLAIN)}>{tag ? "Zaman çizelgesine bağlı değil · gönderilmez" : l.app}</td>
        )}
      </tr>
    );
  }
  // Projesiz blok ya da projesi belli olmayan toplantı: proje seçilince satır olur.
  const assign = (id: string) =>
    l.kind === "meeting"
      ? run(() => api.assignMeeting(l.meeting.uid, id))
      : run(() =>
          undoable(
            api.setBlockProject(new Date(l.from).toISOString(), new Date(l.to).toISOString(), id),
            `${tags.get(id)?.name ?? "Projeye"} atandı`,
          ),
        );
  const suggestion = l.kind === "meeting" ? l.meeting.suggestion : null;
  const suggested = suggestion ? tags.get(suggestion.projectId) : undefined;
  return (
    <tr className="bg-amber-500/10">
      <BlockCell line={l} tag={undefined} />
      <td className={TD}>{start}</td>
      <td className={cn(TD, PLAIN)}>{hours}</td>
      <td className={TD}>
        {l.kind === "meeting" ? <Chip kind={l.meeting.online ? "Online" : "F2F"} /> : <Chip kind={null} />}
      </td>
      <td className={TD}>
        <div className="flex items-center gap-1.5">
          <ProjectSelect
            value=""
            projects={projects}
            placeholder="Proje seç"
            className="h-7 w-36 border-amber-500/40 text-xs font-medium text-amber-700 dark:text-amber-400"
            aria-label={`${start} için proje`}
            onChange={assign}
          />
          {suggestion && suggested && (
            <button
              className="truncate rounded-md border border-dashed px-1.5 py-0.5 text-[11px] text-muted-foreground hover:border-solid hover:text-foreground"
              title={`Öneri: ${suggestion.reason}`}
              onClick={() => assign(suggestion.projectId)}
            >
              → {suggested.name}
            </button>
          )}
        </div>
      </td>
      <td className={cn(TD, PLAIN, "text-muted-foreground")}>
        {l.kind === "meeting" ? l.meeting.subject || "(konusuz)" : l.app || UNASSIGNED}
      </td>
    </tr>
  );
}

/** Çizelge satırı: saat, tür, proje ve açıklama yerinde düzenlenir (gönderilmişse salt okunur). */
/** Aralıklarla çakışan onaylı plan bloklarını `projectId`'ye geçirir (plan günü satır taşıma). */
async function movePlan(parts: [number, number][], oldProjectId: string, projectId: string, message: string | null) {
  if (parts.length === 0) return;
  const from = Math.min(...parts.map(([a]) => a));
  const day = new Date(from);
  const start = new Date(day.getFullYear(), day.getMonth(), day.getDate()).toISOString();
  const end = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).toISOString();
  const blocks = await api.getPlan(start, end);
  // Birleştirilmiş satırın arasında kalan başka projenin bloğuna dokunulmaz.
  const next = blocks.map((b) =>
    b.projectId === oldProjectId && parts.some(([a, z]) => Date.parse(b.start) < z && a < Date.parse(b.end))
      ? { ...b, projectId }
      : b,
  );
  const save = api.savePlan(start, end, next, []);
  await (message ? undoable(save, message) : save);
}

function EntryLine({
  line,
  tags,
  projects,
  sheets,
  running,
  run,
  planDay,
}: {
  line: Extract<Line, { kind: "entry" }>;
  tags: Map<string, Tag>;
  projects: Tag[];
  sheets: Sheet[];
  running: boolean;
  run: (work: () => Promise<unknown>) => Promise<void>;
  /** Plan günü: satır onaylı bir plan bloğudur; projesi bloğun projesidir. */
  planDay: boolean;
}) {
  const e = line.entry;
  const [hours, setHours] = useState(num.format(e.hours));
  const [details, setDetails] = useState(e.details);
  useEffect(() => setHours(num.format(e.hours)), [e.hours]);
  useEffect(() => setDetails(e.details), [e.details]);
  const save = (patch: Partial<EntryView>) => {
    const next = { ...e, ...patch };
    if ((Object.keys(patch) as (keyof EntryView)[]).every((k) => next[k] === e[k])) return;
    void run(() => api.saveTimesheetEntry(e.id, next));
  };
  const commitHours = () => {
    const h = Number(hours.replace(",", "."));
    if (!Number.isFinite(h) || !(h > 0) || h > 24) return setHours(num.format(e.hours));
    const rounded = Math.min(24, Math.max(0.25, Math.round(h * 4) / 4));
    setHours(num.format(rounded));
    save({ hours: rounded });
  };
  /**
   * Satırı başka projeye taşır: takipteki aralıkları da (blok = satır, takvim de değişir).
   * Kaydedilmiş satırın aralıkları yeniden önerilmez; satırın kendisi de yeni projeye geçer,
   * proje bir çizelgeye bağlı değilse çizelgeden çıkar. Plan gününde ham kayda dokunulmaz,
   * satırın plan bloğunun projesi değişir (satır bloktan gelir).
   */
  const move = (id: string) => {
    if (id === e.projectId) return;
    const message = `${tags.get(id)?.name ?? "Proje"} projesine taşındı`;
    const parts = (e.coverage ?? []).filter(([a, b]) => b > a);
    void run(async () => {
      if (planDay) await movePlan(parts, e.projectId, id, e.id ? null : message);
      else
        for (const [a, b] of parts) {
          const edit = api.setRangeProject(new Date(a).toISOString(), new Date(b).toISOString(), id);
          // Kaydedilmiş satır geri almayla eski projesine dönmez: geri almayı önerme.
          await (e.id ? edit : undoable(edit, message));
        }
      if (!e.id) return;
      const target = sheets.find((s) => s.projects.has(id))?.info;
      if (!target) await api.dismissTimesheetEntry(e.id, e);
      else
        await api.saveTimesheetEntry(e.id, {
          ...e,
          projectId: id,
          party: target.projects.find((m) => m.projectId === id)?.party || target.defaultParty,
          division: defaultDivision(target, projects, id),
        });
      toast(message, { tone: "success" });
    });
  };
  const field =
    "h-7 w-full rounded-md border border-transparent bg-transparent px-1.5 outline-none hover:border-input focus:border-input focus:bg-background focus-visible:ring-2 focus-visible:ring-ring/40";
  const tag = tags.get(e.projectId);
  if (e.exported)
    return (
      <tr>
        <BlockCell line={line} tag={tag} />
        <td className={TD}>{e.start.slice(0, 5)}</td>
        <td className={cn(TD, PLAIN)}>{num.format(e.hours)}</td>
        <td className={TD}>
          <Chip kind={e.kind} />
        </td>
        <td className={TD}>
          <ProjectName tag={tag} />
        </td>
        <td className={cn(TD, PLAIN, "text-muted-foreground")}>
          <span className="flex items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate">{e.details}</span>
            <Check className="size-3.5 shrink-0 text-success" aria-label="Gönderildi" />
          </span>
        </td>
      </tr>
    );
  const empty = needsDetails({ ...e, details });
  return (
    <tr className={cn(isStale(e) && "bg-amber-500/5")}>
      <BlockCell line={line} tag={tag} />
      <td className={cn(TD, "w-16")}>{e.start.slice(0, 5)}</td>
      <td className={cn(TD, "w-20")}>
        {running ? (
          <span className="pl-[7px] text-muted-foreground">sürüyor</span>
        ) : (
          <input
            className={cn(field, "w-14")}
            value={hours}
            inputMode="decimal"
            onChange={(ev) => setHours(ev.target.value)}
            onBlur={commitHours}
            onKeyDown={(ev) => ev.key === "Enter" && ev.currentTarget.blur()}
            aria-label="Saat"
          />
        )}
      </td>
      <td className={cn(TD, "w-24")}>
        <select
          className={cn(
            chipClass(e.kind),
            "cursor-pointer appearance-none outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
          )}
          value={e.kind}
          onChange={(ev) => save({ kind: ev.target.value as EntryKind })}
          aria-label="Tür"
        >
          {KINDS.map((k) => (
            <option key={k} value={k}>
              {k}
            </option>
          ))}
        </select>
      </td>
      <td className={cn(TD, "w-40")}>
        <ProjectSelect
          value={e.projectId}
          projects={projects}
          className="h-7 w-36 text-xs"
          aria-label={`${e.start.slice(0, 5)} satırının projesi`}
          onChange={(id) => id && move(id)}
        />
      </td>
      <td className={TD}>
        <input
          className={cn(field, empty && "border-amber-500/40 bg-amber-500/5")}
          value={details}
          placeholder={empty ? "Açıklama yaz" : undefined}
          onChange={(ev) => setDetails(ev.target.value)}
          onBlur={() => save({ details: details.trim() })}
          onKeyDown={(ev) => ev.key === "Enter" && ev.currentTarget.blur()}
          aria-label="Açıklama"
          title={isStale(e) ? "Takipte değişti: işin bir kısmı başka projeye alınmış" : undefined}
        />
      </td>
    </tr>
  );
}

function chipClass(kind: EntryKind | null) {
  return cn(
    "rounded-full px-2 py-0.5 text-[10px] font-semibold",
    kind === "Online"
      ? "bg-[color-mix(in_srgb,var(--c7)_15%,transparent)] text-[var(--c7)]"
      : kind === "F2F"
        ? "bg-[color-mix(in_srgb,var(--c3)_15%,transparent)] text-[var(--c3)]"
        : "bg-muted text-foreground",
  );
}

function Chip({ kind }: { kind: EntryKind | null }) {
  return <span className={chipClass(kind)}>{kind ?? "—"}</span>;
}

function ProjectName({ tag }: { tag: Tag | undefined }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <i className="size-2 shrink-0 rounded-sm" style={{ background: tag ? tagColor(tag) : HATCH }} />
      <span className="truncate">{tag?.name ?? UNASSIGNED}</span>
    </span>
  );
}
