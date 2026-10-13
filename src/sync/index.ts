/**
 * Canvas → knowledge base harvester.
 *
 * For every course it pulls everything a student token can see, archives the raw JSON
 * (canvas_objects), and writes one readable markdown "document" per item for search.
 * Hidden/disabled tabs (401/403/404) are skipped per-section without failing the sync,
 * and documents are only pruned for sections that were fetched successfully.
 */
import type { CanvasClient } from "../canvas/client.ts";
import { CanvasHttpError } from "../canvas/client.ts";
import * as T from "../canvas/types.ts";
import type { Config } from "../config.ts";
import type { DB } from "../db/index.ts";
import {
  addLink,
  courseName,
  type DocInput,
  type DocKind,
  pruneDocuments,
  saveObject,
  upsertDocument,
} from "../db/repo.ts";
import { findExternalLinks, findFileRefs, htmlToMarkdown } from "../extract/html.ts";
import { processFiles, type FileTask } from "./files.ts";
import { fields, fmtDate, joinBlocks, section } from "./format.ts";

export interface SyncOptions {
  db: DB;
  client: CanvasClient;
  cfg: Config;
  log: (msg: string) => void;
  /** Only sync these course ids (overrides config). */
  courseIds?: number[];
  /** Skip downloading/extracting files. */
  skipFiles?: boolean;
}

export interface SyncSummary {
  courses: number;
  documents: Record<string, number>;
  files: { extracted: number; skipped: number; errors: number; unchanged: number };
  unavailable: string[];
  errors: string[];
  requests: number;
}

export async function syncAll(opts: SyncOptions): Promise<SyncSummary> {
  const { db, client, cfg, log } = opts;
  const summary: SyncSummary = {
    courses: 0,
    documents: {},
    files: { extracted: 0, skipped: 0, errors: 0, unchanged: 0 },
    unavailable: [],
    errors: [],
    requests: 0,
  };
  const run = db
    .query(`INSERT INTO sync_runs (started_at) VALUES ($t) RETURNING id`)
    .get({ t: new Date().toISOString() }) as { id: number };

  const ctx: Ctx = { ...opts, summary, files: new Map(), canvasHost: new URL(cfg.CANVAS_BASE_URL).host };

  // ── user ────────────────────────────────────────────────────────────
  const profile = await client.get<Record<string, unknown>>("/users/self/profile");
  saveObject(db, "profile", "self", null, profile);
  log(`Signed in as ${String(profile.name ?? profile.short_name ?? "unknown")}`);

  // ── courses ─────────────────────────────────────────────────────────
  const include = [
    "syllabus_body", "term", "teachers", "total_scores", "public_description",
    "course_image", "sections", "course_progress", "tabs", "concluded",
  ];
  const rawCourses = await client.list("/courses", {
    "include[]": include,
    ...(cfg.CANVAS_COURSE_SCOPE === "active" ? { enrollment_state: "active" } : { "state[]": ["available", "completed"] }),
  });
  const wanted = opts.courseIds?.length ? opts.courseIds : cfg.CANVAS_COURSE_IDS;
  const courses = T.parseMany(T.Course, rawCourses).filter(
    (c) => !(c as { access_restricted_by_date?: boolean }).access_restricted_by_date && (!wanted.length || wanted.includes(c.id)),
  );
  log(`Found ${courses.length} course(s)`);

  for (const course of courses) {
    // Save course row first so courseName() works for documents in this course.
    saveObject(db, "course", course.id, course.id, rawCourses.find((r) => (r as { id: number }).id === course.id));
    log(`\n▸ ${courseName(db, course.id)}`);
    await syncCourse(ctx, course);
    summary.courses++;
  }

  // ── account-wide ────────────────────────────────────────────────────
  await step(ctx, null, "conversations", async () => syncConversations(ctx));
  await step(ctx, null, "groups", async () => {
    for (const g of await client.list<{ id: number }>("/users/self/groups")) saveObject(db, "group", g.id, null, g);
  });

  // ── files (attachments are often where the real assignment instructions live) ──
  if (!opts.skipFiles && ctx.files.size) {
    log(`\nProcessing ${ctx.files.size} file(s)…`);
    const r = await processFiles(ctx, [...ctx.files.values()]);
    summary.files = r;
    summary.documents.file = (summary.documents.file ?? 0) + r.extracted + r.unchanged;
  }

  summary.requests = client.requestCount;
  db.query(`UPDATE sync_runs SET finished_at = $t, summary = $s WHERE id = $id`).run({
    t: new Date().toISOString(),
    s: JSON.stringify(summary),
    id: run.id,
  });
  return summary;
}

// ───────────────────────────────────────────────────────────────────────────

export interface Ctx extends SyncOptions {
  summary: SyncSummary;
  /** file id → discovery info (who references it). */
  files: Map<number, FileTask>;
  canvasHost: string;
}

/** Run one section; swallow "not available to students" errors, record others. */
async function step(ctx: Ctx, courseId: number | null, name: string, fn: () => Promise<void>): Promise<boolean> {
  try {
    await fn();
    return true;
  } catch (e) {
    const where = courseId ? `${courseId}/${name}` : name;
    if (e instanceof CanvasHttpError && e.isUnavailable) {
      ctx.summary.unavailable.push(where);
      ctx.log(`  · ${name}: not available (${e.status})`);
    } else {
      ctx.summary.errors.push(`${where}: ${(e as Error).message}`);
      ctx.log(`  ✗ ${name}: ${(e as Error).message}`);
    }
    return false;
  }
}

function writeDocs(ctx: Ctx, kind: DocKind, courseId: number | null, docs: DocInput[], prune: boolean) {
  const keep = new Set<string>();
  const base = ctx.cfg.CANVAS_BASE_URL;
  ctx.db.transaction(() => {
    for (const d of docs) {
      // Canvas rich content uses host-relative links; make them clickable.
      d.body = d.body.replace(/\]\(\//g, `](${base}/`);
      if (d.url?.startsWith("/")) d.url = `${base}${d.url}`;
      upsertDocument(ctx.db, d);
      keep.add(d.sourceId);
    }
    if (prune) pruneDocuments(ctx.db, kind, courseId, keep);
  })();
  ctx.summary.documents[kind] = (ctx.summary.documents[kind] ?? 0) + docs.length;
  if (docs.length) ctx.log(`  ✓ ${kind}: ${docs.length}`);
}

/** Remember files referenced from rich-content HTML (and link them to the referencing item). */
function collectFiles(ctx: Ctx, html: string | null | undefined, courseId: number, from: { kind: string; id: string | number }) {
  const ids: number[] = [];
  for (const ref of findFileRefs(html)) {
    queueFile(ctx, ref.fileId, ref.courseId ?? courseId, from);
    const task = ctx.files.get(ref.fileId);
    if (task && ref.name && !task.name) task.name = ref.name;
    ids.push(ref.fileId);
  }
  return ids;
}

function queueFile(ctx: Ctx, fileId: number, courseId: number, from?: { kind: string; id: string | number }, meta?: T.Attachment) {
  const existing = ctx.files.get(fileId);
  if (existing) {
    existing.meta ??= meta;
  } else {
    ctx.files.set(fileId, { fileId, courseId, meta });
  }
  if (from) addLink(ctx.db, from.kind, from.id, "file", fileId);
}

// ───────────────────────────────────────────────────────────────────────────

async function syncCourse(ctx: Ctx, course: T.Course) {
  const { db, client } = ctx;
  const cid = course.id;
  const cname = courseName(db, cid);
  const base = `/courses/${cid}`;

  // Lookups populated by earlier sections and used by later ones.
  const groups = new Map<number, T.AssignmentGroup>();
  const moduleOf = new Map<string, string>(); // "Assignment:123" → module name
  const pageUrls = new Set<string>();
  let tabs: T.Tab[] = [];
  let sections: { name: string }[] = [];
  let staff: T.UserRef[] = [];

  await step(ctx, cid, "tabs", async () => {
    const raw = await client.list(`${base}/tabs`);
    raw.forEach((t) => saveObject(db, "tab", `${cid}:${(t as { id: string }).id}`, cid, t));
    tabs = T.parseMany(T.Tab, raw);
  });
  await step(ctx, cid, "sections", async () => {
    const raw = await client.list(`${base}/sections`);
    raw.forEach((s) => saveObject(db, "section", (s as { id: number }).id, cid, s));
    sections = T.parseMany(T.Section, raw);
  });

  // ── people / contact info ──
  const peopleOk = await step(ctx, cid, "people", async () => {
    const raw = await client.list(`${base}/users`, {
      "enrollment_type[]": ["teacher", "ta", "designer"],
      "include[]": ["email", "enrollments", "bio", "avatar_url", "pronouns"],
    });
    staff = T.parseMany(T.UserRef, raw);
    raw.forEach((u) => saveObject(db, "user", `${cid}:${(u as { id: number }).id}`, cid, u));
  });
  if (!peopleOk && course.teachers?.length) staff = course.teachers as T.UserRef[];
  writeDocs(ctx, "people", cid, staff.length ? [peopleDoc(cid, cname, staff)] : [], peopleOk);

  // ── assignment groups (grading weights) ──
  await step(ctx, cid, "assignment_groups", async () => {
    const raw = await client.list(`${base}/assignment_groups`);
    for (const g of T.parseMany(T.AssignmentGroup, raw)) groups.set(g.id, g);
    raw.forEach((g) => saveObject(db, "assignment_group", (g as { id: number }).id, cid, g));
  });

  // ── modules (structure of the course; also where students find most content) ──
  const moduleDocs: DocInput[] = [];
  const modulesOk = await step(ctx, cid, "modules", async () => {
    const raw = await client.list(`${base}/modules`, { "include[]": ["items", "content_details"] });
    for (const m of T.parseMany(T.Module, raw)) {
      let items = m.items ?? [];
      if (!m.items || (m.items_count ?? 0) > items.length) {
        items = T.parseMany(T.ModuleItem, await client.list(`${base}/modules/${m.id}/items`, { "include[]": ["content_details"] }));
      }
      saveObject(db, "module", m.id, cid, { ...m, items });
      for (const it of items) {
        saveObject(db, "module_item", it.id, cid, it);
        if (it.content_id) moduleOf.set(`${it.type}:${it.content_id}`, m.name);
        if (it.type === "Page" && it.page_url) {
          pageUrls.add(it.page_url);
          moduleOf.set(`Page:${it.page_url}`, m.name);
        }
        if (it.type === "File" && it.content_id) queueFile(ctx, it.content_id, cid, { kind: "module", id: m.id });
      }
      moduleDocs.push(moduleDoc(cid, cname, m, items));
    }
  });
  writeDocs(ctx, "module", cid, moduleDocs, modulesOk);

  // ── files listing (may be hidden; module/HTML references still get picked up) ──
  await step(ctx, cid, "files", async () => {
    const raw = await client.list(`${base}/files`);
    for (const f of T.parseMany(T.Attachment, raw)) queueFile(ctx, f.id, cid, undefined, f);
    const folders = await client.list(`${base}/folders`).catch(() => []);
    folders.forEach((f) => saveObject(db, "folder", (f as { id: number }).id, cid, f));
  });

  // ── submissions + feedback (comments, rubric assessment) ──
  const feedback = new Map<number, T.Submission>();
  await step(ctx, cid, "submissions", async () => {
    const raw = await client.list(`${base}/students/submissions`, {
      "student_ids[]": ["self"],
      "include[]": ["submission_comments", "rubric_assessment", "assignment"],
    });
    for (const s of T.parseMany(T.Submission, raw)) if (s.assignment_id) feedback.set(s.assignment_id, s);
    raw.forEach((s) => {
      const sub = s as { id?: number; assignment_id?: number };
      saveObject(db, "submission", sub.id ?? `a${sub.assignment_id}`, cid, s);
    });
  });

  // ── assignments ──
  const assignmentDocs: DocInput[] = [];
  const assignments: T.Assignment[] = [];
  const assignmentsOk = await step(ctx, cid, "assignments", async () => {
    const raw = await client.list(`${base}/assignments`, {
      "include[]": ["submission", "all_dates", "overrides", "score_statistics", "can_submit"],
      order_by: "due_at",
    });
    raw.forEach((a) => saveObject(db, "assignment", (a as { id: number }).id, cid, a));
    for (const a of T.parseMany(T.Assignment, raw)) {
      assignments.push(a);
      const fileIds = collectFiles(ctx, a.description, cid, { kind: "assignment", id: a.id });
      assignmentDocs.push(
        assignmentDoc(ctx, cid, cname, a, {
          group: a.assignment_group_id ? groups.get(a.assignment_group_id) : undefined,
          module: moduleOf.get(`Assignment:${a.id}`) ?? (a.quiz_id ? moduleOf.get(`Quiz:${a.quiz_id}`) : undefined),
          submission: feedback.get(a.id) ?? a.submission ?? undefined,
          fileIds,
        }),
      );
    }
  });
  writeDocs(ctx, "assignment", cid, assignmentDocs, assignmentsOk);

  // ── grades summary ──
  writeDocs(ctx, "grades", cid, [gradesDoc(cid, cname, course, assignments, groups, feedback)], assignmentsOk);

  // ── course overview + syllabus ──
  writeDocs(ctx, "course", cid, [courseDoc(cid, cname, course, staff, groups, tabs, sections)], true);
  const syllabusFiles = collectFiles(ctx, course.syllabus_body, cid, { kind: "syllabus", id: cid });
  writeDocs(
    ctx,
    "syllabus",
    cid,
    course.syllabus_body?.trim()
      ? [
          {
            kind: "syllabus",
            sourceId: String(cid),
            courseId: cid,
            title: `Syllabus — ${cname}`,
            url: `${ctx.cfg.CANVAS_BASE_URL}/courses/${cid}/assignments/syllabus`,
            body: joinBlocks(htmlToMarkdown(course.syllabus_body), linkList(course.syllabus_body, ctx.canvasHost)),
            meta: { file_ids: syllabusFiles },
          },
        ]
      : [],
    true,
  );

  // ── pages (wiki) ──
  const pageDocs: DocInput[] = [];
  let pagesListed = await step(ctx, cid, "pages", async () => {
    for (const p of await client.list<{ url: string }>(`${base}/pages`)) pageUrls.add(p.url);
  });
  await step(ctx, cid, "front_page", async () => {
    const fp = await client.get<{ url: string }>(`${base}/front_page`);
    pageUrls.add(fp.url);
  });
  for (const url of pageUrls) {
    const ok = await step(ctx, cid, `page ${url}`, async () => {
      const raw = await client.get(`${base}/pages/${encodeURIComponent(url)}`);
      const p = T.Page.parse(raw);
      saveObject(db, "page", `${cid}:${p.url}`, cid, raw);
      const fileIds = collectFiles(ctx, p.body, cid, { kind: "page", id: `${cid}:${p.url}` });
      pageDocs.push({
        kind: "page",
        sourceId: `${cid}:${p.url}`,
        courseId: cid,
        title: p.title,
        url: p.html_url,
        updatedAt: p.updated_at,
        body: joinBlocks(
          fields([
            ["Module", moduleOf.get(`Page:${p.url}`)],
            ["Front page", p.front_page ? "yes" : undefined],
            ["Updated", fmtDate(p.updated_at)],
          ]),
          htmlToMarkdown(p.body) || "_(empty page)_",
          linkList(p.body, ctx.canvasHost),
        ),
        meta: { file_ids: fileIds },
      });
    });
    if (!ok) pagesListed = false; // don't prune on partial failure
  }
  writeDocs(ctx, "page", cid, pageDocs, pagesListed);

  // ── announcements ──
  const annDocs: DocInput[] = [];
  const annOk = await step(ctx, cid, "announcements", async () => {
    const raw = await client.list(`/announcements`, {
      "context_codes[]": [`course_${cid}`],
      start_date: "2000-01-01",
      end_date: new Date(Date.now() + 365 * 864e5).toISOString().slice(0, 10),
    });
    for (const a of T.parseMany(T.DiscussionTopic, raw)) {
      saveObject(db, "announcement", a.id, cid, raw.find((r) => (r as { id: number }).id === a.id));
      const fileIds = collectFiles(ctx, a.message, cid, { kind: "announcement", id: a.id });
      for (const att of a.attachments ?? []) queueFile(ctx, att.id, cid, { kind: "announcement", id: a.id }, att);
      annDocs.push({
        kind: "announcement",
        sourceId: String(a.id),
        courseId: cid,
        title: a.title,
        url: a.html_url,
        updatedAt: a.posted_at,
        body: joinBlocks(
          fields([
            ["Posted", fmtDate(a.posted_at ?? a.delayed_post_at)],
            ["Author", a.author?.display_name ?? a.user_name],
            ["Attachments", (a.attachments ?? []).map((x) => x.display_name ?? x.filename)],
          ]),
          htmlToMarkdown(a.message),
          linkList(a.message, ctx.canvasHost),
        ),
        meta: { file_ids: [...fileIds, ...(a.attachments ?? []).map((x) => x.id)], posted_at: a.posted_at },
      });
    }
  });
  writeDocs(ctx, "announcement", cid, annDocs, annOk);

  // ── discussions (with replies — instructors often answer questions here) ──
  const discDocs: DocInput[] = [];
  const discOk = await step(ctx, cid, "discussions", async () => {
    const raw = await client.list(`${base}/discussion_topics`);
    for (const d of T.parseMany(T.DiscussionTopic, raw)) {
      if (d.is_announcement) continue;
      saveObject(db, "discussion", d.id, cid, raw.find((r) => (r as { id: number }).id === d.id));
      let replies = "";
      try {
        const view = await client.get<DiscussionView>(`${base}/discussion_topics/${d.id}/view`);
        saveObject(db, "discussion_view", d.id, cid, view);
        replies = renderReplies(view);
      } catch (e) {
        if (!(e instanceof CanvasHttpError && e.isUnavailable)) throw e;
      }
      const fileIds = collectFiles(ctx, d.message, cid, { kind: "discussion", id: d.id });
      for (const att of d.attachments ?? []) queueFile(ctx, att.id, cid, { kind: "discussion", id: d.id }, att);
      discDocs.push({
        kind: "discussion",
        sourceId: String(d.id),
        courseId: cid,
        title: d.title,
        url: d.html_url,
        updatedAt: d.last_reply_at ?? d.posted_at,
        body: joinBlocks(
          fields([
            ["Posted", fmtDate(d.posted_at)],
            ["Author", d.author?.display_name ?? d.user_name],
            ["Graded", d.assignment_id ? `yes (assignment ${d.assignment_id})` : undefined],
            ["Module", moduleOf.get(`Discussion:${d.id}`)],
            ["Replies", d.discussion_subentry_count],
          ]),
          htmlToMarkdown(d.message),
          section("Replies", replies),
        ),
        meta: { file_ids: fileIds, assignment_id: d.assignment_id },
      });
      if (d.assignment_id) addLink(db, "assignment", d.assignment_id, "discussion", d.id);
    }
  });
  writeDocs(ctx, "discussion", cid, discDocs, discOk);

  // ── quizzes (classic) ──
  const quizDocs: DocInput[] = [];
  const quizOk = await step(ctx, cid, "quizzes", async () => {
    const raw = await client.list(`${base}/quizzes`);
    for (const q of T.parseMany(T.Quiz, raw)) {
      saveObject(db, "quiz", q.id, cid, raw.find((r) => (r as { id: number }).id === q.id));
      const fileIds = collectFiles(ctx, q.description, cid, { kind: "quiz", id: q.id });
      quizDocs.push({
        kind: "quiz",
        sourceId: String(q.id),
        courseId: cid,
        title: q.title,
        url: q.html_url,
        body: joinBlocks(
          fields([
            ["Type", q.quiz_type],
            ["Due", fmtDate(q.due_at)],
            ["Available", q.unlock_at ? `${fmtDate(q.unlock_at)} → ${fmtDate(q.lock_at)}` : undefined],
            ["Time limit", q.time_limit ? `${q.time_limit} min` : "none"],
            ["Questions", q.question_count],
            ["Points", q.points_possible],
            ["Attempts allowed", q.allowed_attempts === -1 ? "unlimited" : q.allowed_attempts],
            ["Module", moduleOf.get(`Quiz:${q.id}`)],
          ]),
          htmlToMarkdown(q.description),
        ),
        meta: { file_ids: fileIds, assignment_id: q.assignment_id, due_at: q.due_at },
      });
      if (q.assignment_id) addLink(db, "assignment", q.assignment_id, "quiz", q.id);
    }
  });
  writeDocs(ctx, "quiz", cid, quizDocs, quizOk);

  // ── calendar events (exams, office hours, class sessions) ──
  const eventDocs: DocInput[] = [];
  const evOk = await step(ctx, cid, "calendar_events", async () => {
    const raw = await client.list(`/calendar_events`, {
      "context_codes[]": [`course_${cid}`],
      type: "event",
      all_events: true,
    });
    for (const ev of T.parseMany(T.CalendarEvent, raw)) {
      saveObject(db, "calendar_event", ev.id, cid, raw.find((r) => String((r as { id: unknown }).id) === ev.id));
      eventDocs.push({
        kind: "event",
        sourceId: ev.id,
        courseId: cid,
        title: ev.title,
        url: ev.html_url,
        body: joinBlocks(
          fields([
            ["Starts", fmtDate(ev.start_at)],
            ["Ends", fmtDate(ev.end_at)],
            ["All day", ev.all_day ? "yes" : undefined],
            ["Location", [ev.location_name, ev.location_address].filter(Boolean).join(", ")],
          ]),
          htmlToMarkdown(ev.description),
        ),
        meta: { start_at: ev.start_at },
      });
    }
  });
  writeDocs(ctx, "event", cid, eventDocs, evOk);

  // ── misc archive-only endpoints ──
  for (const [kind, path] of [
    ["enrollment", `${base}/enrollments?user_id=self`],
    ["external_tool", `${base}/external_tools`],
    ["rubric", `${base}/rubrics`],
    ["grading_standard", `${base}/grading_standards`],
  ] as const) {
    await step(ctx, cid, kind, async () => {
      const [p, q] = path.split("?");
      const query = Object.fromEntries(new URLSearchParams(q ?? ""));
      for (const o of await client.list<{ id: number }>(p!, query)) saveObject(db, kind, o.id, cid, o);
    });
  }
}

// ── account-wide: inbox ─────────────────────────────────────────────────────

async function syncConversations(ctx: Ctx) {
  const { db, client } = ctx;
  const docs: DocInput[] = [];
  const list = await client.list<{ id: number }>(`/conversations`, { "include[]": ["participant_avatars"] });
  for (const c of list) {
    const full = T.Conversation.parse(await client.get(`/conversations/${c.id}`));
    saveObject(db, "conversation", c.id, null, full);
    const m = full.context_code?.match(/^course_(\d+)$/);
    const courseId = m ? Number(m[1]) : null;
    const names = new Map((full.participants ?? []).map((p) => [p.id, p.name ?? `user ${p.id}`]));
    const msgs = [...(full.messages ?? [])]
      .reverse()
      .map((msg) => `**${names.get(msg.author_id ?? -1) ?? "unknown"}** (${fmtDate(msg.created_at)}):\n${msg.body ?? ""}`)
      .join("\n\n---\n\n");
    docs.push({
      kind: "conversation",
      sourceId: String(c.id),
      courseId: courseId && isKnownCourse(db, courseId) ? courseId : null,
      title: full.subject || "(no subject)",
      url: `${ctx.cfg.CANVAS_BASE_URL}/conversations#filter=type=inbox`,
      updatedAt: full.last_message_at,
      body: joinBlocks(
        fields([
          ["Course", full.context_name],
          ["Participants", (full.participants ?? []).map((p) => p.name ?? "")],
          ["Last message", fmtDate(full.last_message_at)],
        ]),
        msgs,
      ),
    });
  }
  // Conversations aren't per-course for pruning purposes; prune across all.
  const keep = new Set(docs.map((d) => d.sourceId));
  ctx.db.transaction(() => {
    for (const d of docs) upsertDocument(db, d);
    const rows = db.query(`SELECT id, source_id FROM documents WHERE kind = 'conversation'`).all() as {
      id: number;
      source_id: string;
    }[];
    for (const r of rows) if (!keep.has(r.source_id)) db.query(`DELETE FROM documents WHERE id = $id`).run({ id: r.id });
  })();
  ctx.summary.documents.conversation = docs.length;
  ctx.log(`✓ inbox conversations: ${docs.length}`);
}

function isKnownCourse(db: DB, id: number) {
  return !!db.query(`SELECT 1 FROM canvas_objects WHERE kind='course' AND id=$id`).get({ id: String(id) });
}

// ── document builders ───────────────────────────────────────────────────────

function personLine(u: T.UserRef): string {
  const role = u.enrollments?.map((e) => (e.type ?? e.role ?? "").replace(/Enrollment$/, "")).filter(Boolean);
  return fields([
    ["Name", u.name ?? u.display_name ?? u.short_name],
    ["Role", role?.length ? [...new Set(role)].join(", ") : "Teacher"],
    ["Email", u.email ?? u.login_id],
    ["Pronouns", u.pronouns],
    ["Bio", u.bio],
    ["Profile", u.html_url],
  ]);
}

function peopleDoc(cid: number, cname: string, staff: T.UserRef[]): DocInput {
  return {
    kind: "people",
    sourceId: String(cid),
    courseId: cid,
    title: `Instructors, TAs & contact info — ${cname}`,
    body: staff.map((u) => `### ${u.name ?? u.display_name ?? "Unknown"}\n${personLine(u)}`).join("\n\n"),
  };
}

function moduleDoc(cid: number, cname: string, m: T.Module, items: T.ModuleItem[]): DocInput {
  const lines = items.map((it) => {
    const indent = "  ".repeat(it.indent ?? 0);
    if (it.type === "SubHeader") return `${indent}**${it.title}**`;
    const extra = [
      it.content_details?.due_at ? `due ${fmtDate(it.content_details.due_at)}` : "",
      it.content_details?.points_possible ? `${it.content_details.points_possible} pts` : "",
      it.completion_requirement
        ? `${it.completion_requirement.type}${it.completion_requirement.completed ? " ✓" : ""}`
        : "",
      it.external_url ?? "",
    ]
      .filter(Boolean)
      .join(" · ");
    return `${indent}- [${it.type}] ${it.title}${extra ? ` — ${extra}` : ""}`;
  });
  return {
    kind: "module",
    sourceId: String(m.id),
    courseId: cid,
    title: `Module: ${m.name}`,
    url: `/courses/${cid}/modules#module_${m.id}`,
    body: joinBlocks(
      fields([
        ["Course", cname],
        ["Position", m.position],
        ["Unlocks", m.unlock_at ? fmtDate(m.unlock_at) : undefined],
        ["Status", m.state],
      ]),
      lines.join("\n") || "_(no items)_",
    ),
    meta: { position: m.position },
  };
}

function rubricMd(rubric: T.Assignment["rubric"]): string {
  if (!rubric?.length) return "";
  return rubric
    .map((c) => {
      const ratings = (c.ratings ?? []).map((r) => `${r.points ?? "?"}: ${r.description ?? ""}`).join(" | ");
      return `- **${c.description ?? "Criterion"}** (${c.points ?? "?"} pts)${c.long_description ? ` — ${c.long_description}` : ""}${ratings ? `\n  - ${ratings}` : ""}`;
    })
    .join("\n");
}

function assignmentDoc(
  ctx: Ctx,
  cid: number,
  cname: string,
  a: T.Assignment,
  extra: { group?: T.AssignmentGroup; module?: string; submission?: T.Submission; fileIds: number[] },
): DocInput {
  const s = extra.submission;
  const status = s
    ? [
        s.workflow_state,
        s.submitted_at ? `submitted ${fmtDate(s.submitted_at)}` : "",
        s.late ? "LATE" : "",
        s.missing ? "MISSING" : "",
        s.excused ? "excused" : "",
        s.score !== null && s.score !== undefined ? `score ${s.score}/${a.points_possible ?? "?"}` : "",
      ]
        .filter(Boolean)
        .join(" · ")
    : undefined;
  const comments = (s?.submission_comments ?? [])
    .map((c) => `- **${c.author_name ?? "?"}** (${fmtDate(c.created_at)}): ${c.comment ?? ""}`)
    .join("\n");
  const overrides = (a.all_dates ?? []).filter((d) => !d.base && d.due_at);
  const description = htmlToMarkdown(a.description);
  return {
    kind: "assignment",
    sourceId: String(a.id),
    courseId: cid,
    title: a.name,
    url: a.html_url,
    updatedAt: a.updated_at,
    body: joinBlocks(
      fields([
        ["Course", cname],
        ["Due", fmtDate(a.due_at)],
        ["Available from", a.unlock_at ? fmtDate(a.unlock_at) : undefined],
        ["Closes", a.lock_at ? fmtDate(a.lock_at) : undefined],
        ["Other due dates", overrides.map((d) => `${d.title ?? "section"}: ${fmtDate(d.due_at)}`)],
        ["Points", a.points_possible],
        ["Grading", a.grading_type],
        [
          "Assignment group",
          extra.group
            ? `${extra.group.name}${extra.group.group_weight ? ` (${extra.group.group_weight}% of grade)` : ""}`
            : undefined,
        ],
        ["Module", extra.module],
        ["Submission types", a.submission_types?.map((t) => t.replace(/_/g, " "))],
        ["Allowed file types", a.allowed_extensions],
        ["Attempts allowed", a.allowed_attempts === -1 ? "unlimited" : a.allowed_attempts],
        ["External tool", a.external_tool_tag_attributes?.url],
        ["Locked", a.locked_for_user ? (a.lock_explanation ? htmlToMarkdown(a.lock_explanation) : "yes") : undefined],
        ["My status", status],
      ]),
      section("Instructions", description || "_(No description in Canvas — check the attached files.)_"),
      extra.fileIds.length
        ? section("Attached / linked files", extra.fileIds.map((id) => `- ${fileLabel(ctx, id)} (file ${id})`).join("\n"))
        : "",
      section("Rubric", rubricMd(a.rubric)),
      section("Feedback / comments", comments),
      linkList(a.description, ctx.canvasHost),
    ),
    meta: {
      due_at: a.due_at,
      unlock_at: a.unlock_at,
      points_possible: a.points_possible,
      submission_types: a.submission_types,
      file_ids: extra.fileIds,
      group: extra.group?.name,
      group_weight: extra.group?.group_weight,
      has_description: !!description,
    },
  };
}

function gradesDoc(
  cid: number,
  cname: string,
  course: T.Course,
  assignments: T.Assignment[],
  groups: Map<number, T.AssignmentGroup>,
  subs: Map<number, T.Submission>,
): DocInput {
  const enr = course.enrollments?.find((e) => e.type === "student" || e.type === "StudentEnrollment");
  const rows = assignments
    .filter((a) => a.points_possible)
    .map((a) => {
      const s = subs.get(a.id) ?? a.submission;
      const score = s?.score ?? null;
      const g = a.assignment_group_id ? groups.get(a.assignment_group_id)?.name : "";
      const flag = s?.missing ? "missing" : s?.late ? "late" : s?.workflow_state ?? "";
      return `| ${a.name.replace(/\|/g, "/")} | ${g ?? ""} | ${score ?? "—"} / ${a.points_possible} | ${flag} | ${fmtDate(a.due_at)} |`;
    });
  return {
    kind: "grades",
    sourceId: String(cid),
    courseId: cid,
    title: `Grades — ${cname}`,
    body: joinBlocks(
      fields([
        ["Current score", enr?.computed_current_score != null ? `${enr.computed_current_score}%` : undefined],
        ["Current grade", enr?.computed_current_grade],
        ["Final score", enr?.computed_final_score != null ? `${enr.computed_final_score}%` : undefined],
      ]),
      section(
        "Grading weights",
        [...groups.values()].map((g) => `- ${g.name}: ${g.group_weight ?? 0}%`).join("\n"),
      ),
      rows.length ? `| Assignment | Group | Score | Status | Due |\n|---|---|---|---|---|\n${rows.join("\n")}` : "",
    ),
  };
}

function courseDoc(
  cid: number,
  cname: string,
  c: T.Course,
  staff: T.UserRef[],
  groups: Map<number, T.AssignmentGroup>,
  tabs: T.Tab[],
  sections: { name: string }[],
): DocInput {
  return {
    kind: "course",
    sourceId: String(cid),
    courseId: cid,
    title: `Course overview — ${cname}`,
    url: `/courses/${cid}`,
    body: joinBlocks(
      fields([
        ["Name", c.name],
        ["Code", c.course_code],
        ["Term", c.term?.name],
        ["Dates", c.start_at || c.end_at ? `${fmtDate(c.start_at)} → ${fmtDate(c.end_at)}` : undefined],
        ["Time zone", c.time_zone],
        ["Sections", sections.map((s) => s.name)],
        ["Instructors", staff.map((u) => `${u.name ?? u.display_name}${u.email ? ` <${u.email}>` : ""}`)],
        ["Home page type", c.default_view],
        ["Navigation tabs", tabs.filter((t) => !t.hidden).map((t) => t.label)],
      ]),
      section("Description", htmlToMarkdown(c.public_description)),
      section("Grading weights", [...groups.values()].map((g) => `- ${g.name}: ${g.group_weight ?? 0}%`).join("\n")),
    ),
  };
}

function fileLabel(ctx: Ctx, id: number): string {
  const t = ctx.files.get(id);
  const row = ctx.db.query(`SELECT display_name FROM files WHERE id = $id`).get({ id }) as { display_name: string | null } | null;
  return t?.meta?.display_name ?? t?.meta?.filename ?? row?.display_name ?? t?.name ?? "file";
}

function linkList(html: string | null | undefined, canvasHost: string): string {
  const links = findExternalLinks(html, canvasHost);
  return links.length ? section("External links", links.map((l) => `- ${l}`).join("\n")) : "";
}

interface DiscussionView {
  participants?: { id: number; display_name?: string }[];
  view?: DiscussionEntry[];
}
interface DiscussionEntry {
  user_id?: number;
  message?: string;
  created_at?: string;
  deleted?: boolean;
  replies?: DiscussionEntry[];
}

function renderReplies(v: DiscussionView, maxChars = 40_000): string {
  const names = new Map((v.participants ?? []).map((p) => [p.id, p.display_name ?? `user ${p.id}`]));
  const out: string[] = [];
  const walk = (entries: DiscussionEntry[] | undefined, depth: number) => {
    for (const e of entries ?? []) {
      if (e.deleted) continue;
      const who = names.get(e.user_id ?? -1) ?? "unknown";
      out.push(`${"> ".repeat(depth)}**${who}** (${fmtDate(e.created_at)}): ${htmlToMarkdown(e.message).replace(/\n/g, `\n${"> ".repeat(depth)}`)}`);
      walk(e.replies, depth + 1);
    }
  };
  walk(v.view, 0);
  const text = out.join("\n\n");
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n\n_(… ${text.length - maxChars} more characters of replies truncated)_` : text;
}
