using System.Diagnostics;
using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using Vectra.Core;

namespace Vectra.Desktop;

// The Workspace panel: open a project folder, track its changes and preview files.
public partial class MainWindow
{
    // The change summary that means nothing happened since the last scan.
    private const string NoChanges = "0 added · 0 modified · 0 no longer listed";

    // Open workspace button: pick a project folder and scan it.
    private async void ChooseFolder(object sender, RoutedEventArgs e)
    {
        if (busy)
            return;
        var picker = new Microsoft.Win32.OpenFolderDialog { Title = "Select a project folder" };
        if (picker.ShowDialog(this) != true)
            return;
        await Guard(async () =>
        {
            // The policy constructor throws for folders that are not allowed as a workspace.
            _ = new WorkspacePolicy(picker.FolderName);
            if (IsPrivateFolder(picker.FolderName))
                throw new UnauthorizedAccessException("Choose a project outside Vectra data.");
            ResetChat();
            SetWorkspace(picker.FolderName);
            await ScanAsync(true);
        });
    }

    // Close button: detach the workspace and start a new chat.
    private void CloseWorkspace(object sender, RoutedEventArgs e)
    {
        if (busy)
            return;
        ResetChat();
        SetWorkspace(null);
    }

    // Switch to another workspace (or none) and clear everything shown for the old one.
    private void SetWorkspace(string? path)
    {
        workspace = path;
        snapshot = null;
        WorkspaceLabel.Text = path ?? "No project selected";
        ScanLabel.Text = "No inventory";
        FilesList.ItemsSource = null;
        FileDetails.Clear();
        ChangesBox.Clear();
    }

    // Scan button.
    private async void ScanWorkspace(object sender, RoutedEventArgs e)
    {
        await ScanAsync(true);
    }

    // List the workspace files and report what changed since the last scan.
    private async Task ScanAsync(bool manual)
    {
        if (scanning || workspace is null)
            return;
        scanning = true;
        var root = workspace;
        try
        {
            var next = await Task.Run(() => WorkspaceSnapshot.Scan(root));

            // The user may have switched workspace while the scan ran.
            if (root != workspace)
                return;
            var changes = next.DescribeChanges(snapshot);
            var megabytes = next.Files.Sum(x => x.Bytes) / 1048576.0;
            ScanLabel.Text = $"{next.Files.Count:N0} files | {megabytes:N1} MB | {next.Skipped} skipped\n{changes}" + (next.Limited ? " · scan capped" : "");

            // The timer scan stays quiet when nothing changed.
            if (manual || snapshot is null || changes != NoChanges)
            {
                FilesList.ItemsSource = WorkspaceNode.Build(next.Files, FileSearch.Text);
                Log("Inventory: " + changes);
            }
            if (snapshot is not null && !next.Limited && !snapshot.Limited)
            {
                var details = ListChangedFiles(snapshot, next);
                if (details.Length > 0)
                    ChangesBox.AppendText("\n" + string.Join("\n", details) + "\n");
            }
            snapshot = next;
        }
        catch (Exception ex)
        {
            ScanLabel.Text = "Scan failed: " + ex.Message;
        }
        finally
        {
            scanning = false;
        }
    }

    // Name up to 200 files that were added, modified or removed between two scans.
    private static string[] ListChangedFiles(WorkspaceSnapshot before, WorkspaceSnapshot after)
    {
        var old = before.Files.ToDictionary(x => x.Path, StringComparer.OrdinalIgnoreCase);
        var current = after.Files.ToDictionary(x => x.Path, StringComparer.OrdinalIgnoreCase);
        var added = after.Files
            .Where(x => !old.ContainsKey(x.Path))
            .Select(x => "Added: " + x.Path);
        var modified = after.Files
            .Where(x => old.TryGetValue(x.Path, out var earlier) && (x.Bytes != earlier.Bytes || x.LastWriteUtc != earlier.LastWriteUtc))
            .Select(x => "Modified: " + x.Path);
        var removed = before.Files
            .Where(x => !current.ContainsKey(x.Path))
            .Select(x => "No longer listed: " + x.Path);
        return added.Concat(modified).Concat(removed).Take(200).ToArray();
    }

    // Analyze button: ask the selected AI for a read-only review of the workspace.
    private async void AnalyzeWorkspace(object sender, RoutedEventArgs e)
    {
        if (workspace is null)
        {
            MessageBox.Show(this, "Open a workspace first.");
            return;
        }
        if (busy)
            return;
        PromptBox.Text = "Inspect the selected workspace. Map its structure, entry points, dependencies, important files, and potential issues. Read relevant files and distinguish inspected content from anything not checked. Do not modify files.";
        await SendAsync();
    }

    // File filter box changed: rebuild the tree with matching paths only.
    private void FilterFiles(object sender, TextChangedEventArgs e)
    {
        if (snapshot is not null && FilesList is not null)
            FilesList.ItemsSource = WorkspaceNode.Build(snapshot.Files, FileSearch.Text);
    }

    // A tree item was selected: show its size and date, or the folder's child count.
    private void FileSelected(object sender, RoutedPropertyChangedEventArgs<object> e)
    {
        if (FileDetails is null)
            return;
        if (FilesList.SelectedItem is not WorkspaceNode node)
        {
            FileDetails.Clear();
            return;
        }
        var details = node.File is null
            ? $"\nFolder | {node.Children.Count} visible child entries"
            : $"\n{node.File.Bytes:N0} bytes\nModified: {node.File.LastWriteUtc.ToLocalTime():g}";
        FileDetails.Text = node.Path + details;
    }

    // Copy path button.
    private void CopyFilePath(object sender, RoutedEventArgs e)
    {
        if (workspace is not null && FilesList.SelectedItem is WorkspaceNode node)
            CopyText(Path.Combine(workspace, node.Path));
    }

    // Open folder button: show the selected item's folder in File Explorer.
    private void RevealFile(object sender, RoutedEventArgs e)
    {
        try
        {
            if (workspace is null)
                return;
            var path = FilesList.SelectedItem is WorkspaceNode node ? new WorkspacePolicy(workspace).Resolve(node.Path) : workspace;
            var folder = Directory.Exists(path) ? path : Path.GetDirectoryName(path)!;
            Process.Start(new ProcessStartInfo(folder) { UseShellExecute = true });
        }
        catch (Exception ex)
        {
            Log(ex.Message);
        }
    }

    // Preview button and double-click both open the file preview.
    private void PreviewFile(object sender, RoutedEventArgs e) => ShowFile();
    private void OpenWorkspaceFile(object sender, MouseButtonEventArgs e) => ShowFile();

    // Show the selected file's text in a read-only window.
    private void ShowFile()
    {
        if (workspace is null || FilesList.SelectedItem is not WorkspaceNode { File: not null } node)
            return;
        try
        {
            var path = new WorkspacePolicy(workspace).Resolve(node.Path);
            var info = new FileInfo(path);
            string text;
            if (WorkspacePolicy.DocumentExtensions.Contains(info.Extension))
                text = ReadOffice(path);
            else if (WorkspacePolicy.TextExtensions.Contains(info.Extension) && info.Length <= 256_000)
                text = File.ReadAllText(path);
            else
                text = "Preview unavailable for this file type or size. Use Open folder to inspect the original.";
            var viewer = new TextBox
            {
                Text = text,
                IsReadOnly = true,
                FontFamily = new FontFamily("Consolas"),
                TextWrapping = TextWrapping.Wrap,
                VerticalScrollBarVisibility = ScrollBarVisibility.Auto
            };
            new Window { Owner = this, Title = node.Path, Width = 850, Height = 650, Content = viewer }.Show();
        }
        catch (Exception ex)
        {
            Log(ex.Message);
        }
    }
}
