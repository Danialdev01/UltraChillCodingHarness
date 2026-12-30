import { ENV_MASK_MIN, formatEnvRef } from "@ucch/protocol";

/** A variable's value while it is in use: only ever in memory. */
export interface EnvValue {
  name: string;
  value: string;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The parts of a value's base64 that are the same wherever it sits in a longer encoded text. */
function base64Forms(bytes: Buffer): string[] {
  const forms: string[] = [bytes.toString("base64")];
  for (let offset = 0; offset < 3; offset++) {
    const text = Buffer.concat([Buffer.alloc(offset), bytes]).toString("base64").replace(/=+$/, "");
    // The first and last characters also carry bits of what stands beside it.
    const start = Math.ceil((offset * 8) / 6);
    const end = (offset + bytes.length) % 3 === 0 ? text.length : text.length - 1;
    forms.push(text.slice(start, end));
  }
  return forms.flatMap((form) => [form, form.replace(/\+/g, "-").replace(/\//g, "_")]);
}

const percent = (text: string, chars: RegExp) => text.replace(chars, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const html = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const unicode = (text: string, chars: RegExp) => text.replace(chars, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

function formsOf(value: string): string[] {
  const bytes = Buffer.from(value, "utf8");
  const url = encodeURIComponent(value);
  const json = JSON.stringify(value).slice(1, -1);
  return [
    value,
    value.trim(),
    // A key file printed a line at a time.
    ...(value.includes("\n") ? value.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length >= 16) : []),
    json,
    json.replace(/\//g, "\\/"),
    // JSON as writers that keep it safe inside HTML, or plain ASCII, put it.
    unicode(json, /[&<>]/g),
    unicode(json, /[^\x00-\x7f]/g),
    unicode(json, /[&<>]|[^\x00-\x7f]/g),
    // As written by encodeURIComponent, by a URL's query, and by stricter encoders.
    ...[url, percent(url, /'/g), percent(url, /[!'()*]/g), percent(url, /[!'()~]/g)].flatMap((form) => [
      form,
      form.replace(/%[0-9A-F]{2}/g, (code) => code.toLowerCase()),
      form.replace(/%20/g, "+"),
    ]),
    html(value),
    html(value).replace(/'/g, "&#39;"),
    html(value).replace(/'/g, "&#x27;"),
    bytes.toString("hex"),
    bytes.toString("hex").toUpperCase(),
    ...base64Forms(bytes),
  ];
}

/**
 * Takes the values in use back out of what a request or command answered,
 * before any of it is cut, kept, logged or handed to a model: each value,
 * and its common encodings, becomes its reference.
 *
 * It catches a value printed or echoed by accident. A command that sets out
 * to hide one (reversed, split up) gets past it, which is why the approval
 * card says a command can read the value.
 */
export class EnvMasker {
  readonly #labels = new Map<string, string>();
  readonly #pattern: RegExp | null;
  readonly #longest: number;
  /** The variables whose value is too short to tell from ordinary text. */
  readonly short: string[];

  constructor(values: readonly EnvValue[], derived: readonly { text: string; name: string }[] = []) {
    this.short = values.filter(({ value }) => value.trim().length < ENV_MASK_MIN).map(({ name }) => name);
    const add = (form: string, name: string) => {
      if (form.length >= ENV_MASK_MIN && !this.#labels.has(form)) this.#labels.set(form, formatEnvRef(name));
    };
    for (const { name, value } of values) if (!this.short.includes(name)) for (const form of formsOf(value)) add(form, name);
    for (const { name, text } of derived) for (const form of formsOf(text)) add(form, name);
    const forms = [...this.#labels.keys()].sort((a, b) => b.length - a.length);
    this.#longest = forms[0]?.length ?? 0;
    this.#pattern = forms.length ? new RegExp(forms.map(escape).join("|"), "g") : null;
  }

  /** `cut`: the text ends where a size cap fell, so a value may have been cut in half there. */
  mask(text: string, cut = false): string {
    if (!this.#pattern) return text;
    const masked = text.replace(this.#pattern, (form) => this.#labels.get(form)!);
    return cut ? this.#withoutPartial(masked) : masked;
  }

  /** Whether any of the values is in `content`. */
  found(content: Buffer | string): string[] {
    const text = typeof content === "string" ? content : content.toString("latin1");
    const names = new Set<string>();
    for (const [form, label] of this.#labels) {
      if (text.includes(typeof content === "string" ? form : Buffer.from(form, "utf8").toString("latin1"))) names.add(label);
    }
    return [...names];
  }

  /** Drops the start of a value left at the end of a cut text. */
  #withoutPartial(text: string): string {
    for (let length = Math.min(this.#longest - 1, text.length); length >= 4; length--) {
      const tail = text.slice(-length);
      for (const form of this.#labels.keys()) if (form.length > length && form.startsWith(tail)) return text.slice(0, -length);
    }
    return text;
  }
}
