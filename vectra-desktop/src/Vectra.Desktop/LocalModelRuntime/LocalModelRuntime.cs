using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using Vectra.Core;

namespace Vectra.Desktop;

// Start a user-selected llama-server process on loopback only.
public sealed class LocalModelRuntime : IDisposable
{
    // The model name llama-server is told to report.
    public const string ModelAlias = "vectra-local";

    // The running llama-server, or null when stopped.
    private Process? process;

    // Start llama-server with the chosen model and wait until it answers.
    public async Task<CompatibleModelProvider> StartAsync(ModelSettings settings, Action<string> log, CancellationToken cancellation)
    {
        Dispose();
        if (!File.Exists(settings.RuntimePath) || !File.Exists(settings.ModelPath) || !settings.ModelPath.EndsWith(".gguf", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Choose llama-server.exe and a GGUF model file in Settings.");
        if (settings.Vision && !File.Exists(settings.ProjectorPath))
            throw new InvalidOperationException("For local vision, choose the matching mmproj GGUF file.");

        var port = FindFreePort();
        process = Process.Start(BuildStartInfo(settings, port)) ?? throw new IOException("Could not start llama-server.");
        process.OutputDataReceived += (_, _) => { };
        process.ErrorDataReceived += (_, e) =>
        {
            // Only lines that mention an error are shown in the activity log.
            if (e.Data?.Contains("error", StringComparison.OrdinalIgnoreCase) == true)
                log(e.Data);
        };
        process.BeginOutputReadLine();
        process.BeginErrorReadLine();

        var provider = new CompatibleModelProvider($"http://127.0.0.1:{port}/v1");
        try
        {
            await WaitUntilReadyAsync(provider, cancellation);
            return provider;
        }
        catch
        {
            provider.Dispose();
            Dispose();
            throw;
        }
    }

    // Ask Windows for an unused port on this computer.
    private static int FindFreePort()
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        listener.Stop();
        return port;
    }

    // Build the llama-server command line from the saved settings.
    private static ProcessStartInfo BuildStartInfo(ModelSettings settings, int port)
    {
        var start = new ProcessStartInfo(settings.RuntimePath)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardError = true,
            RedirectStandardOutput = true,
            WorkingDirectory = Path.GetDirectoryName(settings.RuntimePath)!
        };
        string[] arguments =
        [
            "-m", settings.ModelPath,
            "--host", "127.0.0.1",
            "--port", port.ToString(),
            "--alias", ModelAlias,
            "-c", settings.ContextSize.ToString(),
            "-ngl", settings.GpuLayers.ToString()
        ];
        foreach (var argument in arguments)
            start.ArgumentList.Add(argument);
        if (settings.Vision)
        {
            start.ArgumentList.Add("--mmproj");
            start.ArgumentList.Add(settings.ProjectorPath);
        }
        return start;
    }

    // Check once a second, for up to five minutes, until the server lists the model.
    private async Task WaitUntilReadyAsync(CompatibleModelProvider provider, CancellationToken cancellation)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
        timeout.CancelAfter(TimeSpan.FromMinutes(5));
        while (true)
        {
            timeout.Token.ThrowIfCancellationRequested();
            if (process!.HasExited)
                throw new IOException("llama-server exited. Check runtime compatibility and available RAM/VRAM.");
            try
            {
                if ((await provider.ListModelsAsync(timeout.Token)).Contains(ModelAlias))
                    return;
            }
            catch (HttpRequestException)
            {
                // The server is still loading the model; try again.
            }
            await Task.Delay(1000, timeout.Token);
        }
    }

    // Stop llama-server and everything it started.
    public void Dispose()
    {
        if (process is null)
            return;
        try
        {
            if (!process.HasExited)
                process.Kill(true);
        }
        catch (InvalidOperationException)
        {
        }
        process.Dispose();
        process = null;
    }
}
