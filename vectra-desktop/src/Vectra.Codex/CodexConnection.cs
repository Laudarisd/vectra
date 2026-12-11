using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text;
using System.Text.Json;

namespace Vectra.Codex;

// The official app-server owns authentication, model selection, tools and conversation storage.
public sealed class CodexConnection : IDisposable
{
    // The running codex.exe app-server, or null when disconnected.
    private Process? process;

    // Calls that are waiting for a reply, by request number.
    private readonly ConcurrentDictionary<long, TaskCompletionSource<JsonElement>> pending = new();

    // Lets only one message be written to the process at a time.
    private readonly SemaphoreSlim writer = new(1);

    // The number given to the most recent request.
    private long sequence;

    // Raised for server messages that need no reply (method name, parameters).
    public event Action<string, JsonElement>? Notification;

    // Raised when the server asks a question, such as an approval (method, parameters, request id).
    public event Func<string, JsonElement, JsonElement, Task<object>>? Request;

    // Raised with a reason when the connection ends.
    public event Action<string>? Disconnected;

    // True while the app-server process is alive.
    public bool Running => process is { HasExited: false };

    // Codex keeps its sign-in and threads in this app-specific folder.
    public static string Home => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "VectraDesktopUI", "codex");

    // Start "codex app-server" and complete the opening handshake.
    public async Task StartAsync(string executable)
    {
        if (Running)
            return;
        Directory.CreateDirectory(Home);
        process = Process.Start(BuildStartInfo(executable)) ?? throw new InvalidOperationException("Could not start Codex.");
        var current = process;
        _ = Task.Run(() => DiscardErrorsAsync(current));
        _ = ReadAsync(current);
        try
        {
            await CallAsync("initialize", new { clientInfo = new { name = "vectra_desktop_ui", title = "VectraDesktopUI", version = "0.0.1-beta" } });
            await SendAsync(new { method = "initialized" });
        }
        catch
        {
            Dispose();
            throw;
        }
    }

    // Describe a hidden process that talks UTF-8 JSON lines over its standard streams.
    private static ProcessStartInfo BuildStartInfo(string executable)
    {
        var info = new ProcessStartInfo(executable)
        {
            UseShellExecute = false,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
            WorkingDirectory = Home
        };
        info.StandardOutputEncoding = Encoding.UTF8;
        info.StandardErrorEncoding = Encoding.UTF8;
        info.StandardInputEncoding = new UTF8Encoding(false);
        info.ArgumentList.Add("app-server");
        info.Environment["CODEX_HOME"] = Home;

        // API-key variables are removed so Codex uses the ChatGPT account sign-in.
        foreach (var key in new[] { "OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL" })
            info.Environment.Remove(key);
        return info;
    }

    // Keep reading the error stream so the process never blocks on a full pipe.
    private static async Task DiscardErrorsAsync(Process current)
    {
        try
        {
            while (await current.StandardError.ReadLineAsync() is not null)
            {
            }
        }
        catch (IOException)
        {
        }
    }

    // Send a request and wait up to 90 seconds for its result.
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
        finally
        {
            pending.TryRemove(id, out _);
        }
    }

    // Write one JSON message as a single line.
    private async Task SendAsync(object message)
    {
        await writer.WaitAsync();
        try
        {
            if (!Running)
                throw new InvalidOperationException("Codex is not running. Reconnect in Settings.");
            await process!.StandardInput.WriteLineAsync(JsonSerializer.Serialize(message));
            await process.StandardInput.FlushAsync();
        }
        finally
        {
            writer.Release();
        }
    }

    // Read messages from the server until the process output ends.
    private async Task ReadAsync(Process current)
    {
        string reason = "Codex app-server stopped.";
        try
        {
            while (await current.StandardOutput.ReadLineAsync() is { } line)
            {
                using var document = JsonDocument.Parse(line);
                Dispatch(document.RootElement.Clone());
            }
        }
        catch (Exception ex)
        {
            reason = "Codex connection ended: " + ex.Message;
        }
        finally
        {
            // Only report the end if this process is still the current one.
            if (ReferenceEquals(current, process))
            {
                foreach (var item in pending.Values)
                    item.TrySetException(new IOException(reason));
                Disconnected?.Invoke(reason);
            }
        }
    }

    // Route one message: a server request, a notification, or the reply to one of our calls.
    private void Dispatch(JsonElement message)
    {
        if (message.TryGetProperty("method", out var method))
        {
            var name = method.GetString() ?? "";
            var parameters = message.TryGetProperty("params", out var p) ? p : default;
            if (message.TryGetProperty("id", out var requestId))
                _ = AnswerAsync(name, parameters, requestId);
            else
                Notification?.Invoke(name, parameters);
        }
        else if (message.TryGetProperty("id", out var id) && id.TryGetInt64(out var number) && pending.TryRemove(number, out var tcs))
        {
            if (message.TryGetProperty("error", out var error))
                tcs.TrySetException(new InvalidOperationException(error.ToString()));
            else if (message.TryGetProperty("result", out var result))
                tcs.TrySetResult(result);
            else
                tcs.TrySetException(new InvalidDataException("Missing RPC result."));
        }
    }

    // Answer a server request with the handler's result, or with an error.
    private async Task AnswerAsync(string method, JsonElement parameters, JsonElement id)
    {
        try
        {
            if (Request is null)
                throw new InvalidOperationException("No request handler available.");
            var result = await Request(method, parameters, id);
            await SendAsync(new { id, result });
        }
        catch (Exception ex)
        {
            try
            {
                await SendAsync(new { id, error = new { code = -32603, message = ex.Message } });
            }
            catch
            {
            }
        }
    }

    // Stop the process and fail every call that is still waiting.
    public void Dispose()
    {
        var current = process;
        process = null;
        foreach (var item in pending.Values)
            item.TrySetException(new IOException("Codex disconnected."));
        if (current is null)
            return;
        try
        {
            if (!current.HasExited)
                current.Kill(true);
        }
        catch (InvalidOperationException)
        {
        }
        current.Dispose();
    }
}
