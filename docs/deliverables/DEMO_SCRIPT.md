# WMD-NS — Demo Script (≤ 3:00)

**Pitch in one line:** WMD-NS is a crash-tested overnight maintenance crew — Omega orchestrates, SonarQube Cloud decides what to fix, and headless Tirion executes every patch — and it keeps working when the machine dies underneath it.

**Recording notes:** terminal-only footage (tmux split: left = logs, right = SonarCloud/checkpoints). All timestamps below are screen-cutoffs, not wall-clock. Every number shown is from real artifacts in `.nightwatch/` and `runs/`; nothing is staged.

---

## Beat 0 — Hook (0:00–0:15)

**On screen:** full-screen terminal, `runs/night-shift.log` tailing live; cursor on the line `shift loop ended cycles=7 status=failed` then immediately `resume loaded checkpoint ... completedTickets=6`.

**Narration:**
> "This is an AI maintenance crew that ran for six hours overnight against a real SonarQube Cloud backlog. At 8:05 PM the network dropped and the machine went down. Watch what happened next."

---

## Beat (a) — Tirion builds WMD-NS (0:15–0:50)

**On screen (shot list):**
1. Quick pan of the WMD-NS tree: `src/workflow/nightshift.ts`, `src/recovery/checkpoint.ts`, `src/workers/tirion.ts`, `src/policy/nightwatch.policy.json` (show the policy: max 5 files / 200 diff lines, draft-PR-only, forbidden prefixes `auth/`, `.env`, `.github/workflows/`).
2. `pnpm test` output: **40/40 passing** (`node --test`).
3. One line of narration overlay: "The runner itself was built by Tirion, headless, on opencode-go/deepseek-v4.1-flash."

**Narration:**
> "WMD-NS is the harness. Tirion — the same agent that built it — is also the worker inside it. The policy engine is deliberately small: five files, two hundred diff lines, draft PRs only, and a forbidden-path list it cannot cross."

**Key point:** dual-use Tirion — it built the tool AND executes every fix at runtime. Same binary, two roles.

---

## Beat (b) — Omega dispatches real SonarCloud issues (0:50–1:30)

**On screen (shot list):**
1. SonarCloud project **NLagwal_yargs** — the issues list for the fork of `yargs`: 12 open issues (4 bugs, 0 vulnerabilities, 8 code smells), rules S2201, S6328, S8786, S7773, S9383 across `lib/command.ts`, `lib/parse-command.ts`, `lib/usage.ts`, `lib/validation.ts`, `lib/yargs-factory.ts`.
2. Terminal: the ingest step pulling `/api/issues/search` and the ticket table printed per cycle (`starting ticket 44a46fa6242e issue=AaKEwihPNHQ0c_YxlYXw rule=typescript:S8786 file=lib/parse-command.ts`).
3. Rehearsal proof (recorded earlier today, ~12 minutes, 10/12 patched):
   - `S8786` in `lib/parse-command.ts`: super-linear regex split replaced by a linear `splitOnWhitespace()` helper — fuzzed old-vs-new on **200,000** random strings from the bracket/angle/whitespace alphabet: **0 mismatches**.
   - `S6328` in `lib/command.ts:733`: `replace(/^[^[\]<>]*/, '$0 ')` → `() => '$0 '` — identical output, no fake capture-group reference.

**Narration:**
> "Omega's AgentWorkflowRunner drives five nodes: ingest the SonarCloud backlog, plan, dispatch, verify, report. Every ticket goes to a headless Tirion worker — `--format result-json`, network locked to sonarcloud.io, only SONAR_TOKEN passed through. Here's a real one: a ReDoS-prone split rewritten as a linear scanner, then fuzzed on two hundred thousand inputs. Zero mismatches."

---

## Beat (c) — Pull the plug (1:30–2:20)

**On screen (shot list):**
1. **Deliberate kill (rehearsal):** log line at cycle 11 — `resume loaded checkpoint deadlineRemainingMs=14458 cycle=11 completedTickets=10`. Re-run the demo kill live if time allows; otherwise show the recorded one.
2. **Tonight's unplanned kill:** `2026-12-18T14:35:18Z step failed node=ingest_backlog error=SonarQube request failed for /api/issues/search: fetch failed` — then the machine shut down (real network/power interruption, 90 minutes into Shift #1).
3. Resume: `2026-12-18T15:21Z resume loaded checkpoint ... cycle=8 completedTickets=6` — and crucially the next `starting ticket` line is ticket **#7** (433e2315cae6, S7773), proving all finished tickets were skipped, not redone.
4. Checkpoint JSON close-up: `deadlineEpochMs: 1797620718406` unchanged across kill and resume — the 12:35 AM IST deadline survived.

**Narration:**
> "Now we break it on purpose. SIGKILL mid-shift. On restart, `--resume` loads the checkpoint, skips every already-patched ticket, and — this is the part that matters — pins the original deadline. The crew doesn't get a time extension for crashing."
>
> "Tonight we didn't have to fake it. Ninety minutes in, the network dropped and the box went down. Six of twelve patched tickets were already checkpointed. We resumed with the same deadline, and the crew picked up exactly where it left off — no duplicated work, no lost state."

---

## Beat (d) — Honest Morning Report + post-mortem (2:20–2:50)

**On screen (shot list):**
1. `.nightwatch/shift-1/nightshift-1797599118406.morning-report.md` — the failure is printed in the report itself: "Run failed at node `ingest_backlog`. SonarQube request failed for /api/issues/search: fetch failed."
2. Token telemetry block: tokens reported (input/output/reasoning, source: reported), and the honest line: **"Pricing: unpriced — token cost rate is unavailable."**
3. Post-mortem section of `docs/deliverables/POST_MORTEM_AND_AUDIT.md` scrolling briefly.

**Narration:**
> "The Morning Report doesn't hide the crash — the failure is a headline in the report. Token counts are reported; pricing is marked unpriced because we don't have a verified cost rate, and we're not going to invent one. Every crash becomes a post-mortem entry."

---

## Close (2:50–3:00)

**Narration:**
> "WMD-NS: zero trust in the night, zero trust in itself. Crash it — it comes back with the same deadline and nothing forgotten."

**On screen:** repo URL + the submission items.

**Roadmap / final-cut slots (post-shift additions — now landed or recorded)**
- **Final Shift #1 totals:** 23 cycles, **12/12 issues handled** — 11 real code patches + 1 correctly identified false positive at `lib/command.ts:733` (rule S6328, issue key `AaKEwihBNHQ0c_YxlYXq`, resolved as `FALSE_POSITIVE` via SonarQube API). Diff: 5 files changed, 73 insertions(+), 18 deletions(-).
- **Draft PR:** branch `nightwatch/shift-1` (base `1c05d04` → head `79e3b36`), Draft PR #1 at https://github.com/NLagwal/yargs/pull/1 — kept raw/unmodified as the honest Shift #1 audit trail.
- **Post-push SonarCloud gate check:** diff-only scan without LCOV (task `AaKOwFtfWjjalCENHQpV`) — 0 bugs, 0 vulnerabilities, 0 code smells; failed only `new_coverage=0.0%` because no LCOV report was passed. Diff-only scan WITH LCOV (task `AaKO1-hrThlwnxbdS7sA`, 2026-12-19T15:07:24Z) — Quality Gate **OK**, Reliability A, Security A, Maintainability A, `new_coverage` 97.1% (threshold LT 80), `new_duplicated_lines_density` 0.0%, `new_security_hotspots_reviewed` 100.0%.
- **Post-Shift-1 WMD-NS upgrades:** now on `NLagwal/WMD-NS` main (`76865a2`) — `pnpm typecheck` pass, `pnpm test` 40/40 pass, SonarCloud `NLagwal_WMD-NS` Quality Gate OK, 0 open issues.

*Remaining submission-only items:* final demo video URL `[TODO_SUBMIT_DEMO_VIDEO]`, social post URLs `[TODO_SUBMIT_SOCIAL_POSTS]`.
