# Roadmap

## Phase 1: Knowledge base (done)

Canvas sync → SQLite archive + markdown documents → hybrid search → Claude Q&A / MCP.

## Phase 2: Time & difficulty estimator (done, v1)

`src/estimate/`:

- **Jev judgments** (`questions.ts`): one TypeSafe request per assignment with 9 typed questions (task type, scope, difficulty, research, group work, multi-stage, reading, external platform, instruction completeness). Raw answers are stored in `estimates.judgments`, so the hours model can be retuned without asking Jev again.
- **Code features** (`inputs.ts`): explicit word/page/problem counts, quiz time limits, points, grade weight, rubric size.
- **Hours model** (`model.ts`): task type × scope table averaged over Jev's probabilities, plus multipliers. All of it is readable and tunable.
- **Calibration** (`calibrate.ts`): shrunk per-type factors from logged time on finished work.
- **Planning** (`plan.ts`): backward, capacity-aware scheduling with buffers. `remind.ts` sends a once-a-day desktop notification.

## Phase 3: Local web UI (done)

`src/ui/`: a loopback-only `Bun.serve` app with Today, Week, and Ask views over the same planner and tools as the CLI.

## Next

1. **Validate on real data.** After a few weeks of `log` entries, compare estimates with actual time per task type. Adjust `HOURS_TABLE` and the multipliers, or check Jev answers that look wrong. If `instructions_complete` or `task_type` misfire, refine the question wording (Jev reads literally) and bump `ESTIMATOR_VERSION`.
2. **Learned model.** With enough logs, follow TypeSafe's feature-discovery approach: use Jev probabilities and the code features as columns in a small regression model that predicts `log(actual hours)`, replacing the hand table.
3. **Effort signals from Canvas:** past scores on similar assignments (struggling → more time), and score statistics where the course exposes them.
4. **Calendar integration:** write planned work blocks to Google Calendar. Read busy times to set per-day capacity instead of a constant `STUDY_HOURS_PER_DAY`.
5. **Time tracking UX:** `procter start <assignment>` / `procter stop` timers, so logging takes no effort.
