# Plan 11 — Antigravity in UCCH

Add Antigravity as a native chat provider for one pilot user. UCCH will launch Google's official, unmodified `agy acp` process and use Agent Client Protocol (ACP) for conversation, model discovery, permissions, and session control.

## Scope and reference

- Use an operator-installed binary on one UCCH execution node. Enable the provider for one explicitly configured UCCH user, with one personal Google account and one pilot profile.
- Deliver browser sign-in, model discovery, streamed replies and tools, permission prompts, Stop, and native session resume where supported.
- Adapt T3 Code's process and session design to UCCH's existing provider, account, and chat interfaces. Use the pinned upstream revision as a reference. [T3 Code driver](https://github.com/pingdotgg/t3code/blob/bd04e5f39cf4c87e61ed63140fd7d2b4290a7607/apps/server/src/provider/Drivers/AntigravityDriver.ts#L845) · [T3 Code adapter](https://github.com/pingdotgg/t3code/blob/bd04e5f39cf4c87e61ed63140fd7d2b4290a7607/apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts#L292)

## Google policy and operating boundary

Google's Additional Terms explicitly permit wrapping the unmodified Antigravity runtime through ACP. Each user must use their own entitlement. Keep OAuth and refresh credentials under the official CLI's control. Exclude direct credential reuse, runtime modification or bypass, raw model proxying, and sharing, pooling, or reselling individual entitlements. Business accounts require the applicable administrator agreement and are outside the personal-account pilot. Recheck the current terms and supported CLI interfaces before launch or expansion. [Google Antigravity Additional Terms](https://antigravity.google/terms/) · [Google Antigravity FAQ](https://antigravity.google/docs/faq/) · [Google ACP documentation](https://antigravity.google/docs/cli/acp/)

## Implementation checklist

1. [ ] **Register the provider and enforce the pilot gate.** Update `packages/providers/src/types.ts`, `apps/server/src/providers.ts`, `apps/server/src/index.ts`, and `apps/server/src/decide.ts`. Add `antigravity` to the provider and chat command contracts. Trace the persisted and wire-level provider unions before widening them, preserving old thread data. Configure an operator-owned absolute executable path and one UCCH user ID. Missing configuration disables the provider. Check eligibility on discovery, login, agent start, and resume. Probe compatibility on the execution node and surface missing binary, incompatible version, and unavailable node as distinct states. Keep existing defaults and provider fallback behavior.
2. [ ] **Implement the ACP runner.** Create `packages/providers/src/antigravity.ts` and export it from `packages/providers/src/index.ts`. Implement the existing provider and run contracts. Launch the configured executable directly with `acp`, the project working directory, and a scoped environment through the approved execution boundary. Negotiate protocol and capabilities, create or resume a session, apply advertised model configuration, and submit prompts. Translate text deltas, tool updates, permission requests, completion, and errors into existing UCCH events. Use the runtime default when the user has no explicit model selection. Bound handshake, request, and shutdown waits. Handle malformed stdout and unexpected exit, settle pending requests on disconnect, and emit exactly one terminal outcome per turn. Stop sends ACP cancellation and terminates the process tree if it fails to settle within the shutdown bound.
3. [ ] **Add profile and login lifecycle.** Extend `apps/server/src/agent-profiles.ts` and `apps/server/src/agent-profiles-routes.ts`, register route authorization in `apps/server/src/route-audit.ts`, and create `apps/server/src/antigravity-auth.ts`. Use an owner-scoped persistent CLI state directory outside the repository, available only to the CLI session on the pilot node. Keep it out of UCCH credential synchronization, workspace mounts, exports, and previews. Use an official login flow supported by the deployed CLI. If it offers the remote temporary-code flow, show the CLI-provided Google sign-in URL to the profile owner and relay the code only to that login process. Allow one active login per profile, expire it, and reject submissions from a different owner or attempt. Keep transient codes and login URL details out of logs, transcripts, and persistence. Sign-out ends the profile's runs and clears its local sign-in state while preserving UCCH history.
4. [ ] **Connect permissions and resume.** Update `apps/server/src/agent.ts` and `apps/server/src/decide.ts`. Bind each approval to the owning user, active turn, and ACP request. Reject stale or cross-thread answers and deny operations with no supported approval path. Verify workspace commands and host callbacks cannot access CLI credentials or another workspace. Disable modes whose filesystem or execution restrictions the runtime cannot enforce. Reuse the thread's existing `providerSessionId` and validate its provider, profile, project, and execution-node binding before resume. Prefer native resume when advertised. Surface a failed or unsupported resume and offer an explicit fresh session instead of silently losing context.
5. [ ] **Add account and chat controls.** Update `apps/web/src/lib/providers-api.ts`, `apps/web/src/components/provider-settings.tsx`, and `apps/web/src/components/provider-picker.tsx`. Reuse existing account, model picker, permission, and Stop controls. Show the operator configuration or login action appropriate to each availability state. Keep sign-in input in memory for the active attempt. Check the Settings and chat flow at desktop and phone widths.
6. [ ] **Test the pilot and record operating instructions.** Add `packages/providers/src/antigravity.test.ts` with a fake ACP executable and extend `apps/server/src/agent.test.ts` and `apps/server/src/agent-profiles.test.ts`. Record the verified binary version, node and profile setup, enable and disable procedure, test results, and known limitations in this plan before launch.

## Verification and launch criteria

Run the focused tests after adding the adapter, then run the repository type checks and lint.

```sh
pnpm exec vitest run packages/providers/src/antigravity.test.ts apps/server/src/agent.test.ts apps/server/src/agent-profiles.test.ts
pnpm typecheck
pnpm lint
```

- [ ] Fake ACP coverage verifies handshake, capability discovery, model selection, streaming, approval allow and deny, Stop, malformed output, early exit, login cancellation, and resume failure. Regression coverage verifies existing provider behavior.
- [ ] A real pilot run verifies browser sign-in, streamed output, a permitted and denied action, Stop, resume after a UCCH restart, and sign-out. Check the rendered Settings and chat flows on desktop and phone.
- [ ] A second UCCH user cannot discover or invoke the provider through direct requests, submit the pilot's login code or approval, resume a pilot session, or read the pilot's CLI state. A command in the pilot workspace also cannot read the credential directory. Confirm logs and saved chat events contain no sign-in codes or credentials.
- [ ] Keep the pilot disabled until the tested CLI supports the planned sign-in flow, process and credential isolation pass, and the terms review is complete. Disable the provider to roll back and terminate active pilot processes. Preserve UCCH history.

## Risks and follow-up

CLI behavior can vary by version. Record the tested version and treat optional capabilities as runtime-negotiated. A private pilot still needs process and filesystem isolation because project commands can run alongside the agent. Verify the chosen execution boundary before signing in with a real account.

After the core pilot, evaluate managed installation and updates, usage reporting, Edit from here, enterprise and API-key modes, and multi-user rollout. Each additional account mode or deployment model needs its own entitlement and isolation verification.

This implementation plan has been checked against UCCH source and its package scripts. Live CLI compatibility, Google sign-in, and execution isolation are pilot acceptance checks.
