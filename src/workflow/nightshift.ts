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
  AgentWorkflowStreamEvent,
  JsonObject,
  OmegaWorkflow,
  ToolDefinition,
} from "@future-agi/omega-core";
import { createOmniModel } from "../config/model.ts";
import { evaluatePatchPolicy, loadPolicy } from "../policy/policy.ts";
import type { Policy } from "../policy/policy.ts";
import { AtomicCheckpointStore } from "../recovery/checkpoint.ts";
import type { CheckpointData, TicketState } from "../recovery/checkpoint.ts";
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
}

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
  report: MorningReport;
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
  ];

  if (report.tickets.length === 0) {
    lines.push("_No issues or hotspots found._");
  } else {
    lines.push("| Ticket | Issue | Rule | File | Action | Reasons |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const ticket of report.tickets) {
      const reasonText = ticket.reasons.join("; ").replace(/\|/g, "\\|");
      lines.push(
        `| ${ticket.ticketId.slice(0, 12)} | ${ticket.issueKey} | ${ticket.rule} | ${ticket.filePath} | ${ticket.action} | ${reasonText} |`,
      );
    }
  }

  lines.push("");
  return lines.join("\n");
}

function isCheckpointEvent(event: AgentWorkflowStreamEvent): boolean {
  return event.kind === "workflow.checkpointed";
}

function mapCheckpointToData(
  checkpoint: AgentWorkflowCheckpoint,
  runId: string,
  tickets: MorningReportTicket[],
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
  timeoutSec: number;
  tirionBinary: string;
  state: WorkflowState;
}): OmegaWorkflow {
  const { repoRoot, projectKey, repo, dryRun, branch, pullRequest, policy, sonarClient, tirionWorker, timeoutSec, tirionBinary, state } = options;

  const ingestBacklogTool = tool({
    name: "ingest_backlog",
    description: "Fetch open SonarQube issues and security hotspots and build deterministic backlog items.",
    inputSchema: { type: "object", additionalProperties: true },
    execute: async (): Promise<{ backlog: BacklogItem[] }> => {
      const sonarQuery = { branch, ...(pullRequest !== undefined ? { pullRequest } : {}) };
      const [issuesResponse, hotspotsResponse] = await Promise.all([
        sonarClient.fetchOpenIssues(projectKey, sonarQuery),
        sonarClient.fetchSecurityHotspots(projectKey, sonarQuery),
      ]);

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
      const outcomes: MorningReportTicket[] = [];
      for (const plan of state.plans) {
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

        const prompt = [
          `Fix SonarQube issue ${plan.issueKey} (${plan.rule}) in ${plan.filePath}.`,
          `Message: ${plan.message}`,
          `Repository: ${repo}`,
          `Project: ${projectKey}`,
          `Do not touch forbidden paths: ${policy.forbiddenPrefixes.join(", ")}`,
          `Keep changes minimal (<= ${policy.maxFiles} files, <= ${policy.maxDiffLines} diff lines).`,
        ].join("\n");

        const workerResult = await tirionWorker({
          repoRoot,
          prompt,
          timeoutSec,
          tirionBinary,
        });
        state.workerResults[plan.ticketId] = workerResult;

        const parsed = workerResult.parsed;
        const succeeded =
          workerResult.status === "succeeded" &&
          (parsed === undefined || parsed.outcome.status === "success");

        outcomes.push({
          ticketId: plan.ticketId,
          issueKey: plan.issueKey,
          rule: plan.rule,
          filePath: plan.filePath,
          severity: plan.severity,
          action: succeeded ? "patched" : workerResult.status === "timed_out" || workerResult.status === "cancelled" ? "failed" : "quarantined",
          reasons: succeeded
            ? plan.reasons
            : [(workerResult.parseError ?? (parsed?.final_text || workerResult.summary)) || `worker status: ${workerResult.status}`],
          workerStatus: workerResult.status,
          workerSummary: workerResult.summary,
        });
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
      const report = summarizeReport(
        state.runId,
        projectKey,
        branch,
        pullRequest,
        dryRun,
        policy,
        state.outcomes,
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
  const sonarClient: SonarClientLike = options.sonarClient ?? new SonarClient();
  const tirionWorker: TirionWorkerFn = options.tirionWorker ?? runTirionWorker;
  const timeoutSec = options.timeoutSec ?? 300;
  const tirionBinary = options.tirionBinary ?? "tirion";
  const state = createInitialState(runId);
  const checkpointStore = new AtomicCheckpointStore(checkpointPath);

  const omegaWorkflow = createNightshiftWorkflow({
    repoRoot,
    projectKey,
    repo,
    dryRun,
    branch,
    ...(options.pullRequest !== undefined ? { pullRequest: options.pullRequest } : {}),
    policy,
    sonarClient,
    tirionWorker,
    timeoutSec,
    tirionBinary,
    state,
  });

  const toolRegistry = new ToolRegistry({ validateInput: true });
  for (const item of omegaWorkflow.tools) {
    toolRegistry.register(item);
  }

  const runtime = new OmegaRuntime({ tools: toolRegistry });
  const runner = new AgentWorkflowRunner({
    runtime,
    journal: false,
    onEvent: async (event) => {
      if (isCheckpointEvent(event) && event.checkpoint) {
        await checkpointStore.save(mapCheckpointToData(event.checkpoint, runId, state.outcomes));
      }
    },
  });

  let output = await runner.run(omegaWorkflow.workflow, {
    input: { projectKey, branch, dryRun },
    metadata: { runId, projectKey, branch, dryRun },
  });

  if (options.resume) {
    const saved = await checkpointStore.load();
    if (saved) {
      const lastCheckpoint = output.checkpoints[output.checkpoints.length - 1];
      if (lastCheckpoint && output.status !== "succeeded") {
        output = await runner.resume(omegaWorkflow.workflow, { input: { projectKey, branch, dryRun } }, {
          checkpoint: lastCheckpoint,
          previousSteps: output.steps,
          previousCheckpoints: output.checkpoints,
        });
      }
    }
  }

  const report = state.report ?? summarizeReport(runId, projectKey, branch, options.pullRequest, dryRun, policy, state.outcomes);
  await mkdir(runsDir, { recursive: true });
  await mkdir(dirname(reportJsonPath), { recursive: true });
  await writeFile(reportJsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  await writeFile(reportMarkdownPath, renderMorningReportMarkdown(report), "utf8");

  return {
    runId,
    status: output.status,
    dryRun,
    checkpointPath,
    reportJsonPath,
    reportMarkdownPath,
    report,
    workflowRunOutput: {
      status: output.status,
      supersteps: output.supersteps,
      checkpoints: output.checkpoints.length,
    },
  };
}
