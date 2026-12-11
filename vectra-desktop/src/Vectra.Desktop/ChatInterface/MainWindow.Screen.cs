using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using Vectra.Core;
using Vectra.Windows;

namespace Vectra.Desktop;

// The Screens tab: choose what to capture, take screenshots and attach files.
public partial class MainWindow
{
    // One entry in the screen picker: the active application, one monitor, or all monitors.
    private sealed record ScreenChoice(string Label, DisplayContext? Display = null, bool All = false);

    // Fill the screen picker, keeping the current selection when it still exists.
    private void PopulateScreens()
    {
        if (ScreenPicker is null)
            return;
        var previous = (ScreenPicker.SelectedItem as ScreenChoice)?.Label;
        var options = new List<ScreenChoice> { new("Active application"), new("All screens", All: true) };
        options.AddRange(DesktopContext.GetDisplays().Select(x => new ScreenChoice(x.Label, x)));
        ScreenPicker.ItemsSource = options;
        ScreenPicker.SelectedItem = options.FirstOrDefault(x => x.Label == previous) ?? options[0];
    }

    // The picker was opened: monitors may have been plugged in or removed.
    private void RefreshScreens(object sender, EventArgs e) => PopulateScreens();

    // Capture what the picker selects, save the images and show their previews.
    private void CaptureCurrent()
    {
        var current = DesktopContext.Inspect(DesktopContext.GetForegroundWindow());
        var choice = ScreenPicker.SelectedItem as ScreenChoice ?? new("Active application");
        var activeApplication = choice.Display is null && !choice.All;
        if (activeApplication && current is null)
            throw new InvalidOperationException("Focus the target application and use Ctrl+Shift+Space.");

        var captures = TakeCaptures(choice, current);
        focusedText = current is not null && activeApplication ? DesktopContext.TryReadFocusedText(current) : null;
        screenPaths.Clear();
        ScreenPreviews.Children.Clear();
        var folder = Path.Combine(dataRoot, "captures");
        Directory.CreateDirectory(folder);
        foreach (var (label, bytes) in captures)
        {
            var path = Path.Combine(folder, Guid.NewGuid().ToString("N") + ".png");
            File.WriteAllBytes(path, bytes);
            screenPaths.Add(path);
            AddPreview(label, bytes);
        }
        captureTitle = string.Join("; ", captures.Select(x => x.Label));
        ScreenLabel.Text = $"{captures.Count} capture(s) - review before sharing";
        IncludeScreen.IsChecked = true;
        WorkspaceTabs.SelectedItem = ScreenTab;
        AdoptExplorerFolder(current);
    }

    // Take the screenshots for the chosen target.
    private static List<(string Label, byte[] Bytes)> TakeCaptures(ScreenChoice choice, WindowContext? current)
    {
        var captures = new List<(string Label, byte[] Bytes)>();
        if (choice.All)
        {
            foreach (var screen in DesktopContext.GetDisplays())
                captures.Add((screen.Label, DesktopContext.Capture(screen)));
        }
        else if (choice.Display is not null)
        {
            captures.Add((choice.Label, DesktopContext.Capture(choice.Display)));
        }
        else
        {
            captures.Add((current!.ProcessName + " - " + current.Title, DesktopContext.Capture(current)));
        }
        return captures;
    }

    // Show a small preview of one capture; clicking it opens the full image.
    private void AddPreview(string label, byte[] bytes)
    {
        using var stream = new MemoryStream(bytes);
        var bitmap = new BitmapImage();
        bitmap.BeginInit();
        bitmap.CacheOption = BitmapCacheOption.OnLoad;
        bitmap.StreamSource = stream;
        bitmap.EndInit();
        bitmap.Freeze();
        ScreenPreviews.Children.Add(new TextBlock { Text = label, FontSize = 11 });
        var thumbnail = new Image
        {
            Source = bitmap,
            MaxHeight = 160,
            Stretch = Stretch.Uniform,
            Cursor = Cursors.Hand,
            Margin = new Thickness(0, 4, 0, 12),
            ToolTip = "Click to view full capture"
        };
        thumbnail.MouseLeftButtonUp += (_, _) => new Window
        {
            Owner = this,
            Title = label,
            Width = 1000,
            Height = 700,
            Content = new Image { Source = bitmap, Stretch = Stretch.Uniform }
        }.Show();
        ScreenPreviews.Children.Add(thumbnail);
    }

    // If the captured window is a File Explorer folder and no project is open, open that folder.
    private void AdoptExplorerFolder(WindowContext? current)
    {
        var detected = current is null ? null : DesktopContext.TryGetExplorerFolder(current);
        if (busy || workspace is not null || detected is null)
            return;
        try
        {
            // The policy constructor throws for folders that are not allowed as a workspace.
            _ = new WorkspacePolicy(detected);
            if (!IsPrivateFolder(detected))
                SetWorkspace(detected);
        }
        catch
        {
        }
    }

    // Capture button: hide Vectra briefly so it is not in the picture.
    private async void CaptureScreen(object sender, RoutedEventArgs e)
    {
        await Guard(async () =>
        {
            Hide();
            try
            {
                await Task.Delay(350);
                CaptureCurrent();
            }
            finally
            {
                Show();
                Activate();
            }
        });
    }

    // Attach file button: remember up to eight files for the next message.
    private void AttachFile(object sender, RoutedEventArgs e)
    {
        var picker = new Microsoft.Win32.OpenFileDialog { Multiselect = true, Title = "Attach files (contents may be sent to ChatGPT)" };
        if (picker.ShowDialog(this) != true)
            return;
        foreach (var file in picker.FileNames.Take(8))
        {
            if (attachments.Count < 8 && !attachments.Contains(file))
                attachments.Add(file);
        }
        AttachmentLabel.Text = string.Join("\n", attachments.Select(Path.GetFileName));
    }

    // Clear button: forget the captures. The image files stay on disk.
    private void ClearScreens(object sender, RoutedEventArgs e)
    {
        screenPaths.Clear();
        focusedText = null;
        captureTitle = "";
        ScreenPreviews.Children.Clear();
        ScreenLabel.Text = "No capture";
        IncludeScreen.IsChecked = false;
    }

    // Clear all attachments button: forget attached files and captures.
    private void ClearAttachments(object sender, RoutedEventArgs e)
    {
        attachments.Clear();
        ClearScreens(sender, e);
        AttachmentLabel.Text = "";
    }
}
