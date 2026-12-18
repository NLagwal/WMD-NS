import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { NightshiftLogger, scrubSecrets } from "../src/logging/nightshift-log.ts";
import { loadPolicy } from "../src/policy/policy.ts";
import { runNightshift } from "../src/workflow/nightshift.ts";
import type { SonarClientLike, TirionWorkerFn } from "../src/workflow/nightshift.ts";

const execFileAsync = promisify(execFile);

function makeMockSonarClient(): SonarClientLike {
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
  };
}

test("scrubSecrets redacts tokens and bearer headers and NightshiftLogger writes timestamped lines", async () => {
  const secret = "squ_supersecrettoken12345";
  const scrubbed = scrubSecrets(
    `Authorization: Bearer abc.def.ghi SONAR_TOKEN=${secret} token=${secret}`,
    [secret],
  );
  assert.ok(!scrubbed.includes(secret));
  assert.match(scrubbed, /\[REDACTED\]/);

  const dir = await mkdtemp(join(tmpdir(), "nightwatch-log-"));
  try {
    const logPath = join(dir, "runs", "night-shift.log");
    const logger = new NightshiftLogger(logPath, { secrets: [secret] });
    await logger.log(`started with SONAR_TOKEN=${secret} and Bearer xyz`);

    const content = await readFile(logPath, "utf8");
    assert.match(content, /^\d{4}-\d{2}-\d{2}T[0-9:.]+Z started with/);
    assert.ok(!content.includes(secret));
    assert.ok(!content.includes("Bearer xyz"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runNightshift writes timestamped scrubbed log and rejects non-positive ticket timeout", async () => {
  const workdir = await mkdtemp(join(tmpdir(), "nightwatch-hardening-"));
  const policy = await loadPolicy();
  try {
    await assert.rejects(
      () =>
        runNightshift({
          repoRoot: workdir,
          projectKey: "NLagwal_WMD-NS",
          repo: "NLagwal/WMD-NS",
          dryRun: true,
          runsDir: join(workdir, ".nightwatch", "runs"),
          sonarClient: makeMockSonarClient(),
          policy,
          ticketTimeoutSec: 0,
        }),
      /Invalid ticket timeout/,
    );

    const result = await runNightshift({
      repoRoot: workdir,
      projectKey: "NLagwal_WMD-NS",
      repo: "NLagwal/WMD-NS",
      dryRun: true,
      runsDir: join(workdir, ".nightwatch", "runs"),
      sonarClient: makeMockSonarClient(),
      policy,
      ticketTimeoutSec: 300,
    });

    assert.equal(result.logPath, join(workdir, "runs", "night-shift.log"));
    const logContent = await readFile(result.logPath, "utf8");
    assert.match(logContent, /^\d{4}-\d{2}-\d{2}T[0-9:.]+Z run /);
    assert.match(logContent, /completed status=succeeded/);
    assert.equal(result.report.telemetry.pricing, "unpriced");
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});

test("failed run writes failure banner in Morning Report and CLI exits non-zero with failedNodeId", async () => {
  const workdir = await mkdtemp(join(tmpdir(), "nightwatch-fail-"));
  const policy = await loadPolicy();
  try {
    const failingWorker: TirionWorkerFn = async () => {
      throw new Error("simulated worker explosion");
    };
    const result = await runNightshift({
      repoRoot: workdir,
      projectKey: "NLagwal_WMD-NS",
      repo: "NLagwal/WMD-NS",
      dryRun: false,
      runsDir: join(workdir, ".nightwatch", "runs"),
      sonarClient: makeMockSonarClient(),
      tirionWorker: failingWorker,
      policy,
      ticketTimeoutSec: 300,
    });

    assert.equal(result.status, "failed");
    assert.ok(result.failure, "failure details should be recorded");
    assert.equal(result.failure.failedNodeId, "execute_fix");
    assert.match(result.failure.errorMessage, /simulated worker explosion/);
    assert.ok(result.report.failure);
    assert.equal(result.report.failure.failedNodeId, "execute_fix");

    const markdown = await readFile(result.reportMarkdownPath, "utf8");
    assert.match(markdown, /## Run Failure/);
    assert.match(markdown, /Run failed at node `execute_fix`/);
    assert.match(markdown, /simulated worker explosion/);
    assert.ok(!markdown.includes("_No issues or hotspots found._"));
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});

test("patched ticket records estimated vs actual diff stats and unpriced token telemetry", async () => {
  const workdir = await mkdtemp(join(tmpdir(), "nightwatch-telemetry-"));
  const policy = await loadPolicy();
  try {
    const okWorker: TirionWorkerFn = async () => ({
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
        final_text: "patched",
        stop_reason: "end_turn",
        tools: [],
        permissions: [],
        usage: {
          turn: {
            input_tokens: 100,
            output_tokens: 50,
            reasoning_output_tokens: 25,
            total_tokens: 175,
          },
        },
        sandbox_degraded: false,
        approval_bypass: false,
      },
      parseError: undefined,
      summary: "ok",
    });

    const result = await runNightshift({
      repoRoot: workdir,
      projectKey: "NLagwal_WMD-NS",
      repo: "NLagwal/WMD-NS",
      dryRun: false,
      runsDir: join(workdir, ".nightwatch", "runs"),
      sonarClient: makeMockSonarClient(),
      tirionWorker: okWorker,
      policy,
      ticketTimeoutSec: 300,
      gitDiffStat: async () => ({ files: 1, diffLines: 12 }),
    });

    assert.equal(result.status, "succeeded");
    const ticket = result.report.tickets[0];
    assert.ok(ticket);
    assert.equal(ticket.action, "patched");
    assert.deepEqual(ticket.diffStats, {
      estimated: { files: 1, diffLines: 50 },
      actual: { files: 1, diffLines: 12 },
    });
    assert.equal(ticket.tokenTelemetry?.source, "reported");
    assert.equal(ticket.tokenTelemetry?.totalTokens, 175);
    assert.equal(result.report.telemetry.tokens.totalTokens, 175);
    assert.equal(result.report.telemetry.pricing, "unpriced");
    assert.match(result.report.telemetry.note, /rate is unavailable/);

    const markdown = await readFile(result.reportMarkdownPath, "utf8");
    assert.match(markdown, /1f\/50l est vs 1f\/12l actual/);
    assert.match(markdown, /Pricing: unpriced/);
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});

test("CLI fails fast when SONAR_TOKEN is missing and exits non-zero with failedNodeId on run failure", async () => {
  const workdir = await mkdtemp(join(tmpdir(), "nightwatch-cli-"));
  const cliPath = new URL("../src/cli.ts", import.meta.url).pathname;
  const repoRoot = new URL("..", import.meta.url).pathname;
  try {
    const missingToken = execFileAsync(process.execPath, ["--import", "tsx", cliPath, "--dry-run"], {
      cwd: repoRoot,
      env: { ...process.env, SONAR_TOKEN: "" },
    });
    await assert.rejects(
      () => missingToken,
      (error: unknown) => {
        const e = error as { code?: number; stderr?: string };
        assert.equal(e.code, 1);
        assert.match(e.stderr ?? "", /SONAR_TOKEN environment variable is required/);
        return true;
      },
    );

    // Point at a closed local port so the run fails fast without external network.
    await assert.rejects(
      () =>
        execFileAsync(
          process.execPath,
          [
            "--import",
            "tsx",
            cliPath,
            "--dry-run",
            "--runs-dir",
            join(workdir, "runs"),
            "--log-path",
            join(workdir, "runs", "night-shift.log"),
          ],
          {
            cwd: repoRoot,
            env: {
              ...process.env,
              SONAR_TOKEN: "dummy-token",
              SONAR_HOST_URL: "http://127.0.0.1:1",
              SONAR_PROJECT_KEY: "NLagwal_WMD-NS",
            },
          },
        ),
      (error: unknown) => {
        const e = error as { code?: number; stderr?: string; stdout?: string };
        assert.equal(e.code, 1);
        assert.match(e.stderr ?? "", /failed node=ingest_backlog error=/);
        assert.ok(!(e.stderr ?? "").includes("dummy-token"));
        const parsed = JSON.parse(e.stdout ?? "{}") as { status?: string; failure?: { failedNodeId?: string } };
        assert.equal(parsed.status, "failed");
        assert.equal(parsed.failure?.failedNodeId, "ingest_backlog");
        return true;
      },
    );
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});

test("kill-and-resume restores finished tickets and the original shift deadline without redoing completed work", async () => {
  const workdir = await mkdtemp(join(tmpdir(), "nightwatch-resume-"));
  const policy = await loadPolicy();
  const runsDir = join(workdir, "runs");
  const checkpointPath = join(runsDir, "fixed-run.checkpoint.json");
  const logPath = join(runsDir, "night-shift.log");
  const clock = { now: 1_700_000_000_000 };
  const baseTime = clock.now;

  const okWorker: TirionWorkerFn = async () => ({
    status: "succeeded",
    exitCode: 0,
    timedOut: false,
    cancelled: false,
    durationMs: 10,
    stdout: "",
    stderr: "",
    parsed: {
      session_id: "sess-resume",
      outcome: { status: "completed" },
      exit_code: 0,
      exit_classification: "completed",
      final_text: "patched",
      stop_reason: "end_turn",
      tools: [],
      permissions: [],
      sandbox_degraded: false,
      approval_bypass: false,
      usage: {
        turn: { input_tokens: 10, output_tokens: 5, reasoning_output_tokens: 0 },
      },
    },
    parseError: undefined,
    summary: "patched",
    rawResultLine: "",
  });

  try {
    // First run: one completed ticket, then a graceful stop during the idle wait.
    let stop = false;
    const controller = new AbortController();
    let workerCalls = 0;
    const countingWorker: TirionWorkerFn = async (options) => {
      workerCalls += 1;
      return okWorker(options);
    };

    const first = await runNightshift({
      repoRoot: workdir,
      projectKey: "NLagwal_WMD-NS",
      repo: "NLagwal/WMD-NS",
      dryRun: false,
      branch: "main",
      runsDir,
      checkpointPath,
      logPath,
      shiftHours: 6,
      pollMinutes: 15,
      ticketsPerCycle: 1,
      cooldownSec: 0,
      sonarClient: makeMockSonarClient(),
      tirionWorker: countingWorker,
      policy,
      now: () => clock.now,
      sleep: async (ms) => {
        // Advance the clock into the idle wait, then stop the shift.
        clock.now += ms + 1;
        stop = true;
        controller.abort();
      },
      signal: controller.signal,
    });

    assert.equal(stop, true);
    assert.equal(workerCalls, 1);
    assert.equal(first.status, "succeeded");

    // Checkpoint holds the finished ticket and the original shift deadline.
    const saved = JSON.parse(await readFile(checkpointPath, "utf8")) as {
      shift?: { deadlineEpochMs?: number; cycle?: number; outcomes?: Array<{ ticketId: string }> };
    };
    assert.ok(saved.shift);
    assert.equal(saved.shift.deadlineEpochMs, baseTime + 6 * 3_600_000);
    assert.equal(saved.shift.outcomes?.length, 1);
    const finishedTicketId = saved.shift.outcomes?.[0]?.ticketId;
    assert.ok(finishedTicketId);

    // Resume a day later: the finished ticket must not be re-run and the deadline stays fixed.
    clock.now = baseTime + 2 * 3_600_000;
    workerCalls = 0;
    let resumeSleeps = 0;
    const resumeController = new AbortController();
    const resumed = await runNightshift({
      repoRoot: workdir,
      projectKey: "NLagwal_WMD-NS",
      repo: "NLagwal/WMD-NS",
      dryRun: false,
      branch: "main",
      runsDir,
      checkpointPath,
      logPath,
      shiftHours: 6,
      pollMinutes: 15,
      ticketsPerCycle: 1,
      cooldownSec: 0,
      resume: true,
      sonarClient: {
        async fetchOpenIssues() {
          return {
            total: 2,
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
              {
                key: "ISSUE-2",
                rule: "typescript:S5678",
                severity: "MAJOR",
                component: "NLagwal_WMD-NS:auth/login.ts",
                project: "NLagwal_WMD-NS",
                message: "Avoid risky change in auth/login.ts",
                status: "OPEN",
              },
            ],
          };
        },
        async fetchSecurityHotspots() {
          return { paging: { total: 0 }, hotspots: [] };
        },
      },
      tirionWorker: countingWorker,
      policy,
      now: () => clock.now,
      sleep: async () => {
        resumeSleeps += 1;
        resumeController.abort();
      },
      signal: resumeController.signal,
    });

    assert.equal(workerCalls, 0);
    assert.equal(resumeSleeps, 1);
    assert.equal(resumed.status, "succeeded");
    const resumedTickets = resumed.report.tickets;
    assert.equal(resumedTickets.filter((t) => t.ticketId === finishedTicketId).length, 1);
    assert.ok(resumedTickets.some((t) => t.ticketId !== finishedTicketId));

    const logText = await readFile(logPath, "utf8");
    assert.match(logText, /resume loaded checkpoint deadlineRemainingMs=14400000\b/);
    assert.match(logText, /completedTickets=1/);
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});
