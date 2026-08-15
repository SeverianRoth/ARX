param(
  [string]$CaptureName = 'windows-dpapi-smoke.png',
  [string]$UserDataDirectory = '',
  [string]$CaptureTab = 'settings',
  [string]$ExecutablePath = ''
)

$ErrorActionPreference = 'Stop'

$projectDirectory = Split-Path -Parent $PSScriptRoot
$resolvedExecutablePath = if ($ExecutablePath) {
  $ExecutablePath
} else {
  Join-Path $projectDirectory 'dist\win-unpacked\ARX.exe'
}
$roamingDirectory = Join-Path $projectDirectory '.tmp\windows-capture-appdata'
$localDirectory = Join-Path $projectDirectory '.tmp\windows-capture-localappdata'
$defaultUserDataDirectory = Join-Path $roamingDirectory 'arx'
$resolvedUserDataDirectory = if ($UserDataDirectory) {
  $UserDataDirectory
} else {
  $defaultUserDataDirectory
}
$capturePath = Join-Path $projectDirectory "captures\$CaptureName"
$stdoutPath = Join-Path $projectDirectory '.tmp\windows-dpapi-smoke.stdout.log'
$stderrPath = Join-Path $projectDirectory '.tmp\windows-dpapi-smoke.stderr.log'

New-Item -ItemType Directory -Force -Path $roamingDirectory, $localDirectory, $resolvedUserDataDirectory | Out-Null
Remove-Item -Force -ErrorAction SilentlyContinue $stdoutPath, $stderrPath

$env:APPDATA = $roamingDirectory
$env:LOCALAPPDATA = $localDirectory
$env:ARX_CAPTURE_PATH = $capturePath
$env:ARX_CAPTURE_TAB = $CaptureTab
$env:ARX_CAPTURE_WAIT_MS = '1500'

$process = Start-Process `
  -FilePath $resolvedExecutablePath `
  -ArgumentList @(
    "--user-data-dir=$resolvedUserDataDirectory",
    '--disable-error-dialogs'
  ) `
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

exit $process.ExitCode
