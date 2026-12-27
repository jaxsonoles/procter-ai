# procter-ai: notes for agents

Bun + TypeScript (strict). SQLite via `bun:sqlite`. No build step; run `src/cli.ts` directly.

- `bun test`: unit tests + e2e tests against `test/fake-canvas.ts`. Add fake routes there when syncing a new endpoint.
- `bun run typecheck`: `tsc --noEmit`.

Layout:
- `src/canvas/`: REST client (pagination, throttling, safe redirects) and loose zod schemas.
- `src/sync/`: harvester. Each section runs via `step()`, which treats 401/403/404 as "unavailable" (not an error). Docs are pruned only for sections that fetched successfully.
- `src/extract/`: HTML→markdown, file reference discovery, file text extraction (unpdf for PDF, officeparser for Office formats).
- `src/rag/`: chunker, embeddings (voyage/openai/none), indexer (content-hash incremental), hybrid search (FTS5 BM25 + vectors, RRF).
- `src/tools.ts`: the single source of tool definitions, shared by `ask.ts` (Claude tool runner) and `mcp.ts`.
- `src/estimate/`: time/difficulty estimator. `questions.ts` holds the TypeSafe Jev questions (typed judgments only, no math). `inputs.ts` builds the Jev state and code features. `model.ts` turns probabilities into hours. `calibrate.ts` learns from logged time. `plan.ts` does backward capacity scheduling. `remind.ts` sends notifications. Bump `ESTIMATOR_VERSION` when questions or the model change.
- `src/ui/`: local web UI (`bun run ui`). `state.ts` builds one JSON snapshot from `buildPlan`. `server.ts` is a loopback-only `Bun.serve` with a small JSON API. `index.html` is the whole frontend (vanilla JS, no build).
- `src/db/`: schema migrations (append to `MIGRATIONS`, never edit old entries) and the repo helpers.

Conventions: documents are markdown, `(kind, source_id)` is unique, and raw Canvas JSON always goes to `canvas_objects` too.
