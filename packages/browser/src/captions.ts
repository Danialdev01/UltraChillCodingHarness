/** Captions as timed lines, from the formats the platforms serve (YouTube's json3, WebVTT, SubRip). */

export interface Cue {
  /** Seconds from the start. */
  at: number;
  text: string;
}

const clean = (text: string) =>
  text
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

export function parseCaptions(raw: string): Cue[] {
  const cues: Cue[] = [];
  const add = (at: number, line: string) => {
    const text = clean(line);
    // Rolling captions repeat the line before; one copy is enough.
    if (text && cues.at(-1)?.text !== text) cues.push({ at, text });
  };
  if (raw.trimStart().startsWith("{")) {
    let data: { events?: { tStartMs?: number; segs?: { utf8?: string }[] }[] };
    try {
      data = JSON.parse(raw);
    } catch {
      return [];
    }
    for (const e of data.events ?? []) if (e.segs) add((e.tStartMs ?? 0) / 1000, e.segs.map((s) => s.utf8 ?? "").join(""));
    return cues;
  }
  for (const block of raw.replace(/\r/g, "").split(/\n\s*\n/)) {
    const lines = block.split("\n");
    const i = lines.findIndex((l) => l.includes("-->"));
    const time = i < 0 ? null : /(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})\s*-->/.exec(lines[i]!);
    if (!time) continue;
    const at = Number(time[1] ?? 0) * 3600 + Number(time[2]) * 60 + Number(time[3]) + Number(`0.${time[4]}`);
    for (const line of lines.slice(i + 1)) add(at, line);
  }
  return cues;
}

/** `m:ss`, or `h:mm:ss` past an hour. */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const pad = (n: number) => String(n).padStart(2, "0");
  const h = Math.floor(s / 3600);
  return h ? `${h}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}`;
}

/** Cues joined into lines of about a sentence or two, each led by its time. */
export function transcriptText(cues: readonly Cue[]): string {
  const lines: Cue[] = [];
  for (const cue of cues) {
    const last = lines.at(-1);
    if (last && last.text.length < 160 && cue.at - last.at < 20) last.text += ` ${cue.text}`;
    else lines.push({ ...cue });
  }
  return lines.map((l) => `[${clock(l.at)}] ${l.text}`).join("\n");
}

/** Reads `[m:ss] text` lines back, as a speech model writes them, moved on by `offset` seconds. */
export function parseClockLines(text: string, offset = 0): Cue[] {
  const cues: Cue[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*\[(?:(\d+):)?(\d{1,3}):(\d{2})\]\s*(.*)$/.exec(line);
    if (m) {
      const words = clean(m[4]!);
      if (words) cues.push({ at: offset + Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]), text: words });
    } else if (line.trim()) {
      const last = cues.at(-1);
      if (last) last.text += ` ${clean(line)}`;
      else cues.push({ at: offset, text: clean(line) });
    }
  }
  return cues;
}
