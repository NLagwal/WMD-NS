import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface TicketIdInput {
  repo: string;
  rule: string;
  filePath: string;
  issueKey: string;
}

export function generateTicketId(input: TicketIdInput): string {
  const payload = [input.repo, input.rule, input.filePath, input.issueKey].join("\0");
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

export interface IdempotencyRecord {
  ticketId: string;
  repo: string;
  rule: string;
  filePath: string;
  issueKey: string;
  state: "patched" | "pr-opened" | "quarantined" | "failed";
  prUrl?: string;
  runId?: string;
  updatedAt: string;
}

export interface IdempotencyStore {
  has(ticketId: string): Promise<boolean>;
  get(ticketId: string): Promise<IdempotencyRecord | undefined>;
  record(entry: IdempotencyRecord): Promise<void>;
  canProcess(input: TicketIdInput): Promise<boolean>;
}

type RegistryShape = Record<string, IdempotencyRecord>;

export class JsonFileIdempotencyGuard implements IdempotencyStore {
  private readonly filePath: string;
  private cache: RegistryShape | null = null;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  private async load(): Promise<RegistryShape> {
    if (this.cache !== null) {
      return this.cache;
    }
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as RegistryShape;
      this.cache = parsed;
      return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.cache = {};
        return this.cache;
      }
      throw error;
    }
  }

  private async persist(registry: RegistryShape): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const tempPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    const serialized = `${JSON.stringify(registry, null, 2)}\n`;
    await writeFile(tempPath, serialized, "utf8");
    await rename(tempPath, this.filePath);
    this.cache = registry;
  }

  async has(ticketId: string): Promise<boolean> {
    const registry = await this.load();
    return Object.prototype.hasOwnProperty.call(registry, ticketId);
  }

  async get(ticketId: string): Promise<IdempotencyRecord | undefined> {
    const registry = await this.load();
    return registry[ticketId];
  }

  async record(entry: IdempotencyRecord): Promise<void> {
    const registry = { ...(await this.load()) };
    registry[entry.ticketId] = entry;
    await this.persist(registry);
  }

  async canProcess(input: TicketIdInput): Promise<boolean> {
    const ticketId = generateTicketId(input);
    return !(await this.has(ticketId));
  }
}
