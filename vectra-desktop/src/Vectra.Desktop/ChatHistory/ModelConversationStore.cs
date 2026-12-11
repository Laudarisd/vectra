using System.IO;
using System.Text.Json;

namespace Vectra.Desktop;

// One saved chat message: who wrote it and the text.
public sealed record SavedMessage(string Role, string Text);

// One saved local/remote model conversation.
public sealed record SavedConversation(string Id, string Provider, string Title, string Workspace, DateTime Updated, List<SavedMessage> Messages);

// Loads and saves local/remote model conversations as one JSON file.
public sealed class ModelConversationStore(string path)
{
    // Read all saved conversations; a missing or damaged file gives an empty list.
    public List<SavedConversation> Load()
    {
        try
        {
            return JsonSerializer.Deserialize<List<SavedConversation>>(File.ReadAllText(path)) ?? [];
        }
        catch (Exception ex) when (ex is IOException or JsonException)
        {
            return [];
        }
    }

    // Write to a temporary file first, then swap it in, so a crash cannot leave half a file.
    public void Save(List<SavedConversation> chats)
    {
        File.WriteAllText(path + ".tmp", JsonSerializer.Serialize(chats));
        File.Move(path + ".tmp", path, true);
    }
}
