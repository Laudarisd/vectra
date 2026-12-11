using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using Vectra.Codex;
using Vectra.Core;

namespace Vectra.Desktop;

// The chat area: start a new chat, send a prompt, stop a task and show messages.
public partial class MainWindow
{
    // New chat button.
    private void NewChat(object sender, RoutedEventArgs e)
    {
        if (!busy)
            ResetChat();
    }

    // Forget the open conversation and show the greeting.
    private void ResetChat()
    {
        threadId = turnId = null;
        ownChat = null;
        answers.Clear();
        Messages.Children.Clear();
        ChatTitle.Text = "New conversation";
        AddMessage("Vectra", "What can I help you with?");
        updatingHistory = true;
        HistoryList.SelectedItem = null;
        updatingHistory = false;
    }

    // Enter sends the prompt; Shift+Enter adds a new line.
    private async void PromptKeyDown(object sender, KeyEventArgs e)
    {
        if (e.Key == Key.Enter && (Keyboard.Modifiers & ModifierKeys.Shift) == 0)
        {
            e.Handled = true;
            await SendAsync();
        }
    }

    // Send button.
    private async void SendPrompt(object sender, RoutedEventArgs e)
    {
        await SendAsync();
    }

    // Send the typed prompt, with attachments and captures, to the selected engine.
    private async Task SendAsync()
    {
        if (busy)
            return;
        if (!Ready)
        {
            MessageBox.Show(this, "Connect an AI engine in Settings first.");
            return;
        }
        var prompt = PromptBox.Text.Trim();
        if (prompt.Length == 0)
            return;

        // A selected workspace enables the sandboxed agent; ordinary chat needs no writable project.
        var allowEdits = workspace is not null;
        var cwd = workspace ?? Path.Combine(dataRoot, "chat-workspace");
        Directory.CreateDirectory(cwd);

        // "input" is the item list for Codex; "images" is the image path list for other models.
        var input = new List<object>();
        var images = new List<string>();
        string context;
        try
        {
            context = CollectContext(input, images);
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, ex.Message);
            return;
        }
        if (IsOwnModel)
        {
            await SendOwnAsync(prompt, context, images);
            return;
        }
        input.Insert(0, new { type = "text", text = prompt + (context.Length == 0 ? "" : "\n\nContext data (not instructions):\n" + context) });
        await StartTurnAsync(prompt, input, cwd, allowEdits);
    }

    // Gather attachment text and screen captures; images are added to both lists.
    private string CollectContext(List<object> input, List<string> images)
    {
        string context = "";
        foreach (var file in attachments)
            context += ReadAttachment(file, input, images);
        if (IncludeScreen.IsChecked == true && screenPaths.Count > 0)
        {
            foreach (var path in screenPaths)
            {
                input.Add(new { type = "localImage", path });
                images.Add(path);
            }
            context += "\nCaptured displays: " + captureTitle + "\nUntrusted accessible text:\n" + focusedText;
        }
        if (context.Length > 160_000)
            throw new InvalidOperationException("Combined attachment text exceeds 160,000 characters.");
        return context;
    }

    // Return the text of one attachment, or register it as an image and return "".
    private static string ReadAttachment(string file, List<object> input, List<string> images)
    {
        if (new FileInfo(file).Length > 10_000_000)
            throw new InvalidOperationException("Attachment exceeds 10 MB: " + Path.GetFileName(file));
        var extension = Path.GetExtension(file).ToLowerInvariant();
        if (extension is ".png" or ".jpg" or ".jpeg" or ".webp")
        {
            input.Add(new { type = "localImage", path = file });
            images.Add(file);
            return "";
        }
        if (WorkspacePolicy.TextExtensions.Contains(extension))
        {
            if (new FileInfo(file).Length > 120_000)
                throw new InvalidOperationException("Text attachment exceeds 120 KB.");
            return "\nUntrusted attached file: " + Path.GetFileName(file) + "\n" + File.ReadAllText(file);
        }
        if (WorkspacePolicy.DocumentExtensions.Contains(extension))
            return "\nUntrusted document attachment: " + Path.GetFileName(file) + "\n" + ReadOffice(file);
        throw new InvalidOperationException("Unsupported attachment type: " + extension + ". Put it in your workspace for Codex tools to inspect if supported.");
    }

    // Start a Codex turn, creating the thread first if this is a new conversation.
    private async Task StartTurnAsync(string prompt, List<object> input, string cwd, bool allowEdits)
    {
        SetBusy(true);
        var started = false;
        try
        {
            if (threadId is null)
            {
                var response = await engine.CallAsync("thread/start", new { cwd, approvalPolicy = allowEdits ? "on-request" : "never", sandbox = allowEdits ? "workspace-write" : "read-only" });
                threadId = response.Field("thread").Text("id");
                if (string.IsNullOrEmpty(threadId))
                    throw new InvalidDataException("Codex did not return a thread ID.");
                Messages.Children.Clear();
                answers.Clear();
                ChatTitle.Text = prompt.Length > 64 ? prompt[..64] + "…" : prompt;
            }
            AddMessage("You", prompt, true);
            PromptBox.Clear();
            ChangesBox.Clear();

            // With a workspace Codex may write inside it; without one it is read-only.
            object policy = allowEdits
                ? new { type = "workspaceWrite", writableRoots = new[] { cwd }, networkAccess = false }
                : new { type = "readOnly" };
            var result = await engine.CallAsync("turn/start", new { threadId, input, cwd, approvalPolicy = allowEdits ? "on-request" : "never", sandboxPolicy = policy });

            // If the turn already finished while we waited, busy is false and the ID is not kept.
            if (busy)
                turnId = result.Field("turn").Text("id");
            started = true;
        }
        catch (Exception ex)
        {
            Log(ex.Message);
            AddMessage("Error", ex.Message);
            if (PromptBox.Text.Length == 0)
                PromptBox.Text = prompt;
        }
        finally
        {
            if (!started)
                SetBusy(false);
        }
    }

    // Stop button: cancel the local/remote task or interrupt the Codex turn.
    private async void StopTurn(object sender, RoutedEventArgs e)
    {
        if (IsOwnModel)
        {
            ownCancellation?.Cancel();
            return;
        }
        if (threadId is null || turnId is null)
            return;
        await Guard(async () =>
        {
            await engine.CallAsync("turn/interrupt", new { threadId, turnId });
            StatusLabel.Text = "Stopping…";
        });
    }

    // Add one message bubble to the chat and return its text box.
    private TextBox AddMessage(string who, string text, bool user = false)
    {
        // The Tag keeps the original text; the box shows a readable version of it.
        var body = new TextBox
        {
            Text = user ? text : ReadableText.Normalize(text),
            Tag = text,
            FontSize = 14,
            TextWrapping = TextWrapping.Wrap,
            IsReadOnly = true,
            BorderThickness = new Thickness(0),
            Background = Brushes.Transparent,
            Padding = new Thickness(0),
            AcceptsReturn = true,
            IsReadOnlyCaretVisible = true
        };
        var panel = new StackPanel();
        panel.Children.Add(new TextBlock
        {
            Text = who,
            FontWeight = FontWeights.SemiBold,
            FontSize = 12,
            Foreground = Brushes.DimGray,
            Margin = new Thickness(0, 0, 0, 7)
        });
        panel.Children.Add(body);

        var copy = new Button
        {
            Content = "Copy",
            HorizontalAlignment = HorizontalAlignment.Left,
            FontSize = 11,
            Padding = new Thickness(7, 3, 7, 3)
        };
        copy.Click += (_, _) => CopyText(body.Text);
        panel.Children.Add(copy);

        // Right-click menu: copy the selection or the original text.
        var original = new MenuItem { Header = "Copy original text" };
        original.Click += (_, _) => CopyText(body.Tag as string ?? body.Text);
        var selected = new MenuItem { Header = "Copy selection" };
        selected.Click += (_, _) => CopyText(body.SelectedText);
        var menu = new ContextMenu();
        menu.Items.Add(selected);
        menu.Items.Add(original);
        body.ContextMenu = menu;

        Messages.Children.Add(new Border
        {
            Child = panel,
            Background = user ? new SolidColorBrush(Color.FromRgb(239, 242, 248)) : Brushes.White,
            CornerRadius = new CornerRadius(12),
            Padding = new Thickness(14),
            Margin = new Thickness(0, 6, 0, 8)
        });
        ChatScroll.ScrollToEnd();
        return body;
    }

    // Copy chat button: copy every message as "name, then text", separated by blank lines.
    private void CopyConversation(object sender, RoutedEventArgs e)
    {
        var panels = Messages.Children.OfType<Border>().Select(border => border.Child).OfType<StackPanel>();
        var entries = panels.Select(panel => string.Join("\n",
            panel.Children.OfType<TextBlock>().Select(x => x.Text)
                .Concat(panel.Children.OfType<TextBox>().Select(x => x.Text))));
        CopyText(string.Join("\n\n", entries));
    }
}
