import { spawn } from "node:child_process";
import { constants } from "node:os";
import { CAPTURE_TAIL_BYTES, CAPTURE_THRESHOLD_BYTES, OUTPUT_MAX_STORED_BYTES } from "@ucch/protocol/plain";
import { capture } from "./capture-store.js";

async function run(args: string[]) {
  const child = spawn(args.length === 1 ? "sh" : args[0]!,
    args.length === 1 ? ["-c", args[0]!] : args.slice(1),
    { stdio: ["inherit", "pipe", "pipe"], detached: true });
  const forward = (signal: NodeJS.Signals) => {
    // Include grandchildren of sh -c in the signal.
    if (child.pid) {
      try { process.kill(-child.pid, signal); } catch { /* already exited */ }
    }
  };
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);

  const head = Buffer.allocUnsafe(OUTPUT_MAX_STORED_BYTES);
  let tail = Buffer.alloc(0);
  let total = 0;
  let newlines = 0;
  function collect(chunk: Buffer) {
    for (const byte of chunk) if (byte === 10) newlines++;
    const copied = chunk.copy(head, Math.min(total, head.length));
    total += chunk.length;
    if (copied < chunk.length) {
      // outputExcerpt checks the byte before the tail for a newline.
      const keep = CAPTURE_TAIL_BYTES + 1;
      tail = Buffer.concat([tail, chunk.subarray(copied).subarray(-keep)]).subarray(-keep);
    }
  }
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  const status = await new Promise<number>(resolve => {
    child.on("error", (error: NodeJS.ErrnoException) => {
      console.error(error.message);
      resolve(error.code === "ENOENT" ? 127 : 126);
    });
    child.on("close", (code, signal) => resolve(code ?? (signal ? 128 + constants.signals[signal] : 1)));
  });
  process.off("SIGINT", forward);
  process.off("SIGTERM", forward);
  const prefix = head.subarray(0, total);
  const omitted = total - prefix.length - tail.length;
  const output = tail.length ? Buffer.concat([prefix, tail]) : prefix;
  const excerpt = total > CAPTURE_THRESHOLD_BYTES
    ? await capture("Bash", args.join(" "), output.toString("utf8"), total, omitted ? { omitted, newlines } : undefined)
    : undefined;
  if (excerpt) process.stdout.write(excerpt);
  else if (omitted) {
    process.stdout.write(prefix);
    process.stdout.write("\n[" + omitted + " bytes omitted]\n");
    process.stdout.write(tail);
  } else process.stdout.write(output);
  return status;
}

if (process.argv[2] !== "--" || process.argv.length < 4) {
  console.error("Usage: ucch-capture -- <command...>");
  process.exitCode = 2;
} else {
  process.exitCode = await run(process.argv.slice(3));
}
