/**
 * Local web UI: `bun run ui` → http://127.0.0.1:4317
 *
 * Serves one static page plus a small JSON API over the same code the CLI uses.
 * Listens on loopback only. Writes require a JSON body from the page's own origin,
 * and the Host header is checked so other websites can't reach it through DNS rebinding.
 */
import { resolve } from "node:path";
import type { Config } from "../config.ts";
import type { DB } from "../db/index.ts";
import { logTime, setAssignmentDone } from "../db/repo.ts";
import { parseDuration } from "../estimate/calibrate.ts";
import type { PlanSettings } from "../estimate/plan.ts";
import { kindLabel } from "../rag/indexer.ts";
import { buildUiState } from "./state.ts";

export type Job = "sync" | "estimate";
export type JobRunner = (job: Job) => Promise<{ ok: boolean; output: string }>;
export type AskFn = (question: string, emit: (event: Record<string, unknown>) => void) => Promise<void>;

export interface UiDeps {
  db: DB;
  cfg: Pick<Config, "CANVAS_API_TOKEN" | "CANVAS_CALENDAR_FEED_URL" | "TYPESAFE_API_KEY">;
  settings: PlanSettings;
  runJob: JobRunner;
  /** Claude Q&A when ANTHROPIC_API_KEY is set; otherwise the page gets keyword/hybrid search hits. */
  ask: AskFn | null;
  /** Start a new conversation (drops Claude's history). */
  resetAsk?: () => void;
  search: (query: string) => Promise<{ title: string; kind: string; course: string; url: string | null; snippet: string }[]>;
}

const PAGE = resolve(import.meta.dir, "index.html");
const json = (data: unknown, status = 200) => Response.json(data, { status });

export function createUiHandler(deps: UiDeps, port: number): (req: Request) => Promise<Response> {
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  let running: Job | null = null;

  return async (req) => {
    const url = new URL(req.url);
    if (!allowedHosts.has(req.headers.get("host") ?? "")) return new Response("Forbidden host", { status: 403 });

    if (req.method === "GET") {
      if (url.pathname === "/") return new Response(Bun.file(PAGE), { headers: { "content-type": "text/html; charset=utf-8" } });
      if (url.pathname === "/api/state") {
        const hours = Number(url.searchParams.get("hours"));
        const settings = hours > 0 && hours <= 16 ? { ...deps.settings, hoursPerDay: hours } : deps.settings;
        return json(
          buildUiState(deps.db, deps.cfg, settings, {
            weekOffset: Number(url.searchParams.get("week")) || 0,
            defaultHoursPerDay: deps.settings.hoursPerDay,
            canAsk: !!deps.ask,
          }),
        );
      }
      return new Response("Not found", { status: 404 });
    }

    if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
    const origin = req.headers.get("origin");
    if (origin && !allowedHosts.has(origin.replace(/^https?:\/\//, ""))) return new Response("Forbidden origin", { status: 403 });
    if (!req.headers.get("content-type")?.startsWith("application/json")) return new Response("Expected JSON", { status: 415 });
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;

    const assignmentId = () => {
      const id = Number(body.id);
      const ok = Number.isInteger(id) && deps.db.query(`SELECT 1 FROM v_assignments WHERE id = $id`).get({ id });
      if (!ok) throw new HttpError(404, "Unknown assignment");
      return id;
    };

    try {
      switch (url.pathname) {
        case "/api/done": {
          setAssignmentDone(deps.db, assignmentId(), body.done !== false);
          return json({ ok: true });
        }
        case "/api/log": {
          const id = assignmentId();
          const minutes = parseDuration(String(body.duration ?? ""));
          if (minutes === null || minutes <= 0 || minutes > 24 * 60) throw new HttpError(400, "Use a duration like 45m, 1h30m, or 1:30");
          const total = logTime(deps.db, id, minutes, typeof body.note === "string" && body.note ? body.note : null);
          return json({ ok: true, minutes, totalMinutes: total });
        }
        case "/api/sync":
        case "/api/estimate": {
          const job = url.pathname === "/api/sync" ? "sync" : "estimate";
          if (running) throw new HttpError(409, `A ${running} is already running`);
          running = job;
          try {
            return json(await deps.runJob(job));
          } finally {
            running = null;
          }
        }
        case "/api/ask/reset": {
          deps.resetAsk?.();
          return json({ ok: true });
        }
        case "/api/ask": {
          const question = String(body.question ?? "").trim().slice(0, 4000);
          if (!question) throw new HttpError(400, "Ask a question");
          return streamAnswer(deps, question);
        }
      }
    } catch (e) {
      if (e instanceof HttpError) return json({ ok: false, error: e.message }, e.status);
      return json({ ok: false, error: (e as Error).message }, 500);
    }
    return new Response("Not found", { status: 404 });
  };
}

/** Newline-delimited JSON events: {type:"text"|"tool"|"hits"|"error"|"done", …}. */
function streamAnswer(deps: UiDeps, question: string): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const emit = (e: Record<string, unknown>) => controller.enqueue(enc.encode(`${JSON.stringify(e)}\n`));
      try {
        if (deps.ask) await deps.ask(question, emit);
        else emit({ type: "hits", hits: await deps.search(question) });
      } catch (e) {
        emit({ type: "error", error: (e as Error).message });
      }
      emit({ type: "done" });
      controller.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" } });
}

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Runs `bun src/cli.ts <job>` so sync/estimate behave exactly like the CLI. */
export const cliJobRunner: JobRunner = async (job) => {
  const proc = Bun.spawn([process.execPath, resolve(import.meta.dir, "..", "cli.ts"), job], {
    cwd: resolve(import.meta.dir, "..", ".."),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, NO_COLOR: "1" },
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  // Strip ANSI colors from the CLI output.
  const output = `${out}${err}`.replace(/\x1b\[[0-9;]*m/g, "").trim();
  return { ok: code === 0, output: output.split("\n").slice(-12).join("\n") };
};

export async function startUi(db: DB, cfg: Config, settings: PlanSettings, port: number) {
  const { createEmbedder } = await import("../rag/embed.ts");
  const { search } = await import("../rag/search.ts");
  const embedder = createEmbedder(cfg);
  const ctx = { db, embedder };

  let ask: AskFn | null = null;
  let resetAsk: (() => void) | undefined;
  if (process.env.ANTHROPIC_API_KEY) {
    const { createAskSession } = await import("../ask.ts");
    let session = createAskSession(cfg, ctx);
    resetAsk = () => {
      session = createAskSession(cfg, ctx);
    };
    ask = async (question, emit) => {
      await session.ask(
        question,
        (text) => emit({ type: "text", text }),
        (name, input) => emit({ type: "tool", name, input }),
      );
    };
  }

  const deps: UiDeps = {
    db,
    cfg,
    settings,
    runJob: cliJobRunner,
    ask,
    resetAsk,
    search: async (q) =>
      (await search(db, embedder, q, { limit: 8 })).map((h) => ({
        title: h.title,
        kind: kindLabel(h.kind),
        course: h.course,
        url: h.url,
        snippet: h.text
          .split("\n\n")
          .slice(1)
          .join(" ")
          .replace(/\*\*|__|^#+\s*|\s#+\s|`/gm, " ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 280),
      })),
  };
  const server = Bun.serve({ hostname: "127.0.0.1", port, idleTimeout: 255, fetch: createUiHandler(deps, port) });
  return server;
}
