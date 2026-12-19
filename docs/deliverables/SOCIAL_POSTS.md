# SOCIAL_POSTS.md — ready-to-post drafts

> Grounded in real artifacts (`runs/night-shift.log`, `.nightwatch/shift-1/`, `.nightwatch/rehearsal/`) and the verified Shift #1 / PR #1 results. Zero hype, zero invented numbers. Remaining submission-only items are marked `[TODO_SUBMIT_*]`.

---

## X / Twitter thread

**Post 1/7**

Overnight we ran an AI maintenance crew — WMD-NS — against a real SonarQube Cloud backlog: the @NLagwal fork of yargs, 12 open issues, zero trust in anything, checkpoints after every single ticket.

It survived being killed twice. Once on purpose. Once not. 🧵

@SonarSource @FutureAGI_ @WeMakeDevs

**Post 2/7**

The setup: Omega orchestrates a 5-node workflow (ingest → plan → execute → verify → report). Each ticket goes to a headless Tirion worker with `--format result-json`, network locked to sonarcloud.io, only SONAR_TOKEN passed through. Model: opencode-go/deepseek-v4.1-flash.

**Post 3/7**

Rehearsal: 10/12 issues patched in ~12 minutes. Two I like:

- S8786 (ReDoS): the super-linear regex split in lib/parse-command.ts became a linear `splitOnWhitespace()` — fuzzed old-vs-new on 200,000 random bracket/angle/whitespace strings: 0 mismatches.
- S6328: `replace(/^[^[\]<>]*/, '$0 ')` → `() => '$0 '` in lib/command.ts. Same output, no fake capture-group reference.

**Post 4/7**

Then the pull-the-plug test: SIGKILL at cycle 11. Restart with `--resume`: checkpoint reloaded, `completedTickets: 10` intact, all finished tickets skipped, and — the part that matters — the original deadline stayed pinned. The crew doesn't earn extra time by crashing.

**Post 5/7**

Tonight it happened for real. 8:05 PM IST, 90 min into the live 6-hour shift: SonarCloud `fetch failed`, machine down. Restart at ~8:51 PM: 6/12 patched tickets were already checkpointed, nothing redone, deadline still 12:35 AM IST.

Final Shift #1: 23 cycles, 12/12 issues handled — 11 real code patches + 1 correctly identified false positive at lib/command.ts:733 (S6328, issue AaKEwihBNHQ0c_YxlYXq, resolved FALSE_POSITIVE via SonarQube API). Diff: 5 files changed, 73 insertions(+), 18 deletions(-).

**Post 6/7**

The Morning Report prints its own failure as a headline — "Run failed at node ingest_backlog: fetch failed" — and reports token usage with pricing marked unpriced, because we don't have a verified cost rate and won't invent one. Honest telemetry or no telemetry.

**Post 7/7**

WMD-NS is MIT-licensed, 40/40 tests passing, policy-bounded (5 files / 200 diff lines max, draft-PR-only, forbidden paths enforced). Draft PR #1 is open at https://github.com/NLagwal/yargs/pull/1 — kept raw as the audit trail. Full quickstart + judge crash-reproduction guide in the repo.

Thanks @SonarSource for the issue data, @FutureAGI_ for Omega, @WeMakeDevs for the Night Shift.

---

## LinkedIn post

**WMD-NS: a crash-tested overnight maintenance runner — WeMakeDevs Night Shift submission**

Most "AI coder" demos show a happy path. We built the opposite: a small harness (TypeScript, Node.js `node:test`, 40/40 tests) that turns a SonarQube Cloud issue backlog into verified patches and keeps working when the machine dies underneath it.

How it works:
• Omega (@FutureAGI_) runs a 5-node workflow — ingest SonarCloud issues, plan, dispatch, verify, morning report — with a checkpoint after every superstep.
• Each ticket goes to a headless Tirion worker: `--format result-json`, network locked to sonarcloud.io, only SONAR_TOKEN passed through. Tirion is dual-use: the same agent built WMD-NS and executes every fix at runtime.
• Every patch is policy-bounded: max 5 files / 200 diff lines, draft-PR-only, forbidden paths enforced.

Real results (no staging):
• Target: an MIT fork of yargs on SonarCloud (project NLagwal_yargs) — 12 open issues, 849 Mocha tests locally.
• Rehearsal: 10/12 issues patched in ~12 minutes. A ReDoS-prone regex split (S8786) became a linear `splitOnWhitespace()`, fuzzed old-vs-new on 200,000 random strings: 0 mismatches. S6328 fixed as `'$0 '` → `() => '$0 '` with identical behavior.
• Then we SIGKILLed it at cycle 11: `--resume` reloaded the checkpoint, kept 10 finished tickets, skipped them all, and pinned the original deadline.
• Then reality copied our test. At 8:05 PM IST, 90 minutes into the live 6-hour shift, SonarCloud fetch failed and the machine went down. We resumed at ~8:51 PM IST: 6/12 patched tickets intact, zero duplicated work, deadline unchanged at 12:35 AM IST. Final: 23 cycles, 12/12 issues handled (11 real patches + 1 correctly identified false positive at lib/command.ts:733, S6328, resolved FALSE_POSITIVE via SonarQube API). Diff: 5 files changed, +73 / -18.

What we won't pretend: token pricing is reported as unpriced because we don't have a verified cost rate. The outer sandbox runs with shell confinement off (the strict mode broke workspace creation — os error 13), the inner container sandbox denies bwrap access to /run/containerd/containerd.sock (yargs tests: 848 passed + 1 skipped in-sandbox vs 849 locally). We document the weak layers instead of hiding them.

The Morning Report prints its own crash as a headline. That's the product.

Thanks to Sonar, Future AGI, and WeMakeDevs for the Night Shift — repo, quickstart, and a judge-friendly pull-the-plug reproduction guide are in the submission.

#WeMakeDevs #NightShift #SonarQube #AIEngineering

---

**Pre-post checklist:** [x] replace `[PENDING_SHIFT_1_FINAL_COUNT]` with verified totals · [x] confirm final shift status (23 cycles, 12/12 handled) · [ ] confirm repo is public · [x] Draft PR #1 open (https://github.com/NLagwal/yargs/pull/1) · [x] PR #1 SonarCloud gate verified OK with LCOV · [ ] tags resolve (@SonarSource, @FutureAGI_, @WeMakeDevs) · [ ] post URL `[TODO_SUBMIT_SOCIAL_POSTS]`
