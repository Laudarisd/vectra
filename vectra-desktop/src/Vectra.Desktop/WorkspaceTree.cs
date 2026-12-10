using System.IO;
using Vectra.Core;

namespace Vectra.Desktop;

public sealed class WorkspaceNode(string name, string path, WorkspaceFile? file = null)
{
    public string Name { get; } = name;
    public string Path { get; } = path;
    public WorkspaceFile? File { get; } = file;
    public string Label => File is null ? Name + "/" : Name;
    public List<WorkspaceNode> Children { get; } = [];
    public static List<WorkspaceNode> Build(IEnumerable<WorkspaceFile> files, string filter)
    {
        var root = new WorkspaceNode("", "");
        foreach (var file in files.Where(x => x.Path.Contains(filter, StringComparison.OrdinalIgnoreCase)))
        {
            var parts = file.Path.Split('/', '\\'); var parent = root; string relative = "";
            for (int i = 0; i < parts.Length; i++)
            {
                relative = System.IO.Path.Combine(relative, parts[i]);
                var node = parent.Children.FirstOrDefault(x => x.Name.Equals(parts[i], StringComparison.OrdinalIgnoreCase));
                if (node is null) { node = new(parts[i], relative, i == parts.Length - 1 ? file : null); parent.Children.Add(node); }
                parent = node;
            }
        }
        Sort(root); return root.Children;
    }
    private static void Sort(WorkspaceNode node)
    {
        node.Children.Sort((a, b) => { int result = (a.File is not null).CompareTo(b.File is not null); return result != 0 ? result : StringComparer.OrdinalIgnoreCase.Compare(a.Name, b.Name); });
        foreach (var child in node.Children) Sort(child);
    }
}
