<#
.SYNOPSIS
  Runs Helm Diff against the currently logged-in Kubernetes environment.

.EXAMPLE
  .\devops-scripts\helm-diff.ps1 -Environment prod -Region eastus2 -Microservice acm-reports-kafka-connect -Namespace acm

.EXAMPLE
  .\devops-scripts\helm-diff.ps1 -Environment prod -Region eastus2 -Microservice ALL -Namespace acm
#>

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('test', 'dev', 'dev2', 'dev3', 'qa', 'qa2', 'staging', 'preprod', 'prod')]
    [string]$Environment,

    [Parameter(Mandatory = $true)]
    [ValidateSet('eastus2', 'weus2')]
    [string]$Region,

    [Parameter(Mandatory = $true)]
    [Alias('Release')]
    [string]$Microservice,

    [string]$Namespace = 'acm',
    [string]$Chart,
    [string]$ImageTag,
    [string]$OutputDirectory = '.',
    [switch]$InstallDiffPlugin # Retained for compatibility; plugin installation is now automatic
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Continue'
if (Get-Variable -Name PSNativeCommandUseErrorActionPreference -ErrorAction SilentlyContinue) {
    $PSNativeCommandUseErrorActionPreference = $false
}

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$OutputDirectory = if ([System.IO.Path]::IsPathRooted($OutputDirectory)) {
    $OutputDirectory
} else {
    Join-Path $RepoRoot $OutputDirectory
}
New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null

if (-not (Get-Command helm -ErrorAction SilentlyContinue)) {
    throw 'Helm was not found in PATH. Install Helm locally and try again.'
}

$DateStamp = Get-Date -Format 'yyyyMMdd'
$OutputFile = Join-Path $OutputDirectory ("Diff-$Environment-$DateStamp.md")

function Remove-AnsiEscapeSequences {
    param([AllowEmptyString()][string]$Text)

    if ($null -eq $Text) { return '' }
    return ($Text -replace '\x1B\[[0-?]*[ -\/]*[@-~]', '')
}

function ConvertTo-HtmlText {
    param([AllowEmptyString()][string]$Text)

    if ($null -eq $Text) { return '' }
    return $Text.Replace('&', '&amp;').Replace('<', '&lt;').Replace('>', '&gt;')
}

function ConvertTo-ColoredMarkdownDiff {
    param([AllowEmptyCollection()][object[]]$Lines)

    $html = @('<pre style="background:#1e1e1e; color:#d4d4d4; line-height:1.35; padding:12px;">')

    foreach ($line in $Lines) {
        $plainLine = Remove-AnsiEscapeSequences $line.ToString()
        $escapedLine = ConvertTo-HtmlText $plainLine

        if ($plainLine -match '^\s*-') {
            $html += ('<span style="color:#ff6b6b">{0}</span>' -f $escapedLine)
        } elseif ($plainLine -match '^\s*\+') {
            $html += ('<span style="color:#69db7c">{0}</span>' -f $escapedLine)
        } elseif ($plainLine -match '^(Error|WARN|WARNING|ERROR):') {
            $html += ('<span style="color:#ff6b6b">{0}</span>' -f $escapedLine)
        } else {
            $html += $escapedLine
        }
    }

    $html += '</pre>'
    return ($html -join "`r`n")
}

function Test-IgnoredDiffLine {
    param([string]$Line)

    $plainLine = Remove-AnsiEscapeSequences $Line

    # Ignore rendered container image/tag changes and Helm chart/version metadata.
    return ($plainLine -match '(?i)(?:^|\s)(?:image|tag|chart(?:[-_.]?version)?|helm\.sh/chart|app\.kubernetes\.io/version)(?:\b|[.:=])')
}

function Filter-IgnoredDiffOutput {
    param([AllowEmptyCollection()][object[]]$Output)

    $filtered = foreach ($line in $Output) {
        $text = $line.ToString()
        if (-not (Test-IgnoredDiffLine -Line $text)) {
            Remove-AnsiEscapeSequences $text
        }
    }

    if ($filtered.Count -eq 0) {
        return @('No diff output after ignoring image tags and Helm chart versions.')
    }
    return $filtered
}

$helmVersion = & helm version --short 2>&1
if ($LASTEXITCODE -ne 0) {
    throw "Unable to run Helm: $helmVersion"
}

if (-not (Get-Command kubectl -ErrorAction SilentlyContinue)) {
    throw 'Kubectl was not found in PATH. Connect to the Kubernetes cluster locally and try again.'
}

$currentContext = (& kubectl config current-context 2>&1)
if (-not $currentContext -or $LASTEXITCODE -ne 0) {
    throw 'No Kubernetes context is logged in. Connect to the cluster first.'
}

$pluginList = @(& helm plugin list 2>&1)
$pluginListText = ($pluginList | ForEach-Object { $_.ToString() }) -join "`n"
$diffPluginInstalled = $pluginListText -match '(?m)^diff(?:\s|$)' 

if ($LASTEXITCODE -ne 0 -and -not $diffPluginInstalled) {
    $diffPluginInstalled = $false
}

if (-not $diffPluginInstalled) {
    Write-Host 'The Helm Diff plugin is not installed. Installing it now...' -ForegroundColor Cyan
    & helm plugin install --verify=false https://github.com/databus23/helm-diff
    if ($LASTEXITCODE -ne 0) { throw 'Failed to install the Helm Diff plugin.' }

    $pluginList = @(& helm plugin list 2>&1)
    $pluginListText = ($pluginList | ForEach-Object { $_.ToString() }) -join "`n"
    if ($pluginListText -notmatch '(?m)^diff(?:\s|$)') {
        throw 'Helm Diff plugin installation completed, but Helm could not detect the diff plugin.'
    }
    Write-Host 'Helm Diff plugin installed successfully.' -ForegroundColor Green
}

$allMicroservices = @(
    'account-management', 'api-gateway', 'addon-management', 'asset-storage',
    'audit-log-service', 'automation-rules', 'billing', 'conductor-server',
    'conductor-es', 'conductor-redis', 'elektra-portal', 'resource-management',
    'resource-uploader', 'sim-lc-management', 'tenant-management', 'graphql',
    'keycloak', 'tenant-management-ui', 'user-management', 'reportservice',
    'reports-microservice', 'notification-kafka', 'notification-email', 'sdm-adapter',
    'reports-processor', 'sms-smpp', 'invoice-data-service', 'ccsprocessor',
    'rest-client-adapter', 'portal-bff', 'sim-order-management'
)

$selectedMicroservices = if ($Microservice.Equals('ALL', [StringComparison]::OrdinalIgnoreCase)) {
    $allMicroservices
} else {
    @($Microservice)
}

$header = @(
    "# Helm Diff Report"
    ""
    "- Date: $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')"
    "- Environment: $Environment-$Region"
    "- Kubernetes context: $currentContext"
    "- Namespace: $Namespace"
    "- Helm: $helmVersion"
    ""
    '> Ignoring rendered image/tag changes and Helm chart/version metadata.'
)
Set-Content -Path $OutputFile -Value ($header -join [Environment]::NewLine) -Encoding UTF8

Write-Host "Environment: $Environment-$Region"
Write-Host "Kubernetes context: $currentContext"
Write-Host "Namespace: $Namespace"
Write-Host "Output: $OutputFile"

foreach ($release in $selectedMicroservices) {
    $chartPath = $Chart

    if ([string]::IsNullOrWhiteSpace($chartPath)) {
        $candidate = Join-Path $RepoRoot "microservices\$release\$release-chart"
        if (Test-Path $candidate -PathType Container) {
            $chartPath = $candidate
        } else {
            $chartMatches = Get-ChildItem (Join-Path $RepoRoot 'microservices') -Directory -Recurse |
                Where-Object { $_.Name -eq "$release-chart" -or $_.Name -eq $release } |
                Select-Object -First 1
            if ($chartMatches) { $chartPath = $chartMatches.FullName }
        }
    } else {
        $chartPath = if ([System.IO.Path]::IsPathRooted($chartPath)) {
            $chartPath
        } else {
            Join-Path $RepoRoot $chartPath
        }
    }

    if (-not $chartPath -or -not (Test-Path $chartPath -PathType Container)) {
        $message = "Chart not found for $release - skipping"
        Write-Warning $message
        Add-Content -Path $OutputFile -Value "`r`n$message" -Encoding UTF8
        continue
    }

    $chartValues = Join-Path $chartPath "$Environment-$Region-values.yaml"
    $infraValues = Join-Path $RepoRoot "deployments\azure-pipelines\vars\$Environment-cmpaas-$Region.yaml"

    if (-not (Test-Path $chartValues -PathType Leaf)) {
        $message = "Microservice values not found: $chartValues - skipping $release"
        Write-Warning $message
        Add-Content -Path $OutputFile -Value "`r`n$message" -Encoding UTF8
        continue
    }
    if (-not (Test-Path $infraValues -PathType Leaf)) {
        $message = "Infrastructure values not found: $infraValues - skipping $release"
        Write-Warning $message
        Add-Content -Path $OutputFile -Value "`r`n$message" -Encoding UTF8
        continue
    }

    $releaseNameOverrides = @{
        'account-management' = 'acc-mgmt'
    }

    $releaseName = if ($releaseNameOverrides.ContainsKey($release)) {
        [string]$releaseNameOverrides[$release]
    } else {
        $release
    }

    $arguments = @(
        'diff', 'upgrade', $releaseName, $chartPath,
        '--namespace', $Namespace,
        '--allow-unreleased',
        '--take-ownership',
        '-f', $chartValues,
        '-f', $infraValues,
        '--set', 'global.imageRegistry=artifact.it.att.com'
    )

    # ImageTag is intentionally ignored; image and chart-version differences are filtered below.

    $section = "`r`n## $release`r`n`r`n- Helm release: ``$releaseName```r`n- Chart: ``$chartPath```r`n- Values: ``$chartValues```r`n- Infra: ``$infraValues``"
    Write-Host "`n===== Helm diff: $release (release: $releaseName) =====" -ForegroundColor Cyan
    Add-Content -Path $OutputFile -Value $section -Encoding UTF8

    try {
        $output = & helm @arguments 2>&1
        $exitCode = $LASTEXITCODE
    } catch {
        $output = @($_.Exception.Message)
        $exitCode = 1
    }

    $filteredOutput = @(Filter-IgnoredDiffOutput -Output $output)

    if ($filteredOutput.Count -eq 0) {
        $filteredOutput = @('No Helm diff output.')
    }

    foreach ($line in $filteredOutput) {
        $plainLine = Remove-AnsiEscapeSequences $line
        if ($plainLine -match '^\s*\+') {
            Write-Host $plainLine -ForegroundColor Green
        } elseif ($plainLine -match '^\s*-') {
            Write-Host $plainLine -ForegroundColor Red
        } elseif ($plainLine -match '^(Error|WARN|WARNING|ERROR):') {
            Write-Host $plainLine -ForegroundColor Red
        } else {
            Write-Host $plainLine
        }
    }

    Add-Content -Path $OutputFile -Value ('> Legend: <span style="color:#ff6b6b">Red = removed</span> &nbsp;&nbsp; <span style="color:#69db7c">Green = added</span>') -Encoding UTF8

    $coloredDiffHtml = ConvertTo-ColoredMarkdownDiff -Lines $filteredOutput
    Add-Content -Path $OutputFile -Value "`r`n$coloredDiffHtml" -Encoding UTF8

    if ($exitCode -ne 0) {
        $message = "ERROR: Helm diff failed for $release (Helm release: $releaseName, exit code: $exitCode)"
        Write-Host $message -ForegroundColor Red
        Add-Content -Path $OutputFile -Value "`r`n> **ERROR:** $message`r`n" -Encoding UTF8
        continue
    }

    Write-Host "Completed: $release" -ForegroundColor Green
}

Write-Host "`nDiff saved to: $OutputFile" -ForegroundColor Green
