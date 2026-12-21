#Requires -Version 7.4
# No real AMP service, profiles or credentials. Child checks use a private
# test drive containing only the two synthetic JSON writers below.
BeforeAll {
    $entry = Join-Path $PSScriptRoot 'amp-lab-session.ps1'
    . (Join-Path $PSScriptRoot 'lib/amp-session.ps1')
    $savedState = $env:AMP_STATE_DIR
    $savedUrl = $env:AMP_API_URL
    $savedTls = $env:NODE_TLS_REJECT_UNAUTHORIZED
    $env:AMP_STATE_DIR = Join-Path $TestDrive 'launcher-state'
    $env:AMP_API_URL = 'http://127.0.0.1:1'
    $env:NODE_TLS_REJECT_UNAUTHORIZED = '1'
    $scripts = New-Item -ItemType Directory -Path (Join-Path $TestDrive 'scripts')
    $nodePath = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
    $writer = @'
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
writeFileSync('last.json', JSON.stringify(args));
const batch = args[args.indexOf('--batch') + 1];
const refused = batch === 'Refused';
const report = {
  success: batch === 'Empty' ? undefined : !refused,
  execution: { controllerSucceeded: 12, failed: Number(refused) },
  pair: [{ created: true, restored: true, stopped: true }, { created: true, restored: false, stopped: false }],
  authentication: { logout: 'confirmed' }, private: 'sample-private',
};
if (refused) report.failure = 'trial-refused';
if (batch === 'BadLabel') report.failure = 'a-' + 'a'.repeat(8) + '-abcd-abcd-abcd-' + '0'.repeat(12);
console.error('sample-private');
console.log(JSON.stringify(report));
process.exitCode = refused || batch === 'Mismatch' ? 1 : 0;
'@
    foreach ($name in 'amp-lab.mjs','amp-live.mjs') {
        Set-Content -LiteralPath (Join-Path $scripts.FullName $name) -Value $writer -Encoding utf8NoBOM
    }

    function Invoke-FixtureRequest {
        param([string]$Line, [hashtable]$Context)
        $stream = [IO.MemoryStream]::new()
        try {
            $bytes = [Text.Encoding]::UTF8.GetBytes(($Line + [char]10))
            $stream.Write($bytes, 0, $bytes.Length)
            $stream.Position = 0
            $closing = Invoke-AmpLauncherExchange $stream $Context
            $body = [Text.Encoding]::UTF8.GetString($stream.ToArray(), $bytes.Length, ($stream.Length - $bytes.Length))
            $body | Should -Not -Match 'sample-private|FixtureUser'
            return @{ Closed = $closing; Reply = ($body | ConvertFrom-Json -AsHashtable) }
        } finally { $stream.Dispose() }
    }
    function New-FixtureLogin {
        return ConvertTo-SecureString ('FixtureUser:' + [guid]::NewGuid().ToString()) -AsPlainText -Force
    }
}

AfterAll {
    $env:AMP_STATE_DIR = $savedState
    $env:AMP_API_URL = $savedUrl
    $env:NODE_TLS_REJECT_UNAUTHORIZED = $savedTls
}

Describe 'Fixed lab commands' {
    BeforeEach {
        $context = @{
            Node = $nodePath; ProjectRoot = $TestDrive; Controller = $env:AMP_API_URL
            Login = New-FixtureLogin; Prior = ''
        }
    }
    AfterEach { $context.Login.Dispose() }

    It 'previews without executing, tracks the previous batch and reconciles only that batch' {
        $reply = (Invoke-FixtureRequest 'Preview|Test1|Template' $context).Reply
        $reply.success | Should -BeTrue
        $reply.created | Should -Be 2
        $reply.restored | Should -Be 1
        $reply.stopped | Should -Be 1
        $reply.succeeded | Should -Be 12
        $reply.logout | Should -Be 'confirmed'
        $options = Get-Content -LiteralPath (Join-Path $TestDrive 'last.json') -Raw | ConvertFrom-Json
        $options | Should -Contain '--java-template'
        $options | Should -Not -Contain '--execute'
        $context.Prior | Should -BeNullOrEmpty
        (Invoke-FixtureRequest 'Execute|Test1|Loopback' $context).Reply.success | Should -BeTrue
        $options = Get-Content -LiteralPath (Join-Path $TestDrive 'last.json') -Raw | ConvertFrom-Json
        $options | Should -Contain '--execute'
        $options | Should -Not -Contain '--java-template'
        $context.Prior | Should -Be 'Test1'
        (Invoke-FixtureRequest 'Preview|Test2|Template' $context).Reply.success | Should -BeTrue
        $options = Get-Content -LiteralPath (Join-Path $TestDrive 'last.json') -Raw | ConvertFrom-Json
        $options | Should -Contain '--check-prior'
        $options | Should -Contain 'Test1'
        (Invoke-FixtureRequest 'Reconcile||Template' $context).Reply.success | Should -BeTrue
        $options = Get-Content -LiteralPath (Join-Path $TestDrive 'last.json') -Raw | ConvertFrom-Json
        $options | Should -Contain '--reconcile'
        $options | Should -Contain 'Test1'
        $options | Should -Not -Contain '--execute'
        (Invoke-FixtureRequest 'Controller||Template' $context).Reply.success | Should -BeTrue
        $options = Get-Content -LiteralPath (Join-Path $TestDrive 'last.json') -Raw | ConvertFrom-Json
        $options | Should -Contain '--default-reads'
        $options | Should -Not -Contain '--batch'
    }

    It 'preserves a refusal and requires review of absent or inconsistent results' {
        $refused = (Invoke-FixtureRequest 'Execute|Refused|Template' $context).Reply
        $refused.success | Should -BeFalse
        $refused.failure | Should -Be 'trial-refused'
        $refused.failures | Should -Be 1
        $context.Prior | Should -Be 'Refused'
        foreach ($label in 'Mismatch','Empty') {
            $reply = (Invoke-FixtureRequest "Execute|$label|Template" $context).Reply
            $reply.failure | Should -Be 'launcher-check-failed'
            $context.Prior | Should -Be $label
        }
        (Invoke-FixtureRequest 'Preview|BadLabel|Template' $context).Reply.ContainsKey('failure') | Should -BeFalse
    }

    It 'rejects unsupported requests and missing inputs' {
        (Invoke-FixtureRequest 'Invalid||Template' $context).Reply.failure | Should -Be 'invalid-check'
        (Invoke-FixtureRequest 'Preview||Template' $context).Reply.failure | Should -Be 'launcher-check-failed'
        (Invoke-FixtureRequest 'Reconcile||Loopback' $context).Reply.failure | Should -Be 'launcher-check-failed'
        { Invoke-LocalAmpCheck -Session $context -Operation 'Other' } | Should -Throw '*Unsupported check*'
        $context.Login.Dispose()
        $context.Login = ConvertTo-SecureString 'invalid-fixture' -AsPlainText -Force
        (Invoke-FixtureRequest 'Controller||Template' $context).Reply.failure | Should -Be 'launcher-check-failed'
    }

    It 'answers status and close without a Node command' {
        (Invoke-FixtureRequest 'Status||Template' @{}).Closed | Should -BeFalse
        (Invoke-FixtureRequest 'Close||Template' @{}).Closed | Should -BeTrue
    }
}

Describe 'Launcher lifecycle' {
    It 'checks platform, action and controller URL before prompting' {
        { Assert-AmpLauncherPlatform $false } | Should -Throw '*PowerShell 7 on Windows*'
        { & $entry Preview } | Should -Throw '*Supply -Batch*'
        { & $entry Status -Prior Test1 } | Should -Throw '*Supply -Prior*'
        { & $entry Status -Mode Template } | Should -Throw '*Choose a provisioning mode*'
        $saved = $env:AMP_API_URL
        try {
            $env:AMP_API_URL = "https://`nfixture.invalid"
            { & $entry Open } | Should -Throw '*verified HTTPS*'
        } finally { $env:AMP_API_URL = $saved }
        function Read-Host { return [securestring]::new() }
        { & $entry Open } | Should -Throw '*No login entered*'
    }

    It 'stops when no launcher is open in the isolated directory' {
        { & $entry Status } | Should -Throw '*No open AMP lab launcher*'
    }

    It 'distinguishes an expired deadline from a failed listener' {
        $stop = [Threading.CancellationTokenSource]::new()
        $listener = [IO.Pipes.NamedPipeServerStream]::new(('amp-fixture-' + [guid]::NewGuid().ToString()))
        $listener.Dispose()
        try {
            { Wait-AmpLauncherClient $listener $stop } | Should -Throw '*could not accept*'
            $stop.Cancel()
            Wait-AmpLauncherClient $listener $stop | Should -BeFalse
        } finally { $stop.Dispose() }
    }

    It 'detects an incomplete response and tolerates a caller disappearing' {
        { Read-AmpLauncherReply ([IO.MemoryStream]::new()) } | Should -Throw '*Inspect the report*'
        $readOnly = [IO.MemoryStream]::new([Text.Encoding]::UTF8.GetBytes("Status||Template`n"), $false)
        try { Invoke-AmpLauncherExchange $readOnly @{} | Should -BeFalse }
        finally { $readOnly.Dispose() }
    }

    It 'starts a foreground fixture, replies to status, and closes explicitly' {
        $ready = [Threading.ManualResetEventSlim]::new($false)
        $job = Start-ThreadJob -ArgumentList @($entry, $ready) -ScriptBlock {
            param($Launcher, $Ready)
            if (!$Ready.Wait(10000)) { throw 'Fixture host did not start.' }
            try { & $Launcher Status }
            finally { & $Launcher Close }
        }
        try {
            function Read-Host {
                param($Prompt, [switch]$AsSecureString)
                if (-not $AsSecureString) { throw 'Unexpected prompt' }
                $ready.Set()
                New-FixtureLogin
            }
            & $entry Open
            $job | Wait-Job -Timeout 10 | Should -Not -BeNullOrEmpty
            $messages = @($job | Receive-Job -ErrorAction Stop | ForEach-Object { $_ | ConvertFrom-Json })
            $messages.Count | Should -Be 2
            $messages[0].action | Should -Be 'Status'
            $messages[1].closing | Should -BeTrue
        } finally {
            $job | Remove-Job -Force
            $ready.Dispose()
        }
    }

    It 'reads a reply in the caller and releases the server stream' {
        $ready = [Threading.ManualResetEventSlim]::new($false)
        $job = Start-ThreadJob -ArgumentList @($entry, $ready) -ScriptBlock {
            param($Launcher, $Ready)
            function Read-Host { $Ready.Set(); ConvertTo-SecureString 'fixture' -AsPlainText -Force }
            & $Launcher Open
        }
        try {
            $ready.Wait(10000) | Should -BeTrue
            $reply = & $entry Close | ConvertFrom-Json
            $reply.closing | Should -BeTrue
            $job | Wait-Job -Timeout 10 | Should -Not -BeNullOrEmpty
            $job.State | Should -Be 'Completed'
        } finally {
            $job | Remove-Job -Force
            $ready.Dispose()
        }
    }
}
