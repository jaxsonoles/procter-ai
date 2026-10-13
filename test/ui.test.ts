import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DB, openDb } from "../src/db/index.ts";
import { importIcs } from "../src/sync/feed.ts";
import { createUiHandler, type Job, type UiDeps } from "../src/ui/server.ts";
import { buildUiState, shortCourse, type UiState } from "../src/ui/state.ts";

const ics = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const at = (days: number) => {
  const d = new Date();
  d.setDate(d.getDate() + days);
  d.setHours(23, 59, 0, 0);
  return d;
};

const event = (id: number, course: number, code: string, name: string, due: Date) => [
  "BEGIN:VEVENT",
  `DTSTART:${ics(due)}`,
  `SUMMARY:${name} [${code}]`,
  `UID:event-assignment-${id}`,
  `URL;VALUE=URI:https://canvas.school.edu/courses/${course}/assignments/${id}`,
  "END:VEVENT",
];

const FEED = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  ...event(501, 101, "2026FA-CS-210-001", "HW 3 - Linked lists", at(2)),
  ...event(502, 202, "2026FA-MATH-101-001", "Module 5 Quiz", at(4)),
  ...event(503, 202, "2026FA-MATH-101-001", "Module 6 Homework", at(20)),
  "END:VCALENDAR",
].join("\r\n");

function seedEstimate(db: DB, id: number, low: number, mid: number, high: number) {
  db.query(
    `INSERT INTO estimates (assignment_id, input_hash, model, judgments, features, task_type, difficulty, hours_low, hours_mid, hours_high, created_at)
     VALUES ($id, 'h', 'test', '{}', '{"notes":[]}', 'programming', 2, $lo, $mid, $hi, $now)`,
  ).run({ id, lo: low, mid, hi: high, now: new Date().toISOString() });
}

const settings = { hoursPerDay: 3, maxPerAssignmentPerDay: 3, bufferDays: 1 };
const cfg = { CANVAS_API_TOKEN: "", CANVAS_CALENDAR_FEED_URL: "https://canvas.school.edu/feed.ics", TYPESAFE_API_KEY: "" };
const PORT = 4999;
const BASE = `http://127.0.0.1:${PORT}`;

let dir: string;
let db: DB;
let handler: (req: Request) => Promise<Response>;
let releaseJob: () => void = () => {};
const jobs: Job[] = [];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "procter-ui-"));
  db = openDb(join(dir, "test.db"));
  importIcs(db, FEED);
  seedEstimate(db, 501, 6, 10, 14); // ~11.3h needed in 2 days at 3h/day → at risk
  seedEstimate(db, 502, 0.5, 1, 2);
  const deps: UiDeps = {
    db,
    cfg,
    settings,
    runJob: (job) => {
      jobs.push(job);
      return new Promise((done) => {
        releaseJob = () => done({ ok: true, output: `${job} finished` });
      });
    },
    ask: null,
    search: async (q) => [{ title: `hit for ${q}`, kind: "Assignment", course: "CS 210", url: null, snippet: "…" }],
  };
  handler = createUiHandler(deps, PORT);
});

afterAll(() => {
  db.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
});

const get = (path: string, headers: Record<string, string> = {}) => handler(new Request(`${BASE}${path}`, { headers: { host: `127.0.0.1:${PORT}`, ...headers } }));
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  handler(
    new Request(`${BASE}${path}`, {
      method: "POST",
      headers: { host: `127.0.0.1:${PORT}`, "content-type": "application/json", origin: BASE, ...headers },
      body: JSON.stringify(body),
    }),
  );
const state = async (q = "") => (await (await get(`/api/state${q}`)).json()) as UiState;

describe("shortCourse", () => {
  test("pulls subject + number out of Canvas course codes", () => {
    expect(shortCourse("2026FA-CS-210-001", "2026FA-CS-210-001")).toBe("CS 210");
    expect(shortCourse(null, "BIO 101")).toBe("BIO 101");
    expect(shortCourse(null, "Intro to Philosophy")).toBe("Intro to Philosophy");
  });
});

describe("buildUiState", () => {
  test("today list, week board, and counts come from the plan", () => {
    const s = buildUiState(db, cfg, settings);
    expect(s.mode).toBe("feed");
    expect(s.courses.map((c) => c.short).sort()).toEqual(["CS 210", "MATH 101"]);

    const hw = s.today_items.find((i) => i.id === 501)!;
    expect(hw.status).toBe("at_risk");
    expect(hw.shortfall).toBeGreaterThan(0);
    expect(hw.url).toBe("https://canvas.school.edu/courses/101/assignments/501");
    expect(s.today_items[0]!.id).toBe(501); // at-risk sorts first
    expect(s.counts.atRisk).toBe(1);

    expect(s.days).toHaveLength(7);
    expect(s.days[0]!.date).toBe(s.today);
    for (const d of s.days) expect(d.planned).toBeLessThanOrEqual(3);
    expect(s.days[2]!.due.map((d) => d.id)).toContain(501);

    // Due in the next 7 days, estimated or not; 503 is 20 days out.
    expect(s.dueThisWeek.map((d) => d.id).sort()).toEqual([501, 502]);
    expect(s.counts.unestimated).toBe(1);
  });

  test("more hours per day removes the risk", () => {
    const s = buildUiState(db, cfg, { ...settings, hoursPerDay: 8, maxPerAssignmentPerDay: 8 });
    expect(s.counts.atRisk).toBe(0);
  });

  test("week offset moves the board", () => {
    const s = buildUiState(db, cfg, settings, { weekOffset: 1 });
    expect(s.days[0]!.date > s.today).toBe(true);
  });
});

describe("UI server", () => {
  test("serves the page and state", async () => {
    const page = await get("/");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("procter");
    const s = await state("?hours=8");
    expect(s.hoursPerDay).toBe(8);
    expect(s.defaultHoursPerDay).toBe(3);
  });

  test("rejects other hosts, cross-origin writes, and non-JSON posts", async () => {
    expect((await get("/api/state", { host: "evil.example:4999" })).status).toBe(403);
    expect((await post("/api/done", { id: 501 }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await post("/api/done", { id: 501 }, { "content-type": "text/plain" })).status).toBe(415);
    expect((await post("/api/done", { id: 999 })).status).toBe(404);
  });

  test("done and undo", async () => {
    expect((await post("/api/done", { id: 502, done: true })).status).toBe(200);
    let s = await state();
    expect(s.dueThisWeek.map((d) => d.id)).not.toContain(502);
    expect(s.today_items.map((d) => d.id)).not.toContain(502);

    await post("/api/done", { id: 502, done: false });
    s = await state();
    expect(s.dueThisWeek.map((d) => d.id)).toContain(502);
  });

  test("log time", async () => {
    expect((await post("/api/log", { id: 501, duration: "soon" })).status).toBe(400);
    const r = await (await post("/api/log", { id: 501, duration: "1h30m" })).json();
    expect(r).toMatchObject({ ok: true, minutes: 90, totalMinutes: 90 });
    const s = await state();
    expect(s.counts.loggedThisWeekMin).toBe(90);
    expect(s.today_items.find((i) => i.id === 501)!.hoursLogged).toBe(1.5);
  });

  test("only one sync/estimate job at a time", async () => {
    const first = post("/api/sync", {});
    await Bun.sleep(0);
    const second = await post("/api/estimate", {});
    expect(second.status).toBe(409);
    releaseJob();
    expect(await (await first).json()).toEqual({ ok: true, output: "sync finished" });
    expect(jobs).toEqual(["sync"]);
  });

  test("ask falls back to search hits without an Anthropic key", async () => {
    const res = await post("/api/ask", { question: "late policy" });
    const events = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
    expect(events[0]).toMatchObject({ type: "hits", hits: [{ title: "hit for late policy" }] });
    expect(events.at(-1)).toEqual({ type: "done" });
  });
});
