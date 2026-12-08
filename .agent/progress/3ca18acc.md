# Spec
Task b513d8f9 "Refer openrouter metrics to show the ai usage" (screenshot = OpenRouter activity page).
Interpretation: make Admin → Usage AI section mirror OpenRouter's layout, using UCCH's own turn data
(no OpenRouter API calls):
- KPI row: Total spend, Requests, Token volume, Cache hit rate, Blended $/1M (+ Storage), each with a sparkline and vs-prev badge.
- "Usage by model" stacked bar chart (toggle Bars/Area).
- Top projects (by tokens) + Top harnesses (by tokens) ranked lists, like Top API keys / Top apps.
Files: packages/protocol/src/usage-report.ts, apps/server/src/usage-report.ts,
apps/web/src/components/usage/{usage-section-cards,usage-area-chart,usage-dashboard,usage-top-lists}.tsx

# Todo
- [x] protocol + server: per-bucket input/cache tokens, project tokens
- [x] KPI cards with sparklines
- [x] stacked bar chart
- [x] top lists card + dashboard wiring
- [ ] typecheck + tests
- [ ] look at it in the browser
