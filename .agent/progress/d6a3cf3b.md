# Spec
Goal: long agent work recovers by itself; halve turns that fail/stick and need a person. Plan approved in chat.
Decisions:
- Retry waits 30s,1,2,5,10,15,25,30,30 min (9 tries), +-20% jitter, provider Retry-After wins if longer. Subagents 5 tries. crash 2 tries. Cap 24 auto retries/24h per session.
- Retried: transient (timeouts, dropped conn, overload, temp rate limit, 5xx), crash. Not: auth, billing/limit, request, unknown.
- Count resets: completed turn, person message, or failed turn that finished a tool call.
- Exhausted: chats card (provider_down: Try again + providers); runs switch to workspace fallback or signed-in subscription (never paid key), skip providers failed in last 2h, else card+wait; subagents report to parent.
- Alerts: in app + existing ALERT_WEBHOOK_URL, one per session/15min, problem type + link only.
- No migration. No dev server UI checks (user preference). Never commit.
# Todo
- [x] 1 failure.ts classifyFailure + events/runs protocol
- [x] 2 openrouter error status/Retry-After + loop.ts request retry
- [x] 3 turn-retry.ts + agent.ts #run scheduling
- [x] 4 subagents/task-pipeline/session-queue honour willRetry
- [x] 5 runs driver/projection
- [x] 6 retries exhausted: card / switch / parent
- [x] 7 web UI
- [x] 8 process-guard.ts
- [x] 9 shutdown finishes, boot-record crash reason
- [x] 10 eventstore retry
- [x] 11 repair stuck chats
- [x] 12 reliability.ts + admin route + UI + metrics
- [x] 13 alerts
- [x] 14 docs
- [x] 15 full tests, typecheck, lint, lint:ast
