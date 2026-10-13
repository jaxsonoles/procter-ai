<img src="assets/icon.svg" width="64" height="64" alt="">

# procter-ai

A personal knowledge base for your classes, built from **everything the Canvas API will give a student**, with hybrid RAG search and Claude-powered Q&A.

> "When is Lab 2 due and what file format do they want?"
> "What's the late policy in Chem?"
> "What did the professor say about the midterm in announcements?"
> "What do I still need to turn in this week?"

Assignment instructions often live **only in an attached PDF/DOCX**. procter downloads those files, extracts their text, and links them to the assignment so search and Q&A treat them as part of it.

## What gets synced

| Canvas data | Stored as |
|---|---|
| Courses, terms, sections, nav tabs, current grade | course overview doc |
| Syllabus (+ linked files) | syllabus doc |
| Assignments: dates, overrides, points, group weight, submission types, rubric, my status/score, instructor feedback | assignment doc |
| Files: PDF, DOCX, PPTX, XLSX, ODT, RTF, TXT/MD/code, notebooks | file doc (full text, with a "Referenced by" header) |
| Modules and their items | module doc (course outline) |
| Pages (incl. ones only reachable through modules) | page doc |
| Announcements (full history), discussions **with replies** | announcement / discussion docs |
| Quizzes (classic), calendar events (exams, review sessions) | quiz / event docs |
| Teachers, TAs, designers: email, pronouns, bio | contacts doc |
| Grades table + weights | grades doc |
| Inbox conversations | conversation docs |
| Raw JSON of every object above, plus enrollments, groups, folders, rubrics, external tools… | `canvas_objects` table (archive) |

Hidden tabs (Files/Pages turned off by the instructor) are skipped cleanly. Files linked from assignments, pages, modules, and announcements are still found and downloaded.

## Setup

Requires [Bun](https://bun.sh) ≥ 1.3.

```bash
bun install
cp .env.example .env
```

Edit `.env`:

1. **`CANVAS_BASE_URL`**: your school's Canvas URL, e.g. `https://canvas.myschool.edu`
2. **`CANVAS_API_TOKEN`**: Canvas → Account → Settings → **+ New Access Token**
   - **If your school blocks student tokens**, set **`CANVAS_CALENDAR_FEED_URL`** instead (Canvas → Calendar → **Calendar Feed**, bottom right). `sync` then imports every dated assignment and event, with titles, due dates, and descriptions. The feed is generated live, so each sync is current. It doesn't include files, grades, modules, or submission status, so mark finished work with `bun run cli done "<assignment>"`. If you get a token later, add it; the full API sync replaces the feed data.
3. *(optional)* **`EMBEDDING_PROVIDER=voyage`** + `VOYAGE_API_KEY` for semantic search. Without it, search is BM25 keyword-only, which still works well for course material.
4. *(optional)* **`ANTHROPIC_API_KEY`** for `ask` / `chat`. Not needed if you use the MCP server from Claude Code.
5. *(optional)* **`TYPESAFE_API_KEY`** for time & difficulty estimates and start-date planning.

## Usage

```bash
bun run sync                     # pull everything + index (re-run anytime; it's incremental)
bun run sync --course 12345      # just one course
bun run sync --no-files          # skip downloads (faster)

bun run search "late policy" -c chem
bun run search "lab report format" -k assignment,file

bun run ask "what's due this week and how much is each worth?"
bun run chat                     # follow-up questions

bun run cli courses              # synced courses + grades
bun run cli upcoming             # upcoming assignments (--status unsubmitted|missing|past|all)
bun run cli assignment "lab 2"   # everything about an assignment incl. attached file text
bun run cli stats
```

### Web UI

```bash
bun run ui                       # http://127.0.0.1:4317 (--port to change)
```

- **Today**: what to start today, ordered by urgency, with the at-risk warning, the next 7 days of planned hours, and time logging. Check an item to mark it done (Undo is in the toast).
- **Week**: the planner's day-by-day board. The hours/day stepper re-plans live and is saved in your browser.
- **Ask**: Claude answers with the knowledge-base tools when `ANTHROPIC_API_KEY` is set. Without a key, it shows search results.

**Sync now** and **Estimate N new** run the same CLI commands. The server only listens on localhost.

### Time estimates & "when should I start?" (TypeSafe Jev)

Set `TYPESAFE_API_KEY` in `.env`. Each `sync` then estimates new or changed assignments automatically. Assignments that haven't changed are not sent to Jev again.

```bash
bun run estimate                 # estimate upcoming, unsubmitted assignments (next 60 days)
bun run plan                     # recommended start dates, at-risk work, day-by-day schedule
bun run cli log "lab 2" 1h30m    # log time you actually spent: makes future estimates fit *your* pace
bun run remind                   # desktop notification: what to start today / what's due in 24h
```

How it works:

1. **Jev judges, code calculates.** One Jev request per assignment asks 9 typed questions: task type, scope, difficulty, outside research, group work, multiple deliverables, required reading, external platform, and whether the instructions are complete. The assignment instructions and the text of attached files go into each request.
2. **Hours** come from a readable table (task type × scope) averaged over Jev's probabilities. Multipliers cover difficulty, research, and stages. Explicit word/page counts and quiz time limits found in the text are blended in. Tune the table in `src/estimate/model.ts`.
3. **Calibration:** after you finish an assignment, its logged time teaches the model your pace, per task type. Factors start at 1.0 and move as you log more.
4. **Planning** fills your daily study capacity (`STUDY_HOURS_PER_DAY`) backward from each deadline, latest first, so clustered deadlines push start dates earlier. Then it subtracts `START_BUFFER_DAYS`, plus one more day for challenging work.

`ask`, `chat`, and the MCP server also get a `workload_plan` tool ("what should I work on today?").

Run reminders daily with Windows Task Scheduler (adjust the path and time):

```powershell
schtasks /Create /SC DAILY /ST 08:00 /TN "procter-ai remind" /TR "cmd /c cd /d C:\path\to\procter-ai && bun src\cli.ts sync && bun src\cli.ts remind -q"
```

### Use it from Claude Code / Claude Desktop (MCP)

`bun run mcp` starts an MCP server with the tools `list_courses`, `search_knowledge_base`, `get_document`, `list_assignments`, `get_assignment`, and `course_overview`.

- **Claude Code:** `.mcp.json` is already in this repo. Open the project and approve the `procter-ai` server.
- **Claude Desktop:** add to `claude_desktop_config.json`:
  ```json
  { "mcpServers": { "procter-ai": { "command": "bun", "args": ["src/cli.ts", "mcp"], "cwd": "C:/path/to/procter-ai" } } }
  ```

## How it works

```
Canvas REST API ──► sync/ ──► canvas_objects (raw JSON archive)
   (paginated,         │
    throttle-aware)    ├──► documents (one markdown doc per item)
                       └──► files/ (downloads) ──► extract/ (pdf, docx, pptx…) ──► documents
                                                                                     │
                         rag/indexer: chunk (heading/paragraph-aware) + context header + embed
                                                                                     │
                         rag/search: BM25 (SQLite FTS5) ⊕ vectors ──RRF──► hits
                                                                                     │
                         tools.ts ──► ask.ts (Claude tool use)  /  mcp.ts (MCP server)
```

- **Storage:** a single SQLite file at `data/procter.db`, plus downloaded files in `data/files/<course>/`. `data/` is gitignored.
- **Incremental:** documents are content-hashed and only changed ones are re-chunked/re-embedded. Unchanged files aren't re-downloaded.
- **Agentic RAG:** `ask` gives Claude the knowledge-base tools, so it can search, open the full assignment plus its attachments, and check due dates, instead of answering from a single top-k retrieval.
- **Typed views** for later features: `v_assignments` and `v_courses` (SQL views over the raw archive).

## Development

```bash
bun test          # unit + end-to-end tests against a fake Canvas server
bun run typecheck
```

## Roadmap

- [x] Canvas knowledge base + hybrid search + Q&A
- [x] Assignment **time & difficulty estimator** (TypeSafe Jev) with personal calibration
- [x] "When to start" planning + desktop reminders
- [ ] Tune the hours table and Jev questions against real logged data (see `docs/roadmap.md`)
- [ ] OCR for scanned PDFs / images; New Quizzes content; scheduled background sync
