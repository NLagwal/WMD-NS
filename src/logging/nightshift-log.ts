import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

export function scrubSecrets(input: string, secrets: readonly string[] = []): string {
  let output = input;
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 4) {
      output = output.split(secret).join("[REDACTED]");
    }
  }
  output = output
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]")
    .replace(/\b(SONAR_TOKEN|GITHUB_TOKEN|GH_TOKEN)\s*([=:])\s*\S+/gi, "$1$2[REDACTED]")
    .replace(/\b(squ_[A-Za-z0-9]{8,}|gh[pousr]_[A-Za-z0-9]{8,})\b/g, "[REDACTED]")
    .replace(/([?&](?:token|key|secret)=)[^&\s]+/gi, "$1[REDACTED]");
  return output;
}

export function formatTimestampedLine(message: string, at: Date = new Date()): string {
  return `${at.toISOString()} ${message}`;
}

export interface NightshiftLoggerOptions {
  secrets?: readonly string[];
}

export class NightshiftLogger {
  readonly filePath: string;
  private readonly secrets: readonly string[];

  constructor(filePath: string, options: NightshiftLoggerOptions = {}) {
    this.filePath = filePath;
    this.secrets = options.secrets ?? [];
  }

  async log(message: string): Promise<void> {
    const safe = formatTimestampedLine(scrubSecrets(message, this.secrets));
    await mkdir(dirname(this.filePath), { recursive: true });
    await appendFile(this.filePath, `${safe}\n`, "utf8");
  }
}
