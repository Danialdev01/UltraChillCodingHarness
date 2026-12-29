/** The one base address other applications call: `https://<host>/api/v1`. */
export const PUBLIC_API_PREFIX = "/api/v1";

/** What the public API answers itself; every other path under it is the app's own route of the same name. */
const OWN = /^\/(status|sessions|events|commands|openapi\.json)(\/|$)/;
const OWN_POST = /^\/projects\/[^/]+\/sessions\/?$/;

/**
 * Where a request goes: `/api/v1/workspaces` is `/api/workspaces`, so files,
 * git, tasks and notes answer under the same base address as the rest.
 */
export function rewritePublicApi(method: string | undefined, url: string): string {
  if (!url.startsWith(`${PUBLIC_API_PREFIX}/`)) return url;
  const rest = url.slice(PUBLIC_API_PREFIX.length);
  const path = rest.split("?")[0]!;
  if (OWN.test(path) || (method === "POST" && OWN_POST.test(path))) return url;
  return `/api${rest}`;
}
