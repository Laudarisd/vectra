using System.Diagnostics;
using System.IO;
using System.Windows;
using System.Windows.Controls;
using Vectra.Codex;
using Vectra.Core;

namespace Vectra.Desktop;

// The Settings dialog: choose the AI connection and its options.
public partial class SettingsWindow : Window
{
    // The codex.exe path typed or picked by the user.
    public string EnginePath => PathBox.Text.Trim();

    // The remote server access key; kept in memory only, never saved.
    public string Token => TokenBox.Password;

    // The settings to save when the dialog closes with OK.
    public ModelSettings Settings { get; private set; }

    // What the main window should do next: "connect", "login", "cancel" or "logout".
    public string Action { get; private set; } = "connect";

    // Fill the dialog with the current values.
    public SettingsWindow(string path, string account, ModelSettings settings, string token)
    {
        Settings = settings;
        InitializeComponent();
        PathBox.Text = path;
        AccountText.Text = account;
        EndpointBox.Text = settings.Endpoint;
        RemoteModelBox.Text = settings.RemoteModel;
        RuntimeBox.Text = string.IsNullOrWhiteSpace(settings.RuntimePath) ? FindRuntime() : settings.RuntimePath;
        ModelPathBox.Text = settings.ModelPath;
        ProjectorBox.Text = settings.ProjectorPath;
        TokenBox.Password = token;
        VisionBox.IsChecked = settings.Vision;
        GpuBox.Text = settings.GpuLayers.ToString();
        ContextBox.Text = settings.ContextSize.ToString();
        ProviderBox.SelectedIndex = settings.Provider == "Local" ? 1 : settings.Provider == "Remote" ? 2 : 0;
    }

    // Look for llama-server.exe next to the app, then on the PATH.
    private static string FindRuntime()
    {
        var bundled = Path.Combine(AppContext.BaseDirectory, "engine", "llama-server.exe");
        if (File.Exists(bundled))
            return bundled;
        foreach (var folder in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator))
        {
            try
            {
                var candidate = Path.Combine(folder.Trim('"'), "llama-server.exe");
                if (File.Exists(candidate))
                    return candidate;
            }
            catch (ArgumentException)
            {
            }
        }
        return "";
    }

    // Show only the panel for the selected provider (0 = ChatGPT, 1 = Local, 2 = Remote).
    private void ProviderChanged(object sender, SelectionChangedEventArgs e)
    {
        // This event can fire while the window is still loading, before the panels exist.
        if (AccountPanel is null || LocalPanel is null || RemotePanel is null || VisionBox is null)
            return;
        AccountPanel.Visibility = ProviderBox.SelectedIndex == 0 ? Visibility.Visible : Visibility.Collapsed;
        LocalPanel.Visibility = ProviderBox.SelectedIndex == 1 ? Visibility.Visible : Visibility.Collapsed;
        RemotePanel.Visibility = ProviderBox.SelectedIndex == 2 ? Visibility.Visible : Visibility.Collapsed;
        VisionBox.Visibility = ProviderBox.SelectedIndex == 0 ? Visibility.Collapsed : Visibility.Visible;
    }

    // Let the user pick a file and put its path in a text box.
    private void Pick(TextBox box, string filter)
    {
        var picker = new Microsoft.Win32.OpenFileDialog { Filter = filter };
        if (picker.ShowDialog(this) == true)
            box.Text = picker.FileName;
    }

    // Browse buttons: each fills one path box.
    private void Browse(object sender, RoutedEventArgs e) => Pick(PathBox, "Executables|*.exe");
    private void BrowseModel(object sender, RoutedEventArgs e) => Pick(ModelPathBox, "GGUF models|*.gguf");
    private void BrowseProjector(object sender, RoutedEventArgs e) => Pick(ProjectorBox, "GGUF projectors|*.gguf");
    private void BrowseRuntime(object sender, RoutedEventArgs e) => Pick(RuntimeBox, "Executables|*.exe");

    // Contact the remote server and load its model list into the model box.
    private async void TestRemote(object sender, RoutedEventArgs e)
    {
        var button = (Button)sender;
        button.IsEnabled = false;
        TestStatus.Text = "Connecting to your server...";
        try
        {
            if (!ConfirmHttp())
            {
                TestStatus.Text = "Cancelled.";
                return;
            }
            using var provider = new CompatibleModelProvider(EndpointBox.Text.Trim(), Token);
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
            var models = await provider.ListModelsAsync(timeout.Token);

            // Keep the typed model if the server offers it; otherwise pick the first one.
            var selected = RemoteModelBox.Text;
            RemoteModelBox.ItemsSource = models;
            RemoteModelBox.Text = models.Contains(selected) ? selected : models.FirstOrDefault() ?? selected;
            TestStatus.Text = $"Connected. {models.Length} model(s) available.";
        }
        catch (Exception ex)
        {
            TestStatus.Text = ex.Message;
        }
        finally
        {
            button.IsEnabled = true;
        }
    }

    // Warn before using an unencrypted http:// address; returns true to continue.
    private bool ConfirmHttp()
    {
        if (!EndpointBox.Text.TrimStart().StartsWith("http://", StringComparison.OrdinalIgnoreCase))
            return true;
        var answer = MessageBox.Show(
            this,
            "This connection is unencrypted. Continue only on a trusted network. Any access key and shared context may be visible in transit.",
            "Remote server",
            MessageBoxButton.YesNo,
            MessageBoxImage.Warning);
        return answer == MessageBoxResult.Yes;
    }

    // Check the typed values, store them, and close the dialog with the chosen action.
    private void Finish(string action)
    {
        var kind = ProviderBox.SelectedIndex == 1 ? "Local" : ProviderBox.SelectedIndex == 2 ? "Remote" : "ChatGPT";
        if (!int.TryParse(GpuBox.Text, out var gpu) || gpu < 0 ||
            !int.TryParse(ContextBox.Text, out var context) || context < 512 || context > 262144)
        {
            MessageBox.Show(this, "GPU layers must be nonnegative; context size must be 512 to 262144.");
            return;
        }
        if (kind == "Remote" && (string.IsNullOrWhiteSpace(RemoteModelBox.Text) || !ConfirmHttp()))
            return;
        Settings = new()
        {
            Provider = kind,
            Endpoint = EndpointBox.Text.Trim(),
            RemoteModel = RemoteModelBox.Text.Trim(),
            RuntimePath = RuntimeBox.Text.Trim(),
            ModelPath = ModelPathBox.Text.Trim(),
            ProjectorPath = ProjectorBox.Text.Trim(),
            Vision = VisionBox.IsChecked == true,
            GpuLayers = gpu,
            ContextSize = context
        };
        Action = action;
        DialogResult = true;
    }

    // Buttons that close the dialog, each with its own action.
    private void Save(object sender, RoutedEventArgs e) => Finish("connect");
    private void Login(object sender, RoutedEventArgs e) => Finish("login");
    private void CancelLogin(object sender, RoutedEventArgs e) => Finish("cancel");
    private void Logout(object sender, RoutedEventArgs e) => Finish("logout");

    // Open a web page or folder with the default Windows program.
    private static void Open(string target) => Process.Start(new ProcessStartInfo(target) { UseShellExecute = true });

    // Link buttons: download pages, the project page and the local data folder.
    private void OpenReleases(object sender, RoutedEventArgs e) => Open("https://github.com/openai/codex/releases");
    private void OpenRuntime(object sender, RoutedEventArgs e) => Open("https://github.com/ggml-org/llama.cpp/releases");
    private void OpenRepository(object sender, RoutedEventArgs e) => Open("https://github.com/Laudarisd/vectra");
    private void OpenData(object sender, RoutedEventArgs e) => Open(Path.GetDirectoryName(CodexConnection.Home)!);
}
