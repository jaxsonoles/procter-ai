/**
 * Assemble everything known about an assignment from the knowledge base:
 * the Jev state (text), plus numeric features that code extracts itself
 * (counting and arithmetic belong in code, not in the model).
 */
import type * as T from "../canvas/types.ts";
import type { DB } from "../db/index.ts";
import { courseName, getDocument, getObject, hashText, linksFrom } from "../db/repo.ts";
import { htmlToMarkdown } from "../extract/html.ts";

/** Jev's limit is 32k tokens for state + the longest question; stay well under (~4 chars/token). */
const MAX_INSTRUCTION_CHARS = 24_000;
const MAX_FILES_CHARS = 48_000;

export interface AssignmentInput {
  assignmentId: number;
  courseId: number;
  name: string;
  course: string;
  dueAt: string | null;
  submitted: boolean;
  /** Text state sent to Jev. */
  state: {
    assignment: {
      course: string;
      name: string;
      points_possible: number | null;
      grade_weight_percent: number | null;
      submission_types: string[];
      allowed_file_types: string[];
      rubric: string[];
      instructions: string;
    };
    attached_files: { name: string; text: string }[];
  };
  features: CodeFeatures;
  /** Changes whenever anything the estimate depends on changes. */
  inputHash: string;
}

export interface CodeFeatures {
  /** Largest explicit word requirement found (e.g. "1500-2000 words" → 2000). */
  words: number | null;
  /** Largest explicit page requirement found. */
  pages: number | null;
  /** Largest explicit count of problems/questions/exercises. */
  problems: number | null;
  /** Classic quiz time limit, if linked. */
  quizMinutes: number | null;
  points: number | null;
  gradeWeight: number | null;
  rubricCriteria: number;
  attachedFiles: number;
  instructionChars: number;
}

export function buildAssignmentInput(db: DB, assignmentId: number): AssignmentInput | null {
  const a = getObject<T.Assignment & { description?: string | null }>(db, "assignment", assignmentId);
  if (!a) return null;
  const courseId = Number(a.course_id);
  const group = a.assignment_group_id
    ? getObject<{ name: string; group_weight?: number | null }>(db, "assignment_group", a.assignment_group_id)
    : null;

  const instructions = htmlToMarkdown(a.description).slice(0, MAX_INSTRUCTION_CHARS);
  const files: { name: string; text: string }[] = [];
  let budget = MAX_FILES_CHARS;
  for (const fid of linksFrom(db, "assignment", assignmentId, "file")) {
    const doc = getDocument(db, "file", fid);
    if (!doc || budget <= 0) continue;
    // File docs are "<metadata header>\n\n---\n\n<text>"; Jev only needs the text.
    const text = doc.body.split("\n\n---\n\n").slice(1).join("\n\n").trim();
    if (!text || text.startsWith("_File not downloaded") || text.startsWith("_Downloaded but no text")) continue;
    const clipped = text.slice(0, budget);
    budget -= clipped.length;
    files.push({ name: doc.title, text: clipped });
  }

  let quizMinutes: number | null = null;
  for (const qid of linksFrom(db, "assignment", assignmentId, "quiz")) {
    const q = getObject<{ time_limit?: number | null }>(db, "quiz", qid);
    if (q?.time_limit) quizMinutes = q.time_limit;
  }

  const rubric = (a.rubric ?? []).map(
    (c) => `${c.description ?? "Criterion"} (${c.points ?? "?"} pts)${c.long_description ? `: ${c.long_description}` : ""}`,
  );
  const allText = [instructions, ...files.map((f) => f.text)].join("\n");
  const sub = a.submission;
  const submitted = !!(sub?.submitted_at || (sub?.workflow_state && sub.workflow_state !== "unsubmitted"));

  const state: AssignmentInput["state"] = {
    assignment: {
      course: courseName(db, courseId),
      name: a.name,
      points_possible: a.points_possible ?? null,
      grade_weight_percent: group?.group_weight ?? null,
      submission_types: (a.submission_types ?? []).map((s) => s.replace(/_/g, " ")),
      allowed_file_types: a.allowed_extensions ?? [],
      rubric,
      instructions: instructions || "(no instructions in Canvas)",
    },
    attached_files: files,
  };
  const features: CodeFeatures = {
    ...extractQuantities(allText),
    quizMinutes,
    points: a.points_possible ?? null,
    gradeWeight: group?.group_weight ?? null,
    rubricCriteria: rubric.length,
    attachedFiles: files.length,
    instructionChars: allText.length,
  };
  return {
    assignmentId,
    courseId,
    name: a.name,
    course: state.assignment.course,
    dueAt: a.due_at ?? null,
    submitted,
    state,
    features,
    inputHash: hashText(JSON.stringify(state)),
  };
}

/** Pull explicit length requirements out of instruction text. */
export function extractQuantities(text: string): Pick<CodeFeatures, "words" | "pages" | "problems"> {
  const max = (re: RegExp) => {
    let best: number | null = null;
    for (const m of text.matchAll(re)) {
      const nums = [m[1], m[2]].filter(Boolean).map((n) => Number(n!.replace(/,/g, "")));
      for (const n of nums) if (Number.isFinite(n) && n > 0 && (best === null || n > best)) best = n;
    }
    return best;
  };
  const range = String.raw`(\d[\d,]*)(?:\s*(?:-|–|—|to)\s*(\d[\d,]*))?`;
  const words = max(new RegExp(`${range}\\s*(?:\\+\\s*)?words?\\b`, "gi"));
  const pages = max(new RegExp(`${range}\\s*(?:\\+\\s*)?(?:full\\s+)?pages?\\b`, "gi"));
  const problems = max(new RegExp(`${range}\\s*(?:\\w+\\s+)?(?:problems|questions|exercises)\\b`, "gi"));
  return {
    words: words && words >= 50 && words <= 50_000 ? words : null,
    pages: pages && pages <= 100 ? pages : null,
    problems: problems && problems <= 200 ? problems : null,
  };
}
