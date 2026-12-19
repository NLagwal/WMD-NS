import { resolve } from "node:path";
import { loadPolicy } from "./policy/policy.ts";
import { runNightshift } from "./workflow/nightshift.ts";
import type { NightshiftRunResult } from "./workflow/nightshift.ts";
import { NightshiftLogger, scrubSecrets } from "./logging/nightshift-log.ts";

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
  ticketTimeoutSec: number | undefined;
  shiftHours: number | undefined;
  pollMinutes: number | undefined;
  ticketsPerCycle: number | undefined;
  cooldownSec: number | undefined;
  logPath: string | undefined;
  tirionBinary: string | undefined;
  policyPath: string | undefined;
  testCmd: string | undefined;
  testTimeoutSec: number | undefined;
  openDraftPr: boolean;
  baseBranch: string | undefined;
}

function parsePositiveNumber(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid value for ${flag}: ${value}`);
  }
  return parsed;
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
  let ticketTimeoutSec: number | undefined;
  let shiftHours: number | undefined;
  let pollMinutes: number | undefined;
  let ticketsPerCycle: number | undefined;
  let cooldownSec: number | undefined;
  let logPath: string | undefined;
  let tirionBinary: string | undefined;
  let policyPath: string | undefined;
  let testCmd: string | undefined;
  let testTimeoutSec: number | undefined;
  let openDraftPr = false;
  let baseBranch: string | undefined;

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
        timeoutSec = parsePositiveNumber(next(), "--timeout");
        break;
      case "--ticket-timeout":
        ticketTimeoutSec = parsePositiveNumber(next(), "--ticket-timeout");
        break;
      case "--shift-hours":
        shiftHours = parsePositiveNumber(next(), "--shift-hours");
        break;
      case "--poll-minutes":
        pollMinutes = parsePositiveNumber(next(), "--poll-minutes");
        break;
      case "--tickets-per-cycle":
        ticketsPerCycle = parsePositiveNumber(next(), "--tickets-per-cycle");
        break;
      case "--cooldown-sec":
        cooldownSec = parsePositiveNumber(next(), "--cooldown-sec");
        break;
      case "--log-path":
        logPath = next();
        break;
      case "--tirion-binary":
        tirionBinary = next();
        break;
      case "--policy":
        policyPath = next();
        break;
      case "--test-cmd":
        testCmd = next();
        break;
      case "--test-timeout":
        testTimeoutSec = parsePositiveNumber(next(), "--test-timeout");
        break;
      case "--open-draft-pr":
        openDraftPr = true;
        break;
      case "--base-branch":
        baseBranch = next();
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
    ticketTimeoutSec,
    shiftHours,
    pollMinutes,
    ticketsPerCycle,
    cooldownSec,
    logPath,
    tirionBinary,
    policyPath,
    testCmd,
    testTimeoutSec,
    openDraftPr,
    baseBranch,
  };
}

function requireSonarToken(dryRun: boolean): void {
  void dryRun;
  if (!process.env.SONAR_TOKEN || process.env.SONAR_TOKEN.trim().length === 0) {
    process.stderr.write(
      "SONAR_TOKEN environment variable is required; set it before running NightWatch.\n",
    );
    process.exit(1);
  }
}

function exitCodeForResult(result: NightshiftRunResult): number {
  if (result.status === "failed" || result.failure !== undefined) {
    return 1;
  }
  return 0;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  requireSonarToken(args.dryRun);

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
    ...(args.logPath !== undefined ? { logPath: args.logPath } : {}),
    resume: args.resume,
    ...(args.timeoutSec !== undefined ? { timeoutSec: args.timeoutSec } : {}),
    ...(args.ticketTimeoutSec !== undefined ? { ticketTimeoutSec: args.ticketTimeoutSec } : {}),
    ...(args.shiftHours !== undefined ? { shiftHours: args.shiftHours } : {}),
    ...(args.pollMinutes !== undefined ? { pollMinutes: args.pollMinutes } : {}),
    ...(args.ticketsPerCycle !== undefined ? { ticketsPerCycle: args.ticketsPerCycle } : {}),
    ...(args.cooldownSec !== undefined ? { cooldownSec: args.cooldownSec } : {}),
    ...(args.tirionBinary !== undefined ? { tirionBinary: args.tirionBinary } : {}),
    ...(args.testCmd !== undefined ? { testCmd: args.testCmd } : {}),
    ...(args.testTimeoutSec !== undefined ? { testTimeoutMs: args.testTimeoutSec * 1000 } : {}),
    ...(args.openDraftPr ? { openDraftPr: true } : {}),
    ...(args.baseBranch !== undefined ? { baseBranch: args.baseBranch } : {}),
    policy,
  });

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);

  if (result.failure) {
    const line = `[${new Date().toISOString()}] run ${result.runId} failed node=${result.failure.failedNodeId} error=${result.failure.errorMessage}`;
    process.stderr.write(`${scrubSecrets(line, [process.env.SONAR_TOKEN ?? "", process.env.GITHUB_TOKEN ?? "", process.env.GH_TOKEN ?? ""])}\n`);
  }

  process.exitCode = exitCodeForResult(result);
}

async function reportCrash(error: unknown): Promise<void> {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  const safe = scrubSecrets(message, [process.env.SONAR_TOKEN ?? "", process.env.GITHUB_TOKEN ?? "", process.env.GH_TOKEN ?? ""]);
  const args = (() => {
    try {
      return parseArgs(process.argv.slice(2));
    } catch {
      return undefined;
    }
  })();
  const logPath =
    args?.logPath ??
    (args?.runsDir !== undefined
      ? resolve(args.runsDir, "night-shift.log")
      : resolve(args?.repoRoot ?? process.cwd(), "runs", "night-shift.log"));
  try {
    await new NightshiftLogger(logPath, { secrets: [process.env.SONAR_TOKEN ?? "", process.env.GITHUB_TOKEN ?? "", process.env.GH_TOKEN ?? ""] }).log(
      `crash error=${message}`,
    );
  } catch {
    // best effort logging on crash
  }
  process.stderr.write(`${safe}\n`);
  process.exitCode = 1;
}

main().catch((error: unknown) => {
  void reportCrash(error);
});
