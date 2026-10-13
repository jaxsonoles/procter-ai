/**
 * Personal calibration: learn how your real time compares to the base estimates.
 *
 * For each assignment with logged time we take r = actual / estimated (mid). Factors are
 * shrunk geometric means: with little data they stay near 1.0 (or near the global factor
 * for per-type factors), and move toward your true pace as logs accumulate.
 */
import type { DB } from "../db/index.ts";

const PRIOR_WEIGHT = 3; // pseudo-observations pulling factors toward the prior

export interface Calibration {
  global: number;
  samples: number;
  byType: Record<string, { factor: number; samples: number }>;
}

export function computeCalibration(db: DB): Calibration {
  // Only finished work (submitted, or past due) — partial logs on in-progress work would
  // otherwise look like "I'm much faster than estimated".
  const rows = db
    .query(
      `SELECT e.task_type, e.hours_mid, SUM(t.minutes) / 60.0 AS actual
       FROM time_logs t
       JOIN estimates e ON e.assignment_id = t.assignment_id
       JOIN v_assignments a ON a.id = t.assignment_id
       WHERE a.submitted_at IS NOT NULL OR a.due_at < $now
       GROUP BY t.assignment_id HAVING actual > 0`,
    )
    .all({ now: new Date().toISOString() }) as { task_type: string; hours_mid: number; actual: number }[];

  const logs = rows.map((r) => ({ type: r.task_type, lr: Math.log(r.actual / r.hours_mid) }));
  const sum = logs.reduce((s, l) => s + l.lr, 0);
  const globalLog = sum / (logs.length + PRIOR_WEIGHT);

  const byType: Calibration["byType"] = {};
  const groups = Map.groupBy(logs, (l) => l.type);
  for (const [type, ls] of groups) {
    const s = ls.reduce((acc, l) => acc + l.lr, 0);
    byType[type] = {
      factor: Math.exp((s + PRIOR_WEIGHT * globalLog) / (ls.length + PRIOR_WEIGHT)),
      samples: ls.length,
    };
  }
  return { global: Math.exp(globalLog), samples: logs.length, byType };
}

export function factorFor(cal: Calibration, taskType: string): number {
  return cal.byType[taskType]?.factor ?? cal.global;
}

/** Parse "2", "2.5h", "90m", "1h30m", "1:30" into minutes. */
export function parseDuration(s: string): number | null {
  const t = s.trim().toLowerCase();
  let m = t.match(/^(\d+):(\d{1,2})$/);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  m = t.match(/^(?:(\d+(?:\.\d+)?)\s*h(?:ours?|rs?)?)?\s*(?:(\d+(?:\.\d+)?)\s*m(?:in(?:utes?|s)?)?)?$/);
  if (m && (m[1] || m[2])) return Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0);
  m = t.match(/^\d+(?:\.\d+)?$/);
  if (m) return Number(t) * 60; // bare number = hours
  return null;
}
