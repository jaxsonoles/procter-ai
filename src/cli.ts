#!/usr/bin/env bun
/**
 * procter — Canvas knowledge base CLI
 *
 *   bun run sync [--course <id,...>] [--no-files]   pull everything from Canvas + index it
 *   bun run index                                   (re)build chunks/embeddings only
 *   bun run search "<query>" [--course X] [--kind assignment,file] [--limit N]
 *   bun run ask "<question>"                        answer with Claude using the knowledge base
 *   bun run chat                                    interactive Q&A with follow-ups
 *   bun run cli courses | upcoming [--course X] | assignment <id|name> | doc <id> | stats
 *   bun run mcp                                     MCP server for Claude Code / Desktop
 *   bun run ui [--port 4317]                        local web UI
 *   bun run estimate [--course X] [--force]         Jev time/difficulty estimates for upcoming work
 *   bun run plan [--days 14]                        when to start each assignment
 *   bun run cli log <assignment> <time>             log actual time spent (calibrates estimates)
 *   bun run remind                                  desktop notifications for what to start today
 */
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { CanvasClient } from "./canvas/client.ts";
import { type Config, config, requireCanvasToken } from "./config.ts";
import { openDb } from "./db/index.ts";
import { DOC_KINDS, type DocKind, logTime, resolveCourse, setAssignmentDone } from "./db/repo.ts";
import { createEmbedder } from "./rag/embed.ts";
import { indexDocuments, kindLabel } from "./rag/indexer.ts";
import { search } from "./rag/search.ts";
import { fmtDate } from "./sync/format.ts";
import { syncAll } from "./sync/index.ts";
import { toolDefs } from "./tools.ts";

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;

async function typesafeClient(cfg: Config) {
  if (!cfg.TYPESAFE_API_KEY) throw new Error("TYPESAFE_API_KEY is not set. Add it to .env to enable time estimates.");
  const { TypeSafeClient } = await import("@typesafe-ai/sdk");
  return new TypeSafeClient({ apiKey: cfg.TYPESAFE_API_KEY, defaultModel: cfg.TYPESAFE_MODEL, timeout: 30_000 });
}

function planSettings(cfg: Config) {
  return {
    hoursPerDay: cfg.STUDY_HOURS_PER_DAY,
    maxPerAssignmentPerDay: cfg.MAX_HOURS_PER_ASSIGNMENT_PER_DAY,
    bufferDays: cfg.START_BUFFER_DAYS,
  };
}

async function main() {
  const [command = "help", ...rest] = Bun.argv.slice(2);
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      course: { type: "string", short: "c" },
      kind: { type: "string", short: "k" },
      limit: { type: "string", short: "n" },
      "no-files": { type: "boolean" },
      status: { type: "string" },
      force: { type: "boolean" },
      days: { type: "string" },
      note: { type: "string" },
      quiet: { type: "boolean", short: "q" },
      port: { type: "string" },
    },
  });
  const text = positionals.join(" ").trim();

  if (command === "mcp") {
    const { startMcpServer } = await import("./mcp.ts");
    return startMcpServer();
  }

  const cfg = config();
  const db = openDb(cfg.dbPath);
  const ctx = () => ({ db, embedder: createEmbedder(cfg) });

  switch (command) {
    case "sync": {
      const started = Date.now();
      if (cfg.CANVAS_API_TOKEN) {
        const client = new CanvasClient({
          baseUrl: cfg.CANVAS_BASE_URL,
          token: requireCanvasToken(cfg),
          concurrency: cfg.CANVAS_CONCURRENCY,
        });
        const summary = await syncAll({
          db,
          client,
          cfg,
          log: (m) => console.log(m),
          courseIds: values.course?.split(",").map(Number),
          skipFiles: values["no-files"],
        });
        console.log(`\n${bold("Indexing…")}`);
        const idx = await indexDocuments(db, createEmbedder(cfg), (m) => console.log(m));
        console.log(
          `\n${bold("Done")} in ${((Date.now() - started) / 1000).toFixed(0)}s — ${summary.courses} course(s), ` +
            `${Object.values(summary.documents).reduce((a, b) => a + b, 0)} documents, ${summary.requests} API requests, ` +
            `${idx.documents} re-indexed${idx.embedded ? `, ${idx.embedded} chunks embedded` : ""}.`,
        );
        if (summary.unavailable.length) console.log(dim(`Not available to your account (normal for hidden tabs): ${summary.unavailable.length} section(s)`));
        if (summary.errors.length) {
          console.log(`\n⚠ ${summary.errors.length} error(s):`);
          for (const e of summary.errors.slice(0, 20)) console.log(`  - ${e}`);
        }
      } else if (cfg.CANVAS_CALENDAR_FEED_URL) {
        const { syncCalendarFeed } = await import("./sync/feed.ts");
        console.log(dim("No CANVAS_API_TOKEN — syncing from the Canvas calendar feed."));
        await syncCalendarFeed(db, cfg.CANVAS_CALENDAR_FEED_URL, (m) => console.log(m));
        const idx = await indexDocuments(db, createEmbedder(cfg), (m) => console.log(m));
        console.log(`${bold("Done")} in ${((Date.now() - started) / 1000).toFixed(0)}s — ${idx.documents} document(s) re-indexed.`);
        console.log(dim("Tip: mark finished work with `bun run cli done <assignment>` — the feed doesn't include submission status."));
      } else {
        throw new Error(
          "Nothing to sync from. Set CANVAS_CALENDAR_FEED_URL (Canvas → Calendar → Calendar Feed) or CANVAS_API_TOKEN in .env",
        );
      }
      if (cfg.TYPESAFE_API_KEY) {
        const { runEstimates } = await import("./estimate/index.ts");
        console.log(`\n${bold("Estimating new/changed assignments…")}`);
        const r = await runEstimates({ db, judge: await typesafeClient(cfg), model: cfg.TYPESAFE_MODEL, log: (m) => console.log(m) });
        console.log(`${r.estimated} estimated, ${r.cached} unchanged. See: bun run plan`);
      }
      break;
    }

    case "ui": {
      const { startUi } = await import("./ui/server.ts");
      const server = await startUi(db, cfg, planSettings(cfg), Number(values.port ?? 4317));
      console.log(`${bold("procter UI")}  http://${server.hostname}:${server.port}  ${dim("(Ctrl+C to stop)")}`);
      return;
    }

    case "index": {
      const r = await indexDocuments(db, createEmbedder(cfg), (m) => console.log(m));
      console.log(`Indexed ${r.documents} document(s), ${r.chunks} chunk(s), embedded ${r.embedded}.`);
      break;
    }

    case "search": {
      if (!text) throw new Error('Usage: bun run search "<query>" [--course X] [--kind assignment,file]');
      const course = values.course ? resolveCourse(db, values.course) : null;
      if (values.course && !course) throw new Error(`No course matches "${values.course}"`);
      const kinds = values.kind?.split(",").map((k) => k.trim()) as DocKind[] | undefined;
      const bad = kinds?.filter((k) => !DOC_KINDS.includes(k));
      if (bad?.length) throw new Error(`Unknown kind(s): ${bad.join(", ")}. Valid: ${DOC_KINDS.join(", ")}`);
      const hits = await search(db, createEmbedder(cfg), text, {
        courseIds: course ? [course.id] : undefined,
        kinds,
        limit: Number(values.limit ?? 8),
      });
      if (!hits.length) console.log("No results.");
      for (const [i, h] of hits.entries()) {
        const snippet = h.text.split("\n\n").slice(1).join(" ").replace(/\s+/g, " ").slice(0, 320);
        console.log(`${bold(`${i + 1}. ${kindLabel(h.kind)}: ${h.title}`)}  ${dim(`[${h.course}] doc ${h.documentId} · ${h.matchedBy.join("+")}`)}`);
        if (h.url) console.log(dim(`   ${h.url}`));
        console.log(`   ${snippet}${snippet.length >= 320 ? "…" : ""}\n`);
      }
      break;
    }

    case "ask":
    case "chat": {
      const { createAskSession } = await import("./ask.ts");
      const session = createAskSession(cfg, ctx());
      const onTool = (name: string, input: unknown) => process.stderr.write(dim(`\n  ↳ ${name} ${JSON.stringify(input)}\n`));
      if (command === "ask") {
        if (!text) throw new Error('Usage: bun run ask "<question>"');
        await session.ask(text, (t) => process.stdout.write(t), onTool);
        process.stdout.write("\n");
        break;
      }
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      console.log(dim("Ask about your classes. Ctrl+C or 'exit' to quit."));
      for (;;) {
        const q = (await rl.question(bold("\n› "))).trim();
        if (!q) continue;
        if (q === "exit" || q === "quit") break;
        await session.ask(q, (t) => process.stdout.write(t), onTool);
        process.stdout.write("\n");
      }
      rl.close();
      break;
    }

    case "courses":
      console.log(await toolDefs.list_courses.run(ctx(), {}));
      break;
    case "upcoming":
      console.log(
        await toolDefs.list_assignments.run(ctx(), {
          course: values.course,
          status: (values.status as "upcoming") ?? "upcoming",
          limit: Number(values.limit ?? 30),
        }),
      );
      break;
    case "assignment": {
      const id = Number(text);
      console.log(
        await toolDefs.get_assignment.run(
          ctx(),
          Number.isInteger(id) && id > 0 ? { assignment_id: id } : { name: text, course: values.course },
        ),
      );
      break;
    }
    case "estimate": {
      const { runEstimates } = await import("./estimate/index.ts");
      const course = values.course ? resolveCourse(db, values.course) : null;
      if (values.course && !course) throw new Error(`No course matches "${values.course}"`);
      console.log(bold("Estimating upcoming assignments with TypeSafe…"));
      const r = await runEstimates({
        db,
        judge: await typesafeClient(cfg),
        model: cfg.TYPESAFE_MODEL,
        courseId: course?.id,
        horizonDays: Number(values.days ?? 60),
        force: values.force,
        log: (m) => console.log(m),
      });
      console.log(`${r.estimated} estimated, ${r.cached} unchanged (cached)${r.failed.length ? `, ${r.failed.length} failed` : ""}.`);
      console.log(dim("See the plan: bun run plan"));
      break;
    }

    case "plan": {
      const { buildPlan } = await import("./estimate/plan.ts");
      const { difficultyLabel } = await import("./estimate/model.ts");
      const { upcomingAssignmentIds, getEstimate } = await import("./estimate/index.ts");
      const course = values.course ? resolveCourse(db, values.course) : null;
      const horizonDays = Number(values.days ?? 30);
      const plan = buildPlan(db, planSettings(cfg), { courseId: course?.id, horizonDays });
      const missing = upcomingAssignmentIds(db, { courseId: course?.id, horizonDays }).filter((id) => !getEstimate(db, id));
      if (!plan.length) console.log("Nothing estimated yet. Run: bun run estimate");
      const statusLabel = { on_track: "", start_today: "START TODAY", overdue_start: "START NOW", at_risk: "AT RISK" } as const;
      for (const p of plan) {
        const tag = statusLabel[p.status];
        console.log(
          `${bold(p.recommendedStart)}  ${p.name} ${dim(`(${p.course})`)}${tag ? `  [33m${tag}[0m` : ""}`,
        );
        console.log(
          dim(
            `            due ${fmtDate(p.dueAt)} · ${p.estimate.low}–${p.estimate.high}h · ${difficultyLabel(p.difficulty)} ${p.taskType.replace(/_/g, " ")}` +
              (p.hoursLogged ? ` · ${p.hoursLogged}h logged` : "") +
              (p.notes.length ? ` · ${p.notes.join("; ")}` : ""),
          ),
        );
        if (p.shortfall) console.log(`            [31m${p.shortfall}h won't fit before the deadline at ${cfg.STUDY_HOURS_PER_DAY}h/day[0m`);
      }
      if (missing.length) console.log(dim(`
${missing.length} upcoming assignment(s) not estimated yet — run: bun run estimate`));
      break;
    }

    case "log": {
      const { parseDuration } = await import("./estimate/calibrate.ts");
      const durationArg = positionals[positionals.length - 1] ?? "";
      const minutes = parseDuration(durationArg);
      const ref = positionals.slice(0, -1).join(" ");
      if (!ref || minutes === null) throw new Error('Usage: bun run cli log <assignment id | name> <2h | 90m | 1:30> [--note "..."]');
      const id = /^\d+$/.test(ref)
        ? Number(ref)
        : (db
            .query(`SELECT id FROM v_assignments WHERE name LIKE $n ORDER BY ABS(julianday(due_at) - julianday('now')) LIMIT 1`)
            .get({ n: `%${ref}%` }) as { id: number } | null)?.id;
      if (!id) throw new Error(`No assignment matches "${ref}"`);
      const name = (db.query(`SELECT name FROM v_assignments WHERE id = $id`).get({ id }) as { name: string } | null)?.name ?? id;
      const total = logTime(db, id, minutes, values.note ?? null);
      console.log(`Logged ${(minutes / 60).toFixed(2)}h on ${name} (total ${(total / 60).toFixed(2)}h).`);
      break;
    }

    case "done":
    case "undone": {
      if (!text) throw new Error(`Usage: bun run cli ${command} <assignment id | name>`);
      const id = /^\d+$/.test(text)
        ? Number(text)
        : (db
            .query(
              `SELECT id FROM v_assignments WHERE name LIKE $n
               ORDER BY (due_at >= datetime('now')) DESC, ABS(julianday(due_at) - julianday('now')) LIMIT 1`,
            )
            .get({ n: `%${text}%` }) as { id: number } | null)?.id;
      const row = id ? (db.query(`SELECT name FROM v_assignments WHERE id = $id`).get({ id }) as { name: string } | null) : null;
      if (!id || !row) throw new Error(`No assignment matches "${text}"`);
      setAssignmentDone(db, id, command === "done");
      console.log(command === "done" ? `✓ Marked done: ${row.name}` : `Marked not done: ${row.name}`);
      break;
    }

    case "remind": {
      const { dueReminders, markSent } = await import("./estimate/remind.ts");
      const { notify } = await import("./notify.ts");
      const reminders = dueReminders(db, planSettings(cfg));
      for (const r of reminders) {
        if (!values.quiet) console.log(`${bold(r.title)}
  ${r.body}`);
        if (notify(r.title, r.body)) markSent(db, r);
      }
      if (!reminders.length && !values.quiet) console.log("Nothing to start today. 🎉");
      break;
    }

    case "doc":
      console.log(await toolDefs.get_document.run(ctx(), { document_id: Number(text) }));
      break;

    case "stats": {
      const docs = db.query(`SELECT kind, COUNT(*) n FROM documents GROUP BY kind ORDER BY n DESC`).all() as { kind: string; n: number }[];
      const files = db.query(`SELECT status, COUNT(*) n FROM files GROUP BY status`).all() as { status: string; n: number }[];
      const chunks = db.query(`SELECT COUNT(*) n, COUNT(embedding) e FROM chunks`).get() as { n: number; e: number };
      const raw = db.query(`SELECT COUNT(*) n FROM canvas_objects`).get() as { n: number };
      const last = db.query(`SELECT started_at, finished_at FROM sync_runs ORDER BY id DESC LIMIT 1`).get() as
        | { started_at: string; finished_at: string | null }
        | null;
      console.log(bold("Documents"));
      for (const d of docs) console.log(`  ${kindLabel(d.kind).padEnd(16)} ${d.n}`);
      console.log(bold("Files"));
      for (const f of files) console.log(`  ${f.status.padEnd(16)} ${f.n}`);
      console.log(`${bold("Chunks")}  ${chunks.n} (${chunks.e} embedded)`);
      console.log(`${bold("Raw Canvas objects")}  ${raw.n}`);
      console.log(`${bold("Last sync")}  ${last?.finished_at ?? last?.started_at ?? "never"}`);
      console.log(dim(`DB: ${cfg.dbPath}`));
      break;
    }

    default:
      console.log(
        [
          bold("procter-ai — Canvas knowledge base"),
          "",
          "  bun run sync [--course <id,...>] [--no-files]   Pull everything from Canvas and index it",
          "  bun run index                                   Rebuild chunks / embeddings",
          '  bun run search "<query>" [-c course] [-k assignment,file] [-n 8]',
          '  bun run ask "<question>"                        Answer using Claude + the knowledge base',
          "  bun run chat                                    Interactive Q&A",
          "  bun run cli courses                             List synced courses",
          "  bun run cli upcoming [-c course] [--status unsubmitted|missing|past|all]",
          "  bun run cli assignment <id | name> [-c course]  Everything about one assignment (+ attached file text)",
          "  bun run cli doc <document_id>                   Print a document",
          "  bun run cli stats                               What's in the knowledge base",
          "  bun run mcp                                     MCP server for Claude Code / Desktop",
          "  bun run ui [--port 4317]                        Local web UI (today, week planner, ask)",
          "",
          bold("Planning (TypeSafe Jev)"),
          "  bun run estimate [-c course] [--force]          Estimate time & difficulty of upcoming assignments",
          "  bun run plan [-c course] [--days 14]            Recommended start dates + day-by-day schedule",
          '  bun run cli log <id | name> <2h | 90m | 1:30>    Log time you actually spent (improves estimates)',
          "  bun run cli done <id | name>                    Mark an assignment finished (undone to revert)",
          "  bun run remind [-q]                             Desktop notification for what to start today",
        ].join("\n"),
      );
  }
}

main().catch((e) => {
  console.error(`\x1b[31m${(e as Error).message}\x1b[0m`);
  process.exit(1);
});
