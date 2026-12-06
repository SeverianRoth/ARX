$ErrorActionPreference = 'Stop'

$projectDirectory = Split-Path -Parent $PSScriptRoot
$nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
$nodePath = if ($nodeCommand) { $nodeCommand.Source } elseif (Test-Path 'D:\nodejs\node.exe') { 'D:\nodejs\node.exe' } else { throw 'Windows node.exe was not found on PATH or at D:\nodejs\node.exe' }
$nodeDirectory = Split-Path -Parent $nodePath
$logDirectory = Join-Path $projectDirectory '.tmp'
$windowsBinDirectory = Join-Path $PSScriptRoot 'windows-bin'
$builderCacheDirectory = Join-Path $logDirectory 'electron-builder-cache'

function Get-NormalizedDirectoryPrefix([string]$Path) {
  return [IO.Path]::GetFullPath($Path).TrimEnd('\') + '\'
}

$distPrefix = Get-NormalizedDirectoryPrefix (Join-Path $projectDirectory 'dist')
$portablePrefix = Get-NormalizedDirectoryPrefix (
  Join-Path $env:TEMP 'ARXPortableRuntime'
)
$installedPrefix = Get-NormalizedDirectoryPrefix (
  Join-Path $env:LOCALAPPDATA 'Programs\ARX'
)

function Get-RunningArxProcesses {
  return @(
    Get-CimInstance Win32_Process | Where-Object {
      $isKnownArxProcessName = (
        $_.Name -ieq 'ARX.exe' -or
        $_.Name -ilike 'ARX Setup *.exe' -or
        $_.Name -ilike 'ARX*Portable*.exe'
      )
      if ([string]::IsNullOrWhiteSpace($_.ExecutablePath)) {
        return $isKnownArxProcessName
      }
      $executablePath = [IO.Path]::GetFullPath($_.ExecutablePath)
      return (
        $isKnownArxProcessName -or
        $executablePath.StartsWith(
          $distPrefix,
          [StringComparison]::OrdinalIgnoreCase
        ) -or
        $executablePath.StartsWith(
          $portablePrefix,
          [StringComparison]::OrdinalIgnoreCase
        ) -or
        $executablePath.StartsWith(
          $installedPrefix,
          [StringComparison]::OrdinalIgnoreCase
        )
      )
    }
  )
}

$runningArx = Get-RunningArxProcesses
if ($runningArx.Count -gt 0) {
  Write-Output "Closing $($runningArx.Count) ARX process(es) before packaging."
  foreach ($candidate in $runningArx) {
    $process = Get-Process -Id $candidate.ProcessId -ErrorAction SilentlyContinue
    try {
      if ($null -ne $process -and $process.MainWindowHandle -ne 0) {
        [void]$process.CloseMainWindow()
      }
    } catch [InvalidOperationException] {
      # Electron child processes can exit between WMI discovery and the
      # graceful-close request. An already-exited process is already closed.
    }
  }

  $deadline = [DateTime]::UtcNow.AddSeconds(15)
  do {
    Start-Sleep -Milliseconds 250
    $runningArx = Get-RunningArxProcesses
  } while ($runningArx.Count -gt 0 -and [DateTime]::UtcNow -lt $deadline)

  if ($runningArx.Count -gt 0) {
    foreach ($candidate in $runningArx) {
      Stop-Process -Id $candidate.ProcessId -Force -ErrorAction SilentlyContinue
    }
    Start-Sleep -Milliseconds 500
  }
}
if ((Get-RunningArxProcesses).Count -gt 0) {
  throw 'ARX is still running; refusing to clean or package dist.'
}
Write-Output 'Verified ARX is closed before portable build.'

$distDirectory = Join-Path $projectDirectory 'dist'
$existingFirstRunDataDirectories = @(
  Get-ChildItem `
    -LiteralPath $distDirectory `
    -Directory `
    -Filter 'ARX First Run Portable * Data' `
    -ErrorAction SilentlyContinue
)
foreach ($existingFirstRunDataDirectory in $existingFirstRunDataDirectories) {
  $artifactBaseName = $existingFirstRunDataDirectory.Name.Substring(
    0,
    $existingFirstRunDataDirectory.Name.Length - ' Data'.Length
  )
  $existingFirstRunArtifact = Join-Path $distDirectory "$artifactBaseName.exe"
  $archiveVersion = $artifactBaseName.Substring(
    'ARX First Run Portable '.Length
  )
  $archiveDirectory = Join-Path (
    Join-Path $projectDirectory '.local\portable-archive'
  ) $archiveVersion
  $archivedData = Join-Path $archiveDirectory $existingFirstRunDataDirectory.Name
  $archivedArtifact = Join-Path $archiveDirectory "$artifactBaseName.exe"
  if (
    (Test-Path -LiteralPath $archivedData) -or
    (Test-Path -LiteralPath $archivedArtifact)
  ) {
    throw "The first-run portable archive already exists: $archiveDirectory"
  }
  New-Item -ItemType Directory -Force -Path $archiveDirectory | Out-Null
  if (Test-Path -LiteralPath $existingFirstRunArtifact -PathType Leaf) {
    Move-Item `
      -LiteralPath $existingFirstRunArtifact `
      -Destination $archivedArtifact
  }
  Move-Item `
    -LiteralPath $existingFirstRunDataDirectory.FullName `
    -Destination $archivedData
  Write-Output "Preserved existing isolated first-run data: $archivedData"
}

New-Item -ItemType Directory -Force -Path $logDirectory | Out-Null
New-Item -ItemType Directory -Force -Path $builderCacheDirectory | Out-Null
$env:Path = "$nodeDirectory;$windowsBinDirectory;$env:Path"
$env:PATHEXT = ".PS1;$env:PATHEXT"
$env:ELECTRON_BUILDER_CACHE = $builderCacheDirectory

function Invoke-HiddenNodeStep {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Name,
    [Parameter(Mandatory = $true)]
    [string[]]$Arguments
  )

  $stdoutPath = Join-Path $logDirectory "$Name.stdout.log"
  $stderrPath = Join-Path $logDirectory "$Name.stderr.log"
  Remove-Item -Force -ErrorAction SilentlyContinue $stdoutPath, $stderrPath
  Write-Output "Running $Name"
  $process = Start-Process `
    -FilePath $nodePath `
    -ArgumentList $Arguments `
    -WorkingDirectory $projectDirectory `
    -WindowStyle Hidden `
    -RedirectStandardOutput $stdoutPath `
    -RedirectStandardError $stderrPath `
    -PassThru `
    -Wait

  if (Test-Path $stdoutPath) { Get-Content -LiteralPath $stdoutPath }
  if (Test-Path $stderrPath) { Get-Content -LiteralPath $stderrPath }
  if ($process.ExitCode -ne 0) {
    throw "$Name failed with exit code $($process.ExitCode)."
  }
}

Invoke-HiddenNodeStep `
  -Name 'portable-clean-dist' `
  -Arguments @('scripts\clean-rebuildable-artifacts.mjs', '--dist-only')
Invoke-HiddenNodeStep `
  -Name 'portable-prepare-proxy' `
  -Arguments @('scripts\prepare-proxy-sidecar.mjs')
Invoke-HiddenNodeStep `
  -Name 'portable-prepare-monero' `
  -Arguments @('scripts\prepare-monero-sidecar.mjs')
Invoke-HiddenNodeStep `
  -Name 'portable-prepare-zcash' `
  -Arguments @('scripts\prepare-zcash-sidecar.mjs')
Invoke-HiddenNodeStep `
  -Name 'portable-verify-zcash' `
  -Arguments @('scripts\verify-zcash-sidecar.mjs')
Invoke-HiddenNodeStep `
  -Name 'portable-railgun-integrity' `
  -Arguments @('scripts\generate-railgun-runtime-integrity.mjs')
Invoke-HiddenNodeStep `
  -Name 'portable-typecheck' `
  -Arguments @('node_modules\typescript\bin\tsc', '-b', '--pretty', 'false')
Invoke-HiddenNodeStep `
  -Name 'portable-electron-vite-build' `
  -Arguments @('node_modules\electron-vite\bin\electron-vite.js', 'build')
Invoke-HiddenNodeStep `
  -Name 'portable-patch-electron-builder' `
  -Arguments @('scripts\patch-electron-builder-no-powershell.mjs')
Invoke-HiddenNodeStep `
  -Name 'portable-electron-builder' `
  -Arguments @(
    'node_modules\electron-builder\out\cli\cli.js',
    '--win',
    'portable',
    '--x64',
    '--publish',
    'never'
  )
Invoke-HiddenNodeStep `
  -Name 'portable-verify-private-wallet' `
  -Arguments @(
    'scripts\verify-packaged-private-wallet.mjs',
    'dist\win-unpacked'
  )

$packageDocument = Get-Content -Raw -LiteralPath (
  Join-Path $projectDirectory 'package.json'
) | ConvertFrom-Json
$packageVersion = [string]$packageDocument.version
$canonicalArtifact = Join-Path (
  Join-Path $projectDirectory 'dist'
) "ARX Portable $packageVersion.exe"
$firstRunArtifact = Join-Path (
  Join-Path $projectDirectory 'dist'
) "ARX First Run Portable $packageVersion.exe"
$firstRunData = Join-Path (
  Join-Path $projectDirectory 'dist'
) "ARX First Run Portable $packageVersion Data"

if (-not (Test-Path -LiteralPath $canonicalArtifact -PathType Leaf)) {
  throw "Portable artifact is missing: $canonicalArtifact"
}
if (Test-Path -LiteralPath $firstRunData) {
  throw "Fresh first-run data unexpectedly exists after packaging: $firstRunData"
}
Copy-Item -LiteralPath $canonicalArtifact -Destination $firstRunArtifact
Write-Output "ARX isolated first-run portable completed: $firstRunArtifact"
Write-Output "Its private data directory will be: $firstRunData"
