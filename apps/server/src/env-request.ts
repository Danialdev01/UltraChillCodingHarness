import { Buffer } from "node:buffer";
import type { IncomingMessage, OutgoingHttpHeaders } from "node:http";
import { BlockedAddressError, decodedBody, publicRequest } from "@ucch/agent";
import { envRefsOf, normalizeWorkspacePath, replaceEnvRefs, type EnvRequestSpec } from "@ucch/protocol";
import { EnvMasker, type EnvValue } from "./env-mask.js";
import { isSecretPath } from "./files.js";

/** A request the agent may not make as written: the message says how to fix it. */
export class EnvSpecError extends Error {}

const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
/** Set by the connection itself, or able to send the request somewhere other than the address shown. */
const REFUSED_HEADERS = new Set(["host", "content-length", "transfer-encoding", "connection", "upgrade", "te", "trailer", "expect", "keep-alive", "proxy-authorization", "proxy-connection", "x-forwarded-host", "forwarded"]);
const SHOWN_HEADERS = ["content-type", "location", "retry-after", "x-request-id", "request-id", "x-ratelimit-remaining", "etag"];
const MAX_TEXT = 1024 * 1024;
// What `WorkspaceFiles.writeBytes` takes.
const MAX_BINARY = 16 * 1024 * 1024;
const TIMEOUT_MS = 120_000;

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/;

/** A request as asked for, checked: https, a plain host, and references only where a value may go. */
export function requestSpec(args: Record<string, unknown>): EnvRequestSpec {
  const text = (key: string, max: number): string | null => {
    const value = args[key];
    if (value === undefined || value === null || value === "") return null;
    if (typeof value !== "string" || value.includes("\0")) throw new EnvSpecError(`${key} must be text`);
    if (value.length > max) throw new EnvSpecError(`${key} is too long: at most ${max} characters`);
    return value;
  };
  const method = (text("method", 10) ?? "GET").toUpperCase();
  if (!METHODS.includes(method)) throw new EnvSpecError(`method must be one of ${METHODS.join(", ")}`);
  const url = text("url", 8_000);
  if (!url) throw new EnvSpecError("url is missing");
  hostOf(url);
  const given = Array.isArray(args.headers) ? args.headers : [];
  if (given.length > 50) throw new EnvSpecError("at most 50 headers");
  const headers = given.map((entry: unknown) => {
    const { name, value } = (entry ?? {}) as { name?: unknown; value?: unknown };
    if (typeof name !== "string" || !HEADER_NAME.test(name)) throw new EnvSpecError("a header's name is not valid; references go in its value");
    if (REFUSED_HEADERS.has(name.toLowerCase())) throw new EnvSpecError(`the ${name} header is set by the connection; leave it out`);
    if (typeof value !== "string" || value.length > 8_000 || /[\r\n\0]/.test(value)) throw new EnvSpecError(`the value of the ${name} header is not valid`);
    return { name, value };
  });
  const body = text("body", 200_000);
  if (body !== null && (method === "GET" || method === "HEAD")) throw new EnvSpecError(`a ${method} request has no body`);
  const basic = args.basic_auth as { username?: unknown; password?: unknown } | null | undefined;
  if (basic && (typeof basic.username !== "string" || typeof basic.password !== "string" || basic.username.length + basic.password.length > 2_000 || /\0/.test(basic.username + basic.password))) {
    throw new EnvSpecError("basic_auth takes a username and a password");
  }
  return {
    kind: "request",
    method,
    url,
    headers,
    body,
    basicAuth: basic ? { username: basic.username as string, password: basic.password as string } : null,
    saveTo: savePath(text("save_to", 500)),
  };
}

/** Where a response may be saved, as the filesystem will read it: refused before a person is asked, not after it was sent. */
function savePath(path: string | null): string | null {
  if (path === null) return null;
  const normalized = path.startsWith("/") ? null : normalizeWorkspacePath(path.replaceAll("\\", "/"));
  if (normalized === null) throw new EnvSpecError("save_to must be a file in the project, relative to its root");
  const lower = normalized.toLowerCase();
  if (isSecretPath(normalized) || lower === ".agent/env.val" || lower.split("/").includes(".git")) throw new EnvSpecError(`${normalized} is not a place for a response; choose another`);
  return normalized;
}

/** The website a request goes to, `host` or `host:port`, read before any reference is replaced. */
export function hostOf(url: string): string {
  const match = /^https:\/\/([^/?#\\]+)(?:[/?#]|$)/i.exec(url);
  if (!match) throw new EnvSpecError("url must start with https:// and name a website");
  const authority = match[1]!;
  if (/[@{}%\s]/.test(authority)) throw new EnvSpecError("the website in url must be written out: no reference, login or encoding there");
  let parsed: URL;
  try {
    parsed = new URL(`https://${authority}/`);
  } catch {
    throw new EnvSpecError("url does not name a valid website");
  }
  return parsed.host;
}

/** Every variable a request refers to. */
export function requestRefs(spec: EnvRequestSpec): string[] {
  return envRefsOf([spec.url, ...spec.headers.map((h) => h.value), spec.body ?? "", spec.basicAuth?.username ?? "", spec.basicAuth?.password ?? ""].join("\n"));
}

export interface EnvRequestDeps {
  /** Saves bytes in the session's tree and gives back the path. */
  save(path: string, bytes: Buffer): Promise<void>;
  signal: AbortSignal;
  /** For tests. */
  request?: typeof publicRequest;
}

/**
 * Sends an approved request: references become values here and nowhere
 * earlier. A redirect is reported, not followed, since it could lead to a
 * website nobody approved. Only public addresses are reached.
 */
export async function sendEnvRequest(id: string, spec: EnvRequestSpec, values: readonly EnvValue[], deps: EnvRequestDeps): Promise<{ content: string; isError: boolean }> {
  const lookup = new Map(values.map((v) => [v.name, v.value]));
  const valueOf = (name: string) => {
    const value = lookup.get(name);
    if (value === undefined) throw new EnvSpecError(`no value for ${name}`);
    return value;
  };
  const headers: OutgoingHttpHeaders = { "user-agent": "UCCH", accept: "*/*", "accept-encoding": "gzip, deflate, br" };
  const set = (name: string, value: string) => {
    for (const known of Object.keys(headers)) if (known.toLowerCase() === name.toLowerCase()) delete headers[known];
    headers[name] = value;
  };
  for (const header of spec.headers) {
    // A trailing newline is how a pasted key usually goes wrong.
    const value = replaceEnvRefs(header.value, (name) => valueOf(name).trim());
    if (/[\r\n\0]/.test(value)) throw new EnvSpecError(`the value for the ${header.name} header has a line break in it, which a header cannot carry`);
    set(header.name, value);
  }
  const derived: { text: string; name: string }[] = [];
  if (spec.basicAuth) {
    const pair = `${replaceEnvRefs(spec.basicAuth.username, valueOf)}:${replaceEnvRefs(spec.basicAuth.password, valueOf)}`;
    set("authorization", `Basic ${Buffer.from(pair).toString("base64")}`);
    const [name] = envRefsOf(`${spec.basicAuth.username}\n${spec.basicAuth.password}`);
    if (name) derived.push({ text: pair, name });
  }
  const masker = new EnvMasker(values, derived);
  const url = new URL(replaceEnvRefs(spec.url, (name) => encodeURIComponent(valueOf(name))));
  if (url.host !== hostOf(spec.url)) throw new EnvSpecError("the address changed when the values were put in");
  let body: string | undefined;
  if (spec.body !== null) {
    const type = String(Object.entries(headers).find(([name]) => name.toLowerCase() === "content-type")?.[1] ?? "").toLowerCase();
    const encode = type.includes("json")
      ? (value: string) => JSON.stringify(value).slice(1, -1)
      : type.includes("x-www-form-urlencoded")
        ? encodeURIComponent
        : (value: string) => value;
    body = replaceEnvRefs(spec.body, (name) => encode(valueOf(name)));
    set("content-length", String(Buffer.byteLength(body)));
  }

  const signal = AbortSignal.any([deps.signal, AbortSignal.timeout(TIMEOUT_MS)]);
  try {
    const response = await (deps.request ?? publicRequest)(url, { method: spec.method, headers, body, signal });
    return await answer(id, spec, response, masker, deps);
  } catch (error) {
    if (error instanceof BlockedAddressError) return { content: `Not sent: ${masker.mask(error.message)}. Only public websites can be reached.`, isError: true };
    const reason = error instanceof Error ? error.message : String(error);
    return { content: `The request failed: ${masker.mask(reason)}`, isError: true };
  }
}

async function answer(id: string, spec: EnvRequestSpec, response: IncomingMessage, masker: EnvMasker, deps: EnvRequestDeps): Promise<{ content: string; isError: boolean }> {
  const status = response.statusCode ?? 0;
  const type = String(response.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
  const isError = status >= 400 || status === 0;
  const lines = [`HTTP ${status} ${masker.mask(response.statusMessage ?? "")}`.trim()];
  const withheld = masker.short.length > 0;
  if (!withheld) {
    for (const name of SHOWN_HEADERS) {
      const value = response.headers[name];
      if (value) lines.push(`${name}: ${masker.mask(String(value))}`);
    }
  }
  if (status >= 300 && status < 400) lines.push("The redirect was not followed. To follow it, make a new request to that address.");

  const text = isText(type);
  const { bytes, cut } = await readUpTo(response, text ? MAX_TEXT : MAX_BINARY);
  if (withheld) {
    lines.push("", `The response body (${bytes.length} bytes) is withheld: the value of ${masker.short.join(", ")} is too short to be hidden in it.`);
  } else if (bytes.length === 0) {
    lines.push("", "(empty body)");
  } else if (text && !spec.saveTo) {
    lines.push("", masker.mask(bytes.toString("utf8"), cut), ...(cut ? [`(cut at ${MAX_TEXT} bytes)`] : []));
  } else if (cut) {
    lines.push("", `The response is over ${text ? MAX_TEXT : MAX_BINARY} bytes, so it was not saved.`);
    return { content: lines.join("\n"), isError: true };
  } else {
    const found = text ? [] : masker.found(bytes);
    if (found.length) {
      lines.push("", `The response holds the value of ${found.join(", ")}, so it was not saved.`);
      return { content: lines.join("\n"), isError: true };
    }
    const path = spec.saveTo ?? `.agent/session/downloads/${id.slice(0, 8)}.${extensionOf(type)}`;
    try {
      await deps.save(path, text ? Buffer.from(masker.mask(bytes.toString("utf8"))) : bytes);
    } catch (error) {
      lines.push("", `The request was sent and answered, but the response could not be saved to ${path}: ${masker.mask(error instanceof Error ? error.message : String(error))}. Do not repeat it if it changes something.`);
      return { content: lines.join("\n"), isError: true };
    }
    lines.push("", `Saved ${bytes.length} bytes to ${path}.`);
  }
  return { content: lines.join("\n"), isError };
}

function isText(type: string): boolean {
  return type === "" || type.startsWith("text/") || /[/+](json|xml|javascript|x-www-form-urlencoded|x-ndjson|yaml|graphql)$/.test(type) || type === "application/problem+json";
}

const EXTENSIONS: Record<string, string> = {
  "audio/mpeg": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/ogg": "ogg", "audio/mp4": "m4a", "video/mp4": "mp4", "video/webm": "webm",
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "application/pdf": "pdf", "application/zip": "zip",
};

function extensionOf(type: string): string {
  return EXTENSIONS[type] ?? "bin";
}

async function readUpTo(response: IncomingMessage, max: number): Promise<{ bytes: Buffer; cut: boolean }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of decodedBody(response) as AsyncIterable<Buffer>) {
    const room = max - size;
    if (chunk.length > room) {
      chunks.push(chunk.subarray(0, room));
      response.destroy();
      return { bytes: Buffer.concat(chunks), cut: true };
    }
    chunks.push(chunk);
    size += chunk.length;
  }
  return { bytes: Buffer.concat(chunks), cut: false };
}
