/**
 * "When should I start?" — capacity-aware backward scheduling.
 *
 * Each upcoming assignment needs H hours (calibrated estimate, padded toward the high end,
 * minus time already logged). We fill your daily study capacity *as late as possible*,
 * processing the latest deadline first, so a cluster of deadlines pushes earlier assignments'
 * start dates earlier. The recommended start is the first planned work day minus a buffer.
 */
import type { DB } from "../db/index.ts";
import { courseName } from "../db/repo.ts";
import { type Calibration, computeCalibration, factorFor } from "./calibrate.ts";
import { getEstimate, upcomingAssignmentIds } from "./index.ts";

export interface PlanSettings {
  hoursPerDay: number;
  maxPerAssignmentPerDay: number;
  bufferDays: number;
  /** For tests. */
  now?: Date;
}

export interface PlanItem {
  assignmentId: number;
  name: string;
  courseId: number;
  course: string;
  dueAt: string;
  hoursNeeded: number;
  hoursLogged: number;
  estimate: { low: number; mid: number; high: number; factor: number };
  difficulty: number;
  taskType: string;
  notes: string[];
  /** Day-by-day hours (local YYYY-MM-DD → hours). */
  schedule: Record<string, number>;
  plannedStart: string | null;
  recommendedStart: string;
  /** Hours that could not be fit before the deadline. */
  shortfall: number;
  status: "on_track" | "start_today" | "overdue_start" | "at_risk";
}

export function localDay(d: Date): string {
  return d.toLocaleDateString("en-CA"); // YYYY-MM-DD in local time
}

function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return localDay(new Date(y, m - 1, d + n));
}

export function buildPlan(db: DB, s: PlanSettings, opts: { courseId?: number; horizonDays?: number } = {}): PlanItem[] {
  const now = s.now ?? new Date();
  const today = localDay(now);
  const cal: Calibration = computeCalibration(db);

  const items: PlanItem[] = [];
  for (const id of upcomingAssignmentIds(db, { courseId: opts.courseId, horizonDays: opts.horizonDays ?? 60 })) {
    const est = getEstimate(db, id);
    if (!est) continue;
    const a = db.query(`SELECT name, course_id, due_at FROM v_assignments WHERE id = $id`).get({ id }) as {
      name: string;
      course_id: number;
      due_at: string;
    };
    const factor = factorFor(cal, est.taskType);
    const logged =
      ((db.query(`SELECT IFNULL(SUM(minutes), 0) m FROM time_logs WHERE assignment_id = $id`).get({ id }) as { m: number }).m ?? 0) / 60;
    // Plan for the middle of the range plus a third of the way to the high end.
    const padded = (est.hoursMid + (est.hoursHigh - est.hoursMid) / 3) * factor;
    const needed = Math.max(logged > 0 ? 0.25 : 0, round(padded - logged));
    items.push({
      assignmentId: id,
      name: a.name,
      courseId: a.course_id,
      course: courseName(db, a.course_id),
      dueAt: a.due_at,
      hoursNeeded: needed,
      hoursLogged: round(logged),
      estimate: { low: round(est.hoursLow * factor), mid: round(est.hoursMid * factor), high: round(est.hoursHigh * factor), factor },
      difficulty: est.difficulty,
      taskType: est.taskType,
      notes: est.notes,
      schedule: {},
      plannedStart: null,
      recommendedStart: today,
      shortfall: 0,
      status: "on_track",
    });
  }

  // Latest deadline first, filling capacity backward from each deadline.
  const used = new Map<string, number>();
  for (const it of [...items].sort((x, y) => y.dueAt.localeCompare(x.dueAt))) {
    const due = new Date(it.dueAt);
    // Work can happen on the due day itself only if it's due in the evening.
    let day = due.getHours() >= 17 ? localDay(due) : addDays(localDay(due), -1);
    let remaining = it.hoursNeeded;
    while (remaining > 0.01 && day >= today) {
      const free = s.hoursPerDay - (used.get(day) ?? 0);
      const take = Math.min(free, s.maxPerAssignmentPerDay, remaining);
      if (take > 0.01) {
        it.schedule[day] = round(take);
        used.set(day, (used.get(day) ?? 0) + take);
        remaining -= take;
        it.plannedStart = day;
      }
      day = addDays(day, -1);
    }
    it.shortfall = round(Math.max(0, remaining));
    const buffer = s.bufferDays + (it.difficulty >= 3 ? 1 : 0);
    const rec = it.plannedStart ? addDays(it.plannedStart, -buffer) : today;
    it.recommendedStart = rec < today ? today : rec;
    it.status =
      it.shortfall > 0 ? "at_risk" : rec < today ? "overdue_start" : rec === today ? "start_today" : "on_track";
  }
  return items.sort((x, y) => x.recommendedStart.localeCompare(y.recommendedStart) || x.dueAt.localeCompare(y.dueAt));
}

const round = (x: number) => Math.round(x * 4) / 4;
