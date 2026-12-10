using System.Text.Json;

namespace Vectra.Core;

public sealed record ModelRequest(string Instructions, string Input, byte[]? Screenshot, IReadOnlyList<byte[]>? Images = null);

// Providers implement the same contract so skills do not depend on one AI vendor.
public interface IModelProvider
{
    Task<string> CompleteAsync(string model, ModelRequest request, CancellationToken cancellation);
}

public sealed record AgentAction(string Tool, JsonElement Arguments);
public sealed record AgentReply(string? Answer, AgentAction? Action);
public sealed record Skill(
    string Name,
    string Description,
    Func<JsonElement, CancellationToken, Task<string>> Execute);
