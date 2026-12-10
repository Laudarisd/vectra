using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Automation;

namespace Vectra.Windows;

public sealed record WindowContext(nint Handle, int ProcessId, string Title, string ProcessName);

public sealed record DisplayContext(string Name, Rectangle Bounds, bool Primary)
{
    public string Label => $"{Name} - {Bounds.Width} x {Bounds.Height}" + (Primary ? " (primary)" : "");
}

public static class DesktopContext
{
    [DllImport("user32.dll")]
    public static extern nint GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(nint handle, StringBuilder text, int count);
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(nint handle, out uint processId);
    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(nint handle, out NativeRect rectangle);
    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int index);

    [StructLayout(LayoutKind.Sequential)]
    private struct NativeRect { public int Left, Top, Right, Bottom; }

    public static WindowContext? Inspect(nint handle)
    {
        if (handle == 0) return null;
        GetWindowThreadProcessId(handle, out var processId);
        if (processId == Environment.ProcessId) return null;
        var title = new StringBuilder(1024);
        GetWindowText(handle, title, title.Capacity);
        try
        {
            using var process = Process.GetProcessById((int)processId);
            return new(handle, (int)processId, title.ToString(), process.ProcessName);
        }
        catch (ArgumentException) { return null; }
    }

    private delegate bool MonitorCallback(nint monitor, nint hdc, ref NativeRect rect, nint data);
    [DllImport("user32.dll")] private static extern bool EnumDisplayMonitors(nint hdc, nint clip, MonitorCallback callback, nint data);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern bool GetMonitorInfo(nint monitor, ref MonitorInfo info);
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct MonitorInfo { public int Size; public NativeRect Monitor, Work; public uint Flags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string Device; }

    public static IReadOnlyList<DisplayContext> GetDisplays()
    {
        var displays = new List<DisplayContext>();
        EnumDisplayMonitors(0, 0, (nint monitor, nint hdc, ref NativeRect rect, nint data) =>
        {
            var info = new MonitorInfo { Size = Marshal.SizeOf<MonitorInfo>(), Device = "" };
            if (GetMonitorInfo(monitor, ref info))
            {
                var r = info.Monitor;
                displays.Add(new(info.Device, Rectangle.FromLTRB(r.Left, r.Top, r.Right, r.Bottom), (info.Flags & 1) != 0));
            }
            return true;
        }, 0);
        return displays.OrderByDescending(x => x.Primary).ThenBy(x => x.Bounds.X).ThenBy(x => x.Bounds.Y).Select((x, i) => x with { Name = $"Screen {i + 1} ({x.Name})" }).ToArray();
    }
    public static byte[] Capture(DisplayContext display) => CaptureBounds(display.Bounds);

    public static byte[] Capture(WindowContext window)
    {
        // Capture visible pixels before Vectra is activated; this is not a protected-window bypass.
        if (!GetWindowRect(window.Handle, out var rect)) throw new InvalidOperationException("Window is no longer available.");
        var bounds = Rectangle.FromLTRB(rect.Left, rect.Top, rect.Right, rect.Bottom);
        var virtualScreen = new Rectangle(GetSystemMetrics(76), GetSystemMetrics(77), GetSystemMetrics(78), GetSystemMetrics(79));
        bounds = Rectangle.Intersect(bounds, virtualScreen);
        return CaptureBounds(bounds);
    }

    private static byte[] CaptureBounds(Rectangle bounds)
    {
        if (bounds.Width <= 0 || bounds.Height <= 0 || bounds.Width > 10_000 || bounds.Height > 10_000)
            throw new InvalidOperationException("Invalid capture bounds.");
        using var bitmap = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format24bppRgb);
        using (var graphics = Graphics.FromImage(bitmap))
            graphics.CopyFromScreen(bounds.Location, Point.Empty, bounds.Size);
        var scale = Math.Min(1.0, 1920.0 / Math.Max(bounds.Width, bounds.Height));
        using var resized = new Bitmap(bitmap, new Size(Math.Max(1, (int)(bounds.Width * scale)), Math.Max(1, (int)(bounds.Height * scale))));
        using var stream = new MemoryStream();
        resized.Save(stream, ImageFormat.Png);
        return stream.ToArray();
    }

    public static string? TryReadFocusedText(WindowContext window)
    {
        // UI Automation can expose selected or unsaved text in compatible applications.
        try
        {
            var focused = AutomationElement.FocusedElement;
            if (focused is null || focused.Current.ProcessId != window.ProcessId || focused.Current.IsPassword) return null;
            if (focused.TryGetCurrentPattern(TextPattern.Pattern, out var textObject) && textObject is TextPattern textPattern)
            {
                var selection = string.Join("\n", textPattern.GetSelection().Select(range => range.GetText(10_000)));
                if (!string.IsNullOrWhiteSpace(selection)) return selection[..Math.Min(selection.Length, 10_000)];
                return textPattern.DocumentRange.GetText(10_000);
            }
            if (focused.TryGetCurrentPattern(ValuePattern.Pattern, out var valueObject) && valueObject is ValuePattern valuePattern)
            {
                var value = valuePattern.Current.Value;
                return value[..Math.Min(value.Length, 10_000)];
            }
        }
        catch (Exception ex) when (ex is ElementNotAvailableException or InvalidOperationException or COMException or UnauthorizedAccessException) { }
        return null;
    }

    public static string? TryGetExplorerFolder(WindowContext window)
    {
        // Explorer exposes the actual folder through Shell automation; title guessing is unnecessary.
        if (!window.ProcessName.Equals("explorer", StringComparison.OrdinalIgnoreCase)) return null;
        object? shell = null;
        object? windows = null;
        try
        {
            var type = Type.GetTypeFromProgID("Shell.Application");
            if (type is null) return null;
            shell = Activator.CreateInstance(type);
            if (shell is null) return null;
            windows = ((dynamic)shell).Windows();
            if (windows is null) return null;
            foreach (object item in (dynamic)windows)
            {
                try
                {
                    if (Convert.ToInt64(((dynamic)item).HWND) != window.Handle.ToInt64()) continue;
                    var path = (string)((dynamic)item).Document.Folder.Self.Path;
                    if (Directory.Exists(path)) return path;
                }
                catch (Exception) { }
                finally { if (Marshal.IsComObject(item)) Marshal.ReleaseComObject(item); }
            }
        }
        catch (Exception) { }
        finally
        {
            if (windows is not null && Marshal.IsComObject(windows)) Marshal.ReleaseComObject(windows);
            if (shell is not null && Marshal.IsComObject(shell)) Marshal.ReleaseComObject(shell);
        }
        return null;
    }
}
