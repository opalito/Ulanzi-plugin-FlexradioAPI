# Build-Profiles.ps1
#
# Generates the bundled Ulanzi Studio profiles (.ulanziDeckProfile) for the
# D100H / Dial_Lite from a declarative layout table.
#
# A .ulanziDeckProfile is a ZIP archive with a literal "#Version: 2\n" line
# glued on the front — Studio strips that line before unzipping, so the file is
# NOT a valid ZIP to normal tools.  Inside:
#
#   <profileGuid>.ulanziProfile/
#     manifest.json                     device + page list
#     profile-icon.png                  thumbnail shown in Studio's profile list
#     Profiles/<pageGuid>/
#       manifest.json                   the actual key assignments
#       Files/                          (empty — Studio populates on demand)
#       Images/                         (empty)
#
# Key addresses are "<col>_<row>".  On the D100H the dial sits at 0_2 and the
# seven keys occupy the rest of the 3x3 grid.
#
#   pwsh scripts/Build-Profiles.ps1

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem

$scriptDir  = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot   = Split-Path -Parent $scriptDir
$pluginRoot = Join-Path $repoRoot 'com.ec5w.flexradio.ulanziPlugin'
$outDir     = Join-Path $repoRoot 'profiles'

$PLUGIN_UUID = 'com.ec5w.flexradio.controller'

# Device UUID lifted from the upstream AetherSDR profile — it identifies the
# D100H / KEHWIN Dial_Lite hardware model to Studio, not any particular unit.
$DEVICE = @{ Model = 'Dial'; UUID = '425031523436350D11010E3656037D78' }

# ─── Layouts ─────────────────────────────────────────────────────────────
# Two variants of the same seven keys plus the single dial: one with the dial
# on the VFO (the everyday layout, RIT worked from the ▲▼ keys) and one with
# the dial on RIT (for working split / chasing a drifting DX station).

$LAYOUTS = @(
  @{
    file    = 'flexradio-d100h-default.ulanziDeckProfile'
    name    = 'FlexRadio D100H'
    encoder = @{ key = '0_2'; action = 'vfo'; label = 'VFO Tune' }
    keys    = @(
      @{ key = '0_0'; action = 'mox';       label = 'MOX Toggle' }
      @{ key = '0_1'; action = 'bandUp';    label = 'Band Up' }
      @{ key = '1_0'; action = 'modeCycle'; label = 'Mode Cycle' }
      @{ key = '1_1'; action = 'ritClear';  label = 'RIT Clear' }
      # Sits next to the dial at 0_2 on purpose: the D100H encoder has no
      # screen, so this key is where VFO-vs-RIT and the live offset show up.
      @{ key = '1_2'; action = 'dialMode';  label = 'Dial Mode' }
      @{ key = '2_0'; action = 'tune';      label = 'TUNE (carrier)' }
      @{ key = '2_1'; action = 'bandDown';  label = 'Band Down' }
    )
  }
  @{
    file    = 'flexradio-d100h-rit.ulanziDeckProfile'
    name    = 'FlexRadio D100H (RIT dial)'
    encoder = @{ key = '0_2'; action = 'ritTune'; label = 'RIT Tune' }
    keys    = @(
      @{ key = '0_0'; action = 'mox';        label = 'MOX Toggle' }
      @{ key = '0_1'; action = 'bandUp';     label = 'Band Up' }
      @{ key = '1_0'; action = 'ritToggle';  label = 'RIT Toggle' }
      @{ key = '1_1'; action = 'sliceCycle'; label = 'Slice Cycle' }
      @{ key = '1_2'; action = 'modeCycle';  label = 'Mode Cycle' }
      @{ key = '2_0'; action = 'tune';       label = 'TUNE (carrier)' }
      @{ key = '2_1'; action = 'bandDown';   label = 'Band Down' }
    )
  }
)

# ─── Helpers ─────────────────────────────────────────────────────────────

function New-ActionEntry {
  param([string]$Action, [string]$Label)
  return [ordered]@{
    Action      = "$PLUGIN_UUID.$Action"
    ActionID    = [guid]::NewGuid().ToString()
    ActionParam = @{}
    LinkedTitle = $true
    Name        = $Label
    Plugin      = @{}
    State       = 0
    ViewParam   = @( [ordered]@{ IconRel = '' } )
  }
}

function New-Profile {
  param([hashtable]$Layout)

  $profileGuid = [guid]::NewGuid().ToString()
  $pageGuid    = [guid]::NewGuid().ToString()

  $stage = Join-Path ([IO.Path]::GetTempPath()) ("ulanzi-profile-" + [guid]::NewGuid().ToString('N'))
  $root  = Join-Path $stage "$profileGuid.ulanziProfile"
  $page  = Join-Path $root  "Profiles\$pageGuid"
  New-Item -ItemType Directory -Force -Path (Join-Path $page 'Files')  | Out-Null
  New-Item -ItemType Directory -Force -Path (Join-Path $page 'Images') | Out-Null

  # Thumbnail — reuse the plugin's category tile so the repo carries no extra
  # binary just for this.
  Copy-Item (Join-Path $pluginRoot 'assets\icons\category.png') (Join-Path $root 'profile-icon.png')

  # Outer manifest: which device, which pages.
  $outer = [ordered]@{
    Device  = [ordered]@{ Model = $DEVICE.Model; UUID = $DEVICE.UUID }
    Icon    = 'profile-icon.png'
    Name    = $Layout.name
    Pages   = [ordered]@{ Current = $pageGuid; Pages = @($pageGuid) }
    Version = '2.0'
  }
  [IO.File]::WriteAllText((Join-Path $root 'manifest.json'), ($outer | ConvertTo-Json -Depth 10 -Compress))

  # Inner manifest: one Controllers entry per controller type.
  $encoderActions = [ordered]@{}
  $encoderActions[$Layout.encoder.key] = New-ActionEntry -Action $Layout.encoder.action -Label $Layout.encoder.label

  $keypadActions = [ordered]@{}
  foreach ($k in $Layout.keys) {
    $keypadActions[$k.key] = New-ActionEntry -Action $k.action -Label $k.label
  }

  $inner = [ordered]@{
    Controllers = @(
      [ordered]@{ Actions = $encoderActions; Type = 'Encoder' }
      [ordered]@{ Actions = $keypadActions;  Type = 'Keypad' }
    )
    Icon = ''
    Name = ''
  }
  [IO.File]::WriteAllText((Join-Path $page 'manifest.json'), ($inner | ConvertTo-Json -Depth 10 -Compress))

  # Zip it, then glue the "#Version: 2" line on the front.  The archive has to
  # land OUTSIDE $stage — CreateFromDirectory would otherwise try to add the
  # file it is still writing.
  $zipPath = "$stage.zip"
  [IO.Compression.ZipFile]::CreateFromDirectory($stage, $zipPath, [IO.Compression.CompressionLevel]::Optimal, $false)

  $header = [Text.Encoding]::ASCII.GetBytes("#Version: 2`n")
  $zipBytes = [IO.File]::ReadAllBytes($zipPath)
  $out = New-Object byte[] ($header.Length + $zipBytes.Length)
  [Array]::Copy($header, 0, $out, 0, $header.Length)
  [Array]::Copy($zipBytes, 0, $out, $header.Length, $zipBytes.Length)

  $target = Join-Path $outDir $Layout.file
  [IO.File]::WriteAllBytes($target, $out)
  Remove-Item -Recurse -Force $stage
  Remove-Item -Force $zipPath

  return $target
}

# ─── Main ────────────────────────────────────────────────────────────────
if (-not (Test-Path $outDir)) { New-Item -ItemType Directory -Path $outDir | Out-Null }

foreach ($layout in $LAYOUTS) {
  $path = New-Profile -Layout $layout
  $size = (Get-Item $path).Length
  "  {0,-44} {1,6} bytes  ({2})" -f $layout.file, $size, $layout.name
}

""
"Profiles written to $outDir"
