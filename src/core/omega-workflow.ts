import { mkdirSync } from "node:fs";
import path from "node:path";
import {
  createOmega,
  createWorkflowCheckpointer,
  defineWorkflow,
  FileWorkflowRunStore,
  inputStep,
  outputStep,
  tool,
  toolStep
} from "@future-agi/omega-core";

import { scanWorkspace } from "./scan-workspace.js";
import { runRecoverableTirionRepair } from "./recoverable-tirion.js";

const omegaStateDirectory = path.resolve(".debtzero", "omega");
const toolJournalDirectory =
  process.env.OMEGA_TOOL_JOURNAL_DIR ??
  path.join(omegaStateDirectory, "tool-journal");

process.env.OMEGA_TOOL_JOURNAL_DIR = toolJournalDirectory;
mkdirSync(omegaStateDirectory, { recursive: true });
mkdirSync(toolJournalDirectory, { recursive: true });

const workflowRunStore = new FileWorkflowRunStore(
  path.join(omegaStateDirectory, "workflow-runs.json")
);
const workflowCheckpointer = createWorkflowCheckpointer({
  store: workflowRunStore,
  durability: "sync"
});

const scanTool = tool({
  name: "scan_workspace",
  description: "Scan source comments and save a JSON checkpoint.",
  inputSchema: {
    runId: "string"
  },
  annotations: {
    idempotent: true
  },
  mutating: true,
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
  annotations: {
    idempotent: true
  },
  mutating: true,
  execute: async (
    { runId }: { runId: string },
    context
  ) => {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(runId)) {
      throw new Error("Invalid run ID");
    }

    const result = await runRecoverableTirionRepair(runId, {
      signal: context.signal
    });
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

export interface DebtZeroWorkflowOptions {
  signal?: AbortSignal;
  onEvent?: (event: unknown) => void | Promise<void>;
}

export async function runDebtZeroWorkflow(
  runId: string,
  options: DebtZeroWorkflowOptions = {}
) {
  return omega.runWorkflow(workflow, { runId }, {
    threadId: "debtzero-" + runId,
    checkpointer: workflowCheckpointer,
    durability: "sync",
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.onEvent ? { onEvent: options.onEvent } : {})
  });
}
