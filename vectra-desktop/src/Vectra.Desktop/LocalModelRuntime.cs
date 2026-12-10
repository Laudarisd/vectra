using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using Vectra.Core;

namespace Vectra.Desktop;

// Start a user-selected llama-server process on loopback only.
public sealed class LocalModelRuntime : IDisposable
{
    private Process? process;
    public async Task<CompatibleModelProvider> StartAsync(ModelSettings settings, Action<string> log, CancellationToken cancellation)
    {
        Dispose();
        if (!File.Exists(settings.RuntimePath) || !File.Exists(settings.ModelPath) || !settings.ModelPath.EndsWith(".gguf", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Choose llama-server.exe and a GGUF model file in Settings.");
        if (settings.Vision && !File.Exists(settings.ProjectorPath)) throw new InvalidOperationException("For local vision, choose the matching mmproj GGUF file.");
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start(); var port = ((IPEndPoint)listener.LocalEndpoint).Port; listener.Stop();
        var start = new ProcessStartInfo(settings.RuntimePath) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardError = true, RedirectStandardOutput = true, WorkingDirectory = Path.GetDirectoryName(settings.RuntimePath)! };
        foreach (var arg in new[] { "-m", settings.ModelPath, "--host", "127.0.0.1", "--port", port.ToString(), "--alias", "vectra-local", "-c", settings.ContextSize.ToString(), "-ngl", settings.GpuLayers.ToString() }) start.ArgumentList.Add(arg);
        if (settings.Vision) { start.ArgumentList.Add("--mmproj"); start.ArgumentList.Add(settings.ProjectorPath); }
        process = Process.Start(start) ?? throw new IOException("Could not start llama-server.");
        process.OutputDataReceived += (_, _) => { }; process.ErrorDataReceived += (_, e) => { if (e.Data?.Contains("error", StringComparison.OrdinalIgnoreCase) == true) log(e.Data); };
        process.BeginOutputReadLine(); process.BeginErrorReadLine();
        var provider = new CompatibleModelProvider($"http://127.0.0.1:{port}/v1");
        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation); timeout.CancelAfter(TimeSpan.FromMinutes(5));
            while (true)
            {
                timeout.Token.ThrowIfCancellationRequested();
                if (process.HasExited) throw new IOException("llama-server exited. Check runtime compatibility and available RAM/VRAM.");
                try { if ((await provider.ListModelsAsync(timeout.Token)).Contains("vectra-local")) return provider; }
                catch (HttpRequestException) { }
                await Task.Delay(1000, timeout.Token);
            }
        }
        catch { provider.Dispose(); Dispose(); throw; }
    }
    public void Dispose()
    {
        if (process is null) return;
        try { if (!process.HasExited) process.Kill(true); } catch (InvalidOperationException) { }
        process.Dispose(); process = null;
    }
}
