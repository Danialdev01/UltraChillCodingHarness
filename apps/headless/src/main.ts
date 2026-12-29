import { commandOf, runCommand } from "./cli.js";
import { loadNodeConfig } from "./config.js";
import { JoinError } from "./link.js";
import { HeadlessNode } from "./node.js";
import { scrubProcessEnv } from "./services/proc.js";
import { DeniedError } from "./sign-in.js";

/**
 * The headless node's entry point (plan10 B1). Configuration comes from the
 * environment; see `config.ts`. With an argument it runs one command and exits:
 * see `cli.ts`.
 */
async function main(): Promise<void> {
  const asked = commandOf(process.argv.slice(2), process.env);
  if (asked) {
    const code = await runCommand(asked, (text) => console.log(text));
    // Exits once the last line is through: stdout may be a pipe.
    process.stdout.write("", () => process.exit(code));
    return;
  }
  const scrubbed = scrubProcessEnv();
  if (scrubbed.length) console.warn(`[ucch-node] removed ${scrubbed.join(", ")} from the node's environment: runs use the login on main`);
  const config = loadNodeConfig();
  delete process.env.UCCH_NODE_KEY_PEM;
  await HeadlessNode.checkDataDir(config);
  console.log(`[ucch-node] waiting for main at ${config.mainUrl}`);
  const node = new HeadlessNode(config);
  const shutdown = async () => {
    await node.stop();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  try {
    await node.start();
  } catch (e) {
    if (e instanceof DeniedError) {
      // Leaving would have Docker start it again and ask the admin once more.
      console.error(`[ucch-node] ${e.message}`);
      setInterval(() => {}, 2 ** 30);
      return;
    }
    if (e instanceof JoinError) {
      console.error(`[ucch-node] ${e.message}`);
      process.exit(2);
    }
    throw e;
  }
}

void main().catch((e: unknown) => {
  console.error("[ucch-node] fatal:", e);
  process.exit(1);
});
