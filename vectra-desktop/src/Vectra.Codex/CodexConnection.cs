using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text.Json;

namespace Vectra.Codex;

// The official app-server owns authentication, model selection, tools and conversation storage.
public sealed class CodexConnection : IDisposable
{
    private Process? process;
    private readonly ConcurrentDictionary<long, TaskCompletionSource<JsonElement>> pending = new();
    private readonly SemaphoreSlim writer = new(1);
    private long sequence;
    public event Action<string, JsonElement>? Notification;
    public event Func<string, JsonElement, JsonElement, Task<object>>? Request;
    public event Action<string>? Disconnected;
    public bool Running => process is { HasExited: false };
    public static string Home => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "VectraDesktopUI", "codex");

    public async Task StartAsync(string executable)
    {
        if (Running) return;
        Directory.CreateDirectory(Home);
        var info = new ProcessStartInfo(executable) { UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true, WorkingDirectory = Home };
        info.StandardOutputEncoding = System.Text.Encoding.UTF8;
        info.StandardErrorEncoding = System.Text.Encoding.UTF8;
        info.StandardInputEncoding = new System.Text.UTF8Encoding(false);
        info.ArgumentList.Add("app-server");
        info.Environment["CODEX_HOME"] = Home;
        foreach (var key in new[] { "OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL" }) info.Environment.Remove(key);
        process = Process.Start(info) ?? throw new InvalidOperationException("Could not start Codex.");
        var current = process;
        _ = Task.Run(async () => { try { while (await current.StandardError.ReadLineAsync() is not null) { } } catch (IOException) { } });
        _ = ReadAsync(current);
        try
        {
            await CallAsync("initialize", new { clientInfo = new { name = "vectra_desktop_ui", title = "VectraDesktopUI", version = "0.0.1-beta" } });
            await SendAsync(new { method = "initialized" });
        }
        catch { Dispose(); throw; }
    }

    public async Task<JsonElement> CallAsync(string method, object parameters)
    {
        var id = Interlocked.Increment(ref sequence);
        var completion = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
        pending[id] = completion;
        try
        {
            await SendAsync(new { method, id, @params = parameters });
            return await completion.Task.WaitAsync(TimeSpan.FromSeconds(90));
        }
        finally { pending.TryRemove(id, out _); }
    }

    private async Task SendAsync(object message)
    {
        await writer.WaitAsync();
        try
        {
            if (!Running) throw new InvalidOperationException("Codex is not running. Reconnect in Settings.");
            await process!.StandardInput.WriteLineAsync(JsonSerializer.Serialize(message));
            await process.StandardInput.FlushAsync();
        }
        finally { writer.Release(); }
    }

    private async Task ReadAsync(Process current)
    {
        string reason = "Codex app-server stopped.";
        try
        {
            while (await current.StandardOutput.ReadLineAsync() is { } line)
            {
                using var document = JsonDocument.Parse(line);
                var message = document.RootElement.Clone();
                if (message.TryGetProperty("method", out var method))
                {
                    var name = method.GetString() ?? "";
                    var parameters = message.TryGetProperty("params", out var p) ? p : default;
                    if (message.TryGetProperty("id", out var requestId)) _ = AnswerAsync(name, parameters, requestId);
                    else Notification?.Invoke(name, parameters);
                }
                else if (message.TryGetProperty("id", out var id) && id.TryGetInt64(out var number) && pending.TryRemove(number, out var tcs))
                {
                    if (message.TryGetProperty("error", out var error)) tcs.TrySetException(new InvalidOperationException(error.ToString()));
                    else if (message.TryGetProperty("result", out var result)) tcs.TrySetResult(result);
                    else tcs.TrySetException(new InvalidDataException("Missing RPC result."));
                }
            }
        }
        catch (Exception ex) { reason = "Codex connection ended: " + ex.Message; }
        finally
        {
            if (ReferenceEquals(current, process))
            {
                foreach (var item in pending.Values) item.TrySetException(new IOException(reason));
                Disconnected?.Invoke(reason);
            }
        }
    }

    private async Task AnswerAsync(string method, JsonElement parameters, JsonElement id)
    {
        try
        {
            if (Request is null) throw new InvalidOperationException("No request handler available.");
            var result = await Request(method, parameters, id);
            await SendAsync(new { id, result });
        }
        catch (Exception ex)
        {
            try { await SendAsync(new { id, error = new { code = -32603, message = ex.Message } }); } catch { }
        }
    }

    public void Dispose()
    {
        var current = process;
        process = null;
        foreach (var item in pending.Values) item.TrySetException(new IOException("Codex disconnected."));
        if (current is null) return;
        try { if (!current.HasExited) current.Kill(true); } catch (InvalidOperationException) { }
        current.Dispose();
    }
}

public static class JsonFields
{
    public static JsonElement Field(this JsonElement value, string name) => value.ValueKind == JsonValueKind.Object && value.TryGetProperty(name, out var child) ? child : default;
    public static string Text(this JsonElement value, string name) => value.Field(name) is var child && child.ValueKind == JsonValueKind.String ? child.GetString() ?? "" : "";
    public static IEnumerable<JsonElement> Items(this JsonElement value) => value.ValueKind == JsonValueKind.Array ? value.EnumerateArray().ToArray() : [];
}
