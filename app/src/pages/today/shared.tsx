import type { ReactNode } from "react";
import type {
  Budgets,
  CalendarMeeting,
  ProjectGoal,
  Report,
  Suggestions,
  Tag,
  TrackingStatus,
  Trends,
  Unassigned,
} from "../../api";

export type TodayData = {
  report: Report;
  /** Dünün bu saate kadarki raporu (kıyas için). */
  yesterday: Report | null;
  /** Dünün tam raporu (son çalışılan proje ve pencereler — "Dün nerede kaldım?"). */
  yesterdayFull: Report | null;
  /** Bugünün takvim toplantıları. */
  meetings: CalendarMeeting[];
  week: Report | null;
  unassigned: Unassigned | null;
  /** Gözden geçir sayfasında gösterilen gerçek ilişkili boşluk süresi (saniye). */
  reviewSeconds: number;
  pending: string[];
  suggestions: Suggestions | null;
  budgets: Budgets | null;
  clients: { id: string; name: string }[];
  tags: Tag[];
  trends: Trends | null;
  dailyHours: number;
  projectGoals: ProjectGoal[];
};

export type TodayProps = {
  tracking: TrackingStatus;
  onTogglePause: () => void;
  onOpenDay: (iso: string) => void;
  onReview: (range: { start: string; days: number }) => void;
  onNavigate: (view: "timesheet" | "projects" | "categories" | "budgets") => void;
};

export function Label({ children }: { children: ReactNode }) {
  return <div className="text-[11px] font-medium text-muted-foreground">{children}</div>;
}

export function capitalize(s: string) {
  return s.charAt(0).toLocaleUpperCase("tr") + s.slice(1);
}
