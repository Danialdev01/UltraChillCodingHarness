/**
 * Which messages of a conversation are drawn. A long one took hundreds of
 * milliseconds to put up whole, all of it before the first paint, for a
 * reader who starts at its end. So the newest are drawn first and the older
 * ones added above while the browser is idle. Messages keep their place in
 * the conversation as their identity throughout.
 */

/** Enough to fill a tall screen at once. */
export const FIRST_MESSAGES = 20
/** How many are added at a time: few enough to fit between two inputs. */
export const MESSAGE_BATCH = 10

/**
 * The first message drawn. `at` is where the window has grown back to, null
 * until the history is complete and it starts growing; a conversation cleared
 * or cut shorter than that starts over from its end.
 */
export function windowStart(count: number, at: number | null): number {
  const newest = Math.max(0, count - FIRST_MESSAGES)
  return at === null ? newest : Math.min(at, newest)
}

/** Where the window reaches after one more batch. */
export function growWindow(start: number): number {
  return Math.max(0, start - MESSAGE_BATCH)
}
