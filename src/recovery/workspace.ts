import { execFile, spawn } from "node:child_process";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const isLinux = process.platform === "linux";

export interface WorkspaceBaseline {
  /** Every dirty or untracked file present before the worker starts, with its base64 content (null if absent). */
  backups: Map<string, string | null>;
  /** HEAD commit at baseline capture, used to detect worker commits. */
  headSha?: string;
}

export interface TicketChanges {
  changedPaths: string[];
  currentModified: Set<string>;
  currentUntracked: Set<string>;
}

export async function readModifiedPaths(repoRoot: string): Promise<Set<string>> {
  try {
    const { stdout } = await execFileAsync("git", ["diff", "HEAD", "--name-only", "-z"], {
      cwd: repoRoot,
      maxBuffer: 4 * 1024 * 1024,
    });
    return new Set(stdout.split("\u0000").filter((entry) => entry.length > 0));
  } catch {
    return new Set<string>();
  }
}

export async function readUntrackedPaths(repoRoot: string): Promise<Set<string>> {
  try {
    const { stdout } = await execFileAsync("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
      cwd: repoRoot,
      maxBuffer: 4 * 1024 * 1024,
    });
    return new Set(stdout.split("\u0000").filter((entry) => entry.length > 0));
  } catch {
    return new Set<string>();
  }
}

async function readFileAsBase64(filePath: string): Promise<string | null> {
  try {
    return (await readFile(filePath)).toString("base64");
  } catch {
    return null;
  }
}

async function readHeadSha(repoRoot: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
      maxBuffer: 4 * 1024 * 1024,
    });
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

async function writeBase64File(filePath: string, base64: string | null): Promise<void> {
  if (base64 === null) {
    await rm(filePath, { force: true });
    return;
  }
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, Buffer.from(base64, "base64"));
}

export async function captureWorkspaceBaseline(repoRoot: string): Promise<WorkspaceBaseline> {
  const backups = new Map<string, string | null>();
  const [modified, untracked, headSha] = await Promise.all([
    readModifiedPaths(repoRoot),
    readUntrackedPaths(repoRoot),
    readHeadSha(repoRoot),
  ]);
  for (const relPath of new Set([...modified, ...untracked])) {
    backups.set(relPath, await readFileAsBase64(join(repoRoot, relPath)));
  }
  return { backups, ...(headSha !== undefined ? { headSha } : {}) };
}

export async function inspectTicketChanges(
  repoRoot: string,
  baseline: WorkspaceBaseline,
): Promise<TicketChanges> {
  const [currentModified, currentUntracked, currentHeadSha] = await Promise.all([
    readModifiedPaths(repoRoot),
    readUntrackedPaths(repoRoot),
    readHeadSha(repoRoot),
  ]);
  const changedPaths = new Set<string>();
  if (baseline.headSha !== undefined && currentHeadSha !== undefined && baseline.headSha !== currentHeadSha) {
    try {
      const committedSinceBaseline = await execFileAsync(
        "git",
        ["diff", "--name-only", "-z", baseline.headSha, currentHeadSha],
        { cwd: repoRoot, maxBuffer: 4 * 1024 * 1024 },
      );
      for (const entry of committedSinceBaseline.stdout.split("\u0000")) {
        if (entry.length > 0) changedPaths.add(relative(repoRoot, resolve(repoRoot, entry)));
      }
    } catch {
      // Fall through: if the committed diff cannot be read, still report the HEAD change below.
    }
  }
  const candidates = new Set<string>([...baseline.backups.keys(), ...currentModified, ...currentUntracked]);
  for (const relPath of candidates) {
    const normalized = relative(repoRoot, resolve(repoRoot, relPath));
    if (normalized.startsWith("..")) continue;
    if (changedPaths.has(normalized)) continue;
    const absolute = join(repoRoot, normalized);
    const existsNow = currentModified.has(normalized) || currentUntracked.has(normalized);
    const current = existsNow ? await readFileAsBase64(absolute) : null;
    const existedBefore = baseline.backups.has(normalized);
    const before = existedBefore ? baseline.backups.get(normalized) ?? null : null;
    if (existsNow !== existedBefore) {
      changedPaths.add(normalized);
      continue;
    }
    if (current !== before) {
      changedPaths.add(normalized);
    }
  }
  const sortedChangedPaths = [...changedPaths].sort((a, b) => a.localeCompare(b));
  return { changedPaths: sortedChangedPaths, currentModified, currentUntracked };
}

export async function revertTicketChanges(
  repoRoot: string,
  baseline: WorkspaceBaseline,
  changes: TicketChanges,
): Promise<string[]> {
  const reverted: string[] = [];
  for (const relPath of changes.changedPaths) {
    const absolute = join(repoRoot, relPath);
    if (baseline.backups.has(relPath)) {
      await writeBase64File(absolute, baseline.backups.get(relPath) ?? null);
      reverted.push(relPath);
    } else if (changes.currentModified.has(relPath)) {
      try {
        await execFileAsync("git", ["checkout", "--", relPath], { cwd: repoRoot });
        reverted.push(relPath);
      } catch {
        // Best effort: caller logs reverted paths that succeeded.
      }
    } else if (changes.currentUntracked.has(relPath)) {
      await rm(absolute, { recursive: true, force: true });
      await removeEmptyParentDirectories(repoRoot, dirname(absolute));
      reverted.push(relPath);
    }
  }
  return reverted;
}

async function removeEmptyParentDirectories(repoRoot: string, startDir: string): Promise<void> {
  let current = startDir;
  const root = resolve(repoRoot);
  while (resolve(current) !== root) {
    try {
      const entries = await readdir(current);
      if (entries.length > 0) return;
      await rm(current, { recursive: false, force: true });
      current = dirname(current);
    } catch {
      return;
    }
  }
}

export async function commitTicketChanges(
  repoRoot: string,
  paths: string[],
  message: string,
): Promise<{ commitHash: string; paths: string[] } | undefined> {
  if (paths.length === 0) return undefined;
  await execFileAsync("git", ["add", "--", ...paths], { cwd: repoRoot });
  const staged = await execFileAsync("git", ["diff", "--cached", "--name-only", "-z", "--", ...paths], { cwd: repoRoot });
  const stagedPaths = staged.stdout.split("\u0000").filter((entry) => entry.length > 0);
  if (stagedPaths.length === 0) return undefined;
  await execFileAsync("git", ["commit", "-m", message, "--", ...paths], { cwd: repoRoot });
  const { stdout } = await execFileAsync("git", ["rev-parse", "--short", "HEAD"], { cwd: repoRoot });
  return { commitHash: stdout.trim(), paths: stagedPaths };
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type RunTestCommandFn = (
  repoRoot: string,
  command: string,
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<CommandResult>;

export async function runShellTestCommand(
  repoRoot: string,
  command: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<CommandResult> {
  return await new Promise<CommandResult>((resolvePromise) => {
    const child = spawn(command, {
      cwd: repoRoot,
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
      ...(isLinux ? { detached: true } : {}),
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const maxCapture = 16_000;
    const appendBounded = (current: string, chunk: Buffer | string): string => {
      const next = current + (typeof chunk === "string" ? chunk : chunk.toString("utf8"));
      return next.length > maxCapture * 2 ? next.slice(-maxCapture * 2) : next;
    };
    const signalChild = (sig: NodeJS.Signals): void => {
      if (isLinux && child.pid !== undefined) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // Fall back to direct child signalling below.
        }
      }
      try {
        child.kill(sig);
      } catch {
        // Child already exited.
      }
    };
    const finish = (exitCode: number, wasTimedOut: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      if (signal !== undefined) signal.removeEventListener("abort", onAbort);
      resolvePromise({
        exitCode,
        stdout: stdout.slice(-maxCapture),
        stderr: stderr.slice(-maxCapture),
        timedOut: wasTimedOut,
      });
    };
    const onAbort = (): void => {
      signalChild("SIGTERM");
      if (killTimer === undefined) {
        killTimer = setTimeout(() => signalChild("SIGKILL"), 2000);
        killTimer.unref?.();
      }
      finish(130, timedOut);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      signalChild("SIGTERM");
      if (killTimer === undefined) {
        killTimer = setTimeout(() => signalChild("SIGKILL"), 2000);
        killTimer.unref?.();
      }
    }, timeoutMs);
    timer.unref?.();
    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout = appendBounded(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr = appendBounded(stderr, chunk);
    });
    child.on("error", (error: Error) => {
      stderr = appendBounded(stderr, `\n${error.message}`);
      finish(127, timedOut);
    });
    child.on("close", (code: number | null) => {
      finish(code ?? (timedOut ? 124 : 1), timedOut);
    });
  });
}
