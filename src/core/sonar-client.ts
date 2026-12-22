export interface SonarIssue {
  key: string;
  rule: string;
  component: string;
  severity: string;
  type: string;
  message: string;
  line?: number;
}

export interface SonarProjectProperties {
  organizationKey: string;
  projectKey: string;
}

export interface SonarReport {
  projectKey: string;
  checkedAt: string;
  qualityGate: {
    status: string;
    conditions: Array<{
      metric: string;
      status: string;
      actualValue?: string;
      threshold?: string;
    }>;
  };
  issueCount: number;
  issues: SonarIssue[];
  issuesTruncated: boolean;
  severityCounts: Record<string, number>;
  dashboardUrl: string;
}

export interface SonarClientOptions {
  token?: string;
  host?: string;
  fetcher?: typeof fetch;
  pageSize?: number;
  maxPages?: number;
  pullRequest?: string;
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value)
  ) {
    throw new Error("SonarQube returned an invalid JSON object.");
  }

  return value as JsonRecord;
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function parseSonarProjectProperties(
  contents: string
): SonarProjectProperties {
  const values = new Map<string, string>();

  for (const rawLine of contents.split("\n")) {
    const line = rawLine.trim();

    if (
      !line ||
      line.startsWith("#") ||
      line.startsWith("!")
    ) {
      continue;
    }

    const separator = line.indexOf("=");

    if (separator <= 0) continue;

    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();

    values.set(key, value);
  }

  const organizationKey = values.get("sonar.organization") ?? "";
  const projectKey = values.get("sonar.projectKey") ?? "";

  if (!organizationKey || !projectKey) {
    throw new Error(
      "sonar.organization and sonar.projectKey are required."
    );
  }

  return {
    organizationKey,
    projectKey
  };
}

export function normalizeSonarHost(host: string): string {
  const trimmed = host.trim();
  let end = trimmed.length;

  while (end > 0 && trimmed.charAt(end - 1) === "/") {
    end--;
  }

  return trimmed.slice(0, end);
}
async function requestJson(
  endpoint: string,
  parameters: URLSearchParams,
  options: Required<
    Pick<SonarClientOptions, "token" | "host" | "fetcher">
  >
): Promise<JsonRecord> {
  const url = new URL(
    `${normalizeSonarHost(options.host)}/api/${endpoint}`
  );

  url.search = parameters.toString();

  const response = await options.fetcher(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${options.token}`,
      Accept: "application/json"
    },
    signal: AbortSignal.timeout(20_000)
  });

  if (!response.ok) {
    const detail = (await response.text()).slice(0, 500);

    throw new Error(
      `SonarQube API request failed (${response.status}): ${detail}`
    );
  }

  const parsed: unknown = await response.json();

  return asRecord(parsed);
}

function mapIssue(value: unknown): SonarIssue {
  const issue = asRecord(value);

  const mapped: SonarIssue = {
    key: stringValue(issue.key),
    rule: stringValue(issue.rule),
    component: stringValue(issue.component),
    severity: stringValue(issue.severity),
    type: stringValue(issue.type),
    message: stringValue(issue.message)
  };

  if (typeof issue.line === "number") {
    mapped.line = issue.line;
  }

  return mapped;
}

async function fetchIssues(
  projectKey: string,
  options: Required<
    Pick<SonarClientOptions, "token" | "host" | "fetcher">
  > & {
    pageSize: number;
    maxPages: number;
    pullRequest?: string;
  }
): Promise<{ total: number; issues: SonarIssue[] }> {
  const issues: SonarIssue[] = [];
  let total = 0;

  for (let page = 1; page <= options.maxPages; page++) {
    const parameters = new URLSearchParams({
      componentKeys: projectKey,
      resolved: "false",
      ps: String(options.pageSize),
      p: String(page)
    });

    if (options.pullRequest) {
      parameters.set("pullRequest", options.pullRequest);
    }

    const response = await requestJson(
      "issues/search",
      parameters,
      options
    );

    if (!Array.isArray(response.issues)) {
      throw new Error("Invalid SonarQube issues response.");
    }

    if (typeof response.total === "number") {
      total = response.total;
    }

    issues.push(...response.issues.map(mapIssue));

    if (
      response.issues.length < options.pageSize ||
      issues.length >= total
    ) {
      break;
    }
  }

  return {
    total: Math.max(total, issues.length),
    issues
  };
}

export async function fetchSonarReport(
  projectKey: string,
  clientOptions: SonarClientOptions = {}
): Promise<SonarReport> {
  const normalizedProjectKey = projectKey.trim();

  if (!normalizedProjectKey) {
    throw new Error("A project key is required.");
  }

  const token = clientOptions.token ?? process.env.SONAR_TOKEN;

  if (!token) {
    throw new Error("SONAR_TOKEN is not configured.");
  }

  const options = {
    token,
    host: clientOptions.host ?? "https://sonarcloud.io",
    fetcher: clientOptions.fetcher ?? globalThis.fetch,
    pageSize: clientOptions.pageSize ?? 100,
    maxPages: clientOptions.maxPages ?? 5,
    ...(clientOptions.pullRequest
      ? { pullRequest: clientOptions.pullRequest }
      : {})
  };

  const [gateResponse, issueResult] = await Promise.all([
    requestJson(
      "qualitygates/project_status",
      new URLSearchParams({
        projectKey: normalizedProjectKey,
        ...(clientOptions.pullRequest
          ? { pullRequest: clientOptions.pullRequest }
          : {})
      }),
      options
    ),
    fetchIssues(normalizedProjectKey, options)
  ]);

  const projectStatus = asRecord(gateResponse.projectStatus);

  const rawConditions = Array.isArray(projectStatus.conditions)
    ? projectStatus.conditions
    : [];

  const conditions = rawConditions.map(value => {
    const condition = asRecord(value);

    return {
      metric: stringValue(condition.metricKey),
      status: stringValue(condition.status),
      ...(condition.actualValue !== undefined
        ? { actualValue: String(condition.actualValue) }
        : {}),
      ...(condition.errorThreshold !== undefined
        ? { threshold: String(condition.errorThreshold) }
        : {})
    };
  });

  const severityCounts: Record<string, number> = {};

  for (const issue of issueResult.issues) {
    severityCounts[issue.severity] =
      (severityCounts[issue.severity] ?? 0) + 1;
  }

  return {
    projectKey: normalizedProjectKey,
    checkedAt: new Date().toISOString(),
    qualityGate: {
      status: stringValue(projectStatus.status) || "UNKNOWN",
      conditions
    },
    issueCount: issueResult.total,
    issues: issueResult.issues,
    issuesTruncated: issueResult.total > issueResult.issues.length,
    severityCounts,
    dashboardUrl:
      `https://sonarcloud.io/project/overview?id=${encodeURIComponent(normalizedProjectKey)}` +
      (clientOptions.pullRequest
        ? `&pullRequest=${encodeURIComponent(clientOptions.pullRequest)}`
        : "")
  };
}
