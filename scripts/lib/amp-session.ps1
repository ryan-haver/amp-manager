#Requires -Version 7.4
# Internal functions for the foreground launcher. Only the fixed operations
# below are accepted from a client. Session settings are local to the host.
function Assert-AmpLauncherPlatform {
    param([bool]$WindowsHost)
    if (-not $WindowsHost) { throw 'Use PowerShell 7 on Windows for the local lab launcher.' }
}

function Read-AmpLauncherReply {
    param([IO.Stream]$Client)
    $inputReader = [IO.StreamReader]::new($Client, [Text.Encoding]::UTF8)
    try { $summary = $inputReader.ReadLine() } finally { $inputReader.Dispose() }
    if (-not $summary) { throw 'Launcher closed during the check. Inspect the report and journal before proceeding.' }
    return $summary
}

function Wait-AmpLauncherClient {
    param($Server, [Threading.CancellationTokenSource]$Deadline)
    try {
        $pending = $Server.WaitForConnectionAsync($Deadline.Token)
        while (-not $pending.IsCompleted) { [void]$pending.AsyncWaitHandle.WaitOne(300) }
        [void]$pending.GetAwaiter().GetResult()
        return $true
    } catch {
        if ($Deadline.IsCancellationRequested) { return $false }
        throw 'The local AMP test channel could not accept a request.'
    }
}

function Invoke-LocalAmpCheck {
    param([string]$Operation, [string]$Label, [string]$Strategy, [string]$Previous, [hashtable]$Session)
    # No caller-supplied paths, endpoints, credentials, scripts or arbitrary flags.
    $arguments = switch ($Operation) {
        'Controller' { 'scripts/amp-live.mjs','--authenticated','--default-reads','--deployment-reads','--service-login','--require-full-catalog','--save-report' }
        'Reconcile' {
            if (-not $Previous) { throw 'No prior batch.' }
            'scripts/amp-lab.mjs','--batch',$Previous,'--reconcile','--service-login'
        }
        { $_ -in 'Preview','Execute' } {
            'scripts/amp-lab.mjs','--batch',$Label,'--managed-login','--require-full-catalog','--service-login','--signatures','--save-report'
            if ($Strategy -eq 'Template') { '--java-template' }
            if ($Previous) { '--check-prior',$Previous }
            if ($Operation -eq 'Execute') { '--execute' }
        }
        default { throw 'Unsupported check.' }
    }
    $start = [Diagnostics.ProcessStartInfo]::new($Session.Node)
    $start.WorkingDirectory = $Session.ProjectRoot
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    foreach ($argument in $arguments) { $start.ArgumentList.Add($argument) }
    foreach ($key in 'AMP_PASSWORD','AMP_USERNAME','AMP_SERVICE_LOGIN_TOKEN','NODE_OPTIONS','NODE_PATH') {
        [void]$start.Environment.Remove($key)
    }
    $start.Environment['AMP_API_URL'] = $Session.Controller
    $process = [Diagnostics.Process]::new()
    $process.StartInfo = $start
    try {
        $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Session.Login)
        try {
            $parts = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer).Split(':',2)
            if ($parts.Length -ne 2 -or $parts[0] -notmatch '^[^\s:\p{Cc}]+$' -or
                $parts[1] -notmatch '^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$') { throw 'Invalid service login format.' }
            $start.Environment['AMP_USERNAME'] = $parts[0]
            $start.Environment['AMP_SERVICE_LOGIN_TOKEN'] = $parts[1]
            [void]$process.Start()
        } finally {
            [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
            $parts = $null
            [void]$start.Environment.Remove('AMP_USERNAME')
            [void]$start.Environment.Remove('AMP_SERVICE_LOGIN_TOKEN')
        }
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        $process.WaitForExit()
        [void]$stderr.GetAwaiter().GetResult()
        $report = $stdout.GetAwaiter().GetResult() | ConvertFrom-Json -Depth 64
        if ($report.success -isnot [bool] -or $process.ExitCode -ne [int](-not $report.success)) {
            throw 'No consistent test report. Inspect the private report before another check.'
        }
        $result = [ordered]@{ action = $Operation; success = $report.success
            succeeded = [int]$report.execution.controllerSucceeded; failures = [int]$report.execution.failed
            created = @($report.pair | Where-Object { $_.created }).Count
            restored = @($report.pair | Where-Object { $_.restored }).Count
            stopped = @($report.pair | Where-Object { $_.stopped }).Count }
        if ($report.failure -is [string] -and $report.failure -cmatch '^[a-z][a-z0-9-]{1,79}$' -and
            $report.failure -notmatch '[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}') { $result.failure = $report.failure }
        if ($report.authentication.logout -in 'confirmed','failed','unconfirmed','not-applicable') { $result.logout = $report.authentication.logout }
        return $result
    } finally { $process.Dispose() }
}

function Invoke-AmpLauncherExchange {
    param([IO.Stream]$Stream, [hashtable]$Session)
    $encoding = [Text.UTF8Encoding]::new($false)
    $closing = $false
    $response = @{success=$false;failure='invalid-check'}
    try {
        $line = [IO.StreamReader]::new($Stream, $encoding, $false, 128, $true)
        $timeout = [Threading.CancellationTokenSource]::new([TimeSpan]::FromSeconds(5))
        try { $request = $line.ReadLineAsync($timeout.Token).AsTask().GetAwaiter().GetResult() }
        finally { $line.Dispose(); $timeout.Dispose() }
        if ($request -match '^(Status|Preview|Execute|Controller|Reconcile|Close)\|([a-zA-Z0-9]{4,10}|)\|(Template|Loopback)$') {
            $op, $label, $strategy = $Matches[1], $Matches[2], $Matches[3]
            if (($op -in 'Preview','Execute') -ne [bool]$label) { throw 'Invalid request.' }
            if ($op -in 'Status','Close') {
                $closing = $op -eq 'Close'
                $response = @{ action=$op; success=$true; closing=$closing }
            } else {
                # A new execution has to account for the immediately preceding
                # write, even when the command failed or its reply was lost.
                $previousBatch = $Session.Prior
                if ($op -eq 'Execute') { $Session.Prior = $label }
                $response = Invoke-LocalAmpCheck -Operation $op -Label $label -Strategy $strategy -Previous $previousBatch -Session $Session
                Write-Host "$op finished. Success = $($response.success)"
            }
        }
    } catch {
        $response = @{success=$false;failure='launcher-check-failed'}
    }
    try {
        $bytes = $encoding.GetBytes((($response | ConvertTo-Json -Depth 4 -Compress) + [char]10))
        $Stream.Write($bytes,0,$bytes.Length)
        $Stream.Flush()
    } catch { Write-Host 'Local caller disconnected. Inspect the private report before another check.' }
    return $closing
}
