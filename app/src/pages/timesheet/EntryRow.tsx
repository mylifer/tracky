import { useEffect, useRef, useState } from "react";
import { Check, Trash2, TriangleAlert } from "lucide-react";
import { api, type EntryKind, type EntryView, type Tag } from "../../api";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../components/ui/select";
import { tagColor } from "../../lib/tags";
import { cn } from "../../lib/utils";
import { toast } from "../../lib/feedback";
import { isStale } from "../../lib/timesheet";
import { KINDS, ROW_GRID, EDITABLE, actual, type Run } from "./shared";
import { dismissRows, refreshRows } from "./actions";
import { type PatchFile, type FileState, fileWords } from "./fileRows";

export function EntryRow({
  entry,
  divisions,
  parties,
  quickDetails = [],
  projects,
  run,
  runFile,
  patchFile,
  reloadFile,
  file,
  sheets,
  sheetId,
  selected,
  onSelect,
}: {
  entry: EntryView;
  /** Çizelgenin birimleri (satırın birimi bunlardan seçilir). */
  divisions: string[];
  /** Dosyadan gelen taraf seçenekleri (açılır liste). */
  parties: string[];
  /** Son kullanılan hızlı açıklama çipleri. */
  quickDetails?: string[];
  projects: Tag[];
  run: Run;
  runFile: Run;
  patchFile: PatchFile;
  reloadFile: () => void;
  file: FileState;
  /** Çizelge Google Sheets'e bağlı (değilse Excel). */
  sheets: boolean;
  sheetId: string;
  selected: boolean;
  onSelect: (on: boolean) => void;
}) {
  // Aktarılmış satır dosyadaki satırı bulunduysa düzenlenir; değişiklik dosyaya da yazılır.
  const fileRow = entry.exported && entry.id && file.kind === "ready" ? file.rowOf.get(entry.id) : undefined;
  const lost = entry.exported && !!entry.id && file.kind === "ready" && file.missing.has(entry.id);
  const editable = !entry.exported || fileRow !== undefined;
  const w = fileWords(sheets);
  const fmtHours = (h: number) => String(Number(h.toFixed(2)));
  const [draft, setDraft] = useState(entry);
  const [hoursText, setHoursText] = useState(() => fmtHours(entry.hours));
  const hoursFocused = useRef(false);
  const [detailsFocused, setDetailsFocused] = useState(false);
  // Her yeniden yüklemede satırlar yeni nesne olarak gelir; yalnızca içerik değişince taslak
  // yenilenir ve henüz kaydedilmemiş yazılanlar yeni içeriğin üzerinde kalır (başka satırın
  // kaydı ya da takvim yenilemesi yazılanı silmesin).
  const base = useRef(entry);
  const entryJson = JSON.stringify(entry);
  useEffect(() => {
    const prev = base.current;
    const next: EntryView = JSON.parse(entryJson);
    base.current = next;
    setDraft((d) => {
      const out = { ...next };
      for (const k of EDITABLE) if (d[k] !== prev[k]) Object.assign(out, { [k]: d[k] });
      return out;
    });
    if (!hoursFocused.current && next.hours !== prev.hours) setHoursText(fmtHours(next.hours));
  }, [entryJson]);
  // Canlı satır ilk düzenlemede kaydedilir (aralıklarıyla); sonra kimliğiyle güncellenir.
  // Aktarılmış satır önce dosyadaki satırına, sonra Kum'a yazılır. Hata olursa taslak geri döner.
  const save = (next: EntryView) => {
    const exec = async () => {
      try {
        await api.saveTimesheetEntry(entry.id, next, entry.exported ? fileRow : undefined);
      } catch (e) {
        setDraft(base.current);
        setHoursText(fmtHours(base.current.hours));
        throw e;
      }
    };
    return entry.exported ? runFile(exec)() : run(exec)();
  };
  const commit = () => {
    const parsedHours = Number(hoursText.trim().replace(",", "."));
    const validHours = Number.isFinite(parsedHours) && parsedHours > 0;
    const hours = validHours ? Math.round(parsedHours * 100) / 100 : entry.hours;
    const next = { ...draft, hours, details: draft.details.trim(), party: draft.party.trim() };
    // Dosyadaki satırın açıklaması boşaltılmaz.
    if (entry.exported && !next.details) {
      setHoursText(fmtHours(entry.hours));
      return setDraft({ ...draft, details: entry.details, hours: entry.hours });
    }
    // Boş ya da sıfır/eksi süre kaydedilmez (dosyaya da 0 yazılırdı): eski süre geri gelir.
    if (!validHours) {
      setHoursText(fmtHours(entry.hours));
      return setDraft({ ...next, hours: entry.hours });
    }
    setHoursText(fmtHours(hours));
    if (hours !== draft.hours) setDraft(next);
    if (EDITABLE.some((k) => next[k] !== entry[k])) save(next);
  };
  // Aktarılmış satır dosyadan da silinir; geri alınınca satır geri gelir ve yeniden gönderilir.
  const remove = () => {
    if (!entry.exported || !entry.id) return run(() => dismissRows([entry]))();
    const id = entry.id;
    return runFile(async () => {
      await api.dismissTimesheetEntry(id, entry, fileRow);
      patchFile((rows) => rows.filter((r) => r.entryId !== id));
      toast(lost ? "Satır Kum'dan silindi" : `Satır ${w.from} da silindi`, {
        action: {
          label: "Geri al",
          run: () =>
            runFile(async () => {
              await api.undismissTimesheetEntries([id]);
              if (!lost) await api.exportTimesheet(sheetId, [{ id, entry }]);
              toast(lost ? "Satır geri alındı" : `Satır ${w.to} geri eklendi`, { tone: "success" });
              reloadFile();
            })(),
        },
      });
    })();
  };
  const project = projects.find((p) => p.id === entry.projectId);
  const options =
    divisions.some((d) => d === draft.division) || !draft.division ? divisions : [...divisions, draft.division];
  const partyOptions = parties.some((p) => p === draft.party) || !draft.party ? parties : [...parties, draft.party];
  const cell = "h-7 px-1.5 text-xs";
  // Açıklaması boş satır gönderilemez: hafifçe vurgulanır.
  const missing = !entry.exported && !draft.details.trim();
  const stale = isStale(entry);
  const sentTitle =
    fileRow !== undefined
      ? `Gönderildi: ${w.of} ${fileRow}. satırı. Değişiklikler oraya da yazılır.`
      : lost
        ? `Gönderildi, ama ${w.in} bulunamadı (orada silinmiş ya da başlangıcı değiştirilmiş olabilir).`
        : file.kind === "loading"
          ? `Gönderildi; ${w.inAdj} satırı aranıyor…`
          : "Gönderildi";

  return (
    <li className={cn(stale && "bg-amber-500/5")}>
      <div className={cn("grid items-center gap-2 px-4 py-1", ROW_GRID, !editable && "text-muted-foreground")}>
        {!entry.exported ? (
          <SelectBox checked={selected} onChange={onSelect} label="Satırı seç" />
        ) : lost ? (
          <TriangleAlert className="size-3.5 text-amber-600 dark:text-amber-400" aria-label={sentTitle}>
            <title>{sentTitle}</title>
          </TriangleAlert>
        ) : (
          <Check className="size-3.5 text-success" aria-label={sentTitle}>
            <title>{sentTitle}</title>
          </Check>
        )}
        <Input
          type="time"
          className={cell}
          disabled={!editable}
          value={draft.start.slice(0, 5)}
          onChange={(e) => {
            if (!e.target.value) return;
            setDraft({ ...draft, start: `${e.target.value}:00` });
          }}
          onBlur={commit}
          aria-label="Başlangıç"
        />
        <div className="flex items-center gap-1.5">
          <Input
            type="number"
            step="0.25"
            min="0.25"
            className={cn(cell, "w-16 tabular")}
            disabled={!editable}
            value={hoursText}
            onFocus={() => {
              hoursFocused.current = true;
            }}
            onChange={(e) => {
              const raw = e.target.value;
              setHoursText(raw);
              const v = Number(raw.trim().replace(",", "."));
              if (Number.isFinite(v) && v > 0) setDraft((d) => ({ ...d, hours: v }));
            }}
            onBlur={() => {
              hoursFocused.current = false;
              commit();
            }}
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
            aria-label="Saat"
          />
          {draft.actualHours != null && (
            <span
              className="truncate text-[11px] text-muted-foreground tabular"
              title="Takip edilen gerçek süre; saat çeyreğe yuvarlanır"
            >
              {actual(draft.actualHours)}
            </span>
          )}
        </div>
        <Select
          value={draft.kind}
          disabled={!editable}
          onValueChange={(v) => {
            const next = { ...draft, kind: v as EntryKind };
            setDraft(next);
            save(next);
          }}
        >
          <SelectTrigger size="sm" className="h-7 w-full text-xs" aria-label="Tür">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {KINDS.map((k) => (
              <SelectItem key={k} value={k}>
                {k}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Input
          className={cn(cell, missing && "border-amber-500/50 bg-amber-500/5")}
          data-empty={missing || undefined}
          title={missing ? "Açıklama boş: bu satır gönderilemez" : undefined}
          disabled={!editable}
          autoComplete="off"
          value={draft.details}
          placeholder={editable ? (draft.kind === "Working" ? "Ne yaptın?" : "Toplantı konusu?") : ""}
          onChange={(e) => setDraft({ ...draft, details: e.target.value })}
          onFocus={() => setDetailsFocused(true)}
          onBlur={() => {
            setDetailsFocused(false);
            commit();
          }}
          onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
          aria-label="Açıklama"
        />
        {partyOptions.length > 0 ? (
          <Select
            value={draft.party}
            disabled={!editable}
            onValueChange={(party) => {
              const next = { ...draft, party };
              setDraft(next);
              save(next);
            }}
          >
            <SelectTrigger size="sm" className="h-7 w-full min-w-0 text-xs" aria-label="Taraf">
              <SelectValue placeholder="Taraf seç" />
            </SelectTrigger>
            <SelectContent>
              {partyOptions.map((p) => (
                <SelectItem key={p} value={p}>
                  {p}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <Input
            className={cell}
            disabled={!editable}
            list="timesheet-parties"
            value={draft.party}
            onChange={(e) => setDraft({ ...draft, party: e.target.value })}
            onBlur={commit}
            aria-label="Taraf"
          />
        )}
        <Select
          value={draft.division}
          disabled={!editable}
          onValueChange={(division) => {
            const next = { ...draft, division };
            setDraft(next);
            save(next);
          }}
        >
          <SelectTrigger
            size="sm"
            className="h-7 w-full min-w-0 text-xs"
            aria-label="Birim"
            title={project ? `Proje: ${project.name}` : undefined}
          >
            <i className="size-2 shrink-0 rounded-full" style={{ background: tagColor(project) }} />
            <SelectValue placeholder="Birim seç" />
          </SelectTrigger>
          <SelectContent>
            {options.map((d) => (
              <SelectItem key={d} value={d}>
                {d}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {editable || lost ? (
          <Button
            size="icon-sm"
            variant="ghost"
            className="size-7 text-muted-foreground hover:text-destructive"
            aria-label={lost ? "Satırı Kum'dan sil" : entry.exported ? `Satırı ${w.from} da sil` : "Satırı sil"}
            title={
              lost
                ? "Satırı Kum'dan sil (dosyada zaten bulunamadı)"
                : entry.exported
                  ? `Sil: satır ${w.from} da silinir; bildirimden geri alınır`
                  : "Sil; bildirimden geri alınır"
            }
            onClick={remove}
          >
            <Trash2 />
          </Button>
        ) : (
          <span />
        )}
      </div>
      {editable &&
        (detailsFocused || missing) &&
        quickDetails.length > 0 &&
        (() => {
          const q = draft.details.trim().toLocaleLowerCase("tr");
          const chips = quickDetails
            .filter((d) => {
              const low = d.trim().toLocaleLowerCase("tr");
              return low && low !== q && (!q || low.includes(q));
            })
            .slice(0, 5);
          if (chips.length === 0) return null;
          return (
            <div className="flex flex-wrap items-center gap-1 px-4 pb-1.5 pl-[42px]">
              <span className="text-[10px] text-muted-foreground/80">Hızlı:</span>
              {chips.map((text) => (
                <button
                  key={text}
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    const next = { ...draft, details: text };
                    setDraft(next);
                    save(next);
                    setDetailsFocused(false);
                  }}
                  className="max-w-52 truncate rounded-full border border-border/70 bg-muted/50 px-2 py-0.5 text-[10.5px] text-foreground/85 transition-colors hover:border-primary/50 hover:bg-primary/10 hover:text-foreground"
                  title={`Açıklamayı doldur: ${text}`}
                >
                  {text}
                </button>
              ))}
            </div>
          );
        })()}
      {stale && entry.id && (
        <div className="flex flex-wrap items-center gap-1.5 px-4 pb-1.5 pl-[42px] text-[11px] text-amber-700 dark:text-amber-400">
          <TriangleAlert className="size-3" />
          {entry.stale! > 0
            ? `Takipte değişti: işin bir kısmı raporda başka projeye alınmış, projede ${actual(entry.stale!)} kaldı.`
            : "Takipte değişti: bu satırın işi raporda başka projeye alınmış."}
          {entry.exported && ` Güncellenince ${w.inAdj} satırı da değişir.`}
          <button
            className="rounded font-medium underline underline-offset-2 hover:text-foreground disabled:opacity-50"
            disabled={entry.exported && fileRow === undefined && !(lost && entry.stale === 0)}
            onClick={
              entry.exported
                ? runFile(async () => {
                    const id = entry.id!;
                    // İşi kalmayan satır dosyadan da kaldırılır.
                    if ((await api.refreshTimesheetEntries([id])) > 0)
                      patchFile((rows) => rows.filter((r) => r.entryId !== id));
                    toast("Satır güncellendi", { tone: "success" });
                  })
                : run(() => refreshRows([entry.id!]))
            }
          >
            {entry.stale! > 0 ? "Güncelle" : "Kaldır"}
          </button>
        </div>
      )}
    </li>
  );
}

/** Satır seçim kutusu (yarı seçili hali de olur). */
export function SelectBox({
  checked,
  indeterminate = false,
  onChange,
  label,
}: {
  checked: boolean;
  indeterminate?: boolean;
  onChange: (on: boolean) => void;
  label: string;
}) {
  return (
    <input
      type="checkbox"
      className="size-3.5 cursor-pointer accent-primary"
      checked={checked}
      ref={(el) => {
        if (el) el.indeterminate = indeterminate;
      }}
      onChange={(e) => onChange(e.target.checked)}
      aria-label={label}
    />
  );
}
