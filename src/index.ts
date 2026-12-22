import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

async function main() {
  const runId = randomUUID();
  const root = process.cwd();

  const runsDirectory = path.join(root, ".debtzero", "runs");

  await mkdir(runsDirectory, { recursive: true });

  const { runDebtZeroWorkflow } = await import(
    "./core/omega-workflow.js"
  );

  console.log("\n====================================");
  console.log("       DEBTZERO AI - PART 3");
  console.log("====================================\n");

  console.log(`Run ID: ${runId}`);
  console.log("Omega is starting the scan and Tirion repair workflow.\n");

  const result = await runDebtZeroWorkflow(runId);

  const evidencePath = path.join(
    runsDirectory,
    `${runId}-workflow.json`
  );

  await writeFile(
    evidencePath,
    JSON.stringify(result, null, 2),
    "utf8"
  );

  console.log("\n========== WORKFLOW RESULT ==========");
  console.log(JSON.stringify(result, null, 2));

  console.log(`\nWorkflow evidence: ${path.relative(root, evidencePath)}`);

  if (result.status !== "succeeded") {
    throw new Error(`Omega workflow status: ${result.status}`);
  }

  console.log("\nDebtZero AI Part 3 completed.");
}

main().catch((error: unknown) => {
  console.error("\nDebtZero AI failed:", error);
  process.exitCode = 1;
});
