import { describe, expect, test } from "bun:test";
import { parseNextLink } from "../src/canvas/client.ts";
import { findFileRefs, htmlToMarkdown } from "../src/extract/html.ts";
import { chunkText } from "../src/rag/chunk.ts";
import { dot, fromBlob, normalize, toBlob } from "../src/rag/embed.ts";
import { toFtsQuery } from "../src/rag/search.ts";

describe("canvas pagination", () => {
  test("parses rel=next from Link header", () => {
    const h = '<https://x/api/v1/courses?page=2>; rel="next", <https://x/api/v1/courses?page=1>; rel="first"';
    expect(parseNextLink(h)).toBe("https://x/api/v1/courses?page=2");
    expect(parseNextLink('<https://x/a?page=1>; rel="first"')).toBeUndefined();
    expect(parseNextLink(null)).toBeUndefined();
  });
});

describe("html", () => {
  test("finds file references in many Canvas link styles", () => {
    const html = `
      <a href="/courses/12/files/345?wrap=1">HW.pdf</a>
      <a href="https://canvas.school.edu/files/678/download">Rubric</a>
      <img data-api-endpoint="https://canvas.school.edu/api/v1/courses/12/files/999">`;
    const refs = findFileRefs(html);
    expect(refs.map((r) => r.fileId).sort()).toEqual([345, 678, 999]);
    expect(refs.find((r) => r.fileId === 345)).toMatchObject({ courseId: 12, name: "HW.pdf" });
    expect(refs.find((r) => r.fileId === 678)?.courseId).toBeNull();
  });

  test("converts to markdown", () => {
    expect(htmlToMarkdown("<h2>Due</h2><p><strong>Friday</strong></p>")).toBe("## Due\n\n**Friday**");
  });
});

describe("chunking", () => {
  test("short text is one chunk", () => {
    expect(chunkText("hello")).toEqual(["hello"]);
  });

  test("long text is split under the limit with overlap", () => {
    const text = Array.from({ length: 60 }, (_, i) => `Paragraph ${i} ${"word ".repeat(30)}`).join("\n\n");
    const chunks = chunkText(text, { maxChars: 600, overlapChars: 100 });
    expect(chunks.length).toBeGreaterThan(5);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(600 + 120);
    expect(chunks.join(" ")).toContain("Paragraph 59");
  });
});

describe("search helpers", () => {
  test("FTS query drops stopwords and quotes terms", () => {
    expect(toFtsQuery("When is the midterm?")).toBe('"midterm"*');
    expect(toFtsQuery('"; DROP TABLE')).toBe('"drop"* OR "table"*');
    expect(toFtsQuery("the a of")).toBeNull();
  });

  test("vector blob round trip + cosine", () => {
    const v = normalize(Float32Array.from([3, 4]));
    const back = fromBlob(toBlob(v));
    expect(dot(v, back)).toBeCloseTo(1, 5);
  });
});
