# Spec

Subagent harness limits (task "Sub agent harness limit", 2026-12-13).

- A subagent whose subscription harness (Claude Code / Codex) hits its usage limit carries on by itself on the
  other subscription harness (`thread.switch_harness`, reason limit: the new harness gets the brief of the work so far),
  both directions. Only when both subscriptions are spent: OpenRouter if the request named it, else the limit card.
- A harness that just hit its limit is remembered (per subject, 30 min) so new subagents are not routed to it.
- Duplicate subagents: a spawn whose description/task matches a running subagent of the same parent joins it
  (foreground: waits for its result; background: returns its handle) instead of starting another.
- No model named: the model is sized to the task (light: search/locate/follow instructions → sonnet / codex "sol"
  or small model; deep: research/debug/review → frontier; standard: the parent's model).
- Subscription first: OpenRouter only when the model/description/task names OpenRouter/AnonRouter, the model is a
  non-Claude/non-OpenAI one, or no subscription harness can run it.

Files: packages/protocol/src/subagent-routing.ts (+test), packages/protocol/src/model-routing.ts (tool text),
apps/server/src/subagents.ts (+test).

# Todo

- [x] protocol: subagent-routing.ts (task tier, tier model, subscription-first route, dedupe key) + tests
- [x] server: SubagentRunner uses it at spawn, auto cross-subscription carry-on, limit memory, dedupe
- [x] tool description / guide text (fits agent-context-budget), documentation/agent-coordination.md
- [x] tests + typecheck + lint (agent.test.ts failures identical to baseline; native.plan_draft budget fails at baseline)
