<#
.SYNOPSIS
  Compares rendered Helm Repo manifests (helm template) against live Kubernetes cluster resources
  using `kubectl diff` across all resource kinds (ConfigMap, SecretProviderClass, Deployment, Service, CronJob, etc.),
  with live `kubectl get` fallback if `kubectl diff` hits immutable-field validation errors.

.EXAMPLE
  .\helm-kubectl-diff.ps1 -Environment prod -Region eastus2 -Microservice ALL -Namespace acm

.EXAMPLE
  .\helm-kubectl-diff.ps1 -Environment qa -Region eastus2 -Microservice addon-management -Namespace acm -Tag "drift-check"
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
    [string]$Tag = '',
    [string]$ImageRegistry = 'artifact.it.att.com',
    [switch]$SkipInfraValues,
    [string[]]$ExtraValuesFiles = @(),
    [string]$OutputDirectory = '.',
    [switch]$DiscoverClusterOnly = $true,
    [switch]$IncludeSecrets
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
if (-not (Get-Command kubectl -ErrorAction SilentlyContinue)) {
    throw 'Kubectl was not found in PATH. Connect to the Kubernetes cluster locally and try again.'
}

$helmVersion = ((& helm version --short 2>&1) | Out-String).Trim()
if ($LASTEXITCODE -ne 0) {
    throw "Unable to run Helm: $helmVersion"
}

$currentContext = ((& kubectl config current-context 2>&1) | Out-String).Trim()
if (-not $currentContext -or $LASTEXITCODE -ne 0) {
    throw 'No Kubernetes context is logged in. Connect to the cluster first.'
}

function Remove-AnsiEscapeSequences {
    param([AllowEmptyString()][string]$Text)
    if ($null -eq $Text) { return '' }
    return ($Text -replace '\x1B\[[0-?]*[ -\/]*[@-~]', '')
}

function Split-YamlDocuments {
    param([string]$YamlText)

    $docs = [System.Collections.Generic.List[object]]::new()
    if ([string]::IsNullOrWhiteSpace($YamlText)) { return $docs }

    $rawChunks = $YamlText -split '(?m)^---\s*$'
    foreach ($chunk in $rawChunks) {
        $lines = @($chunk -split "`r?`n")
        # Trim leading/trailing empty lines
        $start = 0
        while ($start -lt $lines.Count -and [string]::IsNullOrWhiteSpace($lines[$start])) { $start++ }
        $end = $lines.Count - 1
        while ($end -ge $start -and [string]::IsNullOrWhiteSpace($lines[$end])) { $end-- }
        if ($start -gt $end) { continue }

        $docLines = $lines[$start..$end]
        # Skip comment-only blocks
        $nonComment = @($docLines | Where-Object { -not [string]::IsNullOrWhiteSpace($_) -and -not $_.TrimStart().StartsWith('#') })
        if ($nonComment.Count -eq 0) { continue }

        $kind = 'Unknown'
        $name = ''
        $docNs = ''
        $inMeta = $false
        $metaIndent = 0

        foreach ($l in $docLines) {
            if ($l -match '^kind:\s*(.+?)\s*$') {
                $kind = $Matches[1].Trim('"', "'")
                $inMeta = $false
                continue
            }
            if ($l -match '^metadata:\s*$') {
                $inMeta = $true
                $metaIndent = 0
                continue
            }
            if ($inMeta) {
                if ($l -match '^(\s+)' ) {
                    $ind = $Matches[1].Length
                    if ($ind -le $metaIndent -and -not [string]::IsNullOrWhiteSpace($l)) {
                        $inMeta = $false
                        continue
                    }
                    if ($l -match '^\s+name:\s*(.+?)\s*$' -and [string]::IsNullOrWhiteSpace($name)) {
                        $name = $Matches[1].Trim('"', "'")
                    } elseif ($l -match '^\s+namespace:\s*(.+?)\s*$' -and [string]::IsNullOrWhiteSpace($docNs)) {
                        $docNs = $Matches[1].Trim('"', "'")
                    }
                } elseif (-not [string]::IsNullOrWhiteSpace($l)) {
                    $inMeta = $false
                }
            }
        }

        [void]$docs.Add([PSCustomObject]@{
            Kind      = $kind
            Name      = $name
            Namespace = $docNs
            Yaml      = ($docLines -join "`n")
        })
    }

    return $docs
}

function Remove-KubeRuntimeNoise {
    param([string[]]$Lines)

    $out = [System.Collections.Generic.List[string]]::new()
    $skipIndent = $null

    foreach ($line in $Lines) {
        $trimmed = $line.Trim()
        if ($line -match '^(\s*)') { $indent = $Matches[1].Length } else { $indent = 0 }

        if ($null -ne $skipIndent) {
            if ([string]::IsNullOrWhiteSpace($trimmed) -or $indent -gt $skipIndent) {
                continue
            }
            $skipIndent = $null
        }

        # Strip noisy server-populated Kubernetes runtime blocks/fields for clean fallback diffing
        if ($indent -eq 0 -and $trimmed -match '^status:\s*(\{\})?$') {
            $skipIndent = 0
            continue
        }
        if ($trimmed -match '^(managedFields|creationTimestamp|resourceVersion|uid|generation|selfLink):') {
            if ($trimmed -match ':\s*$') {
                $skipIndent = $indent
            }
            continue
        }

        [void]$out.Add($line)
    }

    return ($out -join "`n")
}

function Get-ClusterNamespaceInventory {
    param(
        [string]$TargetNamespace,
        [bool]$AllowSecrets
    )

    $inventory = [System.Collections.Generic.List[object]]::new()
    $resourceTypes = @(
        'deployments.apps',
        'statefulsets.apps',
        'daemonsets.apps',
        'configmaps',
        'services',
        'ingresses.networking.k8s.io',
        'cronjobs.batch',
        'jobs.batch',
        'poddisruptionbudgets.policy',
        'horizontalpodautoscalers.autoscaling',
        'persistentvolumeclaims',
        'serviceaccounts',
        'roles.rbac.authorization.k8s.io',
        'rolebindings.rbac.authorization.k8s.io',
        'secretproviderclasses.secrets-store.csi.x-k8s.io'
    )
    if ($AllowSecrets) {
        $resourceTypes += 'secrets'
    }

    # Discover any extra namespaced CRD/resource types available on the cluster
    $apiResOut = & kubectl api-resources --verbs=list --namespaced -o name 2>&1
    if ($LASTEXITCODE -eq 0) {
        $discovered = @($apiResOut | ForEach-Object { $_.ToString().Trim() } | Where-Object { $_ })
        $skipNoise = @(
            'events', 'events.events.k8s.io', 'pods', 'pods.metrics.k8s.io', 'endpoints',
            'endpointslices.discovery.k8s.io', 'leases.coordination.k8s.io',
            'replicasets.apps', 'controllerrevisions.apps', 'secrets'
        )
        foreach ($rt in $discovered) {
            if ($skipNoise -contains $rt) { continue }
            if ($resourceTypes -notcontains $rt) {
                $resourceTypes += $rt
            }
        }
    }

    foreach ($rt in $resourceTypes) {
        $jsonOut = & kubectl get $rt --namespace $TargetNamespace -o json --ignore-not-found 2>$null
        if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace(($jsonOut | Out-String))) { continue }
        try {
            $parsed = ($jsonOut -join "`n") | ConvertFrom-Json
            if ($null -eq $parsed -or $null -eq $parsed.items) { continue }
            foreach ($item in @($parsed.items)) {
                $labels = @{}
                if ($item.metadata -and $item.metadata.labels) {
                    foreach ($p in $item.metadata.labels.PSObject.Properties) {
                        $labels[$p.Name] = [string]$p.Value
                    }
                }
                [void]$inventory.Add([PSCustomObject]@{
                    Kind         = [string]$item.kind
                    ResourceType = $rt
                    Name         = [string]$item.metadata.name
                    Labels       = $labels
                })
            }
        } catch {
            continue
        }
    }

    return $inventory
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

$releaseNameOverrides = @{
    'account-management' = 'acc-mgmt'
}

$selectedMicroservices = if ($Microservice.Equals('ALL', [StringComparison]::OrdinalIgnoreCase)) {
    $allMicroservices
} else {
    @($Microservice.Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ })
}

$DateStamp = Get-Date -Format 'yyyyMMdd'
$OutputFile = Join-Path $OutputDirectory ("KubectlDiff-$Environment-$DateStamp.md")

$sb = [System.Text.StringBuilder]::new()
[void]$sb.AppendLine('# Kubectl Drift Report')
[void]$sb.AppendLine('')
[void]$sb.AppendLine("- Date: $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')")
[void]$sb.AppendLine("- Environment: $Environment-$Region")
[void]$sb.AppendLine("- Kubernetes context: $currentContext")
[void]$sb.AppendLine("- Namespace: $Namespace")
[void]$sb.AppendLine("- Helm: $helmVersion")
if (-not [string]::IsNullOrWhiteSpace($Tag)) {
    [void]$sb.AppendLine("- Tag: $Tag")
}
[void]$sb.AppendLine('')
[void]$sb.AppendLine('> Compares rendered Helm Repo manifests (`helm template`) against live cluster resources via `kubectl diff` across all resource kinds (`ConfigMap`, `SecretProviderClass`, `Deployment`, `Service`, `CronJob`, etc.).')
[void]$sb.AppendLine('')

Set-Content -Path $OutputFile -Value $sb.ToString() -Encoding UTF8

$clusterInventory = @()
if ($DiscoverClusterOnly) {
    Write-Host 'Scanning live cluster resource inventory in namespace...' -ForegroundColor Cyan
    $clusterInventory = Get-ClusterNamespaceInventory -TargetNamespace $Namespace -AllowSecrets ([bool]$IncludeSecrets)
}

$tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("helm-kubectl-diff-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tempDir -Force | Out-Null

try {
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
            $chartPath = if ([System.IO.Path]::IsPathRooted($chartPath)) { $chartPath } else { Join-Path $RepoRoot $chartPath }
        }

        if (-not $chartPath -or -not (Test-Path $chartPath -PathType Container)) {
            $msg = "Chart not found for $release - skipping"
            Write-Warning $msg
            Add-Content -Path $OutputFile -Value "`r`n$msg" -Encoding UTF8
            continue
        }

        $baseChartValues = Join-Path $chartPath 'values.yaml'
        $parentValues = Join-Path (Split-Path $chartPath -Parent) 'values.yaml'
        $chartValues = Join-Path $chartPath "$Environment-$Region-values.yaml"
        if (-not (Test-Path $chartValues -PathType Leaf)) {
            $altChartValues = Get-ChildItem -Path $chartPath -Filter "$Environment-$Region-values*" -File -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($altChartValues) {
                $chartValues = $altChartValues.FullName
            }
        }
        $infraValues = Join-Path $RepoRoot "deployments\azure-pipelines\vars\$Environment-cmpaas-$Region.yaml"

        if (-not (Test-Path $chartValues -PathType Leaf) -and -not (Test-Path $baseChartValues -PathType Leaf)) {
            $msg = "Microservice values not found: $chartValues - skipping $release"
            Write-Warning $msg
            Add-Content -Path $OutputFile -Value "`r`n$msg" -Encoding UTF8
            continue
        }

        $valuesFiles = [System.Collections.Generic.List[string]]::new()
        if (Test-Path $baseChartValues -PathType Leaf) {
            [void]$valuesFiles.Add($baseChartValues)
        }
        if ((Test-Path $parentValues -PathType Leaf) -and ($parentValues -ne $baseChartValues)) {
            [void]$valuesFiles.Add($parentValues)
        }
        if (Test-Path $chartValues -PathType Leaf) {
            [void]$valuesFiles.Add($chartValues)
        } else {
            Write-Warning "Environment values not found ($chartValues); using base values.yaml for $release"
        }

        $usingInfraValues = $false
        if (-not $SkipInfraValues) {
            if (Test-Path $infraValues -PathType Leaf) {
                [void]$valuesFiles.Add($infraValues)
                $usingInfraValues = $true
            } else {
                Write-Warning "Infrastructure values not found ($infraValues); continuing without infra values for $release"
            }
        }

        foreach ($extraFile in $ExtraValuesFiles) {
            if (-not [string]::IsNullOrWhiteSpace($extraFile)) {
                $resolvedExtra = if ([System.IO.Path]::IsPathRooted($extraFile)) { $extraFile } else { Join-Path $RepoRoot $extraFile }
                if (Test-Path $resolvedExtra -PathType Leaf) {
                    [void]$valuesFiles.Add($resolvedExtra)
                } else {
                    Write-Warning "Extra values file not found: $resolvedExtra"
                }
            }
        }

        $releaseName = if ($releaseNameOverrides.ContainsKey($release)) {
            [string]$releaseNameOverrides[$release]
        } else {
            $release
        }

        Write-Host "`n===== Kubectl Drift Check: $release (release: $releaseName) =====" -ForegroundColor Cyan

        $msSb = [System.Text.StringBuilder]::new()
        [void]$msSb.AppendLine('')
        [void]$msSb.AppendLine("## $release")
        [void]$msSb.AppendLine('')
        [void]$msSb.AppendLine("- Helm release: ``$releaseName``")
        [void]$msSb.AppendLine("- Chart: ``$chartPath``")
        [void]$msSb.AppendLine("- Values: ``$($valuesFiles -join ', ')``")
        if ($usingInfraValues) {
            [void]$msSb.AppendLine("- Infra: ``$infraValues``")
        }
        [void]$msSb.AppendLine('')

        $tplArgs = [System.Collections.Generic.List[string]]::new()
        [void]$tplArgs.Add('template')
        [void]$tplArgs.Add($releaseName)
        [void]$tplArgs.Add($chartPath)
        [void]$tplArgs.Add('--namespace')
        [void]$tplArgs.Add($Namespace)
        foreach ($vf in $valuesFiles) {
            [void]$tplArgs.Add('-f')
            [void]$tplArgs.Add($vf)
        }
        if (-not [string]::IsNullOrWhiteSpace($ImageRegistry)) {
            [void]$tplArgs.Add('--set')
            [void]$tplArgs.Add("global.imageRegistry=$ImageRegistry")
        }

        $tplArgArray = $tplArgs.ToArray()
        $tplOutput = & helm @tplArgArray 2>&1
        $tplExit = $LASTEXITCODE
        $tplText = ($tplOutput | ForEach-Object { Remove-AnsiEscapeSequences $_.ToString() }) -join "`n"

        if ($tplExit -ne 0) {
            [void]$msSb.AppendLine("> **ERROR:** Helm template failed for $release (exit code: $tplExit)")
            [void]$msSb.AppendLine('')
            [void]$msSb.AppendLine('```text')
            [void]$msSb.AppendLine($tplText)
            [void]$msSb.AppendLine('```')
            Add-Content -Path $OutputFile -Value $msSb.ToString() -Encoding UTF8
            Write-Host "Helm template failed for $release" -ForegroundColor Red
            continue
        }

        $docs = Split-YamlDocuments -YamlText $tplText
        $renderedKeys = @{}

        foreach ($doc in $docs) {
            if (-not $IncludeSecrets -and $doc.Kind -eq 'Secret') {
                continue
            }

            $resKey = "$($doc.Kind)/$($doc.Name)"
            $renderedKeys[$resKey] = $true

            $resFile = Join-Path $tempDir ("res-" + [Guid]::NewGuid().ToString('N') + '.yaml')
            Set-Content -Path $resFile -Value $doc.Yaml -Encoding UTF8

            $targetNs = if (-not [string]::IsNullOrWhiteSpace($doc.Namespace)) { $doc.Namespace } else { $Namespace }
            $kDiffOut = & kubectl diff --namespace $targetNs -f $resFile 2>&1
            $kDiffExit = $LASTEXITCODE
            $kDiffLines = @($kDiffOut | ForEach-Object { Remove-AnsiEscapeSequences $_.ToString() })
            $kDiffText = ($kDiffLines -join "`n").Trim()

            [void]$msSb.AppendLine("### Resource: $($doc.Kind) / $($doc.Name)")
            [void]$msSb.AppendLine('')
            [void]$msSb.AppendLine("- Kind: ``$($doc.Kind)``")
            [void]$msSb.AppendLine("- Name: ``$($doc.Name)``")

            if ($kDiffExit -eq 0) {
                [void]$msSb.AppendLine('- Status: `unchanged`')
                [void]$msSb.AppendLine('')
                Write-Host "  [OK] $($doc.Kind)/$($doc.Name) unchanged" -ForegroundColor DarkGray
            } elseif ($kDiffExit -eq 1) {
                [void]$msSb.AppendLine('- Status: `changed`')
                [void]$msSb.AppendLine('')
                [void]$msSb.AppendLine('```diff')
                [void]$msSb.AppendLine($kDiffText)
                [void]$msSb.AppendLine('```')
                [void]$msSb.AppendLine('')
                Write-Host "  [DIFF] $($doc.Kind)/$($doc.Name) has drift" -ForegroundColor Yellow
            } else {
                # Fallback: check live cluster object directly via `kubectl get`
                $liveYamlOut = & kubectl get $doc.Kind $doc.Name --namespace $targetNs -o yaml 2>&1
                $liveExit = $LASTEXITCODE
                if ($liveExit -ne 0) {
                    $liveErr = ($liveYamlOut | ForEach-Object { $_.ToString() }) -join ' '
                    if ($liveErr -match 'NotFound|not found') {
                        [void]$msSb.AppendLine('- Status: `repo-only`')
                        [void]$msSb.AppendLine('')
                        [void]$msSb.AppendLine('> Resource exists in Helm Repo but was NOT found in live cluster.')
                        [void]$msSb.AppendLine('')
                        [void]$msSb.AppendLine('#### Helm Repo YAML')
                        [void]$msSb.AppendLine('```yaml')
                        [void]$msSb.AppendLine($doc.Yaml)
                        [void]$msSb.AppendLine('```')
                        [void]$msSb.AppendLine('')
                        Write-Host "  [REPO-ONLY] $($doc.Kind)/$($doc.Name) missing in cluster" -ForegroundColor Cyan
                    } else {
                        [void]$msSb.AppendLine('- Status: `error`')
                        [void]$msSb.AppendLine('')
                        [void]$msSb.AppendLine("> **ERROR:** $kDiffText")
                        [void]$msSb.AppendLine('')
                        Write-Host "  [ERROR] $($doc.Kind)/$($doc.Name): $kDiffText" -ForegroundColor Red
                    }
                } else {
                    $cleanLive = Remove-KubeRuntimeNoise -Lines @($liveYamlOut | ForEach-Object { Remove-AnsiEscapeSequences $_.ToString() })
                    $cleanRepo = Remove-KubeRuntimeNoise -Lines ($doc.Yaml -split "`r?`n")

                    [void]$msSb.AppendLine('- Status: `fallback-diff`')
                    [void]$msSb.AppendLine('')
                    [void]$msSb.AppendLine("> ``kubectl diff`` returned an API validation error; live ``kubectl get`` snapshot captured for comparison: $kDiffText")
                    [void]$msSb.AppendLine('')
                    [void]$msSb.AppendLine('#### Live Cluster YAML')
                    [void]$msSb.AppendLine('```yaml')
                    [void]$msSb.AppendLine($cleanLive)
                    [void]$msSb.AppendLine('```')
                    [void]$msSb.AppendLine('')
                    [void]$msSb.AppendLine('#### Helm Repo YAML')
                    [void]$msSb.AppendLine('```yaml')
                    [void]$msSb.AppendLine($cleanRepo)
                    [void]$msSb.AppendLine('```')
                    [void]$msSb.AppendLine('')
                    Write-Host "  [FALLBACK] $($doc.Kind)/$($doc.Name) captured live vs repo YAML" -ForegroundColor Magenta
                }
            }

            Remove-Item -Path $resFile -Force -ErrorAction SilentlyContinue
        }

        # Check for Cluster-Only resources belonging to this MS/release that are missing from Helm Repo
        if ($DiscoverClusterOnly -and $clusterInventory.Count -gt 0) {
            foreach ($item in $clusterInventory) {
                $key = "$($item.Kind)/$($item.Name)"
                if ($renderedKeys.ContainsKey($key)) { continue }

                $lblApp = if ($item.Labels.ContainsKey('app')) { $item.Labels['app'] } else { '' }
                $lblRel = if ($item.Labels.ContainsKey('release')) { $item.Labels['release'] } else { '' }
                $lblInst = if ($item.Labels.ContainsKey('app.kubernetes.io/instance')) { $item.Labels['app.kubernetes.io/instance'] } else { '' }

                $matchesPrefix = (
                    $item.Name -eq $releaseName -or
                    $item.Name -eq $release -or
                    $item.Name.StartsWith("$releaseName-") -or
                    $item.Name.StartsWith("$release-")
                )
                $belongsToMoreSpecificMs = $false
                if ($matchesPrefix) {
                    foreach ($otherMs in $allMicroservices) {
                        if ($otherMs -ne $release -and $otherMs.Length -gt $release.Length -and $otherMs.StartsWith($release)) {
                            if ($item.Name -eq $otherMs -or $item.Name.StartsWith("$otherMs-")) {
                                $belongsToMoreSpecificMs = $true
                                break
                            }
                        }
                    }
                }

                $belongs = (
                    $lblRel -eq $releaseName -or
                    $lblInst -eq $releaseName -or
                    $lblApp -eq $releaseName -or
                    $lblApp -eq $release -or
                    ($matchesPrefix -and -not $belongsToMoreSpecificMs)
                )

                if (-not $belongs) { continue }

                $extraOut = & kubectl get $item.ResourceType $item.Name --namespace $Namespace -o yaml 2>&1
                if ($LASTEXITCODE -eq 0) {
                    $cleanExtra = Remove-KubeRuntimeNoise -Lines @($extraOut | ForEach-Object { Remove-AnsiEscapeSequences $_.ToString() })
                    [void]$msSb.AppendLine("### Resource: $($item.Kind) / $($item.Name)")
                    [void]$msSb.AppendLine('')
                    [void]$msSb.AppendLine("- Kind: ``$($item.Kind)``")
                    [void]$msSb.AppendLine("- Name: ``$($item.Name)``")
                    [void]$msSb.AppendLine('- Status: `cluster-only`')
                    [void]$msSb.AppendLine('')
                    [void]$msSb.AppendLine('> Resource exists in the live cluster (matching microservice label/name) but is NOT in the Helm Repo.')
                    [void]$msSb.AppendLine('')
                    [void]$msSb.AppendLine('#### Live Cluster YAML')
                    [void]$msSb.AppendLine('```yaml')
                    [void]$msSb.AppendLine($cleanExtra)
                    [void]$msSb.AppendLine('```')
                    [void]$msSb.AppendLine('')
                    Write-Host "  [CLUSTER-ONLY] $($item.Kind)/$($item.Name) exists only in live cluster" -ForegroundColor Yellow
                }
            }
        }

        Add-Content -Path $OutputFile -Value $msSb.ToString() -Encoding UTF8
    }
} finally {
    Remove-Item -Path $tempDir -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host "`nKubectl drift report saved to: $OutputFile" -ForegroundColor Green
