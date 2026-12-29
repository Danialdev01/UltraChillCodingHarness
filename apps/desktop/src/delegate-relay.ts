/**
 * The shell's part in delegated work (plan17 Phase 5): it hands these
 * messages between the app's own server and the link process. The names are
 * fixed, and each goes one way only. No window can send one. Kept here as
 * plain text so the shell needs none of the app layer's code.
 */
const ROUTES: Readonly<Record<string, { from: string; to: string }>> = {
  "delegate-hello": { from: "server", to: "headless" },
  "delegate-call": { from: "server", to: "headless" },
  "delegate-abort": { from: "server", to: "headless" },
  "delegate-served": { from: "server", to: "headless" },
  "delegate-link": { from: "headless", to: "server" },
  "delegate-result": { from: "headless", to: "server" },
  "delegate-serve": { from: "headless", to: "server" },
  "delegate-serve-abort": { from: "headless", to: "server" },
};

/** Which process a message from `from` goes to, or null when it is not one of these. */
export function delegateRoute(from: string, type: unknown): string | null {
  const route = typeof type === "string" && Object.hasOwn(ROUTES, type) ? ROUTES[type] : undefined;
  return route?.from === from ? route.to : null;
}
