/**
 * Token-free sync from the Canvas calendar feed (Calendar → "Calendar Feed" .ics link).
 *
 * The feed is generated live by Canvas, so every sync sees current assignments and due dates.
 * It carries no submission status, points, rubrics, or downloadable files — use
 * `procter done <assignment>` to mark work complete. If an API token is added later,
 * the full API sync takes over and overwrites these records with richer data.
 */
import type { DB } from "../db/index.ts";
import { getObject, hashText, saveObject, upsertDocument } from "../db/repo.ts";
import { findFileRefs, htmlToMarkdown } from "../extract/html.ts";
import { fields, fmtDate, joinBlocks, section } from "./format.ts";
import { type IcsEvent, parseIcs } from "./ics.ts";

export interface FeedSummary {
  assignments: number;
  events: number;
  courses: number;
  removed: number;
}

interface Classified {
  kind: "assignment" | "event";
  id: string;
  courseId: number;
  courseLabel: string;
  title: string;
}

export async function syncCalendarFeed(
  db: DB,
  feedUrl: string,
  log: (m: string) => void = () => {},
  fetchImpl: typeof fetch = fetch,
): Promise<FeedSummary> {
  const url = feedUrl.replace(/^webcal:\/\//i, "https://");
  const res = await fetchImpl(url);
  if (!res.ok) throw new Error(`Calendar feed request failed (${res.status}). Check CANVAS_CALENDAR_FEED_URL.`);
  const text = await res.text();
  if (!text.includes("BEGIN:VCALENDAR")) throw new Error("CANVAS_CALENDAR_FEED_URL did not return an iCalendar (.ics) feed.");
  return importIcs(db, text, log);
}

export function importIcs(db: DB, icsText: string, log: (m: string) => void = () => {}): FeedSummary {
  const events = parseIcs(icsText);
  const summary: FeedSummary = { assignments: 0, events: 0, courses: 0, removed: 0 };
  const seen = { assignment: new Set<string>(), event: new Set<string>() };
  const courses = new Set<number>();

  db.transaction(() => {
    for (const ev of events) {
      const c = classify(ev);
      if (!c) continue;
      if (!courses.has(c.courseId)) {
        courses.add(c.courseId);
        // Don't clobber a richer course record from the API.
        const existing = getObject<{ source?: string }>(db, "course", c.courseId);
        if (!existing || existing.source === "ics") {
          saveObject(db, "course", c.courseId, c.courseId, {
            id: c.courseId,
            name: c.courseLabel,
            course_code: c.courseLabel,
            source: "ics",
          });
        }
      }
      const html = ev.htmlDescription;
      const description = html ? htmlToMarkdown(html) : ev.description.trim();
      const fileLinks = findFileRefs(html).map((r) => `- ${r.name ?? `file ${r.fileId}`} — open in Canvas`);
      const when = ev.start?.toISOString() ?? null;

      if (c.kind === "assignment") {
        seen.assignment.add(c.id);
        const existing = getObject<{ source?: string }>(db, "assignment", c.id);
        if (!existing || existing.source === "ics") {
          saveObject(db, "assignment", c.id, c.courseId, {
            id: Number(c.id),
            course_id: c.courseId,
            name: c.title,
            description: html ?? ev.description,
            due_at: when,
            html_url: ev.url,
            submission_types: [],
            source: "ics",
          });
          upsertDocument(db, {
            kind: "assignment",
            sourceId: c.id,
            courseId: c.courseId,
            title: c.title,
            url: ev.url,
            updatedAt: when,
            body: joinBlocks(
              fields([
                ["Course", c.courseLabel],
                ["Due", ev.allDay ? `${fmtDate(when)} (all day)` : fmtDate(when)],
              ]),
              section("Instructions", description || "_(No description in the calendar feed — open the assignment in Canvas.)_"),
              fileLinks.length ? section("Attached files (not downloadable without an API token)", fileLinks.join("\n")) : "",
              "_Imported from the Canvas calendar feed: points, rubric, and submission status aren't included._",
            ),
            meta: { source: "ics", due_at: when },
          });
        }
        summary.assignments++;
      } else {
        seen.event.add(c.id);
        saveObject(db, "calendar_event", c.id, c.courseId, { ...ev, id: c.id, source: "ics" });
        upsertDocument(db, {
          kind: "event",
          sourceId: c.id,
          courseId: c.courseId,
          title: c.title,
          url: ev.url,
          updatedAt: when,
          body: joinBlocks(
            fields([
              ["Course", c.courseLabel],
              ["Starts", fmtDate(when)],
              ["Ends", fmtDate(ev.end?.toISOString())],
              ["All day", ev.allDay ? "yes" : undefined],
              ["Location", ev.location],
            ]),
            description,
          ),
          meta: { source: "ics", start_at: when },
        });
        summary.events++;
      }
    }

    // Remove feed items that disappeared (deleted/unpublished). Only future-dated ones:
    // the feed may not cover the whole past, and past items are useful history.
    const now = new Date().toISOString();
    const stale = db
      .query(
        `SELECT id, kind, source_id FROM documents
         WHERE json_extract(meta, '$.source') = 'ics' AND kind IN ('assignment', 'event')
           AND COALESCE(json_extract(meta, '$.due_at'), json_extract(meta, '$.start_at')) > $now`,
      )
      .all({ now }) as { id: number; kind: "assignment" | "event"; source_id: string }[];
    for (const d of stale) {
      if (seen[d.kind].has(d.source_id)) continue;
      db.query(`DELETE FROM documents WHERE id = $id`).run({ id: d.id });
      db.query(`DELETE FROM canvas_objects WHERE kind = $k AND id = $id AND json_extract(data, '$.source') = 'ics'`).run({
        k: d.kind === "event" ? "calendar_event" : "assignment",
        id: d.source_id,
      });
      summary.removed++;
    }
  })();

  summary.courses = courses.size;
  log(
    `✓ calendar feed: ${summary.assignments} assignment(s), ${summary.events} event(s) across ${summary.courses} course(s)` +
      (summary.removed ? `, ${summary.removed} removed` : ""),
  );
  return summary;
}

/** Work out what a feed entry is and which course it belongs to. */
export function classify(ev: IcsEvent): Classified | null {
  if (!ev.uid && !ev.url) return null;
  const label = ev.summary.match(/\[([^\]]+)\]\s*$/)?.[1]?.trim() ?? "Other";
  const title = ev.summary.replace(/\s*\[[^\]]+\]\s*$/, "").trim() || "(untitled)";
  const url = ev.url ?? "";
  const courseFromUrl = url.match(/\/courses\/(\d+)/)?.[1] ?? url.match(/course_(\d+)/)?.[1];
  // Unknown course id: derive a stable negative id from the label so items still group by class.
  const courseId = courseFromUrl ? Number(courseFromUrl) : -(parseInt(hashText(label).slice(0, 8), 16) % 1_000_000_000);

  const assignmentId =
    ev.uid.match(/event-assignment-(\d+)/)?.[1] ??
    url.match(/\/assignments\/(\d+)/)?.[1] ??
    url.match(/#assignment_(\d+)/)?.[1];
  if (assignmentId) return { kind: "assignment", id: assignmentId, courseId, courseLabel: label, title };

  const eventId = ev.uid.match(/event-calendar-event-(\d+)/)?.[1] ?? url.match(/calendar_event_(\d+)/)?.[1];
  return { kind: "event", id: eventId ?? `ics:${hashText(ev.uid || url)}`, courseId, courseLabel: label, title };
}
