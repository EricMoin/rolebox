if (-not [RoleboxWindowApi]::IsWindow($bgHandle)) { throw 'the requested window does not exist; refresh computer_windows' }
foreach ($mod in $bgModifiers) {
  if (-not [RoleboxBackgroundApi]::PostMessageW($bgHandle, 0x0100, [IntPtr]$mod, [IntPtr]::Zero)) {
    throw 'ROLEBOX_BACKGROUND_UNSUPPORTED: Windows refused PostMessage key input to the target window (UIPI or window state)'
  }
}
try {
  $downMsg = if ($bgSysKey) { 0x0104 } else { 0x0100 }
  $upMsg = if ($bgSysKey) { 0x0105 } else { 0x0101 }
  if (-not [RoleboxBackgroundApi]::PostMessageW($bgHandle, $downMsg, [IntPtr]$bgVk, [IntPtr]::Zero)) {
    throw 'ROLEBOX_BACKGROUND_UNSUPPORTED: Windows refused PostMessage key input to the target window (UIPI or window state)'
  }
  Start-Sleep -Milliseconds 15
  [RoleboxBackgroundApi]::PostMessageW($bgHandle, $upMsg, [IntPtr]$bgVk, [IntPtr]::Zero) | Out-Null
} finally {
  for ($i = $bgModifiers.Count - 1; $i -ge 0; $i--) {
    [RoleboxBackgroundApi]::PostMessageW($bgHandle, 0x0101, [IntPtr]$bgModifiers[$i], [IntPtr]::Zero) | Out-Null
  }
}
