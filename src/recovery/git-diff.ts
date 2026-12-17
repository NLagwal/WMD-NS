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
