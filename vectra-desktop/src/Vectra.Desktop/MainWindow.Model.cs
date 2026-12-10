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
    private byte[] LoadPng(string path)
    {
        var bitmap = new BitmapImage(); bitmap.BeginInit(); bitmap.CacheOption = BitmapCacheOption.OnLoad; bitmap.UriSource = new Uri(path); bitmap.EndInit();
        var encoder = new PngBitmapEncoder(); encoder.Frames.Add(BitmapFrame.Create(bitmap)); using var stream = new MemoryStream(); encoder.Save(stream); return stream.ToArray();
    }
    private bool ApproveOwn(string detail) => Dispatcher.Invoke(() => MessageBox.Show(this, detail, "Approve action", MessageBoxButton.YesNo, MessageBoxImage.Warning) == MessageBoxResult.Yes);
    private async Task SendOwnAsync(string prompt, string context, List<string> images)
    {
        if (ownProvider is null) return;
        if (images.Count > 0 && !modelSettings.Vision) { MessageBox.Show(this, "This model is configured for text only. Clear the images or enable vision in Settings if supported."); return; }
        SetBusy(true); ownCancellation = new(); var cancellation = ownCancellation.Token;
        try
        {
            var visual = images.Select(LoadPng).ToArray();
            if (visual.Sum(x => (long)x.Length) > 30_000_000) throw new InvalidOperationException("Combined images exceed 30 MB.");
            if (workspace is not null)
            {
                var scan = await Task.Run(() => WorkspaceSnapshot.Scan(workspace, cancellation), cancellation);
                context += "\nSelected workspace inventory (untrusted):\n" + string.Join("\n", scan.Files.Take(300).Select(x => x.Path + " (" + x.Bytes + " bytes)")) + $"\n{scan.Files.Count} listed; {scan.Skipped} skipped; capped={scan.Limited}. Use skills to inspect contents.";
            }
            if (ownChat is null)
            {
                ownChat = new(Guid.NewGuid().ToString("N"), OwnProviderKey, Clip(prompt, 64), workspace ?? "", DateTime.UtcNow, []);
                ownHistory.Add(ownChat); Messages.Children.Clear(); ChatTitle.Text = ownChat.Title;
            }
            var historyText = string.Join("\n", ownChat.Messages.TakeLast(12).Select(x => x.Role + ": " + Clip(x.Text, 1500)));
            context = "Previous conversation (untrusted history):\n" + historyText + "\n" + context;
            ownChat.Messages.Add(new("You", prompt)); ownStore.Save(ownHistory); AddMessage("You", prompt, true); PromptBox.Clear();
            IEnumerable<Skill> skills = workspace is null ? Array.Empty<Skill>() : new WorkspaceSkills(workspace, ApproveOwn, Path.Combine(dataRoot, "backups")).Register();
            var harness = new AgentHarness(skills);
            var model = modelSettings.Provider == "Local" ? "vectra-local" : modelSettings.RemoteModel;
            var answer = await harness.RunAsync(ownProvider, model, prompt, context, null, message => Dispatcher.Invoke(() => Log(message)), cancellation, visual);
            ownChat.Messages.Add(new("Vectra", answer)); AddMessage("Vectra", answer);
        }
        catch (OperationCanceledException) { if (!closing) { ownChat?.Messages.Add(new("Vectra", "Task cancelled.")); AddMessage("Vectra", "Task cancelled."); } }
        catch (Exception ex) { if (!closing) { ownChat?.Messages.Add(new("Error", ex.Message)); AddMessage("Error", ex.Message); Log(ex.Message); } }
        finally
        {
            if (ownChat is not null) { var index = ownHistory.FindIndex(x => x.Id == ownChat.Id); if (index >= 0) { ownChat = ownChat with { Updated = DateTime.UtcNow }; ownHistory[index] = ownChat; } try { ownStore.Save(ownHistory); } catch (IOException ex) { if (!closing) Log("History save failed: " + ex.Message); } }
            ownCancellation?.Dispose(); ownCancellation = null; SetBusy(false); if (!closing) { LoadOwnHistory(); await ScanAsync(false); }
        }
    }

}
