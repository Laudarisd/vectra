using Vectra.Core;

namespace Vectra.Desktop;

// One folder or file shown in the workspace tree.
public sealed class WorkspaceNode(string name, string path, WorkspaceFile? file = null)
{
    // The folder or file name without its parent path.
    public string Name { get; } = name;

    // The path relative to the workspace folder.
    public string Path { get; } = path;

    // File details; null for a folder.
    public WorkspaceFile? File { get; } = file;

    // The text shown in the tree; folders end with a slash.
    public string Label => File is null ? Name + "/" : Name;

    // The folders and files inside this folder.
    public List<WorkspaceNode> Children { get; } = [];

    // Turn a flat file list into a tree, keeping only paths that contain the filter text.
    public static List<WorkspaceNode> Build(IEnumerable<WorkspaceFile> files, string filter)
    {
        var root = new WorkspaceNode("", "");
        foreach (var file in files.Where(x => x.Path.Contains(filter, StringComparison.OrdinalIgnoreCase)))
        {
            var parts = file.Path.Split('/', '\\');
            var parent = root;
            string relative = "";
            for (int i = 0; i < parts.Length; i++)
            {
                relative = System.IO.Path.Combine(relative, parts[i]);
                var node = parent.Children.FirstOrDefault(x => x.Name.Equals(parts[i], StringComparison.OrdinalIgnoreCase));
                if (node is null)
                {
                    // Only the last part of a path is the file itself; earlier parts are folders.
                    node = new(parts[i], relative, i == parts.Length - 1 ? file : null);
                    parent.Children.Add(node);
                }
                parent = node;
            }
        }
        Sort(root);
        return root.Children;
    }

    // Order each level with folders first, then by name.
    private static void Sort(WorkspaceNode node)
    {
        node.Children.Sort(Compare);
        foreach (var child in node.Children)
            Sort(child);
    }

    // Folders come before files; equal kinds are ordered by name, ignoring case.
    private static int Compare(WorkspaceNode a, WorkspaceNode b)
    {
        int result = (a.File is not null).CompareTo(b.File is not null);
        return result != 0 ? result : StringComparer.OrdinalIgnoreCase.Compare(a.Name, b.Name);
    }
}
