using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Automation;

namespace Vectra.Windows;

// A window on screen and the process that owns it.
public sealed record WindowContext(nint Handle, int ProcessId, string Title, string ProcessName);

// One monitor: its name, its position and size in pixels, and whether it is the primary display.
public sealed record DisplayContext(string Name, Rectangle Bounds, bool Primary)
{
    // The text shown in the screen picker.
    public string Label => $"{Name} - {Bounds.Width} x {Bounds.Height}" + (Primary ? " (primary)" : "");
}

// Reads what is on the Windows desktop: the active window, the monitors and screenshots.
public static class DesktopContext
{
    // Captures are scaled down so their longest side is at most this many pixels.
    private const double MaxCaptureSide = 1920.0;

    // The most characters read from another application's text.
    private const int MaxFocusedText = 10_000;

    // The window the user is currently working in.
    [DllImport("user32.dll")]
    public static extern nint GetForegroundWindow();

    // Copies a window's title.
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(nint handle, StringBuilder text, int count);

    // Finds the process that owns a window.
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(nint handle, out uint processId);

    // Reads a window's position and size on screen.
    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(nint handle, out NativeRect rectangle);

    // Reads a system measurement; 76 to 79 describe the area covered by all monitors.
    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int index);

    // Calls the callback once for each monitor.
    [DllImport("user32.dll")]
    private static extern bool EnumDisplayMonitors(nint hdc, nint clip, MonitorCallback callback, nint data);

    // Reads one monitor's bounds, flags and device name.
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool GetMonitorInfo(nint monitor, ref MonitorInfo info);

    // The function shape Windows expects for the monitor callback.
    private delegate bool MonitorCallback(nint monitor, nint hdc, ref NativeRect rect, nint data);

    // A rectangle in the layout Windows uses.
    [StructLayout(LayoutKind.Sequential)]
    private struct NativeRect
    {
        public int Left, Top, Right, Bottom;
    }

    // Monitor details in the layout Windows uses.
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct MonitorInfo
    {
        public int Size;
        public NativeRect Monitor, Work;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string Device;
    }

    // Describe a window; returns null for no window or one of Vectra's own windows.
    public static WindowContext? Inspect(nint handle)
    {
        if (handle == 0)
            return null;
        GetWindowThreadProcessId(handle, out var processId);
        if (processId == Environment.ProcessId)
            return null;
        var title = new StringBuilder(1024);
        GetWindowText(handle, title, title.Capacity);
        try
        {
            using var process = Process.GetProcessById((int)processId);
            return new(handle, (int)processId, title.ToString(), process.ProcessName);
        }
        catch (ArgumentException)
        {
            return null;
        }
    }

    // List the monitors, primary first and then left to right, named "Screen 1", "Screen 2", ...
    public static IReadOnlyList<DisplayContext> GetDisplays()
    {
        var displays = new List<DisplayContext>();
        EnumDisplayMonitors(0, 0, (nint monitor, nint hdc, ref NativeRect rect, nint data) =>
        {
            var info = new MonitorInfo { Size = Marshal.SizeOf<MonitorInfo>(), Device = "" };
            if (GetMonitorInfo(monitor, ref info))
            {
                var r = info.Monitor;
                var isPrimary = (info.Flags & 1) != 0;
                displays.Add(new(info.Device, Rectangle.FromLTRB(r.Left, r.Top, r.Right, r.Bottom), isPrimary));
            }
            return true;
        }, 0);
        return displays
            .OrderByDescending(x => x.Primary)
            .ThenBy(x => x.Bounds.X)
            .ThenBy(x => x.Bounds.Y)
            .Select((x, i) => x with { Name = $"Screen {i + 1} ({x.Name})" })
            .ToArray();
    }

    // Take a PNG screenshot of one monitor.
    public static byte[] Capture(DisplayContext display) => CaptureBounds(display.Bounds);

    // Take a PNG screenshot of one window.
    public static byte[] Capture(WindowContext window)
    {
        // Capture visible pixels before Vectra is activated; this is not a protected-window bypass.
        if (!GetWindowRect(window.Handle, out var rect))
            throw new InvalidOperationException("Window is no longer available.");
        var bounds = Rectangle.FromLTRB(rect.Left, rect.Top, rect.Right, rect.Bottom);

        // Keep only the part of the window that is on a monitor.
        var virtualScreen = new Rectangle(GetSystemMetrics(76), GetSystemMetrics(77), GetSystemMetrics(78), GetSystemMetrics(79));
        bounds = Rectangle.Intersect(bounds, virtualScreen);
        return CaptureBounds(bounds);
    }

    // Copy a screen area, shrink it if it is large, and return it as PNG bytes.
    private static byte[] CaptureBounds(Rectangle bounds)
    {
        if (bounds.Width <= 0 || bounds.Height <= 0 || bounds.Width > 10_000 || bounds.Height > 10_000)
            throw new InvalidOperationException("Invalid capture bounds.");
        using var bitmap = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format24bppRgb);
        using (var graphics = Graphics.FromImage(bitmap))
            graphics.CopyFromScreen(bounds.Location, Point.Empty, bounds.Size);
        var scale = Math.Min(1.0, MaxCaptureSide / Math.Max(bounds.Width, bounds.Height));
        var size = new Size(Math.Max(1, (int)(bounds.Width * scale)), Math.Max(1, (int)(bounds.Height * scale)));
        using var resized = new Bitmap(bitmap, size);
        using var stream = new MemoryStream();
        resized.Save(stream, ImageFormat.Png);
        return stream.ToArray();
    }

    // UI Automation can expose selected or unsaved text in compatible applications.
    public static string? TryReadFocusedText(WindowContext window)
    {
        try
        {
            var focused = AutomationElement.FocusedElement;

            // Never read from another process or from a password box.
            if (focused is null || focused.Current.ProcessId != window.ProcessId || focused.Current.IsPassword)
                return null;
            if (focused.TryGetCurrentPattern(TextPattern.Pattern, out var textObject) && textObject is TextPattern textPattern)
            {
                var selection = string.Join("\n", textPattern.GetSelection().Select(range => range.GetText(MaxFocusedText)));
                if (!string.IsNullOrWhiteSpace(selection))
                    return selection[..Math.Min(selection.Length, MaxFocusedText)];
                return textPattern.DocumentRange.GetText(MaxFocusedText);
            }
            if (focused.TryGetCurrentPattern(ValuePattern.Pattern, out var valueObject) && valueObject is ValuePattern valuePattern)
            {
                var value = valuePattern.Current.Value;
                return value[..Math.Min(value.Length, MaxFocusedText)];
            }
        }
        catch (Exception ex) when (ex is ElementNotAvailableException or InvalidOperationException or COMException or UnauthorizedAccessException)
        {
        }
        return null;
    }

    // Explorer exposes the actual folder through Shell automation; title guessing is unnecessary.
    public static string? TryGetExplorerFolder(WindowContext window)
    {
        if (!window.ProcessName.Equals("explorer", StringComparison.OrdinalIgnoreCase))
            return null;
        object? shell = null;
        object? windows = null;
        try
        {
            var type = Type.GetTypeFromProgID("Shell.Application");
            if (type is null)
                return null;
            shell = Activator.CreateInstance(type);
            if (shell is null)
                return null;
            windows = ((dynamic)shell).Windows();
            if (windows is null)
                return null;

            // Find the Explorer window with the same handle and read its folder path.
            foreach (object item in (dynamic)windows)
            {
                try
                {
                    if (Convert.ToInt64(((dynamic)item).HWND) != window.Handle.ToInt64())
                        continue;
                    var path = (string)((dynamic)item).Document.Folder.Self.Path;
                    if (Directory.Exists(path))
                        return path;
                }
                catch (Exception)
                {
                }
                finally
                {
                    if (Marshal.IsComObject(item))
                        Marshal.ReleaseComObject(item);
                }
            }
        }
        catch (Exception)
        {
        }
        finally
        {
            if (windows is not null && Marshal.IsComObject(windows))
                Marshal.ReleaseComObject(windows);
            if (shell is not null && Marshal.IsComObject(shell))
                Marshal.ReleaseComObject(shell);
        }
        return null;
    }
}
