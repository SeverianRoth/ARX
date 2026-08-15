param(
  [string[]]$Targets = @('nsis', 'portable')
)

$ErrorActionPreference = 'Stop'

$projectDirectory = Split-Path -Parent $PSScriptRoot
$nodePath = 'D:\nodejs\node.exe'
$builderPath = Join-Path $projectDirectory 'node_modules\electron-builder\out\cli\cli.js'
$logDirectory = Join-Path $projectDirectory '.tmp'
$stdoutPath = Join-Path $logDirectory 'electron-builder.stdout.log'
$stderrPath = Join-Path $logDirectory 'electron-builder.stderr.log'
$windowsBinDirectory = Join-Path $PSScriptRoot 'windows-bin'
$builderCacheDirectory = Join-Path $logDirectory 'electron-builder-cache'

New-Item -ItemType Directory -Force -Path $logDirectory | Out-Null
New-Item -ItemType Directory -Force -Path $builderCacheDirectory | Out-Null
Remove-Item -Force -ErrorAction SilentlyContinue $stdoutPath, $stderrPath

# electron-builder resolves `npm` by filename. The Windows Node distribution also
# contains an extensionless Bash shim, which can be selected before npm.cmd and
# produces an empty dependency tree. Put the Windows-only shim first for builds.
$env:Path = "$windowsBinDirectory;$env:Path"
$env:PATHEXT = ".PS1;$env:PATHEXT"
$env:ELECTRON_BUILDER_CACHE = $builderCacheDirectory

$builderArguments = @($builderPath, '--win') + $Targets + @('--x64')
$process = Start-Process `
  -FilePath $nodePath `
  -ArgumentList $builderArguments `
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
