/**
 * Download + extract Canvas files, and turn each into a searchable document.
 *
 * File documents carry a "Referenced by" header naming the assignments/pages/announcements
 * that link to them, so a search for "Homework 3 instructions" finds the PDF even when the
 * assignment description itself is empty.
 */
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { CanvasHttpError } from "../canvas/client.ts";
import * as T from "../canvas/types.ts";
import {
  courseName,
  type DocKind,
  getDocument,
  getFile,
  linksTo,
  saveObject,
  upsertDocument,
  upsertFile,
} from "../db/repo.ts";
import { extractFileText, isExtractable } from "../extract/file.ts";
import { fields, fmtBytes, fmtDate, joinBlocks, safeFilename } from "./format.ts";
import type { Ctx } from "./index.ts";

export interface FileTask {
  fileId: number;
  courseId: number;
  meta?: T.Attachment;
  /** Link text from the referencing HTML, used as a fallback display name. */
  name?: string;
}

export async function processFiles(ctx: Ctx, tasks: FileTask[]) {
  const result = { extracted: 0, skipped: 0, errors: 0, unchanged: 0 };
  let done = 0;
  await Promise.all(
    tasks.map(async (task) => {
      const r = await processOne(ctx, task);
      result[r]++;
      done++;
      if (done % 25 === 0 || done === tasks.length) ctx.log(`  files ${done}/${tasks.length}`);
    }),
  );
  ctx.log(
    `✓ files: ${result.extracted} extracted, ${result.unchanged} unchanged, ${result.skipped} skipped, ${result.errors} errors`,
  );
  return result;
}

type Outcome = "extracted" | "skipped" | "errors" | "unchanged";

async function processOne(ctx: Ctx, task: FileTask): Promise<Outcome> {
  const { db, client, cfg } = ctx;
  let meta = task.meta;
  try {
    if (!meta) {
      // Files referenced from a course whose Files tab is hidden are still usually fetchable.
      const raw = await client
        .get(`/courses/${task.courseId}/files/${task.fileId}`)
        .catch(() => client.get(`/files/${task.fileId}`));
      meta = T.Attachment.parse(raw);
      saveObject(db, "file", task.fileId, task.courseId, raw);
    } else {
      saveObject(db, "file", task.fileId, task.courseId, meta);
    }
  } catch (e) {
    const status = e instanceof CanvasHttpError ? e.status : 0;
    upsertFile(db, {
      id: task.fileId,
      course_id: task.courseId,
      display_name: task.name ?? null,
      content_type: null,
      size: null,
      updated_at: null,
      local_path: null,
      status: "error",
      error: status ? `metadata ${status} (locked or deleted?)` : (e as Error).message,
    });
    return "errors";
  }

  const name = meta.display_name ?? meta.filename ?? task.name ?? `file-${task.fileId}`;
  const contentType = meta["content-type"] ?? meta.content_type ?? null;
  const updatedAt = meta.modified_at ?? meta.updated_at ?? null;
  const prev = getFile(db, task.fileId);
  const base = {
    id: task.fileId,
    course_id: task.courseId,
    display_name: name,
    content_type: contentType,
    size: meta.size ?? null,
    updated_at: updatedAt,
  };

  const unchanged =
    prev?.status === "extracted" &&
    prev.updated_at === updatedAt &&
    prev.size === (meta.size ?? null) &&
    !!prev.local_path &&
    existsSync(prev.local_path) &&
    !!getDocument(db, "file", task.fileId);
  if (unchanged) {
    // Refresh header (referrers may have changed) without re-downloading.
    const doc = getDocument(db, "file", task.fileId)!;
    const text = doc.body.split("\n\n---\n\n").slice(1).join("\n\n---\n\n");
    writeFileDoc(ctx, task, meta, name, contentType, text, JSON.parse(doc.meta).pages);
    return "unchanged";
  }

  const tooBig = (meta.size ?? 0) > cfg.MAX_FILE_MB * 1024 * 1024;
  const reason = meta.locked_for_user
    ? "locked"
    : !meta.url
      ? "no download url"
      : tooBig
        ? `larger than ${cfg.MAX_FILE_MB} MB`
        : !isExtractable(name, contentType)
          ? `not a text document (${contentType ?? "unknown type"})`
          : null;
  if (reason) {
    upsertFile(db, { ...base, local_path: null, status: "skipped", error: reason });
    // Still index the name so "where's the lecture 4 video?" can be answered.
    writeFileDoc(ctx, task, meta, name, contentType, `_File not downloaded: ${reason}._`);
    return "skipped";
  }

  try {
    const bytes = await client.download(meta.url!);
    const dir = join(cfg.filesDir, String(task.courseId));
    mkdirSync(dir, { recursive: true });
    const localPath = join(dir, `${task.fileId}-${safeFilename(name)}`);
    await Bun.write(localPath, bytes);

    const res = await extractFileText(bytes, name, contentType);
    if (!res.ok) {
      upsertFile(db, { ...base, local_path: localPath, status: "skipped", error: res.reason });
      writeFileDoc(ctx, task, meta, name, contentType, `_Downloaded but no text extracted: ${res.reason}._`);
      return "skipped";
    }
    upsertFile(db, { ...base, local_path: localPath, status: "extracted", error: null });
    writeFileDoc(ctx, task, meta, name, contentType, res.text, res.pages);
    return "extracted";
  } catch (e) {
    upsertFile(db, { ...base, local_path: null, status: "error", error: (e as Error).message });
    return "errors";
  }
}

function writeFileDoc(
  ctx: Ctx,
  task: FileTask,
  meta: T.Attachment,
  name: string,
  contentType: string | null,
  text: string,
  pages?: number,
) {
  const { db } = ctx;
  const referrers = linksTo(db, "file", task.fileId)
    .map((l) => {
      const kind = (l.from_kind === "syllabus" ? "syllabus" : l.from_kind) as DocKind;
      const d = getDocument(db, kind, l.from_id);
      return d ? `${kind}: ${d.title}` : null;
    })
    .filter((x): x is string => !!x);

  const header = joinBlocks(
    fields([
      ["Course", courseName(db, task.courseId)],
      ["File name", name],
      ["Type", contentType],
      ["Size", fmtBytes(meta.size)],
      ["Pages", pages],
      ["Updated", fmtDate(meta.modified_at ?? meta.updated_at)],
      ["Referenced by", referrers],
    ]),
  );
  upsertDocument(db, {
    kind: "file",
    sourceId: String(task.fileId),
    courseId: task.courseId,
    title: name,
    url: `${ctx.cfg.CANVAS_BASE_URL}/courses/${task.courseId}/files/${task.fileId}`,
    updatedAt: meta.modified_at ?? meta.updated_at,
    body: `${header}\n\n---\n\n${text}`,
    meta: { pages, content_type: contentType, size: meta.size, referenced_by: referrers },
  });
}
