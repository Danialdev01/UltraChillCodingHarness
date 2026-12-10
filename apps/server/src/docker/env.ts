import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DOCKER_TOKEN_HEADER, mintDockerToken, type DockerCaller } from "./token.js";

/**
 * The environment that sends a process's `docker` and `docker compose` to the
 * UCCH gateway with its own token: `DOCKER_HOST`, and a `DOCKER_CONFIG`
 * folder whose `config.json` carries the token in `HttpHeaders`. One folder
 * per project and session, so a `docker login` made in one stays there; the
 * file is rewritten each time (other keys kept), so the token -- and the
 * default caps in it -- are always current.
 */
export function dockerEnvFor(options: {
  gatewayUrl: string;
  secret: string;
  /** Where the folders go: `CREDS_ROOT/docker`. */
  root: string;
  caller: DockerCaller;
}): Record<string, string> {
  const { caller } = options;
  const key = createHash("sha256").update(`${caller.projectId ?? ""}:${caller.threadId ?? ""}`).digest("hex").slice(0, 24);
  const dir = join(options.root, key);
  const file = join(dir, "config.json");
  let config: Record<string, unknown> = {};
  try {
    config = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    // none yet, or unreadable: start over
  }
  const headers = typeof config.HttpHeaders === "object" && config.HttpHeaders ? (config.HttpHeaders as Record<string, string>) : {};
  config.HttpHeaders = { ...headers, [DOCKER_TOKEN_HEADER]: mintDockerToken(options.secret, caller) };
  // A context the user switched to would send the CLI somewhere else.
  delete config.currentContext;
  const text = `${JSON.stringify(config, null, 2)}\n`;
  let before = "";
  try {
    before = readFileSync(file, "utf8");
  } catch {
    // new
  }
  if (before !== text) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, text, { mode: 0o600 });
  }
  return {
    DOCKER_HOST: options.gatewayUrl.replace(/^http:/, "tcp:"),
    DOCKER_CONFIG: dir,
  };
}
