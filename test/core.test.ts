import { normalizeSonarHost } from "../src/core/sonar-client.js";
import { runAutonomousSession } from "../src/core/autonomous-session.js";
import { runRecoverableTirionRepair } from "../src/core/recoverable-tirion.js";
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

import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import {
  mkdir,
  mkdtemp,
  readFile,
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


test("resumes a persisted Omega workflow without replaying a completed tool", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "debtzero-omega-store-")
  );
  const previousJournalDirectory = process.env.OMEGA_TOOL_JOURNAL_DIR;
  const journalDirectory = path.join(root, "tool-journal");
  let toolCalls = 0;

  try {
    await mkdir(journalDirectory, { recursive: true });
    process.env.OMEGA_TOOL_JOURNAL_DIR = journalDirectory;

    const repairTool = tool({
      name: "durable_repair_test",
      description: "A deterministic tool used to verify durable workflow resume.",
      inputSchema: {
        item: "string"
      },
      annotations: {
        idempotent: true
      },
      execute: async ({ item }: { item: string }) => {
        toolCalls++;
        return { accepted: item === "resume-me" };
      }
    });

    const flow = defineWorkflow({
      name: "Durable Resume Test",
      steps: [
        inputStep(),
        toolStep("repair", repairTool, {
          arguments: {
            item: "{{input.item}}"
          }
        }),
        outputStep("report", {
          inputFrom: "nodes.repair.content"
        })
      ]
    });

    const store = new FileWorkflowRunStore(
      path.join(root, "workflow-runs.json")
    );
    const checkpointer = createWorkflowCheckpointer({
      store,
      durability: "sync"
    });
    const app = createOmega({ tools: [repairTool] });

    const first = await app.runWorkflow(
      flow,
      { item: "resume-me" },
      {
        threadId: "durable-resume-test",
        checkpointer,
        breakpoints: { after: ["repair"] }
      }
    );

    assert.equal(first.status, "waiting");
    assert.equal(toolCalls, 1);

    const resumed = await app.runWorkflow(
      flow,
      { item: "resume-me" },
      {
        threadId: "durable-resume-test",
        checkpointer
      }
    );

    assert.equal(resumed.status, "succeeded");
    assert.equal(toolCalls, 1);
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
