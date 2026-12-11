using System.Text.Json;

namespace Vectra.Core;

// One request to a model: trusted instructions, the user input and optional images.
public sealed record ModelRequest(string Instructions, string Input, byte[]? Screenshot, IReadOnlyList<byte[]>? Images = null);

// Providers implement the same contract so skills do not depend on one AI vendor.
public interface IModelProvider
{
    // Send one request and return the model's full text answer.
    Task<string> CompleteAsync(string model, ModelRequest request, CancellationToken cancellation);
}

// A tool call the model asked for.
public sealed record AgentAction(string Tool, JsonElement Arguments);

// A model reply holds either a final answer or one action, never both.
public sealed record AgentReply(string? Answer, AgentAction? Action);

// A named tool the agent may run, with the function that executes it.
public sealed record Skill(
    string Name,
    string Description,
    Func<JsonElement, CancellationToken, Task<string>> Execute);
