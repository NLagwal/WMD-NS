# WMD-NS

A zero-trust, crash-tested overnight maintenance runner. It turns a SonarQube Cloud issue backlog into policy-bounded, verified patches — and survives the machine dying under it with checkpoints, `--resume`, and an honest morning report.

Built for **WeMakeDevs Night Shift** (Dec 17–23, 2026). TypeScript, Node.js (`node:test`), Omega Core (`@future-agi/omega-core`), SonarQube Cloud API, and headless Tirion CLI configured with `opencode-go/deepseek-v4.1-flash` (low).

- **Repo:** https://github.com/NLagwal/WMD-NS
- **SonarCloud:** https://sonarcloud.io/project/overview?id=NLagwal_WMD-NS (`NLagwal_WMD-NS` Quality Gate **OK**)
- **Shift #1 Draft PR #1:** https://github.com/NLagwal/yargs/pull/1 (project `NLagwal_yargs`)

## Architecture & Omega agent role flow

```
SonarQube Cloud (issues.search)
        │  real issue keys, rules, severities — fetched fresh each cycle
        ▼
Omega AgentWorkflowRunner (5 nodes, named role handoffs)
  BacklogTriage (ingest_backlog)
        → PolicyPlan (plan_patch)
        → TirionRemediation (execute_fix)
        → GatekeeperVerifier (verify_gate)
        → MorningBriefing (compile_morning_report)
        │
        │  CommandSubagentRunner
        ▼
  headless Tirion worker (per ticket)
    --format result-json
    --allow-network=sonarcloud.io
    --prompt-permission-mode allow-and-record
    only SONAR_TOKEN passed through (secretEnv: ["SONAR_TOKEN"], inheritEnv: false)
        │
        ▼
  Atomic checkpoint (per-ticket state + pinned deadline)
        └─▶ --resume skips finished tickets, keeps the original deadline
```

- **What authorizes a change:** only a real SonarQube Cloud issue, fetched fresh each cycle — never an LLM's opinion of the code.
- **What bounds a change:** a policy engine enforced before and after every patch — max 5 files / 200 diff lines per patch, draft-PR-only, forbidden paths (`auth/`, `.env`, `.github/workflows/`, …).
- **What happens when it dies:** every ticket is checkpointed atomically (per-ticket `patched` / `no_change` state plus shift metadata and deadline). `--resume` reloads the checkpoint, skips finished tickets, and re-pins the original deadline rather than granting a new one.
- **Tirion is dual-use:** the same headless agent that built WMD-NS is the worker that executes every code fix at runtime (`src/config/model.ts`, `OMEGA_MODEL` / `OMEGA_MODEL_BASE_URL`).
- **Log hygiene:** `scrubSecrets()` redacts `SONAR_TOKEN` / `GITHUB_TOKEN` / `GH_TOKEN` values, bearer headers and token query params; `NightshiftLogger` redacts `$HOME` paths before anything hits disk.

## Quickstart

Requires Node.js >= 22 and pnpm.

```bash
git clone https://github.com/NLagwal/WMD-NS.git && cd WMD-NS
pnpm install
pnpm typecheck && pnpm test
```

Configure the environment using `.env.example` (all 8 variables documented there):

| Variable | Required? | Purpose |
| --- | --- | --- |
| `SONAR_TOKEN` | **Yes** — CLI refuses to start without it | SonarCloud API auth for issue queries and Quality Gate checks |
| `SONAR_HOST_URL` | Optional (default `https://sonarcloud.io`) | SonarCloud host |
| `SONAR_PROJECT_KEY` | Optional (default `NLagwal_WMD-NS`) | SonarCloud project key |
| `NIGHTSHIFT_BRANCH` | Optional (default `main`) | Branch used by NightWatch queries / PR flow |
| `OMEGA_MODEL_BASE_URL` | Optional (default `http://localhost:20128/v1`) | Omega model endpoint |
| `OMEGA_MODEL` | Optional (default `opencode-go/deepseek-v4.1-flash`) | Omega model id |
| `GITHUB_TOKEN` | Optional | GitHub token for draft PR creation (scrubbed from logs) |
| `GH_TOKEN` | Optional | Alternative GitHub CLI token name (scrubbed from logs) |

Point it at a local clone of the target repo (e.g. `NLagwal_yargs`), dry-run first (plans all issues, patches nothing), then start a shift:

```bash
pnpm tsx src/cli.ts --dry-run \
  --repo-root ../yargs --project-key NLagwal_yargs \
  --branch nightwatch/shift-1

pnpm tsx src/cli.ts \
  --repo-root ../yargs --project-key NLagwal_yargs \
  --branch nightwatch/shift-1 --shift-hours 6 \
  --ticket-timeout 300 --poll-minutes 15 --tickets-per-cycle 1 --cooldown-sec 90 \
  --test-cmd "npm test" --test-timeout 120 --open-draft-pr --base-branch master

# After any crash — resume; finished tickets are skipped, deadline is pinned
pnpm tsx src/cli.ts --resume --repo-root ../yargs --project-key NLagwal_yargs
```

## CLI flags

Core flags:

| Flag | Meaning |
| --- | --- |
| `--dry-run` | Plan issues without patching |
| `--repo-root <path>` | Local target repo clone (default: cwd) |
| `--project-key <key>` | SonarCloud project key (default: `SONAR_PROJECT_KEY` or `NLagwal_WMD-NS`) |
| `--repo <owner/name>` | GitHub repo slug for the PR flow |
| `--branch <name>` | Work branch (default: `NIGHTSHIFT_BRANCH` or `main`) |
| `--pull-request <n>` | Existing PR to attach the Quality Gate check to |
| `--runs-dir <path>` / `--checkpoint <path>` | Override run artifacts / checkpoint location |
| `--timeout <sec>` / `--ticket-timeout <sec>` | Overall / per-ticket timeout |
| `--shift-hours <h>` | Shift length in hours |
| `--poll-minutes <m>` / `--tickets-per-cycle <n>` / `--cooldown-sec <sec>` | Poll interval, per-cycle ticket budget, cycle cooldown |
| `--log-path <path>` / `--tirion-binary <path>` / `--policy <path>` | Log file, Tirion binary, policy file overrides |

Post-Shift-1 hardening flags:

| Flag | Meaning |
| --- | --- |
| `--test-cmd <cmd>` | Runner-enforced deterministic test command executed after a non-empty edit (e.g. `"npm test"`) |
| `--test-timeout <sec>` | Timeout for `--test-cmd`; on failure/timeout only that ticket's changes are reverted and the ticket quarantined |
| `--open-draft-pr` | Opt-in: push the shift branch, create/reuse a draft PR via `gh`, and poll the post-push SonarCloud Quality Gate loop |
| `--base-branch <name>` | Base branch for the draft PR; protected branches (`main` / `master` / base) are blocked from PR flow |
| `--resume` | Reload the checkpoint, skip finished tickets, keep the original pinned deadline |
| `--shift-hours <h>` | Shift length; on `--resume` the original deadline wins |

Behavior highlights from the upgrades:

- **Zero-diff classification:** a worker that exits `completed` with exit 0 but edits nothing is recorded as `no_change` (not `patched`), so `--resume` does not loop on it.
- **Transient network retry:** `ingest_backlog` retries transient SonarCloud fetch failures (`fetch failed` / 5xx / timeout) with bounded exponential backoff honoring `AbortSignal` (default 3 retries); `phase=failed` logs include `preservedTickets=<N>`.
- **PR Quality Gate honesty:** failing `conditions[]` entries are logged exactly (e.g. `new_coverage=0.0 vs LT 80`); the report records `PASSED` / `FAILED` / `NOT_COMPUTED`, and a PR is never marked ready for merge unless the Quality Gate returns `OK`.

## Verified Shift #1 receipts

- **Run:** 23 cycles, **12/12 issues handled** — 11 real code patches + 1 correctly identified false positive at `lib/command.ts:733` (rule S6328, issue key `AaKEwihBNHQ0c_YxlYXq`, resolved as `FALSE_POSITIVE` via SonarQube API). Diff: **5 files changed, 73 insertions(+), 18 deletions(-)**.
- **Branch & PR:** `nightwatch/shift-1` (base `1c05d04` → head `79e3b36`), Draft PR #1 at https://github.com/NLagwal/yargs/pull/1 — kept raw/unmodified as the honest Shift #1 audit trail.
- **Crash-and-resume proof:** at 8:05 PM IST (14:35:18Z) the network dropped and the machine went down mid-shift. Resumed at ~8:51 PM IST with **6/12 patched tickets** intact in the checkpoint, original deadline pinned to 12:35 AM IST Dec 19 (epoch `1797620718406`), no duplicated work.
- **Telemetry:** **3,007,992 tokens**, unpriced (no dollar cost claimed).
- **PR #1 SonarCloud Quality Gate (`NLagwal_yargs`):** diff-only scan without LCOV (task `AaKOwFtfWjjalCENHQpV`) — 0 bugs, 0 vulnerabilities, 0 code smells, failed only `new_coverage=0.0%`; diff-only scan WITH LCOV (task `AaKO1-hrThlwnxbdS7sA`, 2026-12-19T15:07:24Z) — **OK**, Reliability A, Security A, Maintainability A, `new_coverage` **97.1%** (threshold LT 80), `new_duplicated_lines_density` 0.0%, `new_security_hotspots_reviewed` 100.0%.
- **Post-Shift-1 self-audit:** commit `ae7c60f` (upgrades) was flagged by SonarCloud Automatic Analysis for `typescript:S2871` (bare `.sort()` in `src/recovery/workspace.ts:131`, issue `AaKO96y2KEsU7_AK3ot5`), flipping the WMD-NS Quality Gate red on Reliability (4 / D). Fixed in one line in commit `76865a2` (`.sort((a, b) => a.localeCompare(b))`). Current WMD-NS main (`76865a2`): `pnpm typecheck` pass, `pnpm test` **40/40 pass**, SonarCloud `NLagwal_WMD-NS` Quality Gate **OK**, Reliability A, Security A, Maintainability A, 0 open issues, 0 `TO_REVIEW` hotspots, `new_duplicated_lines_density` **2.9%** (threshold GT 3).

## Links & deliverables

- `docs/deliverables/README_DRAFT.md` — source draft for this README and full quickstart.
- `docs/deliverables/POST_MORTEM_AND_AUDIT.md` — Shift #1 post-mortem and read-only repo audit (AI-tool disclosure, `.env.example`, link checklist).
- `docs/deliverables/DEMO_SCRIPT.md` — 3-minute demo script and judge reproduction walkthrough.
- `docs/deliverables/FEEDBACK_NOTES.md` — Tirion + Omega feedback notes.
- `docs/deliverables/SOCIAL_POSTS.md` — X / LinkedIn posts and pre-post checklist.
- `runs/night-shift.log` — preserved Shift #1 night-shift log (kept unmodified as audit evidence).

Unpublished submission links (demo video, social posts, feedback form) remain tracked as `[TODO_SUBMIT_DEMO_VIDEO]`, `[TODO_SUBMIT_SOCIAL_POSTS]`, `[TODO_SUBMIT_FEEDBACK_FORM]` in `docs/deliverables/POST_MORTEM_AND_AUDIT.md` §2.6.

## Known tradeoffs

- **Outer sandbox:** `confineShell: "off"` around the Tirion worker (`src/workers/tirion.ts`) because `confineShell: "auto"` refused to create `~/.tirion/workspaces/` (os error 13). We rely on the inner container sandbox plus policy limits instead — this is the weakest layer and is stated plainly.
- **Inner sandbox fallback:** yargs' `npm test` inside the worker hit bwrap permissions on `/run/containerd/containerd.sock`; local run 849 tests vs 848 passed + 1 skipped in the sandboxed run. Some tickets needed escalated test permissions.
- **Token telemetry is unpriced:** 3,007,992 tokens reported per ticket and per run, with an empty price column rather than an invented cost rate.
- **Resume hygiene:** deferred `planned` tickets and zero-diff `no_change` outcomes are kept distinct from finished tickets so they cannot poison `--resume` skipping.

AI-tool disclosure: WMD-NS was built with Tirion (primary build tool and runtime patch worker, `opencode-go/deepseek-v4.1-flash` low), Omega (`@future-agi/omega-core` / `omega-sdk` / `omega-memory`) as the workflow engine, and Pi Agent for planning, documentation and deliverable drafting. License: MIT.
