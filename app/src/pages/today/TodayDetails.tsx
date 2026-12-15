import { useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import { formatDuration, type Report } from "../../api";
import { AppIcon, SiteIcon } from "../../components/AppIcon";
import { HATCH } from "../../components/Calendar";
import { Card, CardContent } from "../../components/ui/card";
import { addDays, formatTime, parseIsoDate } from "../../lib/dates";
import { tagColor, tagMap, UNASSIGNED } from "../../lib/tags";
import { cn } from "../../lib/utils";
import { Label, type TodayData } from "./shared";

/** Günün çalışma blokları yatay şeritte, proje renginde; atanmamış bloklar taralı. */
export function Ribbon({ report, day: iso, onOpen }: { report: Report; day: string; onOpen: () => void }) {
  const tags = useMemo(() => tagMap(report.tags), [report]);
  const blocks = report.work.blocks;
  const dayDate = parseIsoDate(iso);
  const day = +dayDate;
  const dayEnd = +addDays(dayDate, 1);
  const hour = 3600_000;
  const now = Date.now();
  const starts = blocks.map((b) => +new Date(b.start));
  const ends = blocks.map((b) => +new Date(b.end));
  // En az 08–18; erken başlayan, geç biten ya da hâlâ süren gün şeridi genişletir.
  const nowIn = now > day && now < dayEnd ? [now] : [];
  const from = Math.min(day + 8 * hour, ...starts.map((t) => Math.floor((t - day) / hour) * hour + day));
  const to = Math.min(
    dayEnd,
    Math.max(day + 18 * hour, ...[...ends, ...nowIn].map((t) => Math.ceil((t - day) / hour) * hour + day)),
  );
  const span = to - from;
  const pct = (t: number) => `${((t - from) / span) * 100}%`;
  const hours: number[] = [];
  const stepH = span / hour > 12 ? 3 : 2;
  for (let t = from; t <= to; t += stepH * hour) hours.push(t);
  const showNow = now > from && now < to && now < dayEnd;
  return (
    <Card className="gap-2 py-3">
      <CardContent>
        <div className="flex items-center justify-between pb-2">
          <Label>Gün</Label>
          <button className="text-[11px] text-muted-foreground hover:text-foreground" onClick={onOpen}>
            Takvimde aç →
          </button>
        </div>
        <button
          className="relative block h-6 w-full overflow-hidden rounded-md bg-muted outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          onClick={onOpen}
          aria-label="Günü takvimde aç"
        >
          {blocks.map((b, i) => {
            const tag = b.projectId ? tags.get(b.projectId) : undefined;
            return (
              <i
                key={i}
                className="bar-grow-x absolute inset-y-0 border-r border-card transition-[filter] duration-150 hover:brightness-110"
                title={`${formatTime(new Date(b.start))}–${formatTime(new Date(b.end))} · ${tag?.name ?? UNASSIGNED}`}
                style={{
                  left: pct(starts[i]),
                  width: `${((ends[i] - starts[i]) / span) * 100}%`,
                  background: tag ? tagColor(tag) : HATCH,
                  animationDelay: `${Math.min(i * 22, 180)}ms`,
                }}
              />
            );
          })}
          {showNow && (
            <span className="absolute -inset-y-0.5 w-0.5 rounded-full bg-foreground" style={{ left: pct(now) }} />
          )}
        </button>
        <div className="relative mt-1 h-3 text-[10px] text-muted-foreground tabular">
          {hours.map((t, i) => (
            <span
              key={t}
              className={cn(
                "absolute",
                i === 0 ? "" : i === hours.length - 1 ? "-translate-x-full" : "-translate-x-1/2",
              )}
              style={{ left: pct(t) }}
            >
              {String(new Date(t).getHours()).padStart(2, "0")}
            </span>
          ))}
        </div>
        {blocks.length === 0 && (
          <p className="pt-2 text-xs text-muted-foreground">
            Henüz kayıt yok; Kum çalışırken şerit kendiliğinden dolar.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

/** Günün projeleri: bugünkü süre, haftalık toplam ve varsa haftalık hedefe ilerleme. */
export function Projects({ data }: { data: TodayData }) {
  const tags = useMemo(() => tagMap(data.week?.tags ?? data.report.tags), [data]);
  const weekOf = new Map((data.week?.projects ?? []).map((b) => [b.id, b.seconds]));
  const rows = data.report.projects
    .filter((b) => b.id !== null && tags.has(b.id))
    .map((b) => {
      const goal = data.projectGoals.find((g) => g.projectId === b.id);
      return { id: b.id!, today: b.seconds, week: weekOf.get(b.id) ?? b.seconds, goal: goal ? goal.minutes * 60 : 0 };
    });
  if (rows.length === 0) return null;
  return (
    <Card className="gap-3 py-3">
      <CardContent>
        <div className="pb-2.5">
          <Label>Projeler</Label>
        </div>
        <ul className="grid gap-x-6 gap-y-3 @[640px]:grid-cols-2 @[960px]:grid-cols-3">
          {rows.map((r) => {
            const tag = tags.get(r.id);
            const color = tagColor(tag);
            const done = r.goal > 0 && r.week >= r.goal;
            return (
              <li key={r.id} className="min-w-0 space-y-1.5 text-xs">
                <div className="flex items-center gap-2">
                  <i className="size-2 shrink-0 rounded-full" style={{ background: color }} />
                  <span className="min-w-0 flex-1 truncate font-medium">{tag?.name}</span>
                  <span className="text-muted-foreground tabular">{formatDuration(r.today)}</span>
                </div>
                {r.goal > 0 && (
                  <div className="h-1 overflow-hidden rounded-full bg-muted">
                    <div
                      className="bar-grow-x h-full rounded-full transition-[width] duration-500 ease-[var(--ease-out-expo)]"
                      style={{
                        width: `${Math.min(100, (r.week / r.goal) * 100)}%`,
                        background: done ? "var(--success)" : color,
                      }}
                    />
                  </div>
                )}
                <div className="text-[11px] text-muted-foreground tabular">
                  Bu hafta {formatDuration(r.week)}
                  {r.goal > 0 && ` / ${formatDuration(r.goal)}`}
                </div>
              </li>
            );
          })}
        </ul>
      </CardContent>
    </Card>
  );
}

/** Bugün ekranında 1 dakikanın altındaki anlık bakışlar gürültü yapmasın; ≥1 dk her uygulama/site görünür. */
const MIN_TODAY_SECS = 60;
const TODAY_LIST_LIMIT = 10;

type TitleEntry = { title: string; seconds: number };

/** Bugün kullanılan uygulamalar ve tarayıcı siteleri (≥ 1 dk): tıklayınca pencere/sekme başlıkları açılır. */
export function AppsAndSites({ report }: { report: Report }) {
  const [openApp, setOpenApp] = useState<string | null>(null);
  const [openSite, setOpenSite] = useState<string | null>(null);
  const [allApps, setAllApps] = useState(false);
  const [allSites, setAllSites] = useState(false);

  const tags = useMemo(() => tagMap(report.tags), [report.tags]);

  const apps = useMemo(
    () =>
      report.apps
        .filter((a) => a.appId !== "kum.idle" && a.seconds >= MIN_TODAY_SECS)
        .sort((a, b) => b.seconds - a.seconds),
    [report.apps],
  );

  // Uygulama ve site bazlı pencere/sekme başlıkları (≥ 1 dk).
  const { appTitles, sites } = useMemo(() => {
    const byApp = new Map<string, Map<string, number>>();
    const bySite = new Map<string, { seconds: number; titles: Map<string, number> }>();
    for (const w of report.windows ?? []) {
      const secs = (Date.parse(w.end) - Date.parse(w.start)) / 1000;
      if (!Number.isFinite(secs) || secs <= 0) continue;
      const title = w.title.trim() || w.appName;
      let am = byApp.get(w.appId);
      if (!am) {
        am = new Map();
        byApp.set(w.appId, am);
      }
      am.set(title, (am.get(title) ?? 0) + secs);

      const dom = w.domain?.trim().toLowerCase();
      if (dom) {
        let sm = bySite.get(dom);
        if (!sm) {
          sm = { seconds: 0, titles: new Map() };
          bySite.set(dom, sm);
        }
        sm.seconds += secs;
        sm.titles.set(title, (sm.titles.get(title) ?? 0) + secs);
      }
    }
    const toSortedTitles = (m: Map<string, number> | undefined): TitleEntry[] =>
      [...(m?.entries() ?? [])]
        .map(([title, seconds]) => ({ title, seconds: Math.round(seconds) }))
        .filter((t) => t.seconds >= MIN_TODAY_SECS)
        .sort((a, b) => b.seconds - a.seconds);

    const appTitlesMap = new Map<string, TitleEntry[]>();
    for (const [id, m] of byApp) appTitlesMap.set(id, toSortedTitles(m));

    const siteList = [...bySite.entries()]
      .map(([domain, info]) => ({
        domain,
        seconds: Math.round(info.seconds),
        titles: toSortedTitles(info.titles),
      }))
      .filter((s) => s.seconds >= MIN_TODAY_SECS)
      .sort((a, b) => b.seconds - a.seconds);

    return { appTitles: appTitlesMap, sites: siteList };
  }, [report.windows]);

  if (apps.length === 0 && sites.length === 0) return null;

  const shownApps = allApps ? apps : apps.slice(0, TODAY_LIST_LIMIT);
  const shownSites = allSites ? sites : sites.slice(0, TODAY_LIST_LIMIT);
  const maxApp = apps[0]?.seconds || 1;
  const maxSite = sites[0]?.seconds || 1;

  return (
    <div className={cn("grid gap-4", apps.length > 0 && sites.length > 0 && "@[760px]:grid-cols-2")}>
      {apps.length > 0 && (
        <Card className="gap-2 py-3">
          <CardContent>
            <div className="flex items-center justify-between pb-2">
              <div className="flex items-center gap-1.5">
                <Label>Uygulamalar</Label>
                <span className="text-[11px] text-muted-foreground tabular">· {apps.length}</span>
              </div>
              {apps.length > TODAY_LIST_LIMIT && (
                <button
                  type="button"
                  onClick={() => setAllApps((v) => !v)}
                  className="text-[11px] text-muted-foreground hover:text-foreground"
                >
                  {allApps ? "Daha az" : `Tümünü göster (${apps.length})`}
                </button>
              )}
            </div>
            <ul className="space-y-1">
              {shownApps.map((a) => {
                const tag = a.categoryId ? tags.get(a.categoryId) : undefined;
                const color = tagColor(tag);
                const titles = appTitles.get(a.appId) ?? [];
                const canExpand = titles.length > 1 || (titles.length === 1 && titles[0].title !== a.appName);
                const isOpen = openApp === a.appId;
                return (
                  <li key={a.appId} className="rounded-lg">
                    <button
                      type="button"
                      disabled={!canExpand}
                      onClick={() => canExpand && setOpenApp(isOpen ? null : a.appId)}
                      aria-expanded={canExpand ? isOpen : undefined}
                      className={cn(
                        "flex w-full flex-col gap-1 rounded-lg px-2 py-1.5 text-left text-xs transition-colors",
                        canExpand && "cursor-pointer hover:bg-accent/60",
                        isOpen && "bg-accent/60",
                      )}
                    >
                      <div className="flex w-full items-center gap-2">
                        <AppIcon appId={a.appId} name={a.appName} size={18} />
                        <span className="min-w-0 flex-1 truncate font-medium">{a.appName}</span>
                        <span className="shrink-0 text-muted-foreground tabular">{formatDuration(a.seconds)}</span>
                        {canExpand && (
                          <ChevronRight
                            className={cn(
                              "size-3 shrink-0 text-muted-foreground transition-transform",
                              isOpen && "rotate-90",
                            )}
                          />
                        )}
                      </div>
                      <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
                        <div
                          className="h-full rounded-full"
                          style={{ width: `${Math.max(2, (a.seconds / maxApp) * 100)}%`, background: color }}
                        />
                      </div>
                    </button>
                    {isOpen && titles.length > 0 && (
                      <ul className="mt-0.5 mb-1 space-y-0.5 border-l border-border/70 pl-3 ml-4">
                        {titles.slice(0, 12).map((t) => (
                          <li key={t.title} className="flex items-center gap-2 py-0.5 text-[11px]">
                            <span className="min-w-0 flex-1 truncate text-muted-foreground" title={t.title}>
                              {t.title}
                            </span>
                            <span className="shrink-0 text-muted-foreground/80 tabular">
                              {formatDuration(t.seconds)}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ul>
          </CardContent>
        </Card>
      )}

      {sites.length > 0 && (
        <Card className="gap-2 py-3">
          <CardContent>
            <div className="flex items-center justify-between pb-2">
              <div className="flex items-center gap-1.5">
                <Label>Tarayıcı siteleri</Label>
                <span className="text-[11px] text-muted-foreground tabular">· {sites.length}</span>
              </div>
              {sites.length > TODAY_LIST_LIMIT && (
                <button
                  type="button"
                  onClick={() => setAllSites((v) => !v)}
                  className="text-[11px] text-muted-foreground hover:text-foreground"
                >
                  {allSites ? "Daha az" : `Tümünü göster (${sites.length})`}
                </button>
              )}
            </div>
            <ul className="space-y-1">
              {shownSites.map((s) => {
                const canExpand = s.titles.length > 0;
                const isOpen = openSite === s.domain;
                return (
                  <li key={s.domain} className="rounded-lg">
                    <button
                      type="button"
                      disabled={!canExpand}
                      onClick={() => canExpand && setOpenSite(isOpen ? null : s.domain)}
                      aria-expanded={canExpand ? isOpen : undefined}
                      className={cn(
                        "flex w-full flex-col gap-1 rounded-lg px-2 py-1.5 text-left text-xs transition-colors",
                        canExpand && "cursor-pointer hover:bg-accent/60",
                        isOpen && "bg-accent/60",
                      )}
                    >
                      <div className="flex w-full items-center gap-2">
                        <SiteIcon domain={s.domain} size={16} />
                        <span className="min-w-0 flex-1 truncate font-medium">{s.domain}</span>
                        <span className="shrink-0 text-muted-foreground tabular">{formatDuration(s.seconds)}</span>
                        {canExpand && (
                          <ChevronRight
                            className={cn(
                              "size-3 shrink-0 text-muted-foreground transition-transform",
                              isOpen && "rotate-90",
                            )}
                          />
                        )}
                      </div>
                      <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
                        <div
                          className="h-full rounded-full bg-primary/75"
                          style={{ width: `${Math.max(2, (s.seconds / maxSite) * 100)}%` }}
                        />
                      </div>
                    </button>
                    {isOpen && s.titles.length > 0 && (
                      <ul className="mt-0.5 mb-1 space-y-0.5 border-l border-border/70 pl-3 ml-4">
                        {s.titles.slice(0, 12).map((t) => (
                          <li key={t.title} className="flex items-center gap-2 py-0.5 text-[11px]">
                            <span className="min-w-0 flex-1 truncate text-muted-foreground" title={t.title}>
                              {t.title}
                            </span>
                            <span className="shrink-0 text-muted-foreground/80 tabular">
                              {formatDuration(t.seconds)}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ul>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
