import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtomicCheckpointStore } from "../src/recovery/checkpoint.ts";
import type { CheckpointData } from "../src/recovery/checkpoint.ts";

test("AtomicCheckpointStore writes and reloads valid checkpoint data", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wmd-checkpoint-"));
  const filePath = join(dir, "state", "checkpoint.json");

  try {
    const store = new AtomicCheckpointStore(filePath);
    const checkpoint: CheckpointData = {
      runId: "run-123",
      phase: "patching",
      completedNodeIds: ["scan-node"],
      nextNodeIds: ["patch-node-1"],
      ticketStates: {
        ticketA: "pending",
        ticketB: "patched",
      },
    };

    await store.save(checkpoint);

    const loaded = await store.load();
    assert.deepEqual(loaded, checkpoint);

    const entries = await readdir(join(dir, "state"));
    assert.deepEqual(entries, ["checkpoint.json"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("atomic kill-and-resume runs stage 1 once, leaves valid checkpoint on crash, and resumes only stage 2", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wmd-resume-"));
  const checkpointPath = join(dir, "checkpoint.json");
  const store = new AtomicCheckpointStore(checkpointPath);

  const log: string[] = [];
  let stage1Runs = 0;
  let stage2Runs = 0;
  let shouldCrashInStage2 = true;

  async function runPipeline(resume: boolean): Promise<void> {
    const existing = resume ? await store.load() : undefined;
    const completed = new Set(existing?.completedNodeIds ?? []);

    if (!completed.has("stage-1")) {
      stage1Runs += 1;
      log.push("stage-1");
      completed.add("stage-1");
      await store.save({
        runId: "run-kill-resume",
        phase: "stage-1-complete",
        completedNodeIds: [...completed],
        nextNodeIds: ["stage-2"],
        ticketStates: { ticket1: "pending" },
      });
    }

    if (!completed.has("stage-2")) {
      log.push("stage-2:start");
      const midCrashCheckpoint = await store.load();
      assert.ok(midCrashCheckpoint, "checkpoint must remain readable during stage 2");
      assert.deepEqual(midCrashCheckpoint.completedNodeIds, ["stage-1"]);
      assert.deepEqual(midCrashCheckpoint.nextNodeIds, ["stage-2"]);

      if (shouldCrashInStage2) {
        shouldCrashInStage2 = false;
        throw new Error("simulated hard kill during stage 2");
      }

      stage2Runs += 1;
      log.push("stage-2:done");
      completed.add("stage-2");
      await store.save({
        runId: "run-kill-resume",
        phase: "completed",
        completedNodeIds: [...completed],
        nextNodeIds: [],
        ticketStates: { ticket1: "patched" },
      });
    }
  }

  try {
    await assert.rejects(() => runPipeline(false), /simulated hard kill/);

    const afterCrash = await store.load();
    assert.ok(afterCrash);
    assert.equal(afterCrash.runId, "run-kill-resume");
    assert.equal(afterCrash.phase, "stage-1-complete");
    assert.deepEqual(afterCrash.completedNodeIds, ["stage-1"]);
    assert.deepEqual(afterCrash.nextNodeIds, ["stage-2"]);
    assert.deepEqual(afterCrash.ticketStates, { ticket1: "pending" });

    assert.equal(stage1Runs, 1);
    assert.equal(stage2Runs, 0);
    assert.deepEqual(log, ["stage-1", "stage-2:start"]);

    await runPipeline(true);

    const finalState = await store.load();
    assert.ok(finalState);
    assert.equal(finalState.phase, "completed");
    assert.deepEqual(finalState.completedNodeIds, ["stage-1", "stage-2"]);
    assert.deepEqual(finalState.nextNodeIds, []);
    assert.deepEqual(finalState.ticketStates, { ticket1: "patched" });

    assert.equal(stage1Runs, 1, "stage 1 must not re-run on resume");
    assert.equal(stage2Runs, 1, "stage 2 must complete exactly once");
    assert.deepEqual(log, ["stage-1", "stage-2:start", "stage-2:start", "stage-2:done"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
