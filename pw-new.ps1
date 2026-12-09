<#
.SYNOPSIS
  Adds a new shared Playwright browser profile (one signed-in identity or site).

.DESCRIPTION
  Picks the next free port, creates the empty profile folder, adds the entry to profiles.json,
  opens the browser visibly so the owner can sign in, starts the profile's shared Playwright MCP
  server, and registers it with Claude as the user-scope HTTP server playwright_<name>.

.EXAMPLE
  pwsh ./pw-new.ps1 work -Purpose "Work admin portals" -Url https://portal.example.com
  pwsh ./pw-new.ps1 docs -Purpose "Public docs, no sign-in" -Url https://example.com -NoSignIn
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true, Position = 0)][string]$Name,
    [Parameter(Mandatory = $true)][string]$Purpose,
    [string]$Url = 'about:blank',
    [ValidateSet('headless')][string]$Mode = 'headless',
    [switch]$NoSignIn,
    [string]$MapPath
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (-not $MapPath) {
    $stageHome = if ($env:STAGEDOOR_HOME) { $env:STAGEDOOR_HOME } else { Join-Path $HOME '.stagedoor' }
    $MapPath = Join-Path $stageHome 'profiles.json'
    if (-not (Test-Path -LiteralPath $MapPath)) {
        New-Item -ItemType Directory -Force -Path $stageHome | Out-Null
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'profiles.example.json') -Destination $MapPath
        Write-Host "Created $MapPath from profiles.example.json."
    }
}
$map = Get-Content -Raw -LiteralPath $MapPath | ConvertFrom-Json
$root = [IO.Path]::GetFullPath(($map.profilesRoot -replace '^~', $HOME)).TrimEnd('\')
$upScript = (Join-Path $PSScriptRoot 'pw-up.ps1') -replace '\\', '/'

if ($Name -cnotmatch '^[a-z0-9][a-z0-9-]*$') { Write-Error "Use a short lowercase name (letters, digits, hyphens), for example 'acme'."; exit 1 }
if (@($map.profiles | ForEach-Object { $_.name }) -contains $Name) { Write-Error "Profile '$Name' is already in profiles.json."; exit 1 }
$dir = Join-Path $root $Name
if (Test-Path -LiteralPath $dir) { Write-Error "Folder $dir already exists. Pick another name or add it to profiles.json by hand."; exit 1 }

$server = 'playwright_' + ($Name -replace '-', '_')
$used = @($map.profiles | ForEach-Object { $_.port })
$basePort = if ($map.PSObject.Properties.Name -contains 'basePort') { [int]$map.basePort } else { 9331 }
$port = if ($used.Count) { [int]($used | Measure-Object -Maximum).Maximum + 1 } else { $basePort }
while ($used -contains $port -or (Get-NetTCPConnection -LocalPort $port -ErrorAction SilentlyContinue)) { $port++ }

# 1. Empty profile folder.
New-Item -ItemType Directory -Path $dir | Out-Null
Write-Host "Created $dir"

# 2. Map entry.
$entry = [pscustomobject][ordered]@{
    name       = $Name
    port       = $port
    mode       = $Mode
    extensions = $false
    purpose    = $Purpose
    url        = $Url
    server     = $server
}
$map.profiles = @($map.profiles) + $entry
[IO.File]::WriteAllText($MapPath, (($map | ConvertTo-Json -Depth 5) -replace "`r`n", "`n") + "`n", [Text.UTF8Encoding]::new($false))
Write-Host "Added '$Name' on port $port to $MapPath"

# 3. Open it visibly for the first sign-in, or start it headless when no sign-in is needed.
if ($NoSignIn) { & pwsh -NoProfile -File $upScript $Name -MapPath $MapPath }
else { & pwsh -NoProfile -File $upScript $Name -SignIn $Url -MapPath $MapPath }

# 4. Register the shared MCP server (HTTP) with Claude.
& pwsh -NoProfile -File $upScript $Name -Register -MapPath $MapPath

Write-Host ''
Write-Host 'Next steps:'
if ($NoSignIn) {
    Write-Host "  1. Restart your Claude Code sessions so they see the new $server server."
} else {
    Write-Host "  1. Sign in to the window that just opened (profile '$Name', port $port)."
    Write-Host "  2. Then run: pwsh $upScript $Name -Restart"
    Write-Host "  3. Restart your Claude Code sessions so they see the new $server server."
}
