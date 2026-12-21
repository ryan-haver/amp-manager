#Requires -Version 7.4
<#
.SYNOPSIS
Keep one privately entered AMP service login in a foreground lab launcher.
.DESCRIPTION
Open asks for the service login and waits up to an hour. Other invocations
can request only the fixed AMP checks below. The pipe never carries login
material. Close the launcher with Close or Ctrl+C.
#>
[CmdletBinding()]
param(
    [Parameter(Position=0)]
    [ValidateSet('Open','Status','Preview','Execute','Reconcile','Controller','Close')]
    [string]$Action = 'Status',
    [ValidatePattern('^[a-zA-Z0-9]{4,10}$')][string]$Batch,
    [ValidateSet('Template','Loopback')][string]$Mode = 'Template',
    [ValidatePattern('^[a-zA-Z0-9]{4,10}$')][string]$Prior
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib/amp-session.ps1')
Assert-AmpLauncherPlatform $IsWindows
if (($Action -in 'Preview','Execute') -ne [bool]$Batch) { throw 'Supply -Batch only for Preview or Execute.' }
if ($Prior -and $Action -ne 'Open') { throw 'Supply -Prior when opening the launcher.' }
if ($PSBoundParameters.ContainsKey('Mode') -and $Action -notin 'Preview','Execute') { throw 'Choose a provisioning mode for Preview or Execute.' }

# Distinguish interactive work from isolated tests using a separate state directory.
$identity = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$scope = "$identity|$([Diagnostics.Process]::GetCurrentProcess().SessionId)|$($PSScriptRoot.ToLowerInvariant())|$env:AMP_STATE_DIR"
$pipeName = 'amp-manager-lab-' + [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($scope)))
$pipeOptions = [IO.Pipes.PipeOptions]::Asynchronous -bor [IO.Pipes.PipeOptions]::CurrentUserOnly
$duplex = [IO.Pipes.PipeDirection]::InOut
$encoding = [Text.UTF8Encoding]::new($false)

if ($Action -ne 'Open') {
    $client = [IO.Pipes.NamedPipeClientStream]::new('.', $pipeName, $duplex, $pipeOptions)
    try {
        try { $client.Connect(2500) } catch { throw 'No open AMP lab launcher for this Windows user, desktop and checkout.' }
        $command = $encoding.GetBytes(("$Action|$Batch|$Mode" + [char]10))
        $client.Write($command, 0, $command.Length)
        $client.Flush()
        Read-AmpLauncherReply $client
    } finally { $client.Dispose() }
    return
}

$controller = $env:AMP_API_URL
$uri = $null
if (-not [uri]::TryCreate($controller, [UriKind]::Absolute, [ref]$uri) -or $controller -match '[\\\s]' -or
    $uri.UserInfo -or $uri.Query -or $uri.Fragment -or $env:NODE_TLS_REJECT_UNAUTHORIZED -eq '0' -or
    ($uri.Scheme -ne 'https' -and -not ($uri.Scheme -eq 'http' -and $uri.IsLoopback))) {
    throw 'Set AMP_API_URL to the verified HTTPS controller on one line.'
}
$node = (Get-Command -Name node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$server = [IO.Pipes.NamedPipeServerStream]::new($pipeName, $duplex, 1, [IO.Pipes.PipeTransmissionMode]::Byte, $pipeOptions)
$deadline = [Threading.CancellationTokenSource]::new([TimeSpan]::FromHours(1))
$login = $null
try {
    Write-Host 'This foreground launcher accepts local AMP controller checks and disposable pair tests for up to one hour.'
    $login = Read-Host 'AMP service login username:token (hidden)' -AsSecureString
    if (-not $login.Length) { throw 'No login entered.' }
    Write-Host 'AMP lab launcher ready. Leave this window open. Use Ctrl+C to close.'
    $session = @{
        Node = $node; ProjectRoot = (Split-Path -Parent $PSScriptRoot)
        Controller = $controller; Login = $login; Prior = $Prior
    }
    while (Wait-AmpLauncherClient $server $deadline) {
        try { $closing = Invoke-AmpLauncherExchange $server $session }
        finally { if ($server.IsConnected) { $server.Disconnect() } }
        if ($closing) { break }
    }
} finally {
    if ($login) { $login.Dispose() }
    $deadline.Dispose()
    $server.Dispose()
    Write-Host 'AMP lab launcher closed.'
}
