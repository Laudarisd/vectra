using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;

namespace Vectra.Core;

// Supports a self-hosted vLLM or llama.cpp server, not the paid OpenAI service.
public sealed class CompatibleModelProvider : IModelProvider, IDisposable
{
    private readonly HttpClient client;
    public CompatibleModelProvider(string endpoint, string? token = null, HttpMessageHandler? transport = null)
    {
        if (!Uri.TryCreate(endpoint.TrimEnd('/') + "/", UriKind.Absolute, out var uri) ||
            uri.Scheme is not ("http" or "https") || uri.UserInfo.Length != 0 || uri.Query.Length != 0 || uri.Fragment.Length != 0 || !uri.AbsolutePath.EndsWith("/v1/", StringComparison.OrdinalIgnoreCase))
            throw new ArgumentException("Enter an HTTP or HTTPS server URL ending in /v1.");
        client = new HttpClient(transport ?? new HttpClientHandler { AllowAutoRedirect = false }) { BaseAddress = uri, Timeout = TimeSpan.FromMinutes(10) };
        if (!string.IsNullOrWhiteSpace(token)) client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
    }

    public async Task<string[]> ListModelsAsync(CancellationToken cancellation)
    {
        using var response = await client.GetAsync("models", cancellation);
        await CheckAsync(response, cancellation);
        using var data = JsonDocument.Parse(await response.Content.ReadAsStringAsync(cancellation));
        return data.RootElement.GetProperty("data").EnumerateArray().Select(x => x.GetProperty("id").GetString() ?? "").Where(x => x.Length > 0).ToArray();
    }

    public async Task<string> CompleteAsync(string model, ModelRequest request, CancellationToken cancellation)
    {
        var parts = new List<object> { new { type = "text", text = request.Input } };
        var images = request.Images ?? (request.Screenshot is null ? Array.Empty<byte[]>() : new[] { request.Screenshot });
        foreach (var image in images)
            parts.Add(new { type = "image_url", image_url = new { url = "data:image/png;base64," + Convert.ToBase64String(image) } });
        object content = images.Count == 0 ? request.Input : parts;
        var messages = new object[] { new { role = "system", content = request.Instructions }, new { role = "user", content } };
        using var response = await client.PostAsJsonAsync("chat/completions", new { model, messages, stream = false }, cancellation);
        await CheckAsync(response, cancellation);
        using var data = JsonDocument.Parse(await response.Content.ReadAsStringAsync(cancellation));
        var choice = data.RootElement.GetProperty("choices")[0];
        var text = choice.GetProperty("message").GetProperty("content").GetString();
        if (string.IsNullOrWhiteSpace(text)) throw new InvalidDataException("The server returned no answer. Check the model and chat template.");
        return text;
    }

    private static async Task CheckAsync(HttpResponseMessage response, CancellationToken cancellation)
    {
        if (response.IsSuccessStatusCode) return;
        var detail = await response.Content.ReadAsStringAsync(cancellation);
        throw new HttpRequestException($"Model server returned {(int)response.StatusCode}: {detail[..Math.Min(1500, detail.Length)]}");
    }
    public void Dispose() => client.Dispose();
}
