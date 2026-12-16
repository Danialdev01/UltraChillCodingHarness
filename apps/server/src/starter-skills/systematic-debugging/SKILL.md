---
name: systematic-debugging
description: When a bug appears, reproduce it and isolate the cause before editing.
---

1. Record the smallest input, environment and sequence that trigger the problem. Write down the expected and actual results.
2. Trace that input across the relevant boundaries. Compare with a working case and locate the first difference that matters.
3. State one possible cause and predict what a small experiment would show. Change one variable. If the prediction fails, revise the explanation before editing.
4. Fix the cause where the behavior first goes wrong. Remove temporary probes.
5. Add a regression test using the original trigger. Confirm it fails without the fix and passes with it, then check adjacent cases.

Ideas adapted from [obra/superpowers](https://github.com/obra/superpowers) (MIT).
