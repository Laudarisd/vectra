using System.IO;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using Vectra.Codex;
using Vectra.Core;

namespace Vectra.Desktop;

// The conversation list in the left panel: load, search, open and remove chats.
public partial class MainWindow
{
    // One row in the conversation list: ID, title and the folder it was used with.
    private sealed record HistoryEntry(string Id, string Label, string Cwd);

    // Local/remote chats are kept apart per provider and model, using this key.
    private string OwnProviderKey => modelSettings.Provider == "Local"
        ? "Local|" + modelSettings.ModelPath
        : "Remote|" + modelSettings.Endpoint + "|" + modelSettings.RemoteModel;

    // List the saved chats of the selected local/remote model, newest first.
    private void LoadOwnHistory()
    {
        history.Clear();
        history.AddRange(ownHistory
            .Where(x => x.Provider == OwnProviderKey)
            .OrderByDescending(x => x.Updated)
            .Select(x => new HistoryEntry(x.Id, x.Title, x.Workspace)));
        FilterHistory();
    }

    // List the Codex threads of the signed-in account, page by page, up to about 500.
    private async Task LoadHistoryAsync()
    {
        if (IsOwnModel)
        {
            LoadOwnHistory();
            return;
        }
        history.Clear();
        string? cursor = null;
        do
        {
            var result = await engine.CallAsync("thread/list", new { limit = 100, cursor, archived = false, currentAccountOnly = true });
            foreach (var thread in result.Field("data").Items())
            {
                // Use the thread name, then its first words, then a fixed label.
                var name = thread.Text("name");
                if (name.Length == 0)
                    name = thread.Text("preview");
                if (name.Length == 0)
                    name = "Conversation";
                var label = ReadableText.Normalize(name.Length > 85 ? name[..85] + "..." : name);
                history.Add(new(thread.Text("id"), label, thread.Text("cwd")));
            }
            cursor = result.Text("nextCursor");
        } while (!string.IsNullOrEmpty(cursor) && history.Count < 500);
        FilterHistory();
    }

    // Show the conversations whose title or folder contains the search text.
    private void FilterHistory()
    {
        // The flag stops OpenHistory from reacting while the list is refilled.
        updatingHistory = true;
        var query = SearchBox.Text;
        HistoryList.ItemsSource = history
            .Where(x => x.Label.Contains(query, StringComparison.OrdinalIgnoreCase) || x.Cwd.Contains(query, StringComparison.OrdinalIgnoreCase))
            .ToArray();
        HistoryList.SelectedItem = history.FirstOrDefault(x => x.Id == (IsOwnModel ? ownChat?.Id : threadId));
        updatingHistory = false;
    }

    // Search box changed.
    private void SearchHistory(object sender, TextChangedEventArgs e)
    {
        if (HistoryList is not null)
            FilterHistory();
    }

    // Refresh button.
    private async void RefreshHistory(object sender, RoutedEventArgs e)
    {
        if ((signedIn || IsOwnModel) && !busy)
            await Guard(LoadHistoryAsync);
    }

    // Remove button: delete a local chat or archive a Codex thread, after confirming.
    private async void ArchiveChat(object sender, RoutedEventArgs e)
    {
        if (busy || (!signedIn && !IsOwnModel) || HistoryList.SelectedItem is not HistoryEntry entry)
            return;
        var question = IsOwnModel ? "Delete this local conversation?" : "Archive this conversation?";
        if (MessageBox.Show(this, question, "Conversation", MessageBoxButton.YesNo) != MessageBoxResult.Yes)
            return;
        if (IsOwnModel)
        {
            ownHistory.RemoveAll(x => x.Id == entry.Id);
            ownStore.Save(ownHistory);
            if (ownChat?.Id == entry.Id)
                ResetChat();
            LoadOwnHistory();
            return;
        }
        await Guard(async () =>
        {
            await engine.CallAsync("thread/archive", new { threadId = entry.Id });
            if (threadId == entry.Id)
                ResetChat();
            await LoadHistoryAsync();
        });
    }

    // A conversation was selected in the list: show its messages.
    private async void OpenHistory(object sender, SelectionChangedEventArgs e)
    {
        if (updatingHistory || busy || (!signedIn && !IsOwnModel) || HistoryList.SelectedItem is not HistoryEntry entry || entry.Id == threadId)
            return;
        if (IsOwnModel)
        {
            await OpenOwnChatAsync(entry);
            return;
        }
        SetBusy(true);
        try
        {
            await Guard(() => ResumeThreadAsync(entry));
        }
        finally
        {
            SetBusy(false);
        }
    }

    // Show a saved local/remote conversation and reopen its workspace.
    private async Task OpenOwnChatAsync(HistoryEntry entry)
    {
        ownChat = ownHistory.FirstOrDefault(x => x.Id == entry.Id);
        if (ownChat is null)
            return;
        Messages.Children.Clear();
        ChatTitle.Text = ownChat.Title;
        SetWorkspace(Directory.Exists(entry.Cwd) && !IsPrivateFolder(entry.Cwd) ? entry.Cwd : null);
        foreach (var message in ownChat.Messages)
            AddMessage(message.Role, message.Text, message.Role == "You");
        await ScanAsync(true);
    }

    // Ask Codex to reopen a thread and show its earlier messages.
    private async Task ResumeThreadAsync(HistoryEntry entry)
    {
        var result = await engine.CallAsync("thread/resume", new { threadId = entry.Id, approvalPolicy = "on-request", sandbox = "workspace-write" });
        var thread = result.Field("thread");
        threadId = thread.Text("id");
        Messages.Children.Clear();
        answers.Clear();
        ChatTitle.Text = entry.Label;
        SetWorkspace(Directory.Exists(entry.Cwd) && !IsPrivateFolder(entry.Cwd) ? entry.Cwd : null);
        foreach (var turn in thread.Field("turns").Items())
        {
            foreach (var item in turn.Field("items").Items())
                RenderHistoryItem(item);
        }
        ChatScroll.ScrollToEnd();
    }

    // Show one stored Codex item as a chat message; other item types are skipped.
    private void RenderHistoryItem(JsonElement item)
    {
        switch (item.Text("type"))
        {
            case "userMessage":
                var lines = item.Field("content").Items().Select(x => x.Text("text")).Where(x => x.Length > 0);
                AddMessage("You", string.Join("\n", lines), true);
                break;
            case "agentMessage":
                AddMessage("Vectra", item.Text("text"));
                break;
            case "plan":
                AddMessage("Plan", item.Text("text"));
                break;
        }
    }
}
