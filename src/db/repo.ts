import type { DB } from "./index.ts";

export type DocKind =
  | "course"
  | "syllabus"
  | "assignment"
  | "page"
  | "file"
  | "module"
  | "announcement"
  | "discussion"
  | "quiz"
  | "event"
  | "people"
  | "grades"
  | "conversation";

export const DOC_KINDS: readonly DocKind[] = [
  "course",
  "syllabus",
  "assignment",
  "page",
  "file",
  "module",
  "announcement",
  "discussion",
  "quiz",
  "event",
  "people",
  "grades",
  "conversation",
];

export interface DocInput {
  kind: DocKind;
  sourceId: string;
  courseId: number | null;
  title: string;
  url?: string | null;
  body: string;
  meta?: Record<string, unknown>;
  updatedAt?: string | null;
}

export interface DocRow {
  id: number;
  kind: DocKind;
  source_id: string;
  course_id: number | null;
  title: string;
  url: string | null;
  body: string;
  meta: string;
  content_hash: string;
  updated_at: string | null;
}

export function saveObject(db: DB, kind: string, id: string | number, courseId: number | null, data: unknown) {
  db.query(
    `INSERT INTO canvas_objects (kind, id, course_id, data, fetched_at)
     VALUES ($kind, $id, $course, $data, $now)
     ON CONFLICT(kind, id) DO UPDATE SET course_id = excluded.course_id, data = excluded.data, fetched_at = excluded.fetched_at`,
  ).run({ kind, id: String(id), course: courseId, data: JSON.stringify(data), now: new Date().toISOString() });
}

export function getObject<T = unknown>(db: DB, kind: string, id: string | number): T | null {
  const row = db.query(`SELECT data FROM canvas_objects WHERE kind = $kind AND id = $id`).get({ kind, id: String(id) }) as
    | { data: string }
    | null;
  return row ? (JSON.parse(row.data) as T) : null;
}

export function listObjects<T = unknown>(db: DB, kind: string, courseId?: number): T[] {
  const rows = (
    courseId === undefined
      ? db.query(`SELECT data FROM canvas_objects WHERE kind = $kind`).all({ kind })
      : db.query(`SELECT data FROM canvas_objects WHERE kind = $kind AND course_id = $course`).all({ kind, course: courseId })
  ) as { data: string }[];
  return rows.map((r) => JSON.parse(r.data) as T);
}

export function hashText(s: string): string {
  return new Bun.CryptoHasher("sha256").update(s).digest("hex").slice(0, 32);
}

/** Insert or update a document. Returns its row id. Unchanged content keeps its index. */
export function upsertDocument(db: DB, doc: DocInput): number {
  const body = doc.body.trim();
  const hash = hashText(`${doc.title}\n${body}\n${JSON.stringify(doc.meta ?? {})}`);
  const row = db
    .query(
      `INSERT INTO documents (kind, source_id, course_id, title, url, body, meta, content_hash, updated_at)
       VALUES ($kind, $source, $course, $title, $url, $body, $meta, $hash, $updated)
       ON CONFLICT(kind, source_id) DO UPDATE SET
         course_id = excluded.course_id, title = excluded.title, url = excluded.url, body = excluded.body,
         meta = excluded.meta, content_hash = excluded.content_hash, updated_at = excluded.updated_at
       RETURNING id`,
    )
    .get({
      kind: doc.kind,
      source: doc.sourceId,
      course: doc.courseId,
      title: doc.title,
      url: doc.url ?? null,
      body,
      meta: JSON.stringify(doc.meta ?? {}),
      hash,
      updated: doc.updatedAt ?? null,
    }) as { id: number };
  return row.id;
}

/** Remove documents of `kind` in `courseId` that were not seen in the latest successful fetch. */
export function pruneDocuments(db: DB, kind: DocKind, courseId: number | null, keep: Set<string>): number {
  const rows = db
    .query(`SELECT id, source_id FROM documents WHERE kind = $kind AND course_id IS $course`)
    .all({ kind, course: courseId }) as { id: number; source_id: string }[];
  const del = db.query(`DELETE FROM documents WHERE id = $id`);
  let n = 0;
  for (const r of rows) {
    if (!keep.has(r.source_id)) {
      del.run({ id: r.id });
      n++;
    }
  }
  return n;
}

export function addLink(db: DB, fromKind: string, fromId: string | number, toKind: string, toId: string | number) {
  db.query(
    `INSERT OR IGNORE INTO links (from_kind, from_id, to_kind, to_id) VALUES ($fk, $fi, $tk, $ti)`,
  ).run({ fk: fromKind, fi: String(fromId), tk: toKind, ti: String(toId) });
}

export function linksFrom(db: DB, fromKind: string, fromId: string | number, toKind?: string): string[] {
  const rows = db
    .query(
      `SELECT to_id FROM links WHERE from_kind = $fk AND from_id = $fi AND ($tk IS NULL OR to_kind = $tk)`,
    )
    .all({ fk: fromKind, fi: String(fromId), tk: toKind ?? null }) as { to_id: string }[];
  return rows.map((r) => r.to_id);
}

export function linksTo(db: DB, toKind: string, toId: string | number): { from_kind: string; from_id: string }[] {
  return db
    .query(`SELECT from_kind, from_id FROM links WHERE to_kind = $tk AND to_id = $ti`)
    .all({ tk: toKind, ti: String(toId) }) as { from_kind: string; from_id: string }[];
}

export function getDocument(db: DB, kind: DocKind, sourceId: string | number): DocRow | null {
  return db
    .query(`SELECT * FROM documents WHERE kind = $kind AND source_id = $id`)
    .get({ kind, id: String(sourceId) }) as DocRow | null;
}

export function getDocumentById(db: DB, id: number): DocRow | null {
  return db.query(`SELECT * FROM documents WHERE id = $id`).get({ id }) as DocRow | null;
}

export interface FileRow {
  id: number;
  course_id: number | null;
  display_name: string | null;
  content_type: string | null;
  size: number | null;
  updated_at: string | null;
  local_path: string | null;
  status: "pending" | "downloaded" | "extracted" | "skipped" | "error";
  error: string | null;
}

export function getFile(db: DB, id: number): FileRow | null {
  return db.query(`SELECT * FROM files WHERE id = $id`).get({ id }) as FileRow | null;
}

export function upsertFile(db: DB, f: Omit<FileRow, "error"> & { error?: string | null }) {
  db.query(
    `INSERT INTO files (id, course_id, display_name, content_type, size, updated_at, local_path, status, error)
     VALUES ($id, $course, $name, $type, $size, $updated, $path, $status, $error)
     ON CONFLICT(id) DO UPDATE SET course_id = COALESCE(excluded.course_id, files.course_id),
       display_name = excluded.display_name, content_type = excluded.content_type, size = excluded.size,
       updated_at = excluded.updated_at, local_path = excluded.local_path, status = excluded.status, error = excluded.error`,
  ).run({
    id: f.id,
    course: f.course_id,
    name: f.display_name,
    type: f.content_type,
    size: f.size,
    updated: f.updated_at,
    path: f.local_path,
    status: f.status,
    error: f.error ?? null,
  });
}

export interface CourseRow {
  id: number;
  name: string;
  course_code: string | null;
  term: string | null;
  workflow_state: string | null;
  current_score: number | null;
  current_grade: string | null;
}

export function listCourses(db: DB): CourseRow[] {
  return db.query(`SELECT * FROM v_courses ORDER BY term DESC, name`).all() as CourseRow[];
}

/** Resolve a course by id, course code, or (fuzzy) name. */
export function resolveCourse(db: DB, ref: string | number | undefined | null): CourseRow | null {
  if (ref === undefined || ref === null || ref === "") return null;
  const courses = listCourses(db);
  const s = String(ref).trim().toLowerCase();
  return (
    courses.find((c) => String(c.id) === s) ??
    courses.find((c) => c.course_code?.toLowerCase() === s) ??
    courses.find((c) => c.course_code?.toLowerCase().includes(s)) ??
    courses.find((c) => c.name.toLowerCase().includes(s)) ??
    courses.find((c) => {
      const words = s.split(/\s+/);
      const hay = `${c.name} ${c.course_code ?? ""}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    }) ??
    null
  );
}

export function courseName(db: DB, courseId: number | null): string {
  if (courseId === null) return "General";
  const c = db.query(`SELECT name, course_code FROM v_courses WHERE id = $id`).get({ id: courseId }) as
    | { name: string; course_code: string | null }
    | null;
  if (!c) return `Course ${courseId}`;
  return c.course_code && !c.name.includes(c.course_code) ? `${c.course_code} — ${c.name}` : c.name;
}

/** Mark finished work by hand (the calendar feed has no submission status). */
export function setAssignmentDone(db: DB, id: number, done: boolean) {
  if (done) db.query(`INSERT OR REPLACE INTO assignment_done (assignment_id, done_at) VALUES ($id, $t)`).run({ id, t: new Date().toISOString() });
  else db.query(`DELETE FROM assignment_done WHERE assignment_id = $id`).run({ id });
}

/** Record time actually spent; returns the assignment's total minutes. */
export function logTime(db: DB, id: number, minutes: number, note: string | null = null): number {
  db.query(`INSERT INTO time_logs (assignment_id, minutes, note, logged_at) VALUES ($id, $m, $note, $now)`).run({
    id,
    m: minutes,
    note,
    now: new Date().toISOString(),
  });
  return (db.query(`SELECT SUM(minutes) m FROM time_logs WHERE assignment_id = $id`).get({ id }) as { m: number }).m;
}
