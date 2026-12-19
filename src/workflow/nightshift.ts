import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  defineWorkflow,
  tool,
  toolStep,
  workflowEdge,
} from "@future-agi/omega-core";
import type {
  AgentWorkflowCheckpoint,
  AgentWorkflowRunInput,
  AgentWorkflowRunOutput,
  AgentWorkflowStreamEvent,
  JsonObject,
  JsonValue,
  OmegaWorkflow,
  ToolDefinition,
} from "@future-agi/omega-core";
import { createOmniModel } from "../config/model.ts";
import { NightshiftLogger } from "../logging/nightshift-log.ts";
import { evaluatePatchPolicy, loadPolicy } from "../policy/policy.ts";
import type { Policy } from "../policy/policy.ts";
import { AtomicCheckpointStore } from "../recovery/checkpoint.ts";
import type { CheckpointData, CheckpointShiftState, TicketState } from "../recovery/checkpoint.ts";
import { readGitStateSnapshot, readGitWorkingTreeDiffStat } from "../recovery/git-diff.ts";
import type { GitDiffStatFn } from "../recovery/git-diff.ts";
import {
  captureWorkspaceBaseline,
  commitTicketChanges,
  inspectTicketChanges,
  revertTicketChanges,
  runShellTestCommand,
} from "../recovery/workspace.ts";
import type { RunTestCommandFn, WorkspaceBaseline } from "../recovery/workspace.ts";
const execFileAsync = promisify(execFile);
import { SonarClient, SonarClientError } from "../sonar/client.ts";
import type { QualityGateCondition, QualityGateResult, SonarHotspot, SonarIssue } from "../sonar/client.ts";
import { generateTicketId } from "../tickets/id.ts";
import { runTirionWorker } from "../workers/tirion.ts";
import type { TirionWorkerResult } from "../workers/tirion.ts";

export const NIGHTSHIFT_ROLES = {
  ingest_backlog: "BacklogTriage",
  plan_patch: "PolicyPlan",
  execute_fix: "TirionRemediation",
  verify_gate: "GatekeeperVerifier",
  compile_morning_report: "MorningBriefing",
} as const;

export type NightshiftRole = (typeof NIGHTSHIFT_ROLES)[keyof typeof NIGHTSHIFT_ROLES];

export interface SonarClientLike {
  fetchOpenIssues(
    projectKey: string,
    options?: { pageSize?: number; page?: number; branch?: string; pullRequest?: string },
  ): Promise<{ total: number; issues: SonarIssue[] }>;
  fetchSecurityHotspots(
    projectKey: string,
    options?: { pageSize?: number; page?: number; branch?: string; pullRequest?: string },
  ): Promise<{ paging: { total: number }; hotspots: SonarHotspot[] }>;
  fetchQualityGateStatus?(options: {
    projectKey: string;
    branch?: string;
    pullRequest?: string;
  }): Promise<QualityGateResult>;
}

export type TirionWorkerFn = (options: {
  repoRoot: string;
  prompt: string;
  timeoutSec?: number;
  tirionBinary?: string;
  networkHost?: string;
  signal?: AbortSignal;
}) => Promise<TirionWorkerResult>;

export interface NightshiftOptions {
  repoRoot: string;
  projectKey: string;
  repo?: string;
  dryRun?: boolean;
  branch?: string;
  pullRequest?: string;
  runsDir?: string;
  checkpointPath?: string;
  resume?: boolean;
  sonarClient?: SonarClientLike;
  tirionWorker?: TirionWorkerFn;
  timeoutSec?: number;
  tirionBinary?: string;
  policy?: Policy;
  shiftHours?: number;
  ticketTimeoutSec?: number;
  pollMinutes?: number;
  ticketsPerCycle?: number;
  cooldownSec?: number;
  logPath?: string;
  gitDiffStat?: GitDiffStatFn;
  gitStateSnapshot?: (repoRoot: string) => Promise<string | undefined>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  signal?: AbortSignal;
  /** When set, Node runs this test command after a non-empty edit; failures revert only that ticket. */
  testCmd?: string;
  testTimeoutMs?: number;
  runTestCommand?: RunTestCommandFn;
  /** Commit each ticket's verified changes on the current branch so diff stats stay per-ticket. */
  perTicketCommit?: boolean;
  /** Opt-in: push the shift branch, open a draft PR, and poll the SonarCloud Quality Gate. */
  openDraftPr?: boolean;
  baseBranch?: string;
  pushBranch?: (repoRoot: string, branch: string) => Promise<void>;
  ensureDraftPr?: (repoRoot: string, request: DraftPrRequest) => Promise<DraftPrInfo | undefined>;
  qualityGatePollAttempts?: number;
  qualityGatePollIntervalMs?: number;
}

export interface DraftPrRequest {
  branch: string;
  base: string;
  title: string;
  body: string;
}

export type DraftPrInfo = {
  url: string;
  number?: number;
  created: boolean;
  draft: boolean;
};

export type QualityGateReport = {
  verdict: "PASSED" | "FAILED" | "NOT_COMPUTED";
  status: QualityGateResult["status"];
  readyForMerge: boolean;
  attempts: number;
  conditions: QualityGateCondition[];
  failingConditions: string[];
  reason?: string;
};

function toJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

export type TestVerification = {
  status: "passed" | "failed" | "not_run";
  command?: string;
  exitCode?: number;
  timedOut?: boolean;
  durationMs?: number;
  revertedPaths?: string[];
  reason?: string;
  outputExcerpt?: string;
};

export type TokenTelemetry = {
  inputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  source: "reported" | "absent";
};

export type PatchDiffStats = {
  estimated: { files: number; diffLines: number };
  actual: { files: number; diffLines: number } | null;
};

export type MorningReportTicket = {
  ticketId: string;
  issueKey: string;
  rule: string;
  filePath: string;
  severity: string;
  action: "patched" | "no_change" | "quarantined" | "failed" | "planned";
  reasons: string[];
  workerStatus?: string;
  workerSummary?: string;
  prUrl?: string;
  diffStats?: PatchDiffStats;
  tokenTelemetry?: TokenTelemetry;
  testVerification?: TestVerification;
};

export type PolicyJson = {
  maxFiles: number;
  maxDiffLines: number;
  forbiddenPrefixes: string[];
  draftPrOnly: boolean;
  maxResumeRetries: number;
};

export type MorningReport = {
  runId: string;
  projectKey: string;
  branch: string;
  pullRequest?: string;
  dryRun: boolean;
  generatedAt: string;
  policy: PolicyJson;
  tickets: MorningReportTicket[];
  failure?: {
    failedNodeId: string;
    errorMessage: string;
  };
  draftPr?: DraftPrInfo;
  qualityGate?: QualityGateReport;
  telemetry: {
    tokens: TokenTelemetry;
    pricing: "unpriced";
    note: string;
  };
  summary: {
    total: number;
    patched: number;
    no_change: number;
    quarantined: number;
    failed: number;
    planned: number;
  };
};

export interface NightshiftRunResult {
  runId: string;
  status: string;
  dryRun: boolean;
  checkpointPath: string;
  reportJsonPath: string;
  reportMarkdownPath: string;
  logPath: string;
  report: MorningReport;
  failure?: {
    failedNodeId: string;
    errorMessage: string;
  };
  workflowRunOutput: {
    status: string;
    supersteps: number;
    checkpoints: number;
  };
}

type BacklogItem = {
  ticketId: string;
  issueKey: string;
  rule: string;
  filePath: string;
  severity: string;
  message: string;
};

type PatchPlanItem = {
  ticketId: string;
  issueKey: string;
  rule: string;
  filePath: string;
  severity: string;
  message: string;
  action: "patch" | "quarantine";
  reasons: string[];
};

interface WorkflowState {
  runId: string;
  backlog: BacklogItem[];
  plans: PatchPlanItem[];
  outcomes: MorningReportTicket[];
  report: MorningReport | undefined;
  workerResults: Record<string, TirionWorkerResult>;
  failure: { failedNodeId: string; errorMessage: string } | undefined;
}

function emptyTokenTelemetry(): TokenTelemetry {
  return {
    inputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
    source: "absent",
  };
}

function addUsageToTelemetry(total: TokenTelemetry, usage: TirionWorkerResult["parsed"]): TokenTelemetry {
  if (!usage) return total;
  const turn = usage.usage.turn;
  const inputTokens = typeof turn.input_tokens === "number" ? turn.input_tokens : 0;
  const outputTokens = typeof turn.output_tokens === "number" ? turn.output_tokens : 0;
  const reasoningOutputTokens = typeof turn.reasoning_output_tokens === "number" ? turn.reasoning_output_tokens : 0;
  const turnTotal = typeof turn.total_tokens === "number" ? turn.total_tokens : inputTokens + outputTokens + reasoningOutputTokens;
  return {
    inputTokens: total.inputTokens + inputTokens,
    outputTokens: total.outputTokens + outputTokens,
    reasoningOutputTokens: total.reasoningOutputTokens + reasoningOutputTokens,
    totalTokens: total.totalTokens + (Number.isFinite(turnTotal) ? turnTotal : 0),
    source: "reported",
  };
}

function inferFilePath(component: string, projectKey: string): string {
  if (component.startsWith(`${projectKey}:`)) {
    return component.slice(projectKey.length + 1);
  }
  return component;
}

function createInitialState(runId: string): WorkflowState {
  return {
    runId,
    backlog: [],
    plans: [],
    outcomes: [],
    report: undefined,
    workerResults: {},
    failure: undefined,
  };
}

function summarizeReport(
  runId: string,
  projectKey: string,
  branch: string,
  pullRequest: string | undefined,
  dryRun: boolean,
  policy: Policy,
  tickets: MorningReportTicket[],
  tokens: TokenTelemetry,
  failure?: { failedNodeId: string; errorMessage: string },
  draftPr?: DraftPrInfo,
  qualityGate?: QualityGateReport,
): MorningReport {
  return {
    runId,
    projectKey,
    branch,
    ...(pullRequest !== undefined ? { pullRequest } : {}),
    dryRun,
    generatedAt: new Date().toISOString(),
    policy,
    tickets,
    ...(failure !== undefined ? { failure } : {}),
    ...(draftPr !== undefined ? { draftPr } : {}),
    ...(qualityGate !== undefined ? { qualityGate } : {}),
    telemetry: {
      tokens,
      pricing: "unpriced",
      note: "token cost rate is unavailable; usage is reported without a price",
    },
    summary: {
      total: tickets.length,
      patched: tickets.filter((t) => t.action === "patched").length,
      no_change: tickets.filter((t) => t.action === "no_change").length,
      quarantined: tickets.filter((t) => t.action === "quarantined").length,
      failed: tickets.filter((t) => t.action === "failed").length,
      planned: tickets.filter((t) => t.action === "planned").length,
    },
  };
}

function renderMorningReportMarkdown(report: MorningReport): string {
  const lines: string[] = [
    `# Morning Report — ${report.projectKey}`,
    "",
    `- Run ID: ${report.runId}`,
    `- Generated: ${report.generatedAt}`,
    `- Dry run: ${report.dryRun ? "yes" : "no"}`,
    `- Branch: ${report.branch}`,
    ...(report.pullRequest ? [`- Pull request: ${report.pullRequest}`] : []),
    "",
  ];

  if (report.failure) {
    lines.push(
      "## Run Failure",
      "",
      `> ⚠️ **Run failed at node \`${report.failure.failedNodeId}\`.**`,
      `> ${report.failure.errorMessage}`,
      "",
    );
  }

  if (report.qualityGate || report.draftPr) {
    lines.push("## Draft PR & Quality Gate", "");
    if (report.draftPr) {
      lines.push(
        `- Draft PR: ${report.draftPr.url} (created: ${report.draftPr.created ? "yes" : "no"}, draft: ${report.draftPr.draft ? "yes" : "no"})`,
      );
    }
    if (report.qualityGate) {
      const gate = report.qualityGate;
      lines.push(
        `- Quality Gate verdict: ${gate.verdict} (status: ${gate.status}, ready for merge: ${gate.readyForMerge ? "yes" : "no"}, attempts: ${gate.attempts})`,
      );
      if (gate.reason) {
        lines.push(`- Quality Gate note: ${gate.reason}`);
      }
      if (gate.failingConditions.length > 0) {
        lines.push(`- Failing conditions: ${gate.failingConditions.join("; ")}`);
      }
    }
    lines.push("");
  }

  lines.push(
    "## Summary",
    "",
    `- Total: ${report.summary.total}`,
    `- Patched: ${report.summary.patched}`,
    `- No change: ${report.summary.no_change}`,
    `- Quarantined: ${report.summary.quarantined}`,
    `- Failed: ${report.summary.failed}`,
    `- Planned: ${report.summary.planned}`,
    "",
    "## Tickets",
    "",
  );

  if (report.tickets.length === 0) {
    lines.push("_No tickets were processed (see run status above)._") ;
  } else {
    lines.push("| Ticket | Issue | Rule | File | Action | Diff est/actual | Reasons |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- |");
    for (const ticket of report.tickets) {
      const reasonText = ticket.reasons.join("; ").replace(/\|/g, "\\|");
      const est = ticket.diffStats?.estimated;
      const actual = ticket.diffStats?.actual;
      const diffText = est
        ? `${est.files}f/${est.diffLines}l est vs ${actual ? `${actual.files}f/${actual.diffLines}l actual` : "n/a actual"}`
        : "n/a";
      lines.push(
        `| ${ticket.ticketId.slice(0, 12)} | ${ticket.issueKey} | ${ticket.rule} | ${ticket.filePath} | ${ticket.action} | ${diffText} | ${reasonText} |`,
      );
    }
  }

  lines.push("", "## Telemetry", "");
  lines.push(
    `- Tokens: input ${report.telemetry.tokens.inputTokens}, output ${report.telemetry.tokens.outputTokens}, reasoning ${report.telemetry.tokens.reasoningOutputTokens}, total ${report.telemetry.tokens.totalTokens} (source: ${report.telemetry.tokens.source})`,
    `- Pricing: unpriced — ${report.telemetry.note}`,
    "",
  );
  return lines.join("\n");
}

function isCheckpointEvent(event: AgentWorkflowStreamEvent): boolean {
  return event.kind === "workflow.checkpointed";
}

function recordTicketStates(tickets: MorningReportTicket[]): Record<string, TicketState> {
  const ticketStates: Record<string, TicketState> = {};
  for (const ticket of tickets) {
    if (ticket.action === "patched") {
      ticketStates[ticket.ticketId] = "patched";
    } else if (ticket.action === "no_change") {
      ticketStates[ticket.ticketId] = "no_change";
    } else if (ticket.action === "quarantined") {
      ticketStates[ticket.ticketId] = "quarantined";
    } else if (ticket.action === "failed") {
      ticketStates[ticket.ticketId] = "failed";
    } else {
      ticketStates[ticket.ticketId] = "pending";
    }
  }
  return ticketStates;
}

function mapCheckpointToData(
  checkpoint: AgentWorkflowCheckpoint,
  runId: string,
  tickets: MorningReportTicket[],
  shift?: CheckpointShiftState,
): CheckpointData {
  const ticketStates: Record<string, TicketState> = {};
  for (const ticket of tickets) {
    if (ticket.action === "patched") {
      ticketStates[ticket.ticketId] = "patched";
    } else if (ticket.action === "no_change") {
      ticketStates[ticket.ticketId] = "no_change";
    } else if (ticket.action === "quarantined") {
      ticketStates[ticket.ticketId] = "quarantined";
    } else if (ticket.action === "failed") {
      ticketStates[ticket.ticketId] = "failed";
    } else {
      ticketStates[ticket.ticketId] = "pending";
    }
  }

  return {
    runId,
    phase: checkpoint.phase,
    completedNodeIds: [...checkpoint.completedNodeIds],
    nextNodeIds: [...checkpoint.nextNodeIds],
    ticketStates,
    ...(shift !== undefined ? { shift } : {}),
  };
}

export function createNightshiftWorkflow(options: {
  repoRoot: string;
  projectKey: string;
  repo: string;
  dryRun: boolean;
  branch: string;
  pullRequest?: string;
  policy: Policy;
  sonarClient: SonarClientLike;
  tirionWorker: TirionWorkerFn;
  ticketTimeoutSec: number;
  tirionBinary: string;
  state: WorkflowState;
  log: (message: string) => Promise<void>;
  gitDiffStat: GitDiffStatFn;
  gitStateSnapshot: (repoRoot: string) => Promise<string | undefined>;
  testCmd?: string;
  testTimeoutMs: number;
  runTestCommand?: RunTestCommandFn;
  perTicketCommit?: boolean;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  shiftDeadlineMs: number | undefined;
  shiftHoursPacingEnabled: boolean;
  retryTicketOnce?: boolean;
  ticketsPerCycle?: number;
  cooldownMs?: number;
  priorOutcomes?: MorningReportTicket[];
  onTicketOutcome?: (ticket: MorningReportTicket, allOutcomes: MorningReportTicket[]) => Promise<void>;
  logger?: NightshiftLogger;
}): OmegaWorkflow {
  const { repoRoot, projectKey, repo, dryRun, branch, pullRequest, policy, sonarClient, tirionWorker, ticketTimeoutSec, tirionBinary, state, log, gitDiffStat, gitStateSnapshot, testTimeoutMs, runTestCommand, now, sleep, signal, shiftDeadlineMs, shiftHoursPacingEnabled, retryTicketOnce = false, ticketsPerCycle = Number.POSITIVE_INFINITY, cooldownMs = 0, priorOutcomes = [], onTicketOutcome } = options;
  const shiftBudgetExhausted = (): boolean => shiftDeadlineMs !== undefined && now() >= shiftDeadlineMs;
  const normalizedTestCmd = options.testCmd?.trim();
  const testGateEnabled = normalizedTestCmd !== undefined && normalizedTestCmd.length > 0;
  const perTicketCommit = options.perTicketCommit ?? testGateEnabled;
  const executeTestCommand: RunTestCommandFn = options.runTestCommand ?? runShellTestCommand;

  const isTransientSonarError = (error: unknown): boolean => {
    if (error instanceof SonarClientError) {
      if (error.statusCode === undefined) {
        return true;
      }
      return error.statusCode >= 500 || error.statusCode === 429 || error.statusCode === 408;
    }
    if (error instanceof Error) {
      const message = error.message.toLowerCase();
      return (
        message.includes("fetch failed") ||
        message.includes("network") ||
        message.includes("timed out") ||
        message.includes("econnreset") ||
        message.includes("etimedout")
      );
    }
    return false;
  };

  const waitForRetry = async (delayMs: number): Promise<void> => {
    if (signal?.aborted) {
      throw new Error("retry aborted");
    }
    if (signal === undefined) {
      await sleep(delayMs);
      return;
    }
    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<never>((_, reject) => {
      onAbort = () => {
        reject(new Error("retry aborted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([sleep(delayMs), abortPromise]);
    } finally {
      if (onAbort !== undefined) {
        signal.removeEventListener("abort", onAbort);
      }
    }
    if (signal.aborted) {
      throw new Error("retry aborted");
    }
  };

  const withSonarRetry = async <T>(
    label: string,
    operation: () => Promise<T>,
    maxRetries = 3,
    baseDelayMs = 500,
    maxDelayMs = 8000,
  ): Promise<T> => {
    let attempt = 0;
    for (;;) {
      if (signal?.aborted) {
        throw new Error(`sonar fetch aborted before ${label}`);
      }
      try {
        return await operation();
      } catch (error) {
        if (!isTransientSonarError(error) || attempt >= maxRetries) {
          throw error;
        }
        const delayMs = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
        attempt += 1;
        const reason = error instanceof Error ? error.message : String(error);
        await log(`sonar fetch retry label=${label} attempt=${attempt}/${maxRetries} delayMs=${delayMs} error=${reason}`);
        await waitForRetry(delayMs);
      }
    }
  };

  const ingestBacklogTool = tool({
    name: "ingest_backlog",
    description: "Fetch open SonarQube issues and security hotspots and build deterministic backlog items.",
    inputSchema: { type: "object", additionalProperties: true },
    execute: async (): Promise<{ backlog: BacklogItem[] }> => {
      const sonarQuery = { branch, ...(pullRequest !== undefined ? { pullRequest } : {}) };
      const [issuesResponseRaw, hotspotsResponse] = await Promise.all([
        withSonarRetry("open_issues", () => sonarClient.fetchOpenIssues(projectKey, sonarQuery)),
        withSonarRetry("security_hotspots", () => sonarClient.fetchSecurityHotspots(projectKey, sonarQuery)),
      ]);
      const issuesResponse =
        issuesResponseRaw.total === 0 &&
        issuesResponseRaw.issues.length === 0 &&
        pullRequest === undefined &&
        (branch === "main" || branch === "master")
          ? await withSonarRetry("open_issues_fallback", () => sonarClient.fetchOpenIssues(projectKey, {}))
          : issuesResponseRaw;

      const backlog: BacklogItem[] = [];
      const seen = new Set<string>();

      for (const issue of issuesResponse.issues) {
        const filePath = inferFilePath(issue.component, projectKey);
        const issueKey = issue.key;
        const ticketId = generateTicketId({ repo, rule: issue.rule, filePath, issueKey });
        if (seen.has(ticketId)) continue;
        seen.add(ticketId);
        backlog.push({
          ticketId,
          issueKey,
          rule: issue.rule,
          filePath,
          severity: issue.severity,
          message: issue.message,
        });
      }

      for (const hotspot of hotspotsResponse.hotspots) {
        const filePath = inferFilePath(hotspot.component, projectKey);
        const issueKey = hotspot.key;
        const rule = hotspot.ruleKey ?? `hotspot:${hotspot.securityCategory}`;
        const ticketId = generateTicketId({ repo, rule, filePath, issueKey });
        if (seen.has(ticketId)) continue;
        seen.add(ticketId);
        backlog.push({
          ticketId,
          issueKey,
          rule,
          filePath,
          severity: hotspot.vulnerabilityProbability,
          message: hotspot.message,
        });
      }

      state.backlog = backlog;
      return { backlog };
    },
  });

  const planPatchTool = tool({
    name: "plan_patch",
    description: "Evaluate policy guardrails for each backlog item and produce patch plans.",
    inputSchema: { type: "object", additionalProperties: true },
    execute: async (): Promise<{ plans: PatchPlanItem[] }> => {
      const plans: PatchPlanItem[] = [];
      for (const item of state.backlog) {
        const decision = evaluatePatchPolicy(
          {
            files: [{ path: item.filePath, diffLines: Math.min(policy.maxDiffLines, 50) }],
          },
          policy,
        );
        plans.push({
          ticketId: item.ticketId,
          issueKey: item.issueKey,
          rule: item.rule,
          filePath: item.filePath,
          severity: item.severity,
          message: item.message,
          action: decision.action === "pass" ? "patch" : "quarantine",
          reasons: decision.reasons,
        });
      }
      state.plans = plans;
      return { plans };
    },
  });

  const executeFixTool = tool({
    name: "execute_fix",
    description: "Run headless Tirion worker for planned patches or record quarantine/dry-run outcomes.",
    inputSchema: { type: "object", additionalProperties: true },
    execute: async (): Promise<{ outcomes: MorningReportTicket[] }> => {
      const outcomes: MorningReportTicket[] = priorOutcomes.filter((outcome) => outcome.action !== "planned");
      const finishedIds = new Set(outcomes.map((outcome) => outcome.ticketId));
      let patchesThisCycle = 0;
      for (const plan of state.plans) {
        if (finishedIds.has(plan.ticketId)) {
          continue;
        }
        if (plan.action === "quarantine") {
          outcomes.push({
            ticketId: plan.ticketId,
            issueKey: plan.issueKey,
            rule: plan.rule,
            filePath: plan.filePath,
            severity: plan.severity,
            action: "quarantined",
            reasons: plan.reasons,
          });
          continue;
        }

        if (dryRun) {
          outcomes.push({
            ticketId: plan.ticketId,
            issueKey: plan.issueKey,
            rule: plan.rule,
            filePath: plan.filePath,
            severity: plan.severity,
            action: "planned",
            reasons: plan.reasons,
          });
          continue;
        }

        if (patchesThisCycle >= ticketsPerCycle) {
          outcomes.push({
            ticketId: plan.ticketId,
            issueKey: plan.issueKey,
            rule: plan.rule,
            filePath: plan.filePath,
            severity: plan.severity,
            action: "planned",
            reasons: [...plan.reasons, "deferred: tickets-per-cycle cap reached"],
          });
          continue;
        }

        if (shiftBudgetExhausted()) {
          await log(`shift budget reached before ticket ${plan.ticketId.slice(0, 12)}; leaving remaining tickets pending`);
          outcomes.push({
            ticketId: plan.ticketId,
            issueKey: plan.issueKey,
            rule: plan.rule,
            filePath: plan.filePath,
            severity: plan.severity,
            action: "planned",
            reasons: [...plan.reasons, "deferred: shift hours budget reached"],
          });
          continue;
        }

        if (patchesThisCycle > 0 && cooldownMs > 0) {
          await log(`cooldown before ticket ${plan.ticketId.slice(0, 12)} ms=${cooldownMs}`);
          await sleep(cooldownMs);
        }
        patchesThisCycle += 1;

        const estimatedFiles = 1;
        const estimatedDiffLines = Math.min(policy.maxDiffLines, 50);

        const prompt = [
          `Fix SonarQube issue ${plan.issueKey} (${plan.rule}) in ${plan.filePath}.`,
          `Message: ${plan.message}`,
          `Repository: ${repo}`,
          `Project: ${projectKey}`,
          `Do not touch forbidden paths: ${policy.forbiddenPrefixes.join(", ")}`,
          `Keep changes minimal (<= ${policy.maxFiles} files, <= ${policy.maxDiffLines} diff lines).`,
          `Stay on the current branch; do not switch to main, commit, or push.`,
          `Run the repository's existing test/lint check (for example \`npm test\`) if available, and revert your edit if checks fail.`,
          `If the finding is a false positive or risks changing intended behavior (such as literal CLI placeholders), leave the file unchanged and explain why.`,
        ].join("\n");

        await log(`starting ticket ${plan.ticketId.slice(0, 12)} issue=${plan.issueKey} rule=${plan.rule} file=${plan.filePath} timeoutSec=${ticketTimeoutSec}`);
        const beforeSnapshot = await gitStateSnapshot(repoRoot);
        const workspaceBaseline: WorkspaceBaseline | undefined = testGateEnabled
          ? await captureWorkspaceBaseline(repoRoot)
          : undefined;
        let workerResult = await tirionWorker({
          repoRoot,
          prompt,
          timeoutSec: ticketTimeoutSec,
          tirionBinary,
        });
        const isTimedOut = (result: TirionWorkerResult): boolean =>
          result.status === "timed_out" || result.timedOut || result.durationMs >= ticketTimeoutSec * 1000;
        if (retryTicketOnce && isTimedOut(workerResult)) {
          await log(`ticket ${plan.ticketId.slice(0, 12)} timed out; retrying once with timeoutSec=${ticketTimeoutSec}`);
          workerResult = await tirionWorker({
            repoRoot,
            prompt,
            timeoutSec: ticketTimeoutSec,
            tirionBinary,
          });
        }
        state.workerResults[plan.ticketId] = workerResult;

        const parsed = workerResult.parsed;
        const succeeded =
          workerResult.status === "succeeded" &&
          parsed !== undefined &&
          parsed.outcome.status === "completed" &&
          parsed.exit_code === 0;

        const afterSnapshot = await gitStateSnapshot(repoRoot);
        const noDiffDetected =
          succeeded &&
          beforeSnapshot !== undefined &&
          afterSnapshot !== undefined &&
          beforeSnapshot === afterSnapshot;
        const telemetry = addUsageToTelemetry(emptyTokenTelemetry(), parsed);

        let action: MorningReportTicket["action"] = !succeeded ? "failed" : noDiffDetected ? "no_change" : "patched";
        let testVerification: TestVerification | undefined;
        let testFailureReason: string | undefined;
        let revertedPaths: string[] = [];
        let actual: { files: number; diffLines: number } | undefined;

        if (succeeded && action === "patched" && testGateEnabled && workspaceBaseline !== undefined) {
          const changes = await inspectTicketChanges(repoRoot, workspaceBaseline);
          if (changes.changedPaths.length === 0) {
            action = "no_change";
            testVerification = { status: "not_run", reason: "no edits detected after worker run" };
          } else {
            const testStarted = now();
            const testResult = await executeTestCommand(repoRoot, normalizedTestCmd, testTimeoutMs, signal);
            const testDurationMs = Math.max(0, now() - testStarted);
            const excerpt = `${testResult.stderr}\n${testResult.stdout}`.trim().replace(/\s+/g, " ").slice(0, 240);
            if (testResult.exitCode !== 0 || testResult.timedOut) {
              const detail = testResult.timedOut ? `timed out after ${testTimeoutMs}ms` : `exit_code=${testResult.exitCode}`;
              testFailureReason = `test verification failed (${detail})${excerpt ? `: ${excerpt}` : ""}`;
              revertedPaths = await revertTicketChanges(repoRoot, workspaceBaseline, changes);
              action = "quarantined";
              testVerification = {
                status: "failed",
                command: normalizedTestCmd,
                exitCode: testResult.exitCode,
                timedOut: testResult.timedOut,
                durationMs: testDurationMs,
                revertedPaths,
                reason: testFailureReason,
                ...(excerpt ? { outputExcerpt: excerpt } : {}),
              };
              await log(`test verification failed ticket=${plan.ticketId.slice(0, 12)} ${detail} reverted=${revertedPaths.length} paths=${revertedPaths.join(",") || "none"}`);
            } else {
              testVerification = {
                status: "passed",
                command: normalizedTestCmd,
                exitCode: testResult.exitCode,
                timedOut: false,
                durationMs: testDurationMs,
              };
              await log(`test verification passed ticket=${plan.ticketId.slice(0, 12)} exit_code=0 durationMs=${testDurationMs}`);
            }
          }
        }

        if (succeeded && action === "patched") {
          actual = await gitDiffStat(repoRoot);
          if (perTicketCommit && !dryRun && testVerification?.status === "passed" && workspaceBaseline !== undefined) {
            const changes = await inspectTicketChanges(repoRoot, workspaceBaseline);
            const commit = await commitTicketChanges(
              repoRoot,
              changes.changedPaths,
              `nightwatch(${plan.ticketId.slice(0, 12)}): ${plan.issueKey} ${plan.rule} in ${plan.filePath}`,
            );
            if (commit !== undefined) {
              await log(`per-ticket commit ticket=${plan.ticketId.slice(0, 12)} hash=${commit.commitHash} files=${commit.paths.length}`);
            }
          }
        }
        const failureReason =
          workerResult.parseError ??
          (parsed
            ? `tirion outcome=${parsed.outcome.status} exit_code=${parsed.exit_code} stop_reason=${parsed.stop_reason} final_text=${parsed.final_text}`
            : undefined) ??
          (workerResult.summary || `worker status: ${workerResult.status}`);
        const noChangeReason =
          "worker completed with exit_code=0 but made zero target-repo edits (git state unchanged)";

        const stderrHint = !succeeded && workerResult.stderr.trim()
          ? ` stderr=${workerResult.stderr.trim().replace(/\s+/g, " ").slice(0, 240)}`
          : "";
        const finishedReason = action === "no_change" ? noChangeReason : testFailureReason ?? failureReason;
        await log(
          `finished ticket ${plan.ticketId.slice(0, 12)} status=${workerResult.status} action=${action} durationMs=${workerResult.durationMs} reason=${finishedReason}${stderrHint}`,
        );

        const ticketOutcome: MorningReportTicket = {
          ticketId: plan.ticketId,
          issueKey: plan.issueKey,
          rule: plan.rule,
          filePath: plan.filePath,
          severity: plan.severity,
          action,
          reasons: testFailureReason !== undefined
            ? [testFailureReason]
            : !succeeded
              ? [failureReason]
              : noDiffDetected
                ? [noChangeReason]
                : plan.reasons,
          workerStatus: workerResult.status,
          workerSummary: workerResult.summary,
          diffStats: {
            estimated: { files: estimatedFiles, diffLines: estimatedDiffLines },
            actual: actual ?? null,
          },
          tokenTelemetry: telemetry,
          ...(testVerification !== undefined ? { testVerification } : {}),
        };
        outcomes.push(ticketOutcome);
        finishedIds.add(plan.ticketId);
        state.outcomes = [...outcomes];
        if (onTicketOutcome) {
          await onTicketOutcome(ticketOutcome, [...outcomes]);
        }

      }
      state.outcomes = outcomes;
      return { outcomes };
    },
  });

  const verifyGateTool = tool({
    name: "verify_gate",
    description: "Verify policy and worker constraints before compiling the morning report.",
    inputSchema: { type: "object", additionalProperties: true },
    execute: async (): Promise<{ verified: boolean; tickets: MorningReportTicket[] }> => {
      const verifiedOutcomes: MorningReportTicket[] = state.outcomes.map((outcome) => {
        const decision = evaluatePatchPolicy(
          { files: [{ path: outcome.filePath, diffLines: 0 }] },
          policy,
        );
        if (outcome.action === "patched" && decision.action === "quarantine") {
          return {
            ...outcome,
            action: "quarantined",
            reasons: [...outcome.reasons, ...decision.reasons],
          };
        }
        return outcome;
      });
      state.outcomes = verifiedOutcomes;
      return { verified: true, tickets: verifiedOutcomes };
    },
  });

  const compileMorningReportTool = tool({
    name: "compile_morning_report",
    description: "Compile the morning report JSON and Markdown from verified ticket outcomes.",
    inputSchema: { type: "object", additionalProperties: true },
    execute: async (): Promise<JsonValue> => {
      let totalTokens = emptyTokenTelemetry();
      for (const ticket of state.outcomes) {
        if (!ticket.tokenTelemetry) continue;
        totalTokens = {
          inputTokens: totalTokens.inputTokens + ticket.tokenTelemetry.inputTokens,
          outputTokens: totalTokens.outputTokens + ticket.tokenTelemetry.outputTokens,
          reasoningOutputTokens: totalTokens.reasoningOutputTokens + ticket.tokenTelemetry.reasoningOutputTokens,
          totalTokens: totalTokens.totalTokens + ticket.tokenTelemetry.totalTokens,
          source: totalTokens.source === "reported" ? "reported" : ticket.tokenTelemetry.source,
        };
      }
      const report = summarizeReport(
        state.runId,
        projectKey,
        branch,
        pullRequest,
        dryRun,
        policy,
        state.outcomes,
        totalTokens,
        state.failure,
      );
      state.report = report;
      const markdown = renderMorningReportMarkdown(report);
      return { report: toJsonValue(report), markdown };
    },
  });

  const workflow = defineWorkflow({
    id: "nightshift",
    name: "NightWatch Nightshift Workflow",
    description: "Ingest SonarQube backlog, plan and execute policy-guarded fixes, verify gates, and compile a morning report.",
    outputNodeId: "compile_morning_report",
    metadata: {
      roles: [...Object.values(NIGHTSHIFT_ROLES)],
      handoffs: [
        { from: NIGHTSHIFT_ROLES.ingest_backlog, to: NIGHTSHIFT_ROLES.plan_patch, nodeId: "ingest_backlog" },
        { from: NIGHTSHIFT_ROLES.plan_patch, to: NIGHTSHIFT_ROLES.execute_fix, nodeId: "plan_patch" },
        { from: NIGHTSHIFT_ROLES.execute_fix, to: NIGHTSHIFT_ROLES.verify_gate, nodeId: "execute_fix" },
        { from: NIGHTSHIFT_ROLES.verify_gate, to: NIGHTSHIFT_ROLES.compile_morning_report, nodeId: "verify_gate" },
      ],
    },
    steps: [
      toolStep("ingest_backlog", ingestBacklogTool, {
        label: "BacklogTriage: ingest backlog",
        description: "Role BacklogTriage produces a deterministic typed backlog.",
        config: { role: NIGHTSHIFT_ROLES.ingest_backlog, nextRole: NIGHTSHIFT_ROLES.plan_patch },
      }),
      toolStep("plan_patch", planPatchTool, {
        label: "PolicyPlan: plan patch",
        description: "Role PolicyPlan evaluates guardrails into typed patch plans.",
        config: { role: NIGHTSHIFT_ROLES.plan_patch, nextRole: NIGHTSHIFT_ROLES.execute_fix },
      }),
      toolStep("execute_fix", executeFixTool, {
        label: "TirionRemediation: execute fix",
        description: "Role TirionRemediation runs headless Tirion workers and verifies per-ticket outcomes.",
        config: { role: NIGHTSHIFT_ROLES.execute_fix, nextRole: NIGHTSHIFT_ROLES.verify_gate },
      }),
      toolStep("verify_gate", verifyGateTool, {
        label: "GatekeeperVerifier: verify gate",
        description: "Role GatekeeperVerifier enforces policy and verdict gates.",
        config: { role: NIGHTSHIFT_ROLES.verify_gate, nextRole: NIGHTSHIFT_ROLES.compile_morning_report },
      }),
      toolStep("compile_morning_report", compileMorningReportTool, {
        label: "MorningBriefing: compile morning report",
        description: "Role MorningBriefing compiles the typed Morning Report and Markdown.",
        config: { role: NIGHTSHIFT_ROLES.compile_morning_report },
      }),
    ],
    edges: [
      workflowEdge("ingest_backlog", "plan_patch"),
      workflowEdge("plan_patch", "execute_fix"),
      workflowEdge("execute_fix", "verify_gate"),
      workflowEdge("verify_gate", "compile_morning_report"),
    ],
  });

  void createOmniModel;

  return workflow;
}

export function describeQualityGateCondition(condition: QualityGateCondition): string {
  const comparator = condition.comparator ?? "";
  const threshold = condition.errorThreshold ?? "";
  const actual = condition.actualValue ?? "n/a";
  const parts = [condition.metric];
  if (comparator && threshold) {
    parts.push(`${actual} vs ${comparator} ${threshold}`);
  } else {
    parts.push(`actual=${actual}`);
  }
  parts.push(condition.status);
  return parts.join(" ");
}

export function summarizeQualityGate(
  result: QualityGateResult,
  attempts: number,
): QualityGateReport {
  const conditions = result.computed ? result.conditions : [];
  const failingConditions = conditions
    .filter((condition) => condition.status !== "OK")
    .map((condition) => describeQualityGateCondition(condition));
  if (!result.computed) {
    return {
      verdict: "NOT_COMPUTED",
      status: "NOT_COMPUTED",
      readyForMerge: false,
      attempts,
      conditions,
      failingConditions,
      ...(result.reason ? { reason: result.reason } : {}),
    };
  }
  const passed = result.passed && result.status === "OK";
  return {
    verdict: passed ? "PASSED" : "FAILED",
    status: result.status,
    readyForMerge: passed,
    attempts,
    conditions,
    failingConditions,
    ...(!passed && failingConditions.length === 0
      ? { reason: `quality gate returned status=${result.status} with no failing conditions listed` }
      : {}),
  };
}

async function defaultPushBranch(repoRoot: string, branch: string): Promise<void> {
  try {
    const local = await execFileAsync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
      cwd: repoRoot,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (local.stdout.trim().length > 0) {
      await execFileAsync("git", ["push", "-u", "origin", branch], {
        cwd: repoRoot,
        maxBuffer: 4 * 1024 * 1024,
      });
      return;
    }
  } catch {
    // Branch does not exist locally yet; fall through to HEAD:refs/heads/<branch>.
  }
  await execFileAsync("git", ["push", "-u", "origin", `HEAD:refs/heads/${branch}`], {
    cwd: repoRoot,
    maxBuffer: 4 * 1024 * 1024,
  });
}

async function defaultEnsureDraftPr(
  repoRoot: string,
  request: DraftPrRequest,
): Promise<DraftPrInfo | undefined> {
  const existing = await execFileAsync("gh", ["pr", "list", "--head", request.branch, "--json", "url,number,state"], {
    cwd: repoRoot,
    maxBuffer: 4 * 1024 * 1024,
  });
  const parsed = JSON.parse(existing.stdout) as Array<{ url?: string; number?: number; state?: string }>;
  const openPr = parsed.find((item) => item.state === "OPEN" && typeof item.url === "string");
  if (openPr?.url !== undefined) {
    return {
      url: openPr.url,
      ...(typeof openPr.number === "number" ? { number: openPr.number } : {}),
      created: false,
      draft: false,
    };
  }
  const created = await execFileAsync(
    "gh",
    ["pr", "create", "--draft", "--base", request.base, "--head", request.branch, "--title", request.title, "--body", request.body],
    { cwd: repoRoot, maxBuffer: 4 * 1024 * 1024 },
  );
  const url = created.stdout.trim().split(/\s+/).find((token: string) => token.startsWith("http")) ?? created.stdout.trim();
  if (!url.startsWith("http")) {
    return undefined;
  }
  return { url, created: true, draft: true };
}

async function pollQualityGate(
  client: SonarClientLike,
  options: {
    projectKey: string;
    branch: string;
    pullRequest?: string;
    attempts: number;
    intervalMs: number;
    sleep: (ms: number) => Promise<void>;
    signal?: AbortSignal;
  },
): Promise<QualityGateReport> {
  const fetchGate = client.fetchQualityGateStatus;
  if (fetchGate === undefined) {
    return summarizeQualityGate(
      {
        computed: false,
        status: "NOT_COMPUTED",
        passed: false,
        conditions: [],
        reason: "sonar client does not expose fetchQualityGateStatus",
      },
      0,
    );
  }
  const maxAttempts = Math.max(1, Math.floor(options.attempts));
  let lastReport: QualityGateReport | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (options.signal?.aborted) break;
    try {
      const result = await fetchGate.call(client, {
        projectKey: options.projectKey,
        branch: options.branch,
        ...(options.pullRequest !== undefined ? { pullRequest: options.pullRequest } : {}),
      });
      lastReport = summarizeQualityGate(result, attempt);
      if (lastReport.verdict !== "NOT_COMPUTED") {
        return lastReport;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      lastReport = summarizeQualityGate(
        {
          computed: false,
          status: "NOT_COMPUTED",
          passed: false,
          conditions: [],
          reason: `quality gate fetch failed: ${message}`,
        },
        attempt,
      );
    }
    if (attempt < maxAttempts) {
      await options.sleep(options.intervalMs * attempt);
    }
  }
  return (
    lastReport ??
    summarizeQualityGate(
      {
        computed: false,
        status: "NOT_COMPUTED",
        passed: false,
        conditions: [],
        reason: "quality gate polling aborted before any attempt",
      },
      0,
    )
  );
}

export async function runNightshift(options: NightshiftOptions): Promise<NightshiftRunResult> {
  const repoRoot = resolve(options.repoRoot);
  const projectKey = options.projectKey;
  const repo = options.repo ?? repoRoot;
  const dryRun = options.dryRun ?? false;
  const branch = options.branch ?? "main";
  const effectiveBranch = branch;
  const policy = options.policy ?? (await loadPolicy());
  const runsDir = options.runsDir ?? join(repoRoot, ".nightwatch", "runs");
  const runId = `nightshift-${Date.now()}`;
  const checkpointPath = options.checkpointPath ?? join(runsDir, `${runId}.checkpoint.json`);
  const reportJsonPath = join(runsDir, `${runId}.morning-report.json`);
  const reportMarkdownPath = join(runsDir, `${runId}.morning-report.md`);
  const logPath = options.logPath ?? join(repoRoot, "runs", "night-shift.log");
  const sonarClient: SonarClientLike = options.sonarClient ?? new SonarClient();
  const tirionWorker: TirionWorkerFn = options.tirionWorker ?? runTirionWorker;
  const ticketTimeoutSecRaw = options.ticketTimeoutSec ?? options.timeoutSec ?? 300;
  if (!Number.isFinite(ticketTimeoutSecRaw) || ticketTimeoutSecRaw <= 0) {
    throw new Error(`Invalid ticket timeout: ${String(ticketTimeoutSecRaw)}`);
  }
  const ticketTimeoutSec = Math.floor(ticketTimeoutSecRaw);
  const shiftHoursRaw = options.shiftHours ?? 0;
  if (!Number.isFinite(shiftHoursRaw) || shiftHoursRaw < 0) {
    throw new Error(`Invalid shift hours: ${String(shiftHoursRaw)}`);
  }
  const pollMinutesRaw = options.pollMinutes ?? 15;
  if (!Number.isFinite(pollMinutesRaw) || pollMinutesRaw <= 0) {
    throw new Error(`Invalid poll minutes: ${String(pollMinutesRaw)}`);
  }
  const pollMs = pollMinutesRaw * 60_000;
  const ticketsPerCycleRaw = options.ticketsPerCycle ?? 2;
  if (!Number.isFinite(ticketsPerCycleRaw) || ticketsPerCycleRaw < 1) {
    throw new Error(`Invalid tickets per cycle: ${String(ticketsPerCycleRaw)}`);
  }
  const ticketsPerCycle = Math.floor(ticketsPerCycleRaw);
  const cooldownSecRaw = options.cooldownSec ?? 90;
  if (!Number.isFinite(cooldownSecRaw) || cooldownSecRaw < 0) {
    throw new Error(`Invalid cooldown seconds: ${String(cooldownSecRaw)}`);
  }
  const cooldownMs = cooldownSecRaw * 1000;
  const tirionBinary = options.tirionBinary ?? "tirion";
  const now = options.now ?? (() => Date.now());
  const shiftPacingEnabled = shiftHoursRaw > 0 && !dryRun;
  let shiftDeadlineMs = shiftPacingEnabled ? now() + shiftHoursRaw * 3600_000 : undefined;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms)));
  const gitDiffStat = options.gitDiffStat ?? readGitWorkingTreeDiffStat;
  const gitStateSnapshot = options.gitStateSnapshot ?? readGitStateSnapshot;
  const logger = new NightshiftLogger(logPath, {
    secrets: [process.env.SONAR_TOKEN ?? "", process.env.GITHUB_TOKEN ?? "", process.env.GH_TOKEN ?? ""],
  });
  const log = (message: string): Promise<void> => logger.log(message);
  const checkpointStore = new AtomicCheckpointStore(checkpointPath);

  let state = createInitialState(runId);
  let cycle = 0;
  let output: AgentWorkflowRunOutput | undefined;
  let failure: { failedNodeId: string; errorMessage: string } | undefined;
  let aborted = false;

  const priorOutcomes: MorningReportTicket[] = [];
  if (options.resume) {
    await mkdir(dirname(logPath), { recursive: true });
    const saved = await checkpointStore.load();
    if (saved?.shift?.deadlineEpochMs !== undefined && shiftPacingEnabled) {
      shiftDeadlineMs = saved.shift.deadlineEpochMs;
      const remainingMs = Math.max(0, saved.shift.deadlineEpochMs - now());
      cycle = saved.shift.cycle ?? 0;
      const savedCompletedCount = Array.isArray(saved.shift.outcomes)
        ? saved.shift.outcomes.filter((item) => item !== null && typeof item === "object" && (item as MorningReportTicket).action !== "planned").length
        : 0;
      await log(`resume loaded checkpoint deadlineRemainingMs=${remainingMs} cycle=${cycle} completedTickets=${savedCompletedCount}`);
    }
    if (Array.isArray(saved?.shift?.outcomes)) {
      for (const item of saved.shift.outcomes) {
        if (
          item !== null &&
          typeof item === "object" &&
          typeof (item as MorningReportTicket).ticketId === "string" &&
          (item as MorningReportTicket).action !== "planned"
        ) {
          priorOutcomes.push(item as MorningReportTicket);
        }
      }
      state.outcomes = [...priorOutcomes];
    }
  }

  const abortSignal = options.signal;
  const stopRequested = (): boolean => aborted || abortSignal?.aborted === true;
  if (abortSignal) {
    abortSignal.addEventListener("abort", () => {
      aborted = true;
      void log("graceful stop requested");
    }, { once: true });
  }

  const workflow = createNightshiftWorkflow({
    repoRoot,
    projectKey,
    repo,
    dryRun,
    branch,
    ...(options.pullRequest !== undefined ? { pullRequest: options.pullRequest } : {}),
    policy,
    sonarClient,
    tirionWorker,
    ticketTimeoutSec,
    tirionBinary,
    state,
    log,
    gitDiffStat,
    gitStateSnapshot,
    testTimeoutMs: options.testTimeoutMs ?? 120_000,
    ...(options.testCmd !== undefined ? { testCmd: options.testCmd } : {}),
    ...(options.runTestCommand !== undefined ? { runTestCommand: options.runTestCommand } : {}),
    ...(options.perTicketCommit !== undefined ? { perTicketCommit: options.perTicketCommit } : {}),
    now,
    sleep,
    ...(abortSignal !== undefined ? { signal: abortSignal } : {}),
    shiftDeadlineMs: shiftPacingEnabled ? shiftDeadlineMs : undefined,
    shiftHoursPacingEnabled: false,
    retryTicketOnce: true,
    ticketsPerCycle,
    cooldownMs,
    priorOutcomes,
    onTicketOutcome: async (ticket, allOutcomes) => {
      state.outcomes = allOutcomes;
      await checkpointStore.save({
        runId,
        phase: "ticket_completed",
        completedNodeIds: ["execute_fix"],
        nextNodeIds: ["verify_gate", "compile_morning_report"],
        ticketStates: recordTicketStates(allOutcomes),
        shift: {
          ...(shiftDeadlineMs !== undefined ? { deadlineEpochMs: shiftDeadlineMs } : {}),
          cycle,
          outcomes: allOutcomes.filter((outcome) => outcome.action !== "planned"),
        },
      });
      await log(`checkpoint ticket=${ticket.ticketId.slice(0, 12)} action=${ticket.action} saved=true`);
    },
  });

  const toolRegistry = new ToolRegistry({ validateInput: true });
  for (const item of workflow.tools) {
    toolRegistry.register(item);
  }
  const runtime = new OmegaRuntime({ tools: toolRegistry });
  const runner = new AgentWorkflowRunner({
    runtime,
    journal: false,
    onEvent: async (event) => {
      if (isCheckpointEvent(event) && event.checkpoint) {
        await checkpointStore.save(
          mapCheckpointToData(event.checkpoint, runId, state.outcomes, {
            ...(shiftDeadlineMs !== undefined ? { deadlineEpochMs: shiftDeadlineMs } : {}),
            cycle,
            outcomes: state.outcomes.filter((outcome) => outcome.action !== "planned"),
          }),
        );
        await log(`checkpoint phase=${event.checkpoint.phase} completed=${event.checkpoint.completedNodeIds.join(",") || "none"}${event.checkpoint.phase === "failed" ? ` preservedTickets=${state.outcomes.filter((outcome) => outcome.action !== "planned").length}` : ""}`);
      }
      if (event.kind === "workflow.step.failed") {
        const failedNodeId = event.nodeId ?? "unknown";
        const errorMessage = event.error ?? event.step?.error ?? "unknown error";
        state.failure = { failedNodeId, errorMessage };
        await log(`step failed node=${failedNodeId} error=${errorMessage}`);
      }
      if (event.kind === "workflow.failed") {
        const failedNodeId = state.failure?.failedNodeId ?? "unknown";
        const errorMessage = event.error ?? state.failure?.errorMessage ?? "workflow failed";
        state.failure = { failedNodeId, errorMessage };
        await log(`workflow failed failedNodeId=${failedNodeId} error=${errorMessage}`);
      }
    },
  });

  const runOnce = async (inputSignal?: AbortSignal): Promise<AgentWorkflowRunOutput> => {
    const runInput: AgentWorkflowRunInput = {
      input: { projectKey, branch, dryRun },
      metadata: { runId, projectKey, branch, dryRun, cycle, ticketsPerCycle, cooldownMs },
      ...(inputSignal !== undefined ? { signal: inputSignal } : {}),
    };
    return runner.run(workflow.workflow, runInput);
  };

  await mkdir(dirname(logPath), { recursive: true });
  await log(`run ${runId} starting projectKey=${projectKey} branch=${branch} dryRun=${dryRun} shiftHours=${shiftHoursRaw} ticketTimeoutSec=${ticketTimeoutSec} pollMinutes=${pollMinutesRaw} ticketsPerCycle=${ticketsPerCycle} cooldownSec=${cooldownSecRaw} resume=${options.resume === true}`);

  try {
    while (!stopRequested()) {
      cycle += 1;
      const cycleStartedAt = now();
      Object.assign(state, createInitialState(runId));
      state.outcomes = [...priorOutcomes];
      output = await runOnce(abortSignal);
      if (state.outcomes.length > 0) {
        const completed = state.outcomes.filter((outcome) => outcome.action !== "planned");
        priorOutcomes.length = 0;
        priorOutcomes.push(...completed);
      }
      const cycleTickets = state.report?.tickets.length ?? state.outcomes.length;
      await log(`cycle ${cycle} finished status=${output.status} tickets=${cycleTickets}`);

      if (output.status === "failed" || output.status === "refused") {
        failure = state.failure ?? {
          failedNodeId: "unknown",
          errorMessage: `workflow ended with status ${output.status}`,
        };
        break;
      }

      if (!shiftPacingEnabled || stopRequested()) break;
      if (shiftDeadlineMs !== undefined && now() >= shiftDeadlineMs) break;

      const waitMs = Math.max(0, pollMs - (now() - cycleStartedAt));
      const cappedWaitMs = shiftDeadlineMs !== undefined ? Math.min(waitMs, Math.max(0, shiftDeadlineMs - now())) : waitMs;
      await log(`heartbeat cycle=${cycle} state=idle waitingMs=${cappedWaitMs} deadlineRemainingMs=${shiftDeadlineMs !== undefined ? Math.max(0, shiftDeadlineMs - now()) : "none"}`);
      if (cappedWaitMs > 0) {
        await sleep(cappedWaitMs);
      }
      if (stopRequested()) break;
      if (shiftDeadlineMs !== undefined && now() >= shiftDeadlineMs) break;
    }
  } finally {
    if (shiftPacingEnabled && stopRequested()) {
      await log(`graceful shutdown requested; compiling final morning report at cycle=${cycle}`);
    }
    await log(`shift loop ended cycles=${cycle} status=${output?.status ?? "not_started"} stopRequested=${stopRequested()}`);
  }

  const finalStatus = failure !== undefined ? "failed" : output?.status ?? "failed";
  const finalFailure = failure ?? (output === undefined ? {
    failedNodeId: "runner",
    errorMessage: "nightshift runner did not execute a cycle",
  } : undefined);
  const latestState = state;

  let draftPr: DraftPrInfo | undefined;
  let qualityGate: QualityGateReport | undefined;
  let draftPrBranch: string | undefined;
  if (options.openDraftPr && !dryRun && finalFailure === undefined) {
    const pushBranch = options.pushBranch ?? defaultPushBranch;
    const ensureDraftPr = options.ensureDraftPr ?? defaultEnsureDraftPr;
    const baseBranch = options.baseBranch ?? "main";
    const shiftBranch = effectiveBranch;
    const patchedCount = latestState.outcomes.filter((ticket) => ticket.action === "patched").length;
    const protectedBranch = shiftBranch === "main" || shiftBranch === "master";
    const sameAsBase = shiftBranch === baseBranch;
    if (patchedCount === 0) {
      await log("draft pr skipped reason=no patched tickets in this shift");
    } else if (protectedBranch || sameAsBase) {
      await log(
        `draft pr skipped reason=branch ${shiftBranch} is protected (main/master) or equals base ${baseBranch}; pass a dedicated shift branch (for example --branch nightshift/${runId})`,
      );
    } else {
      let pushed = false;
      try {
        await pushBranch(repoRoot, shiftBranch);
        pushed = true;
        await log(`pushed branch=${shiftBranch} base=${baseBranch} commits=${patchedCount}`);
        draftPr = await ensureDraftPr(repoRoot, {
          branch: shiftBranch,
          base: baseBranch,
          title: `Nightshift ${runId}: ${patchedCount} ticket(s)`,
          body: `Nightshift run ${runId} (${projectKey}). Patched ${patchedCount} ticket(s). This PR is draft until the SonarCloud Quality Gate returns OK.`,
        });
        if (draftPr !== undefined) {
          await log(`draft pr url=${draftPr.url}${draftPr.number !== undefined ? ` number=${draftPr.number}` : ""} created=${draftPr.created} draft=${draftPr.draft}`);
        } else {
          await log("draft pr could not be created or confirmed");
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await log(`draft pr failed error=${message}`);
        if (!pushed) {
          qualityGate = summarizeQualityGate(
            {
              computed: false,
              status: "NOT_COMPUTED",
              passed: false,
              conditions: [],
              reason: `branch push failed: ${message}`,
            },
            0,
          );
          await log(`quality gate verdict=NOT_COMPUTED reason=${qualityGate.reason ?? "push failed"}`);
        }
      }
      if (qualityGate === undefined) {
        const pollAttempts = options.qualityGatePollAttempts ?? 5;
        const pollIntervalMs = options.qualityGatePollIntervalMs ?? 10_000;
        const prNumber = draftPr?.number !== undefined ? String(draftPr.number) : options.pullRequest;
        qualityGate = await pollQualityGate(sonarClient, {
          projectKey,
          branch: shiftBranch,
          ...(prNumber !== undefined ? { pullRequest: prNumber } : {}),
          attempts: pollAttempts,
          intervalMs: pollIntervalMs,
          sleep,
          ...(abortSignal !== undefined ? { signal: abortSignal } : {}),
        });
        await log(
          `quality gate verdict=${qualityGate.verdict} status=${qualityGate.status} readyForMerge=${qualityGate.readyForMerge} attempts=${qualityGate.attempts} failing=${qualityGate.failingConditions.join(";") || "none"}${qualityGate.reason ? ` reason=${qualityGate.reason}` : ""}`,
        );
      }
      draftPrBranch = shiftBranch;
    }
  }
  const report = summarizeReport(
    runId,
    projectKey,
    draftPrBranch ?? branch,
    options.pullRequest,
    dryRun,
    policy,
    latestState.outcomes,
    latestState.outcomes.reduce<TokenTelemetry>((total, ticket) => {
      if (!ticket.tokenTelemetry) return total;
      return {
        inputTokens: total.inputTokens + ticket.tokenTelemetry.inputTokens,
        outputTokens: total.outputTokens + ticket.tokenTelemetry.outputTokens,
        reasoningOutputTokens: total.reasoningOutputTokens + ticket.tokenTelemetry.reasoningOutputTokens,
        totalTokens: total.totalTokens + ticket.tokenTelemetry.totalTokens,
        source: total.source === "reported" ? "reported" : ticket.tokenTelemetry.source,
      };
    }, emptyTokenTelemetry()),
    finalFailure,
    draftPr,
    qualityGate,
  );
  await mkdir(runsDir, { recursive: true });
  await mkdir(dirname(reportJsonPath), { recursive: true });
  await writeFile(reportJsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  await writeFile(reportMarkdownPath, renderMorningReportMarkdown(report), "utf8");
  await log(`run ${runId} completed status=${finalStatus} patched=${report.summary.patched} no_change=${report.summary.no_change} quarantined=${report.summary.quarantined} failed=${report.summary.failed} planned=${report.summary.planned} report=${reportMarkdownPath}`);

  return {
    runId,
    status: finalStatus,
    dryRun,
    checkpointPath,
    reportJsonPath,
    reportMarkdownPath,
    logPath,
    report,
    ...(finalFailure !== undefined ? { failure: finalFailure } : {}),
    workflowRunOutput: {
      status: output?.status ?? "failed",
      supersteps: output?.supersteps ?? 0,
      checkpoints: output?.checkpoints.length ?? 0,
    },
  };
}
