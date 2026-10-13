/**
 * Turns documents into chunks (+ optional embeddings). Incremental: only documents whose
 * content hash changed since the last index are re-chunked, and only chunks missing an
 * embedding for the current model are embedded.
 */
import type { DB } from "../db/index.ts";
import { courseName, type DocRow } from "../db/repo.ts";
import { chunkText } from "./chunk.ts";
import { type Embedder, toBlob } from "./embed.ts";

const KIND_LABEL: Record<string, string> = {
  course: "Course overview",
  syllabus: "Syllabus",
  assignment: "Assignment",
  page: "Page",
  file: "File",
  module: "Module",
  announcement: "Announcement",
  discussion: "Discussion",
  quiz: "Quiz",
  event: "Calendar event",
  people: "Contacts",
  grades: "Grades",
  conversation: "Inbox message",
};

export function kindLabel(kind: string): string {
  return KIND_LABEL[kind] ?? kind;
}

/** Context header prepended to every chunk so each chunk stands on its own in retrieval. */
export function chunkHeader(db: DB, doc: Pick<DocRow, "kind" | "title" | "course_id">): string {
  return `[${courseName(db, doc.course_id)}] ${kindLabel(doc.kind)}: ${doc.title}`;
}

export async function indexDocuments(
  db: DB,
  embedder: Embedder | null,
  log: (m: string) => void = () => {},
): Promise<{ documents: number; chunks: number; embedded: number }> {
  const stale = db
    .query(`SELECT * FROM documents WHERE indexed_hash IS NULL OR indexed_hash != content_hash`)
    .all() as DocRow[];

  const del = db.query(`DELETE FROM chunks WHERE document_id = $id`);
  const ins = db.query(`INSERT INTO chunks (document_id, idx, text) VALUES ($doc, $idx, $text)`);
  const mark = db.query(`UPDATE documents SET indexed_hash = content_hash WHERE id = $id`);
  let chunkCount = 0;
  db.transaction(() => {
    for (const doc of stale) {
      del.run({ id: doc.id });
      const header = chunkHeader(db, doc);
      const parts = chunkText(doc.body);
      if (!parts.length) parts.push("(empty)");
      parts.forEach((text, idx) => ins.run({ doc: doc.id, idx, text: `${header}\n\n${text}` }));
      chunkCount += parts.length;
      mark.run({ id: doc.id });
    }
  })();
  if (stale.length) log(`Indexed ${stale.length} changed document(s) → ${chunkCount} chunk(s)`);

  let embedded = 0;
  if (embedder) {
    const todo = db
      .query(`SELECT id, text FROM chunks WHERE embedding IS NULL OR embed_model IS NOT $model`)
      .all({ model: embedder.model }) as { id: number; text: string }[];
    if (todo.length) log(`Embedding ${todo.length} chunk(s) with ${embedder.model}…`);
    const upd = db.query(`UPDATE chunks SET embedding = $emb, embed_model = $model WHERE id = $id`);
    const BATCH = 256;
    for (let i = 0; i < todo.length; i += BATCH) {
      const batch = todo.slice(i, i + BATCH);
      const vecs = await embedder.embed(
        batch.map((c) => c.text),
        "document",
      );
      db.transaction(() => {
        batch.forEach((c, j) => upd.run({ emb: toBlob(vecs[j]!), model: embedder.model, id: c.id }));
      })();
      embedded += batch.length;
      if (todo.length > BATCH) log(`  embedded ${embedded}/${todo.length}`);
    }
  }
  return { documents: stale.length, chunks: chunkCount, embedded };
}
