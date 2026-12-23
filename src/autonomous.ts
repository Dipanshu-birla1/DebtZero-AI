import { fileURLToPath } from "node:url";
import path from "node:path";

import { runAutonomousCli } from "./core/autonomous-cli.js";

async function main(): Promise<void> {
  try {
    const result = await runAutonomousCli();

    if (
      result?.status === "paused" &&
      result.stopReason?.startsWith("workflow-")
    ) {
      process.exitCode = 1;
    } else if (
      result?.status === "paused" &&
      result.stopReason === "interrupted"
    ) {
      process.exitCode = 130;
    }
  } catch (error) {
    console.error(
      "DebtZero autonomous execution failed:",
      error instanceof Error ? error.message : error
    );
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1]
  ? path.resolve(process.argv[1])
  : undefined;

if (invokedPath === fileURLToPath(import.meta.url)) {
  void main();
}
