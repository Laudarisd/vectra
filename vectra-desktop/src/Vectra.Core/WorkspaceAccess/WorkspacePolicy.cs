namespace Vectra.Core;

// A workspace boundary for native file tools, not an operating-system sandbox.
public sealed class WorkspacePolicy
{
    // Folder and file names that are never listed, read or written.
    private static readonly HashSet<string> ExcludedNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "bin", "obj", "node_modules", "venv", "__pycache__", "secrets", "credentials",
        "account", "backups", "id_rsa", "id_ed25519", "desktop.ini", "thumbs.db"
    };

    // File types treated as readable and writable text.
    public static readonly IReadOnlySet<string> TextExtensions = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        ".txt", ".md", ".cs", ".py", ".js", ".ts", ".tsx", ".jsx", ".json", ".xml",
        ".xaml", ".html", ".css", ".csv", ".sql", ".yaml", ".yml", ".csproj", ".slnx",
        ".sln", ".toml", ".ini", ".cpp", ".h", ".c", ".ps1", ".sh", ".log", ".rs", ".java"
    };

    // Office file types that can be read but not edited.
    public static readonly IReadOnlySet<string> DocumentExtensions = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        ".docx", ".xlsx", ".pptx"
    };

    // The full path of the workspace folder.
    public string Root { get; }

    // Accept only a dedicated local project folder as the workspace.
    public WorkspacePolicy(string root)
    {
        Root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(root));
        if (!Directory.Exists(Root))
            throw new DirectoryNotFoundException(Root);
        if (Path.GetPathRoot(Root) == Root || Root.StartsWith("\\\\", StringComparison.Ordinal))
            throw new UnauthorizedAccessException("Choose a dedicated local project folder, not a drive or network root.");
        if (OperatingSystem.IsWindows() &&
            string.Equals(Root, Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), StringComparison.OrdinalIgnoreCase))
            throw new UnauthorizedAccessException("Choose a project folder, not your entire user profile.");
        CheckLinks(Root);
    }

    // Turn a relative path into a full path, or throw if it leaves the workspace.
    public string Resolve(string relative)
    {
        // Reject absolute paths, traversal, alternate streams and Windows device names.
        if (string.IsNullOrWhiteSpace(relative) || Path.IsPathRooted(relative) || relative.Contains(':'))
            throw new UnauthorizedAccessException("Use a relative workspace path.");
        var parts = relative.Split('/', '\\');
        if (parts.Any(IsExcluded))
            throw new UnauthorizedAccessException("Hidden, generated, sensitive or invalid path.");

        var path = Path.GetFullPath(Path.Combine(Root, Path.Combine(parts)));
        var comparison = OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
        if (!path.StartsWith(Root + Path.DirectorySeparatorChar, comparison))
            throw new UnauthorizedAccessException("Path is outside the workspace.");
        CheckLinks(path);
        return path;
    }

    // True for hidden, generated, sensitive or invalid file and folder names.
    public static bool IsExcluded(string name)
    {
        if (string.IsNullOrWhiteSpace(name) || name.StartsWith('.') || name.EndsWith(' ') || name.EndsWith('.') ||
            ExcludedNames.Contains(name) || name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0)
            return true;

        // Windows device names such as CON or COM1 are not real files.
        var stem = name.Split('.')[0].ToUpperInvariant();
        if (stem is "CON" or "PRN" or "AUX" or "NUL" or "CONIN$" or "CONOUT$")
            return true;
        if (stem.Length == 4 && (stem.StartsWith("COM") || stem.StartsWith("LPT")) && char.IsDigit(stem[3]))
            return true;
        return name.Contains("credential", StringComparison.OrdinalIgnoreCase) ||
               name.Contains("secret", StringComparison.OrdinalIgnoreCase) ||
               name.EndsWith(".pem", StringComparison.OrdinalIgnoreCase) ||
               name.EndsWith(".pfx", StringComparison.OrdinalIgnoreCase);
    }

    // Walk all existing ancestors so a junction cannot redirect an otherwise valid path.
    public static void CheckLinks(string path)
    {
        for (string? current = path; current is not null; current = Path.GetDirectoryName(current))
        {
            try
            {
                if (File.GetAttributes(current).HasFlag(FileAttributes.ReparsePoint))
                    throw new UnauthorizedAccessException("Links and junctions are blocked.");
            }
            catch (FileNotFoundException)
            {
            }
            catch (DirectoryNotFoundException)
            {
            }
        }
    }
}
