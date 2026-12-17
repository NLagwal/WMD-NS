import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluatePatchPolicy, loadPolicy } from "../src/policy/policy.ts";
import { runNightshift } from "../src/workflow/nightshift.ts";
import type { SonarClientLike, TirionWorkerFn } from "../src/workflow/nightshift.ts";

function makeMockSonarClient(): SonarClientLike {
  return {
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
            rule: "githubactions:S6505",
            severity: "BLOCKER",
            component: "NLagwal_WMD-NS:.github/workflows/ci.yml",
            project: "NLagwal_WMD-NS",
            message: "Avoid npm install without lockfile in workflow",
            status: "OPEN",
          },
        ],
      };
    },
    async fetchSecurityHotspots() {
      return {
        paging: { total: 1 },
        hotspots: [
          {
            key: "HOTSPOT-1",
            component: "NLagwal_WMD-NS:auth/login.ts",
            project: "NLagwal_WMD-NS",
            securityCategory: "weak-cryptography",
            vulnerabilityProbability: "HIGH",
            status: "TO_REVIEW",
            message: "Review weak cipher usage",
            ruleKey: "typescript:S4787",
          },
        ],
      };
    },
  };
}

test("policy quarantines forbidden paths including .github/workflows/ and auth/", async () => {
  const policy = await loadPolicy();
  const workflowDecision = evaluatePatchPolicy(
    { files: [{ path: ".github/workflows/ci.yml", diffLines: 10 }] },
    policy,
  );
  assert.equal(workflowDecision.action, "quarantine");
  assert.ok(workflowDecision.reasons.some((r) => r.includes("forbidden path")));

  const authDecision = evaluatePatchPolicy(
    { files: [{ path: "auth/login.ts", diffLines: 10 }] },
    policy,
  );
  assert.equal(authDecision.action, "quarantine");
});

test("runNightshift dry-run generates checkpoints on workflow.checkpointed and a morning report file", async () => {
  const workdir = await mkdtemp(join(tmpdir(), "nightwatch-workflow-"));
  let workerCalled = 0;
  const stubWorker: TirionWorkerFn = async () => {
    workerCalled += 1;
    throw new Error("worker must not be called in dry-run mode");
  };

  try {
    const policy = await loadPolicy();
    const result = await runNightshift({
      repoRoot: workdir,
      projectKey: "NLagwal_WMD-NS",
      repo: "NLagwal/WMD-NS",
      dryRun: true,
      branch: "main",
      runsDir: join(workdir, ".nightwatch", "runs"),
      sonarClient: makeMockSonarClient(),
      tirionWorker: stubWorker,
      policy,
    });

    assert.equal(result.dryRun, true);
    assert.equal(workerCalled, 0);
    assert.equal(result.status, "succeeded");

    // Report files exist on disk and match the returned report.
    const jsonRaw = await readFile(result.reportJsonPath, "utf8");
    const jsonReport = JSON.parse(jsonRaw) as { tickets: Array<{ action: string; filePath: string }> };
    assert.equal(jsonReport.tickets.length, 3);
    const markdown = await readFile(result.reportMarkdownPath, "utf8");
    assert.match(markdown, /# Morning Report/);
    assert.match(markdown, /Dry run: yes/);

    // The two forbidden paths are quarantined; the allowed one is planned in dry-run.
    const byPath = new Map(result.report.tickets.map((t) => [t.filePath, t]));
    assert.equal(byPath.get(".github/workflows/ci.yml")?.action, "quarantined");
    assert.equal(byPath.get("auth/login.ts")?.action, "quarantined");
    assert.equal(byPath.get("src/app.ts")?.action, "planned");
    assert.equal(result.report.summary.quarantined, 2);
    assert.equal(result.report.summary.planned, 1);

    // Atomic checkpoint was written by the workflow.checkpointed event hook.
    const checkpointRaw = await readFile(result.checkpointPath, "utf8");
    const checkpoint = JSON.parse(checkpointRaw) as {
      runId: string;
      phase: string;
      completedNodeIds: string[];
      nextNodeIds: string[];
      ticketStates: Record<string, string>;
    };
    assert.equal(checkpoint.runId, result.runId);
    assert.equal(checkpoint.phase, "finished");
    assert.ok(checkpoint.completedNodeIds.includes("compile_morning_report"));
    assert.ok(checkpoint.nextNodeIds.length >= 0);
    assert.ok(Object.keys(checkpoint.ticketStates).length > 0);
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});
