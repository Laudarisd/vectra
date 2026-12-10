using System.Text.Json;
using System.Text.Encodings.Web;
using System.Text.RegularExpressions;

namespace Vectra.Core;

public static partial class ReadableText
{
    // Only decode escaped Unicode outside fenced and inline code; actual Unicode is preserved.
    public static string Normalize(string value)
    {
        var sections = CodePattern().Split(value);
        for (int i = 0; i < sections.Length; i += 2)
            sections[i] = EscapePattern().Replace(sections[i], match =>
            {
                try { return JsonSerializer.Deserialize<string>("\"" + match.Value + "\"") ?? match.Value; }
                catch (JsonException) { return match.Value; }
            });
        return string.Concat(sections);
    }
    public static string Json(JsonElement value) => value.ValueKind == JsonValueKind.Undefined ? "" : JsonSerializer.Serialize(value, new JsonSerializerOptions { WriteIndented = true, Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping });
    [GeneratedRegex("(```[\\s\\S]*?```|`[^`\\r\\n]*`)")] private static partial Regex CodePattern();
    [GeneratedRegex(@"(?<!\\)(?:\\u[0-9a-fA-F]{4})+")] private static partial Regex EscapePattern();
}
