[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [int]$AppPid
)

# Read the visible window placement of the main DSH process before it is closed.
# Exit codes: 0 captured, 1 no window yet, 2 process is gone, 3 Windows API failure.

$ErrorActionPreference = 'Stop'

function Write-Result($value) {
  $value | ConvertTo-Json -Depth 6 -Compress
}

$process = Get-Process -Id $AppPid -ErrorAction SilentlyContinue
if ($null -eq $process -or $process.HasExited) {
  Write-Result ([ordered]@{ ok = $false; reason = 'process-gone' })
  exit 2
}

$handle = $process.MainWindowHandle
if ($handle -eq [IntPtr]::Zero) {
  Write-Result ([ordered]@{ ok = $false; reason = 'no-window' })
  exit 1
}

try {
  if (-not ('DshRestartCenter.WinPlacementApi' -as [type])) {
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

  public static class WinPlacementApi {
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool GetWindowPlacement(IntPtr hWnd, ref WinPlacement lpwndpl);
  }
}
'@ -ErrorAction Stop
  }

  $placement = New-Object 'DshRestartCenter.WinPlacement'
  $placement.length = [uint32][System.Runtime.InteropServices.Marshal]::SizeOf([type]'DshRestartCenter.WinPlacement')
  if (-not [DshRestartCenter.WinPlacementApi]::GetWindowPlacement($handle, [ref]$placement)) {
    $code = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
    Write-Result ([ordered]@{ ok = $false; reason = "get-window-placement-failed:$code" })
    exit 3
  }

  Write-Result ([ordered]@{
    ok = $true
    appPid = $AppPid
    showCmd = [int]$placement.showCmd
    flags = [int]$placement.flags
    normal = [ordered]@{
      left = [int]$placement.rcNormalPosition.Left
      top = [int]$placement.rcNormalPosition.Top
      right = [int]$placement.rcNormalPosition.Right
      bottom = [int]$placement.rcNormalPosition.Bottom
    }
    capturedAt = [DateTime]::UtcNow.ToString('o')
  })
  exit 0
} catch {
  Write-Result ([ordered]@{ ok = $false; reason = $_.Exception.Message })
  exit 3
}
