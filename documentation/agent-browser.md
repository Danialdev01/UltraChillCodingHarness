# The agents' shared browser

Every agent, on every harness, can drive a real browser. It can open pages, click and type, take screenshots, scrape content, and capture a design to copy or compare against. Agents work alone or together in one browser session. People watch any tab live in the **Browser** view and can take control of it.

Everything runs on the server's own headless Chromium through `playwright-core`. No browser is downloaded and no paid service is called.

## Pieces

| Where | What |
|---|---|
| `packages/browser` | `BrowserManager` (one Chromium, sessions, tabs, locks, network policy, persistence, live view), the operations (`ops.ts`), the in-page scripts (`page-scripts.ts`), and the tool specs (`tools.ts`, imported by the other packages as `@ucch/browser/tools`) |
| `packages/agent/src/tools/browser.ts` | The native loop's tools. They forward to `ToolContext.browser`. The registry offers them only when `RegistryOptions.browser` is set. |
| `packages/omp-bridge/src/tools/browser.ts` | The same tools for Claude Code and Codex, as MCP tools (`UCCH_BROWSER=1`). Each call goes over the scheduler socket (`{"type":"browser"}`, see `bridge-leases.ts`) and screenshots come back as MCP image content. |
| OMP | The browser tools are host tools (`HOST_TOOLS`). OMP's own `browser` tool stays off, so every agent shares one Chromium, one set of sessions and one live view. |
| `apps/server/src/browser.ts` | The network policy, the Browser view's routes (`/api/projects/:hash/browser…`) and the live socket (`/browser-ws`) |
| `apps/web/src/components/browser-view.tsx` | The Browser view |

## Tools

| Tool | What it does |
|---|---|
| `browser_open` | Opens or joins a session, optionally at a URL. Returns an accessibility snapshot with `[ref=eN]` marks. |
| `browser_navigate` | Goes to a URL, or back, forward or reload |
| `browser_snapshot` | Returns the accessibility tree with refs (Playwright's `ariaSnapshot({ mode: "ai" })`) |
| `browser_act` | Click, type, fill, press, select, hover, check, scroll, drag, upload or wait, by ref or selector |
| `browser_screenshot` | Captures the viewport, the full page (at most 8000 px tall) or one element, at a viewport preset |
| `browser_extract` | Returns markdown, text, links, tables, meta or html |
| `browser_design` | Captures the palette, fonts, type scale, spacing, radii, shadows, CSS variables, breakpoints and the layout tree (boxes and flex/grid settings). Optionally writes a standalone HTML copy with computed styles inlined. |
| `browser_compare` | Pixel diff (YIQ, as pixelmatch measures it) of two PNGs, or of a PNG against the tab now. Returns the differing share, where the differences are, and a diff image. |
| `browser_eval` | Runs JavaScript in the page (`exec` permission) |
| `browser_tabs` | Lists sessions and tabs, switches the current tab, or closes a tab |
| `browser_logs` | Returns console messages, page errors, and failed or erroring requests after a cursor |
| `browser_close` | Closes a tab, or all of your tabs in a session |
| `browser_motion` | Studies motion: `inspect` lists CSS animations, transitions and Web Animations (keyframes, timing, easing, scroll/view timelines) and JS-driven motion (inline-style churn, rAF rate, GSAP/Lenis/Framer/Lottie/three.js, canvases, videos); `frames` makes a contact sheet over time; `scroll` steps the scroll position and reports what changed at each step. Optional hover/focus/reload trigger and reduced-motion emulation. |
| `browser_record` | Records a tab as a VP9 WebM under `.agent/session/videos/`. `clip` records `seconds` (≤30) now, optionally scrolling the page top to bottom; `start` returns at once and keeps recording while the agent drives the tab with the other tools, until `stop` (or its own `seconds` limit, ≤120). Needs ffmpeg (in the image; `BROWSER_FFMPEG` names another). Its result carries 12 frames spread over the recording, so the model sees the motion. |
| `video_read` | Watches a YouTube, TikTok, Instagram or Facebook link, or a video file in the worktree. See "Video links". |

`viewport` takes a preset or an exact `{ width, height }` (240–3840 by 240–2400), for checking a layout at a breakpoint's edge.

## On demand

A thread that has never used the browser is offered `browser_open` alone. Its description says when a browser is the right tool: a site's design or animations, content that only renders with JavaScript, a redesign or the dev server, a layout at a given width. It also says when `web_search`/`web_fetch` are the cheaper choice. Once `browser_open` succeeds, the other twelve tools are offered for the rest of the thread. Chromium itself still starts only on the first call and exits when idle.

| Harness | Before the first open | After |
|---|---|---|
| Native loop | `browser_open` only (`RegistryOptions.browser: "entry"`) | The loop switches to `"full"` within the same turn. The tools sit at the end of the list, so the cached prefix holds up to them. |
| Codex | The bridge registers every tool but lists only `browser_open` (`UCCH_BROWSER=entry`) | It enables the rest and sends `tools/list_changed`; the next turn's bridge starts on `full` |
| Claude Code | All tools, which Claude Code already keeps behind ToolSearch until asked for | — |
| OMP | All tools (host tools are set once per turn) | — |

The server decides per turn: a thread with any `browser_*` tool use in its log, or a browser call over the bridge, gets the full set (`#browserToolset` in `apps/server/src/agent.ts`).

## Motion

- **inspect** watches for `duration_ms` (1.5 s by default). Short-lived transitions are caught because it polls `getAnimations()` every 40 ms, not only once at the end. Inline-style changes (what GSAP, Framer Motion and most JS animation set) are counted with a MutationObserver. The rAF rate misses a library that saved `requestAnimationFrame` before watching began.
- **frames** with `timing: seek` pauses every CSS/Web Animation on the document timeline and sets `currentTime` for each frame, so the frames land at exact times. With no duration given, they cover the animations' own length (one iteration for infinite ones). Script, canvas and video motion cannot be seeked, so `auto` captures those in real time; the labels give the real times. A ref or selector crops each frame to the element, with room for it to grow.
- **scroll** scrolls with the mouse wheel, not `scrollTo`, so smooth-scroll libraries and scroll listeners react. It settles longer when Lenis or Locomotive is present. With a ref or selector, the range is where that element crosses the viewport.
- Each capture is saved as numbered PNGs plus `sheet.png` under `.agent/session/motion/<host>-<mode>-<time>/`. The sheet is the image the model sees, as a JPEG when the PNG is over 3 MB.

Screenshots and captures are saved under the agent's worktree in `.agent/session/shots/`, `.agent/session/designs/`, `.agent/session/motion/` and `.agent/session/videos/`, so an agent can commit them or put them in a PR.

## Recording

`browser_record` subscribes to the same CDP screencast the Browser view watches (`recorder.ts`). The screencast sends a frame only when the page changes, so the latest frame is written to ffmpeg at a fixed 12 fps: a still page stays still for as long as it really was. The first frame's size (at most 1280 wide) is the video's; a later viewport change is letterboxed into it. A recording keeps its tab "watched", so the idle sweep leaves it open, and it stops when its tab closes. At most four record at once per server.

## Outside sites that move

The first time an agent opens an outside site in which something moves by itself (videos, animations, canvases), the result of `browser_open` or `browser_navigate` names what moves and tells the agent to ask the person whether to record it or take screenshots. It is said once per agent and host, and never for the project's own dev server or the harness's own domain. A subagent, with nobody to ask, records a short clip.

A full-page screenshot scrolls through the page first, so content revealed on scroll and lazy images are there. Chromium draws WebGL in software (SwiftShader), so 3D sites render without a GPU, slowly.

## Video links

`video_read` returns the video's details, a transcript with times, and frames as contact sheets. It is offered wherever the browser is on, without opening the browser first, except on a turn that may not use the web.

- **Reader**: yt-dlp (`packages/browser/src/video.ts`), run with a bare environment and only for links `videoLink()` accepts. ffmpeg then takes the frames from the downloaded file. When links of one platform stop working, raise `YTDLP_VERSION` in the `Dockerfile` first.
- **Transcript**: written captions, else automatic ones in the spoken language, else speech-to-text through `TRANSCRIBE_MODEL` on the session owner's OpenRouter key (at most 30 minutes of speech).
- **When YouTube refuses the picture**, which it does to some servers, the frames come from its own preview stills; without those, the details and transcript are returned alone.
- **Private or login-only videos** need `VIDEO_COOKIES_FILE`, or the video attached as a file.
- **A link pasted in the composer** attaches the details and captions as Markdown, which names `video_read` for the picture.

## In the chat

Every browser call that saves a picture or a recording names it in its result. The chat finds those paths (`apps/web/src/lib/browser-media.ts`) and shows them under the call: screenshots as thumbnails that open full size, recordings as players, through the authenticated `/file/raw` route (which serves `.webm` and `.mp4` as video). Results also tell the agent to embed the path as `![…](path)` in its reply, where Markdown renders it the same way.

## The live preview in the agent's context

When the project has a preview port and something answers on it, every turn is told (`preview-context.ts`, `previewNote`): the agent's own browser address, `http://localhost:<port>` (loopback needs no preview ticket), and the public preview URL the person opens. It is also told to screenshot its UI changes at mobile, tablet and desktop widths before calling the work done. A turn with a live preview is offered every browser tool from the start, not just `browser_open`.

The note changes from turn to turn, so it never goes in a cached prefix:
- The native loop puts it last, after the file tree, with no cache mark.
- OMP puts it in its `<runtime_info>`.
- Claude Code and Codex get it in the message on a session's first turn, and again only when it starts, moves or stops (`SessionPrefix.preview`).

Static-site previews are left out: the gateway serves them behind the person's cookie, where the agent's browser cannot follow.

A model that can see (`supportsImages`) gets each picture in a user message that follows the tool results. Only the two most recent of those messages keep their images; older ones are replaced by their captions. A model that cannot see is told the image was saved and pointed at `browser_snapshot` and `browser_design`.

## Sessions

- **Private.** A tool call with `session: null` uses the agent's own browser context, `private-<thread>`. No other agent can open it.
- **Shared.** Any agent in the project that names a session, for example `"checkout"`, joins it: same cookies, storage and tabs. Each agent works in its own tab by default. `browser_tabs` shows the other agents' tabs and lets an agent switch to one.
- **Locks.** One call at a time per tab. A second call waits (for up to a minute) instead of interleaving with the first.
- **Persistence.** On close and on idle, a session's cookies and storage are saved to `CREDS_ROOT/browser/<project>/<name>.json` and restored when the session is next opened. Logins survive restarts.
- **Limits.**
  - `BROWSER_MAX_CONTEXTS` (default 4) caps open sessions across the server; the least recently used idle session makes room.
  - **Browser tabs per session** (workspace settings, default 5, 1–20) caps one chat session's open tabs: all of its private session's, whoever opened them, plus those its agent opened in shared sessions. A popup past the limit is closed. `BROWSER_MAX_TABS_PER_AGENT` (default 20) is the server's ceiling above it.
  - `BROWSER_IDLE_MS` (default 3 min) closes unwatched idle sessions. Chromium itself exits when no session is left.

## People in the loop

The Browser view lists every session of the project, private ones included, because privacy is between agents, not from the people they work for. The selected tab streams over `/browser-ws` as CDP screencast JPEGs, and only while someone watches.

**Take control** gives the person the tab. Mouse, keys, paste and the address bar reach the page. Agents' actions on that tab are refused with "a person is controlling this tab" until the person hands it back or closes the view; agents can still read it. Typical uses are logging in for an agent, or showing it something.

**+** opens a tab at a URL, with an optional name, in the chat session's private browser session. The person does not take control of it, so the agent can use it at once, and a thread with such a tab is offered every browser tool. The session card beside the chat shows how many tabs are open.

**The bar over the page** marks it up for the chat. Picking a tool (element, draw, arrow, box, ellipse, note) freezes the tab: `POST …/tabs/:session/:tab/capture` returns the picture with every visible element's selector, box, text and key styles, never what is typed into a field. **Add to chat** puts the annotated screenshot in the composer with the URL, the tab, the elements and the notes; what came from the page is fenced as reference, not instructions. Nothing is sent until the person sends it. Unsent marks survive looking elsewhere, not a reload. The **aspect ratio** menu resizes the tab's real viewport (`{"kind":"resize"}` on the live socket), for the person and the agent alike.

Driving needs the `exec` scope, as do opening, closing and resizing. Watching and marking up needs only access to the project.

## Network policy

Pages may load http(s) from the public internet and from loopback. Loopback is allowed so an agent can open the dev server it started; the exception is the harness's own API port. Other private, link-local and metadata addresses are refused for every address a name resolves to, as `web_fetch` refuses them. A refused navigation shows "Blocked by the harness: …". `BROWSER_ALLOW_PRIVATE=true` lifts the private-network rule.

## Settings

| Where | Setting |
|---|---|
| Workspace | `agentSettings.browser.enabled`, on by default |
| Server | `BROWSER_ENABLED` (default on) and `BROWSER_EXECUTABLE`. When neither is set, the server probes the usual Chromium/Chrome paths; the image ships `chromium`. |
| Server | `VIDEO_YTDLP`, `VIDEO_COOKIES_FILE`: see "Video links" |

Claude Code and Codex sessions keep the tool list they started with: a session from before the browser existed gets it in its next session.

Approvals follow each tool's permission, as for native tools: reads never ask, `browser_act` is a write, and `browser_eval` is `exec`.
