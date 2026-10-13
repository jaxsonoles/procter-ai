/**
 * Turn Jev's typed judgments + code-extracted features into an hours range.
 *
 * Everything numeric happens here, in plain code you can read and tune:
 *  1. Typical-hours table per (task type × scope level), averaged over Jev's probability
 *     distributions (never interpolated from a single score — see Jev's "math using score" note).
 *  2. Multipliers for difficulty, research, multiple stages, group overhead, required reading.
 *  3. Explicit requirements (word/page counts, quiz time limits) blended in when present.
 *  4. Personal calibration (calibrate.ts) is applied later, on top of this base estimate.
 */
import type { CodeFeatures } from "./inputs.ts";
import type { TaskType } from "./questions.ts";

/** Plain, serializable snapshot of Jev's answers (stored in `estimates.judgments`). */
export interface Judgments {
  task_type: { choice: TaskType; confidence: number; probabilities: Record<TaskType, number> };
  scope: { score: number; confidence: number; probabilities: number[] };
  difficulty: { score: number; confidence: number; probabilities: number[] };
  research: number;
  group_work: number;
  multi_stage: number;
  needs_reading: number;
  external_platform: number;
  instructions_complete: number;
}

/**
 * Typical focused hours for an undergraduate, by task type and scope level 0..4.
 * Tune these to taste — calibration from your logged time corrects them over time.
 */
export const HOURS_TABLE: Record<TaskType, readonly [number, number, number, number, number]> = {
  essay: [1, 3, 6, 12, 25],
  problem_set: [0.75, 2, 4, 7, 12],
  programming: [1, 3, 6, 12, 25],
  lab_report: [1, 2.5, 5, 9, 15],
  project: [2, 5, 10, 20, 40],
  presentation: [1, 3, 6, 10, 18],
  discussion_post: [0.3, 0.75, 1.5, 2.5, 4],
  short_response: [0.25, 0.6, 1.2, 2.5, 4],
  reading: [0.5, 1, 2, 4, 7],
  online_quiz: [0.3, 0.6, 1, 1.5, 2.5],
  exam: [2, 4, 6, 10, 15],
  other: [0.5, 2, 4, 8, 15],
};

const WRITING_TYPES = new Set<TaskType>(["essay", "lab_report", "discussion_post", "short_response"]);
const WORDS_PER_PAGE = 300;
/** Drafting speed incl. planning + revision for academic writing. */
const WORDS_PER_HOUR = 250;

export interface BaseEstimate {
  taskType: TaskType;
  difficulty: number; // 0..4
  hoursLow: number;
  hoursMid: number;
  hoursHigh: number;
  notes: string[];
}

export function estimateHours(j: Judgments, f: CodeFeatures): BaseEstimate {
  const notes: string[] = [];

  // 1. Mixture over (type, scope): collect weighted outcomes for mean + percentiles.
  const outcomes: { hours: number; w: number }[] = [];
  for (const [type, pType] of Object.entries(j.task_type.probabilities) as [TaskType, number][]) {
    if (pType < 0.01) continue;
    j.scope.probabilities.forEach((pScope, lvl) => {
      if (pScope >= 0.01) outcomes.push({ hours: HOURS_TABLE[type][lvl]!, w: pType * pScope });
    });
  }
  if (!outcomes.length) outcomes.push({ hours: HOURS_TABLE.other[2], w: 1 });
  const total = outcomes.reduce((s, o) => s + o.w, 0);
  let mid = outcomes.reduce((s, o) => s + o.hours * o.w, 0) / total;
  let low = percentile(outcomes, 0.15);
  let high = percentile(outcomes, 0.85);

  // 2. Explicit requirements beat table guesses when present.
  const pWriting = sumProb(j.task_type.probabilities, WRITING_TYPES);
  const words = f.words ?? (f.pages ? f.pages * WORDS_PER_PAGE : null);
  if (words && pWriting >= 0.4) {
    const writingHours = words / WORDS_PER_HOUR;
    mid = 0.4 * mid + 0.6 * writingHours;
    low = Math.min(low, writingHours * 0.7);
    high = Math.max(high, writingHours * 1.5);
    notes.push(`~${words.toLocaleString()} words required`);
  }
  const pQuiz = j.task_type.probabilities.online_quiz ?? 0;
  if (f.quizMinutes && pQuiz >= 0.4) {
    const prep = 0.5 + 0.5 * j.difficulty.score;
    const quizHours = f.quizMinutes / 60 + prep;
    mid = 0.3 * mid + 0.7 * quizHours;
    low = Math.min(low, f.quizMinutes / 60);
    high = Math.max(high, quizHours * 1.5);
    notes.push(`${f.quizMinutes}-min time limit`);
  }
  if (f.problems && (j.task_type.probabilities.problem_set ?? 0) >= 0.4) {
    notes.push(`${f.problems} problems`);
  }

  // 3. Multipliers (applied to all three points).
  const d = j.difficulty.score; // 0..4
  let mult = 0.75 + 0.15 * d; // 0.75× routine … 1.35× very challenging
  mult *= 1 + 0.35 * j.research;
  mult *= 1 + 0.2 * j.multi_stage;
  mult *= 1 + 0.1 * j.group_work;
  if (j.research > 0.6) notes.push("needs outside research");
  if (j.multi_stage > 0.6) notes.push("multiple deliverables");
  if (j.group_work > 0.6) notes.push("group work");

  const readingType = j.task_type.probabilities.reading ?? 0;
  const readingExtra = 1.5 * j.needs_reading * (1 - readingType);
  if (j.needs_reading > 0.6) notes.push("substantial reading first");

  // 4. Uncertainty: low-confidence judgments and vague instructions widen the range.
  const vagueness = (1 - j.instructions_complete) * 0.5 + (1 - j.scope.confidence) * 0.3;
  if (j.instructions_complete < 0.5) notes.push("instructions look incomplete — check Canvas/attachments");
  if (j.external_platform > 0.6) notes.push("work happens on an external platform");

  const round = (x: number) => Math.max(0.25, Math.round(x * 4) / 4);
  const hoursMid = round(mid * mult + readingExtra);
  const hoursLow = round(Math.min(low * mult + readingExtra * 0.5, hoursMid) * (1 - 0.2 * vagueness));
  const hoursHigh = round(Math.max(high * mult + readingExtra * 1.5, hoursMid) * (1 + 0.6 * vagueness));

  return { taskType: j.task_type.choice, difficulty: d, hoursLow, hoursMid, hoursHigh, notes };
}

function percentile(outcomes: { hours: number; w: number }[], p: number): number {
  const sorted = [...outcomes].sort((a, b) => a.hours - b.hours);
  const total = sorted.reduce((s, o) => s + o.w, 0);
  let acc = 0;
  for (const o of sorted) {
    acc += o.w / total;
    if (acc >= p) return o.hours;
  }
  return sorted[sorted.length - 1]!.hours;
}

function sumProb(probs: Record<string, number>, keys: Set<string>): number {
  let s = 0;
  for (const [k, v] of Object.entries(probs)) if (keys.has(k)) s += v;
  return s;
}

export function difficultyLabel(d: number): string {
  return ["routine", "straightforward", "moderate", "challenging", "very challenging"][
    Math.min(4, Math.max(0, Math.round(d)))
  ]!;
}
