import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  AgentWorkflowRunner,
  agent,
  agentStep,
  createOmega,
  createOllamaChatProvider,
  defineWorkflow,
  FileMemoryStore,
  FileWorkflowRunStore,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStreamEvent
} from "@future-agi/omega-core";

import { scanWorkspace } from "./scan-workspace.js";
import { runRecoverableTirionRepair } from "./recoverable-tirion.js";
import { fetchSonarReport, parseSonarProjectProperties } from "./sonar-client.js";
import { buildVerifiedWorkflowReport } from "./evidence-report.js";

const omegaStateDirectory = path.resolve(".debtzero", "omega");
const checkpointDirectory = path.join(omegaStateDirectory, "workflow-checkpoints");
const toolJournalDirectory =
  process.env.OMEGA_TOOL_JOURNAL_DIR ??
  path.join(omegaStateDirectory, "tool-journal");

process.env.OMEGA_TOOL_JOURNAL_DIR = toolJournalDirectory;
await mkdir(omegaStateDirectory, { recursive: true });
await mkdir(checkpointDirectory, { recursive: true });
await mkdir(toolJournalDirectory, { recursive: true });

const workflowRunStore = new FileWorkflowRunStore(
  path.join(omegaStateDirectory, "workflow-runs.json")
);
const memoryStore = new FileMemoryStore(
  path.join(omegaStateDirectory, "memory.json")
);
const workflowSessionId = "debtzero-" + path.basename(process.cwd());

const model = createOllamaChatProvider({
  model: process.env.OLLAMA_MODEL?.trim() || "qwen3:4b-q4_K_M",
  baseUrl: process.env.OLLAMA_HOST?.trim() || "http://127.0.0.1:11434",
  numCtx: 4096,
  options: { temperature: 0 },
  keepAlive: "5m"
});

const debtScout = agent({
  id: "debt-scout",
  name: "Debt Scout",
  model: model.id,
  memory: "session",
  tools: [],
  temperature: 0,
  instructions: [
    "You are Debt Scout, the read-only technical-debt triage agent.",
    "Review the scanner report provided to you. Its sonar.status field tells you whether a live SonarQube snapshot is included; its workspaceScan field contains source-comment markers such as TODO, FIXME, HACK and XXX.",
    "When SonarQube status is available, prioritize only issues actually present in sonar.report.issues and cite their issue key, rule, component, line and severity exactly. Treat workspace markers as separate supplementary evidence.",
    "When SonarQube status is not_configured, state that live SonarQube findings were unavailable. Never invent issue keys, rule IDs, severities, code locations or test results.",
    "Prioritize candidates by concrete risk and explain why. If there are no candidates, say so clearly.",
    "Do not edit files, invoke tools, or claim that a repair has been performed.",
    "Return a compact review with: candidates, priority, evidence, risk, and recommended next action."
  ].join(" ")
});

const qualityGuardian = agent({
  id: "quality-guardian",
  name: "Quality Guardian",
  model: model.id,
  memory: false,
  tools: [],
  temperature: 0,
  instructions: [
    "You are Quality Guardian, an independent read-only reviewer.",
    "Review the scanner report, Debt Scout assessment, and Tirion operation evidence.",
    "Do not trust claims without matching evidence. Check operation status, test outcome, and changed-file boundary.",
    "The only permitted demo repair file is demo-target/src/divide.js. This worker repairs a controlled fixture, not arbitrary SonarQube issue paths.",
    "Check any SonarQube snapshot separately: report its captured Quality Gate and issue count, but do not treat it as a post-repair scan.",
    "Return PASS only when the evidence says the fixture repair completed and independent tests passed, or the fixture was already complete and its tests passed, with no unexpected changed files. Keep this fixture result separate from whether a Sonar issue was fixed.",
    "Otherwise return FAIL or NOT VERIFIED and explain the missing evidence.",
    "Do not approve merging, do not claim a fresh SonarQube analysis was run, and do not perform writes."
  ].join(" ")
});

const scanTool = tool({
  name: "scan_workspace",
  description: "Scan source comments for TODO, FIXME, HACK and XXX markers and save a JSON checkpoint.",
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

    const workspaceScan = await scanWorkspace(runId);
    const sonarStatus = process.env.SONAR_TOKEN
      ? {
          status: "available" as const,
          report: await (async () => {
            const properties = await readFile("sonar-project.properties", "utf8");
            const { projectKey } = parseSonarProjectProperties(properties);
            const pullRequest = process.env.SONAR_PULL_REQUEST?.trim() || undefined;
            return fetchSonarReport(projectKey, { pullRequest });
          })()
        }
      : { status: "not_configured" as const };

    return JSON.parse(JSON.stringify({ workspaceScan, sonar: sonarStatus }));
  }
});

const tirionTool = tool({
  name: "tirion_code_repair",
  description:
    "Run the bounded Tirion demo repair in demo-target/src/divide.js, " +
    "verify the approved file boundary, and run independent Node tests.",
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
  name: "DebtZero Autonomous Debt Review",
  steps: [
    inputStep(),
    toolStep("inspect", scanTool, {
      arguments: {
        runId: "{{input.runId}}"
      }
    }),
    agentStep("scout", debtScout, {
      inputFrom: "nodes.inspect.content"
    }),
    toolStep("repair", tirionTool, {
      arguments: {
        runId: "{{input.runId}}"
      }
    }),
    agentStep("guardian", qualityGuardian, {
      input:
        "Review this complete evidence packet.\n" +
        "Scanner report: {{nodes.inspect.content}}\n" +
        "Debt Scout assessment: {{nodes.scout.content}}\n" +
        "Tirion operation evidence: {{nodes.repair.content}}"
    }),
    outputStep("report", {
      inputFrom: "nodes.guardian.content"
    })
  ]
});

const omega = createOmega({
  providers: [model],
  tools: [scanTool, tirionTool],
  memory: memoryStore
});

export interface DebtZeroWorkflowOptions {
  signal?: AbortSignal;
  onEvent?: (event: unknown) => void | Promise<void>;
}

function checkpointPath(runId: string): string {
  return path.join(checkpointDirectory, runId + ".json");
}

async function readLatestCheckpoint(
  runId: string
): Promise<AgentWorkflowCheckpoint | undefined> {
  try {
    const parsed: unknown = JSON.parse(
      await readFile(checkpointPath(runId), "utf8")
    );

    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("id" in parsed) ||
      typeof parsed.id !== "string" ||
      !("phase" in parsed) ||
      !["after_superstep", "waiting", "failed", "finished"].includes(
        String(parsed.phase)
      ) ||
      !("state" in parsed) ||
      typeof parsed.state !== "object" ||
      parsed.state === null
    ) {
      throw new Error("Saved Omega workflow checkpoint is invalid.");
    }

    return parsed as AgentWorkflowCheckpoint;
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? error.code
        : undefined;
    if (code === "ENOENT") return undefined;
    throw error;
  }
}

async function saveWorkflowCheckpoint(
  runId: string,
  event: AgentWorkflowStreamEvent
): Promise<void> {
  if (
    event.kind !== "workflow.checkpointed" ||
    !event.checkpoint ||
    event.checkpoint.phase !== "after_superstep"
  ) return;

  const target = checkpointPath(runId);
  const temporary = target + ".tmp";

  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(temporary, JSON.stringify(event.checkpoint), "utf8");
  await rename(temporary, target);
}

export async function runDebtZeroWorkflow(
  runId: string,
  options: DebtZeroWorkflowOptions = {}
) {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(runId)) {
    throw new Error("Invalid run ID");
  }

  const input = {
    input: { runId },
    sessionId: workflowSessionId,
    metadata: { debtzeroRunId: runId }
  };

  const runner = new AgentWorkflowRunner({
    runtime: omega.runtime,
    agents: [debtScout.spec, qualityGuardian.spec],
    onEvent: async event => {
      await saveWorkflowCheckpoint(runId, event);
      await options.onEvent?.(event);
    }
  });

  const checkpoint = await readLatestCheckpoint(runId);
  const result = checkpoint?.phase === "after_superstep"
    ? await runner.resume(workflow.workflow, input, { checkpoint })
    : await runner.run(workflow.workflow, input);

  const evidenceReport = buildVerifiedWorkflowReport(result);
  const persistedResult = {
    ...result,
    status: evidenceReport.workflowStatus,
    output: evidenceReport.output
  };

  await workflowRunStore.save({
    workflow: workflow.workflow,
    input,
    run: persistedResult
  });

  return persistedResult;
}
