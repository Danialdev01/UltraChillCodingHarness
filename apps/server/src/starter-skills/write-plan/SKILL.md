---
name: write-plan
description: For work with several steps, map each change to files and a way to verify it.
---

1. Restate the requested result and constraints. Inspect the relevant entry points, callers and tests. Separate confirmed facts from assumptions.
2. Order the work by dependency. Give each checkbox one observable result, exact repository paths and the functions or sections to change.
3. Pair every item with a command or manual check and its expected result. For example, a parser change should specify a failing input and the exact output expected after the fix.
4. Check the plan against every requirement. Save it in the project’s designated plan or progress file when available. Preserve completed items and record unresolved decisions.

Ideas adapted from [obra/superpowers](https://github.com/obra/superpowers) (MIT).
