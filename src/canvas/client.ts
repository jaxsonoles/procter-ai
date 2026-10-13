/**
 * Minimal, dependency-free Canvas REST client.
 * - Bearer auth
 * - Link-header pagination
 * - Concurrency limiting + backoff on throttling (403 "Rate Limit Exceeded" / 429)
 * - Typed "not available to you" errors so sync can skip hidden tabs gracefully
 */

export class CanvasHttpError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    body: string,
  ) {
    super(`Canvas ${status} on ${path}: ${body.slice(0, 200)}`);
  }
  /** 401/403/404 usually mean "this tab/feature is hidden or disabled for students". */
  get isUnavailable(): boolean {
    return this.status === 401 || this.status === 403 || this.status === 404;
  }
}

type Query = Record<string, string | number | boolean | Array<string | number> | undefined>;

export interface CanvasClientOptions {
  baseUrl: string;
  token: string;
  concurrency?: number;
  fetchImpl?: typeof fetch;
}

export class CanvasClient {
  readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly maxConcurrent: number;
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  requestCount = 0;

  constructor(opts: CanvasClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.token = opts.token;
    this.maxConcurrent = opts.concurrency ?? 4;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  /** GET a single JSON resource. `path` is relative to /api/v1 (e.g. "/courses/1"). */
  async get<T = unknown>(path: string, query?: Query): Promise<T> {
    const res = await this.request(this.url(path, query));
    return (await res.json()) as T;
  }

  /** GET every page of a paginated list endpoint. */
  async list<T = unknown>(path: string, query?: Query): Promise<T[]> {
    const out: T[] = [];
    let next: string | undefined = this.url(path, { per_page: 100, ...query });
    while (next) {
      const res = await this.request(next);
      const body = (await res.json()) as T[] | Record<string, unknown>;
      // A few endpoints wrap lists in an object; normalize.
      if (Array.isArray(body)) out.push(...body);
      else out.push(body as T);
      next = parseNextLink(res.headers.get("link"));
    }
    return out;
  }

  /**
   * Download a binary (Canvas file `url`). Canvas redirects to a signed storage URL;
   * we follow redirects manually so the bearer token is never sent to third-party hosts.
   */
  async download(url: string): Promise<Uint8Array> {
    return this.limit(async () => {
      let current = url;
      for (let hop = 0; hop < 6; hop++) {
        const sameHost = new URL(current).host === new URL(this.baseUrl).host;
        const res = await this.fetchImpl(current, {
          redirect: "manual",
          headers: sameHost ? { Authorization: `Bearer ${this.token}` } : {},
        });
        this.requestCount++;
        if (res.status >= 300 && res.status < 400) {
          const loc = res.headers.get("location");
          if (!loc) throw new CanvasHttpError(res.status, current, "redirect without location");
          current = new URL(loc, current).toString();
          continue;
        }
        if (!res.ok) throw new CanvasHttpError(res.status, current, await res.text());
        return new Uint8Array(await res.arrayBuffer());
      }
      throw new Error(`Too many redirects downloading ${url}`);
    });
  }

  url(path: string, query?: Query): string {
    const u = new URL(path.startsWith("http") ? path : `${this.baseUrl}/api/v1${path}`);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v === undefined) continue;
      if (Array.isArray(v)) for (const item of v) u.searchParams.append(k, String(item));
      else u.searchParams.set(k, String(v));
    }
    return u.toString();
  }

  private async request(url: string): Promise<Response> {
    return this.limit(async () => {
      for (let attempt = 0; ; attempt++) {
        const res = await this.fetchImpl(url, {
          headers: { Authorization: `Bearer ${this.token}`, Accept: "application/json" },
        });
        this.requestCount++;
        if (res.ok) return res;
        const body = await res.text();
        const throttled =
          res.status === 429 || (res.status === 403 && /rate limit/i.test(body));
        if ((throttled || res.status >= 500) && attempt < 5) {
          await sleep(500 * 2 ** attempt + Math.random() * 250);
          continue;
        }
        throw new CanvasHttpError(res.status, new URL(url).pathname, body);
      }
    });
  }

  private async limit<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>((r) => this.waiting.push(r));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }
}

export function parseNextLink(header: string | null): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(",")) {
    const m = part.match(/<([^>]+)>\s*;\s*rel="next"/);
    if (m) return m[1];
  }
  return undefined;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
