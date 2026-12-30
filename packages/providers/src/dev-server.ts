/**
 * Whether a shell command is a development server: one that runs until it is
 * stopped, so waiting for it to finish is waiting for ever. Read from the
 * command alone, and only when sure: `pnpm build && pnpm start` may still be
 * building, and what is not recognised is given longer, never kept for ever.
 */
export function isDevServerCommand(command: string): boolean {
  const inner = /^\s*(?:ba|z|da)?sh\s+-l?c\s+(["'])([\s\S]*)\1\s*$/.exec(command)?.[2] ?? command;
  const parts = inner
    // `2>&1` and `&>file` hold an `&` that separates nothing.
    .replace(/\d*>&\d+|&>>?|\d*>>?/g, " > ")
    .split(/&&|\|\||[;|&\n()]/)
    .map(words)
    .filter((part) => part.length > 0);
  return parts.some(isServer) && parts.every((part) => isServer(part) || QUICK.has(part[0]!));
}

/** Commands beside a server that are over at once, or only watch it. */
const QUICK = new Set([
  "cd", "export", "source", ".", "set", "echo", "printf", "sleep", "mkdir", "rm", "kill", "pkill", "fuser", "true", "wait",
  "tail", "head", "tee", "cat", "grep", "curl", "disown",
]);

/** What runs another command, by its own name and nothing else. */
const WRAPPERS = new Set(["nohup", "exec", "env", "setsid", "time", "sudo", "npx", "bunx", "--"]);
const RUNNERS = new Set(["npm", "pnpm", "yarn", "bun"]);
/** Package manager options that take the next word. */
const VALUED = new Set(["--filter", "-F", "-C", "--dir", "--prefix", "--cwd", "-w", "--workspace", "workspace"]);
const SCRIPT = /^(?:dev|start|serve|preview)(?:[:-].+)?$/;

/** A simple command's words, past its variables, redirections and wrappers. */
function words(part: string): string[] {
  let list = part.split(" > ")[0]!.trim().split(/\s+/).filter(Boolean);
  for (;;) {
    const [first, second] = list;
    if (first === undefined) return [];
    if (/^[A-Za-z_]\w*=/.test(first) || WRAPPERS.has(first)) list = list.slice(1);
    else if (first === "timeout") list = list.slice(2);
    else if (first === "ucch-capture" || (first === "uv" && second === "run")) list = list.slice(first === "uv" ? 2 : 1);
    else if (RUNNERS.has(first) && (second === "exec" || second === "dlx" || second === "x")) list = list.slice(2);
    else return [first.replace(/^.*\/(?=[^/]+$)/, ""), ...list.slice(1)];
  }
}

function isServer([name, ...args]: string[]): boolean {
  const first = args.find((arg) => !arg.startsWith("-"));
  const has = (...any: string[]) => first !== undefined && any.includes(first);
  switch (name) {
    case "npm":
    case "pnpm":
    case "yarn":
    case "bun": {
      const rest = args.filter((arg, at) => !arg.startsWith("-") && !VALUED.has(arg) && !VALUED.has(args[at - 1] ?? ""));
      const script = rest[0] === "run" || rest[0] === "run-script" ? rest[1] : rest[0];
      return script !== undefined && SCRIPT.test(script);
    }
    case "vite":
      return first === undefined || !has("build", "optimize");
    case "next":
    case "nuxt":
    case "astro":
    case "remix":
    case "react-router":
    case "storybook":
    case "wrangler":
      return has("dev", "start", "preview");
    case "turbo":
      return args.some((arg) => SCRIPT.test(arg));
    case "ng":
    case "webpack":
    case "jekyll":
    case "symfony":
      return has("serve", "server:start");
    case "gatsby":
      return has("develop", "serve");
    case "expo":
      return has("start");
    case "hugo":
      return has("server", "serve");
    case "rails":
      return has("s", "server");
    case "flask":
      return has("run");
    case "php":
      return args.includes("-S") || (first === "artisan" && args.includes("serve"));
    case "python":
    case "python3":
      return args.includes("http.server") || args.includes("runserver");
    case "node":
      return args.includes("--watch");
    case "tsx":
      return has("watch");
    case "nodemon":
    case "webpack-dev-server":
    case "http-server":
    case "live-server":
    case "json-server":
    case "serve":
    case "uvicorn":
    case "gunicorn":
      return true;
    default:
      return false;
  }
}
