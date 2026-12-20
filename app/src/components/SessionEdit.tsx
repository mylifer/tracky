import { createContext, useContext, useEffect, useRef, useState } from "react";
import { Check, ChevronDown, CircleCheck, PenLine, Plus, Send, Trash2, Undo2, X } from "lucide-react";
import {
  api,
  type CalendarMeeting,
  type EditScope,
  formatDuration,
  NO_PROJECT,
  type Tag,
  type WorkBlock,
} from "../api";
import { formatTime, isoDate, parseIsoDate } from "../lib/dates";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { CategorySelect } from "./CategorySelect";
import { ProjectSelect } from "./ProjectSelect";
import { friendlyError, toast, undoable } from "../lib/feedback";
import { removeBlock, sendBlock } from "../lib/blockSheet";
import { announceAssigned, announceMeetingAttended } from "../lib/plan";
import { attendanceLine, isSkipped } from "../lib/attendance";
import { cn } from "../lib/utils";
import { useFocusTrap } from "../lib/useFocusTrap";
import { quickProjects, rememberRecent } from "../lib/projectOptions";
import { tagColor } from "../lib/tags";

/** "geçersiz kayıt: bu aralıkta…" → "Bu aralıkta…" */
const message = friendlyError;

/**
 * Takvimdeki blokların düzenleme bağlamı (kategoriler ve yenileme). `picked`: Shift+tıkla seçilen
 * blokların başlangıçları; Shift+A onları birleştirir.
 */
export const EditContext = createContext<{
  categories: Tag[];
  projects: Tag[];
  onChanged: () => void;
  picked?: Set<string>;
  onPick?: (b: WorkBlock) => void;
} | null>(null);

/** Seçicideki değer: kurallara bırak (elle proje yok). */
const AUTO = "__otomatik__";

/**
 * Projeye atama: işletim sisteminin açılır listesi (`ProjectSelect`). Kartın içinde ayrı katmanda
 * açılan liste Windows'ta (WebView2) seçimi kaybediyordu; yerel liste bu sorunu yaşamaz.
 * "Projesiz" kurala uysa da projeye saymaz, "Otomatik" elle atamayı kaldırıp kurallara bırakır:
 * atama her zaman geri alınabilir. Proje yoksa nereden ekleneceğini söyler.
 */
function ProjectAssign({
  value,
  projects,
  onChange,
  placeholder = "Projeye ata…",
}: {
  /** Bloğun şu anki projesi (`null`: atanmamış); aralıkta verilmez ve "Projeye ata…" görünür. */
  value?: string | null;
  projects: Tag[];
  onChange: (id: string | null) => Promise<unknown>;
  /** Aralıkta seçicinin boşkenki yazısı. */
  placeholder?: string;
}) {
  // Seçilen değer yanıt gelmeden gösterilir; hata olursa (yanıt `false`) geri alınır.
  const [chosen, setChosen] = useState<string | undefined>(undefined);
  useEffect(() => setChosen(undefined), [value]);
  if (projects.length === 0)
    return (
      <p className="text-[11px] text-muted-foreground">
        Projeye atamak için önce kenar çubuğundaki Projeler sayfasından bir proje ekle.
      </p>
    );
  const isRange = value === undefined;
  const current = chosen ?? (isRange ? "" : (value ?? NO_PROJECT));
  return (
    <div className="space-y-1">
      <span className="block text-[11px] text-muted-foreground">Proje</span>
      <ProjectSelect
        value={current}
        projects={projects}
        placeholder={isRange ? placeholder : null}
        extra={[
          { value: NO_PROJECT, label: "Projesiz" },
          { value: AUTO, label: "Otomatik (kurallara göre)" },
        ]}
        className="w-full"
        onChange={(v) => {
          // Otomatik seçilince değer kurallardan yenilenir; işaret yanıtla gelene bırakılır.
          setChosen(v === AUTO ? undefined : v);
          onChange(v === AUTO ? null : v).then((ok) => ok === false && setChosen(undefined));
        }}
      />
    </div>
  );
}
export const useEdit = () => useContext(EditContext);

/** Atama bildirimi: "Proje: X" ya da kurallara dönüş. */
function projectMessage(projects: Tag[], id: string | null) {
  if (id === null) return "Proje kurallara bırakıldı";
  if (id === NO_PROJECT) return "Projesiz olarak işaretlendi";
  return `${projects.find((p) => p.id === id)?.name ?? "Proje"} projesine atandı`;
}

function categoryMessage(categories: Tag[], id: string | null) {
  if (id === null) return "Kategori kurallara bırakıldı";
  return `${categories.find((c) => c.id === id)?.name ?? "Kategori"} kategorisine atandı`;
}

/** Takvimde sürükleyerek seçilen aralık ve menünün açılacağı nokta. */
/**
 * Seçilen aralık. `scope`: uygulama çizelgesindeki bir çubuktan seçildiyse yalnızca o
 * uygulamanın (ya da pencerenin) kayıtları değişir; `label` menüde adıdır.
 */
export type RangeSelection = {
  start: number;
  end: number;
  x: number;
  y: number;
  scope?: EditScope & { label: string };
};

/** İmlecin yanında açılan küçük menü; dışına tıklayınca ya da Esc ile kapanır. */
function FloatingMenu({
  x,
  y,
  label,
  onClose,
  children,
}: {
  x: number;
  y: number;
  label: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  useFocusTrap(menuRef, true, { initialFocus: "first-button" });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      // Portallanmış bir Radix Select/Popover açıksa önce onun kendi Escape'i çalışsın.
      if (document.querySelector('[data-slot="select-content"][data-state="open"]')) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const width = 264;
  const left = Math.min(x + 12, window.innerWidth - width - 12);
  const top = Math.min(y, window.innerHeight - 240);
  return (
    <>
      <div className="fixed inset-0 z-[55]" onPointerDown={onClose} />
      <div
        ref={menuRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        className="fixed z-[60] space-y-3 rounded-lg border bg-popover p-3 text-popover-foreground shadow-lg outline-none"
        style={{ left, top, width }}
      >
        {children}
      </div>
    </>
  );
}

function MenuHeader({ title, sub, onClose }: { title: React.ReactNode; sub: React.ReactNode; onClose: () => void }) {
  return (
    <div className="flex items-start justify-between gap-2">
      <div className="min-w-0">
        <div className="text-sm font-medium tabular">{title}</div>
        <div className="text-xs text-muted-foreground tabular">{sub}</div>
      </div>
      <Button size="icon-sm" variant="ghost" className="-mt-1 -mr-1 shrink-0" onClick={onClose} aria-label="Kapat">
        <X />
      </Button>
    </div>
  );
}

/**
 * Seçilen aralık için menü: en üstte tek tıkla atanan projeler, altında başka proje seçicisi;
 * elle kayıt ekle ya da sil. Kategoriye atama "Daha fazla"nın altında.
 * Bırakılan noktanın yanında açılır; dışına tıklayınca ya da Esc ile kapanır.
 */
export function RangeMenu({
  selection,
  categories,
  projects,
  onAddEntry,
  onChanged,
  onClose,
}: {
  selection: RangeSelection;
  categories: Tag[];
  projects: Tag[];
  onAddEntry: (start: number, end: number) => void;
  onChanged: () => void;
  onClose: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  // Gelecek kaydedilemez ve silinecek bir şey de yoktur: bitiş şimdiye kırpılır.
  const end = Math.min(selection.end, Date.now());
  const start = Math.min(selection.start, end);
  const future = selection.start >= Date.now();
  const iso = (t: number) => new Date(t).toISOString();
  const scoped = selection.scope;
  const scope = scoped ? { appIds: scoped.appIds, titles: scoped.titles } : null;
  const run = (f: () => Promise<unknown>) =>
    f().then(
      () => {
        onChanged();
        onClose();
      },
      (e) => {
        setError(message(e));
        return false;
      },
    );
  // Menü açıldığında sabitlenir: atama "son seçilenler"i değiştirince düğmeler kaymasın.
  const [quick] = useState(() => quickProjects(projects));
  const [more, setMore] = useState(false);
  const assign = (id: string | null) =>
    run(async () => {
      await undoable(api.setRangeProject(iso(start), iso(end), id, scope), projectMessage(projects, id));
      // Plan günlerinde atanan aralık Plan sütununa öneri olarak düşer (docs/gun-plani.md 3c).
      announceAssigned({ start, end, projectId: id });
    });
  const assignRef = useRef(assign);
  assignRef.current = assign;
  const canAssign = end > start;
  // 1–4 tuşları tek tıklık projeye atar (seçici ya da alan odaktayken değil).
  useEffect(() => {
    if (!canAssign || quick.length === 0) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey) return;
      if ((e.target as HTMLElement | null)?.closest("input, textarea, select")) return;
      const n = Number(e.key);
      if (!(n >= 1 && n <= quick.length)) return;
      // Uygulamanın 1/2/3 (Gün/Hafta/Ay) kısayollarından önce yakalanır.
      e.preventDefault();
      e.stopPropagation();
      rememberRecent(quick[n - 1].id);
      void assignRef.current(quick[n - 1].id);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [canAssign, quick]);

  return (
    <FloatingMenu x={selection.x} y={selection.y} label="Seçilen aralık" onClose={onClose}>
      <MenuHeader
        title={`${formatTime(new Date(selection.start))} – ${formatTime(new Date(selection.end))}`}
        sub={
          scoped
            ? `Yalnızca ${scoped.label} · ${formatDuration((selection.end - selection.start) / 1000)}`
            : formatDuration((selection.end - selection.start) / 1000)
        }
        onClose={onClose}
      />
      {future && <p className="text-xs text-muted-foreground">Bu aralık henüz gelmedi; kayıt eklenemez.</p>}
      {canAssign && quick.length > 0 && (
        <div className="grid gap-1" role="group" aria-label="Projeye ata">
          {quick.map((p, i) => (
            <button
              key={p.id}
              type="button"
              className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
              title={`Aralığın tamamını ${p.name} projesine ata (${i + 1})`}
              onClick={() => {
                rememberRecent(p.id);
                void assign(p.id);
              }}
            >
              <i className="size-2.5 shrink-0 rounded-full" style={{ background: tagColor(p) }} />
              <span className="truncate">{p.name}</span>
              <kbd className="ml-auto shrink-0 rounded border px-1 font-sans text-[10px] text-muted-foreground">
                {i + 1}
              </kbd>
            </button>
          ))}
        </div>
      )}
      {canAssign && (
        <ProjectAssign
          projects={projects}
          placeholder={quick.length > 0 ? "Başka proje…" : "Projeye ata…"}
          onChange={assign}
        />
      )}
      {canAssign && more && (
        <CategorySelect
          value={null}
          onChange={(id) =>
            run(() => undoable(api.setRangeCategory(iso(start), iso(end), id, scope), categoryMessage(categories, id)))
          }
          categories={categories}
          noneLabel="Kurallara göre"
          placeholder="İçindeki kayıtları kategoriye ata…"
          className="w-full"
          aria-label="Aralığın kategorisi"
        />
      )}
      {!future && (
        <div className="flex items-center justify-end gap-2">
          {/* Elle kayıt bir uygulamaya ait değildir: yalnızca takvimden seçilen aralıkta. */}
          {!scoped && (
            <Button
              size="sm"
              variant="outline"
              className="flex-1"
              onClick={() => {
                // Bitiş şimdiye kırpılmış haliyle: gelecek kaydedilemez.
                onAddEntry(start, end);
                onClose();
              }}
            >
              <PenLine /> Elle kayıt ekle
            </Button>
          )}
          {canAssign && !more && (
            <Button
              size="sm"
              variant="ghost"
              className="text-muted-foreground"
              title="Kategoriye ata"
              onClick={() => setMore(true)}
            >
              Daha fazla <ChevronDown />
            </Button>
          )}
          {end > start && (
            <Button
              size="icon-sm"
              variant="ghost"
              className="text-muted-foreground hover:text-destructive"
              onClick={() =>
                run(() =>
                  undoable(
                    api.deleteRange(iso(start), iso(end), scope),
                    scoped ? `${scoped.label} kayıtları silindi` : "Aralıktaki kayıtlar silindi",
                  ),
                )
              }
              aria-label={scoped ? `Aralıktaki ${scoped.label} kayıtlarını sil` : "Aralıktaki kayıtları sil"}
              title={
                scoped
                  ? `Aralıktaki ${scoped.label} kayıtlarını sil (geri alınabilir)`
                  : "Aralıktaki kayıtları sil (geri alınabilir)"
              }
            >
              <Trash2 />
            </Button>
          )}
        </div>
      )}
      {error && <p className="text-xs text-destructive selectable">{error}</p>}
    </FloatingMenu>
  );
}

/** Takvimde tıklanan toplantı ve menünün açılacağı nokta. */
export type MeetingSelection = { meeting: CalendarMeeting; x: number; y: number };

const IGNORE = "__yoksay__";

/**
 * Toplantı menüsü: toplantı serisini projeye ata (zaman çizelgesine o projeyle girer;
 * gelecekteki toplantılar da atanabilir). Toplantı sırasında bilgisayar kullanılmadığından
 * aralıkta çoğu zaman kayıt yoktur; geçmiş toplantı için elle kayıt eklemek de buradan.
 */
export function MeetingMenu({
  selection,
  projects,
  onAddEntry,
  onChanged,
  onClose,
}: {
  selection: MeetingSelection;
  projects: Tag[];
  onAddEntry: (start: number, end: number, label: string, projectId: string | null) => void;
  onChanged: () => void;
  onClose: () => void;
}) {
  const m = selection.meeting;
  const a = new Date(m.start);
  const b = new Date(m.end);
  const [value, setValue] = useState(m.projectId ?? (m.ignored ? IGNORE : ""));
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setValue(m.projectId ?? (m.ignored ? IGNORE : ""));
    setError(null);
  }, [m.uid, m.start, m.projectId, m.ignored]);
  const subject = m.subject || "(konusuz)";
  // Projesi belli olmayan toplantının önerisi (seçicide olan bir projeyse).
  const suggestion = value === "" && m.suggestion ? m.suggestion : null;
  const suggestedName = suggestion ? projects.find((p) => p.id === suggestion.projectId)?.name : undefined;

  // Cevap verilince menü hemen değişsin (iyimser); takvim yenilenince gerçeği gelir.
  const [attendance, setAttendance] = useState(m.attendance);
  useEffect(() => setAttendance(m.attendance), [m.attendance]);
  const [answering, setAnswering] = useState(false);
  // Projesiz toplantı çizelgeye girmez: "çizelgeye … girer" demesin; cevap yine verilebilir.
  const attendanceText = m.projectId ? attendanceLine(m, attendance) : null;
  // Katılım cevabı (`null`: geri al, Kum karar versin).
  function answer(attended: boolean | null) {
    if (!attendance || answering) return;
    const before = attendance;
    setError(null);
    setAnswering(true);
    setAttendance(
      attended === null
        ? { ...before, auto: true }
        : { ...before, auto: false, status: attended ? "attended" : "skipped" },
    );
    api
      .answerMeeting(before.key, attended)
      .then(
        () => {
          if (attended === true) announceMeetingAttended(`${m.uid}@${m.start}`);
          toast(
            attended === null
              ? "Cevap geri alındı: Kum görüşmeye bakıp karar verecek"
              : attended
                ? m.projectId
                  ? "Katıldın: toplantı zaman çizelgesine girer"
                  : "Katıldın olarak işaretlendi"
                : "Katılmadın: toplantı zaman çizelgesine girmez",
            { tone: "success" },
          );
          onChanged();
        },
        (e) => {
          setAttendance(before);
          setError(message(e));
        },
      )
      .finally(() => setAnswering(false));
  }

  function assign(v: string) {
    const before = value;
    setValue(v);
    setError(null);
    api.assignMeeting(m.uid, v === IGNORE ? null : v).then(onChanged, (e) => {
      setValue(before);
      setError(message(e));
    });
  }

  return (
    <FloatingMenu x={selection.x} y={selection.y} label="Toplantı" onClose={onClose}>
      <MenuHeader
        title={<span className="line-clamp-2 break-words">{subject}</span>}
        sub={`${formatTime(a)} – ${formatTime(b)} · ${formatDuration((+b - +a) / 1000)}`}
        onClose={onClose}
      />
      {m.agenda && (
        <p
          className="line-clamp-6 text-[11px] whitespace-pre-line break-words text-muted-foreground selectable"
          title={m.agenda}
        >
          {m.agenda}
        </p>
      )}
      {projects.length === 0 ? (
        <p className="text-[11px] text-muted-foreground">
          Projeye atamak için önce kenar çubuğundaki Projeler sayfasından bir proje ekle.
        </p>
      ) : (
        <div className="space-y-1">
          <span className="block text-[11px] text-muted-foreground">Proje</span>
          {suggestion && suggestedName && (
            <button
              type="button"
              className="flex w-full items-center gap-1.5 rounded-md border border-dashed px-2 py-1 text-left text-xs hover:border-solid hover:bg-accent"
              title={`Öneri: ${suggestion.reason}`}
              onClick={() => assign(suggestion.projectId)}
            >
              <span className="truncate">→ {suggestedName}</span>
              <span className="ml-auto shrink-0 truncate text-[11px] text-muted-foreground">{suggestion.reason}</span>
            </button>
          )}
          <ProjectSelect
            value={value}
            projects={projects}
            placeholder={value === "" ? "Projeye ata…" : null}
            extra={[{ value: IGNORE, label: "Zaman çizelgesine alma" }]}
            className="w-full"
            aria-label="Toplantının projesi"
            onChange={assign}
          />
          <span className="block text-[11px] text-muted-foreground">
            Serinin tüm tekrarlarına uygulanır; zaman çizelgesine bu projeyle girer.
          </span>
        </div>
      )}
      {attendance && +a < Date.now() && (
        <div className="space-y-1">
          {attendanceText && (
            <p
              className={cn(
                "text-[11px]",
                isSkipped(attendance) ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground",
              )}
            >
              {attendanceText}
            </p>
          )}
          <div className="flex gap-1">
            {[true, false].map((attended) => {
              const picked = !attendance.auto && isSkipped(attendance) !== attended;
              return (
                <Button
                  key={String(attended)}
                  size="sm"
                  variant={picked ? "secondary" : "outline"}
                  className="flex-1"
                  aria-pressed={picked}
                  disabled={answering}
                  onClick={() => answer(attended)}
                >
                  {attended ? <Check /> : <X />} {attended ? "Katıldım" : "Katılmadım"}
                </Button>
              );
            })}
          </div>
          {!attendance.auto && (
            <Button
              size="sm"
              variant="ghost"
              className="w-full"
              title="Kum görüşmeye bakıp karar versin"
              disabled={answering}
              onClick={() => answer(null)}
            >
              <Undo2 /> Cevabı geri al
            </Button>
          )}
        </div>
      )}
      {+a < Date.now() && (
        <Button
          size="sm"
          variant="outline"
          className="w-full"
          onClick={() => {
            const project = value === IGNORE ? null : value || (suggestedName && suggestion?.projectId) || null;
            onAddEntry(+a, Math.min(+b, Date.now()), m.subject, project);
            onClose();
          }}
        >
          <PenLine /> Toplantıyı elle kayıt olarak ekle
        </Button>
      )}
      {error && <p className="text-xs text-destructive selectable">{error}</p>}
    </FloatingMenu>
  );
}

/** Blok kartının altı: bloğu zaman çizelgesine gönder ya da çıkar, kategoriye ata ya da sil. */
export function BlockActions({
  start,
  end,
  categoryId,
  projectId,
  sent,
  categories,
  projects,
  onChanged,
}: {
  start: string;
  end: string;
  categoryId: string | null;
  projectId: string | null;
  /** Projesi bir zaman çizelgesine bağlıysa blok oraya gönderildi mi (`WorkBlock.sent`). */
  sent?: boolean;
  categories: Tag[];
  projects: Tag[];
  onChanged: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = (f: () => Promise<unknown>) =>
    f().then(onChanged, (e) => {
      setError(message(e));
      return false;
    });
  const sheet = (f: typeof sendBlock) => {
    setBusy(true);
    setError(null);
    f({ start, end, projectId }, onChanged)
      .catch((e) => setError(message(e)))
      .finally(() => setBusy(false));
  };

  return (
    <div className="space-y-2 border-t pt-3">
      {sent === false && (
        <Button size="sm" className="w-full" disabled={busy} onClick={() => sheet(sendBlock)}>
          <Send />
          Zaman çizelgesine gönder
        </Button>
      )}
      {sent === true && (
        <div className="flex items-center gap-2 text-xs">
          <CircleCheck className="size-3.5 shrink-0 text-success" aria-hidden />
          <span className="flex-1">Zaman çizelgesinde</span>
          <Button
            size="sm"
            variant="ghost"
            className="h-6 px-2 text-muted-foreground"
            disabled={busy}
            onClick={() => sheet(removeBlock)}
            title="Bloğu zaman çizelgesinden çıkar (dosyaya gönderilmiş satırlar kalır)"
          >
            Çizelgeden çıkar
          </Button>
        </div>
      )}
      <ProjectAssign
        value={projectId}
        projects={projects}
        onChange={(id) => run(() => undoable(api.setBlockProject(start, end, id), projectMessage(projects, id)))}
      />
      <div className="flex items-center gap-2">
        <CategorySelect
          value={categoryId}
          onChange={(id) => run(() => undoable(api.setRangeCategory(start, end, id), categoryMessage(categories, id)))}
          categories={categories}
          noneLabel="Kurallara göre"
          className="min-w-0 flex-1"
          aria-label="Bloğun kategorisi"
        />
        <Button
          size="icon-sm"
          variant="ghost"
          className="text-muted-foreground hover:text-destructive"
          onClick={() => run(() => undoable(api.deleteRange(start, end), "Blok silindi"))}
          aria-label="Bloğu sil"
          title="Bloğu sil (geri alınabilir)"
        >
          <Trash2 />
        </Button>
      </div>
      {error && <p className="text-[11px] text-destructive selectable">{error}</p>}
    </div>
  );
}

/** "Kayıt ekle": bilgisayar dışında geçen süreyi (toplantı, okuma) elle ekler. */
/** Takvimdeki boş alana tıklanınca formu o aralıkla açma isteği. */
export type EntryDraft = {
  date: string;
  from: string;
  to: string;
  seq: number;
  label?: string;
  project?: string | null;
};

export function ManualEntry({
  day,
  categories,
  projects,
  onChanged,
  draft,
  onClose,
  disabled,
}: {
  /** Varsayılan tarih (YYYY-MM-DD). */
  day: string;
  categories: Tag[];
  projects: Tag[];
  onChanged: () => void;
  draft?: EntryDraft | null;
  /** Form kapanınca (takvimdeki önizlemeyi kaldırmak için). */
  onClose?: () => void;
  /** Düğme yerinde kalır ama basılamaz (ör. ay görünümü). */
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [label, setLabel] = useState("");
  const [date, setDate] = useState(day);
  const [from, setFrom] = useState("09:00");
  const [to, setTo] = useState("10:00");
  const [category, setCategory] = useState<string | null>(null);
  const [project, setProject] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!draft) return;
    setDate(draft.date);
    setFrom(draft.from);
    setTo(draft.to);
    // Önceki taslağın (ör. toplantı) adı ve projesi boş alana tıklanınca taşınmasın.
    setLabel(draft.label ?? "");
    setProject(draft.project ?? null);
    setCategory(null);
    setError(null);
    setOpen(true);
  }, [draft]);

  function at(time: string) {
    const [h, m] = time.split(":").map(Number);
    const d = parseIsoDate(date);
    d.setHours(h, m, 0, 0);
    return d;
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const start = at(from);
    const end = at(to);
    if (+end <= +start) return setError("Bitiş başlangıçtan sonra olmalı.");
    if (+end > Date.now()) return setError("Henüz gelmemiş bir zaman için kayıt eklenemez.");
    try {
      await undoable(
        api.addManualEntry(label, start.toISOString(), end.toISOString(), category, project),
        `“${label.trim()}” eklendi`,
      );
      setOpen(false);
      onClose?.();
      setLabel("");
      setCategory(null);
      setProject(null);
      setError(null);
      onChanged();
    } catch (err) {
      setError(message(err));
    }
  }

  return (
    <Popover
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (!o) onClose?.();
        if (o) {
          setDate(day);
          setError(null);
        }
      }}
    >
      <PopoverTrigger asChild>
        <Button variant="ghost" size="sm" className="h-6 gap-1 px-2 text-xs text-muted-foreground" disabled={disabled}>
          <Plus className="size-3.5" /> Kayıt ekle
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[22rem]">
        <form className="space-y-3" onSubmit={save}>
          <div>
            <p className="text-[13px] font-semibold">Elle kayıt</p>
            <p className="text-xs text-muted-foreground">Toplantı, okuma gibi bilgisayar dışında geçen süre.</p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="manual-label">Ne yaptın?</Label>
            <Input
              id="manual-label"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="örn. Müşteri toplantısı"
              autoFocus
            />
          </div>
          <div className="grid grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1fr)] gap-2">
            <div className="space-y-1.5">
              <Label htmlFor="manual-date">Tarih</Label>
              <Input
                id="manual-date"
                type="date"
                value={date}
                max={isoDate(new Date())}
                onChange={(e) => setDate(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="manual-from">Başlangıç</Label>
              <Input
                id="manual-from"
                type="time"

                value={from}
                onChange={(e) => setFrom(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="manual-to">Bitiş</Label>
              <Input
                id="manual-to"
                type="time"

                value={to}
                onChange={(e) => setTo(e.target.value)}
              />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label>Kategori</Label>
            <CategorySelect
              value={category}
              onChange={setCategory}
              categories={categories}
              noneLabel="Kategorisiz"
              className="w-full"
              aria-label="Kategori"
            />
          </div>
          {projects.length > 0 && (
            <div className="space-y-1.5">
              <Label>Proje</Label>
              <ProjectSelect
                value={project ?? ""}
                onChange={(v) => setProject(v || null)}
                projects={projects}
                placeholder="Atanmamış"
                extra={[{ value: "", label: "Atanmamış" }]}
                className="w-full"
                aria-label="Proje"
              />
            </div>
          )}
          {error && <p className="text-xs text-destructive selectable">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                // Elle kapatmada Radix `onOpenChange` çağırmaz; önizleme de temizlensin.
                setOpen(false);
                onClose?.();
              }}
            >
              Vazgeç
            </Button>
            <Button type="submit" size="sm" disabled={!label.trim()}>
              Ekle
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}
