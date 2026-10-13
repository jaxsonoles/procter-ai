/**
 * The judgments we ask TypeSafe Jev about each assignment.
 *
 * Each question is one narrow, snap judgment over the same state, all sent in a single
 * request. Jev never does arithmetic or date math here — code turns these typed
 * probabilities into hours and start dates (see model.ts / plan.ts).
 */
import { choice, noul, score } from "@typesafe-ai/sdk";

/** Hours tables in model.ts are keyed by these labels — keep them in sync. */
export const TASK_TYPES = {
  essay: "Write a paper, essay, or report in prose (argumentative, research, analytical, or reflective writing).",
  problem_set: "Solve a set of math, science, statistics, or engineering problems or exercises.",
  programming: "Write, debug, or submit computer code or a software program.",
  lab_report: "Carry out or analyze a lab or experiment and write up the results.",
  project: "A multi-part project (design, build, group project, portfolio, case study) that goes beyond a single paper or problem set.",
  presentation: "Prepare and deliver a presentation, slide deck, recorded video, or poster.",
  discussion_post: "Write a discussion board post and/or reply to classmates' posts.",
  short_response: "A brief written response, worksheet, reflection, survey, or form that takes little effort.",
  reading: "Read or watch assigned material, with no substantial written product.",
  online_quiz: "Take a quiz or test online (in Canvas or on another website).",
  exam: "An in-person exam or test; the work for the student is studying for it.",
  other: "None of the above, or the information given does not say what the work is.",
} as const;
export type TaskType = keyof typeof TASK_TYPES;

export const SCOPE_LEVELS = [
  "Very small: a few short answers, one short post, or a single quick task.",
  "Small: one short deliverable, such as about 1-2 pages of writing, a handful of problems, or a short worksheet.",
  "Moderate: a typical homework or paper, such as about 3-5 pages, 10-20 problems, or a small program.",
  "Large: a substantial multi-part assignment, such as about 6-10 pages, a long problem set, a multi-part program, or a full lab report.",
  "Very large: a major project or research paper meant to take weeks, such as 10+ pages or a complete software, design, or research project.",
] as const;

export const DIFFICULTY_LEVELS = [
  "Routine: recall facts or follow clearly given steps.",
  "Straightforward: apply concepts directly the way they were taught.",
  "Moderate: understand concepts and apply them to new problems, or build a supported argument.",
  "Challenging: multi-step reasoning, combining several ideas, or original analysis.",
  "Very challenging: open-ended, advanced, or original work with little guidance.",
] as const;

export function estimateQuestions() {
  return {
    task_type: choice(
      "What kind of work does `assignment` mainly ask the student to do? Use `assignment.instructions`, `assignment.submission_types`, and `attached_files`.",
      TASK_TYPES,
    ),
    scope: score(
      "How much work must the student produce for `assignment`, judged from `assignment.instructions` and `attached_files`? Judge the amount of work, not how hard it is.",
      SCOPE_LEVELS,
    ),
    difficulty: score(
      "How intellectually demanding is `assignment` for a typical student in this course? Judge how hard the thinking is, not how long it takes.",
      DIFFICULTY_LEVELS,
    ),
    research: noul(
      "Does `assignment` require the student to find and use outside sources (research or citations beyond the provided course materials)?",
    ),
    group_work: noul("Is `assignment` done in a group or with a partner?"),
    multi_stage: noul(
      "Does `assignment` have several separate deliverables, drafts, or milestones (for example a proposal, a draft, and a final version)?",
    ),
    needs_reading: noul(
      "Must the student read or watch a substantial amount of material (such as a chapter, several articles, or a long video) before or while doing `assignment`?",
    ),
    external_platform: noul(
      "Is the actual work for `assignment` done on an outside website or tool (such as McGraw Hill Connect, Pearson Mastering, WebAssign, zyBooks, or Gradescope) rather than described in `assignment.instructions` or `attached_files`?",
    ),
    instructions_complete: noul(
      "Do `assignment.instructions` and `attached_files` explain what the student must produce clearly enough to start working?",
      {
        true: "The deliverable and its requirements are stated.",
        false: "The deliverable is missing, vague, or only referenced (e.g. 'see handout') without the details being present.",
      },
    ),
  };
}

export type EstimateQuestions = ReturnType<typeof estimateQuestions>;
