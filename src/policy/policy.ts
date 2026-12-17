import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export interface Policy {
  maxFiles: number;
  maxDiffLines: number;
  forbiddenPrefixes: string[];
  draftPrOnly: boolean;
  maxResumeRetries: number;
}

export interface PatchFile {
  path: string;
  diffLines: number;
}

export interface PatchCandidate {
  files: PatchFile[];
  totalDiffLines?: number;
}

export type PolicyDecision =
  | { action: "pass"; allowed: true; reasons: string[] }
  | { action: "quarantine"; allowed: false; reasons: string[] };

const DEFAULT_POLICY_PATH = fileURLToPath(
  new URL("./nightwatch.policy.json", import.meta.url),
);

function normalizePath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/^\.\//, "");
}

function isForbiddenPath(filePath: string, forbiddenPrefixes: string[]): boolean {
  const normalized = normalizePath(filePath);
  return forbiddenPrefixes.some((prefix) => {
    if (prefix.endsWith("/")) {
      return normalized.startsWith(prefix);
    }
    return normalized === prefix || normalized.startsWith(`${prefix}/`) || normalized.startsWith(prefix);
  });
}

export async function loadPolicy(policyPath?: string): Promise<Policy> {
  const targetPath = policyPath ?? DEFAULT_POLICY_PATH;
  const raw = await readFile(targetPath, "utf8");
  const parsed = JSON.parse(raw) as Partial<Policy>;

  if (
    typeof parsed.maxFiles !== "number" ||
    typeof parsed.maxDiffLines !== "number" ||
    !Array.isArray(parsed.forbiddenPrefixes) ||
    typeof parsed.draftPrOnly !== "boolean" ||
    typeof parsed.maxResumeRetries !== "number"
  ) {
    throw new Error(`Invalid policy file at ${targetPath}`);
  }

  return {
    maxFiles: parsed.maxFiles,
    maxDiffLines: parsed.maxDiffLines,
    forbiddenPrefixes: parsed.forbiddenPrefixes.map(String),
    draftPrOnly: parsed.draftPrOnly,
    maxResumeRetries: parsed.maxResumeRetries,
  };
}

export function evaluatePatchPolicy(
  candidate: PatchCandidate,
  policy: Policy,
): PolicyDecision {
  const reasons: string[] = [];

  if (candidate.files.length > policy.maxFiles) {
    reasons.push(
      `file count ${candidate.files.length} exceeds maxFiles limit of ${policy.maxFiles}`,
    );
  }

  for (const file of candidate.files) {
    if (isForbiddenPath(file.path, policy.forbiddenPrefixes)) {
      reasons.push(`forbidden path prefix matched: ${file.path}`);
    }
    if (!Number.isFinite(file.diffLines) || file.diffLines < 0) {
      reasons.push(`invalid diff line count for ${file.path}`);
    }
  }

  const totalDiffLines =
    candidate.totalDiffLines ??
    candidate.files.reduce((sum, file) => sum + (Number.isFinite(file.diffLines) ? file.diffLines : 0), 0);

  if (totalDiffLines > policy.maxDiffLines) {
    reasons.push(
      `diff lines ${totalDiffLines} exceeds maxDiffLines limit of ${policy.maxDiffLines}`,
    );
  }

  if (reasons.length > 0) {
    return {
      action: "quarantine",
      allowed: false,
      reasons,
    };
  }

  return {
    action: "pass",
    allowed: true,
    reasons: [
      `patch within limits (${candidate.files.length}/${policy.maxFiles} files, ${totalDiffLines}/${policy.maxDiffLines} diff lines)`,
    ],
  };
}
