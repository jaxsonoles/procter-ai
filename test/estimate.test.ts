import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TypeSafeClient } from "@typesafe-ai/sdk";
import { CanvasClient } from "../src/canvas/client.ts";
import type { Config } from "../src/config.ts";
import { type DB, openDb } from "../src/db/index.ts";
import { computeCalibration, parseDuration } from "../src/estimate/calibrate.ts";
import { getEstimate, runEstimates } from "../src/estimate/index.ts";
import { extractQuantities } from "../src/estimate/inputs.ts";
import { estimateHours, type Judgments } from "../src/estimate/model.ts";
import { buildPlan, localDay } from "../src/estimate/plan.ts";
import { dueReminders, markSent } from "../src/estimate/remind.ts";
import { indexDocuments } from "../src/rag/indexer.ts";
import { syncAll } from "../src/sync/index.ts";
import { type FakeCanvas, startFakeCanvas } from "./fake-canvas.ts";

// ── fake TypeSafe endpoint (exercises the real SDK request/response handling) ──
const requests: { state: any; questions: Record<string, any> }[] = [];
const fakeFetch = async (_url: string, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body));
  requests.push(body);
  const isQuiz = body.state.assignment.name === "Midterm Exam";
  const answers: Record<string, unknown> = {};
  for (const [id, q] of Object.entries(body.questions) as [string, any][]) {
    if (q.type === "choice") {
      const labels = Object.keys(q.criteria);
      const pick = isQuiz ? "online_quiz" : "lab_report";
      const probabilities = Object.fromEntries(labels.map((l) => [l, l === pick ? 0.8 : 0.2 / (labels.length - 1)]));
      answers[id] = { type: "choice", choice: pick, confidence: 0.7, probabilities };
    } else if (q.type === "score") {
      const n = q.criteria.length;
      const probabilities = Object.fromEntries(Array.from({ length: n }, (_, i) => [String(i), i === 2 ? 0.7 : i === 1 || i === 3 ? 0.15 : 0]));
      const legend = Object.fromEntries(q.criteria.map((c: string, i: number) => [String(i), c]));
      answers[id] = { type: "score", score: 2, confidence: 0.6, legend, probabilities };
    } else {
      answers[id] = { type: "noul", noul: id === "instructions_complete" ? 0.9 : 0.1 };
    }
  }
  return new Response(JSON.stringify({ model: "jev-1.13.0", answers, usage: { input_tokens: 1000, output_tokens: 0 } }), {
    headers: { "content-type": "application/json" },
  });
};
const judge = new TypeSafeClient({ apiKey: "test", fetch: fakeFetch, retry: { maxRetries: 0 } });

let canvas: FakeCanvas;
let db: DB;
let dir: string;

beforeAll(async () => {
  canvas = startFakeCanvas();
  dir = mkdtempSync(join(tmpdir(), "procter-est-"));
  db = openDb(join(dir, "test.db"));
  const cfg = {
    CANVAS_BASE_URL: canvas.baseUrl,
    CANVAS_COURSE_SCOPE: "active",
    CANVAS_COURSE_IDS: [],
    MAX_FILE_MB: 50,
    filesDir: join(dir, "files"),
  } as unknown as Config;
  await syncAll({ db, client: new CanvasClient({ baseUrl: canvas.baseUrl, token: "test-token" }), cfg, log: () => {} });
  await indexDocuments(db, null);
}, 60_000);

afterAll(() => {
  canvas.stop();
  db.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* Windows may hold WAL files briefly */
  }
});

const settings = { hoursPerDay: 3, maxPerAssignmentPerDay: 3, bufferDays: 1 };

describe("code-side features", () => {
  test("extracts explicit length requirements", () => {
    expect(extractQuantities("Write a 1,500-2,000 word essay.")).toMatchObject({ words: 2000 });
    expect(extractQuantities("Submit 3-5 pages, double spaced")).toMatchObject({ pages: 5 });
    expect(extractQuantities("Answer the following 12 short questions")).toMatchObject({ problems: 12 });
    expect(extractQuantities("Due on page 2 of the syllabus")).toMatchObject({ words: null });
  });

  test("parses logged durations", () => {
    expect(parseDuration("2")).toBe(120);
    expect(parseDuration("1.5h")).toBe(90);
    expect(parseDuration("90m")).toBe(90);
    expect(parseDuration("1h30m")).toBe(90);
    expect(parseDuration("1:45")).toBe(105);
    expect(parseDuration("soon")).toBeNull();
  });
});

describe("hours model", () => {
  const base = (over: Partial<Judgments> = {}): Judgments => ({
    task_type: { choice: "essay", confidence: 0.9, probabilities: { essay: 1 } as Judgments["task_type"]["probabilities"] },
    scope: { score: 2, confidence: 0.9, probabilities: [0, 0, 1, 0, 0] },
    difficulty: { score: 2, confidence: 0.9, probabilities: [0, 0, 1, 0, 0] },
    research: 0,
    group_work: 0,
    multi_stage: 0,
    needs_reading: 0,
    external_platform: 0,
    instructions_complete: 1,
    ...over,
  });
  const f = { words: null, pages: null, problems: null, quizMinutes: null, points: 100, gradeWeight: 20, rubricCriteria: 0, attachedFiles: 0, instructionChars: 500 };

  test("moderate essay lands in a sensible range", () => {
    const e = estimateHours(base(), f);
    expect(e.hoursMid).toBeGreaterThan(4);
    expect(e.hoursMid).toBeLessThan(10);
    expect(e.hoursLow).toBeLessThanOrEqual(e.hoursMid);
    expect(e.hoursHigh).toBeGreaterThanOrEqual(e.hoursMid);
  });

  test("research and difficulty increase the estimate; vague instructions widen it", () => {
    const plain = estimateHours(base(), f);
    const hard = estimateHours(base({ research: 1, difficulty: { score: 4, confidence: 0.9, probabilities: [0, 0, 0, 0, 1] } }), f);
    expect(hard.hoursMid).toBeGreaterThan(plain.hoursMid * 1.4);
    const vague = estimateHours(base({ instructions_complete: 0.1 }), f);
    expect(vague.hoursHigh - vague.hoursLow).toBeGreaterThan(plain.hoursHigh - plain.hoursLow);
    expect(vague.notes.join()).toContain("incomplete");
  });

  test("explicit word count pulls the estimate toward writing speed", () => {
    const long = estimateHours(base(), { ...f, words: 4000 });
    expect(long.hoursMid).toBeGreaterThan(estimateHours(base(), f).hoursMid);
    expect(long.notes.join()).toContain("4,000 words");
  });
});

describe("estimate → plan → remind (end to end)", () => {
  test("estimates only upcoming unsubmitted work, sending attached-file text to Jev", async () => {
    const r = await runEstimates({ db, judge, model: "jev-latest" });
    expect(r.failed).toEqual([]);
    expect(r.estimated).toBe(2); // Lab Report 2 + Midterm Exam (Essay 1 is past & graded)
    const lab = requests.find((q) => q.state.assignment.name === "Lab Report 2")!;
    expect(lab.state.attached_files[0].name).toBe("Lab2 instructions.docx");
    expect(lab.state.attached_files[0].text).toContain("Homework 3");
    expect(lab.state.assignment.grade_weight_percent).toBe(30);
    expect(Object.keys(lab.questions).length).toBe(9); // all judgments in one request
    expect(getEstimate(db, 501)?.taskType).toBe("lab_report");
    expect(getEstimate(db, 503)?.notes.join()).toContain("75-min time limit");
  });

  test("unchanged assignments are cached (no second Jev call)", async () => {
    const before = requests.length;
    const r = await runEstimates({ db, judge, model: "jev-latest" });
    expect(r.cached).toBe(2);
    expect(requests.length).toBe(before);
  });

  test("plan schedules work before the deadline with a buffer", () => {
    const now = new Date();
    const plan = buildPlan(db, { ...settings, now });
    expect(plan.map((p) => p.name).sort()).toEqual(["Lab Report 2", "Midterm Exam"]);
    for (const p of plan) {
      expect(p.recommendedStart >= localDay(now)).toBe(true);
      expect(p.recommendedStart <= (p.plannedStart ?? "9999")).toBe(true);
      const scheduled = Object.values(p.schedule).reduce((a, b) => a + b, 0);
      expect(scheduled + p.shortfall).toBeCloseTo(p.hoursNeeded, 1);
      for (const day of Object.keys(p.schedule)) expect(day < localDay(new Date(p.dueAt)) || new Date(p.dueAt).getHours() >= 17).toBe(true);
    }
  });

  test("tight capacity pushes starts earlier and flags at-risk work", () => {
    const roomy = buildPlan(db, { ...settings, hoursPerDay: 8, maxPerAssignmentPerDay: 8 });
    const tight = buildPlan(db, { ...settings, hoursPerDay: 0.5, maxPerAssignmentPerDay: 0.5 });
    const start = (plan: typeof roomy, name: string) => plan.find((p) => p.name === name)!.plannedStart!;
    expect(start(tight, "Lab Report 2") <= start(roomy, "Lab Report 2")).toBe(true);
    expect(tight.some((p) => p.status === "at_risk")).toBe(true);
  });

  test("logged time calibrates future estimates and reduces remaining work", () => {
    const mid = getEstimate(db, 501)!.hoursMid;
    db.query(`INSERT INTO time_logs (assignment_id, minutes, logged_at) VALUES (501, $m, $t)`).run({ m: mid * 2 * 60, t: new Date().toISOString() });
    const lab = buildPlan(db, settings).find((p) => p.name === "Lab Report 2")!;
    expect(lab.hoursLogged).toBeGreaterThan(0);
    // Still in progress → partial time must not count as "actual total".
    expect(computeCalibration(db).samples).toBe(0);
    // Once submitted, it calibrates.
    db.query(
      `UPDATE canvas_objects SET data = json_set(data, '$.submission.submitted_at', $t, '$.submission.workflow_state', 'submitted')
       WHERE kind = 'assignment' AND id = '501'`,
    ).run({ t: new Date().toISOString() });
    const cal = computeCalibration(db);
    expect(cal.samples).toBe(1);
    expect(cal.byType.lab_report!.factor).toBeGreaterThan(1); // you were slower than estimated…
    expect(cal.byType.lab_report!.factor).toBeLessThan(2); // …but one sample is shrunk toward 1
  });

  test("reminders fire once per day", () => {
    const tight = { ...settings, hoursPerDay: 0.5, maxPerAssignmentPerDay: 0.5 };
    const first = dueReminders(db, tight);
    expect(first.some((r) => r.title.includes("Midterm Exam"))).toBe(true);
    for (const r of first) markSent(db, r);
    expect(dueReminders(db, tight)).toEqual([]);
  });
});
