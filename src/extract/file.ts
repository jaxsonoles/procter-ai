import { extname } from "node:path";
import { htmlToMarkdown } from "./html.ts";

export type ExtractResult =
  | { ok: true; text: string; pages?: number }
  | { ok: false; reason: string };

const TEXT_EXT = new Set([
  ".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".xml", ".yaml", ".yml", ".tex",
  ".py", ".java", ".c", ".h", ".cpp", ".hpp", ".cs", ".js", ".ts", ".jsx", ".tsx", ".go", ".rs",
  ".rb", ".php", ".swift", ".kt", ".m", ".r", ".sql", ".sh", ".ipynb", ".css", ".scss",
]);
const OFFICE_EXT = new Set([".docx", ".pptx", ".xlsx", ".odt", ".odp", ".ods", ".rtf"]);

/** Cheap pre-check so we don't bother downloading things we can't read. */
export function isExtractable(filename: string, contentType?: string | null): boolean {
  const ext = extname(filename).toLowerCase();
  return (
    ext === ".pdf" ||
    ext === ".html" ||
    ext === ".htm" ||
    TEXT_EXT.has(ext) ||
    OFFICE_EXT.has(ext) ||
    contentType === "application/pdf" ||
    !!contentType?.startsWith("text/")
  );
}

/** Pull readable text (markdown where possible) out of a downloaded file. */
export async function extractFileText(
  bytes: Uint8Array,
  filename: string,
  contentType?: string | null,
): Promise<ExtractResult> {
  const ext = extname(filename).toLowerCase();
  try {
    if (ext === ".pdf" || contentType === "application/pdf") return await extractPdf(bytes);
    if (OFFICE_EXT.has(ext)) return await extractOffice(bytes);
    if (ext === ".html" || ext === ".htm") return ok(htmlToMarkdown(new TextDecoder().decode(bytes)));
    if (ext === ".ipynb") return ok(notebookToText(new TextDecoder().decode(bytes)));
    if (TEXT_EXT.has(ext) || contentType?.startsWith("text/")) return ok(new TextDecoder().decode(bytes));
    if (ext === ".doc" || ext === ".ppt" || ext === ".xls") {
      return { ok: false, reason: `legacy ${ext} format not supported (re-save as ${ext}x)` };
    }
    return { ok: false, reason: `unsupported file type ${ext || contentType || "unknown"}` };
  } catch (e) {
    return { ok: false, reason: `extraction failed: ${(e as Error).message}` };
  }
}

function ok(text: string, pages?: number): ExtractResult {
  const t = text.replace(/\u0000/g, "").trim();
  if (!t) return { ok: false, reason: "no extractable text (scanned/image-only?)" };
  return { ok: true, text: t, pages };
}

async function extractPdf(bytes: Uint8Array): Promise<ExtractResult> {
  const { getDocumentProxy, extractText } = await import("unpdf");
  const pdf = await getDocumentProxy(new Uint8Array(bytes));
  const { text, totalPages } = await extractText(pdf, { mergePages: false });
  const pages = (text as string[]).map((t, i) => `<!-- page ${i + 1} -->\n${t.trim()}`);
  return ok(pages.join("\n\n"), totalPages);
}

async function extractOffice(bytes: Uint8Array): Promise<ExtractResult> {
  const { parseOffice } = await import("officeparser");
  const ast = await parseOffice(Buffer.from(bytes));
  const res = (await ast.to("md")) as unknown;
  const md =
    typeof res === "string"
      ? res
      : String((res as { value?: unknown }).value ?? "");
  return ok(
    md
      .replace(/^---\n[\s\S]*?\n---\n/, "") // front-matter
      .replace(/\s*\{#[\w-]+\}/g, ""), // heading anchors
  );
}

function notebookToText(json: string): string {
  const nb = JSON.parse(json) as { cells?: { cell_type: string; source: string | string[] }[] };
  return (nb.cells ?? [])
    .map((c) => {
      const src = Array.isArray(c.source) ? c.source.join("") : c.source;
      return c.cell_type === "code" ? "```python\n" + src + "\n```" : src;
    })
    .join("\n\n");
}
