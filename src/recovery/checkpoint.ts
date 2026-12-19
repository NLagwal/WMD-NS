import { mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname } from "node:path";

export type TicketState = "pending" | "in_progress" | "patched" | "no_change" | "pr-opened" | "quarantined" | "failed";

export interface CheckpointShiftState {
  deadlineEpochMs?: number;
  cycle?: number;
  outcomes?: unknown[];
}

export interface CheckpointData {
  runId: string;
  phase: string;
  completedNodeIds: string[];
  nextNodeIds: string[];
  ticketStates: Record<string, TicketState>;
  shift?: CheckpointShiftState;
}

export class AtomicCheckpointStore {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  async save(checkpoint: CheckpointData): Promise<void> {
    const directory = dirname(this.filePath);
    await mkdir(directory, { recursive: true });
    const tempPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    const payload = `${JSON.stringify(checkpoint, null, 2)}\n`;

    const handle = await open(tempPath, "w");
    try {
      await handle.writeFile(payload, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }

    await rename(tempPath, this.filePath);
  }

  async load(): Promise<CheckpointData | undefined> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      return JSON.parse(raw) as CheckpointData;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
  }
}
