/** What the sidebar shows about updates (`sidebar-user-footer.tsx`); mirrored in the web app's `native-client.ts`. */
export type UpdateStatus =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "current"; version: string }
  | { state: "downloading"; percent: number }
  /** `building`: made from source here, which takes minutes. */
  | { state: "installing"; building?: true }
  /** Downloaded; installs when the running agent finishes. */
  | { state: "waiting" }
  | { state: "updated"; version: string }
  /** A new shell is downloaded: a restart installs it. */
  | { state: "restart"; version: string }
  | { state: "error"; message: string };

/** An error as a sentence for the person; the log keeps the original. */
export function updateErrorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  if (/HTTP 404|ERR_UPDATER_CHANNEL_FILE_NOT_FOUND/.test(text)) return "No release has been published yet.";
  if (/signature|sha256|sha512|larger than/i.test(text)) return "The download did not pass verification. Try again later.";
  if (/is needed and not available/.test(text)) return "This update needs a newer desktop app. Install UCCH again to get it.";
  if (/ENOSPC/.test(text)) return "There is not enough disk space for the update.";
  return "Could not get the update. Check your connection and try again.";
}
