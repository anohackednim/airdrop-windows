# AirDrop Minimal Windows Helper: Mouse Drag Detector + Fullscreen & Foreground App Detector
# Runs silently in background; emits newline-delimited JSON on stdout and exits on 'quit' / EOF.

$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Diagnostics;
using System.Runtime.InteropServices;

public static class AeroWin32 {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    public struct MONITORINFO {
        public int cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public uint dwFlags;
    }

    [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern IntPtr GetDesktopWindow();
    [DllImport("user32.dll")] public static extern IntPtr GetShellWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int max);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr hWnd, uint dwFlags);
    [DllImport("user32.dll")] public static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFO lpmi);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);

    public static void EnablePerMonitorDpi() {
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch {}
    }

    public static bool IsLeftButtonDown() {
        return (GetAsyncKeyState(0x01) & 0x8000) != 0;
    }

    public static bool IsFullscreen() {
        IntPtr hwnd = GetForegroundWindow();
        if (hwnd == IntPtr.Zero || hwnd == GetDesktopWindow() || hwnd == GetShellWindow()) return false;
        var cls = new StringBuilder(64);
        GetClassName(hwnd, cls, 64);
        string c = cls.ToString();
        if (c == "Progman" || c == "WorkerW" || c == "Shell_TrayWnd") return false;
        RECT r;
        if (!GetWindowRect(hwnd, out r)) return false;
        IntPtr mon = MonitorFromWindow(hwnd, 2);
        var mi = new MONITORINFO();
        mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
        if (!GetMonitorInfo(mon, ref mi)) return false;
        return r.Left <= mi.rcMonitor.Left && r.Top <= mi.rcMonitor.Top && r.Right >= mi.rcMonitor.Right && r.Bottom >= mi.rcMonitor.Bottom;
    }

    public static string ForegroundProcessName() {
        try {
            IntPtr hwnd = GetForegroundWindow();
            if (hwnd == IntPtr.Zero) return "";
            uint pid;
            GetWindowThreadProcessId(hwnd, out pid);
            if (pid == 0) return "";
            return Process.GetProcessById((int)pid).ProcessName;
        } catch { return ""; }
    }
}
"@

[AeroWin32]::EnablePerMonitorDpi()

# Non-blocking stdin reader for clean shutdown
$cmdQueue = [System.Collections.Concurrent.ConcurrentQueue[string]]::new()
$readerRunspace = [runspacefactory]::CreateRunspace()
$readerRunspace.Open()
$psReader = [powershell]::Create()
$psReader.Runspace = $readerRunspace
$null = $psReader.AddScript({
    param($q)
    while ($true) {
        $line = [Console]::In.ReadLine()
        if ($null -eq $line) { $q.Enqueue('quit'); break }
        $q.Enqueue($line.Trim())
    }
}).AddArgument($cmdQueue)
$null = $psReader.BeginInvoke()

$lastDrag = $false
$lastFs = $null
$lastApp = ''
$lastWinPoll = [DateTime]::MinValue

[Console]::Out.WriteLine('{"type":"ready"}')
[Console]::Out.Flush()

while ($true) {
    $cmd = ''
    while ($cmdQueue.TryDequeue([ref]$cmd)) {
        if ($cmd -eq 'quit') { exit 0 }
    }

    # Fast mouse left-button state for top-right corner drag-and-drop detection (~35ms)
    $down = [AeroWin32]::IsLeftButtonDown()
    if ($down -ne $lastDrag) {
        $lastDrag = $down
        $dOut = if ($down) { '{"type":"drag","down":true}' } else { '{"type":"drag","down":false}' }
        [Console]::Out.WriteLine($dOut)
        [Console]::Out.Flush()
    }

    # Poll fullscreen & foreground app every 800ms (for Smart Clipboard Shield & fullscreen respect)
    $now = [DateTime]::UtcNow
    if (($now - $lastWinPoll).TotalMilliseconds -ge 800) {
        $lastWinPoll = $now
        try {
            $fs = [AeroWin32]::IsFullscreen()
            $fg = [AeroWin32]::ForegroundProcessName()
            if ($fs -ne $lastFs -or $fg -ne $lastApp) {
                $lastFs = $fs
                $lastApp = $fg
                $out = @{ type = 'win'; fullscreen = $fs; app = $fg } | ConvertTo-Json -Compress
                [Console]::Out.WriteLine($out)
                [Console]::Out.Flush()
            }
        } catch {}
    }

    Start-Sleep -Milliseconds 35
}
