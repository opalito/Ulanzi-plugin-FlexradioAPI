# Build-Release.ps1
#
# Builds the operator-facing distributable ZIP for a GitHub Release.
# Reads version from com.ec5w.flexradio.ulanziPlugin/manifest.json so the
# version is a single source of truth (bump manifest, rerun build).
#
# Output:
#   release/Ulanzi-plugin-FlexradioAPI-v{version}.zip
#   contains:
#     com.ec5w.flexradio.ulanziPlugin/  (plugin source — drop into Studio's Plugins dir)
#     profiles/                           (bundled device-default profiles)
#     README-INSTALL.txt                  (install instructions)
#
# node_modules IS bundled, deliberately.  Operators drop this straight into
# Studio's Plugins directory and expect it to run — there is no npm step in
# that workflow, and without `ws` (which the Ulanzi SDK imports to reach
# Studio) the plugin dies at startup with ERR_MODULE_NOT_FOUND before it can
# report anything useful.  It is one dependency and about 150 KB.
#
# Excludes: .git, .DS_Store, Thumbs.db
#
# Usage:
#   pwsh scripts/Build-Release.ps1

$ErrorActionPreference = 'Stop'

$scriptDir  = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot   = Split-Path -Parent $scriptDir
$pluginDir  = Join-Path $repoRoot 'com.ec5w.flexradio.ulanziPlugin'
$profileDir = Join-Path $repoRoot 'profiles'
$relDir     = Join-Path $repoRoot 'release'
$stageDir   = Join-Path $relDir   'stage'

# ── Read version from manifest.json ──────────────────────────────────────
$manifest = Get-Content (Join-Path $pluginDir 'manifest.json') -Raw | ConvertFrom-Json
$version  = $manifest.Version
if (-not $version) { throw "Could not read Version from manifest.json" }
$zipName = "Ulanzi-plugin-FlexradioAPI-v$version.zip"
$zipPath = Join-Path $relDir $zipName

"Building $zipName ..."

# ── Prep clean stage directory ──────────────────────────────────────────
if (Test-Path $stageDir) { Remove-Item -Recurse -Force $stageDir }
New-Item -ItemType Directory -Path $stageDir -Force | Out-Null

# ── Make sure the runtime dependency is actually there ──────────────────
# Without this the ZIP builds happily and then dies on the operator's machine,
# which is the worst possible place to find out.
if (-not (Test-Path (Join-Path $pluginDir 'node_modules\ws\package.json'))) {
  "  node_modules missing — running npm install ..."
  Push-Location $pluginDir
  try {
    npm install --omit=dev --no-audit --no-fund | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "npm install failed (exit $LASTEXITCODE)" }
  } finally { Pop-Location }
}

# ── Mirror plugin source into stage, node_modules included ──────────────
$stagePlugin = Join-Path $stageDir 'com.ec5w.flexradio.ulanziPlugin'
robocopy $pluginDir $stagePlugin /E /XD .git /XF .DS_Store Thumbs.db /NFL /NDL /NJH /NJS /NC /NS /NP | Out-Null

# ── Mirror profiles into stage ───────────────────────────────────────────
$stageProfiles = Join-Path $stageDir 'profiles'
robocopy $profileDir $stageProfiles /E /XF .DS_Store Thumbs.db /NFL /NDL /NJH /NJS /NC /NS /NP | Out-Null

# ── Write README-INSTALL.txt with operator-facing instructions ──────────
$installTxt = @"
FlexRadio Ulanzi Studio Plugin — v$version

Talks straight to the radio's SmartSDR TCP/IP API on port 4992.
No AetherSDR, no SmartSDR CAT, no TCI bridge required.


INSTALL
=======

1. Quit Ulanzi Studio fully (system tray -> Quit).

2. Copy the com.ec5w.flexradio.ulanziPlugin folder from this archive into
   Ulanzi Studio's Plugins directory:

   Windows:  %APPDATA%\Ulanzi\UlanziDeck\Plugins\
   macOS:    ~/Library/Application Support/Ulanzi/UlanziDeck/Plugins/

3. Launch Ulanzi Studio.

4. Drag FlexRadio actions onto your device's keys.

5. Leave "Radio IP address" blank in the action settings and the plugin finds
   the radio from its discovery broadcast. Set it explicitly if the radio is
   on another subnet or you have more than one on the LAN.

6. (Optional, D100H operators) Studio -> Profile menu -> Import ->
   profiles/flexradio-d100h-default.ulanziDeckProfile   (VFO on the dial)
   profiles/flexradio-d100h-rit.ulanziDeckProfile       (RIT on the dial)


NOTES
=====

* The plugin connects as a control client, NOT as a GUI client, so it runs
  alongside SmartSDR / AetherSDR / Maestro without kicking anything off.
* RIT is a per-slice offset in Hz. Moving it switches RIT on automatically.


SUPPORT
=======
License:   Apache-2.0
Upstream:  https://github.com/nigelfenton/aethersdr-ulanzi-plugin (TCI version)
"@

Set-Content -Path (Join-Path $stageDir 'README-INSTALL.txt') -Value $installTxt -Encoding utf8

# ── Build the ZIP ────────────────────────────────────────────────────────
if (Test-Path $zipPath) { Remove-Item -Force $zipPath }

# Compress-Archive is built into PS, no extra tooling needed.  -Path with a
# trailing \* zips the *contents* of stage rather than stage itself.
Compress-Archive -Path (Join-Path $stageDir '*') -DestinationPath $zipPath -CompressionLevel Optimal

# ── Clean stage but keep the zip ─────────────────────────────────────────
Remove-Item -Recurse -Force $stageDir

# ── Report ───────────────────────────────────────────────────────────────
$zip = Get-Item $zipPath
"  Wrote: $($zip.FullName)"
"  Size:  $([Math]::Round($zip.Length / 1KB, 1)) KB"

"`nVerify ZIP contents:"
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
try {
  $archive.Entries |
    Sort-Object FullName |
    Select-Object -First 30 |
    ForEach-Object { "  $($_.FullName)" }
  $total = $archive.Entries.Count
  "  ... ($total entries total)"

  # The one thing worth asserting: an operator extracting this must get a
  # plugin that starts.  `ws` missing is a silent build success and a loud
  # runtime failure.
  $hasWs = $archive.Entries | Where-Object { $_.FullName -like '*/node_modules/ws/package.json' }
  if (-not $hasWs) { throw "ZIP is missing node_modules/ws — the plugin would not start once installed" }
  "`n  OK: node_modules/ws bundled, the plugin will start as extracted"
} finally {
  $archive.Dispose()
}

"`nReady for: gh release create v$version $zipPath"
