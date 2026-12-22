import { spawn } from "node:child_process";

import { createHash } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  writeFile
} from "node:fs/promises";
import { isAbsolute, join, normalize, relative, win32 as win32Path } from "node:path";

export interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type CommandExecutor = (
  executable: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal
) => Promise<ProcessResult>;

export interface TirionRepairOptions {
  rootDirectory?: string;
  executable?: string;
  executor?: CommandExecutor;
  signal?: AbortSignal;
}

function validateRunId(runId: string): void {
  const allowed =
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-";

  if (!runId || runId.length > 80) {
    throw new Error("Invalid run ID.");
  }

  for (const character of runId) {
    if (!allowed.includes(character)) {
      throw new Error("Invalid run ID.");
    }
  }
}

export function resolveTirionExecutable(
  configuredPath: string | undefined = process.env.TIRION_BIN
): string {
  const candidate = configuredPath?.trim();

  if (!candidate) {
    throw new Error(
      "TIRION_BIN must contain the absolute path to the Tirion executable."
    );
  }

  if (!isAbsolute(candidate)) {
    throw new Error(
      "TIRION_BIN must be an absolute path. PATH-based command lookup is disabled."
    );
  }

  return normalize(candidate);
}

export interface ChildEnvironmentOptions {
  platform?: NodeJS.Platform;
  source?: NodeJS.ProcessEnv;
  systemRoot?: string;
}

export function createChildEnvironment(
  options: ChildEnvironmentOptions = {}
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  const source = options.source ?? process.env;
  const directories: string[] = [];
  let delimiter: string;

  if (platform === "win32") {
    const systemRoot =
      options.systemRoot ?? source.SystemRoot ?? source.WINDIR;

    if (!systemRoot || !win32Path.isAbsolute(systemRoot)) {
      throw new Error("A valid Windows SystemRoot is required.");
    }

    const systemDirectory = win32Path.join(systemRoot, "System32");

    // Use fixed OS/vendor installation locations, never the inherited PATH.
    directories.push(systemDirectory);

    directories.push(
      win32Path.join(
        systemDirectory,
        "WindowsPowerShell",
        "v1.0"
      )
    );

    delimiter = ";";
  } else {
    directories.push("/usr/bin", "/bin");
    delimiter = ":";
  }

  // Do not inherit arbitrary environment variables or credentials.
  const allowedKeys = platform === "win32"
    ? new Set([
        "SYSTEMROOT",
        "WINDIR",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "TEMP",
        "TMP",
        "HOMEDRIVE",
        "HOMEPATH",
        "USERNAME",
        "USERDOMAIN",
        "COMSPEC",
        "PATHEXT",
        "PROGRAMDATA",
        "ALLUSERSPROFILE"
      ])
    : new Set([
        "HOME",
        "TMPDIR",
        "TEMP",
        "TMP",
        "USER",
        "LOGNAME",
        "LANG",
        "LC_ALL",
        "TERM",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_CACHE_HOME"
      ]);

  const environment: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && allowedKeys.has(key.toUpperCase())) {
      environment[key] = value;
    }
  }

  environment.PATH = directories.join(delimiter);

  return environment;
}

export function runCommand(
  executable: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const error = new Error("Process aborted before start.");
      error.name = "AbortError";
      reject(error);
      return;
    }

    const child = spawn(executable, args, {
      cwd,
      env: createChildEnvironment(),
      ...(signal ? { signal } : {}),
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const append = (current: string, chunk: Buffer): string => {
      const limit = 2_000_000;
      return (current + chunk.toString("utf8")).slice(-limit);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);

    child.stdout.on("data", chunk => {
      stdout = append(stdout, chunk);
    });

    child.stderr.on("data", chunk => {
      stderr = append(stderr, chunk);
    });

    child.once("error", error => {
      if (settled) return;

      settled = true;
      clearTimeout(timer);
      reject(error);
    });

    child.once("close", code => {
      if (settled) return;

      settled = true;
      clearTimeout(timer);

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
  const snapshot = new Map<string, string>();

  async function visit(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });

    for (const entry of entries) {
      const absolutePath = join(current, entry.name);

      if (entry.isDirectory()) {
        if (
          entry.name === ".git" ||
          entry.name === "node_modules"
        ) {
          continue;
        }

        await visit(absolutePath);
        continue;
      }

      if (!entry.isFile()) continue;

      const content = await readFile(absolutePath);
      const digest = createHash("sha256")
        .update(content)
        .digest("hex");

      snapshot.set(
        relative(directory, absolutePath).replace(/\\/g, "/"),
        digest
      );
    }
  }

  await visit(directory);

  return snapshot;
}

export function comparePaths(left: string, right: string): number {
  return left.localeCompare(right, "en", {
    numeric: true,
    sensitivity: "variant"
  });
}
function changedPaths(
  before: Map<string, string>,
  after: Map<string, string>
): string[] {
  const allPaths = new Set([
    ...before.keys(),
    ...after.keys()
  ]);

  return [...allPaths]
    .filter(file => before.get(file) !== after.get(file))
    .sort(comparePaths);
}

export async function runTirionRepair(
  runId: string,
  options: TirionRepairOptions = {}
) {
  validateRunId(runId);

  const root = options.rootDirectory ?? process.cwd();
  const demoRoot = join(root, "demo-target");
  const executable = resolveTirionExecutable(options.executable);
  const execute = options.executor ?? runCommand;

  const metadata = await stat(executable);

  if (!metadata.isFile()) {
    throw new Error("TIRION_BIN does not point to a regular file.");
  }

  const resultDirectory = join(root, ".debtzero", "runs");

  await mkdir(resultDirectory, { recursive: true });

  const version = await execute(
    executable,
    ["--version"],
    root,
    15_000,
    options.signal
  );

  if (version.code !== 0) {
    throw new Error(
      `Unable to verify Tirion executable: ${version.stderr}`
    );
  }

  const baseline = await execute(
    process.execPath,
    ["--test", "test/divide.test.js"],
    demoRoot,
    30_000,
    options.signal
  );

  if (baseline.code === 0) {
    throw new Error(
      "Baseline tests passed. The repair fixture is not in its expected broken state."
    );
  }

  if (baseline.code !== 1) {
    throw new Error(
      `Baseline tests could not execute correctly: ${baseline.stderr}`
    );
  }

  const before = await snapshotDirectory(demoRoot);

  const args = [
    "--cd", demoRoot,
    "--prompt", "@TIRION_TASK.md",
    "--mode", "build",
    "--access", "workspace",
    "--prompt-permission-mode", "fail-on-ask",
    "--format", "result-json",
    "--timeout", "240"
  ];

  const tirion = await execute(
    executable,
    args,
    root,
    270_000,
    options.signal
  );

  if (tirion.code !== 0) {
    throw new Error(
      `Tirion failed. Exit code: ${tirion.code}\n${tirion.stderr}`
    );
  }

  let parsed: {
    outcome?: {
      status?: string;
      reason?: string;
    };
    final_text?: string;
  };

  try {
    parsed = JSON.parse(tirion.stdout.trim());
  } catch {
    throw new Error("Tirion returned invalid result JSON.");
  }

  if (parsed.outcome?.status !== "completed") {
    throw new Error(
      `Tirion outcome: ${parsed.outcome?.status ?? "unknown"}. ` +
      `${parsed.outcome?.reason ?? ""}`
    );
  }

  const after = await snapshotDirectory(demoRoot);
  const changedFiles = changedPaths(before, after);

  const unexpected = changedFiles.filter(
    file => file !== "src/divide.js"
  );

  if (unexpected.length > 0) {
    throw new Error(
      `Tirion changed files outside the allowed boundary: ${unexpected.join(", ")}`
    );
  }

  if (!changedFiles.includes("src/divide.js")) {
    throw new Error(
      "Tirion completed without changing the expected source file."
    );
  }

  const tests = await execute(
    process.execPath,
    ["--test", "test/divide.test.js"],
    demoRoot,
    30_000,
    options.signal
  );

  const evidence = {
    runId,
    worker: "Tirion",
    tirionVersion: version.stdout.trim(),
    baselineExitCode: baseline.code,
    tirionOutcome: parsed.outcome,
    changedFiles,
    testExitCode: tests.code,
    capturedAt: new Date().toISOString()
  };

  const evidencePath = join(
    resultDirectory,
    `${runId}-tirion-repair.json`
  );

  const temporaryPath = `${evidencePath}.tmp`;

  await writeFile(
    temporaryPath,
    JSON.stringify(evidence, null, 2),
    "utf8"
  );

  await rename(temporaryPath, evidencePath);

  if (tests.code !== 0) {
    throw new Error(
      `Tirion's changes failed independent tests.\n${tests.stdout}\n${tests.stderr}`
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
    evidencePath: relative(root, evidencePath),
    summary: parsed.final_text ?? ""
  }));
}
