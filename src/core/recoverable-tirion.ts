import { createHash } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  writeFile
} from "node:fs/promises";
import path from "node:path";

import {
  runCommand,
  runTirionRepair,
  type CommandExecutor,
  type TirionRepairOptions
} from "./tirion-worker.js";

type RepairJournalStatus =
  | "running"
  | "failed"
  | "completed"
  | "already-complete";

interface RepairJournal {
  schemaVersion: 1;
  runId: string;
  status: RepairJournalStatus;
  attempts: number;
  startedAt: string;
  updatedAt: string;
  baselineSnapshot: Record<string, string>;
  changedFiles: string[];
  recoveredFromInterruptedAttempt: boolean;
  lastError?: string;
  workerEvidencePath?: string;
}

export interface RecoverableTirionOptions {
  rootDirectory?: string;
  executable?: string;
  executor?: CommandExecutor;
  signal?: AbortSignal;
  maxAttempts?: number;
  repair?: typeof runTirionRepair;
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

function snapshotObject(
  snapshot: Map<string, string>
): Record<string, string> {
  return Object.fromEntries(
    [...snapshot.entries()].sort(([left], [right]) =>
      left.localeCompare(right, "en", {
        numeric: true,
        sensitivity: "variant"
      })
    )
  );
}

async function snapshotDirectory(
  directory: string
): Promise<Map<string, string>> {
  const snapshot = new Map<string, string>();

  async function visit(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });

    for (const entry of entries) {
      const absolutePath = path.join(current, entry.name);

      if (entry.isDirectory()) {
        if (entry.name === ".git" || entry.name === "node_modules") {
          continue;
        }

        await visit(absolutePath);
        continue;
      }

      if (!entry.isFile()) continue;

      const digest = createHash("sha256")
        .update(await readFile(absolutePath))
        .digest("hex");

      const relativePath = path
        .relative(directory, absolutePath)
        .split(path.sep)
        .join("/");

      snapshot.set(relativePath, digest);
    }
  }

  await visit(directory);
  return snapshot;
}

function changedPaths(
  before: Record<string, string>,
  after: Map<string, string>
): string[] {
  const allPaths = new Set([
    ...Object.keys(before),
    ...after.keys()
  ]);

  return [...allPaths]
    .filter(file => before[file] !== after.get(file))
    .sort((left, right) =>
      left.localeCompare(right, "en", {
        numeric: true,
        sensitivity: "variant"
      })
    );
}

async function readJournal(
  journalPath: string
): Promise<RepairJournal | undefined> {
  try {
    const content = await readFile(journalPath, "utf8");
    const parsed: unknown = JSON.parse(content);

    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("schemaVersion" in parsed) ||
      parsed.schemaVersion !== 1 ||
      !("runId" in parsed) ||
      typeof parsed.runId !== "string"
    ) {
      throw new Error("Invalid Tirion repair journal: " + journalPath);
    }

    return parsed as RepairJournal;
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return undefined;
    }

    throw error;
  }
}

async function writeJournal(
  journalPath: string,
  journal: RepairJournal
): Promise<void> {
  await mkdir(path.dirname(journalPath), { recursive: true });

  const temporaryPath = journalPath + ".tmp";
  await writeFile(
    temporaryPath,
    JSON.stringify(journal, null, 2),
    "utf8"
  );
  await rename(temporaryPath, journalPath);
}

function summarizeError(error: unknown): string {
  if (error instanceof Error) {
    return (error.name + ": " + error.message).slice(0, 500);
  }

  return "Unknown Tirion worker failure.";
}

/**
 * Makes a Tirion repair safe to retry after an interrupted process.
 *
 * The operation journal is written before the coding agent starts. If the
 * process stops after the source file changes but before the worker records
 * success, a later invocation re-runs tests and verifies the original
 * workspace snapshot before marking the operation recovered.
 */
export async function runRecoverableTirionRepair(
  runId: string,
  options: RecoverableTirionOptions = {}
) {
  validateRunId(runId);

  const root = path.resolve(options.rootDirectory ?? process.cwd());
  const demoRoot = path.join(root, "demo-target");
  const runsDirectory = path.join(root, ".debtzero", "runs");
  const journalPath = path.join(
    runsDirectory,
    runId + "-tirion-operation.json"
  );
  const execute = options.executor ?? runCommand;
  const repair = options.repair ?? runTirionRepair;
  const maxAttempts = options.maxAttempts ?? 2;

  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 5) {
    throw new Error("maxAttempts must be an integer between 1 and 5.");
  }

  await mkdir(runsDirectory, { recursive: true });

  const previous = await readJournal(journalPath);

  if (previous && previous.runId !== runId) {
    throw new Error("Tirion repair journal run ID does not match.");
  }

  const baseline = await execute(
    process.execPath,
    ["--test", "test/divide.test.js"],
    demoRoot,
    30_000,
    options.signal
  );

  const currentSnapshot = await snapshotDirectory(demoRoot);

  if (baseline.code === 0) {
    if (previous?.status === "completed") {
      return {
        status: "completed" as const,
        runId,
        worker: "Tirion",
        repairedTests: "passed",
        changedFiles: previous.changedFiles,
        recoveredFromInterruptedAttempt:
          previous.recoveredFromInterruptedAttempt,
        evidencePath: path.relative(root, journalPath)
      };
    }

    if (
      previous &&
      (previous.status === "running" || previous.status === "failed")
    ) {
      const changed = changedPaths(
        previous.baselineSnapshot,
        currentSnapshot
      );
      const unexpected = changed.filter(
        file => file !== "src/divide.js"
      );

      if (unexpected.length > 0) {
        throw new Error(
          "Interrupted Tirion attempt changed files outside the approved boundary: " +
          unexpected.join(", ")
        );
      }

      const recovered = changed.includes("src/divide.js");
      const completed: RepairJournal = {
        ...previous,
        status: recovered ? "completed" : "already-complete",
        updatedAt: new Date().toISOString(),
        changedFiles: changed,
        recoveredFromInterruptedAttempt: recovered,
        lastError: undefined
      };

      await writeJournal(journalPath, completed);

      return {
        status: completed.status,
        runId,
        worker: "Tirion",
        repairedTests: "passed",
        changedFiles: changed,
        recoveredFromInterruptedAttempt: recovered,
        evidencePath: path.relative(root, journalPath)
      };
    }

    const alreadyComplete: RepairJournal = {
      schemaVersion: 1,
      runId,
      status: "already-complete",
      attempts: 0,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      baselineSnapshot: snapshotObject(currentSnapshot),
      changedFiles: [],
      recoveredFromInterruptedAttempt: false
    };

    await writeJournal(journalPath, alreadyComplete);

    return {
      status: "already-complete" as const,
      runId,
      worker: "Tirion",
      tirionInvoked: false,
      repairedTests: "already-passed",
      changedFiles: [],
      recoveredFromInterruptedAttempt: false,
      evidencePath: path.relative(root, journalPath)
    };
  }

  if (baseline.code !== 1) {
    throw new Error(
      "Baseline tests could not execute correctly: " + baseline.stderr
    );
  }

  if (
    previous?.status === "completed" ||
    previous?.status === "already-complete"
  ) {
    throw new Error(
      "The previously completed Tirion repair has regressed: baseline tests fail."
    );
  }

  let journal: RepairJournal;

  if (previous) {
    const changed = changedPaths(
      previous.baselineSnapshot,
      currentSnapshot
    );
    const unexpected = changed.filter(
      file => file !== "src/divide.js"
    );

    if (unexpected.length > 0) {
      throw new Error(
        "Tirion retry found changes outside the approved boundary: " +
        unexpected.join(", ")
      );
    }

    if (previous.attempts >= maxAttempts) {
      throw new Error(
        "Tirion repair exhausted its " + maxAttempts + " allowed attempts."
      );
    }

    journal = {
      ...previous,
      status: "running",
      attempts: previous.attempts + 1,
      updatedAt: new Date().toISOString(),
      changedFiles: changed,
      lastError: undefined
    };
  } else {
    journal = {
      schemaVersion: 1,
      runId,
      status: "running",
      attempts: 1,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      baselineSnapshot: snapshotObject(currentSnapshot),
      changedFiles: [],
      recoveredFromInterruptedAttempt: false
    };
  }

  await writeJournal(journalPath, journal);

  try {
    const result = await repair(runId, {
      rootDirectory: root,
      executable: options.executable,
      executor: execute,
      signal: options.signal
    } satisfies TirionRepairOptions);

    const finalSnapshot = await snapshotDirectory(demoRoot);
    const changed = changedPaths(
      journal.baselineSnapshot,
      finalSnapshot
    );
    const unexpected = changed.filter(
      file => file !== "src/divide.js"
    );

    if (unexpected.length > 0) {
      throw new Error(
        "Tirion changed files outside the approved boundary: " +
        unexpected.join(", ")
      );
    }

    if (!changed.includes("src/divide.js")) {
      throw new Error(
        "Tirion completed without changing the expected source file."
      );
    }

    const completed: RepairJournal = {
      ...journal,
      status: "completed",
      updatedAt: new Date().toISOString(),
      changedFiles: changed,
      recoveredFromInterruptedAttempt: false,
      workerEvidencePath: result.evidencePath
    };

    await writeJournal(journalPath, completed);

    return {
      ...result,
      status: "completed" as const,
      recoveredFromInterruptedAttempt: false,
      operationEvidencePath: path.relative(root, journalPath)
    };
  } catch (error) {
    const failed: RepairJournal = {
      ...journal,
      status: "failed",
      updatedAt: new Date().toISOString(),
      lastError: summarizeError(error)
    };

    await writeJournal(journalPath, failed);
    throw error;
  }
}
