/**
 * Minimal iCalendar (RFC 5545) reader for Canvas calendar feeds: unfolds lines,
 * unescapes text, and resolves DTSTART/DTEND (UTC, TZID local time, or all-day dates).
 */

export interface IcsEvent {
  uid: string;
  summary: string;
  description: string;
  /** Rich HTML description (Canvas sends X-ALT-DESC;FMTTYPE=text/html). */
  htmlDescription: string | null;
  url: string | null;
  location: string | null;
  start: Date | null;
  end: Date | null;
  allDay: boolean;
}

export function parseIcs(text: string): IcsEvent[] {
  // Unfold: a line starting with space/tab continues the previous one.
  const lines = text.replace(/\r\n?/g, "\n").replace(/\n[ \t]/g, "").split("\n");
  const events: IcsEvent[] = [];
  let cur: Record<string, { params: Record<string, string>; value: string }> | null = null;

  for (const line of lines) {
    if (line === "BEGIN:VEVENT") {
      cur = {};
      continue;
    }
    if (line === "END:VEVENT") {
      if (cur) events.push(toEvent(cur));
      cur = null;
      continue;
    }
    if (!cur) continue;
    const colon = findValueColon(line);
    if (colon < 0) continue;
    const [name, ...paramParts] = line.slice(0, colon).split(";");
    const params: Record<string, string> = {};
    for (const p of paramParts) {
      const eq = p.indexOf("=");
      if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, "");
    }
    cur[name!.toUpperCase()] = { params, value: line.slice(colon + 1) };
  }
  return events;
}

/** The value starts after the first colon that isn't inside a quoted parameter. */
function findValueColon(line: string): number {
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') quoted = !quoted;
    else if (line[i] === ":" && !quoted) return i;
  }
  return -1;
}

function toEvent(p: Record<string, { params: Record<string, string>; value: string }>): IcsEvent {
  const text = (k: string) => (p[k] ? unescapeText(p[k]!.value) : "");
  const start = p.DTSTART ? parseIcsDate(p.DTSTART.value, p.DTSTART.params) : null;
  const end = p.DTEND ? parseIcsDate(p.DTEND.value, p.DTEND.params) : null;
  return {
    uid: text("UID"),
    summary: text("SUMMARY"),
    description: text("DESCRIPTION"),
    htmlDescription: p["X-ALT-DESC"] ? unescapeText(p["X-ALT-DESC"].value) : null,
    url: p.URL ? p.URL.value.trim() : null,
    location: text("LOCATION") || null,
    start: start?.date ?? null,
    end: end?.date ?? null,
    allDay: start?.allDay ?? false,
  };
}

export function unescapeText(s: string): string {
  return s.replace(/\\([\\;,nN])/g, (_, c: string) => (c === "n" || c === "N" ? "\n" : c));
}

export function parseIcsDate(value: string, params: Record<string, string>): { date: Date; allDay: boolean } | null {
  const v = value.trim();
  const m = v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, z] = m;
  if (params.VALUE === "DATE" || h === undefined) {
    // All-day: treat as end of that local day (an all-day "due" item is due by day's end).
    return { date: new Date(Number(y), Number(mo) - 1, Number(d), 23, 59, 0), allDay: true };
  }
  const parts = [Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)] as const;
  if (z) return { date: new Date(Date.UTC(...parts)), allDay: false };
  if (params.TZID) return { date: zonedToUtc(parts, params.TZID), allDay: false };
  return { date: new Date(...parts), allDay: false }; // floating time = local
}

/** Convert a wall-clock time in an IANA zone to a UTC instant (no dependencies). */
function zonedToUtc(p: readonly [number, number, number, number, number, number], tz: string): Date {
  const asUtc = Date.UTC(...p);
  try {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    // Offset of the zone at (approximately) that instant; iterate once for DST edges.
    let guess = asUtc;
    for (let i = 0; i < 2; i++) {
      const f = Object.fromEntries(fmt.formatToParts(new Date(guess)).map((x) => [x.type, x.value]));
      const shown = Date.UTC(+f.year!, +f.month! - 1, +f.day!, +f.hour!, +f.minute!, +f.second!);
      guess = asUtc - (shown - guess);
    }
    return new Date(guess);
  } catch {
    return new Date(...p);
  }
}
