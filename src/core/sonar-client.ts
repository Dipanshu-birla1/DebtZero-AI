export interface SonarIssue {
  key: string;
  rule: string;
  component: string;
  severity: string;
  type: string;
  message: string;
  line?: number;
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
  dashboardUrl: string;
}

interface ApiResponse {
  [key: string]: unknown;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Unexpected SonarQube API response.");
  }

  return value as Record<string, unknown>;
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

async function request(
  endpoint: string,
  parameters: URLSearchParams
): Promise<ApiResponse> {
  const token = process.env.SONAR_TOKEN;

  if (!token) {
    throw new Error("SONAR_TOKEN is not configured.");
  }

  const host = (
    process.env.SONAR_HOST_URL ?? "https://sonarcloud.io"
  ).replace(/\/+$/, "");

  const url = new URL(`${host}/api/${endpoint}`);
  url.search = parameters.toString();

  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json"
    },
    signal: AbortSignal.timeout(20000)
  });

  if (!response.ok) {
    const detail = (await response.text()).slice(0, 500);
    throw new Error(`SonarQube API ${response.status}: ${detail}`);
  }

  return asRecord(await response.json());
}

function mapIssue(value: unknown): SonarIssue {
  const raw = asRecord(value);

  return {
    key: stringValue(raw.key),
    rule: stringValue(raw.rule),
    component: stringValue(raw.component),
    severity: stringValue(raw.severity),
    type: stringValue(raw.type),
    message: stringValue(raw.message),
    ...(typeof raw.line === "number" ? { line: raw.line } : {})
  };
}

export async function fetchSonarReport(
  projectKey: string
): Promise<SonarReport> {
  const gateResponse = await request(
    "qualitygates/project_status",
    new URLSearchParams({ projectKey })
  );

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

  const issues: SonarIssue[] = [];
  let issueCount = 0;
  const pageSize = 100;
  const maxPages = 5;

  for (let page = 1; page <= maxPages; page++) {
    const response = await request(
      "issues/search",
      new URLSearchParams({
        componentKeys: projectKey,
        resolved: "false",
        ps: String(pageSize),
        p: String(page)
      })
    );

    if (!Array.isArray(response.issues)) {
      throw new Error("SonarQube issue response is invalid.");
    }

    if (typeof response.total === "number") {
      issueCount = response.total;
    }

    issues.push(...response.issues.map(mapIssue));

    if (response.issues.length < pageSize || issues.length >= issueCount) {
      break;
    }
  }

  return {
    projectKey,
    checkedAt: new Date().toISOString(),
    qualityGate: {
      status: stringValue(projectStatus.status) || "UNKNOWN",
      conditions
    },
    issueCount,
    issues,
    issuesTruncated: issueCount > issues.length,
    dashboardUrl:
      `https://sonarcloud.io/project/overview?id=${encodeURIComponent(projectKey)}`
  };
}
