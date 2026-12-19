import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { NightshiftLogger } from "../src/logging/nightshift-log.ts";
import { loadPolicy } from "../src/policy/policy.ts";
import {
  captureWorkspaceBaseline,
  revertTicketChanges,
  inspectTicketChanges,
} from "../src/recovery/workspace.ts";
import {
  describeQualityGateCondition,
  runNightshift,
  summarizeQualityGate,
} from "../src/workflow/nightshift.ts";
import type { SonarClientLike, TirionWorkerFn } from "../src/workflow/nightshift.ts";

const execFileAsync = promisify(execFile);

function makeMockSonarClient(overrides: Partial<SonarClientLike> = {}): SonarClientLike {
  return {
    async fetchOpenIssues() {
      return {
        total: 1,
        issues: [
          {
            key: "ISSUE-1",
            rule: "typescript:S1234",
            severity: "MAJOR",
            component: "NLagwal_WMD-NS:src/app.ts",
            project: "NLagwal_WMD-NS",
            message: "Fix something small in src/app.ts",
            status: "OPEN",
          },
        ],
      };
    },
    async fetchSecurityHotspots() {
      return { paging: { total: 0 }, hotspots: [] };
    },
    ...overrides,
  };
}

function makeCompletedWorker(): TirionWorkerFn {
  return async () => ({
    status: "succeeded",
    exitCode: 0,
    timedOut: false,
    cancelled: false,
    durationMs: 12,
    stdout: "",
    stderr: "",
    parsed: {
      session_id: "sess-1",
      outcome: { status: "completed" },
      exit_code: 0,
      exit_classification: "completed",
      final_text: "done",
      stop_reason: "end_turn",
      tools: [],
      permissions: [],
      usage: {
        turn: {
          input_tokens: 10,
          output_tokens: 5,
          reasoning_output_tokens: 0,
          total_tokens: 15,
        },
      },
      sandbox_degraded: false,
      approval_bypass: false,
    },
    parseError: undefined,
    summary: "ok",
  });
}

async function initGitRepo(dir: string): Promise<void> {
  await execFileAsync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "nightwatch@example.invalid"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "NightWatch Test"], { cwd: dir });
  await writeFile(join(dir, "README.md"), "# test repo\n", "utf8");
  await execFileAsync("git", ["add", "README.md"], { cwd: dir });
  await execFileAsync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
}

test("zero-diff completed worker is classified as no_change in report and checkpoint", async () => {
  const workdir = await mkdtemp(join(tmpdir(), "nightwatch-nodiff-"));
  const policy = await loadPolicy();
  try {
    await initGitRepo(workdir);
    const result = await runNightshift({
      repoRoot: workdir,
      projectKey: "NLagwal_WMD-NS",
      repo: "NLagwal/WMD-NS",
      dryRun: false,
      runsDir: join(workdir, ".nightwatch", "runs"),
      sonarClient: makeMockSonarClient(),
      tirionWorker: makeCompletedWorker(),
      policy,
      ticketTimeoutSec: 300,
    });

    assert.equal(result.status, "succeeded");
    const ticket = result.report.tickets[0];
    assert.ok(ticket);
    assert.equal(ticket.action, "no_change");
    assert.match(ticket.reasons.join(" "), /zero target-repo edits/);
    assert.equal(result.report.summary.no_change, 1);
    assert.equal(result.report.summary.patched, 0);

    const markdown = await readFile(result.reportMarkdownPath, "utf8");
    assert.match(markdown, /- No change: 1/);
    assert.match(markdown, /\| no_change \|/);

    const checkpoint = JSON.parse(await readFile(result.checkpointPath, "utf8")) as {
      ticketStates: Record<string, string>;
      shift?: { outcomes?: Array<{ action?: string }> };
    };
    assert.equal(checkpoint.ticketStates[ticket.ticketId], "no_change");
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});

test("ingest_backlog retries transient fetch failures with exponential backoff", async () => {
  const workdir = await mkdtemp(join(tmpdir(), "nightwatch-retry-"));
  const policy = await loadPolicy();
  const delays: number[] = [];
  let issueCalls = 0;
  try {
    await initGitRepo(workdir);
    const client = makeMockSonarClient({
      async fetchOpenIssues() {
        issueCalls += 1;
        if (issueCalls <= 2) {
          throw new Error("fetch failed");
        }
        return { total: 0, issues: [] };
      },
    });
    const result = await runNightshift({
      repoRoot: workdir,
      projectKey: "NLagwal_WMD-NS",
      repo: "NLagwal/WMD-NS",
      dryRun: true,
      branch: "nightshift/retry-test",
      runsDir: join(workdir, ".nightwatch", "runs"),
      sonarClient: client,
      policy,
      sleep: async (ms: number) => {
        delays.push(ms);
      },
      logPath: join(workdir, "runs", "night-shift.log"),
    });

    assert.equal(result.status, "succeeded");
    assert.equal(issueCalls, 3);
    assert.equal(delays.length, 2);
    assert.ok((delays[1] ?? 0) > (delays[0] ?? 0), "backoff should grow exponentially");
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});

test("ingest_backlog stops retrying when AbortSignal aborts during backoff", async () => {
  const workdir = await mkdtemp(join(tmpdir(), "nightwatch-abort-"));
  const policy = await loadPolicy();
  const controller = new AbortController();
  let issueCalls = 0;
  try {
    await initGitRepo(workdir);
    const client = makeMockSonarClient({
      async fetchOpenIssues() {
        issueCalls += 1;
        throw new Error("fetch failed");
      },
    });
    const pending = runNightshift({
      repoRoot: workdir,
      projectKey: "NLagwal_WMD-NS",
      repo: "NLagwal/WMD-NS",
      dryRun: true,
      runsDir: join(workdir, ".nightwatch", "runs"),
      sonarClient: client,
      policy,
      signal: controller.signal,
      sleep: async () => {
        controller.abort();
      },
      logPath: join(workdir, "runs", "night-shift.log"),
    });
    const result = await pending;

    assert.equal(issueCalls, 1, "abort should stop further retries");
    assert.equal(result.status, "failed");
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});

test("failed phase checkpoint log includes preservedTickets count", async () => {
  const workdir = await mkdtemp(join(tmpdir(), "nightwatch-preserved-"));
  const policy = await loadPolicy();
  try {
    await initGitRepo(workdir);
    const failingVerifierClient = makeMockSonarClient({
      async fetchOpenIssues() {
        return {
          total: 1,
          issues: [
            {
              key: "ISSUE-1",
              rule: "typescript:S1234",
              severity: "MAJOR",
              component: "NLagwal_WMD-NS:src/app.ts",
              project: "NLagwal_WMD-NS",
              message: "Fix something small in src/app.ts",
              status: "OPEN",
            },
          ],
        };
      },
      async fetchSecurityHotspots() {
        throw new Error("simulated failure on second pass");
      },
    });
    const result = await runNightshift({
      repoRoot: workdir,
      projectKey: "NLagwal_WMD-NS",
      repo: "NLagwal/WMD-NS",
      dryRun: false,
      runsDir: join(workdir, ".nightwatch", "runs"),
      sonarClient: failingVerifierClient,
      tirionWorker: makeCompletedWorker(),
      policy,
      ticketTimeoutSec: 300,
    });
    const logContent = await readFile(result.logPath, "utf8");
    assert.match(logContent, /phase=failed/);
    assert.match(logContent, /preservedTickets=\d+/);
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});

test("runner test failure auto-reverts only that ticket's tracked and untracked changes", async () => {
  const workdir = await mkdtemp(join(tmpdir(), "nightwatch-testfail-"));
  const policy = await loadPolicy();
  try {
    await initGitRepo(workdir);
    await writeFile(join(workdir, "src-app.ts"), "export const value = 1;\n", "utf8");
    await execFileAsync("git", ["add", "src-app.ts"], { cwd: workdir });
    await execFileAsync("git", ["commit", "-q", "-m", "add app"], { cwd: workdir });
    await writeFile(join(workdir, ".gitignore"), "node_modules/\n", "utf8");

    const editingWorker: TirionWorkerFn = async () => {
      await writeFile(join(workdir, "src-app.ts"), "export const value = 2;\n", "utf8");
      await writeFile(join(workdir, "created-by-ticket.txt"), "scratch\n", "utf8");
      return makeCompletedWorker()({
        repoRoot: workdir,
        prompt: "",
      });
    };

    const result = await runNightshift({
      repoRoot: workdir,
      projectKey: "NLagwal_WMD-NS",
      repo: "NLagwal/WMD-NS",
      dryRun: false,
      runsDir: join(workdir, ".nightwatch", "runs"),
      sonarClient: makeMockSonarClient(),
      tirionWorker: editingWorker,
      policy,
      ticketTimeoutSec: 300,
      testCmd: "exit 1",
      runTestCommand: async () => ({
        exitCode: 1,
        stdout: "",
        stderr: "simulated test failure",
        timedOut: false,
      }),
    });

    const ticket = result.report.tickets[0];
    assert.ok(ticket);
    assert.equal(ticket.action, "quarantined");
    assert.equal(ticket.testVerification?.status, "failed");
    assert.match(ticket.reasons.join(" "), /test verification failed/);
    assert.equal(await readFile(join(workdir, "src-app.ts"), "utf8"), "export const value = 1;\n");
    await assert.rejects(() => readFile(join(workdir, "created-by-ticket.txt"), "utf8"), /ENOENT/);
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});

test("Quality Gate failing conditions parse exact metric comparisons and block merge on ERROR/NOT_COMPUTED", () => {
  const condition = {
    metric: "new_coverage",
    comparator: "LT",
    errorThreshold: "80",
    actualValue: "0.0",
    status: "ERROR",
  };
  assert.equal(describeQualityGateCondition(condition), "new_coverage 0.0 vs LT 80 ERROR");

  const failed = summarizeQualityGate(
    {
      computed: true,
      status: "ERROR",
      passed: false,
      conditions: [condition],
    },
    1,
  );
  assert.equal(failed.verdict, "FAILED");
  assert.equal(failed.readyForMerge, false);
  assert.deepEqual(failed.failingConditions, ["new_coverage 0.0 vs LT 80 ERROR"]);

  const passed = summarizeQualityGate(
    {
      computed: true,
      status: "OK",
      passed: true,
      conditions: [{ metric: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "95", status: "OK" }],
    },
    1,
  );
  assert.equal(passed.verdict, "PASSED");
  assert.equal(passed.readyForMerge, true);
  assert.equal(passed.failingConditions.length, 0);

  const notComputed = summarizeQualityGate(
    {
      computed: false,
      status: "NOT_COMPUTED",
      passed: false,
      conditions: [],
      reason: "quality gate status missing",
    },
    2,
  );
  assert.equal(notComputed.verdict, "NOT_COMPUTED");
  assert.equal(notComputed.readyForMerge, false);
  assert.match(notComputed.reason ?? "", /missing/);
});

test("NightshiftLogger redacts $HOME paths from log lines", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nightwatch-home-"));
  try {
    const logPath = join(dir, "night-shift.log");
    const logger = new NightshiftLogger(logPath, { homeDirectory: "/home/secretuser" });
    await logger.log("repo at /home/secretuser/Projekt/WMD-NS failed");
    const content = await readFile(logPath, "utf8");
    assert.ok(!content.includes("/home/secretuser"));
    assert.match(content, /\$HOME\/Projekt\/WMD-NS/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resumed shift still runs --open-draft-pr (push, ensure draft PR, Quality Gate)", async () => {
  const workdir = await mkdtemp(join(tmpdir(), "nightwatch-resume-pr-"));
  const policy = await loadPolicy();
  const calls: string[] = [];
  try {
    await initGitRepo(workdir);
    const checkpointPath = join(workdir, ".nightwatch", "runs", "resume.checkpoint.json");
    const ticket = {
      ticketId: "ticket-patched-1",
      issueKey: "ISSUE-1",
      rule: "typescript:S1234",
      filePath: "src/app.ts",
      severity: "MAJOR",
      action: "patched",
      reasons: ["ok"],
    };
    const checkpoint = {
      runId: "nightshift-resume",
      phase: "finished",
      completedNodeIds: ["ingest_backlog", "plan_patch", "execute_fix"],
      nextNodeIds: [],
      ticketStates: { "ticket-patched-1": "patched" },
      shift: {
        cycle: 1,
        deadlineEpochMs: Date.now() + 3_600_000,
        outcomes: [ticket],
      },
    };
    await mkdir(join(workdir, ".nightwatch", "runs"), { recursive: true });
    await writeFile(checkpointPath, `${JSON.stringify(checkpoint)}\n`, "utf8");

    const result = await runNightshift({
      repoRoot: workdir,
      projectKey: "NLagwal_WMD-NS",
      repo: "NLagwal/WMD-NS",
      dryRun: false,
      branch: "nightshift/resume-test",
      runsDir: join(workdir, ".nightwatch", "runs"),
      checkpointPath,
      resume: true,
      openDraftPr: true,
      sonarClient: makeMockSonarClient({
        async fetchQualityGateStatus() {
          calls.push("gate");
          return { computed: true, status: "OK", passed: true, conditions: [] };
        },
      }),
      tirionWorker: makeCompletedWorker(),
      policy,
      pushBranch: async () => {
        calls.push("push");
      },
      ensureDraftPr: async () => {
        calls.push("pr");
        return { url: "https://example.invalid/pr/1", number: 1, created: true, draft: true };
      },
      sleep: async () => {},
      logPath: join(workdir, "runs", "night-shift.log"),
    });

    assert.deepEqual(calls, ["push", "pr", "gate"]);
    assert.equal(result.report.draftPr?.url, "https://example.invalid/pr/1");
    assert.equal(result.report.qualityGate?.verdict, "PASSED");
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});

test("draft PR flow is blocked when shiftBranch equals base or is main/master", async () => {
  const workdir = await mkdtemp(join(tmpdir(), "nightwatch-protected-"));
  const policy = await loadPolicy();
  const calls: string[] = [];
  try {
    await initGitRepo(workdir);
    const checkpointPath = join(workdir, ".nightwatch", "runs", "resume.checkpoint.json");
    const checkpoint = {
      runId: "nightshift-protected",
      phase: "finished",
      completedNodeIds: ["ingest_backlog"],
      nextNodeIds: [],
      ticketStates: { "ticket-patched-1": "patched" },
      shift: {
        cycle: 1,
        deadlineEpochMs: Date.now() + 3_600_000,
        outcomes: [
          {
            ticketId: "ticket-patched-1",
            issueKey: "ISSUE-1",
            rule: "typescript:S1234",
            filePath: "src/app.ts",
            severity: "MAJOR",
            action: "patched",
            reasons: ["ok"],
          },
        ],
      },
    };
    await mkdir(join(workdir, ".nightwatch", "runs"), { recursive: true });
    await writeFile(checkpointPath, `${JSON.stringify(checkpoint)}\n`, "utf8");

    const result = await runNightshift({
      repoRoot: workdir,
      projectKey: "NLagwal_WMD-NS",
      repo: "NLagwal/WMD-NS",
      dryRun: false,
      branch: "main",
      runsDir: join(workdir, ".nightwatch", "runs"),
      checkpointPath,
      resume: true,
      openDraftPr: true,
      sonarClient: makeMockSonarClient({
        async fetchQualityGateStatus() {
          calls.push("gate");
          return { computed: true, status: "OK", passed: true, conditions: [] };
        },
      }),
      tirionWorker: makeCompletedWorker(),
      policy,
      pushBranch: async () => {
        calls.push("push");
      },
      ensureDraftPr: async () => {
        calls.push("pr");
        return { url: "https://example.invalid/pr/2", created: true, draft: true };
      },
      sleep: async () => {},
      logPath: join(workdir, "runs", "night-shift.log"),
    });

    assert.deepEqual(calls, []);
    assert.equal(result.report.draftPr, undefined);
    assert.equal(result.report.qualityGate, undefined);
    const logContent = await readFile(result.logPath, "utf8");
    assert.match(logContent, /draft pr skipped reason=branch main is protected/);
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});

test("push failure skips Quality Gate polling and records NOT_COMPUTED with push reason", async () => {
  const workdir = await mkdtemp(join(tmpdir(), "nightwatch-pushfail-"));
  const policy = await loadPolicy();
  let gateCalls = 0;
  try {
    await initGitRepo(workdir);
    const checkpointPath = join(workdir, ".nightwatch", "runs", "resume.checkpoint.json");
    const checkpoint = {
      runId: "nightshift-pushfail",
      phase: "finished",
      completedNodeIds: ["ingest_backlog"],
      nextNodeIds: [],
      ticketStates: { "ticket-patched-1": "patched" },
      shift: {
        cycle: 1,
        deadlineEpochMs: Date.now() + 3_600_000,
        outcomes: [
          {
            ticketId: "ticket-patched-1",
            issueKey: "ISSUE-1",
            rule: "typescript:S1234",
            filePath: "src/app.ts",
            severity: "MAJOR",
            action: "patched",
            reasons: ["ok"],
          },
        ],
      },
    };
    await mkdir(join(workdir, ".nightwatch", "runs"), { recursive: true });
    await writeFile(checkpointPath, `${JSON.stringify(checkpoint)}\n`, "utf8");

    const result = await runNightshift({
      repoRoot: workdir,
      projectKey: "NLagwal_WMD-NS",
      repo: "NLagwal/WMD-NS",
      dryRun: false,
      branch: "nightshift/pushfail-test",
      runsDir: join(workdir, ".nightwatch", "runs"),
      checkpointPath,
      resume: true,
      openDraftPr: true,
      sonarClient: makeMockSonarClient({
        async fetchQualityGateStatus() {
          gateCalls += 1;
          return { computed: true, status: "OK", passed: true, conditions: [] };
        },
      }),
      tirionWorker: makeCompletedWorker(),
      policy,
      pushBranch: async () => {
        throw new Error("remote rejected push");
      },
      ensureDraftPr: async () => ({ url: "https://example.invalid/pr/3", created: true, draft: true }),
      sleep: async () => {},
      logPath: join(workdir, "runs", "night-shift.log"),
    });

    assert.equal(gateCalls, 0);
    assert.equal(result.report.qualityGate?.verdict, "NOT_COMPUTED");
    assert.match(result.report.qualityGate?.reason ?? "", /branch push failed: remote rejected push/);
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});

test("revert restores a deleted file even when its parent directory was removed", async () => {
  const workdir = await mkdtemp(join(tmpdir(), "nightwatch-restore-"));
  try {
    await initGitRepo(workdir);
    await mkdir(join(workdir, "nested", "dir"), { recursive: true });
    await writeFile(join(workdir, "nested", "dir", "file.txt"), "original\n", "utf8");
    await execFileAsync("git", ["add", "nested/dir/file.txt"], { cwd: workdir });
    await execFileAsync("git", ["commit", "-q", "-m", "add nested file"], { cwd: workdir });

    const baseline = await captureWorkspaceBaseline(workdir);
    // Simulate a worker removing a dirty tracked file and its parent directory.
    await writeFile(join(workdir, "nested", "dir", "file.txt"), "modified\n", "utf8");
    const dirtyBaseline = await captureWorkspaceBaseline(workdir);
    await rm(join(workdir, "nested"), { recursive: true, force: true });
    const changes = await inspectTicketChanges(workdir, dirtyBaseline);
    assert.deepEqual(changes.changedPaths, ["nested/dir/file.txt"]);
    const reverted = await revertTicketChanges(workdir, dirtyBaseline, changes);
    assert.deepEqual(reverted, ["nested/dir/file.txt"]);
    assert.equal(await readFile(join(workdir, "nested", "dir", "file.txt"), "utf8"), "modified\n");
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});
