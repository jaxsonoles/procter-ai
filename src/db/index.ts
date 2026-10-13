import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Storage layout
 *
 *  canvas_objects  – every raw object we fetched from Canvas, verbatim JSON (the "archive").
 *  files           – Canvas files we discovered, where they live on disk, extraction status.
 *  documents       – one searchable, human-readable markdown document per Canvas thing
 *                    (assignment, page, syllabus, file, announcement, ...).
 *  chunks          – documents split for retrieval; optional embedding per chunk.
 *  chunks_fts      – FTS5 (BM25) index over chunks.
 *  links           – relationships (assignment → file it references, module → item, ...).
 *  v_assignments / v_courses – convenient typed views over the raw archive.
 */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE canvas_objects (
    kind        TEXT NOT NULL,
    id          TEXT NOT NULL,
    course_id   INTEGER,
    data        TEXT NOT NULL,
    fetched_at  TEXT NOT NULL,
    PRIMARY KEY (kind, id)
  );
  CREATE INDEX canvas_objects_course ON canvas_objects(course_id, kind);

  CREATE TABLE files (
    id            INTEGER PRIMARY KEY,
    course_id     INTEGER,
    display_name  TEXT,
    content_type  TEXT,
    size          INTEGER,
    updated_at    TEXT,
    local_path    TEXT,
    status        TEXT NOT NULL DEFAULT 'pending', -- pending | downloaded | extracted | skipped | error
    error         TEXT
  );

  CREATE TABLE documents (
    id            INTEGER PRIMARY KEY,
    kind          TEXT NOT NULL,
    source_id     TEXT NOT NULL,
    course_id     INTEGER,
    title         TEXT NOT NULL,
    url           TEXT,
    body          TEXT NOT NULL,
    meta          TEXT NOT NULL DEFAULT '{}',
    content_hash  TEXT NOT NULL,
    updated_at    TEXT,
    indexed_hash  TEXT,
    UNIQUE (kind, source_id)
  );
  CREATE INDEX documents_course ON documents(course_id, kind);

  CREATE TABLE chunks (
    id           INTEGER PRIMARY KEY,
    document_id  INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    idx          INTEGER NOT NULL,
    text         TEXT NOT NULL,
    embedding    BLOB,
    embed_model  TEXT
  );
  CREATE INDEX chunks_document ON chunks(document_id);

  CREATE VIRTUAL TABLE chunks_fts USING fts5(
    text, content='chunks', content_rowid='id', tokenize='porter unicode61'
  );
  CREATE TRIGGER chunks_ai AFTER INSERT ON chunks BEGIN
    INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
  END;
  CREATE TRIGGER chunks_ad AFTER DELETE ON chunks BEGIN
    INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
  END;
  CREATE TRIGGER chunks_au AFTER UPDATE OF text ON chunks BEGIN
    INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
    INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
  END;

  CREATE TABLE links (
    from_kind TEXT NOT NULL,
    from_id   TEXT NOT NULL,
    to_kind   TEXT NOT NULL,
    to_id     TEXT NOT NULL,
    PRIMARY KEY (from_kind, from_id, to_kind, to_id)
  );
  CREATE INDEX links_to ON links(to_kind, to_id);

  CREATE TABLE sync_runs (
    id          INTEGER PRIMARY KEY,
    started_at  TEXT NOT NULL,
    finished_at TEXT,
    summary     TEXT
  );

  CREATE VIEW v_courses AS
  SELECT CAST(id AS INTEGER)                        AS id,
         json_extract(data, '$.name')               AS name,
         json_extract(data, '$.course_code')        AS course_code,
         json_extract(data, '$.term.name')          AS term,
         json_extract(data, '$.workflow_state')     AS workflow_state,
         json_extract(data, '$.start_at')           AS start_at,
         json_extract(data, '$.end_at')             AS end_at,
         json_extract(data, '$.enrollments[0].computed_current_score') AS current_score,
         json_extract(data, '$.enrollments[0].computed_current_grade') AS current_grade
  FROM canvas_objects WHERE kind = 'course';

  CREATE VIEW v_assignments AS
  SELECT CAST(a.id AS INTEGER)                           AS id,
         a.course_id                                     AS course_id,
         json_extract(a.data, '$.name')                  AS name,
         json_extract(a.data, '$.due_at')                AS due_at,
         json_extract(a.data, '$.unlock_at')             AS unlock_at,
         json_extract(a.data, '$.lock_at')               AS lock_at,
         json_extract(a.data, '$.points_possible')       AS points_possible,
         json_extract(a.data, '$.submission_types')      AS submission_types,
         json_extract(a.data, '$.assignment_group_id')   AS assignment_group_id,
         json_extract(a.data, '$.html_url')              AS html_url,
         json_extract(a.data, '$.submission.workflow_state') AS submission_state,
         json_extract(a.data, '$.submission.submitted_at')   AS submitted_at,
         json_extract(a.data, '$.submission.score')          AS score,
         json_extract(a.data, '$.submission.missing')        AS missing,
         json_extract(a.data, '$.submission.late')           AS late
  FROM canvas_objects a WHERE a.kind = 'assignment';
  `,
  // v2 — time & difficulty estimator
  `
  CREATE TABLE estimates (
    assignment_id  INTEGER PRIMARY KEY,
    input_hash     TEXT NOT NULL,   -- hash of everything the estimate was computed from
    model          TEXT NOT NULL,
    judgments      TEXT NOT NULL,   -- raw Jev answers (JSON), reusable without re-asking
    features       TEXT NOT NULL,   -- code-derived features (JSON)
    task_type      TEXT NOT NULL,
    difficulty     REAL NOT NULL,   -- 0..4 expected level
    hours_low      REAL NOT NULL,   -- uncalibrated base estimate
    hours_mid      REAL NOT NULL,
    hours_high     REAL NOT NULL,
    created_at     TEXT NOT NULL
  );

  CREATE TABLE time_logs (
    id             INTEGER PRIMARY KEY,
    assignment_id  INTEGER NOT NULL,
    minutes        REAL NOT NULL,
    note           TEXT,
    logged_at      TEXT NOT NULL
  );
  CREATE INDEX time_logs_assignment ON time_logs(assignment_id);

  CREATE TABLE reminders_sent (
    assignment_id  INTEGER NOT NULL,
    kind           TEXT NOT NULL,   -- start | due_soon
    sent_on        TEXT NOT NULL,   -- local date YYYY-MM-DD
    PRIMARY KEY (assignment_id, kind, sent_on)
  );
  `,
  // v3 — assignments marked done locally (the calendar feed has no submission status)
  `
  CREATE TABLE assignment_done (
    assignment_id  INTEGER PRIMARY KEY,
    done_at        TEXT NOT NULL
  );

  DROP VIEW v_assignments;
  CREATE VIEW v_assignments AS
  SELECT CAST(a.id AS INTEGER)                           AS id,
         a.course_id                                     AS course_id,
         json_extract(a.data, '$.name')                  AS name,
         json_extract(a.data, '$.due_at')                AS due_at,
         json_extract(a.data, '$.unlock_at')             AS unlock_at,
         json_extract(a.data, '$.lock_at')               AS lock_at,
         json_extract(a.data, '$.points_possible')       AS points_possible,
         json_extract(a.data, '$.submission_types')      AS submission_types,
         json_extract(a.data, '$.assignment_group_id')   AS assignment_group_id,
         json_extract(a.data, '$.html_url')              AS html_url,
         CASE WHEN d.done_at IS NOT NULL THEN 'submitted'
              ELSE json_extract(a.data, '$.submission.workflow_state') END AS submission_state,
         COALESCE(json_extract(a.data, '$.submission.submitted_at'), d.done_at) AS submitted_at,
         json_extract(a.data, '$.submission.score')          AS score,
         json_extract(a.data, '$.submission.missing')        AS missing,
         json_extract(a.data, '$.submission.late')           AS late,
         d.done_at                                           AS marked_done_at
  FROM canvas_objects a
  LEFT JOIN assignment_done d ON d.assignment_id = CAST(a.id AS INTEGER)
  WHERE a.kind = 'assignment';
  `,
];

export type DB = Database;

export function openDb(path: string): DB {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true, strict: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA foreign_keys = ON");
  db.run("PRAGMA busy_timeout = 5000");
  migrate(db);
  return db;
}

function migrate(db: DB) {
  const { user_version } = db.query("PRAGMA user_version").get() as { user_version: number };
  for (let v = user_version; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.run(MIGRATIONS[v]!);
      db.run(`PRAGMA user_version = ${v + 1}`);
    })();
  }
}
