/** Small formatting helpers shared by document builders and tools. */

export function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function fmtBytes(n: number | null | undefined): string {
  if (!n) return "—";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

/** Render "key: value" lines, skipping empty values. */
export function fields(entries: Array<[string, unknown]>): string {
  return entries
    .filter(([, v]) => v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0))
    .map(([k, v]) => `- **${k}:** ${Array.isArray(v) ? v.join(", ") : String(v)}`)
    .join("\n");
}

export function section(title: string, body: string | null | undefined): string {
  const b = (body ?? "").trim();
  return b ? `## ${title}\n\n${b}` : "";
}

export function joinBlocks(...blocks: Array<string | null | undefined | false>): string {
  return blocks.filter((b): b is string => !!b && b.trim().length > 0).join("\n\n");
}

export function safeFilename(name: string): string {
  return name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").slice(0, 120);
}
