param(
  [Parameter(Mandatory = $true)]
  [ValidateNotNullOrEmpty()]
  [string]$UpdateFeedUrl
)

$ErrorActionPreference = 'Stop'

$projectDirectory = Split-Path -Parent $PSScriptRoot
$nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
$nodePath = if ($nodeCommand) { $nodeCommand.Source } elseif (Test-Path 'D:\nodejs\node.exe') { 'D:\nodejs\node.exe' } else { throw 'Windows node.exe was not found on PATH or at D:\nodejs\node.exe' }
$nodeDirectory = Split-Path -Parent $nodePath
$dotnetPath = 'C:\Program Files\dotnet\dotnet.exe'
$logDirectory = Join-Path $projectDirectory '.tmp'
$windowsBinDirectory = Join-Path $PSScriptRoot 'windows-bin'
$builderCacheDirectory = Join-Path $logDirectory 'electron-builder-cache'
$releaseDirectory = Join-Path $projectDirectory 'dist-update\win'
$velopackVersion = '1.2.0'
$windowsAppUserModelId = 'app.arx.wallet'
$velopackPackageSha256 = '3e458a676be46d1122e522312db18411f36ea8c70e586f81a676695d43f89dbc'
$velopackCacheDirectory = Join-Path $logDirectory 'velopack-tools-package'
$velopackPackagePath = Join-Path $velopackCacheDirectory "vpk.$velopackVersion.nupkg"
$velopackExtractDirectory = Join-Path $velopackCacheDirectory 'extracted'
$velopackDll = Join-Path $velopackExtractDirectory 'tools\net9.0\any\vpk.dll'

$url = [Uri]$UpdateFeedUrl
if (-not $url.IsAbsoluteUri) {
  throw 'UpdateFeedUrl must be an absolute URL.'
}
$isHttps = $url.Scheme -eq 'https'
$isLoopbackDevelopmentHttp = $url.Scheme -eq 'http' -and $url.IsLoopback
if (-not $isHttps -and -not $isLoopbackDevelopmentHttp) {
  throw 'UpdateFeedUrl must use HTTPS, except loopback HTTP is allowed for local development.'
}
if (-not [string]::IsNullOrEmpty($url.UserInfo) -or
    -not [string]::IsNullOrEmpty($url.Query) -or
    -not [string]::IsNullOrEmpty($url.Fragment)) {
  throw 'UpdateFeedUrl cannot contain credentials, a query, or a fragment.'
}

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
        $_.Name -ilike 'ARX Setup *.exe'
      )
      if ([string]::IsNullOrWhiteSpace($_.ExecutablePath)) {
        # Elevated NSIS processes may hide ExecutablePath/CommandLine from a
        # non-elevated WMI query. Exact ARX product names still identify them.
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
    if ($null -ne $process) {
      try {
        if ($process.MainWindowHandle -ne 0) {
          [void]$process.CloseMainWindow()
        }
      } catch [InvalidOperationException] {
        # An Electron child may exit between the WMI snapshot and this call.
      }
    }
  }

  $deadline = [DateTime]::UtcNow.AddSeconds(15)
  do {
    Start-Sleep -Milliseconds 250
    $runningArx = Get-RunningArxProcesses
  } while ($runningArx.Count -gt 0 -and [DateTime]::UtcNow -lt $deadline)

  if ($runningArx.Count -gt 0) {
    Write-Output 'Graceful ARX shutdown timed out; terminating only the matched ARX process tree.'
    for ($attempt = 0; $attempt -lt 4; $attempt += 1) {
      foreach ($candidate in (Get-RunningArxProcesses)) {
        Stop-Process -Id $candidate.ProcessId -Force -ErrorAction SilentlyContinue
      }
      Start-Sleep -Milliseconds 250
      if ((Get-RunningArxProcesses).Count -eq 0) {
        break
      }
    }
  }

  $runningArx = Get-RunningArxProcesses
  if ($runningArx.Count -gt 0) {
    throw 'ARX is still running; refusing to clean or package dist.'
  }
}
Write-Output 'Verified ARX is closed before packaging.'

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
New-Item -ItemType Directory -Force -Path $releaseDirectory | Out-Null
$env:ARX_UPDATE_FEED_URL = $url.AbsoluteUri.TrimEnd('/')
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

  if (Test-Path $stdoutPath) {
    Get-Content -LiteralPath $stdoutPath
  }
  if (Test-Path $stderrPath) {
    Get-Content -LiteralPath $stderrPath
  }
  if ($process.ExitCode -ne 0) {
    throw "$Name failed with exit code $($process.ExitCode)."
  }
}

function Invoke-HiddenProcessStep {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Name,
    [Parameter(Mandatory = $true)]
    [string]$FilePath,
    [Parameter(Mandatory = $true)]
    [string[]]$Arguments,
    [Parameter(Mandatory = $true)]
    [string]$WorkingDirectory
  )

  $stdoutPath = Join-Path $logDirectory "$Name.stdout.log"
  $stderrPath = Join-Path $logDirectory "$Name.stderr.log"
  Remove-Item -Force -ErrorAction SilentlyContinue $stdoutPath, $stderrPath
  Write-Output "Running $Name"
  $process = Start-Process `
    -FilePath $FilePath `
    -ArgumentList $Arguments `
    -WorkingDirectory $WorkingDirectory `
    -WindowStyle Hidden `
    -RedirectStandardOutput $stdoutPath `
    -RedirectStandardError $stderrPath `
    -PassThru `
    -Wait

  if (Test-Path $stdoutPath) {
    Get-Content -LiteralPath $stdoutPath
  }
  if (Test-Path $stderrPath) {
    Get-Content -LiteralPath $stderrPath
  }
  if ($process.ExitCode -ne 0) {
    throw "$Name failed with exit code $($process.ExitCode)."
  }
}

function Move-Aside([string]$Path, [string]$Reason) {
  if (-not (Test-Path -LiteralPath $Path)) {
    return
  }
  $timestamp = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmssfff')
  $quarantinePath = "$Path.$Reason-$timestamp"
  Move-Item -LiteralPath $Path -Destination $quarantinePath
  Write-Output "Moved unusable cache aside: $quarantinePath"
}

function Prepare-VelopackCli {
  if (-not (Test-Path -LiteralPath $dotnetPath)) {
    throw 'The Windows .NET runtime required by Velopack is unavailable.'
  }
  New-Item -ItemType Directory -Force -Path $velopackCacheDirectory | Out-Null

  if (Test-Path -LiteralPath $velopackPackagePath) {
    $cachedHash = (
      Get-FileHash -Algorithm SHA256 -LiteralPath $velopackPackagePath
    ).Hash.ToLowerInvariant()
    if ($cachedHash -ne $velopackPackageSha256) {
      Move-Aside $velopackPackagePath 'invalid-sha256'
    }
  }

  if (-not (Test-Path -LiteralPath $velopackPackagePath)) {
    $downloadPath = "$velopackPackagePath.download"
    Move-Aside $downloadPath 'incomplete'
    $downloadUrl = "https://github.com/velopack/velopack/releases/download/$velopackVersion/vpk.$velopackVersion.nupkg"
    Write-Output "Downloading pinned Velopack CLI $velopackVersion."
    Invoke-WebRequest -Uri $downloadUrl -OutFile $downloadPath
    $downloadHash = (
      Get-FileHash -Algorithm SHA256 -LiteralPath $downloadPath
    ).Hash.ToLowerInvariant()
    if ($downloadHash -ne $velopackPackageSha256) {
      Move-Aside $downloadPath 'invalid-sha256'
      throw 'The downloaded Velopack CLI package failed SHA-256 verification.'
    }
    Move-Item -LiteralPath $downloadPath -Destination $velopackPackagePath
  }

  if (-not (Test-Path -LiteralPath $velopackDll) -or
      -not (Test-Path -LiteralPath (
        Join-Path $velopackExtractDirectory 'vendor\update.exe'
      ))) {
    $extractStaging = "$velopackExtractDirectory.staging-$PID"
    Move-Aside $extractStaging 'incomplete'
    New-Item -ItemType Directory -Force -Path $extractStaging | Out-Null
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory(
      $velopackPackagePath,
      $extractStaging
    )
    Move-Aside $velopackExtractDirectory 'incomplete'
    Move-Item -LiteralPath $extractStaging -Destination $velopackExtractDirectory
  }

  if (-not (Test-Path -LiteralPath $velopackDll)) {
    throw "Pinned Velopack CLI runtime is missing: $velopackDll"
  }
}

Invoke-HiddenNodeStep `
  -Name 'setup-clean-dist' `
  -Arguments @('scripts\clean-rebuildable-artifacts.mjs', '--dist-only')
Invoke-HiddenNodeStep `
  -Name 'setup-prepare-proxy' `
  -Arguments @('scripts\prepare-proxy-sidecar.mjs')
Invoke-HiddenNodeStep `
  -Name 'setup-prepare-monero' `
  -Arguments @('scripts\prepare-monero-sidecar.mjs')
Invoke-HiddenNodeStep `
  -Name 'setup-prepare-zcash' `
  -Arguments @('scripts\prepare-zcash-sidecar.mjs')
Invoke-HiddenNodeStep `
  -Name 'setup-verify-zcash' `
  -Arguments @('scripts\verify-zcash-sidecar.mjs')
Invoke-HiddenNodeStep `
  -Name 'setup-railgun-integrity' `
  -Arguments @('scripts\generate-railgun-runtime-integrity.mjs')
Invoke-HiddenNodeStep `
  -Name 'setup-typecheck' `
  -Arguments @('node_modules\typescript\bin\tsc', '-b', '--pretty', 'false')
Invoke-HiddenNodeStep `
  -Name 'setup-electron-vite-build' `
  -Arguments @('node_modules\electron-vite\bin\electron-vite.js', 'build')
Invoke-HiddenNodeStep `
  -Name 'setup-patch-electron-builder' `
  -Arguments @('scripts\patch-electron-builder-no-powershell.mjs')
Invoke-HiddenNodeStep `
  -Name 'setup-electron-builder' `
  -Arguments @(
    'node_modules\electron-builder\out\cli\cli.js',
    '--config',
    'electron-builder.setup.config.cjs',
    '--dir',
    '--win',
    '--x64',
    '--publish',
    'never'
  )
Invoke-HiddenNodeStep `
  -Name 'setup-verify-private-wallet' `
  -Arguments @(
    'scripts\verify-packaged-private-wallet.mjs',
    'dist\win-unpacked'
  )
Invoke-HiddenNodeStep `
  -Name 'setup-write-update-config' `
  -Arguments @(
    'scripts\write-app-update-config.mjs',
    $env:ARX_UPDATE_FEED_URL
  )

# Execute the exact packaged Electron image before it is accepted by Velopack.
# Capture mode keeps the window hidden and exits after rendering. An isolated
# user-data directory prevents the smoke test from opening or changing a real
# wallet profile.
$startupSmokeDirectory = Join-Path $logDirectory 'packaged-startup-smoke'
Move-Aside $startupSmokeDirectory 'previous'
$startupSmokeProfile = Join-Path $startupSmokeDirectory 'profile'
$startupSmokeCapture = Join-Path $startupSmokeDirectory 'capture.png'
New-Item -ItemType Directory -Force -Path $startupSmokeProfile | Out-Null
$hadCapturePath = Test-Path Env:ARX_CAPTURE_PATH
$previousCapturePath = $env:ARX_CAPTURE_PATH
$hadCaptureWait = Test-Path Env:ARX_CAPTURE_WAIT_MS
$previousCaptureWait = $env:ARX_CAPTURE_WAIT_MS
try {
  $env:ARX_CAPTURE_PATH = $startupSmokeCapture
  $env:ARX_CAPTURE_WAIT_MS = '2500'
  Invoke-HiddenProcessStep `
    -Name 'setup-packaged-startup-smoke' `
    -FilePath (Join-Path $projectDirectory 'dist\win-unpacked\ARX.exe') `
    -WorkingDirectory (Join-Path $projectDirectory 'dist\win-unpacked') `
    -Arguments @("--user-data-dir=$startupSmokeProfile")
} finally {
  if ($hadCapturePath) {
    $env:ARX_CAPTURE_PATH = $previousCapturePath
  } else {
    Remove-Item Env:ARX_CAPTURE_PATH -ErrorAction SilentlyContinue
  }
  if ($hadCaptureWait) {
    $env:ARX_CAPTURE_WAIT_MS = $previousCaptureWait
  } else {
    Remove-Item Env:ARX_CAPTURE_WAIT_MS -ErrorAction SilentlyContinue
  }
}

if (-not (Test-Path -LiteralPath $startupSmokeCapture -PathType Leaf)) {
  throw 'Packaged ARX startup smoke did not produce a renderer capture.'
}
$startupSmokeErrorPath = Join-Path (
  Join-Path $projectDirectory '.tmp'
) 'setup-packaged-startup-smoke.stderr.log'
if (Test-Path -LiteralPath $startupSmokeErrorPath) {
  $rendererFailure = Select-String `
    -LiteralPath $startupSmokeErrorPath `
    -Pattern @(
      '[renderer:error]',
      '[renderer:load-failed]',
      'Unable to load preload script',
      'ERR_FILE_NOT_FOUND'
    ) `
    -SimpleMatch
  if ($rendererFailure) {
    throw 'Packaged ARX startup smoke reported a renderer or preload failure.'
  }
}

Add-Type -AssemblyName System.Drawing
$startupImage = [Drawing.Bitmap]::FromFile($startupSmokeCapture)
try {
  $sampledColors = [Collections.Generic.HashSet[int]]::new()
  $stepX = [Math]::Max(1, [Math]::Floor($startupImage.Width / 64))
  $stepY = [Math]::Max(1, [Math]::Floor($startupImage.Height / 40))
  for ($x = 0; $x -lt $startupImage.Width; $x += $stepX) {
    for ($y = 0; $y -lt $startupImage.Height; $y += $stepY) {
      [void]$sampledColors.Add($startupImage.GetPixel($x, $y).ToArgb())
    }
  }
} finally {
  $startupImage.Dispose()
}
if ($sampledColors.Count -lt 6) {
  throw 'Packaged ARX startup smoke produced an empty or effectively black renderer.'
}
if ((Get-RunningArxProcesses).Count -ne 0) {
  throw 'Packaged ARX startup smoke left an ARX process running.'
}
Write-Output "Verified packaged ARX renderer startup: $startupSmokeCapture"

$packageDocument = Get-Content -Raw -LiteralPath (
  Join-Path $projectDirectory 'package.json'
) | ConvertFrom-Json
$packageVersion = [string]$packageDocument.version
if ($packageVersion -notmatch '^\d+\.\d+\.\d+$') {
  throw "ARX setup version must be numeric x.y.z: $packageVersion"
}

Prepare-VelopackCli
Invoke-HiddenProcessStep `
  -Name 'setup-velopack-pack' `
  -FilePath $dotnetPath `
  -WorkingDirectory $velopackExtractDirectory `
  -Arguments @(
    $velopackDll,
    'pack',
    '--packId',
    $windowsAppUserModelId,
    '--aumid',
    $windowsAppUserModelId,
    '--packVersion',
    $packageVersion,
    '--packDir',
    (Join-Path $projectDirectory 'dist\win-unpacked'),
    '--mainExe',
    'ARX.exe',
    '--packTitle',
    'ARX',
    '--packAuthors',
    'ARX',
    '--icon',
    (Join-Path $projectDirectory 'icons\arx.ico'),
    '--outputDir',
    $releaseDirectory,
    '--channel',
    'win',
    '--delta',
    'BestSpeed'
  )

$velopackSetupPath = Join-Path $releaseDirectory 'app.arx.wallet-win-Setup.exe'
$bootstrapTemporaryPath = Join-Path $projectDirectory "dist\ARX-Setup-$packageVersion.exe"
$bootstrapPublicPath = Join-Path $projectDirectory "dist\ARX Setup $packageVersion.exe"
Invoke-HiddenNodeStep `
  -Name 'setup-build-location-bootstrap' `
  -Arguments @(
    'scripts\build-velopack-bootstrap.mjs',
    $velopackSetupPath,
    $bootstrapTemporaryPath,
    $packageVersion
  )
Move-Item -LiteralPath $bootstrapTemporaryPath -Destination $bootstrapPublicPath

Invoke-HiddenNodeStep `
  -Name 'setup-verify-update-artifacts' `
  -Arguments @(
    'scripts\verify-update-artifacts.mjs',
    $env:ARX_UPDATE_FEED_URL
  )

Write-Output "ARX setup packaging completed: $bootstrapPublicPath"
Write-Output "ARX update feed completed: $releaseDirectory"
