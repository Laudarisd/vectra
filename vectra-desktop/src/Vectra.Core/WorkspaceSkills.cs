using System.Text;
using System.Text.Json;

namespace Vectra.Core;

public sealed class WorkspaceSkills
{
    private const int MaxFileBytes = 64_000;
    private readonly WorkspacePolicy policy;
    private readonly Func<string, bool> approve;
    private readonly string backupRoot;

    public WorkspaceSkills(string root, Func<string, bool> approve, string? backupRoot = null)
    {
        policy = new(root);
        this.approve = approve;
        this.backupRoot = backupRoot ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Vectra", "backups");
    }

    public string Resolve(string relative) => policy.Resolve(relative);

    public IEnumerable<Skill> Register()
    {
        yield return new("list_files", "List supported workspace files, relative paths. Arguments {}.",
            (_, ct) => Task.Run(() => ListFiles(ct), ct));
        yield return new("read_file", "Read a UTF-8 source or text file. Arguments {path: relative path}.", ReadFileAsync);
        yield return new("read_document", "Read saved .docx, .xlsx or .pptx document text/cells. Arguments {path: relative path}.",
            (args, ct) => Task.Run(() => ReadDocument(args, ct), ct));
        yield return new("search_files", "Find a literal string in supported text files. Arguments {query: string}.",
            (args, ct) => Task.Run(() => SearchFiles(args, ct), ct));
        yield return new("write_file", "Create or replace a UTF-8 text file after user approval. Arguments {path,content}.", WriteFileAsync);
        yield return new("run_command", "Run an executable with explicit user approval. Arguments {exe,args: string array}.",
            (args, ct) => CommandRunner.RunAsync(policy.Root, GetString(args, "exe"),
                args.GetProperty("args").EnumerateArray().Select(x => x.GetString() ?? "").ToArray(), approve, ct));
    }

    private static string GetString(JsonElement arguments, string name) =>
        arguments.GetProperty(name).GetString() ?? throw new ArgumentException("Missing argument: " + name);

    private string TextPath(string relative)
    {
        var path = policy.Resolve(relative);
        if (!WorkspacePolicy.TextExtensions.Contains(Path.GetExtension(path)))
            throw new InvalidOperationException("Unsupported text file type.");
        return path;
    }

    private List<string> EnumerateFiles(CancellationToken cancellation)
    {
        // Bound directory visits as well as returned files.
        var files = new List<string>();
        var folders = new Queue<string>();
        folders.Enqueue(policy.Root);
        int visited = 0;
        while (folders.Count > 0 && files.Count < 300 && visited++ < 500)
        {
            cancellation.ThrowIfCancellationRequested();
            var folder = folders.Dequeue();
            foreach (var path in Directory.EnumerateFileSystemEntries(folder))
            {
                cancellation.ThrowIfCancellationRequested();
                if (WorkspacePolicy.IsExcluded(Path.GetFileName(path)) || File.GetAttributes(path).HasFlag(FileAttributes.ReparsePoint)) continue;
                if (Directory.Exists(path))
                {
                    if (folders.Count < 500) folders.Enqueue(path);
                }
                else if (WorkspacePolicy.TextExtensions.Contains(Path.GetExtension(path)) || WorkspacePolicy.DocumentExtensions.Contains(Path.GetExtension(path)))
                    files.Add(Path.GetRelativePath(policy.Root, path));
                if (files.Count >= 300) break;
            }
        }
        return files;
    }

    public string ListFiles(CancellationToken cancellation)
    {
        var files = EnumerateFiles(cancellation);
        return string.Join('\n', files) + "\n[Bounded scan: up to 300 files and 500 directory visits.]";
    }

    private async Task<string> ReadFileAsync(JsonElement args, CancellationToken cancellation)
    {
        var path = TextPath(GetString(args, "path"));
        if (new FileInfo(path).Length > MaxFileBytes) throw new InvalidOperationException("File exceeds 64 KB.");
        return await File.ReadAllTextAsync(path, new UTF8Encoding(false, true), cancellation);
    }

    private string ReadDocument(JsonElement args, CancellationToken cancellation)
    {
        var path = policy.Resolve(GetString(args, "path"));
        if (!WorkspacePolicy.DocumentExtensions.Contains(Path.GetExtension(path))) throw new NotSupportedException("Unsupported document format.");
        return OfficeDocumentReader.Read(path, cancellation);
    }

    private string SearchFiles(JsonElement args, CancellationToken cancellation)
    {
        var query = GetString(args, "query");
        if (query.Length is < 1 or > 300) throw new ArgumentException("Search query must contain 1–300 characters.");
        var output = new List<string>();
        foreach (var relative in EnumerateFiles(cancellation).Where(p => WorkspacePolicy.TextExtensions.Contains(Path.GetExtension(p))))
        {
            cancellation.ThrowIfCancellationRequested();
            var path = TextPath(relative);
            if (new FileInfo(path).Length > MaxFileBytes) continue;
            int lineNumber = 0;
            foreach (var line in File.ReadLines(path))
            {
                cancellation.ThrowIfCancellationRequested();
                lineNumber++;
                if (!line.Contains(query, StringComparison.OrdinalIgnoreCase)) continue;
                output.Add($"{relative}:{lineNumber}: {line[..Math.Min(line.Length, 300)]}");
                if (output.Count >= 50) return string.Join('\n', output) + "\n[Search results truncated]";
            }
        }
        return string.Join('\n', output);
    }

    private async Task<string> WriteFileAsync(JsonElement args, CancellationToken cancellation)
    {
        var relative = GetString(args, "path");
        var path = TextPath(relative);
        var content = GetString(args, "content");
        if (Encoding.UTF8.GetByteCount(content) > MaxFileBytes) throw new InvalidOperationException("New content exceeds 64 KB.");
        if (File.Exists(path) && new FileInfo(path).Length > MaxFileBytes) throw new InvalidOperationException("Existing file exceeds 64 KB.");
        var before = File.Exists(path) ? await File.ReadAllBytesAsync(path, cancellation) : null;
        var preview = before is null ? "[New file]" : Encoding.UTF8.GetString(before);
        if (!approve($"Replace or create {path}?\n\nBEFORE\n{preview}\n\nAFTER\n{content}")) return "Denied by user.";
        cancellation.ThrowIfCancellationRequested();

        // Revalidate after approval and avoid overwriting a concurrent change.
        path = TextPath(relative);
        if (File.Exists(path) != (before is not null) ||
            (before is not null && !File.ReadAllBytes(path).SequenceEqual(before)))
            throw new IOException("File changed during approval. Read it again before editing.");

        string? backup = null;
        if (before is not null)
        {
            var folder = Path.Combine(backupRoot, Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(folder);
            backup = Path.Combine(folder, Path.GetFileName(path));
            await File.WriteAllBytesAsync(backup, before, cancellation);
            await File.WriteAllTextAsync(Path.Combine(folder, "original-path.txt"), path, cancellation);
        }

        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        path = TextPath(relative);
        var temporary = path + ".vectra-" + Guid.NewGuid().ToString("N");
        try
        {
            await File.WriteAllTextAsync(temporary, content, new UTF8Encoding(false), cancellation);
            cancellation.ThrowIfCancellationRequested();
            File.Move(temporary, path, overwrite: true);
        }
        finally
        {
            if (File.Exists(temporary)) File.Delete(temporary);
        }
        return "Written: " + relative + (backup is not null ? "; backup: " + backup : "; new file");
    }
}
