---
name: execute-plan
description: When following a saved plan, verify each step and update the progress file.
---

1. Read the plan, progress file and current diff. Match the first unchecked item to the current code. Preserve other people’s changes.
2. Make the smallest coherent change for that item. Run its verification step and compare the result with the expected behavior.
3. Tick the item in the progress file only after it passes. Record the evidence before moving on. If blocked, leave it open, record the failed check and continue independent work.
4. If the plan has gone stale, document the adjustment and why. Keep the original goal and scope.
5. Review the combined diff and run integration checks. Summarize verified outcomes and remaining gaps.

Ideas adapted from [obra/superpowers](https://github.com/obra/superpowers) (MIT).
