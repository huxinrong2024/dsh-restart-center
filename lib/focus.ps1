[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [int]$AppPid,
  [string]$PlacementFile = '',
  [string]$LogFile = ''
)

# Exit codes:
#   0  activated (best effort)
#   1  process is alive but the window is not ready / activation failed
#   2  the process is gone

# Optional diagnostics: the watchdog passes its own focus.log path. Logging must
# never be allowed to change the exit code or stop the foreground attempt.
function Write-FocusLog([string]$message) {
  if (-not $LogFile) { return }
  try {
    $stamp = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
    Add-Content -LiteralPath $LogFile -Value ("[{0}] [pid {1}] {2}" -f $stamp, $AppPid, $message) -Encoding UTF8 -ErrorAction Stop
  } catch {
  }
}

$process = Get-Process -Id $AppPid -ErrorAction SilentlyContinue
if ($null -eq $process -or $process.HasExited) {
  Write-FocusLog 'process is gone'
  exit 2
}

$typeReady = $false
try {
  if (-not ('DshRestartCenter.WinFocus' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

namespace DshRestartCenter {
  [StructLayout(LayoutKind.Sequential)]
  public struct WinPoint {
    public int X;
    public int Y;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct WinRect {
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct WinPlacement {
    public uint length;
    public uint flags;
    public uint showCmd;
    public WinPoint ptMinPosition;
    public WinPoint ptMaxPosition;
    public WinRect rcNormalPosition;
  }

  public static class WinFocus {
    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowTextLength(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern IntPtr GetWindow(IntPtr hWnd, uint command);

    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr hWnd, out WinRect rect);

    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    public static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetWindowPlacement(IntPtr hWnd, ref WinPlacement lpwndpl);

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);

    [DllImport("kernel32.dll")]
    public static extern uint GetCurrentThreadId();

    [DllImport("user32.dll")]
    public static extern bool BringWindowToTop(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern void SwitchToThisWindow(IntPtr hWnd, bool altTab);

    // SetForegroundWindow may be refused for a background helper because of
    // the foreground lock. Join the current foreground thread's input queue
    // briefly, then use SetForegroundWindow plus the Alt+Tab-style fallback.
    public static bool ForceForeground(IntPtr hWnd) {
      uint currentThread = GetCurrentThreadId();
      IntPtr foreground = GetForegroundWindow();
      uint foregroundPid;
      uint foregroundThread = GetWindowThreadProcessId(foreground, out foregroundPid);
      bool attached = false;
      try {
        if (foregroundThread != 0 && foregroundThread != currentThread) {
          attached = AttachThreadInput(currentThread, foregroundThread, true);
        }
        BringWindowToTop(hWnd);
        bool ok = SetForegroundWindow(hWnd);
        if (!ok) {
          SwitchToThisWindow(hWnd, true);
          ok = GetForegroundWindow() == hWnd;
        }
        return ok;
      } finally {
        if (attached) AttachThreadInput(currentThread, foregroundThread, false);
      }
    }

    // Process.MainWindowHandle can stay zero while the Electron window is
    // still being created or has just changed visibility. Enumerate visible
    // top-level, unowned windows of the process and pick the best candidate.
    public static IntPtr FindMainWindow(int processId) {
      IntPtr best = IntPtr.Zero;
      long bestScore = -1;
      EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
        uint pid;
        GetWindowThreadProcessId(hWnd, out pid);
        if (pid != (uint)processId) return true;
        if (!IsWindowVisible(hWnd)) return true;
        if (GetWindow(hWnd, 4) != IntPtr.Zero) return true;
        WinRect rect;
        if (!GetWindowRect(hWnd, out rect)) return true;
        int width = rect.Right - rect.Left;
        int height = rect.Bottom - rect.Top;
        if (width < 120 || height < 80) return true;
        long score = (long)width * height;
        if (GetWindowTextLength(hWnd) > 0) score += 1000000000L;
        if (score > bestScore) {
          bestScore = score;
          best = hWnd;
        }
        return true;
      }, IntPtr.Zero);
      return best;
    }
  }
}
'@ -ErrorAction Stop
  }
  $typeReady = $true
} catch {
  Write-FocusLog ("Win32 helper unavailable: " + $_.Exception.Message)
}

$handle = [IntPtr]::Zero
$windowSource = 'none'
if ($typeReady) {
  try {
    $handle = [DshRestartCenter.WinFocus]::FindMainWindow($AppPid)
    if ($handle -ne [IntPtr]::Zero) { $windowSource = 'enumerated' }
  } catch {
    Write-FocusLog ("FindMainWindow failed: " + $_.Exception.Message)
  }
}
if ($handle -eq [IntPtr]::Zero) {
  try {
    $candidate = $process.MainWindowHandle
    if ($candidate -ne [IntPtr]::Zero) {
      $handle = $candidate
      $windowSource = 'process'
    }
  } catch {
  }
}
if ($handle -eq [IntPtr]::Zero) {
  Write-FocusLog 'process is alive but no visible main window exists yet'
  exit 1
}

# Put the new window back where the old one was before asking Windows to
# activate it. A minimized window comes back in its normal (restored) size so
# that a restart does not leave the fresh window hidden or tiny. A maximized
# window keeps its maximized state.
$placementApplied = $false
if ($typeReady -and $PlacementFile -and (Test-Path -LiteralPath $PlacementFile)) {
  try {
    $saved = Get-Content -LiteralPath $PlacementFile -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
    $normal = $saved.normal
    if ($null -eq $normal) {
      $normal = $saved.rcNormalPosition
    }
    if ($null -ne $normal) {
      $showCmd = 1
      if ([int]$saved.showCmd -eq 3) { $showCmd = 3 }

      $placement = New-Object 'DshRestartCenter.WinPlacement'
      $placement.length = [uint32][System.Runtime.InteropServices.Marshal]::SizeOf([type]'DshRestartCenter.WinPlacement')
      $placement.showCmd = [uint32]$showCmd
      # rcNormalPosition is a nested struct: assigning its fields through the
      # property chain edits a copy in PowerShell, so build the rect first and
      # then assign the whole value.
      $normalRect = New-Object 'DshRestartCenter.WinRect'
      $normalRect.Left = [int]$normal.left
      $normalRect.Top = [int]$normal.top
      $normalRect.Right = [int]$normal.right
      $normalRect.Bottom = [int]$normal.bottom
      $placement.rcNormalPosition = $normalRect
      if ([DshRestartCenter.WinFocus]::SetWindowPlacement($handle, [ref]$placement)) {
        $placementApplied = $true
        [void][DshRestartCenter.WinFocus]::ShowWindowAsync($handle, $showCmd)
      } else {
        Write-FocusLog ("SetWindowPlacement failed (Win32 {0})" -f [System.Runtime.InteropServices.Marshal]::GetLastWin32Error())
      }
    }
  } catch {
    Write-FocusLog ("placement failed: " + $_.Exception.Message)
  }
}

$activated = $false
$appActivated = $false
$switcherActivated = $false
$foreground = $false
try {
  $wsh = New-Object -ComObject WScript.Shell
  if ($wsh.AppActivate($process.Id)) {
    $appActivated = $true
    $activated = $true
  }
} catch {
}

try {
  $shell = New-Object -ComObject Shell.Application
  $shell.WindowSwitcherActivate($process.Id)
  $switcherActivated = $true
  $activated = $true
} catch {
}

if ($typeReady) {
  try {
    if ([DshRestartCenter.WinFocus]::IsIconic($handle)) {
      [void][DshRestartCenter.WinFocus]::ShowWindowAsync($handle, 9)
    }
    if ([DshRestartCenter.WinFocus]::SetForegroundWindow($handle)) {
      $foreground = $true
      $activated = $true
    }
    if (-not $activated -and [DshRestartCenter.WinFocus]::ForceForeground($handle)) {
      $foreground = $true
      $activated = $true
    }
  } catch {
  }
}

Write-FocusLog ("handle=0x{0:x8} source={1} placement={2} appActivate={3} switcher={4} foreground={5} activated={6}" -f $handle.ToInt64(), $windowSource, $placementApplied, $appActivated, $switcherActivated, $foreground, $activated)
if ($activated) { exit 0 }
exit 1
