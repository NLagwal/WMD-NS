import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type GitDiffStatFn = (repoRoot: string) => Promise<{ files: number; diffLines: number } | undefined>;

export async function readGitWorkingTreeDiffStat(
  repoRoot: string,
): Promise<{ files: number; diffLines: number } | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["diff", "--numstat"], { cwd: repoRoot });
    let files = 0;
    let diffLines = 0;
    for (const line of stdout.split(/\r?\n/)) {
      const columns = line.split("\t");
      if (columns.length < 3 || !columns[0] || !columns[1]) continue;
      if (columns[0] === "-" || columns[1] === "-") continue;
      const added = Number.parseInt(columns[0], 10);
      const removed = Number.parseInt(columns[1], 10);
      if (!Number.isFinite(added) || !Number.isFinite(removed)) continue;
      files += 1;
      diffLines += added + removed;
    }
    return { files, diffLines };
  } catch {
    return undefined;
  }
}

/**
 * Snapshot the target repository's git working-tree state (tracked diff against HEAD plus untracked
 * file list). Returns undefined when the directory is not a readable git work tree so callers can
 * fall back to legacy behavior instead of misclassifying zero-diff runs.
 */
export async function readGitStateSnapshot(repoRoot: string): Promise<string | undefined> {
  try {
    const [diff, status] = await Promise.all([
      execFileAsync("git", ["diff", "HEAD", "--no-color", "--no-ext-diff"], {
        cwd: repoRoot,
        maxBuffer: 16 * 1024 * 1024,
      }),
      execFileAsync("git", ["status", "--porcelain=v1", "-uall", "--", "."], {
        cwd: repoRoot,
        maxBuffer: 4 * 1024 * 1024,
      }),
    ]);
    return `${status.stdout}\u0000${diff.stdout}`;
  } catch {
    return undefined;
  }
}
