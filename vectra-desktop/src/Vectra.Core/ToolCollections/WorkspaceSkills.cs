using System.Text;
using System.Text.Json;

namespace Vectra.Core;

// The file and command tools a local or remote model may use inside one workspace.
public sealed class WorkspaceSkills
{
    // Larger files are not read, searched or overwritten.
    private const int MaxFileBytes = 64_000;

    // A scan returns at most this many files.
    private const int MaxListedFiles = 300;

    // A scan visits at most this many folders.
    private const int MaxFolderVisits = 500;

    // Checks that every path stays inside the workspace.
    private readonly WorkspacePolicy policy;

    // Asks the user to allow a write or a command; returns true when allowed.
    private readonly Func<string, bool> approve;

    // Folder where the original of each overwritten file is kept.
    private readonly string backupRoot;

    // Create the tools for one workspace folder.
    public WorkspaceSkills(string root, Func<string, bool> approve, string? backupRoot = null)
    {
        policy = new(root);
        this.approve = approve;
        this.backupRoot = backupRoot ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Vectra", "backups");
    }

    // Turn a relative path into a checked full path.
    public string Resolve(string relative) => policy.Resolve(relative);

    // The list of tools offered to the model, each with a description it can read.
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
        yield return new("run_command", "Run an executable with explicit user approval. Arguments {exe,args: string array}.", RunCommandAsync);
    }

    // Read a required text argument from the model's tool call.
    private static string GetString(JsonElement arguments, string name) =>
        arguments.GetProperty(name).GetString() ?? throw new ArgumentException("Missing argument: " + name);

    // Resolve a path and make sure it is a supported text file type.
    private string TextPath(string relative)
    {
        var path = policy.Resolve(relative);
        if (!WorkspacePolicy.TextExtensions.Contains(Path.GetExtension(path)))
            throw new InvalidOperationException("Unsupported text file type.");
        return path;
    }

    // True for text and Office files the tools can work with.
    private static bool IsSupported(string path)
    {
        var extension = Path.GetExtension(path);
        return WorkspacePolicy.TextExtensions.Contains(extension) || WorkspacePolicy.DocumentExtensions.Contains(extension);
    }

    // Collect supported files, folder by folder. Bound directory visits as well as returned files.
    private List<string> EnumerateFiles(CancellationToken cancellation)
    {
        var files = new List<string>();
        var folders = new Queue<string>();
        folders.Enqueue(policy.Root);
        int visited = 0;
        while (folders.Count > 0 && files.Count < MaxListedFiles && visited++ < MaxFolderVisits)
        {
            cancellation.ThrowIfCancellationRequested();
            var folder = folders.Dequeue();
            foreach (var path in Directory.EnumerateFileSystemEntries(folder))
            {
                cancellation.ThrowIfCancellationRequested();
                if (WorkspacePolicy.IsExcluded(Path.GetFileName(path)) || File.GetAttributes(path).HasFlag(FileAttributes.ReparsePoint))
                    continue;
                if (Directory.Exists(path))
                {
                    if (folders.Count < MaxFolderVisits)
                        folders.Enqueue(path);
                }
                else if (IsSupported(path))
                {
                    files.Add(Path.GetRelativePath(policy.Root, path));
                }
                if (files.Count >= MaxListedFiles)
                    break;
            }
        }
        return files;
    }

    // Tool: list the supported files, one relative path per line.
    public string ListFiles(CancellationToken cancellation)
    {
        var files = EnumerateFiles(cancellation);
        return string.Join('\n', files) + "\n[Bounded scan: up to 300 files and 500 directory visits.]";
    }

    // Tool: read one small text file as strict UTF-8.
    private async Task<string> ReadFileAsync(JsonElement args, CancellationToken cancellation)
    {
        var path = TextPath(GetString(args, "path"));
        if (new FileInfo(path).Length > MaxFileBytes)
            throw new InvalidOperationException("File exceeds 64 KB.");
        return await File.ReadAllTextAsync(path, new UTF8Encoding(false, true), cancellation);
    }

    // Tool: read the text of a saved Office document.
    private string ReadDocument(JsonElement args, CancellationToken cancellation)
    {
        var path = policy.Resolve(GetString(args, "path"));
        if (!WorkspacePolicy.DocumentExtensions.Contains(Path.GetExtension(path)))
            throw new NotSupportedException("Unsupported document format.");
        return OfficeDocumentReader.Read(path, cancellation);
    }

    // Tool: find lines containing the query (ignoring case) in small text files; at most 50 matches.
    private string SearchFiles(JsonElement args, CancellationToken cancellation)
    {
        var query = GetString(args, "query");
        if (query.Length is < 1 or > 300)
            throw new ArgumentException("Search query must contain 1–300 characters.");
        var output = new List<string>();
        var textFiles = EnumerateFiles(cancellation).Where(p => WorkspacePolicy.TextExtensions.Contains(Path.GetExtension(p)));
        foreach (var relative in textFiles)
        {
            cancellation.ThrowIfCancellationRequested();
            var path = TextPath(relative);
            if (new FileInfo(path).Length > MaxFileBytes)
                continue;
            int lineNumber = 0;
            foreach (var line in File.ReadLines(path))
            {
                cancellation.ThrowIfCancellationRequested();
                lineNumber++;
                if (!line.Contains(query, StringComparison.OrdinalIgnoreCase))
                    continue;
                output.Add($"{relative}:{lineNumber}: {line[..Math.Min(line.Length, 300)]}");
                if (output.Count >= 50)
                    return string.Join('\n', output) + "\n[Search results truncated]";
            }
        }
        return string.Join('\n', output);
    }

    // Tool: create or replace a text file after the user approves the before/after preview.
    private async Task<string> WriteFileAsync(JsonElement args, CancellationToken cancellation)
    {
        var relative = GetString(args, "path");
        var path = TextPath(relative);
        var content = GetString(args, "content");
        if (Encoding.UTF8.GetByteCount(content) > MaxFileBytes)
            throw new InvalidOperationException("New content exceeds 64 KB.");
        if (File.Exists(path) && new FileInfo(path).Length > MaxFileBytes)
            throw new InvalidOperationException("Existing file exceeds 64 KB.");
        var before = File.Exists(path) ? await File.ReadAllBytesAsync(path, cancellation) : null;
        var preview = before is null ? "[New file]" : Encoding.UTF8.GetString(before);
        if (!approve($"Replace or create {path}?\n\nBEFORE\n{preview}\n\nAFTER\n{content}"))
            return "Denied by user.";
        cancellation.ThrowIfCancellationRequested();

        // Revalidate after approval and avoid overwriting a concurrent change.
        path = TextPath(relative);
        if (File.Exists(path) != (before is not null) ||
            (before is not null && !File.ReadAllBytes(path).SequenceEqual(before)))
            throw new IOException("File changed during approval. Read it again before editing.");

        var backup = before is null ? null : await SaveBackupAsync(path, before, cancellation);

        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        path = TextPath(relative);

        // Write to a temporary file first, then swap it in, so a failed write leaves the original intact.
        var temporary = path + ".vectra-" + Guid.NewGuid().ToString("N");
        try
        {
            await File.WriteAllTextAsync(temporary, content, new UTF8Encoding(false), cancellation);
            cancellation.ThrowIfCancellationRequested();
            File.Move(temporary, path, overwrite: true);
        }
        finally
        {
            if (File.Exists(temporary))
                File.Delete(temporary);
        }
        return "Written: " + relative + (backup is not null ? "; backup: " + backup : "; new file");
    }

    // Keep the original bytes in a new backup folder, with a note of where the file came from.
    private async Task<string> SaveBackupAsync(string path, byte[] original, CancellationToken cancellation)
    {
        var folder = Path.Combine(backupRoot, Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(folder);
        var backup = Path.Combine(folder, Path.GetFileName(path));
        await File.WriteAllBytesAsync(backup, original, cancellation);
        await File.WriteAllTextAsync(Path.Combine(folder, "original-path.txt"), path, cancellation);
        return backup;
    }

    // Tool: run an executable in the workspace folder after the user approves it.
    private Task<string> RunCommandAsync(JsonElement args, CancellationToken cancellation)
    {
        var executable = GetString(args, "exe");
        var arguments = args.GetProperty("args").EnumerateArray().Select(x => x.GetString() ?? "").ToArray();
        return CommandRunner.RunAsync(policy.Root, executable, arguments, approve, cancellation);
    }
}
