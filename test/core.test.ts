import { normalizeSonarHost } from "../src/core/sonar-client.js";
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
    ProgramFiles: "C:\\Program Files",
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
    programFiles: "C:\\Program Files",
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
      path.win32.join("C:\\Program Files", "nodejs"),
      path.win32.join("C:\\Program Files", "Git", "cmd")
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
      ProgramFiles: "C:\\Program Files",
      PATH: "C:\\Users\\test\\writable-bin"
    },
    systemRoot: "C:\\Windows",
    programFiles: "C:\\Program Files"
  });

  assert.equal(
    environment.PATH?.includes("writable-bin"),
    false
  );
});
