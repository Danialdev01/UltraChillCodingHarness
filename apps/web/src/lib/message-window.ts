/**
 * Which messages of a conversation are drawn. A long one took hundreds of
 * milliseconds to put up whole, all of it before the first paint, for a
 * reader who starts at its end. So the newest are drawn first and the older
 * ones added above while the browser is idle.
 *
 * The history itself arrives the same way, newest first, so a message's index
 * changes as older ones come in above it. What identifies it is its
 * position: 0 for the first message there was when the thread opened, and
 * below 0 for those that came in before it. `origin` is the index position 0
 * has now, so a position is `index - origin`.
 */

/** Enough to fill a tall screen at once. */
export const FIRST_MESSAGES = 20
/** How many are added at a time: few enough to fit between two inputs. */
export const MESSAGE_BATCH = 10

/**
 * The first message drawn. `at` is where the window has grown back to, null
 * until there is history to draw; a conversation cleared or cut shorter than
 * that starts over from its end.
 */
export function windowStart(count: number, at: number | null): number {
  const newest = Math.max(0, count - FIRST_MESSAGES)
  return at === null || at >= count ? newest : Math.max(0, at)
}

/** Where the window reaches after one more batch. */
export function growWindow(start: number): number {
  return Math.max(0, start - MESSAGE_BATCH)
}

/** What tells one message from another across two folds of the log. */
interface Identified {
  role: string
  text: string
  turnId?: string
  startedAt: number | null
}

function identity(message: Identified): string {
  return message.turnId ? `turn:${message.turnId}` : `${message.role}:${message.startedAt}:${message.text}`
}

/**
 * How far the messages moved down between two folds: the number that came in
 * above them, or minus the number the window let go of. 0 when the two have
 * nothing in common, as when a sent message is replaced by the stored one.
 */
export function messageShift(before: readonly Identified[], after: readonly Identified[]): number {
  if (before.length === 0 || after.length === 0 || identity(before[0]!) === identity(after[0]!)) return 0
  const at = new Map<string, number>()
  after.forEach((message, i) => {
    const id = identity(message)
    if (!at.has(id)) at.set(id, i)
  })
  for (let i = 0; i < before.length; i++) {
    const now = at.get(identity(before[i]!))
    if (now !== undefined) return now - i
  }
  return 0
}
