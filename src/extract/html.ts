import { NodeHtmlMarkdown } from "node-html-markdown";

const nhm = new NodeHtmlMarkdown({ keepDataImages: false, maxConsecutiveNewlines: 2 });

/** Canvas rich-content HTML → readable markdown. */
export function htmlToMarkdown(html: string | null | undefined): string {
  if (!html) return "";
  // Drop Canvas' screenreader-only/duplicated spans and scripts/styles before converting.
  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<span class="screenreader-only">[\s\S]*?<\/span>/gi, "");
  return nhm.translate(cleaned).trim();
}

export interface FileRef {
  fileId: number;
  courseId: number | null;
  /** Link text, when the reference is an <a> tag (usually the file name). */
  name?: string;
}

/**
 * Find Canvas file references inside rich-content HTML.
 * Matches links like /courses/123/files/456, /files/456/download, data-api-endpoint=".../files/456",
 * and absolute URLs to the same.
 */
export function findFileRefs(html: string | null | undefined): FileRef[] {
  if (!html) return [];
  const out = new Map<number, FileRef>();
  const re = /(?:\/courses\/(\d+))?\/files\/(\d+)/g;
  for (const m of html.matchAll(re)) {
    const fileId = Number(m[2]);
    if (!Number.isFinite(fileId)) continue;
    const courseId = m[1] ? Number(m[1]) : null;
    const prev = out.get(fileId);
    if (!prev || (prev.courseId === null && courseId !== null)) out.set(fileId, { fileId, courseId });
  }
  // Link text for <a href=".../files/123">Homework 3.pdf</a>
  for (const m of html.matchAll(/<a\b[^>]*href="[^"]*\/files\/(\d+)[^"]*"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const ref = out.get(Number(m[1]));
    const text = m[2]!.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
    if (ref && text && !ref.name) ref.name = text;
  }
  return [...out.values()];
}

/** External links (Google Docs, publisher sites, YouTube…) worth surfacing as metadata. */
export function findExternalLinks(html: string | null | undefined, canvasHost: string): string[] {
  if (!html) return [];
  const out = new Set<string>();
  for (const m of html.matchAll(/href="(https?:\/\/[^"]+)"/g)) {
    const href = m[1]!.replace(/&amp;/g, "&");
    try {
      if (new URL(href).host !== canvasHost) out.add(href);
    } catch {
      /* ignore malformed */
    }
  }
  return [...out];
}
