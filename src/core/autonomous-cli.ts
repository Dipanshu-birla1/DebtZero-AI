import { randomUUID } from "node:crypto";

import {
  runAutonomousSession,
  type AutonomousSessionResult
} from "./autonomous-session.js";
import type { runDebtZeroWorkflow } from "./omega-workflow.js";

export interface AutonomousCliOptions {
  resumeSessionId?: string;
  durationHours: number;
  intervalSeconds: number;
  maxCycles?: number;
  help: boolean;
}

function parsePositiveNumber(
  flag: string,
  value: string | undefined
): number {
  if (value === undefined) {
    throw new Error("Missing value for " + flag + ".");
  }

  const parsed = Number(value);

  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(flag + " must be a positive number.");
  }

  return parsed;
}

export function parseAutonomousArguments(
  args: string[]
): AutonomousCliOptions {
  const options: AutonomousCliOptions = {
    durationHours: 6,
    intervalSeconds: 300,
    help: false
  };

  for (let index = 0; index < args.length; index++) {
    const argument = args[index];

    if (argument === "--help") {
      options.help = true;
      return options;
    }

    if (argument === "--resume") {
      const sessionId = args[++index];
      if (!sessionId) {
        throw new Error("--resume requires a session ID.");
      }
      options.resumeSessionId = sessionId;
      continue;
    }

    if (argument === "--duration-hours") {
      options.durationHours = parsePositiveNumber(
        argument,
        args[++index]
      );
      continue;
    }

    if (argument === "--interval-seconds") {
      options.intervalSeconds = parsePositiveNumber(
        argument,
        args[++index]
      );
      continue;
    }

    if (argument === "--max-cycles") {
      const value = parsePositiveNumber(argument, args[++index]);
      if (!Number.isInteger(value)) {
        throw new Error("--max-cycles must be a positive integer.");
      }
      options.maxCycles = value;
      continue;
    }

    throw new Error("Unknown argument: " + argument);
  }

  if (options.durationHours > 6) {
    throw new Error("--duration-hours cannot exceed six hours.");
  }

  return options;
}

export interface AutonomousCliDependencies {
  runSession?: typeof runAutonomousSession;
  runWorkflow?: typeof runDebtZeroWorkflow;
  write?: (value: string) => unknown;
}

const helpText =
  "DebtZero AI autonomous runner\n\n" +
  "Start the default six-hour session:\n" +
  "  npm run debtzero:autonomous\n\n" +
  "Resume an interrupted session:\n" +
  "  npm run debtzero:autonomous -- --resume <session-id>\n\n" +
  "Run a local smoke test (not six-hour evidence):\n" +
  "  npm run debtzero:autonomous -- --duration-hours 0.01 --interval-seconds 5 --max-cycles 2\n";

export async function runAutonomousCli(
  args: string[] = process.argv.slice(2),
  dependencies: AutonomousCliDependencies = {}
): Promise<AutonomousSessionResult | undefined> {
  const options = parseAutonomousArguments(args);
  const write = dependencies.write ?? (value => process.stdout.write(value));

  if (options.help) {
    write(helpText);
    return undefined;
  }

  const runSession = dependencies.runSession ?? runAutonomousSession;
  const runWorkflow = dependencies.runWorkflow ??
    (await import("./omega-workflow.js")).runDebtZeroWorkflow;
  const controller = new AbortController();

  const abort = () => controller.abort();
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);

  const sessionId = options.resumeSessionId ?? randomUUID();

  try {
    write("DebtZero AI autonomous execution\n");
    write("Session ID: " + sessionId + "\n");
    write(
      "Duration: " + options.durationHours + " hours; interval: " +
      options.intervalSeconds + " seconds\n"
    );

    const result = await runSession({
      sessionId,
      resume: options.resumeSessionId !== undefined,
      durationMs: options.durationHours * 60 * 60 * 1000,
      intervalMs: options.intervalSeconds * 1000,
      maxCycles: options.maxCycles,
      signal: controller.signal,
      runCycle: (runId, onEvent) =>
        runWorkflow(runId, {
          signal: controller.signal,
          onEvent
        })
    });

    write("\nSession result:\n");
    write(JSON.stringify(result, null, 2) + "\n");

    return result;
  } finally {
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
  }
}
