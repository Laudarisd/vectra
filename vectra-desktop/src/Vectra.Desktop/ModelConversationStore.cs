using System.IO;
using System.Text.Json;

namespace Vectra.Desktop;

public sealed record SavedMessage(string Role, string Text);
public sealed record SavedConversation(string Id, string Provider, string Title, string Workspace, DateTime Updated, List<SavedMessage> Messages);

public sealed class ModelConversationStore(string path)
{
    public List<SavedConversation> Load()
    {
        try { return JsonSerializer.Deserialize<List<SavedConversation>>(File.ReadAllText(path)) ?? []; }
        catch (Exception ex) when (ex is IOException or JsonException) { return []; }
    }
    public void Save(List<SavedConversation> chats)
    {
        File.WriteAllText(path + ".tmp", JsonSerializer.Serialize(chats));
        File.Move(path + ".tmp", path, true);
    }
}
