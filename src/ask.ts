/**
 * Agentic RAG: Claude answers questions by calling the knowledge-base tools
 * (search, open documents, list assignments, …) until it has what it needs.
 */
import Anthropic from "@anthropic-ai/sdk";
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { Config } from "./config.ts";
import { listCourses } from "./db/repo.ts";
import { type ToolContext, toolDefs } from "./tools.ts";

const SYSTEM = `You are Procter, a study assistant with access to a knowledge base built from the student's Canvas LMS: courses, syllabi, assignments (and the full text of attached PDF/DOCX/PPTX files), modules, pages, announcements, discussions, quizzes, calendar events, instructor contact info, grades, and inbox messages.

How to work:
- Ground every factual claim in the knowledge base. Use the tools; don't guess due dates, policies, or requirements.
- Assignment instructions often live only in an attached file. When asked about a specific assignment, call get_assignment (it includes attached file text) rather than relying on a search snippet.
- For "what's due / what am I missing" questions, use list_assignments. For "when should I start / how long will this take / what should I work on today", use workload_plan (time estimates and start dates). For policies (late work, grading, attendance, office hours), search the syllabus first, then announcements.
- If the course is ambiguous, call list_courses. If searches come up empty, try different wording or a broader course filter before concluding it isn't there.
- If the knowledge base genuinely doesn't contain the answer, say so plainly and suggest where in Canvas to look.

Answer style:
- Lead with the direct answer. Be concise; use short lists for multi-part answers.
- Cite sources inline as [Course › Title](url) using the urls from tool results (omit the link if none).
- Show dates with weekday, date, and time (e.g. "Fri Oct 17, 11:59 PM").`;

export interface AskSession {
  ask(question: string, onText: (t: string) => void, onTool?: (name: string, input: unknown) => void): Promise<string>;
}

export function createAskSession(cfg: Config, ctx: ToolContext): AskSession {
  const client = new Anthropic();
  const tools = Object.entries(toolDefs).map(([name, def]) => ({
    ...betaZodTool({
      name,
      description: def.description,
      inputSchema: def.input,
      run: async (input) => (def.run as (c: ToolContext, a: unknown) => string | Promise<string>)(ctx, input),
    }),
    eager_input_streaming: true,
  }));

  const courses = listCourses(ctx.db)
    .map((c) => `- ${c.name}${c.course_code ? ` (${c.course_code})` : ""} — id ${c.id}${c.term ? `, ${c.term}` : ""}`)
    .join("\n");
  const system = `${SYSTEM}\n\nSynced courses:\n${courses || "(none yet — tell the user to run `bun run sync`)"}`;

  let history: BetaMessageParam[] = [];

  return {
    async ask(question, onText, onTool) {
      const now = new Date().toLocaleString("en-US", { dateStyle: "full", timeStyle: "short" });
      const userTurn: BetaMessageParam = {
        role: "user",
        content: `${question}\n\n(Current date/time: ${now})`,
      };
      const runner = client.beta.messages.toolRunner({
        model: cfg.ASK_MODEL,
        max_tokens: 64000,
        thinking: { type: "adaptive" },
        output_config: { effort: cfg.ASK_EFFORT },
        // Re-route automatically if a safety classifier declines (falls back to another model).
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
        tools,
        messages: [...history, userTurn],
        max_iterations: 15,
        stream: true,
      });

      let answer = "";
      let last: Anthropic.Beta.BetaMessage | undefined;
      for await (const stream of runner) {
        for await (const event of stream) {
          if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
            answer += event.delta.text;
            onText(event.delta.text);
          }
        }
        last = await stream.finalMessage();
        for (const b of last.content) if (b.type === "tool_use") onTool?.(b.name, b.input);
        if (last.stop_reason === "refusal") {
          const msg = "\n\n(The request was declined by the model's safety system.)";
          answer += msg;
          onText(msg);
          break;
        }
        if (last.stop_reason === "max_tokens" && last.content.some((b) => b.type === "tool_use")) {
          throw new Error("Model output was truncated mid tool call; try a narrower question.");
        }
      }

      // Keep the conversation for follow-ups (chat mode).
      const msgs = [...runner.params.messages];
      const tail = msgs[msgs.length - 1];
      if (last && tail?.role !== "assistant") msgs.push({ role: "assistant", content: last.content });
      history = msgs;
      return answer;
    },
  };
}
