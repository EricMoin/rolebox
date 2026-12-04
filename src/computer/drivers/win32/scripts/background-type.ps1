if (-not [RoleboxWindowApi]::IsWindow($bgHandle)) { throw 'the requested window does not exist; refresh computer_windows' }
foreach ($ch in $bgText.ToCharArray()) {
  $code = [int]$ch
  if ($code -eq 13) { continue }
  if ($code -eq 10) {
    if (-not [RoleboxBackgroundApi]::PostMessageW($bgHandle, 0x0100, [IntPtr]0x0D, [IntPtr]::Zero)) {
      throw 'ROLEBOX_BACKGROUND_UNSUPPORTED: Windows refused PostMessage key input to the target window (UIPI or window state)'
    }
    [RoleboxBackgroundApi]::PostMessageW($bgHandle, 0x0101, [IntPtr]0x0D, [IntPtr]::Zero) | Out-Null
  } elseif ($code -eq 9) {
    if (-not [RoleboxBackgroundApi]::PostMessageW($bgHandle, 0x0100, [IntPtr]0x09, [IntPtr]::Zero)) {
      throw 'ROLEBOX_BACKGROUND_UNSUPPORTED: Windows refused PostMessage key input to the target window (UIPI or window state)'
    }
    [RoleboxBackgroundApi]::PostMessageW($bgHandle, 0x0101, [IntPtr]0x09, [IntPtr]::Zero) | Out-Null
  } else {
    if (-not [RoleboxBackgroundApi]::PostMessageW($bgHandle, 0x0102, [IntPtr]$code, [IntPtr]::Zero)) {
      throw 'ROLEBOX_BACKGROUND_UNSUPPORTED: Windows refused PostMessage character input to the target window (UIPI or window state)'
    }
  }
  Start-Sleep -Milliseconds 5
}
