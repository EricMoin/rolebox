Add-Type @'
using System;
using System.Runtime.InteropServices;
[StructLayout(LayoutKind.Sequential)]
public struct RoleboxPoint { public int X; public int Y; }
public struct RoleboxBackgroundTarget { public IntPtr Handle; public int ClientX; public int ClientY; }
public class RoleboxBackgroundApi {
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool PostMessageW(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool ScreenToClient(IntPtr hWnd, ref RoleboxPoint lpPoint);
  [DllImport("user32.dll")] public static extern IntPtr ChildWindowFromPointEx(IntPtr hwndParent, RoleboxPoint pt, uint uFlags);
  public static IntPtr MakeLParam(int lo, int hi) { return unchecked((IntPtr)(uint)(((hi & 0xFFFF) << 16) | (lo & 0xFFFF))); }
  public static IntPtr MakeWheelWParam(int delta) { return unchecked((IntPtr)(uint)((delta & 0xFFFF) << 16)); }
  public static RoleboxBackgroundTarget ResolvePoint(IntPtr root, int screenX, int screenY) {
    IntPtr current = root;
    RoleboxPoint pt = new RoleboxPoint { X = screenX, Y = screenY };
    ScreenToClient(current, ref pt);
    for (int depth = 0; depth < 16; depth++) {
      IntPtr child = ChildWindowFromPointEx(current, pt, 3);
      if (child == IntPtr.Zero || child == current) break;
      current = child;
      pt = new RoleboxPoint { X = screenX, Y = screenY };
      ScreenToClient(current, ref pt);
    }
    return new RoleboxBackgroundTarget { Handle = current, ClientX = pt.X, ClientY = pt.Y };
  }
}
'@
