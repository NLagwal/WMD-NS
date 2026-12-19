# FEEDBACK_NOTES.md — Tirion + Omega feedback form notes

> High-signal notes for the required feedback form, grounded in the exact issues hit during Dec 17–18, 2026. Each item cites where it happened. No opinions padded; every claim traces to a log or source line in this repo. Updated with post-Shift-1 hardening results.

## 1. Outer `LocalSandbox` `confineShell` blocked worker startup

- With the outer sandbox set to `confineShell: "auto"`, the Tirion worker could not start: shell confinement refused creation of `~/.tirion/workspaces/` (**os error 13**, EACCES). The sandboxing of the worker's own workspace directory defeated the worker.
- Workaround: run the outer `LocalSandbox` with `confineShell: "off"` (`src/workers/tirion.ts:67`). The runner works; the strict mode does not.
- Ask: a `confineShell` mode that allows writes under the runner's own workspace root (`~/.tirion/workspaces/`) while still confining shell escape — or a documented, supported escape hatch for self-hosted runners.

## 2. Inner shell sandbox breaks `npm test` in the target repo (containerd/bwrap)

- Running yargs' `npm test` inside the worker's inner shell sandbox fails on **`/run/containerd/containerd.sock`**: `bwrap: Can't mkdir parents for /run/containerd/containerd.sock: Permission denied`.
- Consequence: tests ran either skipped or needed escalated permissions. Observed in-sandbox result for yargs: **848 passed, 1 skipped** vs **849 locally**; at least one ticket (post-resume `S7773` in `lib/usage.ts`) reported "tests/lint: not run — shell was blocked by the sandbox".
- Ask: a documented path for nested sandboxes (outer local runner + inner container/bwrap), or graceful degradation that reports "verification unavailable" instead of silently passing.

## 3. SonarCloud branch-model mismatch: 404 / total=0 on `branch=main`

- The imported project `NLagwal_yargs` records its default branch as **`master`**; the local fork's default is **`main`**.
- Querying `/api/hotspots/search` with `branch=main` returned **HTTP 404**; `/api/issues/search` with `branch=main` returned **total=0** — zero open issues on a branch that visibly has them.
- Both resolved once the run used the branch SonarCloud actually knows (`master` for issue search; the work branch `nightwatch/shift-1` for the shift). Silent `total=0` is the dangerous part: it looks like "no issues" rather than "wrong branch".
- Ask: distinguish "branch not found" (4xx with explicit error) from "branch found, zero issues" in `/api/issues/search`, or echo the effective branch in the response.

## 4. Runner lessons (our bugs, not yours — but framework-relevant)

- **Deferred "planned" tickets can poison checkpoint finished-sets.** A planning phase writes tickets as `planned`; if planned IDs land in the checkpoint's finished list, a later `--resume` skips tickets that were never patched. We now separate "planned" from "patched" state strictly per ticket.
- **One transient `fetch failed` aborts the whole shift loop.** On 2026-12-18T14:35:18Z a single SonarCloud `/api/issues/search` network failure failed `ingest_backlog`, the cycle, and the run (Shift #1, 90 min in). Checkpoint + resume saved the work (6/12 preserved, deadline pinned), but in-cycle network-transient retry would have avoided the stop entirely.
- **Post-Shift-1 status:** WMD-NS now retries transient SonarCloud fetch failures (fetch failed / 5xx / timeout) inside `ingest_backlog` with bounded exponential backoff honoring `AbortSignal` (default 3 retries) and logs `preservedTickets=<N>` on `phase=failed` (commit `ae7c60f`). The underlying ask? A per-node retry policy hook would still generalise this in AgentWorkflowRunner.
- **Self-dogfooding catch:** SonarCloud Automatic Analysis flagged `typescript:S2871` on our own upgrade commit `ae7c60f` (bare `.sort()` in `src/recovery/workspace.ts:131`, issue `AaKO96y2KEsU7_AK3ot5`), flipping the WMD-NS Quality Gate Red (Reliability 4 / D). One-line fix `76865a2` (.sort((a, b) => a.localeCompare(b))); WMD-NS Quality Gate is now OK (Reliability A, Security A, Maintainability A, 0 open issues, 40/40 tests).
- **Quality Gate honesty:** PR #1's first diff-only scan without LCOV failed only `new_coverage=0.0%` despite 0 bugs/vulnerabilities/smells — because no LCOV report was passed. This inspired exact failing `conditions[]` logging and `PASSED`/`FAILED`/`NOT_COMPUTED` recording in WMD-NS, with draft PR blocking on anything but `OK`.

## 5. What worked well

- **Headless Tirion with `--format result-json`** is a clean, parseable worker contract — machine-readable outcomes (`exit_code`, `stop_reason`, final summary) drove every ticket decision. Parsing lives in one place (`src/workers/tirion-parser.ts`) and is covered by tests.
- **`opencode-go/deepseek-v4.1-flash`** held up across ~30 dispatches (rehearsal + shift): real patches, real test runs, honest final_text reports (e.g. correctly closing one ticket as "already fixed" instead of editing around it).
- **Omega `AgentWorkflowRunner` checkpoints** did exactly what the night demanded: after every superstep, per-ticket state persisted. SIGKILL at rehearsal cycle 11 → `completedTickets: 10` preserved; real machine death at 8:05 PM IST → 6/12 preserved, `--resume` skipped all finished tickets and pinned the original deadline.
- **`CommandSubagentRunner`** gave per-ticket isolation with timeout control (`--ticket-timeout 300`) — one slow ticket can't eat the whole shift.
- **Shift #1 completed** 23 cycles, 12/12 issues handled (11 real patches + 1 correctly identified false positive at `lib/command.ts:733`, S6328, resolved `FALSE_POSITIVE` via SonarQube API); Draft PR #1 at https://github.com/NLagwal/yargs/pull/1 verified with LCOV Quality Gate OK (`new_coverage` 97.1%).
- **Secret hygiene:** `secretEnv: ["SONAR_TOKEN"]` + `inheritEnv: false` on the sandbox, plus `scrubSecrets()` redaction in every log line (now also `GITHUB_TOKEN`/`GH_TOKEN` and `$HOME` paths) — no token material in any artifact we scanned.

*Feedback form submission confirmation and links:* `[TODO_SUBMIT_FEEDBACK_FORM]`
