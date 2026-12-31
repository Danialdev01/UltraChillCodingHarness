import { isLocalHost, parseServerAddress } from "@ucch/protocol/plain";

/**
 * "Which UCCH server?": asked on a first start, and again from Change server.
 * The page is the shell's own, with a preload that can only send an address
 * or cancel (connect-preload.ts); main.ts checks the address before using it.
 */

export type ConnectResult = { ok: true; origin: string } | { ok: false; error: string };

type HealthFetch = (url: string) => Promise<{ json(): Promise<unknown> }>;

/** Whether a UCCH server answers at an address. Nothing is sent to it but the request for its `/health`. */
export async function checkServer(input: unknown, fetch: HealthFetch): Promise<ConnectResult> {
  const parsed = parseServerAddress(typeof input === "string" ? input : "");
  if (!parsed.ok) return parsed;
  const { origin, scheme, hostname } = parsed.address;
  if (scheme === "http" && !isLocalHost(hostname)) {
    return { ok: false, error: "Use https:// for this server. Plain http:// is only for a server on your own network." };
  }
  let response: Awaited<ReturnType<HealthFetch>>;
  try {
    response = await fetch(`${origin}/health`);
  } catch {
    return { ok: false, error: `Could not reach ${new URL(origin).host}. Check the address and your connection.` };
  }
  // A server that is up but unwell still says so in its own words, with a 503.
  const health = (await response.json().catch(() => null)) as { status?: unknown; version?: unknown; connections?: unknown } | null;
  if (!health || (health.status !== "ok" && health.status !== "degraded") || typeof health.version !== "string" || typeof health.connections !== "number") {
    return { ok: false, error: `${new URL(origin).host} answered, but it is not a UCCH server.` };
  }
  return { ok: true, origin };
}

export function connectPage(options: { value: string; canCancel: boolean }): string {
  const safe = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  const page = `<!doctype html><html lang="en"><meta charset="utf-8"><title>UCCH</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
*{box-sizing:border-box}
body{font:15px/1.5 system-ui,sans-serif;background:#0b0b0c;color:#eee;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px}
form{width:100%;max-width:400px}
h1{font-size:22px;line-height:1.25;margin:0 0 6px}
p{margin:0 0 24px;color:#a3a3a8}
label{display:block;font-weight:600;margin-bottom:8px}
input{width:100%;height:40px;padding:0 12px;font:14px ui-monospace,monospace;color:#eee;background:#151517;border:1px solid #3a3a3f;border-radius:8px}
#error{color:#ff8f8f;margin:10px 0 0;min-height:23px}
div{display:flex;gap:8px;margin-top:14px}
button{height:38px;padding:0 16px;font:600 14px system-ui,sans-serif;border-radius:8px;border:1px solid #3a3a3f;background:transparent;color:#eee;cursor:pointer}
button[type=submit]{background:#eee;border-color:#eee;color:#111}
button:disabled,input:disabled{opacity:.6;cursor:default}
:focus-visible{outline:2px solid #5cc;outline-offset:2px}
</style>
<form>
<h1>Connect to your UCCH server</h1>
<p>Enter the address you open UCCH at in a browser. You sign in next.</p>
<label for="url">Lead server URL</label>
<input id="url" required autofocus spellcheck="false" autocapitalize="none" autocomplete="off" placeholder="https://ucch.example.com" value="${safe(options.value)}" aria-describedby="error">
<p id="error" role="alert"></p>
<div><button type="submit">Connect</button>${options.canCancel ? `<button type="button" id="cancel">Cancel</button>` : ""}</div>
</form>
<script>
const form=document.querySelector("form"),input=document.getElementById("url"),error=document.getElementById("error"),submit=form.querySelector("[type=submit]");
form.addEventListener("submit",async(event)=>{
  event.preventDefault();
  error.textContent="";input.disabled=submit.disabled=true;submit.textContent="Connecting…";
  let message="";
  try{message=(await window.ucchConnect.connect(input.value)).error||""}catch{message="Something went wrong. Try again."}
  input.disabled=submit.disabled=false;submit.textContent="Connect";
  error.textContent=message;input.focus();
});
document.getElementById("cancel")?.addEventListener("click",()=>window.ucchConnect.cancel());
</script></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(page)}`;
}
