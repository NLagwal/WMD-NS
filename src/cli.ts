import { resolve } from "node:path";
import { loadPolicy } from "./policy/policy.ts";
import { runNightshift } from "./workflow/nightshift.ts";

interface CliArgs {
  repoRoot: string;
  projectKey: string;
  repo: string | undefined;
  dryRun: boolean;
  branch: string;
  pullRequest: string | undefined;
  resume: boolean;
  runsDir: string | undefined;
  checkpointPath: string | undefined;
  timeoutSec: number | undefined;
  tirionBinary: string | undefined;
  policyPath: string | undefined;
}

function parseArgs(argv: string[]): CliArgs {
  let repoRoot = process.cwd();
  let projectKey = process.env.SONAR_PROJECT_KEY ?? "NLagwal_WMD-NS";
  let repo: string | undefined;
  let dryRun = false;
  let branch = process.env.NIGHTSHIFT_BRANCH ?? "main";
  let pullRequest: string | undefined;
  let resume = false;
  let runsDir: string | undefined;
  let checkpointPath: string | undefined;
  let timeoutSec: number | undefined;
  let tirionBinary: string | undefined;
  let policyPath: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined) {
        throw new Error(`Missing value for ${String(arg)}`);
      }
      i += 1;
      return value;
    };

    switch (arg) {
      case "--dry-run":
        dryRun = true;
        break;
      case "--resume":
        resume = true;
        break;
      case "--repo-root":
        repoRoot = next();
        break;
      case "--project-key":
        projectKey = next();
        break;
      case "--repo":
        repo = next();
        break;
      case "--branch":
        branch = next();
        break;
      case "--pull-request":
        pullRequest = next();
        break;
      case "--runs-dir":
        runsDir = next();
        break;
      case "--checkpoint":
        checkpointPath = next();
        break;
      case "--timeout":
        timeoutSec = Number.parseInt(next(), 10);
        break;
      case "--tirion-binary":
        tirionBinary = next();
        break;
      case "--policy":
        policyPath = next();
        break;
      default:
        if (arg !== undefined && arg.startsWith("-")) {
          throw new Error(`Unknown option: ${arg}`);
        }
    }
  }

  return {
    repoRoot: resolve(repoRoot),
    projectKey,
    repo,
    dryRun,
    branch,
    pullRequest,
    resume,
    runsDir,
    checkpointPath,
    timeoutSec,
    tirionBinary,
    policyPath,
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const policy = await loadPolicy(args.policyPath);
  const result = await runNightshift({
    repoRoot: args.repoRoot,
    projectKey: args.projectKey,
    ...(args.repo !== undefined ? { repo: args.repo } : {}),
    dryRun: args.dryRun,
    branch: args.branch,
    ...(args.pullRequest !== undefined ? { pullRequest: args.pullRequest } : {}),
    ...(args.runsDir !== undefined ? { runsDir: args.runsDir } : {}),
    ...(args.checkpointPath !== undefined ? { checkpointPath: args.checkpointPath } : {}),
    resume: args.resume,
    ...(args.timeoutSec !== undefined ? { timeoutSec: args.timeoutSec } : {}),
    ...(args.tirionBinary !== undefined ? { tirionBinary: args.tirionBinary } : {}),
    policy,
  });

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
