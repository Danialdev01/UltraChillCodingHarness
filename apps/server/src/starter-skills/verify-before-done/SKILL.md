---
name: verify-before-done
description: Before reporting completion, run the project checks and show what passed.
---

1. Match each requested outcome to observable evidence. Read the project scripts and CI configuration for the commands used here.
2. Run the focused check on the final edits, then the wider checks affected by the change. For a visible change, inspect the running page at desktop and phone widths.
3. Read the exit status and result counts. Check for skipped tests, stale artifacts and filters that selected nothing. After a fix, rerun the failing check.
4. Report the commands and observed results. Quote failures and identify any outcome you could not verify.

Ideas adapted from [obra/superpowers](https://github.com/obra/superpowers) (MIT).
