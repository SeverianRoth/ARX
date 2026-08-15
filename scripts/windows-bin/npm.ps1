$startInfo = New-Object System.Diagnostics.ProcessStartInfo
$startInfo.FileName = 'D:\nodejs\node.exe'
$startInfo.Arguments = 'D:\nodejs\node_modules\npm\bin\npm-cli.js ' + ($args -join ' ')
$startInfo.UseShellExecute = $false
$startInfo.CreateNoWindow = $true
$startInfo.RedirectStandardOutput = $true
$startInfo.RedirectStandardError = $true

$process = New-Object System.Diagnostics.Process
$process.StartInfo = $startInfo
$null = $process.Start()
$stdout = $process.StandardOutput.ReadToEndAsync()
$stderr = $process.StandardError.ReadToEndAsync()
$process.WaitForExit()

[Console]::Out.Write($stdout.Result)
[Console]::Error.Write($stderr.Result)
exit $process.ExitCode
