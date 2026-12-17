import test from "node:test";
import assert from "node:assert/strict";
import { evaluatePatchPolicy, loadPolicy } from "../src/policy/policy.ts";

test("loadPolicy reads hard guardrails from nightwatch.policy.json", async () => {
  const policy = await loadPolicy();
  assert.equal(policy.maxFiles, 5);
  assert.equal(policy.maxDiffLines, 200);
  assert.deepEqual(policy.forbiddenPrefixes, [
    "auth/",
    ".github/workflows/",
    ".env",
    "tokwmd",
  ]);
  assert.equal(policy.draftPrOnly, true);
  assert.equal(policy.maxResumeRetries, 1);
});

test("evaluatePatchPolicy passes within file, diff, and path limits", async () => {
  const policy = await loadPolicy();
  const decision = evaluatePatchPolicy(
    {
      files: [
        { path: "src/sonar/client.ts", diffLines: 40 },
        { path: "tests/sonar.test.ts", diffLines: 60 },
      ],
    },
    policy,
  );

  assert.equal(decision.action, "pass");
  assert.equal(decision.allowed, true);
  assert.match(decision.reasons[0] ?? "", /patch within limits/);
});

test("evaluatePatchPolicy quarantines forbidden paths", async () => {
  const policy = await loadPolicy();
  const decision = evaluatePatchPolicy(
    {
      files: [
        { path: "auth/login.ts", diffLines: 5 },
        { path: ".github/workflows/ci.yml", diffLines: 5 },
        { path: ".env", diffLines: 1 },
        { path: "tokwmd/config.json", diffLines: 2 },
      ],
    },
    policy,
  );

  assert.equal(decision.action, "quarantine");
  assert.equal(decision.allowed, false);
  assert.ok(decision.reasons.some((reason) => reason.includes("auth/login.ts")));
  assert.ok(decision.reasons.some((reason) => reason.includes(".github/workflows/ci.yml")));
  assert.ok(decision.reasons.some((reason) => reason.includes(".env")));
  assert.ok(decision.reasons.some((reason) => reason.includes("tokwmd/config.json")));
});

test("evaluatePatchPolicy quarantines too many files and excess diff lines", async () => {
  const policy = await loadPolicy();
  const decision = evaluatePatchPolicy(
    {
      files: [
        { path: "src/a.ts", diffLines: 50 },
        { path: "src/b.ts", diffLines: 50 },
        { path: "src/c.ts", diffLines: 50 },
        { path: "src/d.ts", diffLines: 50 },
        { path: "src/e.ts", diffLines: 50 },
        { path: "src/f.ts", diffLines: 50 },
      ],
    },
    policy,
  );

  assert.equal(decision.action, "quarantine");
  assert.equal(decision.allowed, false);
  assert.ok(decision.reasons.some((reason) => reason.includes("maxFiles limit of 5")));
  assert.ok(decision.reasons.some((reason) => reason.includes("maxDiffLines limit of 200")));
});
