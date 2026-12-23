$ErrorActionPreference = "Stop"
$project = Split-Path -Parent $PSScriptRoot
Set-Location $project

$node = (Get-Command node.exe -ErrorAction Stop).Source
$tsxCli = Join-Path $project "node_modules\tsx\dist\cli.mjs"
$entry = Join-Path $project "src\autonomous.ts"
$fixtureRelative = "demo-target/src/divide.js"
$fixturePath = Join-Path $project "demo-target\src\divide.js"
$sessionDirectory = Join-Path $project ".debtzero\sessions"
$checkpointDirectory = Join-Path $project ".debtzero\omega\workflow-checkpoints"
$evidenceDirectory = Join-Path $project "evidence\autonomous"

if (!(Test-Path $tsxCli) -or !(Test-Path $entry) -or !(Test-Path $fixturePath)) {
    throw "Required project files are missing. Run npm ci first."
}
if ([string]::IsNullOrWhiteSpace($env:TIRION_BIN) -or !(Test-Path $env:TIRION_BIN)) {
    throw "TIRION_BIN must point to an existing Tirion executable."
}

git diff --quiet -- $fixtureRelative
if ($LASTEXITCODE -ne 0) { throw "The demo fixture has unstashed local changes. Preserve them first." }
git diff --cached --quiet -- $fixtureRelative
if ($LASTEXITCODE -ne 0) { throw "The demo fixture has staged changes. Preserve or unstage them first." }

$originalFixtureBytes = [System.IO.File]::ReadAllBytes($fixturePath)
$process = $null
$sessionId = $null
$stdout = Join-Path $env:TEMP ("debtzero-recovery-" + [guid]::NewGuid().ToString("N") + ".out.log")
$stderr = Join-Path $env:TEMP ("debtzero-recovery-" + [guid]::NewGuid().ToString("N") + ".err.log")
$resumeStdout = $stdout + ".resume"
$resumeStderr = $stderr + ".resume"
$testSucceeded = $false

try {
    Write-Host "[1/6] Verify the fixture has failing baseline tests." -ForegroundColor Cyan
    Push-Location (Join-Path $project "demo-target")
    try {
        $baselineOutput = @(& $node --test 2>&1)
        $baselineExit = $LASTEXITCODE
        $baselineText = $baselineOutput -join [Environment]::NewLine
        Write-Host $baselineText
    }
    finally { Pop-Location }
    if (
        $baselineExit -eq 0 -or
        $baselineText -notmatch "rejects division by zero" -or
        $baselineText -notmatch "rejects non-finite operands" -or
        $baselineText -notmatch "fail\s+[1-9]"
    ) {
        throw "The fixture did not fail for the two expected reasons. Refusing to run the recovery test."
    }

    Write-Host "[2/6] Launch a one-cycle autonomous session." -ForegroundColor Cyan
    $launchTime = Get-Date
    $arguments = @($tsxCli, $entry, "--duration-hours", "0.05", "--interval-seconds", "5", "--max-cycles", "1")
    $launchParameters = @{
        FilePath = $node
        ArgumentList = $arguments
        WorkingDirectory = $project
        PassThru = $true
        RedirectStandardOutput = $stdout
        RedirectStandardError = $stderr
    }
    $process = Start-Process @launchParameters

    $sessionFile = $null
    $sessionDeadline = (Get-Date).AddSeconds(30)
    while ((Get-Date) -lt $sessionDeadline) {
        $candidates = Get-ChildItem $sessionDirectory -Filter "*.json" -ErrorAction SilentlyContinue |
            Where-Object { $_.LastWriteTime -ge $launchTime.AddSeconds(-1) } |
            Sort-Object LastWriteTime -Descending
        foreach ($candidate in $candidates) {
            try {
                $candidateState = Get-Content $candidate.FullName -Raw | ConvertFrom-Json
                if ($candidateState.ownerPid -eq $process.Id) {
                    $sessionFile = $candidate
                    $sessionId = [System.IO.Path]::GetFileNameWithoutExtension($candidate.Name)
                    break
                }
            } catch { }
        }
        if ($sessionFile) { break }
        $process.Refresh()
        if ($process.HasExited) {
            $outText = if (Test-Path $stdout) { [IO.File]::ReadAllText($stdout) } else { "" }
            $errText = if (Test-Path $stderr) { [IO.File]::ReadAllText($stderr) } else { "" }
            throw ("Autonomous process exited before session creation." + [Environment]::NewLine + "STDOUT:" + [Environment]::NewLine + $outText + [Environment]::NewLine + "STDERR:" + [Environment]::NewLine + $errText)
        }
        Start-Sleep -Milliseconds 250
    }
    if (!$sessionFile) { throw "Could not identify the session from its persisted owner PID." }
    Write-Host "Session: $sessionId; PID: $($process.Id)"

    Write-Host "[3/6] Wait for repair-complete / Guardian-not-checkpointed checkpoint." -ForegroundColor Cyan
    $runId = "session-$sessionId-cycle-1"
    $checkpointPath = Join-Path $checkpointDirectory ($runId + ".json")
    $boundaryDeadline = (Get-Date).AddMinutes(5)
    $repairToolCallId = $null
    while ((Get-Date) -lt $boundaryDeadline) {
        if (Test-Path $checkpointPath) {
            try {
                $checkpoint = Get-Content $checkpointPath -Raw | ConvertFrom-Json
                $nodes = $checkpoint.state.nodes
                $nodeNames = @($nodes.PSObject.Properties.Name)
                $repairNode = $nodes.repair
                $repair = $repairNode.content
                $atBoundary = (
                    $checkpoint.phase -eq "after_superstep" -and
                    $repairNode.ok -eq $true -and
                    $repair.status -eq "completed" -and
                    $repair.repairedTests -eq "passed" -and
                    @($repair.changedFiles).Count -eq 1 -and
                    $repair.changedFiles[0] -eq "src/divide.js" -and
                    ($nodeNames -notcontains "guardian")
                )
                if ($atBoundary) { $repairToolCallId = $repairNode.id; break }
            } catch { }
        }
        $process.Refresh()
        if ($process.HasExited) {
            $outText = if (Test-Path $stdout) { [IO.File]::ReadAllText($stdout) } else { "" }
            $errText = if (Test-Path $stderr) { [IO.File]::ReadAllText($stderr) } else { "" }
            throw ("Autonomous process exited before the repair checkpoint." + [Environment]::NewLine + "STDOUT:" + [Environment]::NewLine + $outText + [Environment]::NewLine + "STDERR:" + [Environment]::NewLine + $errText)
        }
        Start-Sleep -Milliseconds 250
    }
    if (!$repairToolCallId) { throw "Timed out before the verified repair/Guardian boundary." }

    $sessionState = Get-Content $sessionFile.FullName -Raw | ConvertFrom-Json
    if ($sessionState.status -ne "running" -or $sessionState.activeCycle -ne 1) {
        throw "Session state is not active at the expected recovery boundary."
    }
    $process.Refresh()
    if ($process.HasExited) { throw "Autonomous process exited before controlled termination." }
    Write-Host "Verified Tirion repair; Guardian output has not been checkpointed. Tool call: $repairToolCallId" -ForegroundColor Green

    Write-Host "[4/6] Terminate the verified autonomous PID and verify saved cursor." -ForegroundColor Cyan
    $processInfo = Get-CimInstance Win32_Process -Filter "ProcessId = $($process.Id)"
    if (!$processInfo -or $processInfo.CommandLine -notmatch "autonomous\.ts") {
        throw "PID verification failed. Refusing to terminate a process."
    }
    & taskkill.exe /PID $process.Id /T /F | Out-Null
    Start-Sleep -Milliseconds 500
    $process.Refresh()
    if (!$process.HasExited) { throw "Process is still alive after termination." }

    $interruptedState = Get-Content $sessionFile.FullName -Raw | ConvertFrom-Json
    if ($interruptedState.status -ne "running" -or $interruptedState.activeCycle -ne 1) {
        throw "Saved session cursor was not preserved after process termination."
    }
    Write-Host "Process terminated; active cycle cursor persisted." -ForegroundColor Green

    Write-Host "[5/6] Resume the exact session and verify continuation." -ForegroundColor Cyan
    $resumeArguments = @($tsxCli, $entry, "--resume", $sessionId, "--max-cycles", "1")
    $resumeParameters = @{
        FilePath = $node
        ArgumentList = $resumeArguments
        WorkingDirectory = $project
        PassThru = $true
        Wait = $true
        RedirectStandardOutput = $resumeStdout
        RedirectStandardError = $resumeStderr
    }
    $resumeProcess = Start-Process @resumeParameters
    $resumeOut = if (Test-Path $resumeStdout) { [IO.File]::ReadAllText($resumeStdout) } else { "" }
    $resumeErr = if (Test-Path $resumeStderr) { [IO.File]::ReadAllText($resumeStderr) } else { "" }
    if ($resumeProcess.ExitCode -ne 0) {
        throw ("Resume failed with exit code " + $resumeProcess.ExitCode + "." + [Environment]::NewLine + "STDOUT:" + [Environment]::NewLine + $resumeOut + [Environment]::NewLine + "STDERR:" + [Environment]::NewLine + $resumeErr)
    }
    Write-Host $resumeOut

    $finalSession = Get-Content $sessionFile.FullName -Raw | ConvertFrom-Json
    $finalCheckpoint = Get-Content $checkpointPath -Raw | ConvertFrom-Json
    $finalNodes = $finalCheckpoint.state.nodes
    $finalRepair = $finalNodes.repair
    $finalNodeNames = @($finalNodes.PSObject.Properties.Name)
    $finalSteps = @($finalCheckpoint.state.steps)
    foreach ($requiredNode in @("input", "inspect", "scout", "repair", "guardian", "report")) {
        $step = $finalSteps | Where-Object { $_.nodeId -eq $requiredNode } | Select-Object -First 1
        if (!$step -or $step.status -ne "succeeded") {
            throw "Final workflow step '$requiredNode' is not recorded as succeeded."
        }
    }
    if ($finalRepair.id -ne $repairToolCallId) {
        throw "Tirion's repair tool-call ID changed after resume; completed repair may have been repeated."
    }
    if (($finalNodeNames -notcontains "guardian") -or ($finalNodeNames -notcontains "report")) {
        throw "Guardian and final report did not complete after resume."
    }
    if (
        $finalSession.status -ne "paused" -or
        $finalSession.stopReason -ne "max-cycles-reached" -or
        $finalSession.completedCycles -ne 1 -or
        $null -ne $finalSession.activeCycle
    ) {
        throw "Resumed session did not finish the expected single cycle cleanly."
    }

    $evidencePath = Join-Path $evidenceDirectory ($sessionId + ".jsonl")
    $events = Get-Content $evidencePath | ForEach-Object { $_ | ConvertFrom-Json }
    $hasResume = @($events | Where-Object { $_.type -eq "session.resumed" }).Count -gt 0
    $hasCycleComplete = @($events | Where-Object { $_.type -eq "cycle.completed" -and $_.cycle -eq 1 }).Count -gt 0
    if (!$hasResume -or !$hasCycleComplete) { throw "Evidence log does not prove resume and cycle completion." }

    $testSucceeded = $true
    Write-Host "RECOVERY VERIFIED: Guardian/report completed and Tirion's original tool call was not repeated." -ForegroundColor Green
    Write-Host "Session: $sessionId"
    Write-Host "Evidence: $evidencePath"
    Write-Host "This smoke test is not six-hour unattended-run evidence." -ForegroundColor Yellow
}
finally {
    if ($process) {
        $process.Refresh()
        if (!$process.HasExited) {
            & taskkill.exe /PID $process.Id /T /F | Out-Null
            Start-Sleep -Milliseconds 500
        }
    }
    [System.IO.File]::WriteAllBytes($fixturePath, $originalFixtureBytes)
    if ($testSucceeded) {
        Write-Host "Fixture restored to its exact pre-test bytes." -ForegroundColor Green
    } else {
        Write-Host "Recovery test did not pass. Fixture restored; preserve evidence and logs for diagnosis." -ForegroundColor Yellow
        Write-Host "Stdout log: $stdout"
        Write-Host "Stderr log: $stderr"
        if ($sessionId) { Write-Host "Session ID: $sessionId" }
    }
}
