import {
  parseAutonomousArguments,
  runAutonomousCli
} from "../src/core/autonomous-cli.js";
import { normalizeSonarHost } from "../src/core/sonar-client.js";
import { runAutonomousSession } from "../src/core/autonomous-session.js";
import { runRecoverableTirionRepair } from "../src/core/recoverable-tirion.js";
import { buildVerifiedWorkflowReport } from "../src/core/evidence-report.js";
import { createMorningReport } from "../src/core/morning-report.js";
import {
  AgentWorkflowRunner,
  createOmega,
  defineWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStreamEvent,
  inputStep,
  outputStep,
  tool,
  toolStep
} from "@future-agi/omega-core";

import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile
} from "node:fs/promises";

import {
  parseSonarProjectProperties,
  fetchSonarReport
} from "../src/core/sonar-client.js";

import {
  scanWorkspace
} from "../src/core/scan-workspace.js";

import {
  comparePaths,
  createChildEnvironment,
  resolveTirionExecutable,
  runCommand,
  runTirionRepair,
  type CommandExecutor
} from "../src/core/tirion-worker.js";

function jsonResponse(
  body: unknown,
  status = 200
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json"
    }
  });
}

test("parses SonarQube project properties", () => {
  const configuration = [
    "# Project configuration",
    "sonar.organization = dipanshu-birla1",
    "sonar.projectKey=Dipanshu-birla1_DebtZero-AI"
  ].join("\n");

  assert.deepEqual(
    parseSonarProjectProperties(configuration),
    {
      organizationKey: "dipanshu-birla1",
      projectKey: "Dipanshu-birla1_DebtZero-AI"
    }
  );
});

test("rejects incomplete SonarQube configuration", () => {
  assert.throws(
    () => parseSonarProjectProperties(
      "sonar.organization=dipanshu-birla1"
    ),
    /required/
  );
});

test("rejects an empty project key", async () => {
  await assert.rejects(
    fetchSonarReport(" "),
    /project key is required/
  );
});

test("rejects missing SonarQube credentials", async () => {
  await assert.rejects(
    fetchSonarReport("sample-project", {
      token: ""
    }),
    /SONAR_TOKEN/
  );
});

test("retrieves quality gate and issues", async () => {
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));

    assert.equal(
      new Headers(init?.headers).get("authorization"),
      "Bearer test-token"
    );

    if (url.pathname.endsWith("qualitygates/project_status")) {
      return jsonResponse({
        projectStatus: {
          status: "OK",
          conditions: [{
            metricKey: "new_coverage",
            status: "OK",
            actualValue: "85.0",
            errorThreshold: "80"
          }]
        }
      });
    }

    return jsonResponse({
      total: 1,
      issues: [{
        key: "issue-1",
        rule: "typescript:S5852",
        component: "project:src/core/example.ts",
        severity: "MAJOR",
        type: "BUG",
        message: "Example finding",
        line: 12
      }]
    });
  };

  const report = await fetchSonarReport(
    "sample-project",
    {
      token: "test-token",
      fetcher
    }
  );

  assert.equal(report.qualityGate.status, "OK");
  assert.equal(report.issueCount, 1);
  assert.equal(report.issues.length, 1);
  assert.equal(report.issues[0].line, 12);
  assert.equal(report.severityCounts.MAJOR, 1);
  assert.equal(report.issuesTruncated, false);
});

test("follows SonarQube issue pagination", async () => {
  const issues = Array.from({ length: 100 }, (_, index) => ({
    key: `issue-${index}`,
    rule: "typescript:S100",
    component: "project:src/example.ts",
    severity: "MINOR",
    type: "CODE_SMELL",
    message: "Example"
  }));

  let pageCount = 0;

  const fetcher: typeof fetch = async input => {
    const url = new URL(String(input));

    if (url.pathname.endsWith("qualitygates/project_status")) {
      return jsonResponse({
        projectStatus: {
          status: "OK",
          conditions: []
        }
      });
    }

    pageCount++;

    const page = Number(url.searchParams.get("p"));

    return jsonResponse({
      total: 101,
      issues: page === 1 ? issues : [{
        ...issues[0],
        key: "issue-100"
      }]
    });
  };

  const report = await fetchSonarReport(
    "sample-project",
    {
      token: "test-token",
      fetcher
    }
  );

  assert.equal(pageCount, 2);
  assert.equal(report.issueCount, 101);
  assert.equal(report.issues.length, 101);
});

test("reports unauthorized SonarQube API responses", async () => {
  const fetcher: typeof fetch = async () =>
    new Response("Unauthorized", { status: 401 });

  await assert.rejects(
    fetchSonarReport("sample-project", {
      token: "invalid-token",
      fetcher
    }),
    /401/
  );
});

test("scans source comments and persists a checkpoint", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "debtzero-scan-")
  );

  try {
    await mkdir(path.join(root, "src"), { recursive: true });
    await mkdir(path.join(root, "node_modules", "ignored"), {
      recursive: true
    });

    await writeFile(
      path.join(root, "src", "example.ts"),
      [
        "// TODO: handle timeout",
        "const text = 'TODO: this is not a comment';",
        "/* FIXME - validate input */",
        "// TODOX should not match"
      ].join("\n")
    );

    await writeFile(
      path.join(root, "node_modules", "ignored", "index.js"),
      "// TODO: ignored dependency"
    );

    const result = await scanWorkspace("scan-test", root);

    assert.equal(result.filesScanned, 1);
    assert.equal(result.candidateCount, 2);

    const checkpoint = await readFile(
      path.join(root, ".debtzero", "runs", "scan-test.json"),
      "utf8"
    );

    assert.equal(
      JSON.parse(checkpoint).candidateCount,
      2
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects unsafe scan run IDs", async () => {
  await assert.rejects(
    scanWorkspace("../outside"),
    /Invalid run ID/
  );
});

test("Tirion executable must be absolute", () => {
  assert.throws(
    () => resolveTirionExecutable("tirion.exe"),
    /absolute path/
  );

  assert.equal(
    resolveTirionExecutable(process.execPath),
    path.normalize(process.execPath)
  );
});

test("runs a process without a shell", async () => {
  const result = await runCommand(
    process.execPath,
    ["-e", "process.stdout.write('process-ok')"],
    process.cwd(),
    5000
  );

  assert.equal(result.code, 0);
  assert.equal(result.stdout, "process-ok");
});

async function createRepairFixture() {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "debtzero-repair-")
  );

  const demo = path.join(root, "demo-target");
  const executable = path.join(root, "tirion-test.exe");

  await mkdir(path.join(demo, "src"), { recursive: true });
  await mkdir(path.join(demo, "test"), { recursive: true });

  await writeFile(executable, "test executable");
  await writeFile(
    path.join(demo, "src", "divide.js"),
    "export function divide(a, b) { return a / b; }\n"
  );

  await writeFile(
    path.join(demo, "test", "divide.test.js"),
    "test placeholder\n"
  );

  await writeFile(
    path.join(demo, "TIRION_TASK.md"),
    "Repair the division function.\n"
  );

  return { root, demo, executable };
}

function createSuccessfulExecutor(
  demo: string,
  mutateExtraFile = false,
  finalTestCode = 0
): CommandExecutor {
  let testRuns = 0;

  return async (_executable, args, _cwd) => {
    if (args[0] === "--version") {
      return {
        code: 0,
        stdout: "Tirion test version",
        stderr: ""
      };
    }

    if (args[0] === "--test") {
      testRuns++;

      return {
        code: testRuns === 1 ? 1 : finalTestCode,
        stdout: testRuns === 1 ? "baseline failed" : "tests completed",
        stderr: ""
      };
    }

    if (args.includes("--prompt")) {
      await writeFile(
        path.join(demo, "src", "divide.js"),
        "export function divide(a, b) { if (b === 0) throw new RangeError(); return a / b; }\n"
      );

      if (mutateExtraFile) {
        await writeFile(
          path.join(demo, "TIRION_TASK.md"),
          "Unexpected modification\n"
        );
      }

      return {
        code: 0,
        stdout: JSON.stringify({
          outcome: { status: "completed" },
          final_text: "Applied a division-by-zero guard."
        }),
        stderr: ""
      };
    }

    return {
      code: 2,
      stdout: "",
      stderr: "Unexpected command"
    };
  };
}

test("orchestrates Tirion repair and verifies its file boundary", async () => {
  const fixture = await createRepairFixture();

  try {
    const result = await runTirionRepair(
      "repair-test",
      {
        rootDirectory: fixture.root,
        executable: fixture.executable,
        executor: createSuccessfulExecutor(fixture.demo)
      }
    );

    assert.equal(result.repairedTests, "passed");
    assert.deepEqual(result.changedFiles, ["src/divide.js"]);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("rejects Tirion changes outside the approved file", async () => {
  const fixture = await createRepairFixture();

  try {
    await assert.rejects(
      runTirionRepair("boundary-test", {
        rootDirectory: fixture.root,
        executable: fixture.executable,
        executor: createSuccessfulExecutor(fixture.demo, true)
      }),
      /outside the allowed boundary/
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("does not invoke Tirion when baseline tests already pass", async () => {
  const fixture = await createRepairFixture();

  try {
    const executor: CommandExecutor = async (_executable, args) => {
      if (args[0] === "--version") {
        return { code: 0, stdout: "Tirion test version", stderr: "" };
      }

      return { code: 0, stdout: "baseline passed", stderr: "" };
    };

    await assert.rejects(
      runTirionRepair("baseline-test", {
        rootDirectory: fixture.root,
        executable: fixture.executable,
        executor
      }),
      /Baseline tests passed/
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("rejects failed tests after the proposed repair", async () => {
  const fixture = await createRepairFixture();

  try {
    await assert.rejects(
      runTirionRepair("failed-test", {
        rootDirectory: fixture.root,
        executable: fixture.executable,
        executor: createSuccessfulExecutor(
          fixture.demo,
          false,
          1
        )
      }),
      /failed independent tests/
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});


test("normalizes Sonar hosts without regex", () => {
  assert.equal(
    normalizeSonarHost("https://sonarcloud.io////"),
    "https://sonarcloud.io"
  );

  assert.equal(
    normalizeSonarHost("https://sonarcloud.io"),
    "https://sonarcloud.io"
  );

  assert.equal(normalizeSonarHost("////"), "");
});

test("sorts file paths using locale-aware ordering", () => {
  const values = [
    "zeta.ts",
    "File10.ts",
    "file2.ts",
    "Alpha.ts"
  ];

  assert.deepEqual(
    values.sort(comparePaths),
    ["Alpha.ts", "file2.ts", "File10.ts", "zeta.ts"]
  );
});

test("restricts child PATH and excludes inherited secrets", () => {
  const source: NodeJS.ProcessEnv = {
    SystemRoot: "C:\\Windows",
    USERPROFILE: "C:\\Users\\test",
    APPDATA: "C:\\Users\\test\\AppData\\Roaming",
    PATH: "C:\\Users\\test\\writable-bin",
    SONAR_TOKEN: "must-not-be-inherited",
    OPENAI_API_KEY: "must-not-be-inherited"
  };

  const environment = createChildEnvironment({
    platform: "win32",
    source,
    systemRoot: "C:\\Windows",
  });

  assert.equal(
    environment.PATH,
    [
      path.win32.join("C:\\Windows", "System32"),
      path.win32.join(
        "C:\\Windows",
        "System32",
        "WindowsPowerShell",
        "v1.0"
      ),
    ].join(";")
  );

  assert.equal(environment.SONAR_TOKEN, undefined);
  assert.equal(environment.OPENAI_API_KEY, undefined);
  assert.equal(environment.USERPROFILE, source.USERPROFILE);
});

test("does not inherit a caller-controlled Windows PATH", () => {
  const environment = createChildEnvironment({
    platform: "win32",
    source: {
      SystemRoot: "C:\\Windows",
      PATH: "C:\\Users\\test\\writable-bin"
    },
    systemRoot: "C:\\Windows",
  });

  assert.equal(
    environment.PATH?.includes("writable-bin"),
    false
  );
});


test("does not invoke Tirion when the repair fixture already passes", async () => {
  const fixture = await createRepairFixture();

  try {
    const executor: CommandExecutor = async () => ({
      code: 0,
      stdout: "baseline passed",
      stderr: ""
    });

    const result = await runRecoverableTirionRepair("already-fixed", {
      rootDirectory: fixture.root,
      executor
    });

    assert.equal(result.status, "already-complete");
    assert.equal(result.tirionInvoked, false);
    assert.equal(result.repairedTests, "already-passed");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("recovers a Tirion repair interrupted after its source change", async () => {
  const fixture = await createRepairFixture();
  let baselineCode = 1;
  let repairCalls = 0;

  const executor: CommandExecutor = async () => ({
    code: baselineCode,
    stdout: baselineCode === 0 ? "tests passed" : "baseline failed",
    stderr: ""
  });

  const interruptedRepair: typeof runTirionRepair = async () => {
    repairCalls++;
    await writeFile(
      path.join(fixture.demo, "src", "divide.js"),
      "export function divide(a, b) { if (b === 0) throw new RangeError(); return a / b; }\n"
    );
    baselineCode = 0;
    throw new Error("simulated process interruption");
  };

  try {
    await assert.rejects(
      runRecoverableTirionRepair("recovery-test", {
        rootDirectory: fixture.root,
        executor,
        repair: interruptedRepair
      }),
      /simulated process interruption/
    );

    const recovered = await runRecoverableTirionRepair("recovery-test", {
      rootDirectory: fixture.root,
      executor,
      repair: interruptedRepair
    });

    assert.equal(recovered.status, "completed");
    assert.equal(recovered.recoveredFromInterruptedAttempt, true);
    assert.deepEqual(recovered.changedFiles, ["src/divide.js"]);
    assert.equal(repairCalls, 1);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("bounds retries after a failed Tirion repair attempt", async () => {
  const fixture = await createRepairFixture();

  const executor: CommandExecutor = async () => ({
    code: 1,
    stdout: "baseline failed",
    stderr: ""
  });

  const failingRepair: typeof runTirionRepair = async () => {
    throw new Error("Tirion unavailable");
  };

  try {
    await assert.rejects(
      runRecoverableTirionRepair("retry-limit-test", {
        rootDirectory: fixture.root,
        executor,
        repair: failingRepair,
        maxAttempts: 1
      }),
      /Tirion unavailable/
    );

    await assert.rejects(
      runRecoverableTirionRepair("retry-limit-test", {
        rootDirectory: fixture.root,
        executor,
        repair: failingRepair,
        maxAttempts: 1
      }),
      /exhausted its 1 allowed attempts/
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("resumes an interrupted autonomous session on the same cycle ID", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "debtzero-session-")
  );
  const seenRunIds: string[] = [];
  let clock = 10_000;

  try {
    const paused = await runAutonomousSession({
      rootDirectory: root,
      sessionId: "resume-session",
      durationMs: 60_000,
      intervalMs: 1_000,
      maxCycles: 1,
      now: () => clock,
      sleep: async milliseconds => {
        clock += milliseconds;
      },
      runCycle: async (runId, onEvent) => {
        seenRunIds.push(runId);
        await onEvent({
          kind: "workflow.step.started",
          nodeId: "repair",
          status: "running"
        });
        throw new Error("simulated interruption");
      }
    });

    assert.equal(paused.status, "paused");
    assert.equal(paused.stopReason, "workflow-error");
    assert.equal(paused.activeCycle, 1);

    const resumed = await runAutonomousSession({
      rootDirectory: root,
      sessionId: "resume-session",
      resume: true,
      maxCycles: 1,
      now: () => clock,
      runCycle: async (runId, onEvent) => {
        seenRunIds.push(runId);
        await onEvent({
          kind: "workflow.step.finished",
          nodeId: "repair",
          status: "succeeded"
        });
        return { status: "succeeded" };
      }
    });

    assert.equal(resumed.status, "paused");
    assert.equal(resumed.stopReason, "max-cycles-reached");
    assert.equal(resumed.completedCycles, 1);
    assert.equal(resumed.activeCycle, null);
    assert.equal(seenRunIds[0], seenRunIds[1]);
    assert.equal(seenRunIds[0], "session-resume-session-cycle-1");

    const evidence = (await readFile(
      path.join(root, resumed.evidencePath),
      "utf8"
    )).trim().split("\n").map(line => JSON.parse(line) as {
      type: string;
    });

    assert.ok(evidence.some(entry => entry.type === "session.resumed"));
    assert.ok(evidence.some(entry => entry.type === "cycle.failed"));
    assert.ok(evidence.some(entry => entry.type === "cycle.completed"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("marks an autonomous session complete only after its deadline", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "debtzero-session-deadline-")
  );
  let clock = 50_000;

  try {
    const result = await runAutonomousSession({
      rootDirectory: root,
      sessionId: "deadline-session",
      durationMs: 1_000,
      intervalMs: 1_000,
      now: () => clock,
      runCycle: async () => {
        clock = 51_000;
        return { status: "succeeded" };
      }
    });

    assert.equal(result.status, "completed");
    assert.equal(result.completedCycles, 1);
    assert.equal(result.stopReason, "duration-completed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("aborts a child process when the worker signal is cancelled", async () => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 50);

  try {
    await assert.rejects(
      runCommand(
        process.execPath,
        ["-e", "setTimeout(() => {}, 10000)"],
        process.cwd(),
        15_000,
        controller.signal
      ),
      (error: unknown) =>
        error instanceof Error && error.name === "AbortError"
    );
  } finally {
    clearTimeout(timer);
  }
});


test("resumes an Omega workflow from an atomic checkpoint in a fresh runner", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "debtzero-omega-runner-resume-")
  );
  const previousJournalDirectory = process.env.OMEGA_TOOL_JOURNAL_DIR;
  const journalDirectory = path.join(root, "tool-journal");
  const checkpointFile = path.join(root, "latest-checkpoint.json");
  let inspectCalls = 0;
  let repairCalls = 0;

  try {
    await mkdir(journalDirectory, { recursive: true });
    process.env.OMEGA_TOOL_JOURNAL_DIR = journalDirectory;

    const inspectTool = tool({
      name: "durable_inspect_test",
      description: "A deterministic inspection step completed before the simulated crash.",
      inputSchema: { item: "string" },
      annotations: { idempotent: true },
      execute: async ({ item }: { item: string }) => {
        inspectCalls++;
        return { inspected: item };
      }
    });

    const repairTool = tool({
      name: "durable_repair_test",
      description: "A deterministic repair step that fails once, then succeeds after resume.",
      inputSchema: { item: "string" },
      annotations: { idempotent: true },
      execute: async ({ item }: { item: string }) => {
        repairCalls++;
        if (repairCalls === 1) {
          throw new Error("simulated process loss during repair");
        }
        return { accepted: item === "resume-me" };
      }
    });

    const flow = defineWorkflow({
      name: "Durable Resume Test",
      steps: [
        inputStep(),
        toolStep("inspect", inspectTool, {
          arguments: { item: "{{input.item}}" }
        }),
        toolStep("repair", repairTool, {
          arguments: { item: "{{input.item}}" }
        }),
        outputStep("report", {
          inputFrom: "nodes.repair.content"
        })
      ]
    });

    const saveCheckpoint = async (event: AgentWorkflowStreamEvent) => {
      if (
        event.kind !== "workflow.checkpointed" ||
        !event.checkpoint ||
        event.checkpoint.phase !== "after_superstep"
      ) return;
      const temporary = checkpointFile + ".tmp";
      await writeFile(temporary, JSON.stringify(event.checkpoint), "utf8");
      await rename(temporary, checkpointFile);
    };

    const input = { input: { item: "resume-me" } };
    const firstApp = createOmega({ tools: [inspectTool, repairTool] });
    const firstRunner = new AgentWorkflowRunner({
      runtime: firstApp.runtime,
      onEvent: saveCheckpoint
    });

    const interrupted = await firstRunner.run(flow.workflow, input);
    assert.equal(interrupted.status, "failed");
    assert.equal(inspectCalls, 1);
    assert.equal(repairCalls, 1);

    const savedCheckpoint = JSON.parse(
      await readFile(checkpointFile, "utf8")
    ) as AgentWorkflowCheckpoint;

    assert.equal(savedCheckpoint.phase, "after_superstep");
    assert.ok(savedCheckpoint.nextNodeIds.includes("repair"));

    // Recreate the app and runner to model a new process after restart.
    const restartedApp = createOmega({ tools: [inspectTool, repairTool] });
    const restartedRunner = new AgentWorkflowRunner({
      runtime: restartedApp.runtime,
      onEvent: saveCheckpoint
    });
    const resumed = await restartedRunner.resume(
      flow.workflow,
      input,
      { checkpoint: savedCheckpoint }
    );

    assert.equal(resumed.status, "succeeded");
    assert.equal(inspectCalls, 1);
    assert.equal(repairCalls, 2);
    assert.deepEqual(resumed.output, { accepted: true });
  } finally {
    if (previousJournalDirectory === undefined) {
      delete process.env.OMEGA_TOOL_JOURNAL_DIR;
    } else {
      process.env.OMEGA_TOOL_JOURNAL_DIR = previousJournalDirectory;
    }

    await rm(root, { recursive: true, force: true });
  }
});

test("scopes Sonar quality gate and issue queries to a pull request", async () => {
  const requestedUrls: URL[] = [];

  const fetcher: typeof fetch = async input => {
    const url = new URL(String(input));
    requestedUrls.push(url);

    if (url.pathname.endsWith("qualitygates/project_status")) {
      return jsonResponse({
        projectStatus: {
          status: "ERROR",
          conditions: [{
            metricKey: "new_coverage",
            status: "ERROR",
            actualValue: "62.5",
            errorThreshold: "80"
          }]
        }
      });
    }

    return jsonResponse({
      total: 0,
      issues: []
    });
  };

  const report = await fetchSonarReport("sample-project", {
    token: "test-token",
    pullRequest: "17",
    fetcher
  });

  assert.equal(report.qualityGate.status, "ERROR");
  assert.equal(report.qualityGate.conditions[0].metric, "new_coverage");
  assert.equal(report.qualityGate.conditions[0].actualValue, "62.5");
  assert.equal(report.qualityGate.conditions[0].threshold, "80");
  assert.ok(requestedUrls.every(url =>
    url.searchParams.get("pullRequest") === "17"
  ));
  assert.match(report.dashboardUrl, /pullRequest=17/);
});


test("validates autonomous session identifiers and runtime limits", async () => {
  const runCycle = async () => ({ status: "succeeded" });

  await assert.rejects(
    runAutonomousSession({ sessionId: "../outside", runCycle }),
    /Session ID/
  );
  await assert.rejects(
    runAutonomousSession({
      sessionId: "too-long",
      durationMs: 6 * 60 * 60 * 1000 + 1,
      runCycle
    }),
    /durationMs/
  );
  await assert.rejects(
    runAutonomousSession({
      sessionId: "bad-interval-low",
      intervalMs: 999,
      runCycle
    }),
    /intervalMs/
  );
  await assert.rejects(
    runAutonomousSession({
      sessionId: "bad-interval-high",
      intervalMs: 60 * 60 * 1000 + 1,
      runCycle
    }),
    /intervalMs/
  );
  await assert.rejects(
    runAutonomousSession({
      sessionId: "bad-cycle-count",
      maxCycles: 0,
      runCycle
    }),
    /maxCycles/
  );
});

test("distinguishes missing, invalid, existing and completed session checkpoints", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "debtzero-session-state-")
  );
  const sessions = path.join(root, ".debtzero", "sessions");
  const runCycle = async () => ({ status: "succeeded" });

  try {
    await assert.rejects(
      runAutonomousSession({
        rootDirectory: root,
        sessionId: "missing-resume",
        resume: true,
        runCycle
      }),
      /No saved autonomous session/
    );

    await mkdir(sessions, { recursive: true });
    await writeFile(
      path.join(sessions, "invalid-state.json"),
      JSON.stringify({ sessionId: "invalid-state" })
    );

    await assert.rejects(
      runAutonomousSession({
        rootDirectory: root,
        sessionId: "invalid-state",
        resume: true,
        runCycle
      }),
      /checkpoint is invalid/
    );

    await writeFile(
      path.join(sessions, "completed-state.json"),
      JSON.stringify({
        schemaVersion: 1,
        sessionId: "completed-state",
        status: "completed",
        deadlineAt: 10_000
      })
    );

    await assert.rejects(
      runAutonomousSession({
        rootDirectory: root,
        sessionId: "completed-state",
        resume: true,
        runCycle
      }),
      /already completed/
    );

    await writeFile(
      path.join(sessions, "existing-state.json"),
      JSON.stringify({
        schemaVersion: 1,
        sessionId: "existing-state",
        status: "paused",
        deadlineAt: 10_000
      })
    );

    await assert.rejects(
      runAutonomousSession({
        rootDirectory: root,
        sessionId: "existing-state",
        runCycle
      }),
      /Session already exists/
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects an active autonomous session lock", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "debtzero-session-lock-")
  );
  const sessions = path.join(root, ".debtzero", "sessions");

  try {
    await mkdir(sessions, { recursive: true });
    await writeFile(
      path.join(sessions, "active-session.lock"),
      JSON.stringify({ pid: process.pid })
    );

    await assert.rejects(
      runAutonomousSession({
        rootDirectory: root,
        sessionId: "active-session",
        runCycle: async () => ({ status: "succeeded" })
      }),
      /already active in process/
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reclaims a stale autonomous session lock", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "debtzero-session-stale-lock-")
  );
  const sessions = path.join(root, ".debtzero", "sessions");

  try {
    await mkdir(sessions, { recursive: true });
    await writeFile(
      path.join(sessions, "stale-session.lock"),
      JSON.stringify({ pid: 2_147_483_647 })
    );

    const result = await runAutonomousSession({
      rootDirectory: root,
      sessionId: "stale-session",
      durationMs: 10_000,
      intervalMs: 1_000,
      maxCycles: 1,
      runCycle: async () => ({ status: "succeeded" })
    });

    assert.equal(result.status, "paused");
    assert.equal(result.stopReason, "max-cycles-reached");
    assert.equal(result.completedCycles, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("pauses before starting a cycle when the session is already aborted", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "debtzero-session-aborted-")
  );
  const controller = new AbortController();
  controller.abort();
  let cycleCalls = 0;

  try {
    const result = await runAutonomousSession({
      rootDirectory: root,
      sessionId: "pre-aborted",
      signal: controller.signal,
      runCycle: async () => {
        cycleCalls++;
        return { status: "succeeded" };
      }
    });

    assert.equal(result.status, "paused");
    assert.equal(result.stopReason, "interrupted");
    assert.equal(result.completedCycles, 0);
    assert.equal(cycleCalls, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("aborts during the real inter-cycle wait and persists the pause", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "debtzero-session-sleep-abort-")
  );
  const controller = new AbortController();

  try {
    const result = await runAutonomousSession({
      rootDirectory: root,
      sessionId: "sleep-aborted",
      durationMs: 60_000,
      intervalMs: 60_000,
      signal: controller.signal,
      runCycle: async () => {
        setTimeout(() => controller.abort(), 20);
        return { status: "succeeded" };
      }
    });

    assert.equal(result.status, "paused");
    assert.equal(result.stopReason, "interrupted");
    assert.equal(result.completedCycles, 1);
    assert.equal(result.activeCycle, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("continues to the next scheduled cycle after a successful wait", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "debtzero-session-cadence-")
  );
  let clock = 100_000;
  let cycles = 0;
  const seenRunIds: string[] = [];

  try {
    const result = await runAutonomousSession({
      rootDirectory: root,
      sessionId: "cadence-session",
      durationMs: 10_000,
      intervalMs: 1_000,
      maxCycles: 2,
      now: () => clock,
      sleep: async milliseconds => {
        clock += milliseconds;
      },
      runCycle: async runId => {
        seenRunIds.push(runId);
        cycles++;
        return { status: "succeeded" };
      }
    });

    assert.equal(result.status, "paused");
    assert.equal(result.stopReason, "max-cycles-reached");
    assert.equal(result.completedCycles, 2);
    assert.equal(cycles, 2);
    assert.deepEqual(seenRunIds, [
      "session-cadence-session-cycle-1",
      "session-cadence-session-cycle-2"
    ]);
    assert.equal(clock, 101_000);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("pauses on a non-success workflow result and filters event fields", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "debtzero-session-workflow-failed-")
  );

  try {
    const result = await runAutonomousSession({
      rootDirectory: root,
      sessionId: "workflow-failed",
      runCycle: async (_runId, onEvent) => {
        await onEvent("plain-event");
        await onEvent({
          status: "running",
          superstep: 2,
          password: "must-not-be-written",
          arbitrary: "must-not-be-written"
        });
        return { status: "failed" };
      }
    });

    assert.equal(result.status, "paused");
    assert.equal(result.stopReason, "workflow-failed");
    assert.equal(result.activeCycle, 1);

    const entries = (await readFile(
      path.join(root, result.evidencePath),
      "utf8"
    )).trim().split("\n").map(line => JSON.parse(line) as {
      type: string;
      eventType?: string;
      status?: string;
      superstep?: number;
      password?: string;
      arbitrary?: string;
    });

    const primitiveEvent = entries.find(entry =>
      entry.type === "omega.event" && entry.eventType === "string"
    );
    const safeEvent = entries.find(entry =>
      entry.type === "omega.event" && entry.superstep === 2
    );

    assert.ok(primitiveEvent);
    assert.equal(safeEvent?.status, "running");
    assert.equal(safeEvent?.password, undefined);
    assert.equal(safeEvent?.arbitrary, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("redacts sensitive values from autonomous session errors", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "debtzero-session-redaction-")
  );

  try {
    const result = await runAutonomousSession({
      rootDirectory: root,
      sessionId: "redacted-error",
      runCycle: async () => {
        throw new Error("request failed with token=private-value");
      }
    });

    assert.equal(result.status, "paused");
    assert.equal(result.stopReason, "workflow-error");

    const checkpoint = JSON.parse(await readFile(
      path.join(root, result.checkpointPath),
      "utf8"
    )) as { lastError: string };

    assert.match(checkpoint.lastError, /token=\[REDACTED\]/);
    assert.equal(checkpoint.lastError.includes("private-value"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("uses a safe fallback for non-Error workflow failures", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "debtzero-session-unknown-error-")
  );

  try {
    const result = await runAutonomousSession({
      rootDirectory: root,
      sessionId: "unknown-error",
      runCycle: async () => {
        throw "unexpected failure";
      }
    });

    const checkpoint = JSON.parse(await readFile(
      path.join(root, result.checkpointPath),
      "utf8"
    )) as { lastError: string };

    assert.equal(checkpoint.lastError, "Unknown workflow error.");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("validates Tirion recovery run IDs and retry limits", async () => {
  const fixture = await createRepairFixture();

  try {
    await assert.rejects(
      runRecoverableTirionRepair("../outside", {
        rootDirectory: fixture.root
      }),
      /Invalid run ID/
    );

    for (const maxAttempts of [0, 6]) {
      await assert.rejects(
        runRecoverableTirionRepair("invalid-limit-" + maxAttempts, {
          rootDirectory: fixture.root,
          maxAttempts
        }),
        /maxAttempts/
      );
    }
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("rejects an unreadable Tirion operation journal", async () => {
  const fixture = await createRepairFixture();
  const runsDirectory = path.join(fixture.root, ".debtzero", "runs");

  try {
    await mkdir(runsDirectory, { recursive: true });
    await writeFile(
      path.join(runsDirectory, "invalid-journal-tirion-operation.json"),
      "{not-json"
    );

    await assert.rejects(
      runRecoverableTirionRepair("invalid-journal", {
        rootDirectory: fixture.root,
        executor: async () => ({
          code: 1,
          stdout: "",
          stderr: ""
        })
      })
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("rejects a baseline test process error instead of retrying Tirion", async () => {
  const fixture = await createRepairFixture();

  try {
    await assert.rejects(
      runRecoverableTirionRepair("baseline-process-error", {
        rootDirectory: fixture.root,
        executor: async () => ({
          code: 2,
          stdout: "",
          stderr: "Node test runner could not start"
        })
      }),
      /Baseline tests could not execute/
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("marks an interrupted failed attempt already complete when tests later pass without changes", async () => {
  const fixture = await createRepairFixture();
  let baselineCode = 1;
  let repairCalls = 0;

  const executor: CommandExecutor = async () => ({
    code: baselineCode,
    stdout: baselineCode === 0 ? "passed" : "failed",
    stderr: ""
  });

  try {
    await assert.rejects(
      runRecoverableTirionRepair("external-fix", {
        rootDirectory: fixture.root,
        executor,
        repair: async () => {
          repairCalls++;
          throw new Error("Tirion stopped before making a change");
        }
      }),
      /stopped before making a change/
    );

    baselineCode = 0;

    const result = await runRecoverableTirionRepair("external-fix", {
      rootDirectory: fixture.root,
      executor,
      repair: async () => {
        repairCalls++;
        throw new Error("This repair should not run");
      }
    });

    assert.equal(result.status, "already-complete");
    assert.equal(result.recoveredFromInterruptedAttempt, false);
    assert.deepEqual(result.changedFiles, []);
    assert.equal(repairCalls, 1);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("retries a failed operation when only the approved source file changed", async () => {
  const fixture = await createRepairFixture();
  let repairCalls = 0;

  const executor: CommandExecutor = async () => ({
    code: 1,
    stdout: "baseline still fails",
    stderr: ""
  });

  const repair: typeof runTirionRepair = async runId => {
    repairCalls++;
    await writeFile(
      path.join(fixture.demo, "src", "divide.js"),
      "export function divide(a, b) { if (b === 0) throw new RangeError(); return a / b; }\n" +
      "// repair-attempt-" + repairCalls + "\n"
    );

    if (repairCalls === 1) {
      throw new Error("Tirion process interrupted");
    }

    return {
      status: "completed",
      runId,
      worker: "Tirion",
      tirionVersion: "Tirion test version",
      baselineTests: "failed as expected",
      repairedTests: "passed",
      changedFiles: ["src/divide.js"],
      evidencePath: ".debtzero/runs/retry-repair-tirion-repair.json",
      summary: "Completed on the retry."
    };
  };

  try {
    await assert.rejects(
      runRecoverableTirionRepair("retry-repair", {
        rootDirectory: fixture.root,
        executor,
        repair
      }),
      /process interrupted/
    );

    const result = await runRecoverableTirionRepair("retry-repair", {
      rootDirectory: fixture.root,
      executor,
      repair
    });

    assert.equal(result.status, "completed");
    assert.equal(repairCalls, 2);
    assert.deepEqual(result.changedFiles, ["src/divide.js"]);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("rejects an interrupted operation that modified a second file", async () => {
  const fixture = await createRepairFixture();
  let baselineCode = 1;

  const executor: CommandExecutor = async () => ({
    code: baselineCode,
    stdout: baselineCode === 0 ? "passed" : "failed",
    stderr: ""
  });

  try {
    await assert.rejects(
      runRecoverableTirionRepair("unsafe-interruption", {
        rootDirectory: fixture.root,
        executor,
        repair: async () => {
          await writeFile(
            path.join(fixture.demo, "TIRION_TASK.md"),
            "Unexpected change\n"
          );
          baselineCode = 0;
          throw new Error("interrupted after unauthorized change");
        }
      }),
      /interrupted after unauthorized change/
    );

    await assert.rejects(
      runRecoverableTirionRepair("unsafe-interruption", {
        rootDirectory: fixture.root,
        executor,
        repair: async () => {
          throw new Error("Must not retry");
        }
      }),
      /outside the approved boundary/
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("marks a successful Tirion operation complete and detects later regression", async () => {
  const fixture = await createRepairFixture();

  const executor: CommandExecutor = async () => ({
    code: 1,
    stdout: "baseline failed",
    stderr: ""
  });

  const repair: typeof runTirionRepair = async runId => {
    await writeFile(
      path.join(fixture.demo, "src", "divide.js"),
      "export function divide(a, b) { if (b === 0) throw new RangeError(); return a / b; }\n"
    );

    return {
      status: "completed",
      runId,
      worker: "Tirion",
      tirionVersion: "Tirion test version",
      baselineTests: "failed as expected",
      repairedTests: "passed",
      changedFiles: ["src/divide.js"],
      evidencePath: ".debtzero/runs/completed-repair-tirion-repair.json",
      summary: "Repair completed."
    };
  };

  try {
    const completed = await runRecoverableTirionRepair("completed-repair", {
      rootDirectory: fixture.root,
      executor,
      repair
    });

    assert.equal(completed.status, "completed");

    await assert.rejects(
      runRecoverableTirionRepair("completed-repair", {
        rootDirectory: fixture.root,
        executor,
        repair
      }),
      /previously completed Tirion repair has regressed/
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("rejects a successful Tirion result that changes no approved source file", async () => {
  const fixture = await createRepairFixture();

  try {
    await assert.rejects(
      runRecoverableTirionRepair("no-source-change", {
        rootDirectory: fixture.root,
        executor: async () => ({
          code: 1,
          stdout: "baseline failed",
          stderr: ""
        }),
        repair: async runId => ({
          status: "completed",
          runId,
          worker: "Tirion",
          tirionVersion: "Tirion test version",
          baselineTests: "failed as expected",
          repairedTests: "passed",
          changedFiles: [],
          evidencePath: ".debtzero/runs/no-source-change.json",
          summary: "No file changed."
        })
      }),
      /without changing the expected source file/
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("rejects unexpected file changes during a successful Tirion repair", async () => {
  const fixture = await createRepairFixture();

  try {
    await assert.rejects(
      runRecoverableTirionRepair("success-boundary", {
        rootDirectory: fixture.root,
        executor: async () => ({
          code: 1,
          stdout: "baseline failed",
          stderr: ""
        }),
        repair: async runId => {
          await writeFile(
            path.join(fixture.demo, "src", "divide.js"),
            "export function divide(a, b) { return a / b; }\n"
          );
          await writeFile(
            path.join(fixture.demo, "TIRION_TASK.md"),
            "Unexpected file mutation\n"
          );

          return {
            status: "completed",
            runId,
            worker: "Tirion",
            tirionVersion: "Tirion test version",
            baselineTests: "failed as expected",
            repairedTests: "passed",
            changedFiles: ["src/divide.js", "TIRION_TASK.md"],
            evidencePath: ".debtzero/runs/success-boundary.json",
            summary: "Invalid modification."
          };
        }
      }),
      /outside the approved boundary/
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("records a bounded fallback for non-Error Tirion failures", async () => {
  const fixture = await createRepairFixture();

  try {
    await assert.rejects(
      runRecoverableTirionRepair("unknown-worker-error", {
        rootDirectory: fixture.root,
        executor: async () => ({
          code: 1,
          stdout: "",
          stderr: ""
        }),
        repair: async () => {
          throw "non-error failure";
        }
      }),
      /non-error failure/
    );

    const journal = JSON.parse(await readFile(
      path.join(
        fixture.root,
        ".debtzero",
        "runs",
        "unknown-worker-error-tirion-operation.json"
      ),
      "utf8"
    )) as { lastError: string };

    assert.equal(journal.lastError, "Unknown Tirion worker failure.");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});


test("reports Tirion process, output and outcome failures separately", async () => {
  const scenarios = [
    {
      name: "nonzero",
      tirion: { code: 2, stdout: "", stderr: "worker exited" },
      expected: /Tirion failed. Exit code: 2/
    },
    {
      name: "invalid-json",
      tirion: { code: 0, stdout: "{not-json", stderr: "" },
      expected: /invalid result JSON/
    },
    {
      name: "incomplete",
      tirion: {
        code: 0,
        stdout: JSON.stringify({
          outcome: { status: "paused", reason: "needs approval" }
        }),
        stderr: ""
      },
      expected: /Tirion outcome: paused/
    },
    {
      name: "no-file-change",
      tirion: {
        code: 0,
        stdout: JSON.stringify({
          outcome: { status: "completed" },
          final_text: "No changes."
        }),
        stderr: ""
      },
      expected: /without changing the expected source file/
    }
  ];

  for (const scenario of scenarios) {
    const fixture = await createRepairFixture();

    try {
      const executor: CommandExecutor = async (_executable, args) => {
        if (args[0] === "--version") {
          return { code: 0, stdout: "Tirion test version", stderr: "" };
        }
        if (args[0] === "--test") {
          return { code: 1, stdout: "baseline failed", stderr: "" };
        }
        if (args.includes("--prompt")) return scenario.tirion;
        return { code: 2, stdout: "", stderr: "unexpected command" };
      };

      await assert.rejects(
        runTirionRepair("worker-" + scenario.name, {
          rootDirectory: fixture.root,
          executable: fixture.executable,
          executor
        }),
        scenario.expected
      );
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  }
});

test("rejects an invalid Tirion executable and non-runnable baseline", async () => {
  const fixture = await createRepairFixture();

  try {
    await assert.rejects(
      runTirionRepair("missing-executable", {
        rootDirectory: fixture.root,
        executable: path.join(fixture.root, "missing.exe"),
        executor: async () => ({
          code: 1,
          stdout: "",
          stderr: ""
        })
      })
    );

    await assert.rejects(
      runTirionRepair("baseline-error", {
        rootDirectory: fixture.root,
        executable: fixture.executable,
        executor: async (_executable, args) => {
          if (args[0] === "--version") {
            return { code: 0, stdout: "Tirion test version", stderr: "" };
          }
          return {
            code: 2,
            stdout: "",
            stderr: "test runtime error"
          };
        }
      }),
      /Baseline tests could not execute correctly/
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});


test("parses autonomous CLI defaults, resume and execution limits", () => {
  assert.deepEqual(
    parseAutonomousArguments([]),
    {
      durationHours: 6,
      intervalSeconds: 300,
      help: false
    }
  );

  assert.deepEqual(
    parseAutonomousArguments([
      "--resume", "saved-session",
      "--duration-hours", "2.5",
      "--interval-seconds", "15",
      "--max-cycles", "8"
    ]),
    {
      resumeSessionId: "saved-session",
      durationHours: 2.5,
      intervalSeconds: 15,
      maxCycles: 8,
      help: false
    }
  );

  assert.equal(parseAutonomousArguments(["--help"]).help, true);
});

test("rejects invalid autonomous CLI arguments", () => {
  const cases: Array<[string[], RegExp]> = [
    [["--resume"], /requires a session ID/],
    [["--duration-hours"], /Missing value/],
    [["--duration-hours", "0"], /positive number/],
    [["--duration-hours", "7"], /cannot exceed six hours/],
    [["--interval-seconds", "-1"], /positive number/],
    [["--max-cycles", "1.5"], /positive integer/],
    [["--unknown"], /Unknown argument/]
  ];

  for (const [args, expected] of cases) {
    assert.throws(() => parseAutonomousArguments(args), expected);
  }
});

test("prints CLI help without starting an autonomous session", async () => {
  let output = "";

  const result = await runAutonomousCli(["--help"], {
    write: value => {
      output += value;
    },
    runSession: async () => {
      throw new Error("Session runner must not start for --help.");
    }
  });

  assert.equal(result, undefined);
  assert.match(output, /Start the default six-hour session/);
  assert.match(output, /not six-hour evidence/);
});

test("wires CLI configuration, workflow execution and result output", async () => {
  let output = "";
  let capturedSessionId = "";
  let capturedDuration = 0;
  let capturedInterval = 0;
  let capturedMaxCycles: number | undefined;
  let capturedResume = false;
  let capturedRunId = "";
  let workflowCalled = false;

  const result = await runAutonomousCli([
    "--resume", "saved-run",
    "--duration-hours", "0.5",
    "--interval-seconds", "20",
    "--max-cycles", "3"
  ], {
    write: value => {
      output += value;
    },
    runSession: async options => {
      capturedSessionId = options.sessionId ?? "";
      capturedDuration = options.durationMs ?? 0;
      capturedInterval = options.intervalMs ?? 0;
      capturedMaxCycles = options.maxCycles;
      capturedResume = options.resume ?? false;

      await options.runCycle("cli-cycle-1", async () => undefined);

      return {
        sessionId: options.sessionId ?? "",
        status: "completed",
        completedCycles: 1,
        activeCycle: null,
        stopReason: "duration-completed",
        checkpointPath: ".debtzero/sessions/saved-run.json",
        evidencePath: "evidence/autonomous/saved-run.jsonl"
      };
    },
    runWorkflow: async runId => {
      workflowCalled = true;
      capturedRunId = runId;
      return { status: "succeeded" } as never;
    }
  });

  assert.equal(capturedSessionId, "saved-run");
  assert.equal(capturedDuration, 30 * 60 * 1000);
  assert.equal(capturedInterval, 20_000);
  assert.equal(capturedMaxCycles, 3);
  assert.equal(capturedResume, true);
  assert.equal(capturedRunId, "cli-cycle-1");
  assert.equal(workflowCalled, true);
  assert.equal(result?.sessionId, "saved-run");
  assert.match(output, /Session ID: saved-run/);
  assert.match(output, /Session result:/);
});

function createEvidenceContractRun(overrides: {
  workspaceCandidateCount?: number;
  workspaceCandidates?: unknown[];
  sonarStatus?: string;
  changedFiles?: string[];
  repairedTests?: string;
  guardianText?: string;
} = {}) {
  const candidates = overrides.workspaceCandidates ?? [];
  return {
    status: "succeeded",
    steps: [
      {
        nodeId: "inspect",
        status: "succeeded",
        output: {
          ok: true,
          content: {
            workspaceScan: {
              status: "completed",
              filesScanned: 18,
              candidateCount: overrides.workspaceCandidateCount ?? candidates.length,
              candidates
            },
            sonar: {
              status: overrides.sonarStatus ?? "not_configured"
            }
          }
        }
      },
      {
        nodeId: "scout",
        status: "succeeded",
        output: {
          content: "Candidates: 0. No SonarQube issues found. Workspace markers present."
        }
      },
      {
        nodeId: "repair",
        status: "succeeded",
        output: {
          ok: true,
          content: {
            status: "completed",
            baselineTests: "failed as expected",
            repairedTests: overrides.repairedTests ?? "passed",
            changedFiles: overrides.changedFiles ?? ["src/divide.js"]
          }
        }
      },
      {
        nodeId: "guardian",
        status: "succeeded",
        output: {
          content: overrides.guardianText ??
            "PASS\\nThe controlled fixture repair completed successfully."
        }
      },
      {
        nodeId: "report",
        status: "succeeded",
        output: "model-authored final report"
      }
    ]
  };
}

test("authoritative report separates missing Sonar data from zero workspace markers", () => {
  const result = buildVerifiedWorkflowReport(createEvidenceContractRun());
  const report = JSON.parse(result.output) as {
    verdict: string;
    sonar: { status: string; issueAssessment: string };
    workspaceScan: { candidateCount: number; interpretation: string };
    warnings: string[];
    agentReviews: {
      qualityGuardian: { narrativeAuthority: string; declaredVerdict: string };
    };
  };

  assert.equal(result.workflowStatus, "succeeded");
  assert.equal(report.verdict, "PASS");
  assert.equal(report.sonar.status, "not_configured");
  assert.equal(report.sonar.issueAssessment, "not_assessed");
  assert.equal(report.workspaceScan.candidateCount, 0);
  assert.match(report.workspaceScan.interpretation, /zero/);
  assert.ok(report.warnings.some(warning => /no conclusion about SonarQube issues/i.test(warning)));
  assert.equal(report.agentReviews.qualityGuardian.narrativeAuthority, "advisory_veto_only");
  assert.equal(report.agentReviews.qualityGuardian.declaredVerdict, "PASS");
  assert.equal(result.output.includes("No SonarQube issues found"), false);
  assert.equal(result.output.includes("Workspace markers present"), false);
});

test("rejects workspace scan evidence with an inconsistent candidate count", () => {
  const result = buildVerifiedWorkflowReport(createEvidenceContractRun({
    workspaceCandidateCount: 1,
    workspaceCandidates: []
  }));
  const report = JSON.parse(result.output) as {
    verdict: string;
    failures: string[];
  };

  assert.equal(result.workflowStatus, "failed");
  assert.equal(report.verdict, "NOT_VERIFIED");
  assert.ok(report.failures.some(failure => /internally inconsistent/.test(failure)));
});

test("rejects Tirion evidence that changes a file outside the approved fixture", () => {
  const result = buildVerifiedWorkflowReport(createEvidenceContractRun({
    changedFiles: ["src/divide.js", "src/other.js"]
  }));
  const report = JSON.parse(result.output) as {
    verdict: string;
    failures: string[];
  };

  assert.equal(result.workflowStatus, "failed");
  assert.equal(report.verdict, "NOT_VERIFIED");
  assert.ok(report.failures.some(failure => /Tirion evidence/.test(failure)));
});

test("rejects Tirion evidence when independent tests did not pass", () => {
  const result = buildVerifiedWorkflowReport(createEvidenceContractRun({
    repairedTests: "failed"
  }));
  const report = JSON.parse(result.output) as {
    verdict: string;
    failures: string[];
  };

  assert.equal(result.workflowStatus, "failed");
  assert.equal(report.verdict, "NOT_VERIFIED");
  assert.ok(report.failures.some(failure => /Tirion evidence/.test(failure)));
});

test("rejects a non-PASS Quality Guardian verdict", () => {
  const result = buildVerifiedWorkflowReport(createEvidenceContractRun({
    guardianText: "NOT VERIFIED\\nMore evidence is required."
  }));
  const report = JSON.parse(result.output) as {
    verdict: string;
    failures: string[];
  };

  assert.equal(result.workflowStatus, "failed");
  assert.equal(report.verdict, "NOT_VERIFIED");
  assert.ok(report.failures.some(failure => /Quality Guardian returned a non-PASS recommendation/.test(failure)));
});



test("builds an evidence-backed six-hour morning report and rejects resumed time as uninterrupted", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "debtzero-morning-report-"));
  const sessionId = "morning-report-test";
  const runId = `session-${sessionId}-cycle-1`;
  const startedAt = "2026-12-23T00:00:00.000Z";
  const completedAt = "2026-12-23T06:10:00.000Z";
  const sessionDirectory = path.join(root, ".debtzero", "sessions");
  const evidenceDirectory = path.join(root, "evidence", "autonomous");
  const checkpointDirectory = path.join(
    root, ".debtzero", "omega", "workflow-checkpoints"
  );

  try {
    await mkdir(sessionDirectory, { recursive: true });
    await mkdir(evidenceDirectory, { recursive: true });
    await mkdir(checkpointDirectory, { recursive: true });

    await writeFile(
      path.join(sessionDirectory, sessionId + ".json"),
      JSON.stringify({
        schemaVersion: 1,
        sessionId,
        status: "completed",
        startedAt,
        updatedAt: completedAt,
        deadlineAt: Date.parse(completedAt),
        intervalMs: 5000,
        completedCycles: 1,
        nextCycle: 2,
        activeCycle: null,
        nextCycleAt: null,
        ownerPid: 1234
      })
    );

    const events = [
      { timestamp: startedAt, sessionId, type: "session.started" },
      {
        timestamp: "2026-12-23T00:00:01.000Z",
        sessionId,
        type: "cycle.started",
        cycle: 1,
        runId,
        resumed: false
      },
      {
        timestamp: "2026-12-23T00:00:30.000Z",
        sessionId,
        type: "cycle.completed",
        cycle: 1,
        runId,
        workflowStatus: "succeeded"
      },
      {
        timestamp: completedAt,
        sessionId,
        type: "session.completed",
        completedCycles: 1
      }
    ];

    const evidencePath = path.join(evidenceDirectory, sessionId + ".jsonl");
    await writeFile(evidencePath, events.map(event => JSON.stringify(event)).join("\n") + "\n");

    const succeededSteps = [
      "input", "inspect", "scout", "repair", "guardian", "report"
    ].map(nodeId => ({ nodeId, status: "succeeded" }));
    const checkpoint = {
      phase: "after_superstep",
      state: {
        steps: succeededSteps,
        nodes: {
          inspect: {
            content: {
              workspaceScan: { status: "completed", filesScanned: 19, candidateCount: 0 },
              sonar: {
                status: "available",
                report: {
                  qualityGate: { status: "OK" },
                  issueCount: 0
                }
              }
            }
          },
          scout: { content: "No eligible debt candidates." },
          repair: {
            content: {
              status: "completed",
              baselineTests: "failed as expected",
              repairedTests: "passed",
              changedFiles: ["src/divide.js"]
            }
          },
          guardian: { content: "PASS\nEvidence reviewed." },
          report: "Completed."
        }
      }
    };

    await writeFile(
      path.join(checkpointDirectory, runId + ".json"),
      JSON.stringify(checkpoint)
    );

    const report = await createMorningReport(sessionId, root);
    assert.equal(report.qualifyingSixHourRun, true);
    assert.equal(report.completedCycles, 1);
    assert.match(report.markdown, /Six-hour unattended evidence:\*\* VERIFIED/);
    assert.match(report.markdown, /Quality Gate statuses: OK/);
    assert.match(report.markdown, /Successful fixture repairs with passing tests: 1/);
    assert.match(report.markdown, /VERIFIED/);

    const runId2 = `session-${sessionId}-cycle-2`;
    events.splice(3, 0,
      {
        timestamp: "2026-12-23T00:01:00.000Z",
        sessionId,
        type: "cycle.started",
        cycle: 2,
        runId: runId2,
        resumed: false
      },
      {
        timestamp: "2026-12-23T00:01:20.000Z",
        sessionId,
        type: "cycle.completed",
        cycle: 2,
        runId: runId2,
        workflowStatus: "succeeded"
      }
    );
    const alreadyHealthyCheckpoint = {
      phase: "after_superstep",
      state: {
        steps: succeededSteps,
        nodes: {
          inspect: checkpoint.state.nodes.inspect,
          scout: checkpoint.state.nodes.scout,
          repair: {
            content: {
              status: "already-complete",
              repairedTests: "already-passed",
              changedFiles: []
            }
          },
          guardian: checkpoint.state.nodes.guardian,
          report: checkpoint.state.nodes.report
        }
      }
    };
    await writeFile(
      path.join(checkpointDirectory, runId2 + ".json"),
      JSON.stringify(alreadyHealthyCheckpoint)
    );
    await writeFile(
      evidencePath,
      events.map(event => JSON.stringify(event)).join("\n") + "\n"
    );
    const multiCycleReport = await createMorningReport(sessionId, root);
    assert.equal(multiCycleReport.qualifyingSixHourRun, true);
    assert.match(multiCycleReport.markdown, /already-healthy checks .*: 1/);
    assert.match(multiCycleReport.markdown, /unverified repair evidence: 0/);

    const resumedEvents = [
      ...events.slice(0, 2),
      {
        timestamp: "2026-12-23T03:00:00.000Z",
        sessionId,
        type: "session.resumed",
        completedCycles: 0,
        activeCycle: 1
      },
      ...events.slice(2)
    ];
    await writeFile(
      evidencePath,
      resumedEvents.map(event => JSON.stringify(event)).join("\n") + "\n"
    );

    const resumedReport = await createMorningReport(sessionId, root);
    assert.equal(resumedReport.qualifyingSixHourRun, false);
    assert.match(resumedReport.markdown, /resume, pause or failed cycle/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
