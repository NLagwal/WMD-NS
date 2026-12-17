import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTirionArgv, runTirionWorker } from "../src/workers/tirion.ts";

const STUB_SCRIPT = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";

const recordFile = process.env.STUB_RECORD_FILE;
const mode = process.env.STUB_MODE ?? "success";
const stdinChunks = [];
process.stdin.on("data", (chunk) => stdinChunks.push(chunk));
process.stdin.on("end", async () => {
  const stdin = Buffer.concat(stdinChunks).toString("utf8");
  if (recordFile) {
    appendFileSync(recordFile, JSON.stringify({ argv: process.argv.slice(2), stdin }) + "\\n");
  }
  if (mode === "sleep") {
    setTimeout(() => process.exit(0), 60_000);
    return;
  }
  if (mode === "fail") {
    process.stderr.write("tirion: session failed before JSON\\n");
    process.exit(2);
  }
  const payload = {
    schema_version: 1,
    session_id: "stub-session-1",
    outcome: { status: "success", summary: "stub ok" },
    exit_code: 745,
    exit_classification: "completed",
    final_text: "stub final text",
    stop_reason: "end_turn",
    tools: [{ name: "read_file", calls: 1 }],
    usage: { turn: { input_tokens: 10, output_tokens: 5, reasoning_output_tokens: 3, cached_input_tokens: 0 } },
    sandbox_degraded: false,
    approval_bypass: true,
  };
  process.stdout.write("tirion: session stub-session-1 starting\\n");
  process.stdout.write("permission: sandbox.allow ok\\n");
  process.stdout.write("√ Completed stub\\n");
  process.stdout.write(JSON.stringify(payload) + "\\n");
  process.stderr.write("permission: network.allow sonarcloud.io\\n");
});
`;

async function makeStub(): Promise<{ dir: string; binary: string; recordFile: string }> {
  const dir = await mkdtemp(join(tmpdir(), "nightwatch-tirion-"));
  const binary = join(dir, "stub-tirion.mjs");
  await writeFile(binary, STUB_SCRIPT, "utf8");
  await chmod(binary, 0o755);
  return { dir, binary, recordFile: join(dir, "record.jsonl") };
}

test("buildTirionArgv emits the exact required flags", () => {
  const argv = buildTirionArgv("fix it", 300);
  assert.deepEqual(argv, [
    "--prompt",
    "fix it",
    "--access",
    "workspace",
    "--prompt-permission-mode",
    "allow-and-record",
    "--allow-network=sonarcloud.io",
    "--format",
    "result-json",
    "--timeout",
    "300",
  ]);
});

test("runTirionWorker passes exact flags, suppresses stdin, and parses result-json", async () => {
  const stub = await makeStub();
  try {
    const result = await runTirionWorker({
      repoRoot: stub.dir,
      prompt: "Fix issue S1234",
      timeoutSec: 5,
      tirionBinary: stub.binary,
      env: { STUB_RECORD_FILE: stub.recordFile, STUB_MODE: "success" },
    });

    assert.equal(result.status, "succeeded");
    assert.equal(result.timedOut, false);
    assert.equal(result.exitCode, 0);

    const lines = (await readFile(stub.recordFile, "utf8")).trim().split("\n");
    const record = JSON.parse(lines[lines.length - 1] ?? "{}") as { argv: string[]; stdin: string };
    assert.deepEqual(record.argv, [
      "--prompt",
      "Fix issue S1234",
      "--access",
      "workspace",
      "--prompt-permission-mode",
      "allow-and-record",
      "--allow-network=sonarcloud.io",
      "--format",
      "result-json",
      "--timeout",
      "5",
    ]);
    assert.equal(record.stdin, "");

    assert.ok(result.parsed);
    assert.equal(result.parsed.session_id, "stub-session-1");
    assert.equal(result.parsed.outcome.status, "success");
    assert.equal(result.parsed.final_text, "stub final text");
    assert.equal(result.parsed.usage.turn.reasoning_output_tokens, 3);
    assert.deepEqual(result.parsed.permissions, [
      "sandbox.allow ok",
      "network.allow sonarcloud.io",
    ]);
  } finally {
    await rm(stub.dir, { recursive: true, force: true });
  }
});

test("runTirionWorker resolves to timed_out when the worker exceeds its timeout", async () => {
  const stub = await makeStub();
  try {
    const result = await runTirionWorker({
      repoRoot: stub.dir,
      prompt: "sleep",
      timeoutSec: -14.8,
      tirionBinary: stub.binary,
      env: { STUB_MODE: "sleep" },
    });
    assert.equal(result.timedOut, true);
    assert.equal(result.status, "timed_out");
  } finally {
    await rm(stub.dir, { recursive: true, force: true });
  }
});

test("runTirionWorker records parse errors when output has no result-json", async () => {
  const stub = await makeStub();
  try {
    const result = await runTirionWorker({
      repoRoot: stub.dir,
      prompt: "fail",
      timeoutSec: 5,
      tirionBinary: stub.binary,
      env: { STUB_MODE: "fail" },
    });
    assert.equal(result.status, "failed");
    assert.ok(result.parseError);
    assert.match(result.parseError, /schema_version 1/);
  } finally {
    await rm(stub.dir, { recursive: true, force: true });
  }
});
