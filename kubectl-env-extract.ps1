<#
.SYNOPSIS
  Extracts LIVE Kubernetes resources via `kubectl` (ConfigMap, SecretProviderClass, Deployment,
  Service, CronJob, Ingress, PDB, PVC, HPA, etc.) from two environments sequentially and appends
  both snapshots into a single Markdown file for the Helm Diff UI (Env vs Env mode).

.EXAMPLE
  .\kubectl-env-extract.ps1

.EXAMPLE
  .\kubectl-env-extract.ps1 -Environment1 dev1 -Region1 eastus2 -Environment2 qa1 -Region2 eastus2 -Microservice ALL -Namespace acm

.EXAMPLE
  .\kubectl-env-extract.ps1 -AppendToFile .\KubectlEnvDiff-dev1-20261218.md -Environment2 qa1 -Region2 eastus2
#>

[CmdletBinding()]
param(
    [string]$Environment1,
    [string]$Region1,
    [string]$Environment2,
    [string]$Region2,
    [string]$Microservice,
    [string]$Namespace = 'acm',
    [string]$Tag1 = '',
    [string]$Tag2 = '',
    [string]$OutputDirectory = '.',
    [string]$OutputFile,
    [string]$AppendToFile,
    [switch]$IncludeSecrets,
    [switch]$IncludeUnmatchedNamespaceResources = $true
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Continue'
if (Get-Variable -Name PSNativeCommandUseErrorActionPreference -ErrorAction SilentlyContinue) {
    $PSNativeCommandUseErrorActionPreference = $false
}

function Remove-AnsiEscapeSequences {
    param([AllowEmptyString()][string]$Text)
    if ($null -eq $Text) { return '' }
    return ($Text -replace '\x1B\[[0-?]*[ -\/]*[@-~]', '')
}

function Read-RequiredInput {
    param(
        [string]$Prompt,
        [string]$DefaultValue = ''
    )
    while ($true) {
        $label = if ([string]::IsNullOrWhiteSpace($DefaultValue)) {
            $Prompt
        } else {
            "$Prompt [$DefaultValue]"
        }
        $val = Read-Host $label
        if ([string]::IsNullOrWhiteSpace($val)) {
            if (-not [string]::IsNullOrWhiteSpace($DefaultValue)) {
                return $DefaultValue
            }
            Write-Host 'Value cannot be empty. Please try again.' -ForegroundColor Yellow
            continue
        }
        return $val.Trim()
    }
}

function Get-CurrentKubeContext {
    $ctx = (& kubectl config current-context 2>&1)
    if (-not $ctx -or $LASTEXITCODE -ne 0) {
        throw 'No Kubernetes context is logged in. Connect to a cluster first.'
    }
    return ($ctx | Out-String).Trim()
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

        # Strip server-populated runtime fields so Env1 vs Env2 diffs highlight real config/spec changes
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

    return ($out -join "`n").Trim()
}

function Get-PodTemplateRefs {
    param($PodSpec)

    $refs = @{
        ConfigMaps = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
        Spcs       = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
        Pvcs       = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    }
    if ($null -eq $PodSpec) { return $refs }

    $allContainers = @()
    if ($PodSpec.containers) { $allContainers += @($PodSpec.containers) }
    if ($PodSpec.initContainers) { $allContainers += @($PodSpec.initContainers) }

    foreach ($c in $allContainers) {
        if ($c.envFrom) {
            foreach ($ef in @($c.envFrom)) {
                if ($ef.configMapRef -and $ef.configMapRef.name) {
                    [void]$refs.ConfigMaps.Add([string]$ef.configMapRef.name)
                }
            }
        }
        if ($c.env) {
            foreach ($e in @($c.env)) {
                if ($e.valueFrom -and $e.valueFrom.configMapKeyRef -and $e.valueFrom.configMapKeyRef.name) {
                    [void]$refs.ConfigMaps.Add([string]$e.valueFrom.configMapKeyRef.name)
                }
            }
        }
    }

    if ($PodSpec.volumes) {
        foreach ($v in @($PodSpec.volumes)) {
            if ($v.configMap -and $v.configMap.name) {
                [void]$refs.ConfigMaps.Add([string]$v.configMap.name)
            }
            if ($v.csi -and $v.csi.volumeAttributes -and $v.csi.volumeAttributes.secretProviderClass) {
                [void]$refs.Spcs.Add([string]$v.csi.volumeAttributes.secretProviderClass)
            }
            if ($v.persistentVolumeClaim -and $v.persistentVolumeClaim.claimName) {
                [void]$refs.Pvcs.Add([string]$v.persistentVolumeClaim.claimName)
            }
        }
    }

    return $refs
}

function Get-ClusterNamespaceObjects {
    param(
        [string]$TargetNamespace,
        [bool]$AllowSecrets
    )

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

    $objects = [System.Collections.Generic.List[object]]::new()
    $seen = @{}

    foreach ($rt in $resourceTypes) {
        $jsonOut = & kubectl get $rt --namespace $TargetNamespace -o json --ignore-not-found 2>$null
        if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace(($jsonOut | Out-String))) { continue }

        try {
            $parsed = ($jsonOut -join "`n") | ConvertFrom-Json
            if ($null -eq $parsed -or $null -eq $parsed.items) { continue }
            foreach ($item in @($parsed.items)) {
                $kind = [string]$item.kind
                $name = [string]$item.metadata.name
                $uniqueKey = "$kind/$name"
                if ($seen.ContainsKey($uniqueKey)) { continue }
                $seen[$uniqueKey] = $true

                $labels = @{}
                if ($item.metadata -and $item.metadata.labels) {
                    foreach ($p in $item.metadata.labels.PSObject.Properties) {
                        $labels[$p.Name] = [string]$p.Value
                    }
                }
                $annotations = @{}
                if ($item.metadata -and $item.metadata.annotations) {
                    foreach ($p in $item.metadata.annotations.PSObject.Properties) {
                        $annotations[$p.Name] = [string]$p.Value
                    }
                }

                $podSpec = $null
                if ($kind -in @('Deployment', 'StatefulSet', 'DaemonSet', 'Job')) {
                    if ($item.spec -and $item.spec.template -and $item.spec.template.spec) {
                        $podSpec = $item.spec.template.spec
                    }
                } elseif ($kind -eq 'CronJob') {
                    if ($item.spec -and $item.spec.jobTemplate -and $item.spec.jobTemplate.spec -and $item.spec.jobTemplate.spec.template) {
                        $podSpec = $item.spec.jobTemplate.spec.template.spec
                    }
                }

                $podLabels = @{}
                if ($item.spec -and $item.spec.template -and $item.spec.template.metadata -and $item.spec.template.metadata.labels) {
                    foreach ($p in $item.spec.template.metadata.labels.PSObject.Properties) {
                        $podLabels[$p.Name] = [string]$p.Value
                    }
                }

                $svcSelector = @{}
                if ($kind -eq 'Service' -and $item.spec -and $item.spec.selector) {
                    foreach ($p in $item.spec.selector.PSObject.Properties) {
                        $svcSelector[$p.Name] = [string]$p.Value
                    }
                }

                [void]$objects.Add([PSCustomObject]@{
                    Key          = $uniqueKey
                    Kind         = $kind
                    ResourceType = $rt
                    Name         = $name
                    Labels       = $labels
                    Annotations  = $annotations
                    PodRefs      = (Get-PodTemplateRefs -PodSpec $podSpec)
                    PodLabels    = $podLabels
                    SvcSelector  = $svcSelector
                })
            }
        } catch {
            continue
        }
    }

    return $objects
}

function Test-ObjectMatchesMicroservice {
    param(
        $Obj,
        [string]$MsName,
        [string]$ReleaseName,
        [string[]]$Aliases,
        [string[]]$AllMicroservices
    )

    $helmRel = if ($Obj.Annotations.ContainsKey('meta.helm.sh/release-name')) { $Obj.Annotations['meta.helm.sh/release-name'] } else { '' }
    if ($helmRel -and ($helmRel -eq $ReleaseName -or $helmRel -eq $MsName)) { return $true }

    $lblInst = if ($Obj.Labels.ContainsKey('app.kubernetes.io/instance')) { $Obj.Labels['app.kubernetes.io/instance'] } else { '' }
    $lblRel = if ($Obj.Labels.ContainsKey('release')) { $Obj.Labels['release'] } else { '' }
    $lblApp = if ($Obj.Labels.ContainsKey('app')) { $Obj.Labels['app'] } else { '' }

    if ($lblInst -eq $ReleaseName -or $lblInst -eq $MsName) { return $true }
    if ($lblRel -eq $ReleaseName -or $lblRel -eq $MsName) { return $true }
    if ($lblApp -eq $ReleaseName -or $lblApp -eq $MsName -or ($Aliases -contains $lblApp)) { return $true }

    $candidateNames = @($MsName, $ReleaseName) + @($Aliases)
    foreach ($cand in $candidateNames) {
        if ([string]::IsNullOrWhiteSpace($cand)) { continue }
        if ($Obj.Name -eq $cand -or $Obj.Name -eq "azure-keyvault-$cand") { return $true }
        if ($Obj.Name.StartsWith("$cand-")) {
            $belongsToLongerMs = $false
            foreach ($otherMs in $AllMicroservices) {
                if ($otherMs -ne $MsName -and $otherMs.Length -gt $cand.Length -and $otherMs.StartsWith($cand)) {
                    if ($Obj.Name -eq $otherMs -or $Obj.Name.StartsWith("$otherMs-")) {
                        $belongsToLongerMs = $true
                        break
                    }
                }
            }
            if (-not $belongsToLongerMs) { return $true }
        }
    }

    return $false
}

function Export-KubectlEnvironmentSnapshot {
    param(
        [string]$TargetFile,
        [bool]$Append,
        [string]$EnvName,
        [string]$RegionName,
        [string]$TargetNamespace,
        [string[]]$Microservices,
        [string[]]$AllMicroservices,
        [hashtable]$ReleaseOverrides,
        [hashtable]$AliasMap,
        [string]$TagValue,
        [bool]$AllowSecrets,
        [bool]$IncludeUnmatched,
        [bool]$SelectAllMode
    )

    $kubeContext = Get-CurrentKubeContext
    Write-Host "`n=======================================================" -ForegroundColor Cyan
    Write-Host "Scanning LIVE kubectl resources for: $EnvName" -ForegroundColor Cyan
    Write-Host "Kubernetes context                : $kubeContext" -ForegroundColor Cyan
    Write-Host "Namespace                         : $TargetNamespace" -ForegroundColor Cyan
    Write-Host "=======================================================" -ForegroundColor Cyan

    $objects = Get-ClusterNamespaceObjects -TargetNamespace $TargetNamespace -AllowSecrets $AllowSecrets
    Write-Host "Discovered $($objects.Count) live Kubernetes resource(s) in namespace '$TargetNamespace'." -ForegroundColor Gray

    $timestamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
    $sb = [System.Text.StringBuilder]::new()

    if (-not $Append) {
        [void]$sb.AppendLine('# Kubectl Environment Comparison Snapshot')
        [void]$sb.AppendLine('')
        [void]$sb.AppendLine('> Generated by `kubectl-env-extract.ps1` comparing LIVE cluster resources (`ConfigMap`, `SecretProviderClass`, `Deployment`, `Service`, `CronJob`, etc.) between two environments.')
        [void]$sb.AppendLine('')
    } else {
        [void]$sb.AppendLine('')
        [void]$sb.AppendLine('---')
        [void]$sb.AppendLine('')
    }

    [void]$sb.AppendLine("## Environment Snapshot: $EnvName")
    [void]$sb.AppendLine('')
    [void]$sb.AppendLine("- Date: $timestamp")
    [void]$sb.AppendLine("- Source: kubectl")
    [void]$sb.AppendLine("- Environment: $EnvName")
    if (-not [string]::IsNullOrWhiteSpace($RegionName)) {
        [void]$sb.AppendLine("- Region: $RegionName")
    }
    [void]$sb.AppendLine("- Kubernetes context: $kubeContext")
    [void]$sb.AppendLine("- Namespace: $TargetNamespace")
    if (-not [string]::IsNullOrWhiteSpace($TagValue)) {
        [void]$sb.AppendLine("- Tag: $TagValue")
    }
    [void]$sb.AppendLine('')

    $assignedKeys = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)

    foreach ($ms in $Microservices) {
        $releaseName = if ($ReleaseOverrides.ContainsKey($ms)) { [string]$ReleaseOverrides[$ms] } else { $ms }
        $aliases = if ($AliasMap.ContainsKey($ms)) { @($AliasMap[$ms]) } else { @() }

        $matched = [System.Collections.Generic.List[object]]::new()
        $matchedKeySet = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)

        # Pass 1: direct label/annotation/name match
        foreach ($obj in $objects) {
            if (Test-ObjectMatchesMicroservice -Obj $obj -MsName $ms -ReleaseName $releaseName -Aliases $aliases -AllMicroservices $AllMicroservices) {
                if ($matchedKeySet.Add($obj.Key)) {
                    [void]$matched.Add($obj)
                }
            }
        }

        # Pass 2: follow references from matched Deployments/StatefulSets/CronJobs (ConfigMaps, SecretProviderClass, PVCs, Services)
        $refCms = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
        $refSpcs = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
        $refPvcs = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
        $workloadPodLabels = [System.Collections.Generic.List[hashtable]]::new()

        foreach ($mObj in $matched) {
            foreach ($cm in $mObj.PodRefs.ConfigMaps) { [void]$refCms.Add($cm) }
            foreach ($sp in $mObj.PodRefs.Spcs) { [void]$refSpcs.Add($sp) }
            foreach ($pv in $mObj.PodRefs.Pvcs) { [void]$refPvcs.Add($pv) }
            if ($mObj.PodLabels.Count -gt 0) { [void]$workloadPodLabels.Add($mObj.PodLabels) }
        }

        foreach ($obj in $objects) {
            if ($matchedKeySet.Contains($obj.Key)) { continue }
            $take = $false
            if ($obj.Kind -eq 'ConfigMap' -and $refCms.Contains($obj.Name)) { $take = $true }
            elseif ($obj.Kind -eq 'SecretProviderClass' -and $refSpcs.Contains($obj.Name)) { $take = $true }
            elseif ($obj.Kind -eq 'PersistentVolumeClaim' -and $refPvcs.Contains($obj.Name)) { $take = $true }
            elseif ($obj.Kind -eq 'Service' -and $obj.SvcSelector.Count -gt 0) {
                foreach ($pl in $workloadPodLabels) {
                    $allMatch = $true
                    foreach ($sk in $obj.SvcSelector.Keys) {
                        if (-not $pl.ContainsKey($sk) -or $pl[$sk] -ne $obj.SvcSelector[$sk]) {
                            $allMatch = $false
                            break
                        }
                    }
                    if ($allMatch) { $take = $true; break }
                }
            }
            if ($take -and $matchedKeySet.Add($obj.Key)) {
                [void]$matched.Add($obj)
            }
        }

        $sortedMatched = @($matched | Sort-Object Kind, Name)

        [void]$sb.AppendLine("### Microservice: $ms")
        [void]$sb.AppendLine('')
        [void]$sb.AppendLine("- Helm release: ``$releaseName``")

        if ($sortedMatched.Count -eq 0) {
            [void]$sb.AppendLine('- Status: `not-deployed`')
            [void]$sb.AppendLine('')
            Write-Host "  $ms -> No live resources found in $EnvName" -ForegroundColor Yellow
            continue
        }

        foreach ($mObj in $sortedMatched) {
            [void]$assignedKeys.Add($mObj.Key)
        }

        [void]$sb.AppendLine("- Status: ``live-kubectl``")
        [void]$sb.AppendLine("- Resources: ``$($sortedMatched.Count)``")
        [void]$sb.AppendLine('')
        [void]$sb.AppendLine('```yaml')

        $yamlParts = [System.Collections.Generic.List[string]]::new()
        foreach ($mObj in $sortedMatched) {
            $rawYaml = & kubectl get $mObj.ResourceType $mObj.Name --namespace $TargetNamespace -o yaml 2>&1
            if ($LASTEXITCODE -eq 0) {
                $cleanLines = @($rawYaml | ForEach-Object { Remove-AnsiEscapeSequences $_.ToString() })
                $cleaned = Remove-KubeRuntimeNoise -Lines $cleanLines
                if (-not [string]::IsNullOrWhiteSpace($cleaned)) {
                    [void]$yamlParts.Add($cleaned)
                }
            }
        }

        [void]$sb.AppendLine(($yamlParts -join "`n---`n"))
        [void]$sb.AppendLine('```')
        [void]$sb.AppendLine('')
        Write-Host "  $ms -> Extracted $($sortedMatched.Count) live resource(s)" -ForegroundColor Green
    }

    # Include any remaining namespace resources when extracting ALL
    if ($SelectAllMode -and $IncludeUnmatched) {
        $unmatched = @($objects | Where-Object { -not $assignedKeys.Contains($_.Key) -and $_.Name -ne 'kube-root-ca.crt' } | Sort-Object Kind, Name)
        if ($unmatched.Count -gt 0) {
            [void]$sb.AppendLine('### Microservice: _namespace-other')
            [void]$sb.AppendLine('')
            [void]$sb.AppendLine('- Helm release: `unmatched-cluster-resources`')
            [void]$sb.AppendLine('- Status: `live-kubectl`')
            [void]$sb.AppendLine("- Resources: ``$($unmatched.Count)``")
            [void]$sb.AppendLine('')
            [void]$sb.AppendLine('```yaml')

            $otherParts = [System.Collections.Generic.List[string]]::new()
            foreach ($uObj in $unmatched) {
                $rawYaml = & kubectl get $uObj.ResourceType $uObj.Name --namespace $TargetNamespace -o yaml 2>&1
                if ($LASTEXITCODE -eq 0) {
                    $cleanLines = @($rawYaml | ForEach-Object { Remove-AnsiEscapeSequences $_.ToString() })
                    $cleaned = Remove-KubeRuntimeNoise -Lines $cleanLines
                    if (-not [string]::IsNullOrWhiteSpace($cleaned)) {
                        [void]$otherParts.Add($cleaned)
                    }
                }
            }
            [void]$sb.AppendLine(($otherParts -join "`n---`n"))
            [void]$sb.AppendLine('```')
            [void]$sb.AppendLine('')
            Write-Host "  _namespace-other -> Extracted $($unmatched.Count) additional namespace resource(s)" -ForegroundColor Cyan
        }
    }

    if ($Append) {
        Add-Content -Path $TargetFile -Value $sb.ToString() -Encoding UTF8
    } else {
        Set-Content -Path $TargetFile -Value $sb.ToString() -Encoding UTF8
    }

    return $kubeContext
}

# --- Prerequisite checks ---
if (-not (Get-Command kubectl -ErrorAction SilentlyContinue)) {
    throw 'Kubectl was not found in PATH. Connect to the Kubernetes cluster locally and try again.'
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

$aliasMap = @{
    'account-management'  = @('acc-mgmt')
    'audit-log-service'   = @('audit-log')
    'elektra-portal'      = @('portal')
    'resource-management' = @('res-mgmt')
    'tenant-management'   = @('tenant-admin')
    'user-management'     = @('user-mgmt')
    'conductor-server'    = @('cond-server', 'conductor-ui')
    'sim-lc-management'   = @('simlc')
    'sim-order-management'= @('simordermgmt')
    'ccsprocessor'        = @('cdr-validator')
}

if ([string]::IsNullOrWhiteSpace($Microservice)) {
    $Microservice = Read-RequiredInput -Prompt 'Microservice (enter ALL or comma-separated MS names)' -DefaultValue 'ALL'
}

$isAllMode = $Microservice.Equals('ALL', [StringComparison]::OrdinalIgnoreCase)
$selectedMicroservices = if ($isAllMode) {
    $allMicroservices
} else {
    @($Microservice.Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ })
}

if (-not $PSBoundParameters.ContainsKey('Namespace')) {
    $Namespace = Read-RequiredInput -Prompt 'Kubernetes Namespace' -DefaultValue $Namespace
}

$env1Context = ''
$targetFile = ''

if (-not [string]::IsNullOrWhiteSpace($AppendToFile)) {
    if (-not (Test-Path $AppendToFile -PathType Leaf)) {
        throw "AppendToFile not found: $AppendToFile"
    }
    $targetFile = (Resolve-Path $AppendToFile).Path
    Write-Host "Appending Environment 2 live kubectl snapshot into existing file: $targetFile" -ForegroundColor Cyan
} else {
    $currentCtx1 = Get-CurrentKubeContext
    Write-Host "`n[Step 1 / Environment 1 - Live kubectl]" -ForegroundColor Yellow
    Write-Host "Current Kubernetes context: $currentCtx1" -ForegroundColor White

    $confirmCtx1 = Read-Host 'Press ENTER to extract from this context (or type a context name to switch first)'
    if (-not [string]::IsNullOrWhiteSpace($confirmCtx1)) {
        & kubectl config use-context $confirmCtx1.Trim()
        if ($LASTEXITCODE -ne 0) { throw "Failed to switch kubectl context to $confirmCtx1" }
    }

    if ([string]::IsNullOrWhiteSpace($Environment1)) {
        $Environment1 = Read-RequiredInput -Prompt 'Enter Environment 1 name (e.g. dev1, qa1, staging)'
    }
    if ([string]::IsNullOrWhiteSpace($Region1)) {
        $Region1 = Read-Host 'Enter Region 1 (optional, e.g. eastus2)'
    }
    if ([string]::IsNullOrWhiteSpace($Tag1)) {
        $Tag1 = Read-Host 'Optional Tag / Branch for Env 1 (press Enter to skip)'
    }

    $outDirResolved = if ([System.IO.Path]::IsPathRooted($OutputDirectory)) {
        $OutputDirectory
    } else {
        Join-Path (Get-Location).Path $OutputDirectory
    }
    New-Item -ItemType Directory -Path $outDirResolved -Force | Out-Null

    $dateStamp = Get-Date -Format 'yyyyMMdd-HHmm'
    if ([string]::IsNullOrWhiteSpace($OutputFile)) {
        $targetFile = Join-Path $outDirResolved ("KubectlEnvDiff-$Environment1-$dateStamp.md")
    } else {
        $targetFile = if ([System.IO.Path]::IsPathRooted($OutputFile)) { $OutputFile } else { Join-Path $outDirResolved $OutputFile }
    }

    $env1Context = Export-KubectlEnvironmentSnapshot `
        -TargetFile $targetFile `
        -Append $false `
        -EnvName $Environment1 `
        -RegionName $Region1 `
        -TargetNamespace $Namespace `
        -Microservices $selectedMicroservices `
        -AllMicroservices $allMicroservices `
        -ReleaseOverrides $releaseNameOverrides `
        -AliasMap $aliasMap `
        -TagValue $Tag1 `
        -AllowSecrets ([bool]$IncludeSecrets) `
        -IncludeUnmatched ([bool]$IncludeUnmatchedNamespaceResources) `
        -SelectAllMode $isAllMode

    Write-Host "`nEnvironment 1 ($Environment1) saved to: $targetFile" -ForegroundColor Green

    # --- Pause for user to connect to Environment 2 ---
    Write-Host "`n[Step 2 / Switch to Environment 2]" -ForegroundColor Yellow
    Write-Host 'Switch your kubectl context / log into the SECOND environment now (in another terminal or via context name below).' -ForegroundColor White

    while ($true) {
        $switchInput = Read-Host "Press ENTER when connected to Env 2 (or type a kubectl context name, or 'q' to stop here)"
        if ($switchInput -eq 'q' -or $switchInput -eq 'quit' -or $switchInput -eq 'exit') {
            Write-Host "Stopped after Env 1. Run later with: .\kubectl-env-extract.ps1 -AppendToFile `"$targetFile`"" -ForegroundColor Yellow
            exit 0
        }
        if (-not [string]::IsNullOrWhiteSpace($switchInput)) {
            & kubectl config use-context $switchInput.Trim()
            if ($LASTEXITCODE -ne 0) {
                Write-Host "Failed to switch context to '$switchInput'. Try again." -ForegroundColor Red
                continue
            }
        }
        $checkCtx2 = Get-CurrentKubeContext
        if ($checkCtx2 -eq $env1Context) {
            $proceedSame = Read-Host "Warning: Current context is still '$checkCtx2' (same as Env 1). Continue anyway? (y/N)"
            if ($proceedSame -notin @('y', 'Y', 'yes', 'YES')) {
                continue
            }
        }
        break
    }
}

# --- Step 2: Environment 2 extraction & append ---
$currentCtx2 = Get-CurrentKubeContext
Write-Host "Current Kubernetes context for Environment 2: $currentCtx2" -ForegroundColor Cyan

if ([string]::IsNullOrWhiteSpace($Environment2)) {
    $Environment2 = Read-RequiredInput -Prompt 'Enter Environment 2 name (e.g. qa1, preprod, prod)'
}
if ([string]::IsNullOrWhiteSpace($Region2)) {
    $defaultR2 = if (-not [string]::IsNullOrWhiteSpace($Region1)) { $Region1 } else { '' }
    $r2Prompt = if ($defaultR2) { "Enter Region 2 [$defaultR2]" } else { 'Enter Region 2 (optional, e.g. eastus2)' }
    $r2Input = Read-Host $r2Prompt
    $Region2 = if ([string]::IsNullOrWhiteSpace($r2Input)) { $defaultR2 } else { $r2Input.Trim() }
}
if ([string]::IsNullOrWhiteSpace($Tag2)) {
    $Tag2 = Read-Host 'Optional Tag / Branch for Env 2 (press Enter to skip)'
}
$ns2Input = Read-Host "Kubernetes Namespace for Env 2 [$Namespace]"
$Namespace2 = if ([string]::IsNullOrWhiteSpace($ns2Input)) { $Namespace } else { $ns2Input.Trim() }

Export-KubectlEnvironmentSnapshot `
    -TargetFile $targetFile `
    -Append $true `
    -EnvName $Environment2 `
    -RegionName $Region2 `
    -TargetNamespace $Namespace2 `
    -Microservices $selectedMicroservices `
    -AllMicroservices $allMicroservices `
    -ReleaseOverrides $releaseNameOverrides `
    -AliasMap $aliasMap `
    -TagValue $Tag2 `
    -AllowSecrets ([bool]$IncludeSecrets) `
    -IncludeUnmatched ([bool]$IncludeUnmatchedNamespaceResources) `
    -SelectAllMode $isAllMode | Out-Null

Write-Host "`n=======================================================" -ForegroundColor Green
Write-Host "Done! Both live kubectl snapshots saved in: $targetFile" -ForegroundColor Green
Write-Host "Open the Helm Diff UI -> 'kubectl Env vs kubectl Env' tab and import this file." -ForegroundColor Green
Write-Host "=======================================================" -ForegroundColor Green
