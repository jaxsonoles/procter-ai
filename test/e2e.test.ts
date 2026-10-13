import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CanvasClient } from "../src/canvas/client.ts";
import type { Config } from "../src/config.ts";
import { type DB, openDb } from "../src/db/index.ts";
import { getDocument } from "../src/db/repo.ts";
import { indexDocuments } from "../src/rag/indexer.ts";
import { search } from "../src/rag/search.ts";
import { syncAll, type SyncSummary } from "../src/sync/index.ts";
import { toolDefs } from "../src/tools.ts";
import { type FakeCanvas, startFakeCanvas } from "./fake-canvas.ts";

let canvas: FakeCanvas;
let db: DB;
let dir: string;
let summary: SyncSummary;
const logs: string[] = [];

beforeAll(async () => {
  canvas = startFakeCanvas();
  dir = mkdtempSync(join(tmpdir(), "procter-test-"));
  db = openDb(join(dir, "test.db"));
  const cfg = {
    CANVAS_BASE_URL: canvas.baseUrl,
    CANVAS_API_TOKEN: "test-token",
    CANVAS_COURSE_SCOPE: "active",
    CANVAS_COURSE_IDS: [],
    CANVAS_CONCURRENCY: 4,
    MAX_FILE_MB: 50,
    DATA_DIR: dir,
    dbPath: join(dir, "test.db"),
    filesDir: join(dir, "files"),
    EMBEDDING_PROVIDER: "none",
  } as unknown as Config;
  const client = new CanvasClient({ baseUrl: canvas.baseUrl, token: "test-token" });
  summary = await syncAll({ db, client, cfg, log: (m) => logs.push(m) });
  await indexDocuments(db, null);
}, 60_000);

afterAll(() => {
  canvas.stop();
  db.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* Windows may briefly hold the SQLite WAL files open; temp dir is cleaned up by the OS */
  }
});

const ctx = () => ({ db, embedder: null });

describe("sync", () => {
  test("completes without hard errors and follows pagination", () => {
    expect(summary.errors).toEqual([]);
    expect(summary.courses).toBe(1);
    expect(summary.documents.assignment).toBe(3); // 2 on page 1 + 1 on page 2
  });

  test("hidden tabs are recorded as unavailable, not failures", () => {
    expect(summary.unavailable).toContain("101/pages");
    expect(summary.unavailable).toContain("101/files");
  });

  test("pages reachable only through modules are still synced", () => {
    expect(getDocument(db, "page", "101:week-1-notes")?.body).toContain("powerhouse of the cell");
  });

  test("files linked from HTML are downloaded and extracted (docx + pdf)", () => {
    const docx = getDocument(db, "file", 9002)!;
    expect(docx.body).toContain("Homework 3");
    expect(docx.body).toContain("Referenced by");
    expect(docx.body).toContain("assignment: Lab Report 2");
    const pdf = getDocument(db, "file", 9001)!;
    expect(pdf.body).toContain("Essay 2: write 1500 words");
    expect(pdf.body).toContain("syllabus: Syllabus");
  });

  test("oversized/non-text files are indexed by name but not downloaded", () => {
    const vid = getDocument(db, "file", 9003)!;
    expect(vid.title).toBe("lecture1.mp4");
    expect(vid.body).toContain("not downloaded");
  });

  test("bearer token is never sent to the storage host", () => {
    expect(canvas.storageAuthHeaders.length).toBe(2);
    expect(canvas.storageAuthHeaders.every((h) => h === null)).toBe(true);
  });

  test("assignment docs include weights, rubric, feedback, module and attachment names", () => {
    const essay = getDocument(db, "assignment", 502)!.body;
    expect(essay).toContain("Exams & Essays (70% of grade)");
    expect(essay).toContain("Thesis");
    expect(essay).toContain("weak citations");
    const lab = getDocument(db, "assignment", 501)!.body;
    expect(lab).toContain("Week 1: Cells");
    expect(lab).toContain("- Lab2 instructions.docx (file 9002)");
    expect(lab).toContain(`](${canvas.baseUrl}/courses/101/files/9002`);
  });

  test("contacts, announcements, discussion replies, quizzes, events", () => {
    expect(getDocument(db, "people", 101)!.body).toContain("ada@school.edu");
    expect(getDocument(db, "announcement", 601)!.body).toContain("Thursday");
    expect(getDocument(db, "discussion", 701)!.body).toContain("hand-drawn");
    expect(getDocument(db, "quiz", 77)!.body).toContain("75 min");
    expect(getDocument(db, "event", "801")!.title).toBe("Midterm review session");
  });

  test("re-sync is incremental: unchanged files are not re-downloaded", async () => {
    const before = canvas.storageAuthHeaders.length;
    const client = new CanvasClient({ baseUrl: canvas.baseUrl, token: "test-token" });
    const cfg = { CANVAS_BASE_URL: canvas.baseUrl, CANVAS_COURSE_SCOPE: "active", CANVAS_COURSE_IDS: [], MAX_FILE_MB: 50, filesDir: join(dir, "files") } as unknown as Config;
    const s = await syncAll({ db, client, cfg, log: () => {} });
    expect(canvas.storageAuthHeaders.length).toBe(before);
    expect(s.files.unchanged).toBe(2);
    const r = await indexDocuments(db, null);
    expect(r.documents).toBe(0);
  });
});

describe("search + tools", () => {
  test("finds assignment instructions that only exist inside an attached file", async () => {
    const hits = await search(db, null, "Homework 3 questions 1-5");
    expect(hits[0]?.kind).toBe("file");
    expect(hits[0]?.title).toBe("Lab2 instructions.docx");
  });

  test("finds syllabus policy", async () => {
    const hits = await search(db, null, "late work policy", { kinds: ["syllabus"] });
    expect(hits[0]?.text).toContain("10% per day");
  });

  test("course filter resolves by code", async () => {
    const out = await toolDefs.search_knowledge_base.run(ctx(), { query: "office hours", course: "bio 101" });
    expect(out).toContain("Sci 210");
  });

  test("get_assignment bundles attached file text", async () => {
    const out = await toolDefs.get_assignment.run(ctx(), { name: "lab report" });
    expect(out).toContain("Lab Report 2");
    expect(out).toContain("Attached file: Lab2 instructions.docx");
    expect(out).toContain("Homework 3");
  });

  test("list_assignments upcoming vs past", async () => {
    const up = await toolDefs.list_assignments.run(ctx(), {});
    expect(up).toContain("Lab Report 2");
    expect(up).not.toContain("Essay 1");
    const past = await toolDefs.list_assignments.run(ctx(), { status: "past" });
    expect(past).toContain("score 91/100");
  });

  test("course_overview includes contacts and grading weights", async () => {
    const out = await toolDefs.course_overview.run(ctx(), { course: "biology" });
    expect(out).toContain("Dr. Ada Lovelace");
    expect(out).toContain("Labs: 30%");
    expect(out).toContain("91.5%");
  });
});
