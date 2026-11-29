$ErrorActionPreference = 'Stop'
$os = Get-CimInstance Win32_OperatingSystem
Write-Host "$($os.Caption) $($os.Version) $($os.OSArchitecture)"

$installer = Get-ChildItem './src-tauri/target/release/bundle/nsis/*-setup.exe' | Select-Object -First 1
if (-not $installer) { throw 'Studio installer missing' }
$installDir = Join-Path $env:RUNNER_TEMP 'Studio smoke test'
# NSIS requires /D to be the last argument and the destination to be unquoted.
$install = Start-Process $installer.FullName -ArgumentList "/S /D=$installDir" -Wait -PassThru
if ($install.ExitCode -ne 0) { throw "Installer exited with $($install.ExitCode)" }
$ffmpeg = Join-Path $installDir 'binaries/ffmpeg-x86_64.exe'
$app = Join-Path $installDir 'missionnaire-studio.exe'
if (-not (Test-Path $ffmpeg) -or -not (Test-Path $app)) { throw 'Installed Studio or FFmpeg missing' }

$logDir = Join-Path $env:LOCALAPPDATA 'network.missionnaire.studio/logs'
$progress = Join-Path $env:RUNNER_TEMP 'studio-receiver-progress.log'
$receiverLog = Join-Path $env:RUNNER_TEMP 'studio-receiver.log'
$loopback = [System.Net.IPAddress]::Loopback
$stalled = [System.Net.Sockets.TcpListener]::new($loopback, 0)
$reserve = [System.Net.Sockets.TcpListener]::new($loopback, 0)
try {
    # Accept TCP connections into the socket backlog without answering the RTMP handshake.
    $stalled.Start()
    $stalledPort = $stalled.LocalEndpoint.Port
    $reserve.Start()
    $healthyPort = $reserve.LocalEndpoint.Port
    $reserve.Stop()
    $healthyUrl = "rtmp://127.0.0.1:$healthyPort/live/smoke"
    $receiver = Start-Process $ffmpeg -ArgumentList "-v warning -nostdin -listen 1 -i $healthyUrl -map 0:v:0 -c copy -progress pipe:1 -f null -" -RedirectStandardOutput $progress -RedirectStandardError $receiverLog -PassThru -WindowStyle Hidden
    $env:STUDIO_SELFTEST = "$healthyUrl|rtmp://127.0.0.1:$stalledPort/live/stalled"
    $studio = Start-Process $app -PassThru
    $deadline = [DateTime]::UtcNow.AddSeconds(70)
    do {
        Start-Sleep -Milliseconds 500
        $logs = Get-ChildItem "$logDir/studio-*.log" -ErrorAction SilentlyContinue | Get-Content
        if ($logs -match 'SELFTEST .*FAIL') { throw 'Installed Studio self-test failed' }
        if ($logs -match 'SELFTEST stalled publisher OK') { break }
        if ($studio.HasExited) { throw "Installed Studio exited with $($studio.ExitCode)" }
    } while ([DateTime]::UtcNow -lt $deadline)
    if (-not ($logs -match 'SELFTEST stalled publisher OK')) { throw 'Timed out waiting for Studio self-test' }
    $received = Get-Content $progress | Select-String '^frame=\s*([0-9]+)$' | Select-Object -Last 1
    if (-not $received -or [int]$received.Matches[0].Groups[1].Value -le 30) {
        throw 'Healthy RTMP receiver did not receive more than 30 video frames'
    }
    Write-Host "Healthy receiver: $($received.Line)"
} finally {
    if ($studio -and -not $studio.HasExited) { Stop-Process -Id $studio.Id -ErrorAction SilentlyContinue }
    if ($receiver -and -not $receiver.HasExited) { Stop-Process -Id $receiver.Id -ErrorAction SilentlyContinue }
    $stalled.Stop()
    $reserve.Stop()
    if (Test-Path $receiverLog) { Get-Content $receiverLog }
    Get-ChildItem "$logDir/studio-*.log" -ErrorAction SilentlyContinue | Get-Content
}
