/**
 * Stop reasons that mean a completed turn ran out of room rather than
 * finished: the native loop's iteration cap, a model's output cap under
 * either vendor's name. The Claude CLI reports its own, `error_max_turns`
 * and the like, as `error_*` -- see `stoppedShort`.
 */
export const LIMIT_STOP_REASONS: ReadonlySet<string> = new Set(["max_iterations", "max_tokens", "length"]);

/** Whether a turn that completed with this stop reason was cut off by a limit or an error. */
export function stoppedShort(stopReason: string | null | undefined): boolean {
  if (!stopReason) return false;
  return LIMIT_STOP_REASONS.has(stopReason) || stopReason.startsWith("error");
}
