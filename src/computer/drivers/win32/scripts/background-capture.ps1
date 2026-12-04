$beforeGeometry = Get-RoleboxGeometry
$width = $beforeGeometry.bounds.w
$height = $beforeGeometry.bounds.h
$bitmap = New-Object System.Drawing.Bitmap($width, $height)
try {
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  try {
    $hdc = $graphics.GetHdc()
    try {
      $ok = [RoleboxBackgroundApi]::PrintWindow($bgHandle, $hdc, 2)
      if (-not $ok) { $ok = [RoleboxBackgroundApi]::PrintWindow($bgHandle, $hdc, 0) }
      if (-not $ok) { throw 'ROLEBOX_BACKGROUND_UNSUPPORTED: Windows PrintWindow could not capture the requested background window' }
    } finally { $graphics.ReleaseHdc($hdc) }
  } finally { $graphics.Dispose() }
  try {
    $afterGeometry = Get-RoleboxGeometry
    Assert-RoleboxGeometry $beforeGeometry $afterGeometry
  } catch { throw 'screenshot geometry changed; take a fresh screenshot' }
  $bitmap.Save($capturePath, [System.Drawing.Imaging.ImageFormat]::Png)
} finally { $bitmap.Dispose() }
ConvertTo-Json -InputObject $beforeGeometry -Depth 6 -Compress
