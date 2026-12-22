import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  fetchSonarReport,
  parseSonarProjectProperties
} from "../src/core/sonar-client.js";

async function main(): Promise<void> {
  const configuration = await readFile(
    "sonar-project.properties",
    "utf8"
  );

  const { projectKey } = parseSonarProjectProperties(configuration);
  const pullRequest = process.env.SONAR_PULL_REQUEST?.trim() || undefined;
  const report = await fetchSonarReport(projectKey, { pullRequest });

  const directory = path.join(
    process.cwd(),
    ".debtzero",
    "sonar"
  );

  await mkdir(directory, { recursive: true });

  const filename = `sonar-${Date.now()}.json`;

  await writeFile(
    path.join(directory, filename),
    JSON.stringify(report, null, 2),
    "utf8"
  );

  console.log(JSON.stringify({
    projectKey: report.projectKey,
    qualityGate: report.qualityGate.status,
    failedConditions: report.qualityGate.conditions.filter(
      condition => condition.status !== "OK"
    ),
    issueCount: report.issueCount,
    severityCounts: report.severityCounts,
    dashboardUrl: report.dashboardUrl,
    evidenceFile: `.debtzero/sonar/${filename}`
  }, null, 2));

  if (report.qualityGate.status !== "OK") {
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
