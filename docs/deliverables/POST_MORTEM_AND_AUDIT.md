# POST_MORTEM_AND_AUDIT.md — "What tried to break at 2 AM" + read-only repo audit

> Draft for the Morning Report bonus (AirPods 5). Part 1 carries the verified Shift #1 outcome; Part 2 is the **read-only** scan performed Dec 18, 2026 (~9:20 PM IST, mid-shift), annotated with post-audit resolution status. Nothing outside `docs/deliverables/` was modified.

---

## Part 1 — Post-mortem narrative (draft)

### The night, compressed

WMD-NS was built to be killed. That framing turned out to be the only reason tonight is a story and not a loss.

- **6:35 PM IST (13:05:18Z)** — Shift #1 starts: run `nightshift-1797599118406`, target `NLagwal_yargs`, work branch `nightwatch/shift-1`, 6-hour shift, deadline 12:35 AM IST (epoch 1797620718406).
- **6:35–8:22 PM IST** — Six cycles. By 8:22 PM (14:22:09Z) cycle 6 completes: **6/12 tickets patched** (S2201 `lib/command.ts`; S6328 `lib/command.ts`; S8786 ×3 `lib/parse-command.ts`; S8786 `lib/usage.ts`), every patch inside policy (≤5 files, ≤200 diff lines).
- **8:05 PM IST (14:35:18Z)** — *The unplanned pull-the-plug.* The machine's network drops and the box goes down. The next SonarCloud call — `/api/issues/search` during `ingest_backlog` — dies with `fetch failed`. The shift loop ends `status=failed` and the Morning Report is written with the failure as its headline. Six patched tickets are already in the checkpoint, saved per-ticket the moment each finished.
- **8:50–8:51 PM IST (15:20/15:21Z)** — Resume. `--resume` reloads the checkpoint: `completedTickets=6`, deadline still pinned at 12:35 AM IST — the crew does **not** get a time extension for crashing. The first `starting ticket` line after resume is ticket #7 (`433e2315cae6`, S7773 `lib/usage.ts`), proving the six finished ones were skipped, not redone.
- **~8:52 PM IST** — Ticket #7 finishes in 71.9s. Notable honesty from the worker: it found the fix already present in `lib/usage.ts:541` and closed the ticket without editing, reporting that its own test run was blocked by the inner sandbox (`bwrap: Can't mkdir parents for /run/containerd/containerd.sock: Permission denied`).
- **~9:06 PM IST** — Ticket #8 (`6c51fd32f24e`, S7773 `lib/validation.ts`) patched in 22.9s: `isNaN(num)` → `Number.isNaN(num)`, one line, `npm test` exit 0.
- **9:22 PM IST** — Interim state: **8/12 patched, 4 pending**, cycle 10 idle, ~3.5 h of shift left.
- **12:35 AM IST (Dec 19)** — Shift deadline. Final totals: **23 cycles, 12/12 issues handled** — 11 real code patches + 1 correctly identified false positive at `lib/command.ts:733` (rule S6328, issue key `AaKEwihBNHQ0c_YxlYXq`, resolved as `FALSE_POSITIVE` via SonarQube API). Diff: **5 files changed, 73 insertions(+), 18 deletions(-)**. Branch `nightwatch/shift-1` (base `1c05d04` → head `79e3b36`), Draft PR #1 at https://github.com/NLagwal/yargs/pull/1 — kept raw/unmodified as the honest Shift #1 audit trail.

### What tried to break, in order

1. **The network tried to erase SonarCloud.** A transient `fetch failed` on `ingest_backlog` failed the node, the cycle, and then the whole run. *Mitigation that held:* per-ticket checkpoints written before the failure; `--resume` with deadline pinning. *Post-Shift-1 fix:* `ingest_backlog` now retries transient SonarCloud fetch failures with bounded exponential backoff honoring `AbortSignal` (default 3 retries), and `phase=failed` logs include `preservedTickets=<N>` (commit `ae7c60f`).
2. **The power state tried to erase the process.** Machine shutdown mid-cycle. *Mitigation that held:* the checkpoint file (`shift-1.checkpoint.json`) is the single source of truth — per-ticket `patched` states plus shift metadata — and survived the shutdown untouched.
3. **The sandbox tried to erase verification.** Post-resume, the inner shell sandbox denied bwrap access to `/run/containerd/containerd.sock`, so one ticket's test run couldn't execute; the worker said so explicitly instead of pretending. *Lesson:* "patched" must never silently mean "patched and verified" — the outcome table keeps them separable.
4. **Time pressure tried to make us fudge.** After a 90-minute loss, the tempting fix is a new deadline. `--resume` deliberately re-pins the original one. The deadline is part of the checkpoint, not a CLI afterthought.

### What we'd do differently before Shift #2

- Retry transient network errors per node in `ingest_backlog` (now landed: bounded exponential backoff honoring `AbortSignal`, default 3 retries; `phase=failed` logs include `preservedTickets=<N>`).
- Separate `planned` from `finished` in the checkpoint so deferred planning can never poison resume skipping (now addressed: zero-diff `no_change` classification recorded distinctly; `--resume` skips finished work).
- Add runner-enforced test verification + auto-revert + per-ticket commits (`--test-cmd`, `--test-timeout`), and an opt-in draft PR + post-push Quality Gate loop (`--open-draft-pr`, `--base-branch`) with exact failing `conditions[]` logging and honest `PASSED`/`FAILED`/`NOT_COMPUTED` recording.
- Add `.env.example` and secret/path (`GITHUB_TOKEN`/`GH_TOKEN`, `$HOME`) scrubbing.

### Final verified results (Shift #1 + post-shift)

- **Shift #1:** 23 cycles, 12/12 issues handled — 11 real code patches + 1 correctly identified false positive at `lib/command.ts:733` (S6328, issue `AaKEwihBNHQ0c_YxlYXq`, resolved `FALSE_POSITIVE` via SonarQube API). Diff: 5 files changed, 73 insertions(+), 18 deletions(-). Branch `nightwatch/shift-1` (base `1c05d04` → head `79e3b36`).
- **Draft PR #1:** https://github.com/NLagwal/yargs/pull/1 — kept raw/unmodified as the honest Shift #1 audit trail.
- **PR #1 SonarCloud Quality Gate (`NLagwal_yargs`):**
  - Diff-only scan without LCOV (task `AaKOwFtfWjjalCENHQpV`): 0 bugs, 0 vulnerabilities, 0 code smells (total 0, effortTotal 0, debtTotal 0); failed only `new_coverage=0.0%` because no LCOV report was passed — inspired exact failing `conditions[]` logging in WMD-NS.
  - Diff-only scan WITH LCOV (task `AaKO1-hrThlwnxbdS7sA`, 2026-12-19T15:07:24Z / 8:37 PM IST): Quality Gate **OK**, Reliability A (1), Security A (1), Maintainability A (1), `new_coverage` 97.1% (threshold LT 80), `new_duplicated_lines_density` 0.0% (threshold GT 3), `new_security_hotspots_reviewed` 100.0% (threshold LT 100). Remaining uncovered lines: `lib/parse-command.ts:50` and two `.catch(...)` handlers in `lib/yargs-factory.ts:1325,1338`.
- **Full-shift token telemetry:** 3,007,992 unpriced tokens (no dollar cost claimed).
- **Post-Shift-1 WMD-NS:** commit `ae7c60f` (upgrades) + `76865a2` (fix for `typescript:S2871` on bare `.sort()` in `src/recovery/workspace.ts:131`, issue `AaKO96y2KEsU7_AK3ot5`, self-caught by SonarCloud Automatic Analysis; 1-line `.sort((a, b) => a.localeCompare(b))`).
- **Current WMD-NS main (`76865a2`):** `pnpm typecheck` pass, `pnpm test` 40/40 pass, SonarCloud `NLagwal_WMD-NS` Quality Gate **OK**, Reliability A, Security A, Maintainability A, 0 open issues, 0 `TO_REVIEW` hotspots, `new_duplicated_lines_density` 2.9% (threshold GT 3).

---

## Part 2 — Read-only qualification audit (performed 2026-12-18 ~21:20 IST; post-audit resolution status noted below)

### 2.1 LICENSE — ✅ present

`LICENSE` exists at repo root: MIT License, `Copyright (c) 2026 NLagwal`. Matches the target fork's licensing posture.

### 2.2 README AI-tool disclosure — ⚠️ audit finding at 21:20 IST; draft disclosure ready

At audit time `README.md` was two sentences ending in `*Status: Initial scaffold.*` and contained **no AI tool disclosure**. Draft disclosure (Tirion primary build tool + runtime worker on `opencode-go/deepseek-v4.1-flash` (low), Omega `@future-agi/omega-core`, Pi Agent planning/docs) is in `docs/deliverables/README_DRAFT.md` § "AI tool disclosure". **Owner action remains:** merge/commit the disclosure into root `README.md` before final submission.

### 2.3 Hardcoded `/home/lag/` paths

- Source, tests, and config: **clean** — no matches in `src/`, `tests/`, `tsconfig.json`, `package.json`.
- Runtime artifacts (leak local paths if published as-is):
  - `runs/night-shift.log:31` — `report=/home/lag/Projekt/WMD-NS/.nightwatch/runs/nightshift-1797522362703.morning-report.md`
  - `runs/night-shift.log:186` — `report=/home/lag/Projekt/WMD-NS/.nightwatch/shift-1/nightshift-1797599118406.morning-report.md`
  - `.nightwatch/yargs-dry/night-shift.log:1,8,18,28` — absolute `/home/lag/...` report paths
- **Note:** `.gitignore` covers `.nightwatch/` but **not `runs/`** — if `runs/` is pushed, the absolute paths above go public. Recommend path-scrubbing in the logger or a `.gitignore` entry (owner decision; not changed in this read-only audit).
- **Post-audit mitigation:** `NightshiftLogger` now redacts `$HOME` paths going forward (commit `ae7c60f`), so new log lines substitute `$HOME` for the user's home directory. Existing historical lines in `runs/night-shift.log` were intentionally left untouched to preserve the Shift #1 audit trail and should be handled by the owner if `runs/` is published.

### 2.4 `.env.example` — ✅ resolved (was absent at audit time)

No `.env.example` existed at audit time. It is now committed at repo root (commit `ae7c60f`) documenting all 8 env vars with safe placeholders and comments:

| Variable | Where read | Required? |
| --- | --- | --- |
| `SONAR_TOKEN` | `src/sonar/client.ts:155`, `src/cli.ts:153` | **Yes** (CLI refuses to start without it) |
| `SONAR_HOST_URL` | `src/sonar/client.ts:149` | optional (has default) |
| `SONAR_PROJECT_KEY` | `src/cli.ts:38` | optional (default `NLagwal_WMD-NS`) |
| `NIGHTSHIFT_BRANCH` | `src/cli.ts:41` | optional (default `main`) |
| `OMEGA_MODEL` | `src/config/model.ts:19` | optional (default `opencode-go/deepseek-v4.1-flash`) |
| `OMEGA_MODEL_BASE_URL` | `src/config/model.ts:15` | optional (default `http://localhost:20128/v1`) |
| `GITHUB_TOKEN` / `GH_TOKEN` | `src/workflow/nightshift.ts:794` | optional (read for secret-scrub list) |

### 2.5 Leaked-token scan — ✅ clean (one synthetic false positive)

Pattern scan (`squ_*` SonarCloud tokens, `ghp_*`/`github_pat_*` GitHub tokens, `Bearer <long>` headers, `SONAR_TOKEN=` literals) across `.nightwatch/` and `runs/`: **no real token material found.**

- Only hit: `tests/hardening.test.ts:40` — `const secret = "squ_supersecrettoken12345"` — an obviously synthetic fixture used to assert `scrubSecrets()` redaction. Not a secret.
- Defense in place: `scrubSecrets()` (`src/logging/nightshift-log.ts`) redacts `SONAR_TOKEN`/`GITHUB_TOKEN`/`GH_TOKEN` assignments (all three now passed in `src/cli.ts` `scrubSecrets` calls, matching `src/workflow/nightshift.ts`), bearer headers, and `?token=`/`?key=`/`?secret=` query params, and the logger applies it to every line; `$HOME` paths are also scrubbed; the sandbox passes only `secretEnv: ["SONAR_TOKEN"]` with `inheritEnv: false` (`src/workers/tirion.ts:63-66`).

### 2.6 Manual checklist (owner actions — cannot be done from this session)

- [ ] ⭐ Star the Omega repo on GitHub.
- [ ] Submit the required Tirion + Omega feedback form (content ready in `docs/deliverables/FEEDBACK_NOTES.md`); record confirmation `[TODO_SUBMIT_FEEDBACK_FORM]`.
- [ ] Confirm the WMD-NS repo is public before the deadline (and decide `runs/` path-scrub vs gitignore, §2.3).
- [x] SonarCloud Quality Gate verified on `nightwatch/shift-1` / PR #1 (`NLagwal_yargs`): diff-only scan with LCOV (task `AaKO1-hrThlwnxbdS7sA`) returned **OK** — Reliability A, Security A, Maintainability A, `new_coverage` 97.1% (threshold LT 80), `new_duplicated_lines_density` 0.0%, `new_security_hotspots_reviewed` 100.0%; uncovered lines remain at `lib/parse-command.ts:50` and two `.catch(...)` handlers in `lib/yargs-factory.ts:1325,1338`.
- [x] `.env.example` committed (§2.4). AI-tool disclosure draft is in `docs/deliverables/README_DRAFT.md` — owner still needs to merge it into root `README.md` (§2.2).
- [x] Shift #1 final totals recorded: 23 cycles, 12/12 handled (11 patches + 1 false positive), diff 5 files +73/-18; Draft PR #1 at https://github.com/NLagwal/yargs/pull/1; tokens 3,007,992 unpriced.
- [ ] Confirm WMD-NS repo public and submit `[TODO_SUBMIT_DEMO_VIDEO]`, `[TODO_SUBMIT_SOCIAL_POSTS]`, `[TODO_SUBMIT_FEEDBACK_FORM]` links.
- [ ] Remaining owner-only action: move the AI-tool disclosure from `docs/deliverables/README_DRAFT.md` into root `README.md` (§2.2).
