/**
 * Uçtan uca testlerin sahte arka ucu: Tauri komutlarını bellekteki küçük bir veriyle yanıtlar.
 * Yanıtlar arayüzün kendi tipleriyle (`src/api.ts`) yazılır; arka ucun şekli değişince burası
 * da derlenmez. Tanımadığı komut `unmocked` listesine girer ve hata verir: test, gezdiği
 * sayfaların yalnızca bilinen komutları çağırdığını denetler.
 */
import type {
  AppStatus,
  Budgets,
  CalendarStatus,
  ClientReport,
  EntryView,
  Goals,
  KnownDevice,
  PlanBlock,
  PrivacySettings,
  Report,
  SyncStatus,
  Tag,
  Taxonomy,
  TimesheetConfig,
  TimesheetDay,
  TrackingStatus,
  Unassigned,
  UpdateStatus,
  WindowSpan,
  WorkBlock,
} from "../src/api";

/** Testlerin "şimdi"si: 7 Ekim 2026 Çarşamba 14:00 (İstanbul). */
export const NOW = "2026-10-07T14:00:00+03:00";
export const TODAY = "2026-10-07";

export const at = (hm: string, date = TODAY) => new Date(`${date}T${hm}:00+03:00`).toISOString();
const ms = (hm: string, date = TODAY) => Date.parse(at(hm, date));

export const PORTAL = "11111111-1111-4111-8111-111111111111";
export const TULPARA = "22222222-2222-4222-8222-222222222222";
const DEV = "33333333-3333-4333-8333-333333333333";
const COMM = "44444444-4444-4444-8444-444444444444";
const CLIENT = "55555555-5555-4555-8555-555555555555";
export const SHEET = "66666666-6666-4666-8666-666666666666";

const tags: Tag[] = [
  { id: DEV, kind: "category", name: "Geliştirme", color: 1 },
  { id: COMM, kind: "category", name: "İletişim", color: 4 },
  { id: PORTAL, kind: "project", name: "Portal", color: 2, budgetDays: 10 },
  { id: TULPARA, kind: "project", name: "Tulpara", color: 5 },
];

const tracking: TrackingStatus = {
  paused: false,
  current: {
    appName: "Visual Studio Code",
    title: "portal — api.ts",
    appSecondsToday: 3 * 3600,
    project: { id: PORTAL, name: "Portal", color: 2, secondsToday: 4 * 3600 },
  },
  todaySeconds: 5 * 3600,
  needsPermission: false,
  error: null,
  pausedUntil: null,
};

const status: AppStatus = {
  platform: "macos",
  effect: "none",
  accessibility: true,
  onboarded: true,
  autostart: true,
  theme: "light",
  appIcon: "kum",
  tracking,
};

const span = (from: string, to: string, appId: string, appName: string, title: string, projectId: string | null) =>
  ({
    start: at(from),
    end: at(to),
    appId,
    appName,
    title,
    categoryId: DEV,
    projectId,
    domain: null,
  }) satisfies WindowSpan;

/** Bugünün işi: sabah Portal, öğleden sonra Tulpara, arada projesiz Safari. */
const windows: WindowSpan[] = [
  span("09:00", "11:00", "com.microsoft.VSCode", "Visual Studio Code", "portal — api.ts", PORTAL),
  span("11:00", "11:30", "com.apple.Safari", "Safari", "Hacker News", null),
  span("12:30", "13:50", "com.microsoft.VSCode", "Visual Studio Code", "tulpara — app.tsx", TULPARA),
];

const block = (from: string, to: string, projectId: string | null, appName: string): WorkBlock => ({
  start: at(from),
  end: at(to),
  activeSeconds: (ms(to) - ms(from)) / 1000,
  categoryId: DEV,
  projectId,
  switches: 0,
  topApps: [{ appId: appName, appName, seconds: (ms(to) - ms(from)) / 1000 }],
  sent: projectId === PORTAL ? true : undefined,
});

function report(start: string, days: number): Report {
  const from = new Date(`${start}T00:00:00+03:00`);
  const to = new Date(+from + days * 86_400_000);
  const inRange = TODAY >= start && Date.parse(at("00:00")) < +to;
  const w = inRange ? windows : [];
  const total = w.reduce((s, x) => s + (Date.parse(x.end) - Date.parse(x.start)) / 1000, 0);
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    totalSeconds: total,
    categories: inRange ? [{ id: DEV, seconds: total }] : [],
    projects: inRange
      ? [
          { id: PORTAL, seconds: 7200 },
          { id: TULPARA, seconds: 4800 },
          { id: null, seconds: 1800 },
        ]
      : [],
    apps: inRange
      ? [
          { appId: "com.microsoft.VSCode", appName: "Visual Studio Code", categoryId: DEV, seconds: 12_000 },
          { appId: "com.apple.Safari", appName: "Safari", categoryId: DEV, seconds: 1800 },
        ]
      : [],
    days: Array.from({ length: days }, (_, i) => {
      const d = new Date(+from + i * 86_400_000);
      const today = d.toISOString().slice(0, 10) === new Date(at("00:00")).toISOString().slice(0, 10);
      return {
        start: d.toISOString(),
        seconds: today ? total : 0,
        categories: today ? [{ id: DEV, seconds: total }] : [],
      };
    }),
    timeline: [],
    windows: w,
    tags,
    work: {
      activeSeconds: total,
      breakSeconds: 3600,
      switches: 2,
      switchesPerHourX10: 5,
      blocks: inRange
        ? [
            block("09:00", "11:00", PORTAL, "Visual Studio Code"),
            block("11:00", "11:30", null, "Safari"),
            block("12:30", "13:50", TULPARA, "Visual Studio Code"),
          ]
        : [],
    },
    idleSeconds: 0,
    idle: [],
    devices: [],
  };
}

const entry = (over: Partial<EntryView>): EntryView => ({
  id: null,
  key: "live",
  exported: false,
  stale: null,
  openUntil: 0,
  date: TODAY,
  start: "09:00:00",
  hours: 2,
  actualHours: 2,
  kind: "Working",
  details: "API uçları",
  party: "AKSU",
  projectId: PORTAL,
  division: "Portal",
  coverage: [[ms("09:00"), ms("11:00")]],
  ...over,
});

/** Bugün Portal'ın kaydedilmiş sabah satırı ve süren (henüz gönderilmeyecek) öğleden sonra satırı. */
function timesheetDays(start: string, days: number): TimesheetDay[] {
  return Array.from({ length: days }, (_, i) => {
    const date = new Date(Date.parse(`${start}T12:00:00+03:00`) + i * 86_400_000).toISOString().slice(0, 10);
    const entries =
      date === TODAY
        ? [
            entry({ id: "saved-1", key: "saved-1", openUntil: ms("11:00") }),
            entry({
              key: "live-2",
              start: "13:00:00",
              hours: 1,
              actualHours: 0.83,
              details: "",
              coverage: [[ms("13:00"), ms("13:50")]],
              // Çekirdeğe göre iş sürüyor: son işinden sonra 15 dk dolmadı.
              openUntil: ms("14:05"),
            }),
          ]
        : [];
    return {
      date,
      entries,
      hidden: 0,
      hiddenHours: 0,
      trackedSeconds: entries.reduce((s, e) => s + Math.round((e.actualHours ?? e.hours) * 3600), 0),
      unsentSeconds: 0,
      unassignedSeconds: date === TODAY ? 1800 : 0,
      meetings: [],
    };
  });
}

const timesheetConfig: TimesheetConfig = {
  timesheets: [
    {
      id: SHEET,
      company: "AKSU",
      consultant: "Test Kullanıcı",
      filePath: "/tmp/zaman.xlsx",
      sheetUrl: null,
      sheetLink: null,
      defaultParty: "AKSU",
      projects: [{ projectId: PORTAL, division: "Portal", party: null }],
      divisions: ["Portal"],
    },
  ],
  sheetToken: "",
  meetingApps: [],
  dayHours: 8,
};

const unassigned: Unassigned = {
  totalSeconds: 1800,
  groups: [
    {
      key: "app:com.apple.Safari",
      kind: "app",
      label: "Safari",
      appName: "Safari",
      pattern: "com.apple.Safari",
      seconds: 1800,
      items: [{ title: "Hacker News", seconds: 1800, word: null }],
      more: 0,
      likelyProject: PORTAL,
    },
  ],
  idle: [],
  idleSeconds: 0,
};

const devices: KnownDevice[] = [
  {
    id: "d-1",
    name: "Mac Studio",
    os: "macos",
    model: "Mac Studio",
    icon: "",
    current: true,
    version: "0.9.74",
    lastSeen: at("13:50"),
    outdated: false,
  },
  {
    id: "d-2",
    name: "MacBook Air",
    os: "macos",
    model: "MacBook Air",
    icon: "",
    current: false,
    version: "0.9.70",
    lastSeen: at("09:00", "2026-10-06"),
    outdated: true,
  },
];

const sync: SyncStatus = {
  configured: true,
  url: "https://ornek.supabase.co",
  schema: null,
  email: "test@example.com",
  last: {
    at: at("13:55"),
    ok: true,
    message: "3 gönderildi, 2 alındı. MacBook Air eski sürümde: o bilgisayarda Kum'u güncelle",
  },
  realtime: { connected: true, since: at("13:00"), error: null },
};

const privacy: PrivacySettings = {
  paused: false,
  excluded_apps: [],
  excluded_urls: [],
  hidden_title_apps: [],
  hide_private_windows: true,
  title_suffixes: [],
  record_idle: true,
  idle_max_minutes: 180,
  count_watching: true,
  detect_calls: true,
};

const goals: Goals = {
  dailyHours: 8,
  notifyGoal: true,
  breakAfterMinutes: null,
  limits: [],
  daySummaryAt: 18 * 60,
  weeklySummary: true,
  projectGoals: [],
  exportReminderAt: 17 * 60,
};

const budgets: Budgets = {
  dayHours: 8,
  projects: [{ id: PORTAL, budgetDays: 10, budgetSeconds: 10 * 8 * 3600, usedSeconds: 9 * 8 * 3600, level: "near" }],
  clients: [],
};

const taxonomy: Taxonomy = {
  tags,
  rules: [{ id: "r-1", tagId: PORTAL, field: "title", pattern: "portal" }],
  clients: [{ id: CLIENT, name: "AKSU" }],
  projectClients: { [PORTAL]: CLIENT, [TULPARA]: CLIENT },
};

const update: UpdateStatus = {
  current: "0.9.74",
  available: null,
  notes: null,
  ready: false,
  checking: false,
  lastChecked: at("13:00"),
  error: null,
  auto: true,
};

const calendar: CalendarStatus = { url: null, events: 0, last: null, lastOk: null, ignored: 0 };

/** Veri denetiminin onarımı yapıldı mı (onarımdan sonra denetim temiz döner). */
let repaired = false;

/** Gün planının kaydedilen blokları (`save_plan` yazar, `get_plan` okur). */
let plan: PlanBlock[] = [];

/** Önerilen projeye blok atandı mı (geri alma listesine düşer). */
let assignedBlocks = false;

/** Testin sayfa açılmadan yazdığı veri (yoksa boş liste). */
function stored(key: string): unknown[] {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "[]") as unknown[];
  } catch {
    return [];
  }
}

type Args = Record<string, unknown>;
type Handler = (args: Args) => unknown;

/** Komut adı → yanıt. Yalnızca okuyan ya da etkisi testte görülmeyen komutlar. */
const handlers: Record<string, Handler> = {
  get_status: () => status,
  log_client: () => null,
  get_report: (a) => {
    const r = report(a.start as string, a.days as number);
    return a.timeline === false ? { ...r, timeline: [], windows: [], idle: [] } : r;
  },
  get_taxonomy: () => taxonomy,
  get_budgets: () => budgets,
  get_suggestions: () => ({ projects: [], categories: [] }),
  rule_suggestions: () => [],
  get_unassigned: () => unassigned,
  ignored_unassigned: () => [],
  assign_unassigned: () => ({ changed: 1, undo: 7 }),
  resize_block: () => ({ changed: 1, undo: 8 }),
  set_range_project: () => ({ changed: 2, undo: 9 }),
  get_plan: () => (plan.length ? plan : stored("e2e.plan")),
  save_plan: (a) => {
    plan = a.blocks as PlanBlock[];
    return { changed: 1, undo: 10 };
  },
  label_undo: () => null,
  undo_history: () => (assignedBlocks ? [{ id: 11, at: at("13:00"), label: null, blocked: false }] : []),
  pending_timesheet_days: () => [],
  get_timesheet_config: () => timesheetConfig,
  timesheet_days: (a) => timesheetDays(a.start as string, a.days as number),
  timesheet_rows: (a) =>
    (timesheetDays(a.start as string, a.days as number) as { entries: unknown[] }[]).flatMap((d) => d.entries),
  timesheet_details: () => ["API entegrasyonu", "Sprint planlama"],
  closed_days: () => [],
  sheet_rows: () => ({ rows: [], missing: [], synced: 0 }),
  // Test isterse localStorage'dan (sayfa açılmadan önce yazılır).
  calendar_meetings: () => stored("e2e.meetings"),
  get_plan_examples: () => stored("e2e.planExamples"),
  answer_meeting: () => null,
  // Test toplantı verdiyse takvim bağlı sayılır.
  calendar_status: () =>
    stored("e2e.meetings").length ? { ...calendar, url: "https://example.com/takvim.ics", events: 1 } : calendar,
  list_devices: () => devices,
  sync_status: () => sync,
  sync_check_schema: () => ({ missing: [], unchecked: [], sql: "", schema: null }),
  update_status: () => update,
  get_goals: () => goals,
  get_privacy: () => privacy,
  default_excluded_urls: () => [],
  shortcut_status: () => ({ enabled: true, label: "⌃⌥⌘K", error: null }),
  app_icon: () => null,
  site_icon: () => null,
  known_apps: () => [],
  get_trends: () => ({ periods: [], categories: [], projects: [] }),
  google_status: () => ({ connected: false, email: null, clientId: "", hasSecret: false }),
  get_ai_settings: () => ({
    enabled: false,
    hasKey: false,
    keyHint: null,
    model: "claude-opus-5-5",
    models: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5", hint: "" }],
    usage: { month: "2026-11", requests: 0, costUsd: 0 },
  }),
  get_retention: () => ({ months: null, lastRun: null, lastCount: 0 }),
  backup_status: () => ({ dir: "/tmp/yedek", last: null, damage: null, files: [] }),
  client_report: (a) => clientReport(a.month as string),
  data_health: () =>
    repaired
      ? { overlaps: [], longCalls: [], doubleRows: [] }
      : {
          overlaps: [
            {
              deviceId: "d-1",
              firstApp: "org.mozilla.firefox",
              secondApp: "kum.idle",
              start: at("11:28"),
              seconds: 120,
              repairable: true,
            },
          ],
          longCalls: [
            {
              id: "c-1",
              appId: "org.mozilla.firefox",
              startedAt: at("23:17", "2026-10-06"),
              endedAt: at("13:37"),
              until: at("23:17", "2026-10-06"),
            },
          ],
          doubleRows: [],
        },
  repair_data: () => {
    repaired = true;
    return { sessions: 1, calls: 1 };
  },
  whats_new: () => ({
    version: "0.9.75",
    notes:
      "- Güncellemeler bilgisayar başında değilken kendiliğinden kurulur\n- Düzenlemeler öteki bilgisayara hemen gider",
  }),
  dismiss_whats_new: () => null,
  set_auto_update: (a) => ({ ...update, auto: a.enabled as boolean }),
  take_pending_nav: () => null,
  get_micro_projects: () => stored("e2e.microProjects")[0] ?? {},
  save_micro_projects: () => ({}),
  assign_plan_blocks_project: (a) => {
    const ids = a.blockIds as string[];
    assignedBlocks = true;
    const all = plan.length ? plan : (stored("e2e.plan") as PlanBlock[]);
    plan = all.map((b) => (ids.includes(b.id) ? { ...b, projectId: a.projectId as string } : b));
    return ids.length;
  },
  get_client_contracts: () => ({}),
  save_client_contract: () => ({}),
  audit_rules: (a) => ({ days: (a.days as number) ?? 30, issues: [] }),
  get_auto_learn: () => false,
  set_auto_learn: (a) => Boolean(a.enabled),
  auto_learn_now: () => [],
  get_auto_learned_rule_ids: () => [],
  get_budget_year_report: (a) => ({
    year: (a.year as number) ?? 2026,
    dayHours: 8,
    monthlyProjects: Array.from({ length: 12 }, () => ({})),
    sheetClients: {},
    clientStartDates: {},
    earliestDate: TODAY,
    invalidRows: [],
    duplicateRows: [],
  }),
  rhythm: () => ({
    cells: [],
    peakHours: [],
    totalSeconds: 0,
    deepSeconds: 0,
    projects: [],
  }),
  get_project_stats: (a) => ({
    totalSeconds: 0,
    days: Array.from({ length: (a.days as number) ?? 7 }, () => 0),
    hours: Array.from({ length: 24 }, () => 0),
    apps: [],
    titles: [],
    categories: [],
    blocks: 0,
    focusSeconds: 0,
    switchesPerHourX10: 0,
  }),
  search: () => ({ totalSeconds: 0, sessions: 0, apps: [], titles: [], days: [] }),
  app_titles_between: () => [],
  range_apps: () => [],
  test_rules: () => ({ category: null, project: null, matches: [] }),
  assign_current_project: () => true,
  advance_sticky_start: () => null,
  set_paused: () => null,
  pause_for: () => null,
  set_day_closed: () => null,
  save_tag: (a) => a.tag ?? tags[0],
  add_rule: () => 11,
  delete_rule: () => 12,
  save_goals: () => null,
  save_privacy: (a) => a.settings,
  save_ai_settings: () => ({
    configured: false,
    tail: null,
    model: "claude-haiku-4-5-20251001",
    models: [],
    usedThisMonth: 0,
    costThisMonth: 0,
  }),
  set_theme: () => null,
  set_app_icon: () => null,
  sync_now: () => null,
  backup_now: () => ({ name: "kum-2026-10-07.db", path: "/tmp/yedek/kum-2026-10-07.db", at: NOW, bytes: 1024 }),
  save_sheet_row: () => 1,
  delete_sheet_row: () => null,
  restore_sheet_row: () => 1,
  fix_invalid_sheet_hours: () => null,
  fix_all_invalid_sheet_hours: () => 0,
  delete_duplicate_sheet_rows: () => 0,
  undo: () => null,
  undo_last_export: () => "Geri alındı",
  save_timesheet_entry: () => "saved-1",
  send_block_to_timesheet: () => null,
  remove_block_from_timesheet: () => ({ hidden: [], exported: 0 }),
  resend_block_to_timesheet: () => null,
  export_timesheet: () => ({
    rows: 0,
    filled: 0,
    inserted: 0,
    skipped: 0,
    backup: null,
    target: "",
    sheets: [],
  }),
  preview_rule: () => ({
    matchedSeconds: 1800,
    gainedSeconds: 1800,
    takenSeconds: 0,
    alreadySeconds: 0,
    blockedSeconds: 0,
    takenFrom: [],
    samples: [{ appName: "Safari", title: "Hacker News", seconds: 1800 }],
  }),
};

function clientReport(month: string): ClientReport {
  const days = Array.from({ length: 31 }, (_, i) => `${month}-${String(i + 1).padStart(2, "0")}`);
  const hours = days.map((d) => (d === TODAY ? 3 : 0));
  return {
    days,
    source: "timesheet",
    timesheetAvailable: true,
    rows: [{ projectId: PORTAL, project: "Portal", color: 2, client: "AKSU", hours, total: 3 }],
    dayTotals: hours,
    total: 3,
  };
}

export type Call = { cmd: string; args: Args };

/** Sayfadaki sahte arka uç: çağrılar ve tanınmayan komutlar testten okunur. */
export type FakeBackend = {
  calls: Call[];
  unmocked: string[];
  handle: (cmd: string, args?: Args) => unknown;
};

export function createBackend(): FakeBackend {
  const backend: FakeBackend = {
    calls: [],
    unmocked: [],
    handle(cmd, args = {}) {
      backend.calls.push({ cmd, args });
      // Olay dinleyicileri (`listen`) mockIPC'nin olay taklidine kalır.
      if (cmd.startsWith("plugin:")) return null;
      const h = handlers[cmd];
      if (!h) {
        backend.unmocked.push(cmd);
        throw new Error(`sahte arka uç: ${cmd} tanımlı değil`);
      }
      return structuredClone(h(args));
    },
  };
  return backend;
}
