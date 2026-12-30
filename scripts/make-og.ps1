Add-Type -AssemblyName System.Drawing
$W = 1200; $H = 630
$bmp = New-Object System.Drawing.Bitmap $W, $H
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = 'AntiAlias'
$g.TextRenderingHint = 'AntiAliasGridFit'

# Background
$rect = New-Object System.Drawing.Rectangle 0, 0, $W, $H
$bg = New-Object System.Drawing.Drawing2D.LinearGradientBrush $rect, ([System.Drawing.Color]::FromArgb(28,54,22)), ([System.Drawing.Color]::FromArgb(10,20,8)), 90
$g.FillRectangle($bg, $rect)

# Dusk sun
$sun = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(242,180,60))
$g.FillEllipse($sun, 940, 48, 150, 150)

# Lanes
$laneColors = @('#263a1c', '#2c441f', '#263a1c', '#2c441f')
for ($i = 0; $i -lt 4; $i++) {
  $yb = 250 + $i * 80
  $lb = New-Object System.Drawing.SolidBrush ([System.Drawing.ColorTranslator]::FromHtml($laneColors[$i]))
  $g.FillRectangle($lb, 0, $yb, $W, 74)
}

# Sun zone and shade zone
$sunZone = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(115, 230,190,40))
$g.FillRectangle($sunZone, 800, 250, 230, 234)
$shadeZone = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(120, 20,80,60))
$g.FillRectangle($shadeZone, 470, 330, 260, 154)

# Lizard
$green = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(107,214,111))
$dark = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(58,158,70))
$eye = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(16,32,12))
$g.FillPolygon($green, @((New-Object System.Drawing.Point 322,432), (New-Object System.Drawing.Point 225,470), (New-Object System.Drawing.Point 330,454)))
$g.FillEllipse($green, 300, 398, 190, 74)
$g.FillEllipse($green, 452, 372, 84, 62)
$g.FillEllipse($dark, 344, 452, 22, 40)
$g.FillEllipse($dark, 420, 452, 22, 40)
$g.FillEllipse($eye, 500, 386, 14, 14)
for ($i = 0; $i -lt 5; $i++) {
  $x = 344 + $i * 24
  $g.FillPolygon($dark, @((New-Object System.Drawing.Point $x, 398), (New-Object System.Drawing.Point ($x + 10), 372), (New-Object System.Drawing.Point ($x + 20), 398)))
}

# Hazards (rats) in the top lane
$rat = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(160,135,110))
$g.FillEllipse($rat, 120, 268, 70, 34)
$g.FillEllipse($rat, 180, 276, 26, 24)
$g.FillEllipse($rat, 640, 268, 70, 34)
$g.FillEllipse($rat, 700, 276, 26, 24)

# Text
$fontTitle = New-Object System.Drawing.Font('Arial Black', 66, [System.Drawing.FontStyle]::Bold)
$fontSub = New-Object System.Drawing.Font('Arial', 28, [System.Drawing.FontStyle]::Bold)
$white = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(238,244,230))
$amber = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(242,193,78))
$shadow = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(130, 0,0,0))
$g.DrawString('LIZARD RUNNER', $fontTitle, $shadow, 60, 70)
$g.DrawString('LIZARD RUNNER', $fontTitle, $white, 56, 66)
$g.DrawString('Dodge predators. Keep your lizard warm.', $fontSub, $amber, 62, 176)
$g.DrawString('Free in your browser  -  solo and online', $fontSub, $white, 62, 214)

$outFile = Join-Path $PSScriptRoot '..\og-image.jpg'
$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
$params = New-Object System.Drawing.Imaging.EncoderParameters 1
$params.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality, 88L)
$bmp.Save($outFile, $codec, $params)
$g.Dispose()
$bmp.Dispose()
Write-Output "og-image.jpg written: $outFile"
