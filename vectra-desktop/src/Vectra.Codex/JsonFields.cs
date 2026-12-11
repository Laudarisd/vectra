using System.Text.Json;

namespace Vectra.Codex;

// Short helpers for reading optional JSON fields without exceptions.
public static class JsonFields
{
    // The named child of an object, or an empty value when it is missing.
    public static JsonElement Field(this JsonElement value, string name)
    {
        return value.ValueKind == JsonValueKind.Object && value.TryGetProperty(name, out var child) ? child : default;
    }

    // The named string field, or "" when it is missing or not a string.
    public static string Text(this JsonElement value, string name)
    {
        var child = value.Field(name);
        return child.ValueKind == JsonValueKind.String ? child.GetString() ?? "" : "";
    }

    // The items of an array, or nothing when the value is not an array.
    public static IEnumerable<JsonElement> Items(this JsonElement value)
    {
        return value.ValueKind == JsonValueKind.Array ? value.EnumerateArray().ToArray() : [];
    }
}
