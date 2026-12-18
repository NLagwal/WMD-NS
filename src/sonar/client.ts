export const DEFAULT_SONAR_HOST_URL = "https://sonarcloud.io";

export interface SonarClientOptions {
  hostUrl?: string;
  token?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface SonarUserRef {
  login?: string;
  name?: string;
  avatar?: string;
}

export interface SonarIssue {
  key: string;
  rule: string;
  severity: string;
  component: string;
  project: string;
  line?: number;
  message: string;
  status: string;
  type?: string;
  author?: string;
  creationDate?: string;
  updateDate?: string;
  [key: string]: unknown;
}

export interface SonarIssuesResponse {
  total: number;
  p: number;
  ps: number;
  paging?: {
    pageIndex: number;
    pageSize: number;
    total: number;
  };
  issues: SonarIssue[];
  components?: Array<{ key: string; path?: string; qualifier?: string; name?: string }>;
  facets?: unknown[];
}

export interface SonarHotspot {
  key: string;
  component: string;
  project: string;
  securityCategory: string;
  vulnerabilityProbability: string;
  status: string;
  line?: number;
  message: string;
  ruleKey?: string;
  author?: string;
  creationDate?: string;
  updateDate?: string;
  [key: string]: unknown;
}

export interface SonarHotspotsResponse {
  paging: {
    pageIndex: number;
    pageSize: number;
    total: number;
  };
  hotspots: SonarHotspot[];
  components?: Array<{ key: string; path?: string; qualifier?: string; name?: string }>;
}

export interface QualityGateCondition {
  id?: string;
  metric: string;
  comparator?: string;
  periodIndex?: number;
  errorThreshold?: string;
  actualValue?: string;
  status: string;
  operational?: {
    status: string;
  };
}

export interface QualityGateProjectStatus {
  key: string;
  name?: string;
  branch?: string;
  pullRequest?: string;
  status: "OK" | "ERROR" | "WARN";
  conditions?: QualityGateCondition[];
  periods?: Array<{ index: number; mode: string; date: string; parameter?: string }>;
  ignoredConditions?: boolean;
  caycStatus?: string;
  [key: string]: unknown;
}

export interface QualityGateBranchResponse {
  projectStatus: QualityGateProjectStatus;
}

export interface QualityGatePullRequestResponse {
  projectStatus: {
    status: "OK" | "ERROR" | "WARN";
    conditions?: QualityGateCondition[];
    ignoredConditions?: boolean;
    caycStatus?: string;
    [key: string]: unknown;
  };
}

export type QualityGateResult =
  | {
      computed: true;
      status: QualityGateProjectStatus["status"];
      passed: boolean;
      conditions: QualityGateCondition[];
    }
  | {
      computed: false;
      status: "NOT_COMPUTED";
      passed: false;
      conditions: [];
      reason: string;
    };

export class SonarClientError extends Error {
  readonly statusCode: number | undefined;
  readonly endpoint: string;

  constructor(message: string, options: { statusCode?: number; endpoint: string; cause?: unknown }) {
    super(message);
    this.name = "SonarClientError";
    this.statusCode = options.statusCode;
    this.endpoint = options.endpoint;
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

export class SonarClient {
  private readonly hostUrl: string;
  private readonly token: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: SonarClientOptions = {}) {
    const configuredHost = options.hostUrl ?? process.env.SONAR_HOST_URL ?? DEFAULT_SONAR_HOST_URL;
    let end = configuredHost.length;
    while (end > 0 && configuredHost[end - 1] === "/") {
      end -= 1;
    }
    this.hostUrl = configuredHost.slice(0, end);
    this.token = options.token ?? process.env.SONAR_TOKEN;
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async requestJson<T>(
    endpoint: string,
    params: Record<string, string | undefined>,
  ): Promise<T> {
    if (!this.token) {
      throw new SonarClientError("SONAR_TOKEN environment variable is required", {
        endpoint,
      });
    }

    const url = new URL(`${this.hostUrl}${endpoint}`);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) {
        url.searchParams.set(key, value);
      }
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/json",
    };
    if (this.token.includes(":")) {
      headers.Authorization = `Basic ${Buffer.from(this.token).toString("base64")}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchImpl(url, {
        method: "GET",
        headers,
        signal: controller.signal,
      });

      if (!response.ok) {
        const body = await response.text().catch(() => "");
        const detail = body ? `: ${body.slice(0, 300)}` : "";
        throw new SonarClientError(
          `SonarQube request failed with HTTP ${response.status} for ${endpoint}${detail}`,
          { statusCode: response.status, endpoint },
        );
      }

      return (await response.json()) as T;
    } catch (error) {
      if (error instanceof SonarClientError) {
        throw error;
      }
      if (error instanceof Error && error.name === "AbortError") {
        throw new SonarClientError(
          `SonarQube request timed out after ${this.timeoutMs}ms for ${endpoint}`,
          { endpoint, cause: error },
        );
      }
      throw new SonarClientError(
        `SonarQube request failed for ${endpoint}: ${error instanceof Error ? error.message : String(error)}`,
        { endpoint, cause: error },
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async fetchOpenIssues(
    projectKey: string,
    options: { pageSize?: number; page?: number; branch?: string; pullRequest?: string } = {},
  ): Promise<SonarIssuesResponse> {
    return this.requestJson<SonarIssuesResponse>("/api/issues/search", {
      componentKeys: projectKey,
      resolved: "false",
      statuses: "OPEN,CONFIRMED,REOPENED",
      ps: String(options.pageSize ?? 100),
      p: String(options.page ?? 1),
      branch: options.branch,
      pullRequest: options.pullRequest,
    });
  }

  async fetchSecurityHotspots(
    projectKey: string,
    options: { pageSize?: number; page?: number; branch?: string; pullRequest?: string } = {},
  ): Promise<SonarHotspotsResponse> {
    const params = {
      projectKey,
      ps: String(options.pageSize ?? 100),
      p: String(options.page ?? 1),
      branch: options.branch,
      pullRequest: options.pullRequest,
    };
    try {
      return await this.requestJson<SonarHotspotsResponse>("/api/hotspots/search", params);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (options.branch && !options.pullRequest && msg.includes("HTTP 404")) {
        return this.requestJson<SonarHotspotsResponse>("/api/hotspots/search", {
          projectKey,
          ps: params.ps,
          p: params.p,
        });
      }
      throw error;
    }
  }

  async fetchQualityGateStatus(options: {
    projectKey: string;
    branch?: string;
    pullRequest?: string;
  }): Promise<QualityGateResult> {
    const { projectKey, branch, pullRequest } = options;
    const endpoint = "/api/qualitygates/project_status";
    const params: Record<string, string | undefined> = {
      projectKey,
      branch,
      pullRequest,
    };

    const response = await this.requestJson<
      QualityGateBranchResponse | QualityGatePullRequestResponse
    >(endpoint, params);

    if (!response.projectStatus) {
      return {
        computed: false,
        status: "NOT_COMPUTED",
        passed: false,
        conditions: [],
        reason: "Quality gate status was not computed by SonarQube",
      };
    }

    const projectStatus = response.projectStatus;
    const conditions = projectStatus.conditions ?? [];

    if (branch || pullRequest) {
      const branchLike = projectStatus as QualityGateProjectStatus;
      if (branchLike.status === "ERROR" || branchLike.status === "OK" || branchLike.status === "WARN") {
        return {
          computed: true,
          status: branchLike.status,
          passed: branchLike.status === "OK",
          conditions,
        };
      }
    }

    if (projectStatus.status === "ERROR" || projectStatus.status === "OK" || projectStatus.status === "WARN") {
      return {
        computed: true,
        status: projectStatus.status,
        passed: projectStatus.status === "OK",
        conditions,
      };
    }

    return {
      computed: false,
      status: "NOT_COMPUTED",
      passed: false,
      conditions: [],
      reason: `Quality gate status not computed (status=${String(projectStatus.status)})`,
    };
  }
}
