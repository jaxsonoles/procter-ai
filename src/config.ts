import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

const csvIds = z
  .string()
  .optional()
  .transform((s) =>
    (s ?? "")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean)
      .map(Number),
  );

const EnvSchema = z.object({
  CANVAS_BASE_URL: z
    .url()
    .default("https://canvas.instructure.com")
    .transform((u) => u.replace(/\/+$/, "")),
  CANVAS_API_TOKEN: z.string().default(""),
  /** Token-free fallback: Canvas → Calendar → "Calendar Feed" link (.ics). */
  CANVAS_CALENDAR_FEED_URL: z.string().default(""),
  CANVAS_COURSE_SCOPE: z.enum(["active", "all"]).default("active"),
  CANVAS_COURSE_IDS: csvIds,
  CANVAS_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(4),
  MAX_FILE_MB: z.coerce.number().positive().default(50),

  DATA_DIR: z.string().default("./data"),

  EMBEDDING_PROVIDER: z.enum(["voyage", "openai", "none"]).default("none"),
  VOYAGE_API_KEY: z.string().default(""),
  VOYAGE_MODEL: z.string().default("voyage-3.5"),
  OPENAI_API_KEY: z.string().default(""),
  OPENAI_EMBEDDING_MODEL: z.string().default("text-embedding-3-small"),

  ASK_MODEL: z.string().default("claude-opus-5-5"),
  ASK_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),

  // Estimator / planner (TypeSafe Jev). The SDK reads TYPESAFE_API_KEY itself.
  TYPESAFE_API_KEY: z.string().default(""),
  TYPESAFE_MODEL: z.string().default("jev-latest"),
  STUDY_HOURS_PER_DAY: z.coerce.number().positive().max(16).default(3),
  MAX_HOURS_PER_ASSIGNMENT_PER_DAY: z.coerce.number().positive().max(12).default(3),
  START_BUFFER_DAYS: z.coerce.number().int().min(0).max(14).default(1),
});

export type Config = z.infer<typeof EnvSchema> & {
  dbPath: string;
  filesDir: string;
};

let cached: Config | undefined;

/**
 * Validate and normalize configuration.
 * The project's `.env` takes precedence over variables already set in the OS environment
 * (Bun's built-in loader does the opposite), so a stale global key can't shadow this project's.
 */
export function config(): Config {
  if (cached) return cached;
  const fileEnv = readDotEnv(resolve(import.meta.dir, "..", ".env"));
  // Treat empty strings as "unset" so zod defaults apply.
  const env = Object.fromEntries(
    Object.entries({ ...process.env, ...fileEnv }).filter(([, v]) => v !== undefined && v !== ""),
  );
  // Libraries that read process.env directly (e.g. the Anthropic SDK) should see the same values.
  for (const [k, v] of Object.entries(fileEnv)) if (v !== "") process.env[k] = v;
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid configuration (.env):\n${z.prettifyError(parsed.error)}`);
  }
  const dataDir = resolve(parsed.data.DATA_DIR);
  cached = {
    ...parsed.data,
    DATA_DIR: dataDir,
    dbPath: resolve(dataDir, "procter.db"),
    filesDir: resolve(dataDir, "files"),
  };
  return cached;
}

export function requireCanvasToken(cfg: Config): string {
  if (!cfg.CANVAS_API_TOKEN) {
    throw new Error(
      "CANVAS_API_TOKEN is not set. Create one in Canvas → Account → Settings → New Access Token, then add it to .env",
    );
  }
  return cfg.CANVAS_API_TOKEN;
}

/** Minimal .env parser: KEY=VALUE lines, optional quotes, `#` comments. */
export function readDotEnv(path: string): Record<string, string> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return {};
  }
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let value = m[2]!.trim();
    const q = value[0];
    if ((q === '"' || q === "'") && value.endsWith(q) && value.length >= 2) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, "");
    out[m[1]!] = value;
  }
  return out;
}
