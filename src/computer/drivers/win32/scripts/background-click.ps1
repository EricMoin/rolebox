if (-not [RoleboxWindowApi]::IsWindow($bgHandle)) { throw 'the requested window does not exist; refresh computer_windows' }
$resolved = [RoleboxBackgroundApi]::ResolvePoint($bgHandle, $bgX, $bgY)
$lParam = [RoleboxBackgroundApi]::MakeLParam($resolved.ClientX, $resolved.ClientY)
if (-not [RoleboxBackgroundApi]::PostMessageW($resolved.Handle, 0x0200, [IntPtr]::Zero, $lParam)) {
  throw 'ROLEBOX_BACKGROUND_UNSUPPORTED: Windows refused PostMessage pointer move to the target window (UIPI or window state)'
}
for ($c = 1; $c -le $bgClicks; $c++) {
  $downMsg = if ($c -eq 2) { $bgDblClkMsg } else { $bgDownMsg }
  if (-not [RoleboxBackgroundApi]::PostMessageW($resolved.Handle, $downMsg, [IntPtr]$bgDownWParam, $lParam)) {
    throw 'ROLEBOX_BACKGROUND_UNSUPPORTED: Windows refused PostMessage mouse down to the target window (UIPI or window state)'
  }
  Start-Sleep -Milliseconds 30
  [RoleboxBackgroundApi]::PostMessageW($resolved.Handle, $bgUpMsg, [IntPtr]::Zero, $lParam) | Out-Null
  if ($c -lt $bgClicks) { Start-Sleep -Milliseconds 40 }
}
