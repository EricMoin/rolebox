if (-not [RoleboxWindowApi]::IsWindow($bgHandle)) { throw 'the requested window does not exist; refresh computer_windows' }
if ($null -eq $bgX -or $null -eq $bgY) {
  $rect = New-Object RoleboxRect
  if (-not [RoleboxWindowApi]::GetWindowRect($bgHandle, [ref]$rect)) { throw 'the requested window bounds could not be read' }
  $bgX = [int](($rect.Left + $rect.Right) / 2)
  $bgY = [int](($rect.Top + $rect.Bottom) / 2)
}
$resolved = [RoleboxBackgroundApi]::ResolvePoint($bgHandle, $bgX, $bgY)
$wParam = [RoleboxBackgroundApi]::MakeWheelWParam($bgDelta)
$lParam = [RoleboxBackgroundApi]::MakeLParam($bgX, $bgY)
if (-not [RoleboxBackgroundApi]::PostMessageW($resolved.Handle, $bgWheelMsg, $wParam, $lParam)) {
  throw 'ROLEBOX_BACKGROUND_UNSUPPORTED: Windows refused PostMessage wheel event to the target window (UIPI or window state)'
}
