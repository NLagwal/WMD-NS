# WMD-NS — README draft

> Draft for the WeMakeDevs Night Shift hackathon submission (deadline: Wed, Dec 23, 2026, 11:59 PM IST). Grounded in the real repo state as of Dec 19, 2026.

## WMD-NS

**A zero-trust, crash-tested overnight maintenance runner.** Not "an AI coder" — a small harness that turns a SonarQube Cloud issue backlog into verified patches, survives the machine dying under it, and tells the truth in its morning report.

Built for WeMakeDevs Night Shift (Dec 17–23, 2026). TypeScript, Node.js (`node:test`), Omega Core (`@future-agi/omega-core`), SonarQube Cloud API, and headless Tirion CLI configured with `opencode-go/deepseek-v4.1-flash` (low).

### Why this exists

An autonomous agent that can edit code should be judged on three questions:

1. **What authorizes a change?** Only a real SonarQube Cloud issue, fetched fresh each cycle — never an LLM's own opinion of your code.
2. **What bounds a change?** A policy engine: max 5 files / 200 diff lines per patch, draft-PR-only, forbidden paths (`auth/`, `.env`, `.github/workflows/`, …). Enforced before and after every patch.
3. **What happens when it dies?** Everything is checkpointed per ticket. `--resume` reloads, skips finished tickets, and keeps the original deadline. We killed it on purpose; then tonight the network and the machine killed it for real, and it came back with 6/12 patched tickets intact.

### Architecture

```
SonarQube Cloud (issues.search)
        │  real issue keys, rules, severities
        ▼
Omega AgentWorkflowRunner (5 nodes, Omega role handoffs)
  BacklogTriage (ingest_backlog) → PolicyPlan (plan_patch) → TirionRemediation (execute_fix)
        → GatekeeperVerifier (verify_gate) → MorningBriefing (compile_morning_report)
        │                                   │
        │                    CommandSubagentRunner
        │                                   ▼
        │                    headless Tirion worker (per ticket)
        │                      --format result-json
        │                      --allow-network=sonarcloud.io
        │                      --prompt-permission-mode allow-and-record
        │                      only SONAR_TOKEN passed through
        ▼
Checkpoint (per-ticket state + deadline) ──▶ --resume skips finished tickets
```

- **Omega** (`@future-agi/omega-core`) owns the workflow: AgentWorkflowRunner checkpoints after every superstep, and CommandSubagentRunner runs each ticket as a sandboxed subagent. Named role handoffs: `BacklogTriage` → `PolicyPlan` → `TirionRemediation` → `GatekeeperVerifier` → `MorningBriefing`.
- **Tirion is dual-use:** the same headless agent that **built WMD-NS** is the **worker that executes every code fix at runtime**, driven via `--format result-json` on `opencode-go/deepseek-v4.1-flash` (low). Configured in `src/config/model.ts` (`OMEGA_MODEL` / `OMEGA_MODEL_BASE_URL`).
- **SonarQube Cloud** is the source of truth: project `NLagwal_yargs` (an ~5.2 MB MIT fork of `yargs`, default branch `master`), 12 open issues at shift start (4 bugs, 0 vulnerabilities, 8 code smells).
- **The target repo** runs its own tests inside the worker (`npm test` in yargs: 849 Mocha tests locally; 848 passed + 1 skipped in the sandboxed worker run).
- **Logs scrub secrets**: `scrubSecrets()` redacts `SONAR_TOKEN`/`GITHUB_TOKEN`/`GH_TOKEN` values and bearer headers, and `NightshiftLogger` redacts `$HOME` paths before anything hits disk.

### Clean-clone quickstart

```bash
# 1. Clone and install
git clone <WMD-NS-repo-url> && cd wmd-ns
pnpm install
pnpm typecheck
pnpm test                      # node --test

# 2. Configure (.env.example documents all 8 env vars)
export SONAR_TOKEN="..."       # required; the CLI refuses to start without it
export SONAR_PROJECT_KEY="NLagwal_yargs"   # optional, has a default
export NIGHTSHIFT_BRANCH="nightwatch/shift-1"

# 3. Point it at a local clone of the target repo
git clone https://github.com/NLagwal/yargs && cd yargs
git checkout nightwatch/shift-1    # the work branch used in Shift #1

# 4. Dry-run first: plans all 12 tickets, patches nothing
cd ../wmd-ns
pnpm tsx src/cli.ts --dry-run \
  --repo-root ../yargs --project-key NLagwal_yargs \
  --branch nightwatch/shift-1

# 5. Real 6-hour shift (optional: runner-enforced tests + per-ticket commits + draft PR)
pnpm tsx src/cli.ts \
  --repo-root ../yargs --project-key NLagwal_yargs \
  --branch nightwatch/shift-1 --shift-hours 6 \
  --ticket-timeout 300 --poll-minutes 15 --tickets-per-cycle 1 --cooldown-sec 90 \
  --test-cmd "npm test" --test-timeout 120 --open-draft-pr --base-branch master

# 6. After any crash — resume; finished tickets are skipped, deadline is pinned
pnpm tsx src/cli.ts --resume --repo-root ../yargs --project-key NLagwal_yargs
```

### Judge pull-the-plug reproduction guide

Two ways to reproduce what the demo shows:

**A. The recorded kill (rehearsal, Dec 18).** The rehearsal ran 10/12 issues in ~12 minutes, then the process was SIGKILLed at cycle 11. Artifacts to inspect:
- `.nightwatch/rehearsal/rehearsal.checkpoint.json` — `completedTickets: 10` preserved through the kill.
- `.nightwatch/rehearsal/night-shift.log` — `resume loaded checkpoint deadlineRemainingMs=14458 cycle=11 completedTickets=10` and the resumed run re-anchored to the original deadline.

**B. Do it yourself (any target repo):**
1. Start a shift as in step 5 above, let it patch at least one ticket (watch for `checkpoint ticket=… action=patched saved=true`).
2. `kill -9 <pid>` mid-cycle.
3. Re-run with `--resume`. Observe in the log: `resume loaded checkpoint … completedTickets=N`, then the next `starting ticket` line is ticket **N+1** — finished work is skipped, not redone — and `deadlineEpochMs` in the checkpoint file is unchanged.

**C. Shift #1's real interruption.** At 8:05 PM IST (2026-12-18T14:35:18Z), 90 minutes in, a transient network interruption (`SonarQube request failed for /api/issues/search: fetch failed`) and the machine went down. Resumed at ~8:51 PM IST with `completedTickets=6` intact, deadline still pinned to 12:35 AM IST Dec 19 (epoch 1797620718406), and no duplicated work. Final Shift #1 outcome: **23 cycles, 12/12 issues handled** (11 real code patches + 1 correctly identified false positive at `lib/command.ts:733`, rule S6328, issue key `AaKEwihBNHQ0c_YxlYXq`, resolved as `FALSE_POSITIVE` via SonarQube API). Diff: **5 files changed, 73 insertions(+), 18 deletions(-)**.

### Post-Shift-1 hardening upgrades (pushed to `NLagwal/WMD-NS` main)

After Shift #1, WMD-NS received a set of upgrades that close the gaps the live shift exposed:

- **Zero-diff outcome classification** — a worker that finishes `completed` with exit 0 but makes zero target-repo edits is classified as `no_change` (not `patched`), recorded in checkpoints so `--resume` does not loop on it, and shown separately in the Morning Report summary and table.
- **Transient network retry/backoff** — `ingest_backlog` retries transient SonarCloud fetch failures (fetch failed / 5xx / timeout) with bounded exponential backoff honoring `AbortSignal` (default 3 retries); `phase=failed` logs include `preservedTickets=<N>`. This directly addresses the 8:05 PM interruption.
- **Runner-enforced deterministic test verification** — optional `--test-cmd` / `--test-timeout`; after a non-empty edit Node executes the target repo's tests. On failure/timeout, only that ticket's changes are reverted (tracked + untracked, including base64 backup/restore and worker-commit detection via `headSha`), the ticket is quarantined, and the shift keeps moving. On pass, a per-ticket git commit is created so `gitDiffStat` measures only the current ticket.
- **"Best" integration tier PR + post-push SonarCloud Quality Gate loop** — opt-in `--open-draft-pr` (with `--base-branch`) pushes the shift branch, creates/reuses a draft PR via `gh`, and polls `fetchQualityGateStatus` including after `--resume`. Protected branches (`main`/`master`/base) are blocked from PR flow; push failures record `NOT_COMPUTED` and skip polling. Failing `conditions[]` entries are logged exactly (e.g. `new_coverage=0.0 vs LT 80`), and the report records `PASSED`/`FAILED`/`NOT_COMPUTED` honestly. A PR is never marked ready for merge unless the Quality Gate returns `OK`. Linux test runs use detached process groups so timed-out commands don't leave orphans.
- **Explicit Omega role handoffs** — named stages `BacklogTriage` → `PolicyPlan` → `TirionRemediation` → `GatekeeperVerifier` → `MorningBriefing` with typed payloads, without breaking existing checkpoint node names or `--resume` compatibility.
- **Audit & secret/path hygiene** — `.env.example` documents all 8 env vars; `GITHUB_TOKEN`/`GH_TOKEN` are scrubbed alongside `SONAR_TOKEN`; `NightshiftLogger` redacts `$HOME` paths.

### Honest engineering tradeoffs

- **Outer sandbox: `confineShell: "off"`.** The outer `LocalSandbox` around the Tirion worker runs with shell confinement disabled (`src/workers/tirion.ts`). With `confineShell: "auto"` the sandbox refused to create `~/.tirion/workspaces/` (os error 13) — the worker could not start at all. We chose runner-up over runner-doesn't-run, and rely on the inner container sandbox plus policy limits instead. This is the weakest layer in the stack and we say so.
- **Inner sandbox fallback.** Inside the worker, yargs' `npm test` runs under a shell sandbox that fails on `/run/containerd/containerd.sock` / bwrap permissions (`bwrap: Can't mkdir parents for /run/containerd/containerd.sock: Permission denied`). Result: 848 passed + 1 skipped in the sandboxed run vs 849 locally, and some tickets required escalated test permissions. The fallback is functional but not airtight.
- **Unpriced token telemetry.** Token usage is reported per ticket and per run — Shift #1 totaled **3,007,992 tokens** (unpriced) — but pricing is marked **unpriced** because we don't have a verified cost rate. We would rather show an empty price column than a made-up one.
- **Deferred "planned" tickets can poison checkpoints.** A dry-run/planning phase writes tickets as `planned`; if those IDs end up in the checkpoint's finished set, a later resume skips work that never happened. Known runner lesson, documented in FEEDBACK_NOTES.
- **Transient fetch failures abort the shift loop.** A single `fetch failed` from SonarCloud during `ingest_backlog` fails the cycle and ends the run (that is exactly how Shift #1 "ended" at 8:05 PM). **Post-Shift-1 fix:** in-cycle `ingest_backlog` retry now handles fetch/5xx/timeout blips with bounded exponential backoff (`AbortSignal`-aware, default 3 retries), and `phase=failed` logs report `preservedTickets=<N>`.
- **The self-dogfooding catch.** On the upgrade commit `ae7c60f`, SonarCloud Automatic Analysis flagged `typescript:S2871` (bare `.sort()` in `src/recovery/workspace.ts:131`, issue key `AaKO96y2KEsU7_AK3ot5`), flipping the WMD-NS Quality Gate Red on Reliability Rating (4 / D). Fixed in one line in commit `76865a2` (`.sort((a, b) => a.localeCompare(b))`). Current WMD-NS main (`76865a2`): `pnpm typecheck` pass, `pnpm test` 40/40 pass, SonarCloud `NLagwal_WMD-NS` Quality Gate **OK**, Reliability A, Security A, Maintainability A, 0 open issues, 0 `TO_REVIEW` hotspots, `new_duplicated_lines_density` 2.9% (threshold GT 3).

### Shift #1 outcome (verified)

- **Branch & PR:** `nightwatch/shift-1` (base `1c05d04` → head `79e3b36`), Draft PR #1 at https://github.com/NLagwal/yargs/pull/1 — kept raw and unmodified as the honest Shift #1 audit trail.
- **Outcomes:** 23 cycles, 12/12 issues handled — 11 real code patches + 1 correctly identified false positive at `lib/command.ts:733` (rule S6328, issue key `AaKEwihBNHQ0c_YxlYXq`, resolved as `FALSE_POSITIVE` via SonarQube API). Diff: 5 files changed, 73 insertions(+), 18 deletions(-).
- **Crash-and-resume proof:** survived a real 8:05 PM IST interruption at 6/12 with atomic checkpoints intact, resumed cleanly, finished all remaining tickets without duplicating work.
- **Telemetry:** 3,007,992 unpriced tokens (no dollar cost claimed).

### PR #1 SonarCloud Quality Gate verification (`NLagwal_yargs`)

- **First diff-only scan without LCOV** (task `AaKOwFtfWjjalCENHQpV`): 0 bugs, 0 vulnerabilities, 0 code smells (total: 0, effortTotal: 0, debtTotal: 0). It failed only `new_coverage=0.0%` because no LCOV report was passed — this directly inspired logging exact failing `conditions[]` in WMD-NS.
- **Diff-only scan WITH LCOV** (task `AaKO1-hrThlwnxbdS7sA`, 2026-12-19T15:07:24Z / 8:37 PM IST): Quality Gate **OK** — Reliability A (1), Security A (1), Maintainability A (1), `new_coverage` 97.1% (threshold LT 80), `new_duplicated_lines_density` 0.0% (threshold GT 3), `new_security_hotspots_reviewed` 100.0% (threshold LT 100). Remaining uncovered lines: `lib/parse-command.ts:50` and two `.catch(...)` handlers in `lib/yargs-factory.ts:1325,1338`.

### AI tool disclosure

WMD-NS was built with AI tools, and we disclose exactly how:

- **Tirion** — primary build tool. It built this repository (scaffold, workflow, recovery, policy, tests) and also serves as the runtime patch worker. Headless, `opencode-go/deepseek-v4.1-flash` (low).
- **Omega** (`@future-agi/omega-core` / `omega-sdk` / `omega-memory`) — the workflow engine that orchestrates dispatch, checkpointing and subagent execution.
- **Pi Agent** — used for planning, documentation and deliverable drafting.
- No hidden models: every model call in the run path goes through the one configured provider/model; token usage is logged per run.

### Status

- WMD-NS main (`76865a2`): `pnpm typecheck` pass, `pnpm test` 40/40 pass, SonarCloud Quality Gate OK (Reliability A, Security A, Maintainability A, 0 open issues).
- Shift #1: 23 cycles, 12/12 issues handled (11 patches + 1 false positive), diff 5 files / +73 / -18, Draft PR #1 open at https://github.com/NLagwal/yargs/pull/1.
- PR #1 Quality Gate: OK with LCOV on diff-only scan (task `AaKO1-hrThlwnxbdS7sA`), `new_coverage` 97.1%.
- Token telemetry: 3,007,992 tokens, unpriced.
- License: MIT. AI disclosure: above. Known gaps: listed honestly.
