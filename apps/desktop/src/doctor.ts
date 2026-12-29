import type { NodeDoctorReport } from "@ucch/protocol";

/** The part of Electron's `UtilityProcess` this needs. */
export interface DoctorProcess {
  stdout: { on(event: "data", listener: (chunk: Buffer) => void): unknown } | null;
  once(event: "exit", listener: (code: number) => void): unknown;
  kill(): unknown;
}

/** Longer than every check's own limit together. */
const TIMEOUT_MS = 60_000;

/**
 * Runs the headless build's `doctor --json` and reads its report. An app
 * layer from before the command ignores it and says nothing of the kind.
 */
export function runDoctorProcess(fork: (env: Record<string, string>) => DoctorProcess, options: { dataDir: string; mainUrl: string; shellVersion: string; timeoutMs?: number }): Promise<NodeDoctorReport> {
  return new Promise((resolve, reject) => {
    const child = fork({
      NODE_ENV: "production",
      UCCH_NODE_COMMAND: "doctor --json",
      UCCH_DATA_DIR: options.dataDir,
      UCCH_MAIN_URL: options.mainUrl,
      UCCH_ALLOW_INSECURE_MAIN: options.mainUrl.startsWith("http://") ? "1" : "0",
      UCCH_NODE_KIND: "personal",
      UCCH_SHELL_VERSION: options.shellVersion,
    });
    const chunks: Buffer[] = [];
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      child.kill();
    }, options.timeoutMs ?? TIMEOUT_MS);
    child.stdout?.on("data", (chunk) => chunks.push(chunk));
    child.once("exit", () => {
      clearTimeout(timer);
      if (late) return reject(new Error("The checks took too long. Try again."));
      try {
        const report = JSON.parse(Buffer.concat(chunks).toString("utf8")) as NodeDoctorReport;
        if (report?.v !== 1 || !Array.isArray(report.checks)) throw new Error("not a report");
        resolve(report);
      } catch {
        reject(new Error("This version of UCCH cannot run the checks. Update it and try again."));
      }
    });
  });
}
