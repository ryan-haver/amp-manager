#Requires -Version 7.4
# Verify the optional Windows launcher using synthetic child processes.
$ErrorActionPreference = 'Stop'
if (-not (Get-Module Pester | Where-Object Version -GE ([version]'5.7.1'))) {
    Import-Module Pester -MinimumVersion 5.7.1
}
$cfg = New-PesterConfiguration
$cfg.Run.Path = @(Join-Path $PSScriptRoot 'amp-lab-session.Tests.ps1')
$cfg.Run.PassThru = $true
$cfg.CodeCoverage.Enabled = $true
$cfg.CodeCoverage.Path = @(
    (Join-Path $PSScriptRoot 'amp-lab-session.ps1')
    (Join-Path $PSScriptRoot 'lib/amp-session.ps1')
)
$cfg.CodeCoverage.CoveragePercentTarget = 100
$cfg.CodeCoverage.OutputFormat = 'JaCoCo'

function Assert-AmpCommandCoverage {
    param([xml]$Report)
    $classes = @($Report.report.package.class)
    $expected = @('amp-lab-session','amp-session')
    if ($classes.Count -ne $expected.Count) { throw 'Incomplete PowerShell coverage report' }
    foreach ($name in $expected) {
        $measured = @($classes | Where-Object { ($_.name -split '[/\\]')[-1] -eq $name })
        if ($measured.Count -ne 1) { throw "Expected one coverage record for $name" }
        $counter = @($measured[0].counter | Where-Object type -eq 'INSTRUCTION')
        if ($counter.Count -ne 1 -or [int]$counter[0].covered -le 0 -or $counter[0].missed -ne '0') {
            throw "Incomplete command coverage for $name"
        }
        Write-Output "$name covered $($counter[0].covered) commands"
    }
}

$file = New-TemporaryFile
try {
    $cfg.CodeCoverage.OutputPath = $file.FullName
    $result = Invoke-Pester -Configuration $cfg
    if ($result.Result -ne 'Passed' -or $result.PassedCount -le 0 -or $result.SkippedCount -gt 0) {
        throw 'A PowerShell launcher test failed or was skipped'
    }
    Assert-AmpCommandCoverage (Get-Content -LiteralPath $file.FullName -Raw)
} finally {
    Remove-Item -LiteralPath $file.FullName -Force
}
