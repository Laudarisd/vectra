using System.Diagnostics;
using System.Text;
using System.Text.Json;

namespace Vectra.Core;

// Runs one approved command for the agent and returns its exit code and output.
public static class CommandRunner
{
    // The most output characters kept from each stream.
    private const int MaxOutputCharacters = 24_000;

    // Words that mark an environment variable as a likely credential.
    private static readonly string[] SecretMarkers = ["API_KEY", "TOKEN", "SECRET", "PASSWORD"];

    // Ask for approval, start the process, and wait up to two minutes for it to finish.
    public static async Task<string> RunAsync(
        string root, string executable, string[] arguments, Func<string, bool> approve, CancellationToken cancellation)
    {
        if (string.IsNullOrWhiteSpace(executable) || arguments.Length > 100)
            throw new ArgumentException("Invalid executable or argument count.");

        // Do not claim that a working directory is a security sandbox.
        var description = "Run an unsandboxed process?\n\nWorking directory: " + root + "\n" +
            JsonSerializer.Serialize(new { executable, arguments }, new JsonSerializerOptions { WriteIndented = true }) +
            "\n\nThis process runs with your Windows permissions. It can access files outside the workspace and the network. Its output is sent to the selected AI provider.";
        if (!approve(description))
            return "Denied by user.";
        cancellation.ThrowIfCancellationRequested();

        using var process = Process.Start(BuildStartInfo(root, executable, arguments))
            ?? throw new IOException("Could not start the process.");
        process.StandardInput.Close();
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
        timeout.CancelAfter(TimeSpan.FromMinutes(2));
        var output = DrainAsync(process.StandardOutput, timeout.Token);
        var errors = DrainAsync(process.StandardError, timeout.Token);
        try
        {
            await process.WaitForExitAsync(timeout.Token);
            return $"Exit code {process.ExitCode}\n{await output}\n{await errors}";
        }
        catch
        {
            await StopAsync(process, output, errors);
            cancellation.ThrowIfCancellationRequested();
            if (timeout.IsCancellationRequested)
                return "FAILED: process exceeded the two-minute limit; termination was requested.";
            throw;
        }
    }

    // Describe a hidden process whose input and output are captured.
    private static ProcessStartInfo BuildStartInfo(string root, string executable, string[] arguments)
    {
        var start = new ProcessStartInfo(executable)
        {
            WorkingDirectory = root,
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            RedirectStandardInput = true,
            CreateNoWindow = true
        };
        foreach (var argument in arguments)
            start.ArgumentList.Add(argument);

        // Remove common inherited credential variables; this is not full credential isolation.
        var secretKeys = start.Environment.Keys
            .Where(key => SecretMarkers.Any(marker => key.Contains(marker, StringComparison.OrdinalIgnoreCase)))
            .ToArray();
        foreach (var key in secretKeys)
            start.Environment.Remove(key);
        return start;
    }

    // Kill the process and its children, then let both output readers finish.
    private static async Task StopAsync(Process process, Task<string> output, Task<string> errors)
    {
        try
        {
            if (!process.HasExited)
                process.Kill(entireProcessTree: true);
        }
        catch
        {
        }
        try
        {
            await Task.WhenAll(output, errors);
        }
        catch
        {
        }
    }

    // Read a stream to its end but keep only the first part of the text.
    private static async Task<string> DrainAsync(StreamReader reader, CancellationToken cancellation)
    {
        var buffer = new char[4096];
        var result = new StringBuilder();
        var truncated = false;
        int read;
        while ((read = await reader.ReadAsync(buffer.AsMemory(), cancellation)) > 0)
        {
            var take = Math.Min(read, Math.Max(0, MaxOutputCharacters - result.Length));
            if (take > 0)
                result.Append(buffer, 0, take);
            truncated |= take < read;
        }
        return result + (truncated ? "\n[Output truncated]" : "");
    }
}
