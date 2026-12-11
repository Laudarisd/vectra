using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Vectra.Core;

// Makes model text and JSON easier to read on screen.
public static partial class ReadableText
{
    // Indented JSON that keeps non-English characters as they are.
    private static readonly JsonSerializerOptions IndentedJson = new()
    {
        WriteIndented = true,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    };

    // Only decode escaped Unicode outside fenced and inline code; actual Unicode is preserved.
    public static string Normalize(string value)
    {
        // Split keeps the code parts at odd positions, so only even positions are decoded.
        var sections = CodePattern().Split(value);
        for (int i = 0; i < sections.Length; i += 2)
            sections[i] = EscapePattern().Replace(sections[i], DecodeEscape);
        return string.Concat(sections);
    }

    // Decode one run of \uXXXX escapes; leave it unchanged if it is not valid.
    private static string DecodeEscape(Match match)
    {
        try
        {
            return JsonSerializer.Deserialize<string>("\"" + match.Value + "\"") ?? match.Value;
        }
        catch (JsonException)
        {
            return match.Value;
        }
    }

    // Format a JSON value as indented text; a missing value becomes an empty string.
    public static string Json(JsonElement value)
    {
        return value.ValueKind == JsonValueKind.Undefined ? "" : JsonSerializer.Serialize(value, IndentedJson);
    }

    // Matches fenced code blocks and inline code.
    [GeneratedRegex("(```[\\s\\S]*?```|`[^`\\r\\n]*`)")]
    private static partial Regex CodePattern();

    // Matches one or more \uXXXX escapes that are not themselves escaped.
    [GeneratedRegex(@"(?<!\\)(?:\\u[0-9a-fA-F]{4})+")]
    private static partial Regex EscapePattern();
}
