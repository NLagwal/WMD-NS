import test from "node:test";
import assert from "node:assert/strict";
import { parseTirionResult } from "../src/workers/tirion-parser.ts";

test("parseTirionResult extracts schema_version 1 payload, permission lines, and usage turn", () => {
  const payload = {
    schema_version: 1,
    session_id: "sess-abc-123",
    outcome: {
      status: "success",
      summary: "patched file",
    },
    exit_code: 0,
    exit_classification: "completed",
    final_text: "Applied safe patch for rule typescript:S1234",
    stop_reason: "end_turn",
    tools: [
      { name: "read_file", calls: 3 },
      { name: "apply_patch", calls: 1 },
    ],
    usage: {
      turn: {
        input_tokens: 1200,
        output_tokens: 350,
        reasoning_output_tokens: 120,
        total_tokens: 1670,
      },
    },
    sandbox_degraded: true,
    approval_bypass: false,
  };

  const stdout = [
    "tirion: session sess-abc-123 starting headless run",
    "permission: sandbox.warn degraded_backend=bubblewrap",
    "√ Completed analysis in 1.2s",
    "permission: approval.bypass disabled",
    JSON.stringify(payload, null, 2),
    "tirion: session completed cleanly",
  ].join("\n");

  const stderr = "permission: filesystem.write allowed=\"src/sonar/client.ts\"\n";

  const parsed = parseTirionResult({ stdout, stderr, exitCode: 0 });

  assert.equal(parsed.session_id, "sess-abc-123");
  assert.equal(parsed.outcome.status, "success");
  assert.equal(parsed.exit_code, 0);
  assert.equal(parsed.exit_classification, "completed");
  assert.equal(parsed.final_text, "Applied safe patch for rule typescript:S1234");
  assert.equal(parsed.stop_reason, "end_turn");
  assert.deepEqual(parsed.tools, [
    { name: "read_file", calls: 3 },
    { name: "apply_patch", calls: 1 },
  ]);
  assert.deepEqual(parsed.permissions, [
    "sandbox.warn degraded_backend=bubblewrap",
    "approval.bypass disabled",
    "filesystem.write allowed=\"src/sonar/client.ts\"",
  ]);
  assert.equal(parsed.usage.turn.input_tokens, 1200);
  assert.equal(parsed.usage.turn.output_tokens, 350);
  assert.equal(parsed.usage.turn.reasoning_output_tokens, 120);
  assert.equal(parsed.sandbox_degraded, true);
  assert.equal(parsed.approval_bypass, false);
});

test("parseTirionResult rejects output without a schema_version 1 JSON object", () => {
  assert.throws(
    () =>
      parseTirionResult({
        stdout: "tirion: session missing\npermission: sandbox.warn\n",
      }),
    /schema_version 1/,
  );
});

test("parseTirionResult extracts case-insensitive Permission: lines and ignores whitespace-only permission: lines", () => {
  const payload = {
    schema_version: 1,
    session_id: "sess-perm",
    outcome: { status: "success" },
    exit_code: 0,
    usage: { turn: {} },
  };
  const stdout = [
    "Permission: sandbox.warn degraded_backend=bubblewrap",
    "permission:    ",
    "Permission:\t\t",
    "permission:",
    JSON.stringify(payload),
  ].join("\n");

  const parsed = parseTirionResult(stdout);

  assert.deepEqual(parsed.permissions, ["sandbox.warn degraded_backend=bubblewrap"]);
});
