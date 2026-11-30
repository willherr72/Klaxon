param(
    [Parameter(Mandatory)][int]$HostProcessId,
    [Parameter(Mandatory)][long]$CreatedTicks,
    [Parameter(Mandatory)][string]$Executable,
    [string]$WindowTitle = 'Klaxon',
    [switch]$QuickCapture,
    [string]$TaskLink
)
$ErrorActionPreference = 'Stop'
$process = Get-Process -Id $HostProcessId
$null = $process.Handle
$known = Get-CimInstance Win32_Process -Filter "ProcessId = $HostProcessId"
if ($known.CreationDate.ToUniversalTime().Ticks -ne $CreatedTicks -or
    $process.Path -ne $Executable -or $process.HasExited) {
    throw 'The fixture host process identity changed.'
}

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class OwnerFixtureWindow {
    private delegate bool WindowCallback(IntPtr window, IntPtr parameter);
    [DllImport("user32")] private static extern bool EnumThreadWindows(uint thread, WindowCallback callback, IntPtr parameter);
    [DllImport("user32")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr window, StringBuilder text, int max);
    [DllImport("user32", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder text, int max);
    [DllImport("user32")] public static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32")] public static extern bool IsIconic(IntPtr window);
    [DllImport("user32")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32")] private static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);

    public static bool Owned(IntPtr window, int pid) {
        uint owner;
        return GetWindowThreadProcessId(window, out owner) != 0 && owner == pid;
    }

    public static IntPtr Find(Process process, bool tray, string windowTitle) {
        var matches = new List<IntPtr>();
        foreach (ProcessThread thread in process.Threads) {
            EnumThreadWindows((uint)thread.Id, delegate(IntPtr window, IntPtr unused) {
                if (!Owned(window, process.Id)) return true;
                var text = new StringBuilder(256);
                if (tray) {
                    GetClassName(window, text, text.Capacity);
                    if (text.ToString() == "tray_icon_app") matches.Add(window);
                } else {
                    GetWindowText(window, text, text.Capacity);
                    if (text.ToString() == windowTitle && IsWindowVisible(window)) matches.Add(window);
                }
                return true;
            }, IntPtr.Zero);
        }
        if (matches.Count != 1) throw new InvalidOperationException("Expected one " + (tray ? "tray icon window" : "visible Klaxon window") + " on the fixture process, found " + matches.Count);
        return matches[0];
    }

    public static void Close(IntPtr window, int pid) {
        if (!Owned(window, pid) || !PostMessage(window, 0x0010, IntPtr.Zero, IntPtr.Zero))
            throw new InvalidOperationException("Could not post WM_CLOSE to the fixture window");
    }
}
'@

$window = [OwnerFixtureWindow]::Find($process, $false, $WindowTitle)
[OwnerFixtureWindow]::Close($window, $HostProcessId)

function Wait-WindowVisible([bool]$Expected) {
    $deadline = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($process.HasExited -or ![OwnerFixtureWindow]::Owned($window, $HostProcessId)) {
            throw 'The original planner process or main window closed instead of surviving WM_CLOSE.'
        }
        if ([OwnerFixtureWindow]::IsWindowVisible($window) -eq $Expected) { return }
        Start-Sleep -Milliseconds 50
    } while ($deadline.ElapsedMilliseconds -lt 10000)
    throw "The original planner window did not reach visible=$Expected."
}

Wait-WindowVisible $false
if ($process.WaitForExit(500) -or ![OwnerFixtureWindow]::Owned($window, $HostProcessId) -or [OwnerFixtureWindow]::IsWindowVisible($window)) {
    throw 'The original window did not remain hidden and alive after WM_CLOSE.'
}
$launch = @{ FilePath = $Executable; PassThru = $true; WindowStyle = 'Hidden' }
$arguments = @()
if ($TaskLink) { $arguments += $TaskLink }
if ($QuickCapture) { $arguments += '--quick-capture' }
if ($arguments.Count) { $launch.ArgumentList = $arguments }
$second = Start-Process @launch
try {
    if (!$second.WaitForExit(10000)) { throw 'The second planner process did not exit after activation.' }
    if ($second.ExitCode -ne 0) { throw "Second planner exited with $($second.ExitCode)." }
    Wait-WindowVisible $true
    if ([OwnerFixtureWindow]::IsIconic($window)) { throw 'Restored planner window is minimized.' }
    $tray = [OwnerFixtureWindow]::Find($process, $true, $WindowTitle)
    [ordered]@{
        host = $HostProcessId
        hwnd = $window.ToInt64()
        trayHwnd = $tray.ToInt64()
        second = $second.Id
        exitCode = $second.ExitCode
        foreground = [OwnerFixtureWindow]::GetForegroundWindow() -eq $window
    } | ConvertTo-Json -Compress
} finally {
    if (!$second.HasExited) { $second.Kill(); $second.WaitForExit() }
    $second.Dispose()
    $process.Dispose()
}
