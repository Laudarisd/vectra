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
    private async void ChooseFolder(object sender, RoutedEventArgs e)
    {
        if (busy) return;
        var picker = new Microsoft.Win32.OpenFolderDialog { Title = "Select a project folder" };
        if (picker.ShowDialog(this) != true) return;
        await Guard(async () => { _ = new WorkspacePolicy(picker.FolderName); if (IsPrivateFolder(picker.FolderName)) throw new UnauthorizedAccessException("Choose a project outside Vectra data."); ResetChat(); SetWorkspace(picker.FolderName); await ScanAsync(true); });
    }

    private void CloseWorkspace(object sender, RoutedEventArgs e) { if (!busy) { ResetChat(); SetWorkspace(null); } }
    private void SetWorkspace(string? path) { workspace = path; snapshot = null; WorkspaceLabel.Text = path ?? "No project selected"; ScanLabel.Text = "No inventory"; FilesList.ItemsSource = null; FileDetails.Clear(); ChangesBox.Clear(); }
    private async void ScanWorkspace(object sender, RoutedEventArgs e) { await ScanAsync(true); }
    private async Task ScanAsync(bool manual)
    {
        if (scanning || workspace is null) return;
        scanning = true; var root = workspace;
        try
        {
            var next = await Task.Run(() => WorkspaceSnapshot.Scan(root));
            if (root != workspace) return;
            var changes = next.DescribeChanges(snapshot);
            ScanLabel.Text = $"{next.Files.Count:N0} files | {next.Files.Sum(x => x.Bytes) / 1048576.0:N1} MB | {next.Skipped} skipped\n{changes}" + (next.Limited ? " · scan capped" : "");
            if (manual || snapshot is null || changes != "0 added · 0 modified · 0 no longer listed") FilesList.ItemsSource = WorkspaceTree.Build(next.Files, FileSearch.Text);
            if (manual || snapshot is null || changes != "0 added · 0 modified · 0 no longer listed") Log("Inventory: " + changes);
            if (snapshot is not null && !next.Limited && !snapshot.Limited)
            {
                var old = snapshot.Files.ToDictionary(x => x.Path, StringComparer.OrdinalIgnoreCase);
                var current = next.Files.ToDictionary(x => x.Path, StringComparer.OrdinalIgnoreCase);
                var details = next.Files.Where(x => !old.ContainsKey(x.Path)).Select(x => "Added: " + x.Path)
                    .Concat(next.Files.Where(x => old.TryGetValue(x.Path, out var before) && (x.Bytes != before.Bytes || x.LastWriteUtc != before.LastWriteUtc)).Select(x => "Modified: " + x.Path))
                    .Concat(snapshot.Files.Where(x => !current.ContainsKey(x.Path)).Select(x => "No longer listed: " + x.Path)).Take(200).ToArray();
                if (details.Length > 0) ChangesBox.AppendText("\n" + string.Join("\n", details) + "\n");
            }
            snapshot = next;
        }
        catch (Exception ex) { ScanLabel.Text = "Scan failed: " + ex.Message; }
        finally { scanning = false; }
    }

    private async void AnalyzeWorkspace(object sender, RoutedEventArgs e)
    {
        if (workspace is null) { MessageBox.Show(this, "Open a workspace first."); return; }
        if (busy) return;
        PromptBox.Text = "Inspect the selected workspace. Map its structure, entry points, dependencies, important files, and potential issues. Read relevant files and distinguish inspected content from anything not checked. Do not modify files.";
        await SendAsync();
    }

    private void FilterFiles(object sender, TextChangedEventArgs e) { if (snapshot is not null && FilesList is not null) FilesList.ItemsSource = WorkspaceTree.Build(snapshot.Files, FileSearch.Text); }
    private void FileSelected(object sender, RoutedPropertyChangedEventArgs<object> e)
    {
        if (FileDetails is null) return;
        if (FilesList.SelectedItem is not WorkspaceNode node) { FileDetails.Clear(); return; }
        FileDetails.Text = node.Path + (node.File is null ? $"\nFolder | {node.Children.Count} visible child entries" : $"\n{node.File.Bytes:N0} bytes\nModified: {node.File.LastWriteUtc.ToLocalTime():g}");
    }
    private void CopyFilePath(object sender, RoutedEventArgs e) { if (workspace is not null && FilesList.SelectedItem is WorkspaceNode node) CopyText(Path.Combine(workspace, node.Path)); }
    private void RevealFile(object sender, RoutedEventArgs e)
    {
        try
        {
            if (workspace is null) return;
            var path = FilesList.SelectedItem is WorkspaceNode node ? new WorkspacePolicy(workspace).Resolve(node.Path) : workspace;
            Process.Start(new ProcessStartInfo(Directory.Exists(path) ? path : Path.GetDirectoryName(path)!) { UseShellExecute = true });
        }
        catch (Exception ex) { Log(ex.Message); }
    }
    private void PreviewFile(object sender, RoutedEventArgs e) => ShowFile();
    private void OpenWorkspaceFile(object sender, MouseButtonEventArgs e) => ShowFile();
    private void ShowFile()
    {
        if (workspace is null || FilesList.SelectedItem is not WorkspaceNode { File: not null } node) return;
        try
        {
            var path = new WorkspacePolicy(workspace).Resolve(node.Path); var info = new FileInfo(path);
            string text = WorkspacePolicy.DocumentExtensions.Contains(info.Extension) ? ReadOffice(path) : WorkspacePolicy.TextExtensions.Contains(info.Extension) && info.Length <= 256_000 ? File.ReadAllText(path) : "Preview unavailable for this file type or size. Use Open folder to inspect the original.";
            new Window { Owner = this, Title = node.Path, Width = 850, Height = 650, Content = new TextBox { Text = text, IsReadOnly = true, FontFamily = new FontFamily("Consolas"), TextWrapping = TextWrapping.Wrap, VerticalScrollBarVisibility = ScrollBarVisibility.Auto } }.Show();
        }
        catch (Exception ex) { Log(ex.Message); }
    }
}
