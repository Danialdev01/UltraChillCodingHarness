import type { Database } from "@ucch/db";
import { listUsageDays } from "./usage-history.js";

interface Port {
  postMessage(message: unknown): void;
}

/**
 * In UCCH Native the usage job's records also go to main (plan14 §4): after
 * each write, the day's records are posted to the desktop shell as
 * `usage-days`, which hands them to the headless runtime. It rolls them up,
 * queues them in its outbox and uploads them over the node link. Without a
 * shell port (a server, tests) there is nothing to forward to.
 */
export function nativeUsageForwarder(
  db: Database,
  onError: (error: unknown) => void,
  port: Port | undefined = (process as unknown as { parentPort?: Port }).parentPort,
): ((day: string) => void) | undefined {
  if (!port) return undefined;
  return (day) => {
    void listUsageDays(db, {}, 1, day)
      .then((days) => {
        const records = days.filter((d) => d.day === day);
        if (records.length > 0) port.postMessage({ type: "usage-days", days: records });
      })
      .catch(onError);
  };
}
