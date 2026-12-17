import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SONAR_HOST_URL, SonarClient, SonarClientError } from "../src/sonar/client.ts";

function createMockFetch(
  handler: (url: URL, init: RequestInit | undefined) => Response | Promise<Response>,
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
    return handler(url, init);
  }) as typeof fetch;
}

test("SonarClient defaults to sonarcloud.io and fetches open issues and hotspots", async () => {
  const requestedUrls: URL[] = [];
  let authHeader: string | null = null;

  const client = new SonarClient({
    token: "test-token",
    fetchImpl: createMockFetch((url, init) => {
      requestedUrls.push(url);
      authHeader = new Headers(init?.headers).get("Authorization");
      if (url.pathname === "/api/issues/search") {
        return new Response(
          JSON.stringify({
            total: 1,
            p: 1,
            ps: 100,
            issues: [
              {
                key: "issue-1",
                rule: "typescript:S1234",
                severity: "MAJOR",
                component: "project:src/a.ts",
                project: "project",
                line: 10,
                message: "Fix me",
                status: "OPEN",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/api/hotspots/search") {
        return new Response(
          JSON.stringify({
            paging: { pageIndex: 1, pageSize: 100, total: 1 },
            hotspots: [
              {
                key: "hotspot-1",
                component: "project:src/b.ts",
                project: "project",
                securityCategory: "others",
                vulnerabilityProbability: "MEDIUM",
                status: "TO_REVIEW",
                line: 22,
                message: "Review this",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }),
  });

  const issues = await client.fetchOpenIssues("my_project");
  assert.equal(issues.total, 1);
  assert.equal(issues.issues[0]?.key, "issue-1");

  const hotspots = await client.fetchSecurityHotspots("my_project");
  assert.equal(hotspots.paging.total, 1);
  assert.equal(hotspots.hotspots[0]?.key, "hotspot-1");

  assert.equal(requestedUrls[0]?.origin, DEFAULT_SONAR_HOST_URL);
  assert.equal(requestedUrls[0]?.searchParams.get("componentKeys"), "my_project");
  assert.equal(requestedUrls[1]?.searchParams.get("projectKey"), "my_project");
  assert.equal(authHeader, "Bearer test-token");
});

test("SonarClient Quality Gate returns passed for OK status by branch", async () => {
  const client = new SonarClient({
    token: "test-token",
    fetchImpl: createMockFetch((url) => {
      assert.equal(url.pathname, "/api/qualitygates/project_status");
      assert.equal(url.searchParams.get("branch"), "feat/test");
      return new Response(
        JSON.stringify({
          projectStatus: {
            status: "OK",
            conditions: [
              {
                metric: "new_coverage",
                comparator: "LT",
                errorThreshold: "80",
                actualValue: "90",
                status: "OK",
              },
            ],
          },
        }),
        { status: 200 },
      );
    }),
  });

  const result = await client.fetchQualityGateStatus({
    projectKey: "my_project",
    branch: "feat/test",
  });
  assert.equal(result.computed, true);
  assert.equal(result.status, "OK");
  assert.equal(result.passed, true);
  assert.equal(result.conditions.length, 1);
});

test("SonarClient Quality Gate returns failed for ERROR status by pullRequest", async () => {
  const client = new SonarClient({
    token: "test-token",
    fetchImpl: createMockFetch((url) => {
      assert.equal(url.searchParams.get("pullRequest"), "42");
      return new Response(
        JSON.stringify({
          projectStatus: {
            status: "ERROR",
            conditions: [
              {
                metric: "new_bugs",
                comparator: "GT",
                errorThreshold: "0",
                actualValue: "1",
                status: "ERROR",
              },
            ],
          },
        }),
        { status: 200 },
      );
    }),
  });

  const result = await client.fetchQualityGateStatus({
    projectKey: "my_project",
    pullRequest: "42",
  });
  assert.equal(result.computed, true);
  assert.equal(result.status, "ERROR");
  assert.equal(result.passed, false);
  assert.equal(result.conditions[0]?.metric, "new_bugs");
});

test("SonarClient Quality Gate reports NOT_COMPUTED when status is missing", async () => {
  const client = new SonarClient({
    token: "test-token",
    fetchImpl: createMockFetch(() => {
      return new Response(JSON.stringify({}), { status: 200 });
    }),
  });

  const result = await client.fetchQualityGateStatus({
    projectKey: "my_project",
  });
  assert.equal(result.computed, false);
  assert.equal(result.status, "NOT_COMPUTED");
  assert.equal(result.passed, false);
});

test("SonarClient surfaces clear errors for missing token, HTTP failures, and timeouts", async () => {
  const noTokenClient = new SonarClient({
    token: "",
    fetchImpl: createMockFetch(() => new Response("{}")),
  });
  await assert.rejects(
    () => noTokenClient.fetchOpenIssues("my_project"),
    (error: unknown) => error instanceof SonarClientError && error.message.includes("SONAR_TOKEN"),
  );

  const httpErrorClient = new SonarClient({
    token: "test-token",
    fetchImpl: createMockFetch(() => new Response("forbidden", { status: 403 })),
  });
  await assert.rejects(
    () => httpErrorClient.fetchSecurityHotspots("my_project"),
    (error: unknown) =>
      error instanceof SonarClientError &&
      error.statusCode === 403 &&
      error.message.includes("HTTP 403"),
  );

  const timeoutClient = new SonarClient({
    token: "test-token",
    timeoutMs: 10,
    fetchImpl: ((_: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const abortError = new Error("aborted");
          abortError.name = "AbortError";
          reject(abortError);
        });
      })) as typeof fetch,
  });
  await assert.rejects(
    () => timeoutClient.fetchOpenIssues("my_project"),
    (error: unknown) =>
      error instanceof SonarClientError && error.message.includes("timed out"),
  );
});

test("SonarClient strips multiple trailing slashes from hostUrl and handles a path with many slashes without hanging", async () => {
  const requestedUrls: URL[] = [];
  const client = new SonarClient({
    hostUrl: "https://sonarcloud.example////",
    token: "test-token",
    fetchImpl: createMockFetch((url) => {
      requestedUrls.push(url);
      return new Response(JSON.stringify({ total: 0, p: 1, ps: 100, issues: [] }), {
        status: 200,
      });
    }),
  });

  const response = await client.fetchOpenIssues("my_project");
  assert.equal(response.total, 0);
  assert.equal(requestedUrls.length, 1);
  assert.equal(requestedUrls[0]?.origin, "https://sonarcloud.example");
  assert.equal(requestedUrls[0]?.pathname, "/api/issues/search");
  assert.ok(!requestedUrls[0]?.href.includes("////"));
});
