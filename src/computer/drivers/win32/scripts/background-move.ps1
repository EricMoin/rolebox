if (-not [RoleboxWindowApi]::IsWindow($bgHandle)) { throw 'the requested window does not exist; refresh computer_windows' }
$resolved = [RoleboxBackgroundApi]::ResolvePoint($bgHandle, $bgX, $bgY)
$lParam = [RoleboxBackgroundApi]::MakeLParam($resolved.ClientX, $resolved.ClientY)
if (-not [RoleboxBackgroundApi]::PostMessageW($resolved.Handle, 0x0200, [IntPtr]::Zero, $lParam)) {
  throw 'ROLEBOX_BACKGROUND_UNSUPPORTED: Windows refused PostMessage pointer move to the target window (UIPI or window state)'
}
