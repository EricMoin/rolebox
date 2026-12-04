if (-not [RoleboxWindowApi]::IsWindow($bgHandle)) { throw 'the requested window does not exist; refresh computer_windows' }
$start = [RoleboxBackgroundApi]::ResolvePoint($bgHandle, $dragFromX, $dragFromY)
$target = $start.Handle
$startLParam = [RoleboxBackgroundApi]::MakeLParam($start.ClientX, $start.ClientY)
if (-not [RoleboxBackgroundApi]::PostMessageW($target, 0x0201, [IntPtr]1, $startLParam)) {
  throw 'ROLEBOX_BACKGROUND_UNSUPPORTED: Windows refused PostMessage drag start to the target window (UIPI or window state)'
}
$lastLParam = $startLParam
try {
  for ($i = 1; $i -le $dragSteps; $i++) {
    Start-Sleep -Milliseconds $dragDelay
    $sx = [int][Math]::Round($dragFromX + ($dragToX - $dragFromX) * $i / $dragSteps)
    $sy = [int][Math]::Round($dragFromY + ($dragToY - $dragFromY) * $i / $dragSteps)
    $pt = New-Object RoleboxPoint
    $pt.X = $sx; $pt.Y = $sy
    [RoleboxBackgroundApi]::ScreenToClient($target, [ref]$pt) | Out-Null
    $lastLParam = [RoleboxBackgroundApi]::MakeLParam($pt.X, $pt.Y)
    [RoleboxBackgroundApi]::PostMessageW($target, 0x0200, [IntPtr]1, $lastLParam) | Out-Null
  }
} finally {
  [RoleboxBackgroundApi]::PostMessageW($target, 0x0202, [IntPtr]::Zero, $lastLParam) | Out-Null
}
