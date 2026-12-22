import {
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep
} from "@future-agi/omega-core";

import { scanWorkspace } from "./scan-workspace.js";
import { runTirionRepair } from "./tirion-worker.js";

const scanTool = tool({
  name: "scan_workspace",
  description: "Scan source comments and save a JSON checkpoint.",
  inputSchema: {
    runId: "string"
  },
  execute: async ({ runId }: { runId: string }) => {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(runId)) {
      throw new Error("Invalid run ID");
    }

    const result = await scanWorkspace(runId);
    return JSON.parse(JSON.stringify(result));
  }
});

const tirionTool = tool({
  name: "tirion_code_repair",
  description:
    "Invoke Tirion in a restricted demo workspace, repair the seeded bug, " +
    "run independent Node tests, and save machine-readable evidence.",
  inputSchema: {
    runId: "string"
  },
  execute: async ({ runId }: { runId: string }) => {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(runId)) {
      throw new Error("Invalid run ID");
    }

    const result = await runTirionRepair(runId);
    return JSON.parse(JSON.stringify(result));
  }
});

export const workflow = defineWorkflow({
  name: "DebtZero Scan and Tirion Repair",
  steps: [
    inputStep(),
    toolStep("inspect", scanTool, {
      arguments: {
        runId: "{{input.runId}}"
      }
    }),
    toolStep("repair", tirionTool, {
      arguments: {
        runId: "{{input.runId}}"
      }
    }),
    outputStep("report", {
      inputFrom: "nodes.repair.content"
    })
  ]
});

const omega = createOmega({
  tools: [scanTool, tirionTool]
});

export async function runDebtZeroWorkflow(runId: string) {
  return omega.runWorkflow(workflow, { runId });
}
