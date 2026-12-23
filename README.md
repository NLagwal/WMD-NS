# WMD-NS

An overnight maintenance runner for SonarQube Cloud backlogs. Each cycle pulls real issues from SonarQube Cloud, a policy engine limits what may be patched, and a headless Tirion worker writes and verifies the fix. If the machine dies mid-shift, `--resume` reloads the checkpoint, skips finished tickets, and keeps the original deadline.

Built for **WeMakeDevs Night Shift** (Dec 17–23, 2026) with TypeScript, Node.js (`node:test`), Omega Core (`@future-agi/omega-core`), the SonarQube Cloud API, and the headless Tirion CLI on `opencode-go/deepseek-v4.1-flash` (low).

- Repo: https://github.com/NLagwal/WMD-NS
- SonarCloud: https://sonarcloud.io/project/overview?id=NLagwal_WMD-NS (`NLagwal_WMD-NS` Quality Gate **OK**)
- Shift #1 Draft PR #1: https://github.com/NLagwal/yargs/pull/1 (project `NLagwal_yargs`)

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

Only a real SonarQube Cloud issue authorizes a change. Issues are fetched fresh each cycle, so the work queue never comes from the model's own opinion of the code.

A policy engine runs before and after every patch: at most 5 files and 200 diff lines per patch, draft PRs only, and forbidden paths (`auth/`, `.env`, `.github/workflows/`, …).

Each ticket is checkpointed atomically with its `patched` / `no_change` state, plus shift metadata and the deadline. `--resume` reloads that checkpoint, skips finished tickets, and keeps the original deadline instead of granting a new one.

Tirion plays both roles here: the headless agent that built WMD-NS is also the worker that applies every fix at runtime (`src/config/model.ts`, `OMEGA_MODEL` / `OMEGA_MODEL_BASE_URL`).

For logs, `scrubSecrets()` redacts `SONAR_TOKEN`, `GITHUB_TOKEN` and `GH_TOKEN` values, bearer headers and token query params. `NightshiftLogger` also redacts `$HOME` paths before anything hits disk.

## Quickstart

Requires Node.js >= 22 and pnpm.

```bash
git clone https://github.com/NLagwal/WMD-NS.git && cd WMD-NS
pnpm install
pnpm typecheck && pnpm test
```

The environment comes from the variables documented in `.env.example` (8 in total):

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

Point the CLI at a local clone of the target repo (for example `NLagwal_yargs`). A dry run plans every issue without patching; then start a shift:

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

What changed after Shift #1:

- A worker that exits `completed` with exit 0 but edits nothing is recorded as `no_change` (not `patched`), so `--resume` does not loop on it.
- `ingest_backlog` retries transient SonarCloud fetch failures (`fetch failed` / 5xx / timeout) with bounded exponential backoff honoring `AbortSignal` (default 3 retries). `phase=failed` logs include `preservedTickets=<N>`.
- Failing `conditions[]` entries are logged exactly (e.g. `new_coverage=0.0 vs LT 80`), and the report records `PASSED` / `FAILED` / `NOT_COMPUTED`. A PR is never marked ready for merge unless the Quality Gate returns `OK`.

## Verified Shift #1 results

Shift #1 ran 23 cycles and handled all 12 issues: 11 real code patches and one false positive at `lib/command.ts:733` (rule S6328, issue key `AaKEwihBNHQ0c_YxlYXq`), resolved as `FALSE_POSITIVE` through the SonarQube API. Total diff: 5 files changed, 73 insertions(+), 18 deletions(-).

The work sits on branch `nightwatch/shift-1` (base `1c05d04`, head `79e3b36`). Draft PR #1 at https://github.com/NLagwal/yargs/pull/1 is left unmodified as the Shift #1 audit trail.

Crash and resume: the network dropped at 8:05 PM IST (14:35:18Z) and the machine went down mid-shift. The run resumed around 8:51 PM IST with 6 of 12 patched tickets intact in the checkpoint. The original deadline stayed pinned to 12:35 AM IST on Dec 19 (epoch `1797620718406`) and no work was duplicated.

Token telemetry: 3,007,992 tokens, recorded without a price because no verified cost rate exists.

PR #1 SonarCloud Quality Gate (`NLagwal_yargs`): the first diff-only scan without LCOV (task `AaKOwFtfWjjalCENHQpV`) reported 0 bugs, 0 vulnerabilities and 0 code smells, and failed only `new_coverage=0.0%`. With LCOV (task `AaKO1-hrThlwnxbdS7sA`, 2026-12-19T15:07:24Z) it passed: Reliability A, Security A, Maintainability A, `new_coverage` 97.1% (threshold LT 80), `new_duplicated_lines_density` 0.0% and `new_security_hotspots_reviewed` 100.0%.

Self-audit after Shift #1: SonarCloud Automatic Analysis flagged commit `ae7c60f` (the upgrades) for `typescript:S2871`, a bare `.sort()` in `src/recovery/workspace.ts:131` (issue `AaKO96y2KEsU7_AK3ot5`). That turned the WMD-NS Quality Gate red on Reliability (4 / D). Commit `76865a2` fixed it in one line with `.sort((a, b) => a.localeCompare(b))`. On WMD-NS main at `76865a2`, `pnpm typecheck` passes, `pnpm test` reports 40/40 pass, and the `NLagwal_WMD-NS` Quality Gate is OK with Reliability A, Security A, Maintainability A, 0 open issues, 0 `TO_REVIEW` hotspots and `new_duplicated_lines_density` 2.9% (threshold GT 3).

## Links & deliverables

- `docs/deliverables/README_DRAFT.md`: source draft for this README and the full quickstart.
- `docs/deliverables/POST_MORTEM_AND_AUDIT.md`: Shift #1 post-mortem and read-only repo audit (AI-tool disclosure, `.env.example`, link checklist).
- `docs/deliverables/DEMO_SCRIPT.md`: 3-minute demo script and judge reproduction walkthrough.
- `docs/deliverables/FEEDBACK_NOTES.md`: Tirion and Omega feedback notes.
- `docs/deliverables/SOCIAL_POSTS.md`: X and LinkedIn posts, plus the pre-post checklist.
- `runs/night-shift.log`: preserved Shift #1 log (unmodified, audit evidence).

Still open: the demo video, social posts and feedback form, tracked as `[TODO_SUBMIT_DEMO_VIDEO]`, `[TODO_SUBMIT_SOCIAL_POSTS]` and `[TODO_SUBMIT_FEEDBACK_FORM]` in `docs/deliverables/POST_MORTEM_AND_AUDIT.md` §2.6.

## Known tradeoffs

- Outer sandbox: `confineShell: "off"` wraps the Tirion worker (`src/workers/tirion.ts`) because `confineShell: "auto"` could not create `~/.tirion/workspaces/` (os error 13). The inner container sandbox and the policy limits still apply; this is the weakest layer of the setup.
- Inner sandbox fallback: yargs' `npm test` inside the worker hit bwrap permissions on `/run/containerd/containerd.sock`. A local run executes 849 tests; the sandboxed run had 848 passed and 1 skipped. Some tickets needed escalated test permissions.
- Token telemetry is unpriced: 3,007,992 tokens are reported per ticket and per run, and the price column stays empty instead of carrying an invented rate.
- Resume hygiene: deferred `planned` tickets and zero-diff `no_change` outcomes stay distinct from finished tickets, so they cannot break `--resume` skipping.

AI-tool disclosure: WMD-NS was built with Tirion (primary build tool and runtime patch worker, `opencode-go/deepseek-v4.1-flash` low), Omega (`@future-agi/omega-core` / `omega-sdk` / `omega-memory`) as the workflow engine, and Pi Agent for planning, documentation and draft deliverables. License: MIT.
