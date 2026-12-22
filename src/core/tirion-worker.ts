import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  writeFile
} from "node:fs/promises";
import path from "node:path";

interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function findTirionBinary(): string {
  if (process.env.TIRION_BIN) {
    return process.env.TIRION_BIN;
  }

  if (process.platform === "win32") {
    const lookup = spawnSync("where.exe", ["tirion"], {
      encoding: "utf8",
      windowsHide: true
    });

    if (lookup.status === 0) {
      const paths = lookup.stdout
        .split(/\r?\n/)
        .map(value => value.trim())
        .filter(Boolean);

      const executable = paths.find(value => /\.exe$/i.test(value));

      if (executable) {
        return executable;
      }
    }
  }

  return "tirion";
}

function runProcess(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);

    child.stdout.on("data", chunk => {
      stdout += chunk.toString();
    });

    child.stderr.on("data", chunk => {
      stderr += chunk.toString();
    });

    child.once("error", error => {
      clearTimeout(timeout);
      reject(error);
    });

    child.once("close", code => {
      clearTimeout(timeout);

      resolve({
        code,
        stdout,
        stderr: timedOut
          ? `${stderr}\nProcess timed out.`
          : stderr
      });
    });
  });
}

async function snapshotDirectory(
  directory: string
): Promise<Map<string, string>> {
  const result = new Map<string, string>();

  async function visit(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      const relative = path
        .relative(directory, fullPath)
        .replace(/\\/g, "/");

      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git") {
          continue;
        }

        await visit(fullPath);
        continue;
      }

      if (!entry.isFile()) continue;

      const content = await readFile(fullPath);

      result.set(
        relative,
        createHash("sha256").update(content).digest("hex")
      );
    }
  }

  await visit(directory);
  return result;
}

export async function runTirionRepair(runId: string) {
  const root = process.cwd();
  const demoRoot = path.join(root, "demo-target");
  const resultDirectory = path.join(root, ".debtzero", "runs");

  await mkdir(resultDirectory, { recursive: true });

  const tirionBinary = findTirionBinary();

  // Confirm the CLI is reachable.
  const version = await runProcess(
    tirionBinary,
    ["--version"],
    root,
    15000
  );

  if (version.code !== 0) {
    throw new Error(
      `Cannot run Tirion. Verify installation or set TIRION_BIN.\n${version.stderr}`
    );
  }

  // Baseline test must fail before repair.
  const baseline = await runProcess(
    process.execPath,
    ["--test", "test/divide.test.js"],
    demoRoot,
    30000
  );

  if (baseline.code === 0) {
    throw new Error("Expected the demo's baseline tests to fail.");
  }

  const before = await snapshotDirectory(demoRoot);

  // Workspace is deliberately restricted to the demo-target folder.
  const args = [
    "--cd", demoRoot,
    "--prompt", "@TIRION_TASK.md",
    "--mode", "build",
    "--access", "workspace",
    "--prompt-permission-mode", "fail-on-ask",
    "--format", "result-json",
    "--timeout", "240"
  ];

  const tirion = await runProcess(
    tirionBinary,
    args,
    root,
    270000
  );

  if (tirion.code !== 0) {
    throw new Error(
      `Tirion did not complete successfully.\n` +
      `Exit code: ${tirion.code}\n` +
      `STDOUT:\n${tirion.stdout}\n` +
      `STDERR:\n${tirion.stderr}`
    );
  }

  let result: {
    outcome?: { status?: string; reason?: string };
    final_text?: string;
    session_id?: string;
  };

  try {
    result = JSON.parse(tirion.stdout.trim());
  } catch {
    throw new Error(
      `Could not parse Tirion result JSON.\n${tirion.stdout}\n${tirion.stderr}`
    );
  }

  if (result.outcome?.status !== "completed") {
    throw new Error(
      `Tirion outcome was ${result.outcome?.status ?? "unknown"}: ` +
      `${result.outcome?.reason ?? result.final_text ?? ""}`
    );
  }

  const after = await snapshotDirectory(demoRoot);

  const allPaths = new Set([
    ...before.keys(),
    ...after.keys()
  ]);

  const changedFiles = [...allPaths].filter(
    file => before.get(file) !== after.get(file)
  );

  // Enforce the demo task's file-change boundary.
  const unexpected = changedFiles.filter(
    file => file !== "src/divide.js"
  );

  if (unexpected.length > 0) {
    throw new Error(
      `Tirion changed files outside the allowed file: ${unexpected.join(", ")}`
    );
  }

  if (!changedFiles.includes("src/divide.js")) {
    throw new Error("Tirion did not modify the expected source file.");
  }

  // Independent test verification.
  const tests = await runProcess(
    process.execPath,
    ["--test", "test/divide.test.js"],
    demoRoot,
    30000
  );

  const evidence = {
    runId,
    worker: "Tirion",
    tirionVersion: version.stdout.trim(),
    outcome: result.outcome,
    baselineExitCode: baseline.code,
    repairedTestExitCode: tests.code,
    changedFiles,
    finalText: result.final_text ?? "",
    capturedAt: new Date().toISOString()
  };

  const evidencePath = path.join(
    resultDirectory,
    `${runId}-tirion-repair.json`
  );

  await writeFile(
    evidencePath,
    JSON.stringify(evidence, null, 2),
    "utf8"
  );

  if (tests.code !== 0) {
    throw new Error(
      `Tirion finished, but tests still fail.\n${tests.stdout}\n${tests.stderr}`
    );
  }

  return JSON.parse(JSON.stringify({
    status: "completed",
    runId,
    worker: "Tirion",
    tirionVersion: version.stdout.trim(),
    baselineTests: "failed as expected",
    repairedTests: "passed",
    changedFiles,
    evidencePath: path.relative(root, evidencePath),
    summary: result.final_text ?? ""
  }));
}
