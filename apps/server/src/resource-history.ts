import type { ServerResourceSample } from "@ucch/protocol";

/**
 * The last hour of CPU and memory samples, for the sparklines on Settings →
 * Admin → Usage. In memory only: a restart starts a fresh hour.
 */
export class ResourceHistory {
  readonly #windowMs: number;
  readonly #samples: ServerResourceSample[] = [];

  constructor(windowMs = 60 * 60_000) {
    this.#windowMs = windowMs;
  }

  record(sample: ServerResourceSample): void {
    const last = this.#samples.at(-1);
    // A sample is taken once; the same instant twice is the same reading.
    if (last && sample.t <= last.t) return;
    this.#samples.push(sample);
    const cutoff = sample.t - this.#windowMs;
    while (this.#samples.length > 0 && this.#samples[0]!.t < cutoff) this.#samples.shift();
  }

  /** Oldest first, at most `points` of them: evenly thinned, the newest always kept. */
  list(points = 240): ServerResourceSample[] {
    const all = this.#samples;
    if (all.length <= points) return [...all];
    const step = all.length / points;
    const out: ServerResourceSample[] = [];
    for (let i = 0; i < points - 1; i++) out.push(all[Math.floor(i * step)]!);
    out.push(all.at(-1)!);
    return out;
  }
}
