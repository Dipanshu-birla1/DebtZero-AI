type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as JsonRecord
    : undefined;
}

function asText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function getStep(steps: unknown[], nodeId: string): JsonRecord | undefined {
  return steps
    .map(asRecord)
    .find(step => step?.nodeId === nodeId);
}

function getToolContent(step: JsonRecord | undefined): JsonRecord | undefined {
  const output = asRecord(step?.output);
  return asRecord(output?.content);
}

function getAgentContent(step: JsonRecord | undefined): string | undefined {
  const output = asRecord(step?.output);
  return asText(output?.content);
}

function stepSucceeded(step: JsonRecord | undefined): boolean {
  return step?.status === "succeeded";
}

export interface VerifiedWorkflowReport {
  workflowStatus: "succeeded" | "failed";
  output: string;
  verdict: "PASS" | "NOT_VERIFIED";
  failures: string[];
}

/**
 * Build the authoritative workflow report from structured step outputs.
 * Model-generated prose is deliberately not used as evidence for scan counts,
 * Sonar availability, repair status, test results, or changed-file boundaries.
 */
export function buildVerifiedWorkflowReport(runValue: unknown): VerifiedWorkflowReport {
  const run = asRecord(runValue);
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  const failures: string[] = [];

  if (run?.status !== "succeeded") {
    failures.push("Omega workflow did not finish with status succeeded.");
  }

  const inspectStep = getStep(steps, "inspect");
  const scoutStep = getStep(steps, "scout");
  const repairStep = getStep(steps, "repair");
  const guardianStep = getStep(steps, "guardian");
  const reportStep = getStep(steps, "report");

  for (const [name, step] of [
    ["workspace inspection", inspectStep],
    ["Debt Scout", scoutStep],
    ["Tirion repair", repairStep],
    ["Quality Guardian", guardianStep],
    ["final report", reportStep]
  ] as const) {
    if (!stepSucceeded(step)) failures.push(name + " step did not succeed.");
  }

  const inspectOutput = asRecord(inspectStep?.output);
  if (inspectOutput?.ok !== true) {
    failures.push("Workspace inspection tool did not report ok=true.");
  }

  const inspection = getToolContent(inspectStep);
  const workspace = asRecord(inspection?.workspaceScan);
  const sonar = asRecord(inspection?.sonar);

  const filesScanned = workspace?.filesScanned;
  const candidateCount = workspace?.candidateCount;
  const candidates = workspace?.candidates;

  const validScan =
    workspace?.status === "completed" &&
    typeof filesScanned === "number" &&
    Number.isInteger(filesScanned) &&
    filesScanned >= 0 &&
    typeof candidateCount === "number" &&
    Number.isInteger(candidateCount) &&
    candidateCount >= 0 &&
    Array.isArray(candidates) &&
    candidateCount === candidates.length;

  if (!validScan) {
    failures.push("Workspace scan evidence is missing or internally inconsistent.");
  }

  const sonarStatus = sonar?.status;
  if (sonarStatus !== "not_configured" && sonarStatus !== "available") {
    failures.push("SonarQube status is missing or unrecognized.");
  }

  const scoutText = getAgentContent(scoutStep);
  const guardianText = getAgentContent(guardianStep);
  if (!scoutText) failures.push("Debt Scout produced no review text.");
  if (!guardianText) failures.push("Quality Guardian produced no review text.");

  const guardianDeclaredVerdict =
    guardianText?.match(/^\s*(PASS|FAIL|NOT VERIFIED)\b/i)?.[1]?.toUpperCase() ??
    "UNSPECIFIED";
  if (guardianDeclaredVerdict !== "PASS") {
    failures.push("Quality Guardian returned a non-PASS recommendation; human review is required.");
  }

  const repairOutput = asRecord(repairStep?.output);
  if (repairOutput?.ok !== true) {
    failures.push("Tirion repair tool did not report ok=true.");
  }

  const repair = getToolContent(repairStep);
  const repairStatus = repair?.status;
  const changedFiles = Array.isArray(repair?.changedFiles)
    ? repair.changedFiles
    : undefined;

  const completedRepair =
    repairStatus === "completed" &&
    repair?.baselineTests === "failed as expected" &&
    repair?.repairedTests === "passed" &&
    Array.isArray(changedFiles) &&
    changedFiles.length === 1 &&
    changedFiles[0] === "src/divide.js";

  const alreadyComplete =
    repairStatus === "already-complete" &&
    repair?.repairedTests === "already-passed" &&
    repair?.tirionInvoked === false &&
    Array.isArray(changedFiles) &&
    changedFiles.length === 0;

  if (!completedRepair && !alreadyComplete) {
    failures.push(
      "Tirion evidence does not prove a successful approved-fixture repair or an already-passing fixture."
    );
  }

  const verdict = failures.length === 0 ? "PASS" : "NOT_VERIFIED";
  const sonarSummary = sonarStatus === "not_configured"
    ? {
        status: "not_configured",
        issueAssessment: "not_assessed"
      }
    : {
        status: "available",
        issueAssessment: "available_snapshot",
        issueCount: asRecord(sonar?.report)?.issueCount ?? null,
        qualityGateStatus:
          asRecord(asRecord(sonar?.report)?.qualityGate)?.status ?? null
      };

  const report = {
    schemaVersion: 1,
    verdict,
    scope: "controlled_demo_fixture_repair",
    workflowStatus: run?.status ?? "unknown",
    evidenceChecks: {
      workspaceInspection: stepSucceeded(inspectStep) && inspectOutput?.ok === true,
      debtScoutExecution: stepSucceeded(scoutStep) && Boolean(scoutText),
      tirionRepair: completedRepair || alreadyComplete,
      qualityGuardianExecution: stepSucceeded(guardianStep) && Boolean(guardianText),
      finalReportStep: stepSucceeded(reportStep)
    },
    workspaceScan: validScan
      ? {
          status: "completed",
          filesScanned,
          candidateCount,
          interpretation: candidateCount === 0
            ? "The scanner found zero supported TODO/FIXME/HACK/XXX comment markers."
            : "The scanner found the candidate count shown; inspect the recorded scan checkpoint for details."
        }
      : {
          status: "invalid_or_incomplete"
        },
    sonar: sonarSummary,
    tirion: {
      status: repairStatus ?? "missing",
      baselineTests: repair?.baselineTests ?? null,
      repairedTests: repair?.repairedTests ?? null,
      changedFiles: changedFiles ?? [],
      verification: completedRepair
        ? "Approved fixture changed and independent tests passed."
        : alreadyComplete
          ? "Fixture already passed independent tests; Tirion was not invoked."
          : "Repair evidence is insufficient."
    },
    agentReviews: {
      debtScout: {
        execution: stepSucceeded(scoutStep) ? "succeeded" : "failed",
        narrativeAuthority: "advisory_veto_only"
      },
      qualityGuardian: {
        execution: stepSucceeded(guardianStep) ? "succeeded" : "failed",
        declaredVerdict: guardianDeclaredVerdict,
        narrativeAuthority: "advisory_veto_only"
      }
    },
    warnings: [
      ...(sonarStatus === "not_configured"
        ? ["SonarQube was not configured; no conclusion about SonarQube issues or Quality Gate can be drawn."]
        : []),
      "Model-generated agent narratives are advisory; structured scan and repair evidence determine this report.",
      "This PASS applies only to the controlled demo fixture, not to arbitrary SonarQube findings."
    ],
    failures
  };

  return {
    workflowStatus: verdict === "PASS" ? "succeeded" : "failed",
    output: JSON.stringify(report, null, 2),
    verdict,
    failures
  };
}
