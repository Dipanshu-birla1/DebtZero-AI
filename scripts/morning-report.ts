import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { createMorningReport } from "../src/core/morning-report.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== "--session") {
    throw new Error(
      "Usage: npm run debtzero:morning-report -- --session <session-id>"
    );
  }

  const sessionId = args[1];
  const report = await createMorningReport(sessionId);
  const directory = path.join(process.cwd(), "reports");
  const filename = `morning-${sessionId}.md`;

  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, filename),
    report.markdown,
    "utf8"
  );

  process.stdout.write(JSON.stringify({
    sessionId: report.sessionId,
    qualifyingSixHourRun: report.qualifyingSixHourRun,
    completedCycles: report.completedCycles,
    elapsedHours: Number((report.elapsedMs / 3_600_000).toFixed(2)),
    reportFile: path.join("reports", filename)
  }, null, 2) + "\n");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
