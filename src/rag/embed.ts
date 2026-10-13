/**
 * Pluggable embedding providers. Vectors are L2-normalized so cosine = dot product.
 * With provider "none" the system runs on BM25 keyword search alone.
 */
import type { Config } from "../config.ts";

export interface Embedder {
  /** Stable id stored alongside vectors; changing models forces re-embedding. */
  readonly model: string;
  embed(texts: string[], kind: "document" | "query"): Promise<Float32Array[]>;
}

export function createEmbedder(cfg: Config): Embedder | null {
  switch (cfg.EMBEDDING_PROVIDER) {
    case "none":
      return null;
    case "voyage":
      if (!cfg.VOYAGE_API_KEY) throw new Error("EMBEDDING_PROVIDER=voyage but VOYAGE_API_KEY is empty");
      return new HttpEmbedder(`voyage:${cfg.VOYAGE_MODEL}`, 64, async (input, kind) => {
        const res = await post("https://api.voyageai.com/v1/embeddings", cfg.VOYAGE_API_KEY, {
          input,
          model: cfg.VOYAGE_MODEL,
          input_type: kind,
        });
        return (res as { data: { embedding: number[]; index: number }[] }).data;
      });
    case "openai":
      if (!cfg.OPENAI_API_KEY) throw new Error("EMBEDDING_PROVIDER=openai but OPENAI_API_KEY is empty");
      return new HttpEmbedder(`openai:${cfg.OPENAI_EMBEDDING_MODEL}`, 128, async (input) => {
        const res = await post("https://api.openai.com/v1/embeddings", cfg.OPENAI_API_KEY, {
          input,
          model: cfg.OPENAI_EMBEDDING_MODEL,
        });
        return (res as { data: { embedding: number[]; index: number }[] }).data;
      });
  }
}

class HttpEmbedder implements Embedder {
  constructor(
    readonly model: string,
    private readonly batchSize: number,
    private readonly call: (
      input: string[],
      kind: "document" | "query",
    ) => Promise<{ embedding: number[]; index: number }[]>,
  ) {}

  async embed(texts: string[], kind: "document" | "query"): Promise<Float32Array[]> {
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += this.batchSize) {
      const batch = texts.slice(i, i + this.batchSize);
      const data = await this.call(batch, kind);
      data.sort((a, b) => a.index - b.index);
      for (const d of data) out.push(normalize(Float32Array.from(d.embedding)));
    }
    return out;
  }
}

async function post(url: string, key: string, body: unknown, attempt = 0): Promise<unknown> {
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if ((res.status === 429 || res.status >= 500) && attempt < 5) {
    await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    return post(url, key, body, attempt + 1);
  }
  if (!res.ok) throw new Error(`Embedding request failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

export function normalize(v: Float32Array): Float32Array {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < v.length; i++) v[i]! /= n;
  return v;
}

export function toBlob(v: Float32Array): Uint8Array {
  return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
}

export function fromBlob(b: Uint8Array): Float32Array {
  // Copy to guarantee 4-byte alignment.
  const copy = new Uint8Array(b.byteLength);
  copy.set(b);
  return new Float32Array(copy.buffer);
}

export function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i]! * b[i]!;
  return s;
}
