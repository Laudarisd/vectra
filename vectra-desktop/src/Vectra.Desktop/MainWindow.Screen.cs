using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using Vectra.Codex;
using Vectra.Core;
using Vectra.Windows;

namespace Vectra.Desktop;

public partial class MainWindow
{
    private void PopulateScreens()
    {
        if (ScreenPicker is null) return;
        var previous = (ScreenPicker.SelectedItem as ScreenChoice)?.Label;
        var options = new List<ScreenChoice> { new("Active application"), new("All screens", All: true) };
        options.AddRange(DesktopContext.GetDisplays().Select(x => new ScreenChoice(x.Label, x)));
        ScreenPicker.ItemsSource = options; ScreenPicker.SelectedItem = options.FirstOrDefault(x => x.Label == previous) ?? options[0];
    }
    private void RefreshScreens(object sender, EventArgs e) => PopulateScreens();
    private void CaptureCurrent()
    {
        var current = DesktopContext.Inspect(DesktopContext.GetForegroundWindow());
        if (current is not null) lastExternal = current;
        var choice = ScreenPicker.SelectedItem as ScreenChoice ?? new("Active application");
        if (choice.Display is null && !choice.All && current is null) throw new InvalidOperationException("Focus the target application and use Ctrl+Shift+Space.");
        var captures = new List<(string Label, byte[] Bytes)>();
        if (choice.All) foreach (var screen in DesktopContext.GetDisplays()) captures.Add((screen.Label, DesktopContext.Capture(screen)));
        else if (choice.Display is not null) captures.Add((choice.Label, DesktopContext.Capture(choice.Display)));
        else captures.Add((current!.ProcessName + " - " + current.Title, DesktopContext.Capture(current)));
        focusedText = current is not null && choice.Display is null && !choice.All ? DesktopContext.TryReadFocusedText(current) : null;
        screenPaths.Clear(); ScreenPreviews.Children.Clear();
        var folder = Path.Combine(dataRoot, "captures"); Directory.CreateDirectory(folder);
        foreach (var (label, bytes) in captures)
        {
            var path = Path.Combine(folder, Guid.NewGuid().ToString("N") + ".png"); File.WriteAllBytes(path, bytes); screenPaths.Add(path);
            using var stream = new MemoryStream(bytes); var bitmap = new BitmapImage(); bitmap.BeginInit(); bitmap.CacheOption = BitmapCacheOption.OnLoad; bitmap.StreamSource = stream; bitmap.EndInit(); bitmap.Freeze();
            ScreenPreviews.Children.Add(new TextBlock { Text = label, FontSize = 11 });
            var thumbnail = new Image { Source = bitmap, MaxHeight = 160, Stretch = Stretch.Uniform, Cursor = Cursors.Hand, Margin = new Thickness(0, 4, 0, 12), ToolTip = "Click to view full capture" };
            thumbnail.MouseLeftButtonUp += (_, _) => new Window { Owner = this, Title = label, Width = 1000, Height = 700, Content = new Image { Source = bitmap, Stretch = Stretch.Uniform } }.Show();
            ScreenPreviews.Children.Add(thumbnail);
        }
        captureTitle = string.Join("; ", captures.Select(x => x.Label));
        ScreenLabel.Text = $"{captures.Count} capture(s) - review before sharing"; IncludeScreen.IsChecked = true; WorkspaceTabs.SelectedItem = ScreenTab;
        var detected = current is null ? null : DesktopContext.TryGetExplorerFolder(current);
        if (!busy && workspace is null && detected is not null) try { _ = new WorkspacePolicy(detected); if (!IsPrivateFolder(detected)) SetWorkspace(detected); } catch { }
    }

    private async void CaptureScreen(object sender, RoutedEventArgs e)
    {
        await Guard(async () => { Hide(); try { await Task.Delay(350); CaptureCurrent(); } finally { Show(); Activate(); } });
    }
    private void AttachFile(object sender, RoutedEventArgs e)
    {
        var picker = new Microsoft.Win32.OpenFileDialog { Multiselect = true, Title = "Attach files (contents may be sent to ChatGPT)" };
        if (picker.ShowDialog(this) != true) return;
        foreach (var file in picker.FileNames.Take(8)) if (attachments.Count < 8 && !attachments.Contains(file)) attachments.Add(file);
        AttachmentLabel.Text = string.Join("\n", attachments.Select(Path.GetFileName));
    }
    private void ClearScreens(object sender, RoutedEventArgs e) { screenPaths.Clear(); focusedText = null; captureTitle = ""; ScreenPreviews.Children.Clear(); ScreenLabel.Text = "No capture"; IncludeScreen.IsChecked = false; }
    private void ClearAttachments(object sender, RoutedEventArgs e) { attachments.Clear(); ClearScreens(sender, e); AttachmentLabel.Text = ""; }

}
