import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateTicketId, JsonFileIdempotencyGuard } from "../src/tickets/id.ts";

const baseInput = {
  repo: "acme/wmd-ns",
  rule: "typescript:S1234",
  filePath: "src/sonar/client.ts",
  issueKey: "AY12345",
};

test("generateTicketId is deterministic SHA-256 hex of repo, rule, path, and issue key", () => {
  const first = generateTicketId(baseInput);
  const second = generateTicketId({ ...baseInput });
  assert.equal(first, second);
  assert.match(first, /^[0-9a-f]{64}$/);

  const changed = generateTicketId({ ...baseInput, issueKey: "AY99999" });
  assert.notEqual(first, changed);
});

test("JsonFileIdempotencyGuard prevents patching or PRing the same issue twice", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wmd-tickets-"));
  const filePath = join(dir, "idempotency.json");

  try {
    const guard = new JsonFileIdempotencyGuard(filePath);
    assert.equal(await guard.canProcess(baseInput), true);

    const ticketId = generateTicketId(baseInput);
    await guard.record({
      ticketId,
      ...baseInput,
      state: "pr-opened",
      prUrl: "https://github.com/acme/wmd-ns/pull/42",
      runId: "run-1",
      updatedAt: new Date().toISOString(),
    });

    assert.equal(await guard.canProcess(baseInput), false);
    assert.equal(await guard.has(ticketId), true);
    const stored = await guard.get(ticketId);
    assert.equal(stored?.state, "pr-opened");

    const reloaded = new JsonFileIdempotencyGuard(filePath);
    assert.equal(await reloaded.canProcess(baseInput), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
