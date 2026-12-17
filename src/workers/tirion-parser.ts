export interface TirionToolCall {
  name: string;
  [key: string]: unknown;
}

export interface TirionUsageTurn {
  input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
  total_tokens?: number;
  [key: string]: unknown;
}

export interface TirionUsage {
  turn: TirionUsageTurn;
  [key: string]: unknown;
}

export interface TirionParsedResult {
  session_id: string;
  outcome: {
    status: string;
    [key: string]: unknown;
  };
  exit_code: number;
  exit_classification: string;
  final_text: string;
  stop_reason: string;
  tools: TirionToolCall[];
  permissions: string[];
  usage: TirionUsage;
  sandbox_degraded: boolean;
  approval_bypass: boolean;
}

export interface TirionParseOptions {
  stdout: string;
  stderr?: string;
  exitCode?: number;
}

export function parseTirionResult(input: string | TirionParseOptions): TirionParsedResult {
  const stdout = typeof input === "string" ? input : input.stdout;
  const stderr = typeof input === "string" ? "" : (input.stderr ?? "");
  const combined = `${stdout}\n${stderr}`;
  const lines = combined.split(/\r?\n/);

  const permissions: string[] = [];
  for (const line of lines) {
    const permissionMatch = /permission:/i.exec(line);
    if (permissionMatch) {
      const value = line.slice(permissionMatch.index + "permission:".length).trim();
      if (value.length > 0) {
        permissions.push(value);
      }
    }
  }

  const jsonObject = extractSchemaV1Json(stdout) ?? extractSchemaV1Json(stderr);
  if (!jsonObject) {
    throw new Error("Unable to extract schema_version 1 Tirion result JSON from output");
  }

  return {
    session_id: String(jsonObject.session_id ?? ""),
    outcome: {
      ...(typeof jsonObject.outcome === "object" && jsonObject.outcome !== null
        ? (jsonObject.outcome as Record<string, unknown>)
        : {}),
      status: String(
        (jsonObject.outcome as { status?: unknown } | undefined)?.status ?? "unknown",
      ),
    },
    exit_code: typeof jsonObject.exit_code === "number" ? jsonObject.exit_code : 0,
    exit_classification: String(jsonObject.exit_classification ?? ""),
    final_text: String(jsonObject.final_text ?? ""),
    stop_reason: String(jsonObject.stop_reason ?? ""),
    tools: Array.isArray(jsonObject.tools) ? (jsonObject.tools as TirionToolCall[]) : [],
    permissions,
    usage: {
      ...(typeof jsonObject.usage === "object" && jsonObject.usage !== null
        ? (jsonObject.usage as Record<string, unknown>)
        : {}),
      turn: normalizeUsageTurn(
        (jsonObject.usage as { turn?: Record<string, unknown> } | undefined)?.turn,
      ),
    },
    sandbox_degraded: Boolean(jsonObject.sandbox_degraded),
    approval_bypass: Boolean(jsonObject.approval_bypass),
  };
}

function normalizeUsageTurn(raw: Record<string, unknown> | undefined): TirionUsageTurn {
  return {
    ...(raw ?? {}),
    input_tokens: typeof raw?.input_tokens === "number" ? raw.input_tokens : 0,
    output_tokens: typeof raw?.output_tokens === "number" ? raw.output_tokens : 0,
    reasoning_output_tokens:
      typeof raw?.reasoning_output_tokens === "number" ? raw.reasoning_output_tokens : 0,
  };
}

function extractSchemaV1Json(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }

  const direct = tryParseSchemaV1(trimmed);
  if (direct) {
    return direct;
  }

  const startIndices: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "{") {
      startIndices.push(i);
    }
  }

  for (const start of startIndices) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          const candidate = text.slice(start, i + 1);
          const parsed = tryParseSchemaV1(candidate);
          if (parsed) {
            return parsed;
          }
          break;
        }
      }
    }
  }

  return null;
}

function tryParseSchemaV1(candidate: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(candidate) as unknown;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as { schema_version?: unknown }).schema_version === 1
    ) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}
