import { readFile } from "node:fs/promises";
import path from "node:path";

type JsonRecord = Record<string, unknown>;

interface EvidenceEvent extends JsonRecord {
  timestamp: string;
  sessionId: string;
  type: string;
}

interface CycleSummary {
  cycle: number;
  runId: string;
  startedAt?: string;
  completedAt?: string;
  failedAt?: string;
  resumed: boolean;
  checkpointAvailable: boolean;
  workflowStepsComplete: boolean;
  sonarStatus: string;
  qualityGate: string;
  issueCount: number | null;
  repairStatus: string;
  repairVerified: boolean;
  baselineTests: string;
  repairedTests: string;
  changedFiles: string[];
  guardianVerdict: string;
}

export interface MorningReportResult {
  sessionId: string;
  qualifyingSixHourRun: boolean;
  completedCycles: number;
  elapsedMs: number;
  markdown: string;
}

function asRecord(value: unknown): JsonRecord | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as JsonRecord
    : undefined;
}

function textValue(value: unknown, fallback = "not recorded"): string {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : fallback;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function formatDuration(milliseconds: number): string {
  if (milliseconds < 0) return "invalid";
  const totalSeconds = Math.floor(milliseconds / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return `${hours}h ${minutes}m ${seconds}s`;
}

function formatTime(value: string | undefined): string {
  if (!value) return "not recorded";
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : "invalid timestamp";
}

async function readJson(filename: string): Promise<JsonRecord> {
  const parsed: unknown = JSON.parse(await readFile(filename, "utf8"));
  const record = asRecord(parsed);
  if (!record) throw new Error("Expected a JSON object in " + filename);
  return record;
}

function parseEvidence(contents: string, sessionId: string): EvidenceEvent[] {
  const events: EvidenceEvent[] = [];
  const lines = contents.split(/\r?\n/);

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim();
    if (!line) continue;

    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error("Invalid evidence JSON on line " + (index + 1) + ".");
    }

    const record = asRecord(value);
    if (
      !record ||
      record.sessionId !== sessionId ||
      typeof record.type !== "string" ||
      typeof record.timestamp !== "string" ||
      !Number.isFinite(Date.parse(record.timestamp))
    ) {
      throw new Error("Invalid or mismatched evidence record on line " + (index + 1) + ".");
    }

    events.push(record as EvidenceEvent);
  }

  return events;
}

function cycleSummary(
  root: string,
  sessionId: string,
  cycleNumber: number,
  cycleEvents: EvidenceEvent[]
): Promise<CycleSummary> {
  return (async () => {
    const started = cycleEvents.find(event => event.type === "cycle.started");
    const completed = cycleEvents.find(event => event.type === "cycle.completed");
    const failed = cycleEvents.find(event => event.type === "cycle.failed");
    const runId = textValue(started?.runId, `session-${sessionId}-cycle-${cycleNumber}`);
    const resumed = cycleEvents.some(event => event.type === "cycle.started" && event.resumed === true);

    const summary: CycleSummary = {
      cycle: cycleNumber,
      runId,
      ...(started ? { startedAt: started.timestamp } : {}),
      ...(completed ? { completedAt: completed.timestamp } : {}),
      ...(failed ? { failedAt: failed.timestamp } : {}),
      resumed,
      checkpointAvailable: false,
      workflowStepsComplete: false,
      sonarStatus: "not recorded",
      qualityGate: "not recorded",
      issueCount: null,
      repairStatus: "not recorded",
      repairVerified: false,
      baselineTests: "not recorded",
      repairedTests: "not recorded",
      changedFiles: [],
      guardianVerdict: "not recorded"
    };

    const checkpointPath = path.join(
      root,
      ".debtzero",
      "omega",
      "workflow-checkpoints",
      runId + ".json"
    );

    let checkpoint: JsonRecord;
    try {
      checkpoint = await readJson(checkpointPath);
    } catch {
      return summary;
    }

    summary.checkpointAvailable = true;
    const state = asRecord(checkpoint.state);
    const nodes = asRecord(state?.nodes);
    const stepValues = Array.isArray(state?.steps) ? state.steps : [];
    const requiredNodes = ["inspect", "scout", "repair", "guardian", "report"];
    const succeededNodes = new Set(
      stepValues
        .map(asRecord)
        .filter((step): step is JsonRecord => step?.status === "succeeded")
        .map(step => step.nodeId)
        .filter((nodeId): nodeId is string => typeof nodeId === "string")
    );
    summary.workflowStepsComplete = requiredNodes.every(nodeId => succeededNodes.has(nodeId));

    const inspect = asRecord(nodes?.inspect);
    const inspectContent = asRecord(inspect?.content);
    const sonar = asRecord(inspectContent?.sonar);
    summary.sonarStatus = textValue(sonar?.status);
    const sonarReport = asRecord(sonar?.report);
    const qualityGate = asRecord(sonarReport?.qualityGate);
    summary.qualityGate = textValue(qualityGate?.status, "not available");
    summary.issueCount = numberValue(sonarReport?.issueCount) ?? null;

    const repairNode = asRecord(nodes?.repair);
    const repair = asRecord(repairNode?.content);
    summary.repairStatus = textValue(repair?.status);
    summary.repairVerified = (
      summary.repairStatus === "completed" && repair?.repairedTests === "passed"
    ) || (
      summary.repairStatus === "already-complete" && repair?.repairedTests === "already-passed"
    );
    summary.baselineTests = textValue(repair?.baselineTests);
    summary.repairedTests = textValue(repair?.repairedTests);
    summary.changedFiles = Array.isArray(repair?.changedFiles)
      ? repair.changedFiles.filter((item): item is string => typeof item === "string")
      : [];

    const guardianNode = asRecord(nodes?.guardian);
    const guardianText = textValue(guardianNode?.content, "");
    summary.guardianVerdict = guardianText.match(/^\s*(PASS|FAIL|NOT VERIFIED)\b/i)?.[1]?.toUpperCase()
      ?? (guardianText ? "review text recorded" : "not recorded");

    return summary;
  })();
}

/**
 * Build a human-readable handover from durable session and Omega checkpoint
 * evidence. A six-hour run is verified only when its own event log shows a
 * completed six-hour session with no resume, pause, failed cycle, or missing
 * start/completion marker. Elapsed wall time alone is not sufficient.
 */
export async function createMorningReport(
  sessionId: string,
  rootDirectory = process.cwd()
): Promise<MorningReportResult> {
  if (!/^[a-zA-Z0-9_-]{1,40}$/.test(sessionId)) {
    throw new Error("Invalid session ID.");
  }

  const root = path.resolve(rootDirectory);
  const sessionPath = path.join(root, ".debtzero", "sessions", sessionId + ".json");
  const evidencePath = path.join(root, "evidence", "autonomous", sessionId + ".jsonl");

  const [session, evidenceContents] = await Promise.all([
    readJson(sessionPath),
    readFile(evidencePath, "utf8")
  ]);
  const events = parseEvidence(evidenceContents, sessionId);

  if (session.sessionId !== sessionId) {
    throw new Error("Session checkpoint ID does not match the requested session.");
  }

  const startedAt = textValue(session.startedAt, "");
  const updatedAt = textValue(session.updatedAt, "");
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(updatedAt);
  const elapsedMs = Number.isFinite(startMs) && Number.isFinite(endMs)
    ? Math.max(0, endMs - startMs)
    : 0;

  const hasStartEvent = events.some(event => event.type === "session.started");
  const hasCompletionEvent = events.some(event => event.type === "session.completed");
  const hasResumeEvent = events.some(event => event.type === "session.resumed");
  const hasResumedCycle = events.some(event => event.type === "cycle.started" && event.resumed === true);
  const hasPauseEvent = events.some(event => event.type === "session.paused");
  const hasFailedCycle = events.some(event => event.type === "cycle.failed");
  const completedCycles = events.filter(event => event.type === "cycle.completed").length;
  const sessionCompleted = session.status === "completed";
  const sixHoursElapsed = elapsedMs >= 6 * 60 * 60 * 1000;

  const cycleNumbers = [...new Set(
    events
      .filter(event => ["cycle.started", "cycle.completed", "cycle.failed"].includes(event.type))
      .map(event => numberValue(event.cycle))
      .filter((cycle): cycle is number => cycle !== undefined)
  )].sort((a, b) => a - b);

  const cycles = await Promise.all(
    cycleNumbers.map(cycle => cycleSummary(root, sessionId, cycle, events.filter(event => event.cycle === cycle)))
  );

  const resumedCycles = cycles.filter(cycle => cycle.resumed).length;
  const failures = events.filter(event => event.type === "cycle.failed").length;
  const cycleEvidenceComplete =
    cycles.length === completedCycles &&
    cycles.length > 0 &&
    cycles.every(cycle =>
      Boolean(cycle.startedAt) &&
      Boolean(cycle.completedAt) &&
      cycle.checkpointAvailable &&
      cycle.workflowStepsComplete
    );
  const qualifyingSixHourRun =
    sessionCompleted &&
    sixHoursElapsed &&
    hasStartEvent &&
    hasCompletionEvent &&
    !hasResumeEvent &&
    !hasResumedCycle &&
    !hasPauseEvent &&
    !hasFailedCycle &&
    cycleEvidenceComplete;

  const sonarStatuses = [...new Set(cycles.map(cycle => cycle.sonarStatus))];
  const qualityGateStatuses = [...new Set(cycles.map(cycle => cycle.qualityGate))];
  const reportedIssueCounts = cycles
    .map(cycle => cycle.issueCount)
    .filter((value): value is number => value !== null);
  const sonarSummary = [
    `- Snapshots with checkpoints: ${cycles.filter(cycle => cycle.checkpointAvailable).length}/${cycles.length}.`,
    `- SonarQube integration status: ${sonarStatuses.length ? sonarStatuses.join(", ") : "no cycle evidence"}.`,
    `- Quality Gate statuses: ${qualityGateStatuses.length ? qualityGateStatuses.join(", ") : "not reported"}.`,
    `- Issue count(s) reported: ${reportedIssueCounts.length ? [...new Set(reportedIssueCounts)].join(", ") : "not available"}.`
  ];

  const successfulRepairs = cycles.filter(cycle =>
    cycle.repairStatus === "completed" && cycle.repairedTests === "passed"
  );
  const alreadyHealthyCycles = cycles.filter(cycle =>
    cycle.repairStatus === "already-complete" && cycle.repairedTests === "already-passed"
  );
  const unverifiedRepairCycles = cycles.filter(cycle => !cycle.repairVerified);
  const changedFiles = [...new Set(successfulRepairs.flatMap(cycle => cycle.changedFiles))];
  const repairSummary = [
    `- Successful fixture repairs with passing tests: ${successfulRepairs.length}.`,
    `- Later already-healthy checks (no new edit required): ${alreadyHealthyCycles.length}.`,
    `- Cycles with unverified repair evidence: ${unverifiedRepairCycles.length}.`,
    `- Files changed by verified repairs: ${changedFiles.length ? changedFiles.map(file => "`" + file + "`").join(", ") : "none recorded"}.`
  ];

  const guardianCounts = new Map<string, number>();
  for (const cycle of cycles) {
    guardianCounts.set(
      cycle.guardianVerdict,
      (guardianCounts.get(cycle.guardianVerdict) ?? 0) + 1
    );
  }
  const guardianSummary = [...guardianCounts.entries()].map(
    ([verdict, count]) => `- ${verdict}: ${count} cycle(s).`
  );

  const recoverySummary = hasResumeEvent || hasResumedCycle || resumedCycles > 0
    ? `${resumedCycles} cycle(s) resumed; ${events.filter(event => event.type === "session.resumed").length} session resume event(s) recorded.`
    : "No session or cycle resume event was recorded.";

  const attention: string[] = [];
  if (!sessionCompleted) attention.push("The session is not completed.");
  if (!sixHoursElapsed) attention.push("The recorded session window is shorter than six hours.");
  if (!hasStartEvent || !hasCompletionEvent) attention.push("The event log is missing a session start or completion marker.");
  if (hasResumeEvent || hasResumedCycle || hasPauseEvent || hasFailedCycle) attention.push("The log records a resume, pause or failed cycle; uninterrupted unattended time is not proven.");
  if (!cycleEvidenceComplete) {
    attention.push("One or more completed cycles lack a matching start event or a complete Omega checkpoint.");
  }
  if (cycles.some(cycle => cycle.sonarStatus !== "available" || cycle.qualityGate !== "OK")) {
    attention.push("At least one cycle does not have an available SonarQube snapshot with a passing Quality Gate.");
  }
  if (unverifiedRepairCycles.length > 0) {
    attention.push(`${unverifiedRepairCycles.length} cycle(s) do not show a verified Tirion result or an already-healthy fixture.`);
  }
  if (failures > 0) attention.push(`${failures} failed cycle event(s) were recorded.`);
  if (attention.length === 0) attention.push("No outstanding evidence warnings were detected by this report generator.");

  const reportLines = [
    "# DebtZero AI — Morning Report",
    "",
    `**Session:** ${sessionId}`,
    `**Generated:** ${new Date().toISOString()}`,
    "",
    "## Executive summary",
    "",
    `- **Session status:** ${textValue(session.status)}`,
    `- **Elapsed wall-clock window:** ${formatDuration(elapsedMs)}`,
    `- **Completed cycles:** ${completedCycles}`,
    `- **Failed cycles:** ${failures}`,
    `- **Six-hour unattended evidence:** ${qualifyingSixHourRun ? "VERIFIED" : "NOT VERIFIED"}`,
    "",
    "## Timeline",
    "",
    `- Started: ${formatTime(startedAt)}`,
    `- Last state update: ${formatTime(updatedAt)}`,
    `- Session completion event: ${hasCompletionEvent ? "recorded" : "missing"}`,
    `- Recovery history: ${recoverySummary}`,
    "",
    "## SonarQube",
    "",
    ...(sonarSummary.length ? sonarSummary : ["- No cycle-level SonarQube evidence was found."]),
    "",
    "## Tirion repairs",
    "",
    ...(repairSummary.length ? repairSummary : ["- No cycle-level Tirion evidence was found."]),
    "",
    "## Quality Guardian",
    "",
    ...cycles.map(cycle => `- Cycle ${cycle.cycle}: ${cycle.guardianVerdict}.`),
    ...(guardianSummary.length ? guardianSummary : ["- No Guardian evidence was found."]),
    "",
    "## Human attention",
    "",
    ...attention.map(item => `- ${item}`),
    "",
    "## Evidence integrity",
    "",
    `- Session event records parsed: ${events.length}`,
    `- Omega cycle checkpoints found: ${cycles.filter(cycle => cycle.checkpointAvailable).length}/${cycles.length}`,
    `- Checkpoints with all five workflow steps succeeded: ${cycles.filter(cycle => cycle.workflowStepsComplete).length}/${cycles.length}`,
    "- This report does not treat elapsed wall time alone as proof of a six-hour unattended run.",
    "- A passing fixture test is not represented as proof that a SonarQube issue was repaired.",
    ""
  ];

  return {
    sessionId,
    qualifyingSixHourRun,
    completedCycles,
    elapsedMs,
    markdown: reportLines.join("\n")
  };
}
