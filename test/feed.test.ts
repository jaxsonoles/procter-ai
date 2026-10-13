import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DB, openDb } from "../src/db/index.ts";
import { getDocument } from "../src/db/repo.ts";
import { upcomingAssignmentIds } from "../src/estimate/index.ts";
import { buildAssignmentInput } from "../src/estimate/inputs.ts";
import { indexDocuments } from "../src/rag/indexer.ts";
import { search } from "../src/rag/search.ts";
import { importIcs, syncCalendarFeed } from "../src/sync/feed.ts";
import { parseIcs, parseIcsDate } from "../src/sync/ics.ts";
import { toolDefs } from "../src/tools.ts";

const ics = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const in5 = new Date(Date.now() + 5 * 864e5);
const in9 = new Date(Date.now() + 9 * 864e5);
const ago3 = new Date(Date.now() - 3 * 864e5);

/** Shaped like a real Canvas feed: folded lines, escapes, X-ALT-DESC html, course in [brackets]. */
function feed(includeEssay = true) {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Instructure//Canvas Calendar//EN",
    "X-WR-CALNAME:Test Student Calendar (Canvas)",
    "BEGIN:VEVENT",
    `DTSTART:${ics(in5)}`,
    `DTEND:${ics(in5)}`,
    "SUMMARY:Lab Report 2 [BIO 101]",
    "UID:event-assignment-501",
    "DESCRIPTION:Write up the osmosis lab\\, 3-5 pages. Include a data table\\nan",
    " d a discussion section.",
    "URL;VALUE=URI:https://canvas.school.edu/courses/101/assignments/501",
    'X-ALT-DESC;FMTTYPE=text/html:<p>Write up the osmosis lab, <strong>3-5 pages</strong>.</p><p><a href="/courses/101/files/9002/download">Lab2 rubric.pdf</a></p>',
    "END:VEVENT",
    ...(includeEssay
      ? [
          "BEGIN:VEVENT",
          `DTSTART:${ics(in9)}`,
          "SUMMARY:Essay 2: Civil Rights [HIST 210]",
          "UID:event-assignment-777",
          "DESCRIPTION:1500 word argumentative essay using two primary sources.",
          "URL;VALUE=URI:https://canvas.school.edu/courses/202/assignments/777",
          "END:VEVENT",
        ]
      : []),
    "BEGIN:VEVENT",
    `DTSTART:${ics(ago3)}`,
    "SUMMARY:Quiz 1 [BIO 101]",
    "UID:event-assignment-400",
    "URL;VALUE=URI:https://canvas.school.edu/courses/101/assignments/400",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "DTSTART;TZID=America/New_York:20261020T140000",
    "DTEND;TZID=America/New_York:20261020T160000",
    "SUMMARY:Midterm review session [BIO 101]",
    "LOCATION:Sci 100",
    "UID:event-calendar-event-801",
    "URL;VALUE=URI:https://canvas.school.edu/calendar?include_contexts=course_101&month=10&year=2026#calendar_event_801",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
}

let db: DB;
let dir: string;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "procter-feed-"));
  db = openDb(join(dir, "t.db"));
  const fakeFetch = (async () => new Response(feed())) as unknown as typeof fetch;
  await syncCalendarFeed(db, "webcal://canvas.school.edu/feeds/calendars/user_abc.ics", () => {}, fakeFetch);
  await indexDocuments(db, null);
});
afterAll(() => {
  db.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
});

describe("ics parsing", () => {
  test("unfolds lines, unescapes text, reads html description", () => {
    const [lab] = parseIcs(feed());
    expect(lab!.summary).toBe("Lab Report 2 [BIO 101]");
    expect(lab!.description).toBe("Write up the osmosis lab, 3-5 pages. Include a data table\nand a discussion section.");
    expect(lab!.htmlDescription).toContain("<strong>3-5 pages</strong>");
    expect(lab!.url).toBe("https://canvas.school.edu/courses/101/assignments/501");
  });

  test("dates: UTC, TZID wall-clock, all-day", () => {
    expect(parseIcsDate("20261018T055900Z", {})!.date.toISOString()).toBe("2026-10-18T05:59:00.000Z");
    expect(parseIcsDate("20261020T140000", { TZID: "America/New_York" })!.date.toISOString()).toBe("2026-10-20T18:00:00.000Z");
    expect(parseIcsDate("20260115T090000", { TZID: "America/New_York" })!.date.toISOString()).toBe("2026-01-15T14:00:00.000Z");
    const allDay = parseIcsDate("20261020", { VALUE: "DATE" })!;
    expect(allDay.allDay).toBe(true);
    expect(allDay.date.getHours()).toBe(23);
  });
});

describe("feed sync", () => {
  test("creates courses, assignments, and events", () => {
    const courses = toolDefs.list_courses.run({ db, embedder: null }, {}) as string;
    expect(courses).toContain("BIO 101");
    expect(courses).toContain("HIST 210");
    expect(getDocument(db, "assignment", 501)!.body).toContain("3-5 pages");
    expect(getDocument(db, "assignment", 501)!.body).toContain("Lab2 rubric.pdf");
    expect(getDocument(db, "event", 801)!.body).toContain("Sci 100");
  });

  test("feed assignments are searchable and estimable", async () => {
    const hits = await search(db, null, "civil rights primary sources");
    expect(hits[0]?.title).toBe("Essay 2: Civil Rights");
    const input = buildAssignmentInput(db, 777)!;
    expect(input.features.words).toBe(1500);
    expect(input.state.assignment.instructions).toContain("argumentative");
    expect(upcomingAssignmentIds(db, { horizonDays: 30 }).sort()).toEqual([501, 777]);
  });

  test("marking done removes it from upcoming work", () => {
    db.query(`INSERT INTO assignment_done (assignment_id, done_at) VALUES (501, $t)`).run({ t: new Date().toISOString() });
    expect(upcomingAssignmentIds(db, { horizonDays: 30 })).toEqual([777]);
    const out = toolDefs.list_assignments.run({ db, embedder: null }, { status: "unsubmitted" }) as string;
    expect(out).not.toContain("Lab Report 2");
    db.query(`DELETE FROM assignment_done WHERE assignment_id = 501`).run();
  });

  test("re-sync picks up changes and removes deleted future items", () => {
    const moved = feed(false).replace(`DTSTART:${ics(in5)}`, `DTSTART:${ics(in9)}`);
    const s = importIcs(db, moved);
    expect(s.removed).toBe(1); // Essay 2 deleted from Canvas
    expect(getDocument(db, "assignment", 777)).toBeNull();
    expect(getDocument(db, "assignment", 400)).not.toBeNull(); // past items are kept
    const due = (db.query(`SELECT due_at FROM v_assignments WHERE id = 501`).get() as { due_at: string }).due_at;
    expect(due).toBe(in9.toISOString().replace(/\.\d{3}Z$/, ".000Z"));
  });

  test("API data is never overwritten by the feed", () => {
    db.query(`UPDATE canvas_objects SET data = json_set(data, '$.source', 'api', '$.points_possible', 50) WHERE kind='assignment' AND id='501'`).run();
    importIcs(db, feed());
    const pts = (db.query(`SELECT points_possible p FROM v_assignments WHERE id = 501`).get() as { p: number }).p;
    expect(pts).toBe(50);
  });
});
