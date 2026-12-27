/**
 * One JSON snapshot of everything the web UI shows: today's work, the week board,
 * what's due, and sync status. Built from the same plan the CLI prints.
 */
import type { Config } from "../config.ts";
import type { DB } from "../db/index.ts";
import { listCourses } from "../db/repo.ts";
import { upcomingAssignmentIds } from "../estimate/index.ts";
import { difficultyLabel } from "../estimate/model.ts";
import { buildPlan, localDay, type PlanItem, type PlanSettings } from "../estimate/plan.ts";

export interface UiCourse {
  id: number;
  short: string;
  name: string;
  color: number;
}

export interface UiPlanItem {
  id: number;
  name: string;
  courseId: number;
  dueAt: string;
  url: string | null;
  status: PlanItem["status"];
  estimate: PlanItem["estimate"];
  hoursNeeded: number;
  hoursLogged: number;
  hoursToday: number;
  shortfall: number;
  difficulty: string;
  taskType: string;
  notes: string[];
  recommendedStart: string;
}

export interface UiDue {
  id: number;
  name: string;
  courseId: number;
  dueAt: string;
  url: string | null;
  done: boolean;
  status: PlanItem["status"] | null;
  hoursMid: number | null;
}

export interface UiDay {
  date: string;
  planned: number;
  blocks: { id: number; name: string; courseId: number; hours: number }[];
  due: UiDue[];
}

export interface UiState {
  today: string;
  weekStart: string;
  hoursPerDay: number;
  defaultHoursPerDay: number;
  mode: "api" | "feed" | "none";
  lastSync: string | null;
  canAsk: boolean;
  canEstimate: boolean;
  courses: UiCourse[];
  counts: { assignments: number; estimated: number; unestimated: number; atRisk: number; shortfall: number; loggedThisWeekMin: number };
  today_items: UiPlanItem[];
  days: UiDay[];
  /** Not-done assignments due in the next 7 days, including ones without an estimate. */
  dueThisWeek: UiDue[];
}

/** "2026FA-CS-210-001" → "CS 210". Falls back to the course name. */
export function shortCourse(code: string | null, name: string): string {
  const m = `${code ?? ""} ${name}`.match(/\b([A-Z]{2,5})[-\s]?(\d{3}[A-Z]?)\b/);
  return m ? `${m[1]} ${m[2]}` : name;
}

function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return localDay(new Date(y, m - 1, d + n));
}

const r2 = (x: number) => Math.round(x * 100) / 100;

export function buildUiState(
  db: DB,
  cfg: Pick<Config, "CANVAS_API_TOKEN" | "CANVAS_CALENDAR_FEED_URL" | "TYPESAFE_API_KEY">,
  settings: PlanSettings,
  opts: { weekOffset?: number; defaultHoursPerDay?: number; canAsk?: boolean } = {},
): UiState {
  const now = settings.now ?? new Date();
  const today = localDay(now);
  const weekStart = addDays(today, 7 * (opts.weekOffset ?? 0));

  const courses: UiCourse[] = listCourses(db).map((c, i) => ({
    id: c.id,
    short: shortCourse(c.course_code, c.name),
    name: c.name,
    color: i,
  }));

  const plan = buildPlan(db, settings, { horizonDays: 60 });
  const byId = new Map(plan.map((p) => [p.assignmentId, p]));
  const urls = new Map(
    (db.query(`SELECT id, html_url FROM v_assignments`).all() as { id: number; html_url: string | null }[]).map((r) => [r.id, r.html_url]),
  );

  const today_items: UiPlanItem[] = plan
    .filter((p) => p.status !== "on_track" || (p.schedule[today] ?? 0) > 0)
    .map((p) => ({
      id: p.assignmentId,
      name: p.name,
      courseId: p.courseId,
      dueAt: p.dueAt,
      url: urls.get(p.assignmentId) ?? null,
      status: p.status,
      estimate: p.estimate,
      hoursNeeded: p.hoursNeeded,
      hoursLogged: p.hoursLogged,
      hoursToday: p.schedule[today] ?? 0,
      shortfall: p.shortfall,
      difficulty: difficultyLabel(p.difficulty),
      taskType: p.taskType.replace(/_/g, " "),
      notes: p.notes,
      recommendedStart: p.recommendedStart,
    }))
    // Most urgent first: at risk, then start-now, then by deadline.
    .sort((a, b) => urgency(a.status) - urgency(b.status) || a.dueAt.localeCompare(b.dueAt));

  const dueRows = (from: string, to: string) =>
    (
      db
        .query(
          `SELECT id, name, course_id, due_at, html_url, submission_state FROM v_assignments
           WHERE due_at >= $from AND due_at < $to ORDER BY due_at`,
        )
        .all({ from, to }) as {
        id: number;
        name: string;
        course_id: number;
        due_at: string;
        html_url: string | null;
        submission_state: string | null;
      }[]
    ).map(
      (r): UiDue => ({
        id: r.id,
        name: r.name,
        courseId: r.course_id,
        dueAt: r.due_at,
        url: r.html_url,
        done: !!r.submission_state && r.submission_state !== "unsubmitted",
        status: byId.get(r.id)?.status ?? null,
        hoursMid: byId.get(r.id)?.estimate.mid ?? null,
      }),
    );

  const startOf = (day: string) => {
    const [y, m, d] = day.split("-").map(Number) as [number, number, number];
    return new Date(y, m - 1, d).toISOString();
  };
  const weekDue = dueRows(startOf(weekStart), startOf(addDays(weekStart, 7)));
  const days: UiDay[] = Array.from({ length: 7 }, (_, i) => {
    const date = addDays(weekStart, i);
    const blocks = plan
      .filter((p) => (p.schedule[date] ?? 0) > 0)
      .map((p) => ({ id: p.assignmentId, name: p.name, courseId: p.courseId, hours: p.schedule[date]! }));
    return {
      date,
      planned: r2(blocks.reduce((s, b) => s + b.hours, 0)),
      blocks,
      due: weekDue.filter((d) => localDay(new Date(d.dueAt)) === date),
    };
  });

  const dueThisWeek = dueRows(now.toISOString(), new Date(now.getTime() + 7 * 864e5).toISOString()).filter((d) => !d.done);
  const upcoming = upcomingAssignmentIds(db, { horizonDays: 60 });
  const count = (sql: string, params: Record<string, string> = {}) => (db.query(sql).get(params) as { n: number | null }).n ?? 0;
  const atRisk = plan.filter((p) => p.status === "at_risk");

  return {
    today,
    weekStart,
    hoursPerDay: settings.hoursPerDay,
    defaultHoursPerDay: opts.defaultHoursPerDay ?? settings.hoursPerDay,
    mode: cfg.CANVAS_API_TOKEN ? "api" : cfg.CANVAS_CALENDAR_FEED_URL ? "feed" : "none",
    lastSync: (db.query(`SELECT MAX(fetched_at) t FROM canvas_objects`).get() as { t: string | null }).t,
    canAsk: opts.canAsk ?? false,
    canEstimate: !!cfg.TYPESAFE_API_KEY,
    courses,
    counts: {
      assignments: count(`SELECT COUNT(*) n FROM v_assignments`),
      estimated: count(`SELECT COUNT(*) n FROM estimates`),
      unestimated: upcoming.length - plan.length,
      atRisk: atRisk.length,
      shortfall: r2(atRisk.reduce((s, p) => s + p.shortfall, 0)),
      loggedThisWeekMin: count(`SELECT SUM(minutes) n FROM time_logs WHERE logged_at >= $since`, {
        since: new Date(now.getTime() - 7 * 864e5).toISOString(),
      }),
    },
    today_items,
    days,
    dueThisWeek,
  };
}

function urgency(s: PlanItem["status"]): number {
  return { at_risk: 0, overdue_start: 1, start_today: 2, on_track: 3 }[s];
}
