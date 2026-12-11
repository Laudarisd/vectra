using System.IO;
using System.Windows;
using System.Windows.Media.Imaging;
using Vectra.Core;

namespace Vectra.Desktop;

// Chatting with a local or remote model through Vectra's own agent loop.
public partial class MainWindow
{
    // Load any supported image file and convert it to PNG bytes.
    private static byte[] LoadPng(string path)
    {
        var bitmap = new BitmapImage();
        bitmap.BeginInit();
        bitmap.CacheOption = BitmapCacheOption.OnLoad;
        bitmap.UriSource = new Uri(path);
        bitmap.EndInit();
        var encoder = new PngBitmapEncoder();
        encoder.Frames.Add(BitmapFrame.Create(bitmap));
        using var stream = new MemoryStream();
        encoder.Save(stream);
        return stream.ToArray();
    }

    // Ask the user to allow a file write or command requested by the model.
    private bool ApproveOwn(string detail)
    {
        return Dispatcher.Invoke(() => MessageBox.Show(this, detail, "Approve action", MessageBoxButton.YesNo, MessageBoxImage.Warning) == MessageBoxResult.Yes);
    }

    // Send one prompt to the local/remote model and show its answer.
    private async Task SendOwnAsync(string prompt, string context, List<string> images)
    {
        if (ownProvider is null)
            return;
        if (images.Count > 0 && !modelSettings.Vision)
        {
            MessageBox.Show(this, "This model is configured for text only. Clear the images or enable vision in Settings if supported.");
            return;
        }
        SetBusy(true);
        ownCancellation = new();
        var cancellation = ownCancellation.Token;
        try
        {
            var visual = images.Select(LoadPng).ToArray();
            if (visual.Sum(x => (long)x.Length) > 30_000_000)
                throw new InvalidOperationException("Combined images exceed 30 MB.");
            if (workspace is not null)
                context += await DescribeWorkspaceAsync(workspace, cancellation);
            ownChat ??= StartOwnChat(prompt);

            // Give the model the last 12 messages, each cut to 1,500 characters.
            var historyText = string.Join("\n", ownChat.Messages.TakeLast(12).Select(x => x.Role + ": " + Truncate(x.Text, 1500)));
            context = "Previous conversation (untrusted history):\n" + historyText + "\n" + context;
            ownChat.Messages.Add(new("You", prompt));
            ownStore.Save(ownHistory);
            AddMessage("You", prompt, true);
            PromptBox.Clear();

            // File and command tools are offered only when a workspace is open.
            IEnumerable<Skill> skills = workspace is null
                ? Array.Empty<Skill>()
                : new WorkspaceSkills(workspace, ApproveOwn, Path.Combine(dataRoot, "backups")).Register();
            var harness = new AgentHarness(skills);
            var model = modelSettings.Provider == "Local" ? LocalModelRuntime.ModelAlias : modelSettings.RemoteModel;
            var answer = await harness.RunAsync(ownProvider, model, prompt, context, null, message => Dispatcher.Invoke(() => Log(message)), cancellation, visual);
            ownChat.Messages.Add(new("Vectra", answer));
            AddMessage("Vectra", answer);
        }
        catch (OperationCanceledException)
        {
            if (!closing)
            {
                ownChat?.Messages.Add(new("Vectra", "Task cancelled."));
                AddMessage("Vectra", "Task cancelled.");
            }
        }
        catch (Exception ex)
        {
            if (!closing)
            {
                ownChat?.Messages.Add(new("Error", ex.Message));
                AddMessage("Error", ex.Message);
                Log(ex.Message);
            }
        }
        finally
        {
            SaveOwnChat();
            ownCancellation?.Dispose();
            ownCancellation = null;
            SetBusy(false);
            if (!closing)
            {
                LoadOwnHistory();
                await ScanAsync(false);
            }
        }
    }

    // List the workspace files (names and sizes only) for the model's context.
    private static async Task<string> DescribeWorkspaceAsync(string folder, CancellationToken cancellation)
    {
        var scan = await Task.Run(() => WorkspaceSnapshot.Scan(folder, cancellation), cancellation);
        var names = scan.Files.Take(300).Select(x => x.Path + " (" + x.Bytes + " bytes)");
        return "\nSelected workspace inventory (untrusted):\n" + string.Join("\n", names)
            + $"\n{scan.Files.Count} listed; {scan.Skipped} skipped; capped={scan.Limited}. Use skills to inspect contents.";
    }

    // Create a new saved conversation titled with the start of the prompt.
    private SavedConversation StartOwnChat(string prompt)
    {
        var chat = new SavedConversation(Guid.NewGuid().ToString("N"), OwnProviderKey, Truncate(prompt, 64), workspace ?? "", DateTime.UtcNow, []);
        ownHistory.Add(chat);
        Messages.Children.Clear();
        ChatTitle.Text = chat.Title;
        return chat;
    }

    // Stamp the open conversation with the current time and write all chats to disk.
    private void SaveOwnChat()
    {
        if (ownChat is null)
            return;
        var index = ownHistory.FindIndex(x => x.Id == ownChat.Id);
        if (index >= 0)
        {
            ownChat = ownChat with { Updated = DateTime.UtcNow };
            ownHistory[index] = ownChat;
        }
        try
        {
            ownStore.Save(ownHistory);
        }
        catch (IOException ex)
        {
            if (!closing)
                Log("History save failed: " + ex.Message);
        }
    }
}
