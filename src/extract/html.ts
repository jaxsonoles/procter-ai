import { NodeHtmlMarkdown } from "node-html-markdown";

const nhm = new NodeHtmlMarkdown({ keepDataImages: false, maxConsecutiveNewlines: 2 });

/** Elements that may stay open: the parser closes them itself, so they do not nest. */
const NO_DEPTH = new Set([
  "a", "area", "base", "br", "col", "dd", "dt", "embed", "hr", "img", "input", "li", "link", "meta",
  "option", "p", "source", "tbody", "td", "tfoot", "th", "thead", "tr", "track", "wbr",
]);
/** Conversion time grows with depth, and a file can be nothing but opening tags. Real pages stay far below this. */
const MAX_DEPTH = 200;

/** Canvas rich-content HTML → readable markdown. */
export function htmlToMarkdown(html: string | null | undefined): string {
  if (!html) return "";
  // Drop Canvas' screenreader-only/duplicated spans and scripts/styles before converting.
  let cleaned = dropBetween(html, /<script/gi, /<\/script\b[^<>]*>/gi);
  cleaned = dropBetween(cleaned, /<style/gi, /<\/style\b[^<>]*>/gi);
  cleaned = dropBetween(cleaned, /<span class="screenreader-only">/gi, /<\/span>/gi);
  cleaned = dropBetween(cleaned, /<!--/g, /--!?>/g);
  // A comment that never ends hides the rest of the page.
  const open = cleaned.indexOf("<!--");
  if (open >= 0) cleaned = cleaned.slice(0, open);
  if (tooDeep(cleaned)) return cleaned.replace(/<[^<>]*>/g, " ").replace(/[^\S\n]+/g, " ").trim();
  return nhm.translate(cleaned).trim();
}

/** Remove each `open`…`close` stretch in one pass. A lazy regex would rescan the text for every unclosed `open`. */
function dropBetween(text: string, open: RegExp, close: RegExp): string {
  let out = "";
  let pos = 0;
  for (;;) {
    open.lastIndex = pos;
    const start = open.exec(text);
    if (!start) break;
    close.lastIndex = open.lastIndex;
    if (!close.exec(text)) break;
    out += text.slice(pos, start.index);
    pos = close.lastIndex;
  }
  return out + text.slice(pos);
}

function tooDeep(html: string): boolean {
  const opened = new Map<string, number>();
  let depth = 0;
  for (const m of html.matchAll(/<(\/?)([a-z][a-z0-9-]*)/gi)) {
    const tag = m[2]!.toLowerCase();
    if (NO_DEPTH.has(tag)) continue;
    const n = opened.get(tag) ?? 0;
    if (!m[1]) {
      opened.set(tag, n + 1);
      if (++depth > MAX_DEPTH) return true;
    } else if (n > 0) {
      opened.set(tag, n - 1);
      depth--;
    }
  }
  return false;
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
  const tags = /<a\b[^<>]*>/gi;
  const end = /<\/a>/gi;
  for (let tag = tags.exec(html); tag; tag = tags.exec(html)) {
    const href = /href="([^"]*)"/i.exec(tag[0])?.[1];
    const id = href && /\/files\/(\d+)/.exec(href)?.[1];
    if (!id) continue;
    end.lastIndex = tags.lastIndex;
    const close = end.exec(html);
    if (!close) break;
    const ref = out.get(Number(id));
    const text = html.slice(tags.lastIndex, close.index).replace(/<[^<>]+>/g, "").replace(/\s+/g, " ").trim();
    if (ref && text && !ref.name) ref.name = text;
    tags.lastIndex = end.lastIndex;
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
