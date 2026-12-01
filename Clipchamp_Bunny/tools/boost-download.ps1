#requires -Version 5.1
<#
.SYNOPSIS
  Kick a slow T9EditorLIT download back to life.

.DESCRIPTION
  The daemon's downloader keeps a stall watchdog for a socket that goes
  silent. This script covers the other case: the socket is alive, the numbers
  are moving, but throughput has collapsed (Wi-Fi retries, a throttled CDN
  edge, a route change). It measures the row for a few seconds and, when the
  speed is below the threshold, asks the daemon to drop the current connection
  and start a fresh one WITHOUT touching the bytes already on disk.

  On a host that ignores HTTP Range (Google's video CDN answers every range
  request with 200 and the whole file), a fresh connection starts at byte 0 and
  the prefix is read again. That is real waste, so the script probes the URL
  first and refuses to kick a non-Range host unless -Force is passed.

.PARAMETER Id
  The download row to boost. Omit to pick the slowest running row.

.PARAMETER ThresholdMbps
  Kick when the measured speed is below this. Default 1.0 MB/s.

.PARAMETER Force
  Kick even when the host does not support Range (prefix will be re-read).

.PARAMETER WatchSeconds
  Keep checking every this many seconds instead of running once. 0 = once.

.PARAMETER SettleSeconds
  How long to wait after a kick before measuring again. Default 6.

.EXAMPLE
  pwsh -File tools\boost-download.ps1

.EXAMPLE
  pwsh -File tools\boost-download.ps1 -WatchSeconds 30 -ThresholdMbps 2

.NOTES
  Exit codes: 0 healthy or boosted, 1 daemon unreachable, 2 needs -Force,
  3 the daemon refused the kick.
#>
[CmdletBinding()]
param(
    [string]$Id = '',
    [double]$ThresholdMbps = 1.0,
    [int]$Port = 7878,
    [switch]$Force,
    [int]$WatchSeconds = 0,
    [int]$SettleSeconds = 6
)

$ErrorActionPreference = 'Stop'
$base = "http://127.0.0.1:$Port"
$diag = Join-Path $env:LOCALAPPDATA 'T9EditorLIT\dl-diag.log'

function Format-Size([double]$bytes) {
    if ($bytes -le 0) { return '0 B' }
    $units = 'B', 'KB', 'MB', 'GB', 'TB'
    $i = 0
    while ($bytes -ge 1024 -and $i -lt $units.Count - 1) {
        $bytes /= 1024
        $i++
    }
    return ('{0:0.0} {1}' -f $bytes, $units[$i])
}

function Get-Rows {
    try {
        return @(Invoke-RestMethod -Uri "$base/v1/dl" -Method Get -TimeoutSec 10)
    } catch {
        Write-Host "Daemon $base tak nahi pahuncha: $($_.Exception.Message)" -ForegroundColor Red
        Write-Host 'App kholo (ya t9cloud start karo), phir dobara chalao.' -ForegroundColor DarkGray
        exit 1
    }
}

function Get-Target([object[]]$rows) {
    if ($Id) {
        $hit = $rows | Where-Object { $_.id -eq $Id } | Select-Object -First 1
        if (-not $hit) {
            Write-Host "Row $Id nahi mila. Chal rahe rows:" -ForegroundColor Yellow
            $rows | Where-Object { $_.status -eq 'running' } |
                ForEach-Object { Write-Host ("  {0}  {1:0.0} MB/s  {2}" -f $_.id, ($_.speedBps / 1MB), $_.filename) }
            exit 1
        }
        return $hit
    }
    return $rows | Where-Object { $_.status -eq 'running' } |
        Sort-Object speedBps | Select-Object -First 1
}

# A Range request is the only honest way to know whether a kick can resume at
# the current offset. 206 + Content-Range means yes; 200 means the whole file
# is about to be read from the beginning.
function Test-RangeSupport([string]$url) {
    if (-not $url) { return $false }
    try {
        $req = [System.Net.HttpWebRequest]::Create($url)
        $req.Method = 'GET'
        $req.Timeout = 10000
        $req.ReadWriteTimeout = 10000
        $req.AddRange(0, 1023)
        $req.UserAgent = 'T9EditorLIT-boost/1.0'
        $resp = $req.GetResponse()
        try {
            $code = [int]$resp.StatusCode
            $range = $resp.Headers['Content-Range']
            return ($code -eq 206 -and -not [string]::IsNullOrWhiteSpace($range))
        } finally {
            $resp.Close()
        }
    } catch {
        # A probe failure is not proof of "no Range"; it is proof we cannot
        # promise a cheap kick. Treat it as no-Range so the caller must decide.
        return $false
    }
}

function Show-Row([object]$row) {
    $pct = if ($row.totalBytes -gt 0) { 100.0 * $row.receivedBytes / $row.totalBytes } else { 0 }
    $reread = if ($row.rereadBytes -gt 0) { "  re-read $(Format-Size $row.rereadBytes)" } else { '' }
    $phase = if ($row.phase) { "  [$($row.phase)]" } else { '' }
    Write-Host ("{0}  {1:0.00}%  {2}/s  {3} conn{4}{5}" -f `
            $row.filename, $pct, (Format-Size $row.speedBps), $row.segments, $reread, $phase)
}

function Invoke-Check {
    $rows = Get-Rows
    $row = Get-Target $rows
    if (-not $row) {
        Write-Host 'Koi download nahi chal raha - boost karne ke liye kuch nahi.' -ForegroundColor DarkGray
        return 0
    }

    Show-Row $row
    $mbps = [double]$row.speedBps / 1MB
    if ($mbps -ge $ThresholdMbps) {
        Write-Host ("Speed {0:0.00} MB/s >= {1:0.00} MB/s threshold - kick ki zaroorat nahi." -f $mbps, $ThresholdMbps) -ForegroundColor Green
        return 0
    }

    $ranged = Test-RangeSupport $row.url
    if (-not $ranged -and -not $Force) {
        Write-Host ''
        Write-Host 'Host Range support nahi karta (har request 200 + poora file).' -ForegroundColor Yellow
        Write-Host 'Kick par connection byte 0 se shuru hoga aur prefix dobara padha jayega.' -ForegroundColor Yellow
        Write-Host 'Phir bhi karna hai to:  pwsh -File tools\boost-download.ps1 -Force' -ForegroundColor Yellow
        return 2
    }

    Write-Host ("Speed {0:0.00} MB/s < {1:0.00} MB/s - fresh connection maang raha hoon..." -f $mbps, $ThresholdMbps) -ForegroundColor Cyan
    try {
        Invoke-RestMethod -Uri "$base/v1/dl/$($row.id)/kick" -Method Post `
            -ContentType 'application/json' -Body '{}' -TimeoutSec 15 | Out-Null
    } catch {
        Write-Host "Daemon ne kick refuse kiya: $($_.Exception.Message)" -ForegroundColor Red
        return 3
    }

    Start-Sleep -Seconds $SettleSeconds
    $after = (Get-Rows | Where-Object { $_.id -eq $row.id } | Select-Object -First 1)
    if (-not $after) {
        Write-Host 'Row kick ke baad list me nahi mili (finish ho gayi?).' -ForegroundColor DarkGray
        return 0
    }
    Show-Row $after
    $newMbps = [double]$after.speedBps / 1MB
    $delta = $newMbps - $mbps
    $colour = if ($delta -gt 0.2) { 'Green' } elseif ($delta -lt -0.2) { 'Yellow' } else { 'DarkGray' }
    Write-Host ("{0:0.00} MB/s -> {1:0.00} MB/s ({2:+0.00;-0.00;0.00})" -f $mbps, $newMbps, $delta) -ForegroundColor $colour
    if ($diag -and (Test-Path $diag)) {
        Write-Host "Diagnostics: $diag" -ForegroundColor DarkGray
    }
    return 0
}

$code = 0
do {
    $code = Invoke-Check
    if ($WatchSeconds -gt 0 -and $code -eq 0) {
        Start-Sleep -Seconds $WatchSeconds
    }
} while ($WatchSeconds -gt 0 -and $code -eq 0)

exit $code
