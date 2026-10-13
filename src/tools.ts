/**
 * Knowledge-base tools shared by `procter ask/chat` (Claude tool use) and the MCP server.
 * Each tool = zod input schema + a function returning plain text (markdown) for the model.
 */
import { z } from "zod";
import type { DB } from "./db/index.ts";
import {
  courseName,
  DOC_KINDS,
  type DocKind,
  getDocument,
  getDocumentById,
  linksFrom,
  listCourses,
  resolveCourse,
} from "./db/repo.ts";
import type { Embedder } from "./rag/embed.ts";
import { kindLabel } from "./rag/indexer.ts";
import { search } from "./rag/search.ts";
import { config } from "./config.ts";
import { getEstimate } from "./estimate/index.ts";
import { difficultyLabel } from "./estimate/model.ts";
import { buildPlan } from "./estimate/plan.ts";
import { fmtDate } from "./sync/format.ts";

export interface ToolContext {
  db: DB;
  embedder: Embedder | null;
}

const MAX_DOC_CHARS = 60_000;

export interface ToolDef<S extends z.ZodObject = z.ZodObject> {
  description: string;
  input: S;
  run: (ctx: ToolContext, args: z.infer<S>) => string | Promise<string>;
}

function defineTool<S extends z.ZodObject>(def: ToolDef<S>): ToolDef<S> {
  return def;
}

const courseArg = z
  .string()
  .optional()
  .describe('Course filter: Canvas course id, course code, or part of the name (e.g. "CS 101", "biology").');

export const toolDefs = {
  list_courses: defineTool({
    description:
      "List every synced course with its id, code, term, current grade, and how many documents of each type are in the knowledge base. Call this first when the user refers to a class by a nickname.",
    input: z.object({}),
    run: (ctx) => {
      const courses = listCourses(ctx.db);
      if (!courses.length) return "No courses synced yet. Run `bun run sync`.";
      const counts = ctx.db
        .query(`SELECT course_id, kind, COUNT(*) n FROM documents GROUP BY course_id, kind`)
        .all() as { course_id: number | null; kind: string; n: number }[];
      return courses
        .map((c) => {
          const kinds = counts
            .filter((x) => x.course_id === c.id)
            .map((x) => `${x.kind}:${x.n}`)
            .join(" ");
          const grade = c.current_score != null ? ` | grade ${c.current_score}%${c.current_grade ? ` (${c.current_grade})` : ""}` : "";
          return `- **${c.name}** (id ${c.id}${c.course_code ? `, code ${c.course_code}` : ""}${c.term ? `, ${c.term}` : ""}${grade})\n  docs: ${kinds}`;
        })
        .join("\n");
    },
  }),

  search_knowledge_base: defineTool({
    description:
      "Hybrid keyword + semantic search over everything synced from Canvas: assignments, the text of attached PDFs/DOCX/PPTX files, syllabi, pages, modules, announcements, discussions (with replies), quizzes, calendar events, instructor contact info, grades, and inbox messages. Returns the best-matching passages with document ids you can open with get_document. Run several searches with different phrasings when the first doesn't answer the question.",
    input: z.object({
      query: z.string().describe("What to look for, in natural language or keywords."),
      course: courseArg,
      kinds: z
        .array(z.enum(DOC_KINDS as [DocKind, ...DocKind[]]))
        .optional()
        .describe("Restrict to document types, e.g. [\"assignment\",\"file\"] or [\"syllabus\"]."),
      limit: z.number().int().min(1).max(30).optional().describe("Max passages (default 8)."),
    }),
    run: async (ctx, a) => {
      const course = a.course ? resolveCourse(ctx.db, a.course) : null;
      if (a.course && !course) return `No course matches "${a.course}". Use list_courses to see options.`;
      const hits = await search(ctx.db, ctx.embedder, a.query, {
        courseIds: course ? [course.id] : undefined,
        kinds: a.kinds,
        limit: a.limit ?? 8,
      });
      if (!hits.length) return `No results for "${a.query}"${course ? ` in ${course.name}` : ""}.`;
      return hits
        .map(
          (h, i) =>
            `### [${i + 1}] ${kindLabel(h.kind)}: ${h.title}\ncourse: ${h.course} | document_id: ${h.documentId}${h.url ? ` | ${h.url}` : ""}\n\n${h.text}`,
        )
        .join("\n\n---\n\n");
    },
  }),

  get_document: defineTool({
    description:
      "Open the full text of a document by document_id (from search results). Use when a passage is cut off or you need the complete assignment/file/page.",
    input: z.object({ document_id: z.number().int() }),
    run: (ctx, a) => {
      const d = getDocumentById(ctx.db, a.document_id);
      if (!d) return `No document with id ${a.document_id}.`;
      return renderDoc(ctx.db, d.kind, d.title, d.course_id, d.url, d.body);
    },
  }),

  list_assignments: defineTool({
    description:
      "List assignments with due dates, points, and my submission status. Use for questions like 'what's due this week', 'what am I missing', 'what's left in Chem'. Dates are ISO (YYYY-MM-DD).",
    input: z.object({
      course: courseArg,
      status: z
        .enum(["upcoming", "unsubmitted", "missing", "past", "all"])
        .optional()
        .describe("upcoming = due in the future (default); unsubmitted = not yet turned in; missing = flagged missing by Canvas; past = due date passed; all."),
      due_after: z.string().optional().describe("Only assignments due on/after this date (YYYY-MM-DD)."),
      due_before: z.string().optional().describe("Only assignments due before this date (YYYY-MM-DD)."),
      limit: z.number().int().min(1).max(200).optional(),
    }),
    run: (ctx, a) => {
      const course = a.course ? resolveCourse(ctx.db, a.course) : null;
      if (a.course && !course) return `No course matches "${a.course}".`;
      const now = new Date().toISOString();
      const where: string[] = [];
      const p: Record<string, string | number> = { limit: a.limit ?? 50 };
      if (course) {
        where.push("course_id = $course");
        p.course = course.id;
      }
      const status = a.status ?? "upcoming";
      if (status === "upcoming") {
        where.push("due_at >= $now");
        p.now = now;
      } else if (status === "past") {
        where.push("due_at < $now");
        p.now = now;
      } else if (status === "unsubmitted") {
        where.push("(submitted_at IS NULL AND IFNULL(submission_state,'unsubmitted') IN ('unsubmitted'))");
      } else if (status === "missing") {
        where.push("missing = 1");
      }
      if (a.due_after) {
        where.push("due_at >= $after");
        p.after = new Date(a.due_after).toISOString();
      }
      if (a.due_before) {
        where.push("due_at < $before");
        p.before = new Date(a.due_before).toISOString();
      }
      const order = status === "past" ? "due_at DESC" : "due_at IS NULL, due_at ASC";
      const rows = ctx.db
        .query(`SELECT * FROM v_assignments ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ${order} LIMIT $limit`)
        .all(p) as {
        id: number;
        course_id: number;
        name: string;
        due_at: string | null;
        points_possible: number | null;
        submission_state: string | null;
        submitted_at: string | null;
        marked_done_at: string | null;
        score: number | null;
        missing: number | null;
        late: number | null;
      }[];
      if (!rows.length) return "No matching assignments.";
      return rows
        .map((r) => {
          const st = [
            r.marked_done_at ? "done" : r.submitted_at ? "submitted" : r.submission_state ?? "not submitted",
            r.missing ? "MISSING" : "",
            r.late ? "late" : "",
            r.score != null ? `score ${r.score}/${r.points_possible ?? "?"}` : "",
          ]
            .filter(Boolean)
            .join(", ");
          return `- **${r.name}** — ${courseName(ctx.db, r.course_id)} | due ${fmtDate(r.due_at)} | ${r.points_possible ?? "?"} pts | ${st} | assignment_id ${r.id}`;
        })
        .join("\n");
    },
  }),

  get_assignment: defineTool({
    description:
      "Get everything about one assignment: dates, points, grade weight, submission rules, rubric, feedback, full instructions, AND the full extracted text of every attached/linked file (many assignments only have instructions in a PDF/DOCX). Look up by assignment_id, or by name (+ optional course).",
    input: z.object({
      assignment_id: z.number().int().optional(),
      name: z.string().optional().describe("Assignment name or part of it, if id unknown."),
      course: courseArg,
    }),
    run: (ctx, a) => {
      let id = a.assignment_id;
      if (!id && a.name) {
        const course = a.course ? resolveCourse(ctx.db, a.course) : null;
        const row = ctx.db
          .query(
            `SELECT id FROM v_assignments WHERE name LIKE $n ${course ? "AND course_id = $c" : ""}
             ORDER BY (due_at >= $now) DESC, ABS(julianday(due_at) - julianday($now)) LIMIT 1`,
          )
          .get({ n: `%${a.name}%`, now: new Date().toISOString(), ...(course ? { c: course.id } : {}) }) as {
          id: number;
        } | null;
        id = row?.id;
      }
      if (!id) return "Assignment not found. Try list_assignments or search_knowledge_base.";
      const doc = getDocument(ctx.db, "assignment", id);
      if (!doc) return `Assignment ${id} is not in the knowledge base.`;
      const parts = [renderDoc(ctx.db, doc.kind, doc.title, doc.course_id, doc.url, doc.body)];
      const est = getEstimate(ctx.db, id);
      if (est) {
        parts.push(
          [
            "# Time estimate",
            "",
            `- ${est.hoursLow}–${est.hoursHigh} h (most likely ~${est.hoursMid} h, before personal calibration)`,
            `- Type: ${est.taskType.replace(/_/g, " ")} · difficulty: ${difficultyLabel(est.difficulty)}`,
            est.notes.length ? `- ${est.notes.join("; ")}` : "",
          ]
            .filter((l, i) => l || i === 1)
            .join("\n"),
        );
      }
      let budget = MAX_DOC_CHARS;
      for (const fid of linksFrom(ctx.db, "assignment", id, "file")) {
        const f = getDocument(ctx.db, "file", fid);
        if (!f) continue;
        const body = f.body.length > budget ? `${f.body.slice(0, budget)}\n…(truncated)` : f.body;
        budget -= body.length;
        parts.push(`# Attached file: ${f.title} (document_id ${f.id})\n\n${body}`);
        if (budget <= 0) break;
      }
      for (const kind of ["discussion", "quiz"] as const) {
        for (const oid of linksFrom(ctx.db, "assignment", id, kind)) {
          const d = getDocument(ctx.db, kind, oid);
          if (d) parts.push(`# Linked ${kind}: ${d.title} (document_id ${d.id})\n\n${d.body.slice(0, 8000)}`);
        }
      }
      return parts.join("\n\n=====\n\n");
    },
  }),

  workload_plan: defineTool({
    description:
      "The student's workload plan: for each upcoming unsubmitted assignment, the estimated hours (calibrated to the student's logged pace), difficulty, recommended start date, and a day-by-day schedule that accounts for overlapping deadlines. Use for 'when should I start X', 'how busy is my week', 'what should I work on today'. Only assignments that have been estimated (`bun run estimate`) appear.",
    input: z.object({
      course: courseArg,
      days: z.number().int().min(1).max(120).optional().describe("Look-ahead window in days (default 30)."),
    }),
    run: (ctx, a) => {
      const course = a.course ? resolveCourse(ctx.db, a.course) : null;
      if (a.course && !course) return `No course matches "${a.course}".`;
      const cfg = config();
      const plan = buildPlan(
        ctx.db,
        {
          hoursPerDay: cfg.STUDY_HOURS_PER_DAY,
          maxPerAssignmentPerDay: cfg.MAX_HOURS_PER_ASSIGNMENT_PER_DAY,
          bufferDays: cfg.START_BUFFER_DAYS,
        },
        { courseId: course?.id, horizonDays: a.days ?? 30 },
      );
      if (!plan.length) return "No estimated upcoming assignments. Run `bun run estimate` after syncing.";
      return plan
        .map((p) => {
          const days = Object.entries(p.schedule)
            .sort()
            .map(([d, h]) => `${d}: ${h}h`)
            .join(", ");
          return [
            `- **${p.name}** (${p.course}) — due ${fmtDate(p.dueAt)}`,
            `  start by **${p.recommendedStart}** [${p.status.replace(/_/g, " ")}] · est. ${p.estimate.low}–${p.estimate.high} h (plan ${p.hoursNeeded} h${p.hoursLogged ? `, ${p.hoursLogged} h logged` : ""}) · ${difficultyLabel(p.difficulty)} ${p.taskType.replace(/_/g, " ")}`,
            p.shortfall ? `  ⚠ ${p.shortfall} h won't fit before the deadline at the current daily capacity` : "",
            p.notes.length ? `  notes: ${p.notes.join("; ")}` : "",
            days ? `  schedule: ${days}` : "",
            `  assignment_id ${p.assignmentId}`,
          ]
            .filter(Boolean)
            .join("\n");
        })
        .join("\n");
    },
  }),

  course_overview: defineTool({
    description:
      "Overview of one course: instructors and contact info, grading weights, current grade, module outline, and the syllabus text.",
    input: z.object({ course: z.string().describe("Course id, code, or part of the name.") }),
    run: (ctx, a) => {
      const c = resolveCourse(ctx.db, a.course);
      if (!c) return `No course matches "${a.course}". Use list_courses.`;
      const docs = ctx.db
        .query(
          `SELECT kind, title, body FROM documents WHERE course_id = $c AND kind IN ('course','people','grades','syllabus','module')
           ORDER BY CASE kind WHEN 'course' THEN 0 WHEN 'people' THEN 1 WHEN 'grades' THEN 2 WHEN 'module' THEN 3 ELSE 4 END,
                    json_extract(meta, '$.position')`,
        )
        .all({ c: c.id }) as { kind: string; title: string; body: string }[];
      let out = docs.map((d) => `# ${d.title}\n\n${d.body}`).join("\n\n=====\n\n");
      if (out.length > MAX_DOC_CHARS) out = `${out.slice(0, MAX_DOC_CHARS)}\n…(truncated — use search_knowledge_base for specifics)`;
      return out || `Nothing synced for ${c.name} yet.`;
    },
  }),
} as const;

export type ToolName = keyof typeof toolDefs;

function renderDoc(db: DB, kind: string, title: string, courseId: number | null, url: string | null, body: string) {
  const text = body.length > MAX_DOC_CHARS ? `${body.slice(0, MAX_DOC_CHARS)}\n…(truncated)` : body;
  return `# ${kindLabel(kind)}: ${title}\ncourse: ${courseName(db, courseId)}${url ? ` | ${url}` : ""}\n\n${text}`;
}
