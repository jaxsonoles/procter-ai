/**
 * Hybrid retrieval: BM25 (SQLite FTS5) + optional dense vectors, fused with
 * Reciprocal Rank Fusion. Vector search is brute-force over normalized vectors,
 * which is plenty fast for a student's worth of courses (tens of thousands of chunks).
 */
import type { DB } from "../db/index.ts";
import { courseName, type DocKind } from "../db/repo.ts";
import { dot, type Embedder, fromBlob } from "./embed.ts";

export interface SearchFilters {
  courseIds?: number[];
  kinds?: DocKind[];
  documentIds?: number[];
}

export interface SearchHit {
  chunkId: number;
  documentId: number;
  kind: DocKind;
  title: string;
  courseId: number | null;
  course: string;
  url: string | null;
  text: string;
  score: number;
  matchedBy: ("keyword" | "semantic")[];
}

const STOPWORDS = new Set(
  "a an and are as at be by can do does for from has have how i if in is it its me my of on or should that the their them there these this to was what when where which who why will with you your".split(
    " ",
  ),
);

/** Turn free text into a safe FTS5 query (OR of quoted terms, prefix-matching longer words). */
export function toFtsQuery(q: string): string | null {
  const terms = (q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => !STOPWORDS.has(t));
  const uniq = [...new Set(terms)];
  if (!uniq.length) return null;
  return uniq.map((t) => (t.length >= 4 ? `"${t}"*` : `"${t}"`)).join(" OR ");
}

function filterSql(f: SearchFilters, params: Record<string, string | number>): string {
  const parts: string[] = [];
  if (f.courseIds?.length) {
    parts.push(`d.course_id IN (${f.courseIds.map((id, i) => ((params[`c${i}`] = id), `$c${i}`)).join(",")})`);
  }
  if (f.kinds?.length) {
    parts.push(`d.kind IN (${f.kinds.map((k, i) => ((params[`k${i}`] = k), `$k${i}`)).join(",")})`);
  }
  if (f.documentIds?.length) {
    parts.push(`d.id IN (${f.documentIds.map((id, i) => ((params[`d${i}`] = id), `$d${i}`)).join(",")})`);
  }
  return parts.length ? ` AND ${parts.join(" AND ")}` : "";
}

export function keywordSearch(db: DB, query: string, f: SearchFilters = {}, limit = 50): { id: number; rank: number }[] {
  const fts = toFtsQuery(query);
  if (!fts) return [];
  const params: Record<string, string | number> = { q: fts, limit };
  const rows = db
    .query(
      `SELECT c.id AS id
       FROM chunks_fts
       JOIN chunks c ON c.id = chunks_fts.rowid
       JOIN documents d ON d.id = c.document_id
       WHERE chunks_fts MATCH $q${filterSql(f, params)}
       ORDER BY bm25(chunks_fts)
       LIMIT $limit`,
    )
    .all(params) as { id: number }[];
  return rows.map((r, i) => ({ id: r.id, rank: i }));
}

// In-process vector cache (useful for the long-lived MCP server / chat session).
let vecCache: { model: string; stamp: string; rows: { id: number; doc: number; course: number | null; kind: string; v: Float32Array }[] } | null =
  null;

function loadVectors(db: DB, model: string) {
  const stamp = JSON.stringify(
    db.query(`SELECT COUNT(*) n, MAX(id) m FROM chunks WHERE embed_model = $model`).get({ model }),
  );
  if (vecCache && vecCache.model === model && vecCache.stamp === stamp) return vecCache.rows;
  const rows = (
    db
      .query(
        `SELECT c.id, c.document_id AS doc, d.course_id AS course, d.kind, c.embedding
         FROM chunks c JOIN documents d ON d.id = c.document_id
         WHERE c.embed_model = $model`,
      )
      .all({ model }) as { id: number; doc: number; course: number | null; kind: string; embedding: Uint8Array }[]
  ).map((r) => ({ id: r.id, doc: r.doc, course: r.course, kind: r.kind, v: fromBlob(r.embedding) }));
  vecCache = { model, stamp, rows };
  return rows;
}

export async function semanticSearch(
  db: DB,
  embedder: Embedder,
  query: string,
  f: SearchFilters = {},
  limit = 50,
): Promise<{ id: number; rank: number; sim: number }[]> {
  const [qv] = await embedder.embed([query], "query");
  if (!qv) return [];
  const courseSet = f.courseIds?.length ? new Set(f.courseIds) : null;
  const kindSet = f.kinds?.length ? new Set<string>(f.kinds) : null;
  const docSet = f.documentIds?.length ? new Set(f.documentIds) : null;
  const scored: { id: number; sim: number }[] = [];
  for (const r of loadVectors(db, embedder.model)) {
    if (courseSet && (r.course === null || !courseSet.has(r.course))) continue;
    if (kindSet && !kindSet.has(r.kind)) continue;
    if (docSet && !docSet.has(r.doc)) continue;
    scored.push({ id: r.id, sim: dot(qv, r.v) });
  }
  scored.sort((a, b) => b.sim - a.sim);
  return scored.slice(0, limit).map((s, i) => ({ ...s, rank: i }));
}

export async function search(
  db: DB,
  embedder: Embedder | null,
  query: string,
  opts: SearchFilters & { limit?: number; perDocument?: number } = {},
): Promise<SearchHit[]> {
  const limit = opts.limit ?? 10;
  const perDoc = opts.perDocument ?? 2;
  const K = 60;
  const fused = new Map<number, { score: number; by: Set<"keyword" | "semantic"> }>();
  const add = (id: number, rank: number, by: "keyword" | "semantic") => {
    const e = fused.get(id) ?? { score: 0, by: new Set() };
    e.score += 1 / (K + rank + 1);
    e.by.add(by);
    fused.set(id, e);
  };
  for (const r of keywordSearch(db, query, opts)) add(r.id, r.rank, "keyword");
  if (embedder) for (const r of await semanticSearch(db, embedder, query, opts)) add(r.id, r.rank, "semantic");

  const ranked = [...fused.entries()].sort((a, b) => b[1].score - a[1].score);
  const getChunk = db.query(
    `SELECT c.id, c.text, d.id AS document_id, d.kind, d.title, d.course_id, d.url
     FROM chunks c JOIN documents d ON d.id = c.document_id WHERE c.id = $id`,
  );
  const perDocCount = new Map<number, number>();
  const hits: SearchHit[] = [];
  for (const [id, e] of ranked) {
    if (hits.length >= limit) break;
    const row = getChunk.get({ id }) as {
      id: number;
      text: string;
      document_id: number;
      kind: DocKind;
      title: string;
      course_id: number | null;
      url: string | null;
    } | null;
    if (!row) continue;
    const n = perDocCount.get(row.document_id) ?? 0;
    if (n >= perDoc) continue;
    perDocCount.set(row.document_id, n + 1);
    hits.push({
      chunkId: row.id,
      documentId: row.document_id,
      kind: row.kind,
      title: row.title,
      courseId: row.course_id,
      course: courseName(db, row.course_id),
      url: row.url,
      text: row.text,
      score: e.score,
      matchedBy: [...e.by],
    });
  }
  return hits;
}
