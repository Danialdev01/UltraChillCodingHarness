/**
 * Where in a draft the writing help may look, and where its marks stand as
 * the text changes. Pure: positions are UTF-16 offsets, as a textarea's are.
 */

export interface Range {
  from: number;
  to: number;
}

export interface Sentence extends Range {
  text: string;
}

export type MarkSource = "browser" | "ai";

/** A mistake: what stands there, and what could, best first. */
export interface WritingMark extends Range {
  wrong: string;
  suggestions: string[];
  reason: string;
  source: MarkSource;
}

/** The draft's sentences, without the space around them. A line break ends one. */
export function sentencesOf(text: string): Sentence[] {
  const out: Sentence[] = [];
  for (const match of text.matchAll(/[^\n]+/g)) {
    let start = match.index;
    for (const part of match[0].split(/(?<=[.!?]["')\]]*)(?=\s)/)) {
      const lead = part.length - part.trimStart().length;
      const trimmed = part.trim();
      if (trimmed) out.push({ from: start + lead, to: start + lead + trimmed.length, text: trimmed });
      start += part.length;
    }
  }
  return out;
}

/** Code, links, paths, mentions and names in code's own spelling: never checked, never learned. */
export function skippedRanges(text: string): Range[] {
  const out: Range[] = [];
  for (const match of text.matchAll(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g)) out.push({ from: match.index, to: match.index + match[0].length });
  for (const match of text.matchAll(/\S+/g)) {
    if (isToken(match[0])) out.push({ from: match.index, to: match.index + match[0].length });
  }
  return out;
}

function isToken(word: string): boolean {
  const core = word.replace(/^["'([{]+|["')\]},.;:!?]+$/g, "");
  return (
    /[\\/_\d@#$<>{}=|~^]/.test(core) ||
    core.startsWith("-") ||
    /[\p{L}\p{N}][.:][\p{L}\p{N}]/u.test(core) ||
    /\p{Ll}\p{Lu}/u.test(core) ||
    /^\p{Lu}{2,}s?$/u.test(core)
  );
}

const overlaps = (a: Range, b: Range): boolean => a.from < b.to && b.from < a.to;

/** How many words of a stretch are worth checking. */
export function wordCount(text: string): number {
  const skipped = skippedRanges(text);
  let count = 0;
  for (const match of text.matchAll(/\p{L}[\p{L}'’-]*/gu)) {
    const at = { from: match.index, to: match.index + match[0].length };
    if (!skipped.some((range) => overlaps(range, at))) count++;
  }
  return count;
}

/**
 * Everyday Malay words that are not English ones too ("air", "main", "pun"
 * are left out). One is enough: a mixed sentence would have its Malay half
 * marked wrong by an English checker.
 */
const MALAY = new Set(
  (
    "yang dan untuk dengan tidak tak tiada bukan ini itu ni tu saya aku awak kau kamu kami kita mereka dia boleh macam macamana kenapa mengapa " +
    "bagaimana apa apakah ada adakah dalam pada dari daripada kepada adalah ialah akan sudah dah telah belum lagi juga jugak jadi menjadi " +
    "kalau jika tetapi tapi atau semua setiap buat buatkan tambah tambahkan tukar tukarkan ubah betul betulkan baiki tolong sila nak hendak mahu " +
    "guna gunakan menggunakan bila apabila sebab kerana supaya agar sahaja saja je kat di ke dekat bahagian halaman butang baru lama lepas " +
    "sebelum selepas semasa cuba jangan perlu kena banyak sikit sedikit lah nya masih sama mana siapa hantar papar paparkan padam " +
    "simpan buka tutup cari periksa semak muat naik turun ralat kod fungsi nama satu dua tiga empat lima besar kecil atas bawah kiri kanan " +
    "terus sekarang nanti tadi kemudian lalu selesai siap jelaskan terangkan bagi beri berikan letak letakkan pakai pengguna senarai pautan"
  ).split(" "),
);

export function looksMalay(sentence: string): boolean {
  const skipped = skippedRanges(sentence);
  for (const match of sentence.matchAll(/[A-Za-z]+/g)) {
    if (skipped.some((range) => overlaps(range, { from: match.index, to: match.index + match[0].length }))) continue;
    const word = match[0].toLowerCase();
    if (MALAY.has(word) || /^(?:me|di|ber|ter|pe)[a-z]{3,}(?:kan|nya)$/.test(word)) return true;
  }
  return false;
}

/** The marks after an edit: those before it stay, those after it shift, those it touched go. */
export function moveMarks(marks: readonly WritingMark[], before: string, after: string): WritingMark[] {
  if (before === after) return [...marks];
  const most = Math.min(before.length, after.length);
  let head = 0;
  while (head < most && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < most - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  const cut = before.length - tail;
  const shift = after.length - before.length;
  return marks.flatMap((mark) => {
    const moved = mark.to <= head ? mark : mark.from >= cut ? { ...mark, from: mark.from + shift, to: mark.to + shift } : null;
    if (!moved) return [];
    // Letters typed against a word make it another word.
    const joined = /[\p{L}\p{N}]/u;
    if (joined.test(after[moved.from - 1] ?? "") || joined.test(after[moved.to] ?? "")) return [];
    return [moved];
  });
}

/** What a checker found in one sentence, positions from the sentence's start. */
export type SentenceMarks = readonly WritingMark[];

/**
 * The draft's marks: each checker's answer for a sentence where there is
 * one, and until then the marks that stood in it. Where both mark the same
 * words the model's stands.
 */
export function resolveMarks(
  text: string,
  known: (source: MarkSource, sentence: string) => SentenceMarks | undefined,
  standing: readonly WritingMark[],
  ignored: ReadonlySet<string>,
): WritingMark[] {
  const skipped = skippedRanges(text);
  const out: WritingMark[] = [];
  for (const sentence of sentencesOf(text)) {
    for (const source of ["ai", "browser"] as const) {
      const found = known(source, sentence.text);
      const marks = found
        ? found.map((mark) => ({ ...mark, from: mark.from + sentence.from, to: mark.to + sentence.from }))
        : standing.filter((mark) => mark.source === source && mark.from >= sentence.from && mark.to <= sentence.to);
      for (const mark of marks) {
        if (ignored.has(mark.wrong.toLowerCase()) || text.slice(mark.from, mark.to) !== mark.wrong) continue;
        if (skipped.some((range) => overlaps(range, mark)) || out.some((other) => overlaps(other, mark))) continue;
        out.push(mark);
      }
    }
  }
  return out.sort((a, b) => a.from - b.from);
}

/** Every place a fix's words stand in the sentence, as whole words. */
export function locateFix(sentence: string, fix: { wrong: string; suggestion: string; reason: string }): WritingMark[] {
  const out: WritingMark[] = [];
  const letter = /[\p{L}\p{N}]/u;
  for (let from = sentence.indexOf(fix.wrong); from >= 0; from = sentence.indexOf(fix.wrong, from + fix.wrong.length)) {
    const to = from + fix.wrong.length;
    if (letter.test(fix.wrong[0]!) && letter.test(sentence[from - 1] ?? "")) continue;
    if (letter.test(fix.wrong.at(-1)!) && letter.test(sentence[to] ?? "")) continue;
    out.push({ from, to, wrong: fix.wrong, suggestions: [fix.suggestion], reason: fix.reason, source: "ai" });
  }
  return out;
}
