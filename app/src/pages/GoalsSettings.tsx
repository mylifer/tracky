import { useCallback, useEffect, useState } from "react";
import { Plus, X } from "lucide-react";
import { api, type FocusGuard, type Goals, type Tag } from "../api";
import { CategorySelect } from "../components/CategorySelect";
import { ErrorText, SettingRow, SettingsGroup, ToggleRow } from "../components/settings";
import { Input } from "../components/ui/input";
import { Button } from "../components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../components/ui/select";
import { activeProjects, tagColor } from "../lib/tags";
import { friendlyError, notifyChanged, useChanged } from "../lib/feedback";

const BREAK_OPTIONS = [30, 45, 50, 60, 75, 90, 120];
const DEFAULT_BREAK = 60;
const LIMIT_OPTIONS = [15, 30, 45, 60, 90, 120, 180, 240];
/** Proje hedefi seçenekleri (saat/hafta). */
const PROJECT_GOAL_HOURS = [2, 5, 10, 15, 20, 25, 30, 40];
/** Gün sonu özeti saatleri (16:00–23:00). */
const SUMMARY_OPTIONS = Array.from({ length: 8 }, (_, i) => (16 + i) * 60);
const DEFAULT_SUMMARY = 18 * 60;
/** Cuma aktarım hatırlatması saatleri (12:00–20:00). */
const EXPORT_REMINDER_OPTIONS = Array.from({ length: 9 }, (_, i) => (12 + i) * 60);
const DEFAULT_EXPORT_REMINDER = 17 * 60;

function minutesLabel(m: number) {
  return m < 60 ? `${m} dk` : m % 60 === 0 ? `${m / 60} sa` : `${Math.floor(m / 60)} sa ${m % 60} dk`;
}

const clock = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

export default function GoalsSettings() {
  const [goals, setGoals] = useState<Goals | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hours, setHours] = useState("");
  const [categories, setCategories] = useState<Tag[]>([]);
  const [projects, setProjects] = useState<Tag[]>([]);

  const load = useCallback(() => {
    api.goals().then(
      (g) => {
        setGoals(g);
        setHours(String(g.dailyHours));
      },
      (e) => setError(friendlyError(e)),
    );
    api.taxonomy().then(
      (t) => {
        setCategories(t.tags.filter((x) => x.kind === "category"));
        setProjects(t.tags.filter((x) => x.kind === "project"));
      },
      (e) => setError(friendlyError(e)),
    );
  }, []);
  useEffect(load, [load]);
  useChanged(load);

  if (!goals) return <ErrorText>{error}</ErrorText>;

  function save(next: Goals) {
    // Kaydedilemezse ekranda kaydedilmemiş değer kalmasın: kayıtlı hal yeniden okunur (önceki
    // değere dönmek arada başarıyla kaydedilen sonraki değişikliği ekrandan silerdi).
    setGoals(next);
    setError(null);
    api.saveGoals(next).then(
      () => notifyChanged(),
      (e) => {
        setError(friendlyError(e));
        api.goals().then(
          (g) => {
            setGoals(g);
            setHours(String(g.dailyHours));
          },
          () => {},
        );
      },
    );
  }

  const breakOn = goals.breakAfterMinutes !== null;
  const summaryOn = goals.daySummaryAt !== null;
  const reminderOn = goals.exportReminderAt !== null;

  return (
    <SettingsGroup id="hedefler" title="Hedefler ve hatırlatıcılar">
      <SettingRow label="Günlük çalışma hedefi" hint="Özetteki hedef yüzdesi buna göre hesaplanır.">
        <Input
          type="number"
          min={1}
          max={16}
          step={0.5}
          aria-label="Günlük çalışma hedefi (saat)"
          className="h-7 w-16 text-right tabular"
          value={hours}
          onChange={(e) => setHours(e.target.value)}
          onBlur={() => {
            // Yazarken değil, alandan çıkınca kaydet; geçersizse eski değere dön.
            const v = Number(hours.replace(",", "."));
            if (v >= 0.5 && v <= 16) {
              if (v !== goals.dailyHours) save({ ...goals, dailyHours: v });
            } else setHours(String(goals.dailyHours));
          }}
          onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
        />
        <span className="text-xs text-muted-foreground">saat</span>
      </SettingRow>
      <ToggleRow
        label="Hedefe ulaşınca bildir"
        hint="Günün çalışma hedefi dolduğunda bir bildirim gösterilir."
        checked={goals.notifyGoal}
        onChange={(v) => save({ ...goals, notifyGoal: v })}
      />
      <ToggleRow
        label="Mola hatırlatıcı"
        hint="Uzun süre ara vermeden çalışınca mola vermeni hatırlatır. 5 dakikalık bir ara sayacı sıfırlar."
        checked={breakOn}
        onChange={(v) => save({ ...goals, breakAfterMinutes: v ? DEFAULT_BREAK : null })}
      />
      {breakOn && (
        <SettingRow sub label="Hatırlatma aralığı" hint="Bu kadar kesintisiz çalışınca, sonra da aynı aralıklarla.">
          <Select
            value={String(goals.breakAfterMinutes ?? DEFAULT_BREAK)}
            onValueChange={(v) => save({ ...goals, breakAfterMinutes: Number(v) })}
          >
            <SelectTrigger size="sm" className="w-32" aria-label="Hatırlatma aralığı">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end">
              {BREAK_OPTIONS.map((m) => (
                <SelectItem key={m} value={String(m)}>
                  {m} dakika
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>
      )}
      <ToggleRow
        label="Gün sonu özeti"
        hint="Akşam günün çalışma süresini ve hedefe göre durumunu bildirir."
        checked={summaryOn}
        onChange={(v) => save({ ...goals, daySummaryAt: v ? DEFAULT_SUMMARY : null })}
      />
      {summaryOn && (
        <SettingRow sub label="Özet saati" hint="O gün en az 15 dakika çalışıldıysa, günde bir kez.">
          <Select
            value={String(goals.daySummaryAt ?? DEFAULT_SUMMARY)}
            onValueChange={(v) => save({ ...goals, daySummaryAt: Number(v) })}
          >
            <SelectTrigger size="sm" className="w-32" aria-label="Özet saati">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end">
              {SUMMARY_OPTIONS.map((m) => (
                <SelectItem key={m} value={String(m)}>
                  {clock(m)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>
      )}
      <ToggleRow
        label="Haftalık özet"
        hint="Yeni haftada ilk çalışmaya başlayınca geçen haftanın süresini, değişimini ve en yoğun gününü bildirir."
        checked={goals.weeklySummary}
        onChange={(v) => save({ ...goals, weeklySummary: v })}
      />
      <ToggleRow
        label="Zaman çizelgesi hatırlatması"
        hint="Cuma günü, bu hafta zaman çizelgesine aktarılmamış iş varsa hangi günler olduğunu bildirir. Cuma bilgisayar kapalıysa hafta sonu ilk açılışta."
        checked={reminderOn}
        onChange={(v) => save({ ...goals, exportReminderAt: v ? DEFAULT_EXPORT_REMINDER : null })}
      />
      {reminderOn && (
        <SettingRow sub label="Hatırlatma saati" hint="Cuma, haftada bir kez.">
          <Select
            value={String(goals.exportReminderAt ?? DEFAULT_EXPORT_REMINDER)}
            onValueChange={(v) => save({ ...goals, exportReminderAt: Number(v) })}
          >
            <SelectTrigger size="sm" className="w-32" aria-label="Hatırlatma saati">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end">
              {EXPORT_REMINDER_OPTIONS.map((m) => (
                <SelectItem key={m} value={String(m)}>
                  {clock(m)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>
      )}
      <LimitsBlock goals={goals} categories={categories} onChange={save} />
      <ProjectGoalsBlock goals={goals} projects={projects} onChange={save} />
      <FocusGuardBlock goals={goals} onChange={save} />
      {error && (
        <div className="px-4 py-2">
          <ErrorText>{error}</ErrorText>
        </div>
      )}
    </SettingsGroup>
  );
}

/** Kategori limitleri: her satırda kategori, günlük süre ve kaldırma. */
function LimitsBlock({
  goals,
  categories,
  onChange,
}: {
  goals: Goals;
  categories: Tag[];
  onChange: (g: Goals) => void;
}) {
  const limits = goals.limits.filter((l) => categories.some((c) => c.id === l.categoryId));
  const free = categories.filter((c) => !limits.some((l) => l.categoryId === c.id));
  const set = (next: Goals["limits"]) => onChange({ ...goals, limits: next });

  return (
    <div className="space-y-2.5 px-4 py-3">
      <div>
        <div className="text-[13px]">Kategori limitleri</div>
        <p className="text-xs text-muted-foreground">
          Bir kategoride günlük sınırın %80'ine gelince ve sınır dolunca bildirim gösterilir.
        </p>
      </div>
      {limits.length > 0 && (
        <ul className="space-y-1.5">
          {limits.map((l) => {
            const tag = categories.find((c) => c.id === l.categoryId);
            return (
              <li key={l.categoryId} className="flex items-center gap-2">
                <i className="size-2 shrink-0 rounded-full" style={{ background: tagColor(tag) }} />
                <span className="min-w-0 flex-1 truncate">{tag?.name}</span>
                <span className="text-xs text-muted-foreground">günde en çok</span>
                <Select
                  value={String(l.minutes)}
                  onValueChange={(v) =>
                    set(limits.map((x) => (x.categoryId === l.categoryId ? { ...x, minutes: Number(v) } : x)))
                  }
                >
                  <SelectTrigger size="sm" className="w-28" aria-label={`${tag?.name} limiti`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent align="end">
                    {LIMIT_OPTIONS.map((m) => (
                      <SelectItem key={m} value={String(m)}>
                        {minutesLabel(m)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground"
                  onClick={() => set(limits.filter((x) => x.categoryId !== l.categoryId))}
                  aria-label="Limiti kaldır"
                >
                  <X className="size-3.5" />
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      {free.length > 0 && (
        <CategorySelect
          value={null}
          onChange={(id) => id && set([...limits, { categoryId: id, minutes: 60 }])}
          categories={free}
          placeholder="Limit ekle…"
          icon={<Plus className="size-3.5" />}
          className="w-56"
        />
      )}
    </div>
  );
}

/** Proje hedefleri: her satırda proje, haftalık saat ve kaldırma. */
function ProjectGoalsBlock({
  goals,
  projects,
  onChange,
}: {
  goals: Goals;
  projects: Tag[];
  onChange: (g: Goals) => void;
}) {
  const rows = goals.projectGoals.filter((g) => projects.some((p) => p.id === g.projectId));
  // Arşivdeki projelerin hedefi listede kalır (bildirilmez), yeni hedef yalnızca etkinlere.
  const free = activeProjects(projects).filter((p) => !rows.some((g) => g.projectId === p.id));
  const set = (next: Goals["projectGoals"]) => onChange({ ...goals, projectGoals: next });

  return (
    <div className="space-y-2.5 px-4 py-3">
      <div>
        <div className="text-[13px]">Proje hedefleri</div>
        <p className="text-xs text-muted-foreground">
          {projects.length === 0
            ? "Önce Kategoriler sayfasından bir proje ekle."
            : "Hafta içinde hedef dolunca bildirim gösterilir; ilerleme Eğilimler ve hafta özetinde görünür."}
        </p>
      </div>
      {rows.length > 0 && (
        <ul className="space-y-1.5">
          {rows.map((g) => {
            const tag = projects.find((p) => p.id === g.projectId);
            return (
              <li key={g.projectId} className="flex items-center gap-2">
                <i className="size-2 shrink-0 rounded-full" style={{ background: tagColor(tag) }} />
                <span className="min-w-0 flex-1 truncate">
                  {tag?.name}
                  {tag?.archived && <span className="text-xs text-muted-foreground"> (arşivde, bildirilmez)</span>}
                </span>
                <span className="text-xs text-muted-foreground">haftada</span>
                <Select
                  value={String(g.minutes)}
                  onValueChange={(v) =>
                    set(rows.map((x) => (x.projectId === g.projectId ? { ...x, minutes: Number(v) } : x)))
                  }
                >
                  <SelectTrigger size="sm" className="w-28" aria-label={`${tag?.name} hedefi`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent align="end">
                    {PROJECT_GOAL_HOURS.map((h) => (
                      <SelectItem key={h} value={String(h * 60)}>
                        {h} sa
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground"
                  onClick={() => set(rows.filter((x) => x.projectId !== g.projectId))}
                  aria-label="Hedefi kaldır"
                >
                  <X className="size-3.5" />
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      {free.length > 0 && (
        <CategorySelect
          value={null}
          onChange={(id) => id && set([...rows, { projectId: id, minutes: 10 * 60 }])}
          categories={free}
          placeholder="Hedef ekle…"
          icon={<Plus className="size-3.5" />}
          className="w-56"
        />
      )}
    </div>
  );
}

const FOCUS_GUARD_THRESHOLDS = [10, 15, 20, 30, 45, 60];
const DEFAULT_FOCUS_GUARD: FocusGuard = {
  enabled: false,
  thresholdMinutes: 15,
  workHoursOnly: true,
  workStartHour: 9,
  workEndHour: 18,
  distractors: ["x.com", "twitter.com", "youtube.com", "reddit.com", "instagram.com", "tiktok.com"],
};

/** Nazik odak koruması: seçili dikkat dağıtıcılarda uzun süre kalınca sessiz bildirim. */
function FocusGuardBlock({ goals, onChange }: { goals: Goals; onChange: (g: Goals) => void }) {
  const fg = goals.focusGuard ?? DEFAULT_FOCUS_GUARD;
  const [draft, setDraft] = useState("");
  const update = (patch: Partial<FocusGuard>) => onChange({ ...goals, focusGuard: { ...fg, ...patch } });

  function addItem() {
    const val = draft.trim();
    if (!val) return;
    if (fg.distractors.some((d) => d.toLowerCase() === val.toLowerCase())) {
      setDraft("");
      return;
    }
    update({ distractors: [...fg.distractors, val] });
    setDraft("");
  }

  return (
    <>
      <ToggleRow
        label="Nazik odak koruması"
        hint="Seçtiğin dikkat dağıtıcı uygulama veya sitelerde uzun süre kalınca nazik bir bildirimle hatırlatır."
        checked={fg.enabled}
        onChange={(enabled) => update({ enabled })}
      />
      {fg.enabled && (
        <>
          <SettingRow sub label="Uyarı eşiği" hint="Kesintisiz bu kadar dakika kalınca bildirim gönderilir.">
            <Select value={String(fg.thresholdMinutes)} onValueChange={(v) => update({ thresholdMinutes: Number(v) })}>
              <SelectTrigger size="sm" className="w-32" aria-label="Odak koruması eşiği">
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="end">
                {FOCUS_GUARD_THRESHOLDS.map((m) => (
                  <SelectItem key={m} value={String(m)}>
                    {m} dakika
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingRow>
          <ToggleRow
            label="Yalnızca mesai saatlerinde (09:00–18:00)"
            hint="Akşam ve gece saatlerinde bildirim gösterilmez."
            checked={fg.workHoursOnly}
            onChange={(workHoursOnly) => update({ workHoursOnly })}
          />
          <div className="space-y-2 px-4 py-2.5 pl-8">
            <div className="text-xs text-muted-foreground">
              Dikkat dağıtıcı listesi (uygulama adı, site ya da başlık)
            </div>
            <div className="flex flex-wrap gap-1.5">
              {fg.distractors.map((d) => (
                <span
                  key={d}
                  className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-muted/50 px-2.5 py-0.5 text-xs"
                >
                  <span>{d}</span>
                  <button
                    type="button"
                    aria-label={`${d} kaldır`}
                    onClick={() => update({ distractors: fg.distractors.filter((x) => x !== d) })}
                    className="rounded-full p-0.5 text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3" />
                  </button>
                </span>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <Input
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addItem();
                  }
                }}
                placeholder="Örn. youtube.com, x.com, cs2…"
                className="h-7 max-w-60 text-xs"
                aria-label="Dikkat dağıtıcı ekle"
              />
              <Button type="button" variant="outline" size="sm" className="h-7 px-2.5 text-xs" onClick={addItem}>
                <Plus className="size-3" /> Ekle
              </Button>
            </div>
          </div>
        </>
      )}
    </>
  );
}
