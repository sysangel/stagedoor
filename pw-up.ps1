<#
.SYNOPSIS
  Starts, checks or re-signs the shared Playwright Chrome browsers listed in profiles.json.

.DESCRIPTION
  Each profile gets one long-lived headless Chrome on a fixed 127.0.0.1 debugging port. One
  gateway process (pw-gateway.mjs) serves every profile at
  http://localhost:<port + mcpPortOffset>/mcp. It starts a profile's Playwright MCP server on
  the first tool call, stops it when idle, and lets one MCP session use a profile at a time.
  Sessions start no Playwright processes of their own.

  -Register points the user-scope Claude Code registration of each named profile at the gateway.
  -SignIn reopens one profile as a visible window for a manual sign-in; -Restart puts it back.
  -Stop closes the named browsers; with "all" it also stops the gateway and its servers.
  -Quiet prints nothing.

  Settings are read from ~/.stagedoor/profiles.json (or $env:STAGEDOOR_HOME, or -MapPath).

  This script only ever touches chrome.exe processes whose --user-data-dir is exactly one of
  the mapped profile folders. The everyday Chrome is never touched.

.EXAMPLE
  pwsh ./pw-up.ps1 all
  pwsh ./pw-up.ps1 work
  pwsh ./pw-up.ps1 -Status
  pwsh ./pw-up.ps1 work -SignIn
  pwsh ./pw-up.ps1 work -SignIn https://portal.example.com
  pwsh ./pw-up.ps1 work -Restart
  pwsh ./pw-up.ps1 all -Register
  pwsh ./pw-up.ps1 all -Stop
#>
[CmdletBinding()]
param(
    [Parameter(Position = 0)][string]$Name,
    [Parameter(Position = 1)][string]$Url,
    [switch]$SignIn,
    [switch]$Restart,
    [switch]$Status,
    [switch]$Register,
    [switch]$Stop,
    [switch]$Quiet,
    [string]$MapPath
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
# -Quiet prints nothing, so a session-start hook adds no text to the session.
if ($Quiet) { function Write-Host { }; $WarningPreference = 'SilentlyContinue' }

if (-not $MapPath) {
    $stageHome = if ($env:STAGEDOOR_HOME) { $env:STAGEDOOR_HOME } else { Join-Path $HOME '.stagedoor' }
    $MapPath = Join-Path $stageHome 'profiles.json'
    if (-not (Test-Path -LiteralPath $MapPath)) {
        New-Item -ItemType Directory -Force -Path $stageHome | Out-Null
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'profiles.example.json') -Destination $MapPath
        Write-Host "Created $MapPath from profiles.example.json."
    }
}
$MapPath = (Resolve-Path -LiteralPath $MapPath).Path
$map = Get-Content -Raw -LiteralPath $MapPath | ConvertFrom-Json
$chrome = $map.chrome
$root = [IO.Path]::GetFullPath(($map.profilesRoot -replace '^~', $HOME)).TrimEnd('\')
$self = ($PSCommandPath -replace '\\', '/')

function Get-ProfileDir($p) { Join-Path $root $p.name }

function Get-DataDir([string]$cmd) {
    $m = [regex]::Match($cmd, '--user-data-dir=(?:"([^"]+)"|(\S+))')
    if (-not $m.Success) { return $null }
    $d = if ($m.Groups[1].Success) { $m.Groups[1].Value } else { $m.Groups[2].Value }
    try { return [IO.Path]::GetFullPath($d.Trim()).TrimEnd('\') } catch { return $d }
}

# Main Chrome browser processes running on exactly this profile folder (child processes carry --type=).
function Get-ProfileChrome($p) {
    $dir = (Get-ProfileDir $p).TrimEnd('\')
    $procs = Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" |
        Where-Object { $_.CommandLine -and $_.CommandLine -notmatch '\s--type=' }
    foreach ($proc in $procs) {
        $d = Get-DataDir $proc.CommandLine
        if (-not $d -or $d -ine $dir) { continue }
        $m = [regex]::Match($proc.CommandLine, '--remote-debugging-port=(\d+)')
        [pscustomobject]@{
            Pid      = [int]$proc.ProcessId
            Port     = if ($m.Success) { [int]$m.Groups[1].Value } else { $null }
            Headless = [bool]($proc.CommandLine -match '\s--headless')
            Pipe     = [bool]($proc.CommandLine -match '--remote-debugging-pipe')
            NoExt    = [bool]($proc.CommandLine -match '--disable-extensions(\s|$)')
        }
    }
}

function Get-CdpVersion([int]$port) {
    try { return Invoke-RestMethod -Uri "http://127.0.0.1:$port/json/version" -TimeoutSec 2 } catch { return $null }
}

function Get-CdpTabs([int]$port) {
    try { $r = Invoke-RestMethod -Uri "http://127.0.0.1:$port/json/list" -TimeoutSec 2 } catch { return @() }
    return @($r | ForEach-Object { $_ } | Where-Object { $_.type -eq 'page' })
}

function Get-PortOwner([int]$port) {
    $c = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($c) { return [int]$c.OwningProcess } else { return $null }
}

function Wait-Port([int]$port, [int]$seconds) {
    $deadline = (Get-Date).AddSeconds($seconds)
    while ((Get-Date) -lt $deadline) {
        if (Get-CdpVersion $port) { return $true }
        Start-Sleep -Milliseconds 500
    }
    return $false
}

# Asks Chrome to shut down cleanly over CDP so cookies get written to disk.
function Close-ViaCdp([int]$port) {
    $v = Get-CdpVersion $port
    if (-not $v) { return $false }
    $ws = [System.Net.WebSockets.ClientWebSocket]::new()
    try {
        $cts = [Threading.CancellationTokenSource]::new(5000)
        $ws.ConnectAsync([Uri]$v.webSocketDebuggerUrl, $cts.Token).GetAwaiter().GetResult()
        $bytes = [Text.Encoding]::UTF8.GetBytes('{"id":1,"method":"Browser.close"}')
        $seg = [ArraySegment[byte]]::new($bytes)
        $ws.SendAsync($seg, [System.Net.WebSockets.WebSocketMessageType]::Text, $true, $cts.Token).GetAwaiter().GetResult()
        return $true
    } catch { return $false } finally { $ws.Dispose() }
}

function Wait-Exit([int]$procId, [int]$seconds) {
    $deadline = (Get-Date).AddSeconds($seconds)
    while ((Get-Date) -lt $deadline) {
        if (-not (Get-Process -Id $procId -ErrorAction SilentlyContinue)) { return $true }
        Start-Sleep -Milliseconds 300
    }
    return $false
}

function Stop-ProfileChrome($p, $procs) {
    foreach ($c in @($procs)) {
        $graceful = $false
        if ($c.Port -and $c.Port -eq $p.port) { $graceful = Close-ViaCdp $c.Port }
        if ($graceful -and (Wait-Exit $c.Pid 10)) { Write-Host "  closed Chrome $($c.Pid) on '$($p.name)'"; continue }
        & taskkill.exe /PID $c.Pid /T /F 2>&1 | Out-Null
        [void](Wait-Exit $c.Pid 10)
        Write-Host "  killed Chrome $($c.Pid) on '$($p.name)'"
    }
    if (@($procs).Count) { Start-Sleep -Seconds 1 }
}

function Start-ProfileChrome($p, [bool]$visible, [string]$startUrl, [bool]$minimized) {
    $dir = Get-ProfileDir $p
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $argv = @(
        "--user-data-dir=`"$dir`"",
        "--remote-debugging-port=$($p.port)",
        '--remote-debugging-address=127.0.0.1',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding'
    )
    if (-not $visible) { $argv = @('--headless=new') + $argv }
    # Extensions are off unless the profile says "extensions": true (same in every launch mode).
    $ext = ($p.PSObject.Properties.Name -contains 'extensions') -and [bool]$p.extensions
    if (-not $ext) { $argv += '--disable-extensions' }
    if (-not $startUrl) { $startUrl = 'about:blank' }
    $argv += "`"$startUrl`""
    $sp = @{ FilePath = $chrome; ArgumentList = $argv; PassThru = $true }
    if ($visible -and $minimized) { $sp.WindowStyle = 'Minimized' }
    $proc = Start-Process @sp
    if (Wait-Port $p.port 30) {
        Write-Host "  started Chrome $($proc.Id) on '$($p.name)' port $($p.port) ($(if ($visible) {'visible'} else {'headless'}))"
        return $true
    }
    Write-Warning "Chrome for '$($p.name)' did not answer on port $($p.port) within 30 seconds."
    return $false
}

# ---- Shared Playwright MCP server (one per profile, HTTP) ----

$mcpOffset = if ($map.PSObject.Properties.Name -contains 'mcpPortOffset') { [int]$map.mcpPortOffset } else { 100 }
$mcpInternalOffset = if ($map.PSObject.Properties.Name -contains 'mcpInternalOffset') { [int]$map.mcpInternalOffset } else { 200 }
$mcpHome = Join-Path $root '_mcp'

# Public port: the gateway (busy check) listens here and sessions connect here.
function Get-McpPort($p) { [int]$p.port + $mcpOffset }
# Internal port: the profile's real Playwright MCP server, reached only through the gateway.
function Get-McpInternalPort($p) { [int]$p.port + $mcpInternalOffset }

# The server only answers requests addressed to "localhost", so the URL must not use 127.0.0.1.
function Get-McpUrl($p) { "http://localhost:$(Get-McpPort $p)/mcp" }

# Installs the pinned MCP package once into profilesRoot/_mcp and returns its cli.js.
function Get-McpCli {
    if ($map.mcpPackage -notmatch '^(.+)@([^@]+)$') { throw "mcpPackage in profiles.json needs a pinned version, for example @playwright/mcp@0.0.83." }
    $pkgName = $Matches[1]; $want = $Matches[2]
    $pkgDir = Join-Path $mcpHome (Join-Path 'node_modules' $pkgName)
    $pj = Join-Path $pkgDir 'package.json'
    $have = if (Test-Path -LiteralPath $pj) { (Get-Content -Raw -LiteralPath $pj | ConvertFrom-Json).version } else { $null }
    if ($have -ne $want) {
        Write-Host "  installing $($map.mcpPackage) into $mcpHome"
        New-Item -ItemType Directory -Force -Path $mcpHome | Out-Null
        & npm install --prefix $mcpHome --no-audit --no-fund --loglevel=error $map.mcpPackage | Out-Null
        if ($LASTEXITCODE) { throw "npm install of $($map.mcpPackage) failed." }
    }
    return (Join-Path $pkgDir 'cli.js')
}

# Who listens on a port, and whether it is this profile's Playwright MCP server.
function Get-McpOnPort($p, [int]$port) {
    $owner = Get-PortOwner $port
    if (-not $owner) { return $null }
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$owner"
    $mine = $proc -and $proc.CommandLine -and ($proc.CommandLine -match [regex]::Escape("--cdp-endpoint http://127.0.0.1:$($p.port) "))
    [pscustomobject]@{ Pid = $owner; Mine = [bool]$mine; Name = if ($proc) { $proc.Name } else { '?' } }
}

function Get-ProfileMcp($p) { Get-McpOnPort $p (Get-McpInternalPort $p) }

function Get-Gateway {
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
        Where-Object { $_.CommandLine -and $_.CommandLine -match 'pw-gateway\.mjs' -and $_.CommandLine -match [regex]::Escape($MapPath) } |
        Select-Object -First 1
}

function Get-GatewayStatus($p) {
    try { return Invoke-RestMethod -Uri "http://127.0.0.1:$(Get-McpPort $p)/status" -TimeoutSec 2 } catch { return $null }
}

# One gateway process serves every profile's public port and enforces the busy check.
function Start-Gateway {
    [void](Get-McpCli)   # the gateway starts servers from this install
    if (Get-Gateway) { return }
    $gw = Join-Path $PSScriptRoot 'pw-gateway.mjs'
    New-Item -ItemType Directory -Force -Path $mcpHome | Out-Null
    $log = Join-Path $mcpHome 'gateway.log'
    $line = "node `"$gw`" `"$MapPath`" > `"$log`" 2>&1"
    Start-Process -FilePath $env:ComSpec -ArgumentList "/d /c `"$line`"" -WindowStyle Hidden | Out-Null
    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $deadline) {
        $g = Get-Gateway
        if ($g -and (Get-NetTCPConnection -OwningProcess $g.ProcessId -State Listen -ErrorAction SilentlyContinue)) {
            Write-Host "  started the MCP gateway (pid $($g.ProcessId)); log $log"
            return
        }
        Start-Sleep -Milliseconds 400
    }
    Write-Warning "The MCP gateway did not start listening within 15 seconds. See $log"
}

# Warns when something else holds the port this profile's server needs.
function Start-ProfileMcp($p) {
    $mp = Get-McpInternalPort $p
    $cur = Get-ProfileMcp $p
    if ($cur -and -not $cur.Mine) { Write-Warning "MCP port $mp for '$($p.name)' is taken by $($cur.Name) (pid $($cur.Pid)). Change mcpInternalOffset in profiles.json." }
    # Nothing is started here. The gateway starts this profile's server the first time a session
    # calls a tool on it, and stops it after serverIdleMinutes without a call.
}

# Points the user-scope Claude registration at the shared server. Open sessions pick it up after a restart.
function Invoke-Register($p) {
    if (-not (Get-Command claude -ErrorAction SilentlyContinue)) { Write-Warning "claude CLI not found. Run: claude mcp add --transport http -s user $($p.server) $(Get-McpUrl $p)"; return }
    & claude mcp remove $p.server -s user 2>&1 | Out-Null
    & claude mcp add --transport http -s user $p.server (Get-McpUrl $p) | Out-Null
    if ($LASTEXITCODE) { Write-Warning "Could not register $($p.server). Run: claude mcp add --transport http -s user $($p.server) $(Get-McpUrl $p)" }
    else { Write-Host "  registered $($p.server) at $(Get-McpUrl $p)" }
}

# Stops the gateway for this map and every Playwright server it started.
function Stop-Gateway {
    $g = Get-Gateway
    if ($g) { Stop-Process -Id $g.ProcessId -Force -Confirm:$false; Write-Host "  stopped the MCP gateway (pid $($g.ProcessId))" }
    foreach ($p in $map.profiles) {
        $s = Get-ProfileMcp $p
        if ($s -and $s.Mine) { Stop-Process -Id $s.Pid -Force -Confirm:$false; Write-Host "  stopped the MCP server for '$($p.name)' (pid $($s.Pid))" }
    }
    Get-ChildItem -LiteralPath $mcpHome -Filter 'server-*.pid' -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
}

function Invoke-Up($p) {
    Invoke-UpChrome $p
    Start-ProfileMcp $p   # always, so the registered endpoint answers even while Chrome is being fixed
}

function Invoke-UpChrome($p) {
    $procs = @(Get-ProfileChrome $p)
    $v = Get-CdpVersion $p.port
    if ($v) {
        $owner = Get-PortOwner $p.port
        if ($procs | Where-Object { $_.Port -eq $p.port -and $_.Pid -eq $owner }) {
            Write-Host "'$($p.name)' is already up on port $($p.port) (Chrome $owner)."
            return
        }
        Write-Warning "Port $($p.port) for '$($p.name)' is answering but it is not this profile's Chrome (owner pid $owner). Fix the port in profiles.json."
        return
    }
    $owner = Get-PortOwner $p.port
    if ($owner -and -not ($procs | Where-Object { $_.Pid -eq $owner })) {
        $n = (Get-Process -Id $owner -ErrorAction SilentlyContinue).ProcessName
        Write-Warning "Port $($p.port) for '$($p.name)' is taken by $n (pid $owner). Pick another port in profiles.json."
        return
    }
    # A Chrome on the right port that is still starting gets a moment before it counts as stale.
    if ($procs | Where-Object { $_.Port -eq $p.port }) {
        if (Wait-Port $p.port 10) { Write-Host "'$($p.name)' is up on port $($p.port)."; return }
    }
    # A visible window without a debugging port is probably a person's sign-in window. Leave it.
    $manual = @($procs | Where-Object { -not $_.Headless -and -not $_.Pipe -and -not $_.Port })
    if ($manual.Count) {
        Write-Warning "A visible Chrome without a debugging port (pid $($manual[0].Pid)) holds the '$($p.name)' profile. Close that window, or run: pwsh $self $($p.name) -Restart"
        return
    }
    if ($procs.Count) {
        Write-Host "Closing the stale private Chrome on '$($p.name)' (it has no shared debugging port)."
        Stop-ProfileChrome $p $procs
    }
    [void](Start-ProfileChrome $p $false $null $true)  # always headless; only -SignIn opens a window
}

function Invoke-SignIn($p, [string]$signUrl) {
    if (-not $signUrl) { $signUrl = $p.url }
    Write-Host "Reopening '$($p.name)' as a visible window on port $($p.port) for a manual sign-in."
    Stop-ProfileChrome $p @(Get-ProfileChrome $p)
    if (-not (Start-ProfileChrome $p $true $signUrl $false)) { exit 1 }
    Start-ProfileMcp $p
    Write-Host ''
    Write-Host "A Chrome window is open on the '$($p.name)' profile at $signUrl."
    Write-Host 'Sign in by hand (password, MFA code or phone approval). Sessions can keep working in it meanwhile.'
    Write-Host 'When you are done, put it back in headless mode with:'
    Write-Host "  pwsh $self $($p.name) -Restart"
}

function Invoke-Restart($p) {
    Write-Host "Restarting '$($p.name)' headless on port $($p.port)."
    Stop-ProfileChrome $p @(Get-ProfileChrome $p)
    [void](Start-ProfileChrome $p $false $null $true)  # always headless; only -SignIn opens a window
    Start-ProfileMcp $p
}

function Show-Status {
    $rows = foreach ($p in $map.profiles) {
        $procs = @(Get-ProfileChrome $p)
        $up = [bool](Get-CdpVersion $p.port)
        $mine = $procs | Where-Object { $_.Port -eq $p.port } | Select-Object -First 1
        $running = if ($mine) { if ($mine.Headless) { 'headless' } else { 'visible' } } else { '-' }
        $note = ''
        $stale = @($procs | Where-Object { $_.Port -ne $p.port })
        if ($stale.Count) { $note = "stale Chrome without the shared port: pid $(($stale.Pid) -join ',')" }
        $gs = Get-GatewayStatus $p
        $wantExt = ($p.PSObject.Properties.Name -contains 'extensions') -and [bool]$p.extensions
        if ($mine -and ($mine.NoExt -eq $wantExt)) { $note = (@($note, "extensions flag differs from profiles.json; -Restart to apply") | Where-Object { $_ }) -join '; ' }
        [pscustomobject]@{
            Profile = $p.name
            Port    = $p.port
            State   = if ($up) { 'up' } else { 'down' }
            Mode    = $p.mode
            Running = $running
            Pid     = if ($mine) { $mine.Pid } else { '-' }
            Tabs    = if ($up) { @(Get-CdpTabs $p.port).Count } else { '-' }
            Ext     = if ($mine) { if ($mine.NoExt) { 'off' } else { 'on' } } else { '-' }
            Mcp     = $(if (-not $gs) { "$(Get-McpPort $p) no gateway" } else { "$(Get-McpPort $p) $($gs.server)" })
            Busy    = $(if (-not $gs) { '-' } elseif ($gs.busy) { "$($gs.holder) idle $($gs.idleSeconds)s" } else { 'free' })
            Server  = $p.server
            Note    = $note
        }
    }
    $rows | Format-Table -AutoSize | Out-String -Width 220 | Write-Host
}

if ($Status) { Show-Status; return }

if (-not $Name) {
    Write-Host "Usage: pwsh $self <name|all> [-SignIn [url]] [-Restart] [-Register] [-Stop] | -Status"
    Write-Host "Profiles: )', ')"
    exit 2
}
if ($Name -eq 'all') {
    if ($SignIn -or $Restart) { Write-Error '-SignIn and -Restart take one profile name, not all.'; exit 2 }
    if (-not @($map.profiles).Count -and -not $Stop) { Write-Host 'No profiles yet. Add one with pw-new.ps1.'; exit 0 }
    $targets = @($map.profiles)
} else {
    $targets = @($map.profiles | Where-Object { $_.name -eq $Name })
    if (-not $targets.Count) { Write-Error "No profile named '$Name'. Profiles: )', ')"; exit 1 }
}

if ($Stop) {
    foreach ($p in $targets) { Stop-ProfileChrome $p @(Get-ProfileChrome $p) }
    if ($Name -eq 'all') { Stop-Gateway }
    return
}

foreach ($p in $targets) {
    if ($SignIn) { Invoke-SignIn $p $Url }
    elseif ($Restart) { Invoke-Restart $p }
    elseif ($Register) { Start-ProfileMcp $p; Invoke-Register $p }
    else { Invoke-Up $p }
}
Start-Gateway
