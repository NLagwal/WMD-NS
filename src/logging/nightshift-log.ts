import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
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

export function scrubHomePaths(input: string, homeDirectory: string = homedir()): string {
  let normalizedHome = homeDirectory;
  let end = normalizedHome.length;
  while (end > 1 && normalizedHome[end - 1] === "/") {
    end -= 1;
  }
  normalizedHome = normalizedHome.slice(0, end);
  if (normalizedHome.length <= 1) {
    return input;
  }
  return input.split(normalizedHome).join("$HOME");
}

export function formatTimestampedLine(message: string, at: Date = new Date()): string {
  return `${at.toISOString()} ${message}`;
}

export interface NightshiftLoggerOptions {
  secrets?: readonly string[];
  homeDirectory?: string;
}

export class NightshiftLogger {
  readonly filePath: string;
  private readonly secrets: readonly string[];
  private readonly homeDirectory: string;

  constructor(filePath: string, options: NightshiftLoggerOptions = {}) {
    this.filePath = filePath;
    this.secrets = options.secrets ?? [];
    this.homeDirectory = options.homeDirectory ?? homedir();
  }

  async log(message: string): Promise<void> {
    const scrubbed = scrubSecrets(message, this.secrets);
    const safe = formatTimestampedLine(scrubHomePaths(scrubbed, this.homeDirectory));
    await mkdir(dirname(this.filePath), { recursive: true });
    await appendFile(this.filePath, `${safe}\n`, "utf8");
  }
}
