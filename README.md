# DebtZero AI — Autonomous Technical Debt Night Crew

DebtZero AI is a local-first autonomous code-maintenance workflow built with **Omega, Tirion, SonarQube Cloud and Ollama**. It inspects a workspace, asks two read-only agents to assess the evidence, delegates a bounded repair to Tirion, and records recoverable execution evidence.

> **Scope note:** the current Tirion worker repairs a controlled fixture at `demo-target/src/divide.js`. SonarQube findings are fetched and supplied to the agents as a live snapshot, but arbitrary Sonar issue paths are not yet passed through to Tirion. The workflow does not run a fresh Sonar analysis after the fixture repair.

## Workflow

```text
Inspect workspace + SonarQube snapshot
                |
                v
          Debt Scout
       read-only triage
                |
                v
             Tirion
    bounded demo-fixture repair
                |
                v
        Quality Guardian
    independent read-only review
                |
                v
        Review report + evidence
```

- **Inspect:** scans source comments for `TODO`, `FIXME`, `HACK` and `XXX` markers. When `SONAR_TOKEN` is set, it also retrieves the latest SonarQube Cloud issues and Quality Gate snapshot. These are kept as separate evidence sources.
- **Debt Scout:** an Omega agent that prioritizes the supplied evidence. It has no write tools and is instructed not to invent SonarQube issue keys, rules or severities.
- **Tirion:** runs the controlled fixture task. A durable operation journal records the starting snapshot, attempt count, status and changed files. The worker rejects changes outside the approved fixture file and runs independent Node tests.
- **Quality Guardian:** a second Omega agent that reviews the scanner output, Scout assessment and Tirion evidence. It cannot edit code or merge a pull request.
- **Evidence contract:** after Omega finishes, DebtZero derives its authoritative JSON report from structured step outputs. The report distinguishes `sonar.status: not_configured` from a verified zero-issue result, checks that scanner candidate counts match their records, and verifies Tirion's test result and exact changed-file boundary. Agent prose cannot establish facts or turn failed structured evidence into a pass. Quality Guardian may veto a proposed PASS and request human review, but its narrative cannot replace the scanner, test or changed-file evidence. An invalid evidence contract marks the workflow failed and pauses the autonomous session.

Both agents run sequentially on the same local Ollama model. The model is not loaded twice in parallel.

## Requirements

- Windows 11 or another supported Node.js environment.
- Node.js 24 (the project uses Omega Core 1.9.0).
- [Ollama](https://ollama.com/) with the Qwen3 4B model.
- Tirion CLI installed, with its executable path available for `TIRION_BIN`.
- A SonarQube Cloud token for live findings in the local workflow (optional for the workspace scan; required for Sonar snapshot data).

## Setup

Install the project dependencies:

```powershell
npm ci
```

Pull the local model:

```powershell
ollama pull qwen3:4b-q4_K_M
```

Configure the environment in the PowerShell session used to run DebtZero:

```powershell
$env:OLLAMA_HOST = "http://127.0.0.1:11434"
$env:OLLAMA_MODEL = "qwen3:4b-q4_K_M"
$env:TIRION_BIN = "<absolute path to Tirion executable>"

# Optional: enables live SonarQube Cloud issue and Quality Gate snapshots.
$env:SONAR_TOKEN = "<SonarQube token>"

# Optional: scope the SonarQube snapshot to a pull request.
$env:SONAR_PULL_REQUEST = "<pull request number>"
```

The local agents use a 4,096-token context window and temperature 0. No OpenAI or Gemini API key is needed for the local model path.

## Run

Start a short smoke test:

```powershell
npm run debtzero:autonomous -- --duration-hours 0.01 --interval-seconds 5 --max-cycles 1
```

Start the default six-hour unattended session:

```powershell
npm run debtzero:autonomous
```

The CLI prints a session ID. Save it. To resume the same session after the process or machine is restarted:

```powershell
npm run debtzero:autonomous -- --resume <session-id>
```

A smoke test is useful for checking the local setup, but it is **not** six-hour unattended-run evidence. A valid six-hour record must show the real session's start and completion timestamps and its cycle events.

## Pull-the-plug recovery test (Windows)

After `npm ci` and with Ollama and Tirion available, run the guarded process-kill test from PowerShell:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/test-crash-recovery.ps1
```

The script verifies that the fixture begins with failing tests, starts a one-cycle Omega session, waits for a persisted checkpoint proving Tirion finished and Guardian output has not yet been checkpointed, and terminates only the verified autonomous process tree. It then resumes the same session and checks that Guardian and the final report complete while the original Tirion tool-call ID remains unchanged. This proves the completed repair step was not repeated.

The test restores the fixture's exact original bytes in a `finally` block. It keeps the generated session, checkpoint and JSONL evidence for inspection. It is a short recovery demonstration only; it is **not** the required uninterrupted six-hour run.

## Persistence and recovery

DebtZero uses several separate recovery layers:

- `.debtzero/omega/workflow-checkpoints/<run-id>.json`: latest completed-superstep Omega checkpoint, atomically written after each completed superstep.
- `.debtzero/omega/workflow-runs.json`: completed Omega workflow records.
- `.debtzero/omega/memory.json`: persistent Omega agent session memory.
- `.debtzero/omega/tool-journal/`: durable Omega tool-call journal.
- `.debtzero/runs/<run-id>-tirion-operation.json`: Tirion operation journal and workspace-change evidence.
- `.debtzero/sessions/<session-id>.json`: six-hour session cursor, deadline and resume state.
- `evidence/autonomous/<session-id>.jsonl`: timestamped session and workflow event log.

Only `after_superstep` checkpoints are retained for recovery. If a process stops during a step, the next invocation resumes from the last completed superstep. The interrupted step may run again. The Tirion operation journal is responsible for detecting and reconciling an interrupted repair before another attempt is accepted.

The workflow never auto-merges code. A successful agent review is not a substitute for independent tests, the SonarQube Quality Gate, or human review.

## Demo and judging walkthrough

See [DEMO.md](DEMO.md) for a timed recording script (under three minutes), the exact commands, the recommended screen order and the evidence to show. The guide explicitly separates the smoke test, crash-recovery test and uninterrupted six-hour run so they are not presented as interchangeable proof.

## Validation

Run the checks locally:

```powershell
npm run typecheck
npm run test:coverage
```

The GitHub Actions workflow also runs TypeScript validation, unit tests/coverage and SonarQube Cloud analysis on pull requests. See [the project Actions runs](https://github.com/Dipanshu-birla1/DebtZero-AI/actions).

## Morning handover report

After a session finishes, generate a readable evidence-based report:

```powershell
npm run debtzero:morning-report -- --session <session-id>
```

The command writes `reports/morning-<session-id>.md`. It summarizes the session window, completed and failed cycles, recovery events, SonarQube snapshots, Tirion test outcomes, changed files and Quality Guardian review. It reads the persisted session state, append-only JSONL log and Omega workflow checkpoints; it does not ask a model to invent a summary.

The report marks six-hour unattended evidence as `VERIFIED` only when the session is completed, its event log has start and completion markers, at least one cycle completed, the recorded window is at least six hours, and there are no pause, resume or failed-cycle events. A resumed crash-recovery smoke test is intentionally not treated as an uninterrupted six-hour run. Missing or incomplete SonarQube evidence remains visible as a warning, not a pass.

## Current limitations

1. **Sonar-to-Tirion mapping is not complete.** SonarQube issues are visible to the Scout and Guardian, but the current worker still repairs the fixed demo fixture rather than an arbitrary issue-selected source path.
2. **No post-repair Sonar scan is run by the local workflow.** The Quality Gate supplied to the agents is the snapshot retrieved at inspection time; do not report it as a post-repair gate.
3. **The Guardian produces a review report, not an automatic merge approval.** Changes remain subject to deterministic worker checks, CI and human review.

These boundaries are deliberate: the workflow must not claim that a Sonar issue was fixed when the repair evidence only applies to the demo fixture.
