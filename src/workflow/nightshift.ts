import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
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
  OmegaWorkflow,
  ToolDefinition,
} from "@future-agi/omega-core";
import { createOmniModel } from "../config/model.ts";
import { NightshiftLogger } from "../logging/nightshift-log.ts";
import { evaluatePatchPolicy, loadPolicy } from "../policy/policy.ts";
import type { Policy } from "../policy/policy.ts";
import { AtomicCheckpointStore } from "../recovery/checkpoint.ts";
import type { CheckpointData, CheckpointShiftState, TicketState } from "../recovery/checkpoint.ts";
import { readGitWorkingTreeDiffStat } from "../recovery/git-diff.ts";
import type { GitDiffStatFn } from "../recovery/git-diff.ts";
import { SonarClient } from "../sonar/client.ts";
import type { SonarHotspot, SonarIssue } from "../sonar/client.ts";
import { generateTicketId } from "../tickets/id.ts";
import { runTirionWorker } from "../workers/tirion.ts";
import type { TirionWorkerResult } from "../workers/tirion.ts";

export interface SonarClientLike {
  fetchOpenIssues(
    projectKey: string,
    options?: { pageSize?: number; page?: number; branch?: string; pullRequest?: string },
  ): Promise<{ total: number; issues: SonarIssue[] }>;
  fetchSecurityHotspots(
    projectKey: string,
    options?: { pageSize?: number; page?: number; branch?: string; pullRequest?: string },
  ): Promise<{ paging: { total: number }; hotspots: SonarHotspot[] }>;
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
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  signal?: AbortSignal;
}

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
  action: "patched" | "quarantined" | "failed" | "planned";
  reasons: string[];
  workerStatus?: string;
  workerSummary?: string;
  prUrl?: string;
  diffStats?: PatchDiffStats;
  tokenTelemetry?: TokenTelemetry;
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
  telemetry: {
    tokens: TokenTelemetry;
    pricing: "unpriced";
    note: string;
  };
  summary: {
    total: number;
    patched: number;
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
    telemetry: {
      tokens,
      pricing: "unpriced",
      note: "token cost rate is unavailable; usage is reported without a price",
    },
    summary: {
      total: tickets.length,
      patched: tickets.filter((t) => t.action === "patched").length,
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

  lines.push(
    "## Summary",
    "",
    `- Total: ${report.summary.total}`,
    `- Patched: ${report.summary.patched}`,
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
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  shiftDeadlineMs: number | undefined;
  shiftHoursPacingEnabled: boolean;
  retryTicketOnce?: boolean;
  ticketsPerCycle?: number;
  cooldownMs?: number;
  priorOutcomes?: MorningReportTicket[];
  onTicketOutcome?: (ticket: MorningReportTicket, allOutcomes: MorningReportTicket[]) => Promise<void>;
  logger?: NightshiftLogger;
}): OmegaWorkflow {
  const { repoRoot, projectKey, repo, dryRun, branch, pullRequest, policy, sonarClient, tirionWorker, ticketTimeoutSec, tirionBinary, state, log, gitDiffStat, now, sleep, shiftDeadlineMs, shiftHoursPacingEnabled, retryTicketOnce = false, ticketsPerCycle = Number.POSITIVE_INFINITY, cooldownMs = 0, priorOutcomes = [], onTicketOutcome } = options;
  const shiftBudgetExhausted = (): boolean => shiftDeadlineMs !== undefined && now() >= shiftDeadlineMs;

  const ingestBacklogTool = tool({
    name: "ingest_backlog",
    description: "Fetch open SonarQube issues and security hotspots and build deterministic backlog items.",
    inputSchema: { type: "object", additionalProperties: true },
    execute: async (): Promise<{ backlog: BacklogItem[] }> => {
      const sonarQuery = { branch, ...(pullRequest !== undefined ? { pullRequest } : {}) };
      const [issuesResponseRaw, hotspotsResponse] = await Promise.all([
        sonarClient.fetchOpenIssues(projectKey, sonarQuery),
        sonarClient.fetchSecurityHotspots(projectKey, sonarQuery),
      ]);
      const issuesResponse =
        issuesResponseRaw.total === 0 &&
        issuesResponseRaw.issues.length === 0 &&
        pullRequest === undefined &&
        (branch === "main" || branch === "master")
          ? await sonarClient.fetchOpenIssues(projectKey, {})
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

        const actual = succeeded ? await gitDiffStat(repoRoot) : undefined;
        const telemetry = addUsageToTelemetry(emptyTokenTelemetry(), parsed);

        const action = succeeded ? "patched" : "failed";
        const failureReason =
          workerResult.parseError ??
          (parsed
            ? `tirion outcome=${parsed.outcome.status} exit_code=${parsed.exit_code} stop_reason=${parsed.stop_reason} final_text=${parsed.final_text}`
            : undefined) ??
          (workerResult.summary || `worker status: ${workerResult.status}`);

        const stderrHint = !succeeded && workerResult.stderr.trim()
          ? ` stderr=${workerResult.stderr.trim().replace(/\s+/g, " ").slice(0, 240)}`
          : "";
        await log(
          `finished ticket ${plan.ticketId.slice(0, 12)} status=${workerResult.status} action=${action} durationMs=${workerResult.durationMs} reason=${failureReason}${stderrHint}`,
        );

        const ticketOutcome: MorningReportTicket = {
          ticketId: plan.ticketId,
          issueKey: plan.issueKey,
          rule: plan.rule,
          filePath: plan.filePath,
          severity: plan.severity,
          action,
          reasons: succeeded
            ? plan.reasons
            : [failureReason],
          workerStatus: workerResult.status,
          workerSummary: workerResult.summary,
          diffStats: {
            estimated: { files: estimatedFiles, diffLines: estimatedDiffLines },
            actual: actual ?? null,
          },
          tokenTelemetry: telemetry,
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
    execute: async (): Promise<{ report: MorningReport; markdown: string }> => {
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
      return { report, markdown };
    },
  });

  const workflow = defineWorkflow({
    id: "nightshift",
    name: "NightWatch Nightshift Workflow",
    description: "Ingest SonarQube backlog, plan and execute policy-guarded fixes, verify gates, and compile a morning report.",
    outputNodeId: "compile_morning_report",
    steps: [
      toolStep("ingest_backlog", ingestBacklogTool, { label: "Ingest backlog" }),
      toolStep("plan_patch", planPatchTool, { label: "Plan patch" }),
      toolStep("execute_fix", executeFixTool, { label: "Execute fix" }),
      toolStep("verify_gate", verifyGateTool, { label: "Verify gate" }),
      toolStep("compile_morning_report", compileMorningReportTool, { label: "Compile morning report" }),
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

export async function runNightshift(options: NightshiftOptions): Promise<NightshiftRunResult> {
  const repoRoot = resolve(options.repoRoot);
  const projectKey = options.projectKey;
  const repo = options.repo ?? repoRoot;
  const dryRun = options.dryRun ?? false;
  const branch = options.branch ?? "main";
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
    now,
    sleep,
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
        await log(`checkpoint phase=${event.checkpoint.phase} completed=${event.checkpoint.completedNodeIds.join(",") || "none"}`);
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
  const report = summarizeReport(
    runId,
    projectKey,
    branch,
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
  );
  await mkdir(runsDir, { recursive: true });
  await mkdir(dirname(reportJsonPath), { recursive: true });
  await writeFile(reportJsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  await writeFile(reportMarkdownPath, renderMorningReportMarkdown(report), "utf8");
  await log(`run ${runId} completed status=${finalStatus} patched=${report.summary.patched} quarantined=${report.summary.quarantined} failed=${report.summary.failed} planned=${report.summary.planned} report=${reportMarkdownPath}`);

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
