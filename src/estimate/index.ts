/**
 * Estimate time & difficulty for upcoming assignments with TypeSafe Jev.
 * Results are cached by input hash: Jev is only re-asked when the assignment
 * (instructions, attachments, rubric, points…) actually changes.
 */
import type { TypeSafeClient } from "@typesafe-ai/sdk";
import type { DB } from "../db/index.ts";
import { type AssignmentInput, buildAssignmentInput, type CodeFeatures } from "./inputs.ts";
import { type BaseEstimate, estimateHours, type Judgments } from "./model.ts";
import { estimateQuestions, type TaskType } from "./questions.ts";

/** Bump when questions or the hours model change in a way that should invalidate the cache. */
export const ESTIMATOR_VERSION = 1;

export type Judge = Pick<TypeSafeClient, "systemOne">;

export interface StoredEstimate extends BaseEstimate {
  assignmentId: number;
  judgments: Judgments;
  features: CodeFeatures & { notes: string[] };
  model: string;
  createdAt: string;
}

/** Ask Jev about one assignment and convert the typed answers into a plain snapshot. */
export async function judgeAssignment(judge: Judge, model: string, input: AssignmentInput): Promise<{ judgments: Judgments; model: string }> {
  const res = await judge.systemOne({ model, state: input.state, questions: estimateQuestions() });
  const a = res.answers;
  const levels = (p: Record<string, number>) =>
    Object.keys(p)
      .sort((x, y) => Number(x) - Number(y))
      .map((k) => p[k]!);
  return {
    model: res.model,
    judgments: {
      task_type: {
        choice: a.task_type.choice as TaskType,
        confidence: a.task_type.confidence,
        probabilities: { ...a.task_type.probabilities } as Record<TaskType, number>,
      },
      scope: { score: a.scope.score, confidence: a.scope.confidence, probabilities: levels(a.scope.probabilities) },
      difficulty: {
        score: a.difficulty.score,
        confidence: a.difficulty.confidence,
        probabilities: levels(a.difficulty.probabilities),
      },
      research: a.research.noul,
      group_work: a.group_work.noul,
      multi_stage: a.multi_stage.noul,
      needs_reading: a.needs_reading.noul,
      external_platform: a.external_platform.noul,
      instructions_complete: a.instructions_complete.noul,
    },
  };
}

export interface EstimateRunOptions {
  db: DB;
  judge: Judge;
  model: string;
  /** Assignment ids to estimate; default = all upcoming, unsubmitted assignments. */
  assignmentIds?: number[];
  courseId?: number;
  /** Only assignments due within this many days (default 60). */
  horizonDays?: number;
  force?: boolean;
  concurrency?: number;
  log?: (m: string) => void;
}

export async function runEstimates(opts: EstimateRunOptions) {
  const { db, judge, model, log = () => {} } = opts;
  const ids = opts.assignmentIds ?? upcomingAssignmentIds(db, { courseId: opts.courseId, horizonDays: opts.horizonDays ?? 60 });
  const result = { estimated: 0, cached: 0, failed: [] as string[], tokens: 0 };

  const queue = [...ids];
  const worker = async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      const input = buildAssignmentInput(db, id);
      if (!input) continue;
      const hash = `${ESTIMATOR_VERSION}:${input.inputHash}`;
      const prev = db.query(`SELECT input_hash FROM estimates WHERE assignment_id = $id`).get({ id }) as {
        input_hash: string;
      } | null;
      if (!opts.force && prev?.input_hash === hash) {
        result.cached++;
        continue;
      }
      try {
        const { judgments, model: usedModel } = await judgeAssignment(judge, model, input);
        saveEstimate(db, input, hash, usedModel, judgments);
        result.estimated++;
        log(`  ✓ ${input.course} › ${input.name}`);
      } catch (e) {
        result.failed.push(`${input.name}: ${(e as Error).message}`);
        log(`  ✗ ${input.name}: ${(e as Error).message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: opts.concurrency ?? 4 }, worker));
  return result;
}

export function saveEstimate(db: DB, input: AssignmentInput, hash: string, model: string, judgments: Judgments) {
  const base = estimateHours(judgments, input.features);
  db.query(
    `INSERT INTO estimates (assignment_id, input_hash, model, judgments, features, task_type, difficulty,
                            hours_low, hours_mid, hours_high, created_at)
     VALUES ($id, $hash, $model, $j, $f, $type, $d, $lo, $mid, $hi, $now)
     ON CONFLICT(assignment_id) DO UPDATE SET input_hash = excluded.input_hash, model = excluded.model,
       judgments = excluded.judgments, features = excluded.features, task_type = excluded.task_type,
       difficulty = excluded.difficulty, hours_low = excluded.hours_low, hours_mid = excluded.hours_mid,
       hours_high = excluded.hours_high, created_at = excluded.created_at`,
  ).run({
    id: input.assignmentId,
    hash,
    model,
    j: JSON.stringify(judgments),
    f: JSON.stringify({ ...input.features, notes: base.notes }),
    type: base.taskType,
    d: base.difficulty,
    lo: base.hoursLow,
    mid: base.hoursMid,
    hi: base.hoursHigh,
    now: new Date().toISOString(),
  });
}

export function getEstimate(db: DB, assignmentId: number): StoredEstimate | null {
  const r = db.query(`SELECT * FROM estimates WHERE assignment_id = $id`).get({ id: assignmentId }) as {
    assignment_id: number;
    model: string;
    judgments: string;
    features: string;
    task_type: TaskType;
    difficulty: number;
    hours_low: number;
    hours_mid: number;
    hours_high: number;
    created_at: string;
  } | null;
  if (!r) return null;
  const features = JSON.parse(r.features) as StoredEstimate["features"];
  return {
    assignmentId: r.assignment_id,
    model: r.model,
    judgments: JSON.parse(r.judgments),
    features,
    notes: features.notes ?? [],
    taskType: r.task_type,
    difficulty: r.difficulty,
    hoursLow: r.hours_low,
    hoursMid: r.hours_mid,
    hoursHigh: r.hours_high,
    createdAt: r.created_at,
  };
}

/** Unsubmitted, gradeable assignments due between now and the horizon. */
export function upcomingAssignmentIds(db: DB, o: { courseId?: number; horizonDays: number }): number[] {
  const now = new Date();
  const until = new Date(now.getTime() + o.horizonDays * 864e5);
  return (
    db
      .query(
        `SELECT id FROM v_assignments
         WHERE due_at >= $now AND due_at < $until
           AND submitted_at IS NULL AND IFNULL(submission_state, 'unsubmitted') = 'unsubmitted'
           AND NOT EXISTS (SELECT 1 FROM json_each(IFNULL(submission_types, '[]')) WHERE value IN ('none', 'not_graded'))
           ${o.courseId ? "AND course_id = $course" : ""}
         ORDER BY due_at`,
      )
      .all({ now: now.toISOString(), until: until.toISOString(), ...(o.courseId ? { course: o.courseId } : {}) }) as { id: number }[]
  ).map((r) => r.id);
}
