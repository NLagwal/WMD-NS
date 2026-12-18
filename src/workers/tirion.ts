import {
  CommandSubagentRunner,
  LocalSandbox,
  createShellSubagentProfile,
} from "@future-agi/omega-core";
import type { SubagentRunStatus } from "@future-agi/omega-core";
import { parseTirionResult } from "./tirion-parser.ts";
import type { TirionParsedResult } from "./tirion-parser.ts";

export interface TirionWorkerOptions {
  repoRoot: string;
  prompt: string;
  timeoutSec?: number;
  tirionBinary?: string;
  networkHost?: string;
  signal?: AbortSignal;
  env?: Record<string, string>;
}

export interface TirionWorkerResult {
  status: SubagentRunStatus;
  exitCode: number;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  parsed: TirionParsedResult | undefined;
  parseError: string | undefined;
  summary: string;
}

export function buildTirionArgv(
  prompt: string,
  timeoutSec: number,
  networkHost = "sonarcloud.io",
): string[] {
  return [
    "--prompt",
    prompt,
    "--access",
    "workspace",
    "--prompt-permission-mode",
    "allow-and-record",
    `--allow-network=${networkHost}`,
    "--format",
    "result-json",
    "--timeout",
    String(timeoutSec),
  ];
}

export async function runTirionWorker(
  options: TirionWorkerOptions,
): Promise<TirionWorkerResult> {
  const timeoutSec = options.timeoutSec ?? 300;
  const networkHost = options.networkHost ?? "sonarcloud.io";
  const tirionBinary = options.tirionBinary ?? "tirion";
  const argv = buildTirionArgv(options.prompt, timeoutSec, networkHost);
  const timeoutMs = timeoutSec * 1000;

  const sandbox = new LocalSandbox({
    mode: "local",
    root: options.repoRoot,
    inheritEnv: false,
    secretEnv: ["SONAR_TOKEN"],
    confineShell: "auto",
    timeoutMs,
  });

  const profile = createShellSubagentProfile({
    id: "tirion-headless",
    name: "Tirion Headless Worker",
    command: tirionBinary,
    args: argv,
    cwd: options.repoRoot,
    ...(options.env !== undefined ? { env: options.env } : {}),
    timeoutMs,
  });

  const runner = new CommandSubagentRunner({
    defaultTimeoutMs: timeoutMs,
  });

  const runInput: Parameters<CommandSubagentRunner["run"]>[0] = {
    task: options.prompt,
    profile,
    sandbox,
    stdin: "",
    timeoutMs,
  };
  if (options.signal) {
    (runInput as { signal?: AbortSignal }).signal = options.signal;
  }

  const raw = await runner.run(runInput);

  let status: SubagentRunStatus = raw.status;
  if (raw.timedOut) {
    status = "timed_out";
  } else if (raw.cancelled) {
    status = "cancelled";
  }

  let parsed: TirionParsedResult | undefined;
  let parseError: string | undefined;

  try {
    parsed = parseTirionResult({
      stdout: raw.stdout,
      stderr: raw.stderr,
      exitCode: raw.exitCode,
    });
  } catch (error) {
    parseError = error instanceof Error ? error.message : String(error);
  }

  if (status === "succeeded" && parseError) {
    status = "failed";
  }

  return {
    status,
    exitCode: raw.exitCode,
    timedOut: raw.timedOut,
    cancelled: raw.cancelled,
    durationMs: raw.durationMs,
    stdout: raw.stdout,
    stderr: raw.stderr,
    parsed,
    parseError,
    summary: raw.summary,
  };
}
