# Generate-Icons.ps1
#
# Programmatic PNG icon generator for the FlexRadio Ulanzi Studio plugin.
# The Ulanzi device LCD renderer strips <text> elements from SVGs, so icons are
# 196x196 PNGs with graphics + text baked into the pixel data — the same
# convention Studio's own marketplace icons use.
#
# Tooling: pure PowerShell + System.Drawing.  No npm, no Node, no external
# dependencies.  Idempotent — rerun it any time.
#
#   pwsh scripts/Generate-Icons.ps1         # PowerShell 7+ (preferred)
#   powershell scripts/Generate-Icons.ps1   # Windows PowerShell 5.1 also fine
#
# Outputs:
#   com.ec5w.flexradio.ulanziPlugin/assets/icons/*.png
#   plus pluginIcon.png + category.png for Studio's picker
#
# Windows-only for now: System.Drawing is GDI+-based.

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$scriptDir  = Split-Path -Parent $MyInvocation.MyCommand.Path
$pluginRoot = Join-Path (Split-Path -Parent $scriptDir) 'com.ec5w.flexradio.ulanziPlugin'
$outAction  = Join-Path $pluginRoot 'assets\icons'

# ─── Palette ─────────────────────────────────────────────────────────────
$PALETTE = @{
  tx     = '#c0394b'   # TX / MOX
  tune   = '#d9853b'   # TUNE carrier / ATU
  rx     = '#1ea672'   # RX-side: mode / slice
  rit    = '#c8971e'   # RIT cluster — its own colour, it's the headline feature
  band   = '#3a78c2'   # band navigation
  gain   = '#9b7fc2'   # AF / RF / mic gain
  spec   = '#00b4d8'   # VFO / spectrum (brand cyan)
  bg     = '#0f0f1a'   # dark backdrop
  fg     = '#ffffff'
}

# ─── Action catalogue ────────────────────────────────────────────────────
# Each: name(filename stem) / label(main text) / color(palette key) / sub(optional secondary)
$ICONS = @(
  @{ name = 'vfo';            label = 'VFO';   color = 'spec' }

  # Dial Mode indicator — two faces of one key, switched at runtime with
  # setStateIcon.  The D100H's encoder has no screen, so this key is the only
  # place the operator can see what the dial is currently tuning.
  @{ name = 'dial-vfo';       label = 'DIAL';  color = 'spec'; sub = 'VFO' }
  @{ name = 'dial-rit';       label = 'DIAL';  color = 'rit';  sub = 'RIT' }

  # RIT cluster
  @{ name = 'rit';            label = 'RIT';   color = 'rit'  }
  @{ name = 'rit-tune';       label = 'RIT';   color = 'rit';  sub = [string][char]0x2194 }  # ↔
  @{ name = 'rit-up';         label = 'RIT';   color = 'rit';  sub = [string][char]0x25B2 }  # ▲
  @{ name = 'rit-down';       label = 'RIT';   color = 'rit';  sub = [string][char]0x25BC }  # ▼
  @{ name = 'rit-clear';      label = 'RIT';   color = 'rit';  sub = 'CLR' }

  @{ name = 'mox';            label = 'MOX';   color = 'tx'   }
  @{ name = 'tune';           label = 'TUNE';  color = 'tune' }
  @{ name = 'atu';            label = 'ATU';   color = 'tune' }
  @{ name = 'mode';           label = 'MODE';  color = 'rx'   }
  @{ name = 'slice';          label = 'SLICE'; color = 'rx'   }
  @{ name = 'band-up';        label = 'BAND';  color = 'band'; sub = [string][char]0x25B2 }
  @{ name = 'band-down';      label = 'BAND';  color = 'band'; sub = [string][char]0x25BC }

  @{ name = 'mode-usb';       label = 'USB';   color = 'rx'   }
  @{ name = 'mode-lsb';       label = 'LSB';   color = 'rx'   }
  @{ name = 'mode-cw';        label = 'CW';    color = 'rx'   }
  @{ name = 'mode-digu';      label = 'DIGU';  color = 'rx'   }

  @{ name = 'af-gain-up';     label = 'AF';    color = 'gain'; sub = [string][char]0x25B2 }
  @{ name = 'af-gain-down';   label = 'AF';    color = 'gain'; sub = [string][char]0x25BC }
  @{ name = 'rf-gain-up';     label = 'RF';    color = 'gain'; sub = [string][char]0x25B2 }
  @{ name = 'rf-gain-down';   label = 'RF';    color = 'gain'; sub = [string][char]0x25BC }
  @{ name = 'mic-gain-up';    label = 'MIC';   color = 'gain'; sub = [string][char]0x25B2 }
  @{ name = 'mic-gain-down';  label = 'MIC';   color = 'gain'; sub = [string][char]0x25BC }
)

# ─── Rendering helpers ───────────────────────────────────────────────────

# Pick a font point-size that fills the tile without overflowing horizontally.
# Empirical values tuned against 196x196 with Arial Bold — conservative enough
# to avoid auto-wrap even for wide glyphs (M, W).
function Get-LabelSize {
  param([string]$Text)
  switch ($Text.Length) {
    1 { 120 }
    2 {  90 }
    3 {  62 }
    4 {  48 }
    5 {  40 }
    default { 32 }
  }
}

# Standard centered StringFormat with auto-wrap DISABLED.  Anything that
# overflows the rect just gets clipped — a much better failure mode than
# unexpected line-wrapping into "MO" / "X".
function New-CenterFormat {
  $sf = New-Object System.Drawing.StringFormat
  $sf.Alignment     = [System.Drawing.StringAlignment]::Center
  $sf.LineAlignment = [System.Drawing.StringAlignment]::Center
  $sf.FormatFlags   = [System.Drawing.StringFormatFlags]::NoWrap
  return $sf
}

function New-RoundedRectPath {
  param([int]$x, [int]$y, [int]$w, [int]$h, [int]$radius)
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $radius * 2
  $path.AddArc($x,           $y,           $d, $d, 180, 90)
  $path.AddArc($x + $w - $d, $y,           $d, $d, 270, 90)
  $path.AddArc($x + $w - $d, $y + $h - $d, $d, $d,   0, 90)
  $path.AddArc($x,           $y + $h - $d, $d, $d,  90, 90)
  $path.CloseFigure()
  return $path
}

function New-HQGraphics {
  param([System.Drawing.Bitmap]$Bitmap)
  $g = [System.Drawing.Graphics]::FromImage($Bitmap)
  $g.SmoothingMode      = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.InterpolationMode  = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode    = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.TextRenderingHint  = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
  return $g
}

# ─── Action icon renderer ────────────────────────────────────────────────
function Render-ActionIcon {
  param([hashtable]$Icon)

  $size   = 196
  $radius = 28
  $bgHex  = $PALETTE[$Icon.color]
  if (-not $bgHex) { $bgHex = $PALETTE.bg }
  $bg = [System.Drawing.ColorTranslator]::FromHtml($bgHex)
  $fg = [System.Drawing.ColorTranslator]::FromHtml($PALETTE.fg)

  $bmp = New-Object System.Drawing.Bitmap($size, $size)
  $g   = New-HQGraphics -Bitmap $bmp

  $path = New-RoundedRectPath -x 0 -y 0 -w $size -h $size -radius $radius
  $brush = New-Object System.Drawing.SolidBrush($bg)
  $g.FillPath($brush, $path)
  $brush.Dispose()
  $path.Dispose()

  $labelSize = Get-LabelSize -Text $Icon.label
  $font = New-Object System.Drawing.Font('Arial', $labelSize, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
  $sf = New-CenterFormat
  $textBrush = New-Object System.Drawing.SolidBrush($fg)

  if ($Icon.ContainsKey('sub')) {
    $labelRect = New-Object System.Drawing.RectangleF(0, 8, $size, 116)
    $g.DrawString($Icon.label, $font, $textBrush, $labelRect, $sf)

    # Multi-character sub-labels (e.g. "CLR") need a smaller face than a single
    # arrow glyph or they run into the tile edge.
    $subPx = if ($Icon.sub.Length -gt 1) { 40 } else { 48 }
    $subFont = New-Object System.Drawing.Font('Arial', $subPx, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
    $subRect = New-Object System.Drawing.RectangleF(0, 124, $size, 60)
    $g.DrawString($Icon.sub, $subFont, $textBrush, $subRect, $sf)
    $subFont.Dispose()
  } else {
    $labelRect = New-Object System.Drawing.RectangleF(0, 0, $size, $size)
    $g.DrawString($Icon.label, $font, $textBrush, $labelRect, $sf)
  }

  $font.Dispose()
  $textBrush.Dispose()
  $g.Dispose()
  return $bmp
}

# ─── Plugin + category icons ─────────────────────────────────────────────
function Render-PluginIcon {
  $size = 196
  $bg     = [System.Drawing.ColorTranslator]::FromHtml($PALETTE.bg)
  $accent = [System.Drawing.ColorTranslator]::FromHtml($PALETTE.spec)
  $fg     = [System.Drawing.ColorTranslator]::FromHtml($PALETTE.fg)

  $bmp = New-Object System.Drawing.Bitmap($size, $size)
  $g   = New-HQGraphics -Bitmap $bmp
  $path = New-RoundedRectPath -x 0 -y 0 -w $size -h $size -radius 28
  $bgBrush = New-Object System.Drawing.SolidBrush($bg)
  $g.FillPath($bgBrush, $path)
  $bgBrush.Dispose()
  $path.Dispose()

  $pen = New-Object System.Drawing.Pen($accent, 6)
  $g.DrawEllipse($pen, 60, 50, 76, 76)
  $pen.Dispose()
  $accentBrush = New-Object System.Drawing.SolidBrush($accent)
  $g.FillEllipse($accentBrush, 84, 74, 28, 28)

  $sf = New-CenterFormat
  $font = New-Object System.Drawing.Font('Arial', 24, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
  $whiteBrush = New-Object System.Drawing.SolidBrush($fg)
  $textRect = New-Object System.Drawing.RectangleF(0, 150, $size, 36)
  $g.DrawString('FlexRadio', $font, $whiteBrush, $textRect, $sf)
  $font.Dispose()
  $whiteBrush.Dispose()
  $accentBrush.Dispose()
  $g.Dispose()
  return $bmp
}

function Render-CategoryIcon {
  $size = 196
  $bg     = [System.Drawing.ColorTranslator]::FromHtml($PALETTE.bg)
  $accent = [System.Drawing.ColorTranslator]::FromHtml($PALETTE.spec)
  $bmp = New-Object System.Drawing.Bitmap($size, $size)
  $g   = New-HQGraphics -Bitmap $bmp
  $path = New-RoundedRectPath -x 0 -y 0 -w $size -h $size -radius 28
  $bgBrush = New-Object System.Drawing.SolidBrush($bg)
  $g.FillPath($bgBrush, $path)
  $bgBrush.Dispose()
  $path.Dispose()
  $sf = New-CenterFormat
  $font = New-Object System.Drawing.Font('Arial', 56, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
  $accentBrush = New-Object System.Drawing.SolidBrush($accent)
  $textRect = New-Object System.Drawing.RectangleF(0, 0, $size, $size)
  $g.DrawString('FLEX', $font, $accentBrush, $textRect, $sf)
  $font.Dispose()
  $accentBrush.Dispose()
  $g.Dispose()
  return $bmp
}

# ─── Main ────────────────────────────────────────────────────────────────
if (-not (Test-Path $outAction)) { New-Item -ItemType Directory -Path $outAction | Out-Null }

"Action icons (196x196 PNG):"
foreach ($icon in $ICONS) {
  $bmp = Render-ActionIcon -Icon $icon
  $out = Join-Path $outAction "$($icon.name).png"
  $bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  $sub = if ($icon.ContainsKey('sub')) { " $($icon.sub)" } else { "" }
  "  {0,-18} {1,-6} {2}{3}" -f $icon.name, $icon.color, $icon.label, $sub
}

$pluginBmp = Render-PluginIcon
$pluginBmp.Save((Join-Path $outAction 'pluginIcon.png'), [System.Drawing.Imaging.ImageFormat]::Png)
$pluginBmp.Dispose()
$catBmp = Render-CategoryIcon
$catBmp.Save((Join-Path $outAction 'category.png'), [System.Drawing.Imaging.ImageFormat]::Png)
$catBmp.Dispose()

""
"Generated $($ICONS.Count + 2) PNGs in $outAction"
