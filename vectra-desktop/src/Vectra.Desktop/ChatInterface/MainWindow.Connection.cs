using System.Diagnostics;
using System.IO;
using System.Windows;
using Vectra.Codex;
using Vectra.Core;

namespace Vectra.Desktop;

// Connecting to an engine: the ChatGPT account (Codex), a local model or a remote server.
public partial class MainWindow
{
    // Look for codex.exe next to the app, then on the PATH.
    private static string FindEngine()
    {
        var bundled = Path.Combine(AppContext.BaseDirectory, "engine", "codex.exe");
        if (File.Exists(bundled))
            return bundled;
        foreach (var path in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator))
        {
            try
            {
                var candidate = Path.Combine(path.Trim('"'), "codex.exe");
                if (File.Exists(candidate))
                    return candidate;
            }
            catch (ArgumentException)
            {
            }
        }
        return "";
    }

    // Start the Codex app-server and read the signed-in account.
    private async Task ConnectAsync()
    {
        if (connecting)
            return;
        connecting = true;
        try
        {
            if (!File.Exists(executable))
                throw new FileNotFoundException("Select the official Windows codex.exe in Settings.");
            StatusLabel.Text = "Connecting…";
            await engine.StartAsync(executable);
            await ReadAccountAsync();
        }
        finally
        {
            connecting = false;
        }
    }

    // Ask Codex who is signed in and update the labels and history to match.
    private async Task ReadAccountAsync()
    {
        var result = await engine.CallAsync("account/read", new { refreshToken = false });
        var account = result.Field("account");
        signedIn = account.Text("type") == "chatgpt";
        AccountLabel.Text = signedIn ? $"{account.Text("email")} · {account.Text("planType")}" : "Sign in with ChatGPT in Settings";
        StatusLabel.Text = signedIn ? "Ready" : "Not signed in";
        SetBusy(busy);
        if (signedIn && !busy)
        {
            await LoadHistoryAsync();
        }
        else if (!signedIn)
        {
            history.Clear();
            FilterHistory();
        }
    }

    // The Codex process ended; show it unless a local/remote model is in use.
    private void OnEngineDisconnected(string message)
    {
        signedIn = false;
        if (IsOwnModel)
            return;
        threadId = turnId = null;
        SetBusy(false);
        StatusLabel.Text = message;
        AccountLabel.Text = "Disconnected";
    }

    // Settings button: show the dialog, then apply what the user chose.
    private async void OpenSettings(object sender, RoutedEventArgs e)
    {
        if (busy)
        {
            Log("Stop the active turn before changing accounts.");
            return;
        }
        var dialog = new SettingsWindow(executable, AccountLabel.Text, modelSettings, remoteToken) { Owner = this };
        if (dialog.ShowDialog() != true)
            return;
        await Guard(() => ApplySettingsAsync(dialog));
    }

    // Save the new settings and connect the selected engine.
    private async Task ApplySettingsAsync(SettingsWindow dialog)
    {
        var previous = modelSettings;
        modelSettings = dialog.Settings;
        remoteToken = dialog.Token;
        modelSettings.Save(SettingsPath);
        if (previous != modelSettings)
            ResetChat();
        if (IsOwnModel)
        {
            await ConnectOwnModelAsync();
            return;
        }

        // ChatGPT account mode: stop any local/remote model first.
        ownProvider?.Dispose();
        ownProvider = null;
        localRuntime.Dispose();
        if (!string.Equals(executable, dialog.EnginePath, StringComparison.OrdinalIgnoreCase))
        {
            engine.Dispose();
            signedIn = false;
            ResetChat();
            executable = dialog.EnginePath;
            File.WriteAllText(Path.Combine(dataRoot, "engine-path.txt"), executable);
        }
        await ConnectAsync();
        if (dialog.Action == "login")
        {
            await StartLoginAsync();
        }
        else if (dialog.Action == "cancel" && !string.IsNullOrEmpty(loginId))
        {
            await engine.CallAsync("account/login/cancel", new { loginId });
            loginId = null;
        }
        else if (dialog.Action == "logout")
        {
            await engine.CallAsync("account/logout", new { });
            ResetChat();
            await ReadAccountAsync();
        }
    }

    // Stop Codex and connect the local or remote model chosen in Settings.
    private async Task ConnectOwnModelAsync()
    {
        engine.Dispose();
        signedIn = false;
        ownProvider?.Dispose();
        ownProvider = null;
        localRuntime.Dispose();
        SetBusy(false);
        LoadOwnHistory();
        AccountLabel.Text = modelSettings.Provider + " model";
        StatusLabel.Text = "Connecting model...";
        SetBusy(true);
        ownCancellation = new();
        try
        {
            var isLocal = modelSettings.Provider == "Local";
            if (isLocal)
                ownProvider = await localRuntime.StartAsync(modelSettings, message => Dispatcher.BeginInvoke(new Action(() => Log(message))), ownCancellation.Token);
            else
                ownProvider = await ConnectRemoteAsync(ownCancellation.Token);
            AccountLabel.Text = modelSettings.Provider + " - " + (isLocal ? Path.GetFileName(modelSettings.ModelPath) : modelSettings.RemoteModel);
        }
        finally
        {
            ownCancellation.Dispose();
            ownCancellation = null;
            SetBusy(false);
        }
    }

    // Connect to the remote server and make sure it offers the chosen model.
    private async Task<CompatibleModelProvider> ConnectRemoteAsync(CancellationToken cancellation)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
        timeout.CancelAfter(TimeSpan.FromSeconds(20));
        var candidate = new CompatibleModelProvider(modelSettings.Endpoint, remoteToken);
        try
        {
            var models = await candidate.ListModelsAsync(timeout.Token);
            if (!models.Contains(modelSettings.RemoteModel))
                throw new InvalidOperationException("Model is not listed by your server. Use Test connection in Settings.");
            return candidate;
        }
        catch
        {
            candidate.Dispose();
            throw;
        }
    }

    // Ask Codex for a ChatGPT sign-in page and open it in the browser.
    private async Task StartLoginAsync()
    {
        var response = await engine.CallAsync("account/login/start", new { type = "chatgpt" });
        loginId = response.Text("loginId");
        var auth = response.Text("authUrl");
        if (!IsOfficialSignInUrl(auth))
            throw new InvalidOperationException("Codex did not return an expected HTTPS sign-in URL.");
        Process.Start(new ProcessStartInfo(auth) { UseShellExecute = true });
        StatusLabel.Text = "Finish sign-in in browser";
    }

    // Only open HTTPS pages on openai.com or chatgpt.com (or their subdomains).
    private static bool IsOfficialSignInUrl(string address)
    {
        if (!Uri.TryCreate(address, UriKind.Absolute, out var url) || url.Scheme != "https")
            return false;
        return url.Host == "openai.com"
            || url.Host.EndsWith(".openai.com", StringComparison.OrdinalIgnoreCase)
            || url.Host == "chatgpt.com"
            || url.Host.EndsWith(".chatgpt.com", StringComparison.OrdinalIgnoreCase);
    }
}
