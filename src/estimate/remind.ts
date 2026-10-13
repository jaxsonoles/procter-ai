/**
 * Anti-procrastination reminders: notify (once per day per assignment) when it's time to
 * start something, and when an unsubmitted assignment is due within 24 hours.
 */
import type { DB } from "../db/index.ts";
import { fmtDate } from "../sync/format.ts";
import { buildPlan, localDay, type PlanItem, type PlanSettings } from "./plan.ts";

export interface Reminder {
  assignmentId: number;
  kind: "start" | "due_soon";
  title: string;
  body: string;
}

export function dueReminders(db: DB, s: PlanSettings): Reminder[] {
  const now = s.now ?? new Date();
  const today = localDay(now);
  const out: Reminder[] = [];
  for (const it of buildPlan(db, s)) {
    const hoursLeft = (new Date(it.dueAt).getTime() - now.getTime()) / 36e5;
    if (hoursLeft <= 24) {
      out.push({
        assignmentId: it.assignmentId,
        kind: "due_soon",
        title: `Due soon: ${it.name}`,
        body: `${it.course} — due ${fmtDate(it.dueAt)}. Est. ${range(it)} left.`,
      });
    } else if (it.recommendedStart <= today && it.hoursLogged === 0) {
      out.push({
        assignmentId: it.assignmentId,
        kind: "start",
        title: it.status === "at_risk" ? `Behind: start ${it.name} now` : `Start today: ${it.name}`,
        body: `${it.course} — est. ${range(it)}, due ${fmtDate(it.dueAt)}.${it.schedule[today] ? ` Plan: ${it.schedule[today]}h today.` : ""}`,
      });
    }
  }
  // Drop anything already sent today.
  const sent = db.query(`SELECT 1 FROM reminders_sent WHERE assignment_id = $id AND kind = $kind AND sent_on = $day`);
  return out.filter((r) => !sent.get({ id: r.assignmentId, kind: r.kind, day: today }));
}

export function markSent(db: DB, r: Reminder, now = new Date()) {
  db.query(`INSERT OR IGNORE INTO reminders_sent (assignment_id, kind, sent_on) VALUES ($id, $kind, $day)`).run({
    id: r.assignmentId,
    kind: r.kind,
    day: localDay(now),
  });
}

function range(it: PlanItem): string {
  return it.estimate.low === it.estimate.high ? `${it.estimate.mid}h` : `${it.estimate.low}–${it.estimate.high}h`;
}
