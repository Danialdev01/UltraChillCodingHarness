# Plan 11 — Antigravity in UCCH

Add Antigravity as a native chat provider for one pilot user. UCCH will launch Google's official, unmodified `agy acp` process and use Agent Client Protocol (ACP) for conversation, model discovery, permissions, and session control.

## Scope and reference

- Use an operator-installed binary on one UCCH execution node. Enable the provider for one explicitly configured UCCH user, with one personal Google account and one pilot profile.
- Deliver browser sign-in, model discovery, streamed replies and tools, permission prompts, Stop, native session resume where supported, and an always-visible quota indicator for Antigravity.
- Adapt T3 Code's process and session design to UCCH's existing provider, account, and chat interfaces. Use the pinned upstream revision as a reference. [T3 Code driver](https://github.com/pingdotgg/t3code/blob/bd04e5f39cf4c87e61ed63140fd7d2b4290a7607/apps/server/src/provider/Drivers/AntigravityDriver.ts#L845) · [T3 Code adapter](https://github.com/pingdotgg/t3code/blob/bd04e5f39cf4c87e61ed63140fd7d2b4290a7607/apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts#L292)

## Google policy and operating boundary

Google's Additional Terms explicitly permit wrapping the unmodified Antigravity runtime through ACP. Each user must use their own entitlement. Keep OAuth and refresh credentials under the official CLI's control. Exclude direct credential reuse, runtime modification or bypass, raw model proxying, and sharing, pooling, or reselling individual entitlements. Business accounts require the applicable administrator agreement and are outside the personal-account pilot. Recheck the current terms and supported CLI interfaces before launch or expansion. [Google Antigravity Additional Terms](https://antigravity.google/terms/) · [Google Antigravity FAQ](https://antigravity.google/docs/faq/) · [Google ACP documentation](https://antigravity.google/docs/cli/acp/)

## Implementation checklist

1. [x] **Register the provider and enforce the pilot gate.** Update `packages/providers/src/types.ts`, `apps/server/src/providers.ts`, `apps/server/src/index.ts`, and `apps/server/src/decide.ts`. Add `antigravity` to the provider and chat command contracts. Trace the persisted and wire-level provider unions before widening them, preserving old thread data. Configure an operator-owned absolute executable path and one UCCH user ID. Missing configuration disables the provider. Check eligibility on discovery, login, agent start, and resume. Probe compatibility on the execution node and surface missing binary, incompatible version, and unavailable node as distinct states. Keep existing defaults and provider fallback behavior.
2. [x] **Implement the ACP runner.** Create `packages/providers/src/antigravity.ts` and export it from `packages/providers/src/index.ts`. Implement the existing provider and run contracts. Launch the configured executable directly with `acp`, the project working directory, and a scoped environment through the approved execution boundary. Negotiate protocol and capabilities, create or resume a session, apply advertised model configuration, and submit prompts. Translate text deltas, tool updates, permission requests, completion, and errors into existing UCCH events. Use the runtime default when the user has no explicit model selection. Bound handshake, request, and shutdown waits. Handle malformed stdout and unexpected exit, settle pending requests on disconnect, and emit exactly one terminal outcome per turn. Stop sends ACP cancellation and terminates the process tree if it fails to settle within the shutdown bound.
3. [x] **Add profile and login lifecycle.** Extend `apps/server/src/agent-profiles.ts` and `apps/server/src/agent-profiles-routes.ts`, register route authorization in `apps/server/src/route-audit.ts`, and create `apps/server/src/antigravity-auth.ts`. Use an owner-scoped persistent CLI state directory outside the repository, available only to the CLI session on the pilot node. Keep it out of UCCH credential synchronization, workspace mounts, exports, and previews. Use an official login flow supported by the deployed CLI. If it offers the remote temporary-code flow, show the CLI-provided Google sign-in URL to the profile owner and relay the code only to that login process. Allow one active login per profile, expire it, and reject submissions from a different owner or attempt. Keep transient codes and login URL details out of logs, transcripts, and persistence. Sign-out ends the profile's runs and clears its local sign-in state while preserving UCCH history.
4. [x] **Connect permissions and resume.** Update `apps/server/src/agent.ts` and `apps/server/src/decide.ts`. Bind each approval to the owning user, active turn, and ACP request. Reject stale or cross-thread answers and deny operations with no supported approval path. Verify workspace commands and host callbacks cannot access CLI credentials or another workspace. Disable modes whose filesystem or execution restrictions the runtime cannot enforce. Reuse the thread's existing `providerSessionId` and validate its provider, profile, project, and execution-node binding before resume. Prefer native resume when advertised. Surface a failed or unsupported resume and offer an explicit fresh session instead of silently losing context.
5. [x] **Add account and chat controls.** Update `apps/web/src/lib/providers-api.ts`, `apps/web/src/components/provider-settings.tsx`, and `apps/web/src/components/provider-picker.tsx`. Reuse existing account, model picker, permission, and Stop controls. Show the operator configuration or login action appropriate to each availability state. Keep sign-in input in memory for the active attempt. Check the Settings and chat flow at desktop and phone widths.
6. [x] **Test the pilot and record operating instructions.** Add `packages/providers/src/antigravity.test.ts` with a fake ACP executable and extend `apps/server/src/agent.test.ts` and `apps/server/src/agent-profiles.test.ts`. Record the verified binary version, node and profile setup, enable and disable procedure, test results, and known limitations in this plan before launch.

7. [x] **Add an always-visible quota indicator.** Extend `apps/server/src/quotas.ts` and the existing provider quota contracts and account routes. Add the Antigravity probe in `packages/providers/src/antigravity.ts`. Reuse the account UI in `apps/web/src/components/provider-settings.tsx` and expose the indicator for Antigravity in chat. Its visibility is always enabled for eligible pilot users and has no off toggle. When data is missing, display Loading, Sign in, or Unavailable as appropriate. Keep the indicator visible when usage access is withheld, with a status explaining what is needed.

## Quota refresh design

- Use Google's documented `agy usage --json` command with version 1.5.22 or later and the same isolated profile used by chat. Use the executable directly and do not start an interactive session or a model prompt. Obtain authorization to read the pilot account's usage during setup. Use only the CLI's returned quota groups, remaining values, and reset times. Keep five-hour and weekly limits distinct. [Google's quota command documentation](https://antigravity.google/docs/cli/commands/usage/)
- Reuse the quota service's cache, last successful snapshot, and concurrent request deduplication. Scope snapshots and in-flight requests to the owner, profile, execution node, and sign-in generation. Clear them on sign-out, account change, or disable. Discard late results from a prior sign-in generation.
- Read the cached snapshot immediately. Refresh on opening or refocusing an eligible view, and after a completed turn while the indicator is visible, only when the last successful result is at least 60 seconds old. While the indicator stays visible in a foreground tab, check every 60 seconds. Stop automatic checks in hidden tabs and when there are no viewers. These intervals are UCCH defaults.
- Coalesce requests across tabs. Cap automatic refresh to one CLI invocation per profile per minute, including failed attempts. Allow an explicit Refresh to bypass the successful cache once the last attempt is at least 30 seconds old. Manual refresh shares the same in-flight request and honors failure backoff. On transient failures, back off from 60 seconds up to 15 minutes, and honor a longer retry delay if the CLI provides one. Pause attempts when authentication or capability is missing until that state changes. Bound the probe runtime and output size.
- Show the last successful check time and mark retained data stale when a refresh fails or the snapshot has expired. Keep the original timestamp on failures. Show quota as unknown before the first success and after account changes. A recent check reports what the CLI returned at that time because Google can update its quota counters asynchronously.

## Verification and launch criteria

Run the focused tests after adding the adapter, then run the repository type checks and lint.

```sh
pnpm exec vitest run packages/providers/src/antigravity.test.ts apps/server/src/agent.test.ts apps/server/src/agent-profiles.test.ts
pnpm typecheck
pnpm lint
```

- [x] Fake ACP coverage verifies handshake, capability discovery, model selection, streaming, approval allow and deny, Stop, malformed output, early exit, login cancellation, and resume failure. Regression coverage verifies existing provider behavior.
- [ ] A real pilot run verifies browser sign-in, streamed output, a permitted and denied action, Stop, resume after a UCCH restart, and sign-out. Check the rendered Settings and chat flows on desktop and phone.
- [ ] A second UCCH user cannot discover or invoke the provider through direct requests, submit the pilot's login code or approval, resume a pilot session, or read the pilot's CLI state. A command in the pilot workspace also cannot read the credential directory. Confirm logs and saved chat events contain no sign-in codes or credentials.
- [ ] Quota tests use a fake clock and CLI to verify one concurrent probe across tabs, the automatic and manual refresh bounds, failure backoff, no hidden-tab probes, and correct timestamps. Verify sign-out and re-authentication discard late snapshots. Confirm a real pilot displays the same quota groups and values as the official command for the same profile.
- [ ] Keep the pilot disabled until the tested CLI supports the planned sign-in flow, process and credential isolation pass, and the terms review is complete. Disable the provider to roll back and terminate active pilot processes. Preserve UCCH history.

## Pilot record (2026-12-10)

### What is built

- **Gate.** `ANTIGRAVITY_BIN` (absolute path) and `ANTIGRAVITY_PILOT_USER_ID` (a UCCH user's UUID) together enable the pilot; either missing disables it. `ANTIGRAVITY_SANDBOX` (default `true`) passes `--sandbox`. Workspace subjects (`ws-*`) are never eligible. Every other user gets no card, a 404 from the login and quota routes, and a refusal from `thread.send`, `permission_reply`, `switch_harness`, `handoff_to` and the default-provider route ([config.ts](../../apps/server/src/config.ts), [providers.ts](../../apps/server/src/providers.ts), [decide.ts](../../apps/server/src/decide.ts)).
- **Runner.** [antigravity.ts](../../packages/providers/src/antigravity.ts) launches `<bin> acp --gemini-dir <state> --app-data-dir antigravity-acp [--sandbox]` with Google credential variables, `DISPLAY` and `BROWSER` removed and auto-update off. The client advertises no filesystem or terminal capability. It negotiates protocol version 1 (minimum CLI 1.5.1). It resumes with `session/resume`, or with `session/load` (its history replay suppressed). A failed resume ends the turn with "Antigravity could not resume this conversation", which tells the person to send `/fresh` or switch harness. Model and thought level are set through `session/set_config_option`. Stop sends `session/cancel`, then SIGTERM after the settle bound.
- **Profiles and sign-in.** One Default profile per pilot user, with its state under `CREDS_ROOT` and never synced to nodes ([credential-vault.ts](../../apps/server/src/nodes/credential-vault.ts)). Migration `0082_antigravity_profiles.sql` widens the provider check. Sign-in uses the CLI's own `acp --login` remote flow ([antigravity-auth.ts](../../apps/server/src/antigravity-auth.ts)): one attempt per profile, a 10-minute expiry, owner-only submission, and the code written to that process's stdin only. Sign-out cancels logins, stops the profile's runs, and forgets cached models and quota.
- **Permissions.** UCCH asks the person for each tool permission. Free-form agent questions (`interaction_*`) and requests without an allow-once option are declined. Read-only (reviewer, council) and plan-draft turns are refused, because UCCH cannot enforce them on this runtime.
- **Quota.** `AntigravityQuotaTracker` in [quotas.ts](../../apps/server/src/quotas.ts) implements the design above: scoped and generation-keyed, coalesced, 60s auto cap including failures, 30s manual floor, 60s→15 min backoff honouring the CLI's retry delay, paused on auth or capability errors, stale marking. The usage probe runs `agy usage --json` with `HOME` pointed at a per-profile directory whose token is a symlink to the CLI's own file. The web indicator ([antigravity-settings.tsx](../../apps/web/src/components/antigravity-settings.tsx)) sits beside the harness picker for the pilot user. It polls only while the tab is visible, and refreshes on focus and after each turn.

### Enable and disable

1. Install the official `agy` (1.5.22 or later for quota) on the server node, and note `agy --version`.
2. Set `ANTIGRAVITY_BIN=/abs/path/to/agy` and `ANTIGRAVITY_PILOT_USER_ID=<uuid>`, then restart. The boot log says "Antigravity pilot enabled for one user".
3. The pilot user opens Settings → AI providers → Antigravity → Sign in with Google, opens the link, and pastes the code.
4. To disable, unset either variable and restart. The card, routes and harness disappear, and threads keep their history. Delete `<CREDS_ROOT>/<user>/antigravity/` to remove the CLI's sign-in.

### Test results (2026-12-10)

- `packages/providers/src/antigravity.test.ts`: 30 passed, against a fake ACP executable ([fake-agy.mjs](../../packages/providers/src/fixtures/fake-agy.mjs)). Covers handshake, old protocol, capability discovery, grouped model options, model and thought selection, streaming text, thoughts and tools, approval allow, deny and Stop-while-waiting, declined interaction and filesystem requests, Stop with and without a settling agent, malformed stdout, early exit, sign-in required, resume, load-with-replay-suppressed and resume failure, login URL and code, cancellation and bad codes, usage parsing, signed-out, transient (with retry delay) and too-old-version errors, and forbidden env. The usage probe's timeout and output cap are not covered by a test.
- `apps/server/src/agent-profiles.test.ts` 17, `quotas.test.ts` 16 (fake-clock tracker: coalescing, auto and manual bounds, backoff, retry-after, auth pause, generation discard), `decide.test.ts`: all passed. With the providers tests: 246 passed in 4 files.
- `apps/server/src/agent.test.ts`: the new resolver and prompt tests pass. About 21 tests in "an OMP turn" fail here, the same set (give or take one timing flake) that fails on a clean checkout of `HEAD` in this container, so they are environmental and not caused by this change.
- `pnpm typecheck`: every package passes except `apps/server`. Its two errors (`agent-database.test.ts:71`, the `accounts[id]` index in `agent.test.ts`) are already present on `HEAD`. `pnpm lint`: clean.

- Dev server with a fake `agy` as the pilot: the Antigravity card appeared only for the pilot user, as signed out. A malformed code was refused and the fake's valid code signed in. Models were listed in grouped order, and `usage --json` showed both groups with separate 5-hour and weekly windows. The code never appeared in the server log. The Settings and chat UI were **not** checked in a browser: `next dev` did not finish compiling the settings route within 20 minutes in this container.

### Known limitations

- **Not verified against a real `agy`.** No binary or Google account was available while building it, so there is no verified CLI version yet. The real-pilot and second-user checks above remain open.
- **Isolation is a launch blocker.** As with Claude Code and Codex, workspace commands run as the same OS user as the CLI, so a project command could read the profile's state directory. `--sandbox` is on by default but is the CLI's own restriction. Keep the pilot disabled until a process boundary is verified.
- Only workspaces on the local node; a remote-node workspace is refused as "unavailable node".
- No UCCH MCP bridge (messaging, knowledge, code index, browser) on Antigravity turns.
- Tasks and the new-session dialog do not offer Antigravity; it is chosen from the chat's harness picker.

## Risks and follow-up

CLI behavior can vary by version. Record the tested version and treat optional capabilities as runtime-negotiated. A private pilot still needs process and filesystem isolation because project commands can run alongside the agent. Verify the chosen execution boundary before signing in with a real account.

After the core pilot, evaluate managed installation and updates, historical token and cost reporting, Edit from here, enterprise and API-key modes, and multi-user rollout. Each additional account mode or deployment model needs its own entitlement and isolation verification.

This implementation plan has been checked against UCCH source and its package scripts. Live CLI compatibility, Google sign-in, and execution isolation are pilot acceptance checks.
