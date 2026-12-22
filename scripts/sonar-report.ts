import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fetchSonarReport } from "../src/core/sonar-client.js";

async function main(): Promise<void> {
  const config = await readFile("sonar-project.properties", "utf8");

  const match = config.match(/^sonar\.projectKey=(.+)$/m);

  if (!match) {
    throw new Error("SonarQube project key is missing.");
  }

  const report = await fetchSonarReport(match[1].trim());

  const directory = path.join(process.cwd(), ".debtzero", "sonar");

  await mkdir(directory, { recursive: true });

  const filename = `report-${Date.now()}.json`;

  await writeFile(
    path.join(directory, filename),
    JSON.stringify(report, null, 2),
    "utf8"
  );

  console.log(JSON.stringify({
    projectKey: report.projectKey,
    qualityGate: report.qualityGate.status,
    issueCount: report.issueCount,
    issuesTruncated: report.issuesTruncated,
    dashboardUrl: report.dashboardUrl,
    evidenceFile: `.debtzero/sonar/${filename}`
  }, null, 2));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
