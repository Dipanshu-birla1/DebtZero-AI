# DebtZero AI — 3-minute demo plan

Target length: 2:45–2:55. Record at 1080p with the terminal font large enough to read. Keep the video moving; do not show the six-hour clock in real time.

## Before recording

- Sync the exact branch/commit you intend to submit.
- Confirm the Ollama server and `qwen3:4b-q4_K_M` are available locally.
- Confirm `TIRION_BIN` points to the installed Tirion executable.
- Preserve your local fixture and stash state. Do not run a repair demo on a fixture that contains unrelated local edits.
- Run the guarded recovery test and keep its session ID/evidence. Do not show a green recovery badge unless the script passes on the Windows machine.
- Complete the genuine six-hour unattended run separately. Capture its start/end timestamps and JSONL evidence. The demo's short smoke run is not six-hour proof.

## Timed recording script

| Time | Screen | Narration / proof |
|---|---|---|
| 0:00–0:15 | README title and workflow diagram | “DebtZero AI is a local-first autonomous code-maintenance crew. Omega coordinates evidence review and recovery, Tirion performs a bounded repair, and SonarQube provides an independent quality signal.” |
| 0:15–0:35 | Show architecture: Inspect → Debt Scout → Tirion → Quality Guardian → Report | “The roles are deliberately separated. Scout and Guardian are read-only; Tirion is the only coding worker. The current repair target is an isolated demo fixture, not arbitrary production files.” |
| 0:35–0:55 | Run baseline tests in `demo-target` | “First, the fixture's tests expose two known failures: division by zero and non-finite operands. This gives us a reproducible before state.” |
| 0:55–1:25 | Run the one-cycle autonomous smoke command; show session ID and agent/worker output | “Omega inspects the workspace and available Sonar snapshot, Scout assesses the evidence, and Tirion repairs only the approved file. Independent tests verify the result.” |
| 1:25–1:45 | Show changed-file evidence and post-repair test output | “The worker enforces a strict file boundary. The evidence records the exact changed path and test outcomes, rather than trusting the model's summary.” |
| 1:45–2:10 | Run `scripts/test-crash-recovery.ps1`; show the verified checkpoint, process termination, resume, and final assertions | “We interrupt the autonomous process after the repair is checkpointed, then resume the same session. The original Tirion tool-call ID must remain unchanged, proving the completed repair wasn't repeated. Guardian continues from the saved workflow checkpoint.” |
| 2:10–2:30 | Show Morning Report and JSONL evidence | “The morning report is generated from durable session logs and Omega checkpoints. It distinguishes real repairs from later already-healthy checks, and refuses to call a short or resumed smoke test a six-hour unattended run.” |
| 2:30–2:50 | Show GitHub Actions run and SonarQube PR dashboard | “CI validates types, tests, coverage and SonarQube. The current main and PR scans pass the Quality Gate with zero reported issues. We do not claim a live Sonar issue was fixed in this demo.” |

## Commands to have ready

Baseline test:

```powershell
Push-Location .\demo-target
node --test
Pop-Location
```

One-cycle smoke run:

```powershell
npm run debtzero:autonomous -- --duration-hours 0.01 --interval-seconds 5 --max-cycles 1
```

Crash recovery proof:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/test-crash-recovery.ps1
```

Morning handover report:

```powershell
npm run debtzero:morning-report -- --session <session-id>
```

## Evidence to show in the final 20 seconds

- Latest GitHub Actions URL and commit SHA.
- CI test count and coverage from that exact commit.
- SonarQube Quality Gate status from that exact PR analysis.
- Recovery script output and session evidence path, only after a successful local run.
- Six-hour unattended session start/end and JSONL file, only after a genuine uninterrupted six-hour run.

## Claims to avoid

- Do not say “we fixed a real SonarQube issue”: the latest scans report zero issues.
- Do not call the demo smoke test a six-hour run.
- Do not claim pull-the-plug recovery is verified until the Windows script passes.
- Do not describe the fixture repair as arbitrary production-code remediation.
- Do not imply SonarQube was re-run after the local fixture repair; the current local workflow does not do that.
