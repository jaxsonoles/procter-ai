/**
 * Markdown-aware chunker.
 * Splits on headings, then paragraphs, then sentences, packing pieces up to `maxChars`
 * with a small overlap so answers spanning a boundary are still retrievable.
 */
export interface ChunkOptions {
  maxChars?: number;
  overlapChars?: number;
}

export function chunkText(text: string, opts: ChunkOptions = {}): string[] {
  const maxChars = opts.maxChars ?? 1800;
  const overlap = opts.overlapChars ?? 200;
  const clean = text.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];

  const pieces = splitRecursive(clean, maxChars);
  const chunks: string[] = [];
  let cur = "";
  for (const p of pieces) {
    if (cur && cur.length + p.length + 2 > maxChars) {
      chunks.push(cur.trim());
      const tail = cur.slice(-overlap);
      // Start overlap at a word boundary.
      cur = tail.slice(Math.max(0, tail.indexOf(" ") + 1)) + "\n\n" + p;
    } else {
      cur = cur ? `${cur}\n\n${p}` : p;
    }
  }
  if (cur.trim()) chunks.push(cur.trim());
  return chunks;
}

const SEPARATORS = [/\n(?=#{1,6} )/, /\n\n/, /\n/, /(?<=[.!?])\s+/, /\s+/];

function splitRecursive(text: string, maxChars: number, level = 0): string[] {
  if (text.length <= maxChars) return [text];
  const sep = SEPARATORS[level];
  if (!sep) {
    // Hard split as last resort.
    const out: string[] = [];
    for (let i = 0; i < text.length; i += maxChars) out.push(text.slice(i, i + maxChars));
    return out;
  }
  const parts = text.split(sep).map((p) => p.trim()).filter(Boolean);
  if (parts.length === 1) return splitRecursive(text, maxChars, level + 1);
  return parts.flatMap((p) => (p.length > maxChars ? splitRecursive(p, maxChars, level + 1) : [p]));
}
