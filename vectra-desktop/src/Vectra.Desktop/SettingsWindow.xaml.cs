using System.Diagnostics;
using System.IO;
using System.Windows;
using System.Windows.Controls;
using Vectra.Codex;
using Vectra.Core;

namespace Vectra.Desktop;

public partial class SettingsWindow : Window
{
    public string EnginePath => PathBox.Text.Trim();
    public string Token => TokenBox.Password;
    public ModelSettings Settings { get; private set; }
    public string Action { get; private set; } = "connect";
    public SettingsWindow(string path, string account, ModelSettings settings, string token)
    {
        Settings = settings;
        InitializeComponent(); PathBox.Text = path; AccountText.Text = account;
        EndpointBox.Text = settings.Endpoint; RemoteModelBox.Text = settings.RemoteModel; RuntimeBox.Text = string.IsNullOrWhiteSpace(settings.RuntimePath) ? FindRuntime() : settings.RuntimePath;
        ModelPathBox.Text = settings.ModelPath; ProjectorBox.Text = settings.ProjectorPath; TokenBox.Password = token;
        VisionBox.IsChecked = settings.Vision; GpuBox.Text = settings.GpuLayers.ToString(); ContextBox.Text = settings.ContextSize.ToString();
        ProviderBox.SelectedIndex = settings.Provider == "Local" ? 1 : settings.Provider == "Remote" ? 2 : 0;
    }
    private static string FindRuntime()
    {
        var bundled = Path.Combine(AppContext.BaseDirectory, "engine", "llama-server.exe");
        if (File.Exists(bundled)) return bundled;
        foreach (var folder in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator))
        {
            try { var candidate = Path.Combine(folder.Trim('"'), "llama-server.exe"); if (File.Exists(candidate)) return candidate; } catch (ArgumentException) { }
        }
        return "";
    }
    private void ProviderChanged(object sender, SelectionChangedEventArgs e)
    {
        if (AccountPanel is null || LocalPanel is null || RemotePanel is null || VisionBox is null) return;
        AccountPanel.Visibility = ProviderBox.SelectedIndex == 0 ? Visibility.Visible : Visibility.Collapsed;
        LocalPanel.Visibility = ProviderBox.SelectedIndex == 1 ? Visibility.Visible : Visibility.Collapsed;
        RemotePanel.Visibility = ProviderBox.SelectedIndex == 2 ? Visibility.Visible : Visibility.Collapsed;
        VisionBox.Visibility = ProviderBox.SelectedIndex == 0 ? Visibility.Collapsed : Visibility.Visible;
    }
    private void Pick(TextBox box, string filter)
    {
        var picker = new Microsoft.Win32.OpenFileDialog { Filter = filter };
        if (picker.ShowDialog(this) == true) box.Text = picker.FileName;
    }
    private void Browse(object sender, RoutedEventArgs e) => Pick(PathBox, "Executables|*.exe");
    private void BrowseModel(object sender, RoutedEventArgs e) => Pick(ModelPathBox, "GGUF models|*.gguf");
    private void BrowseProjector(object sender, RoutedEventArgs e) => Pick(ProjectorBox, "GGUF projectors|*.gguf");
    private void BrowseRuntime(object sender, RoutedEventArgs e) => Pick(RuntimeBox, "Executables|*.exe");
    private async void TestRemote(object sender, RoutedEventArgs e)
    {
        var button = (Button)sender; button.IsEnabled = false; TestStatus.Text = "Connecting to your server...";
        try
        {
            if (!ConfirmHttp()) { TestStatus.Text = "Cancelled."; return; }
            using var provider = new CompatibleModelProvider(EndpointBox.Text.Trim(), Token);
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
            var models = await provider.ListModelsAsync(timeout.Token);
            var selected = RemoteModelBox.Text; RemoteModelBox.ItemsSource = models; RemoteModelBox.Text = models.Contains(selected) ? selected : models.FirstOrDefault() ?? selected;
            TestStatus.Text = $"Connected. {models.Length} model(s) available.";
        }
        catch (Exception ex) { TestStatus.Text = ex.Message; }
        finally { button.IsEnabled = true; }
    }
    private bool ConfirmHttp() => !EndpointBox.Text.TrimStart().StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
        MessageBox.Show(this, "This connection is unencrypted. Continue only on a trusted network. Any access key and shared context may be visible in transit.", "Remote server", MessageBoxButton.YesNo, MessageBoxImage.Warning) == MessageBoxResult.Yes;
    private void Finish(string action)
    {
        var kind = ProviderBox.SelectedIndex == 1 ? "Local" : ProviderBox.SelectedIndex == 2 ? "Remote" : "ChatGPT";
        if (!int.TryParse(GpuBox.Text, out var gpu) || gpu < 0 || !int.TryParse(ContextBox.Text, out var context) || context < 512 || context > 262144) { MessageBox.Show(this, "GPU layers must be nonnegative; context size must be 512 to 262144."); return; }
        if (kind == "Remote" && (string.IsNullOrWhiteSpace(RemoteModelBox.Text) || !ConfirmHttp())) return;
        Settings = new() { Provider = kind, Endpoint = EndpointBox.Text.Trim(), RemoteModel = RemoteModelBox.Text.Trim(), RuntimePath = RuntimeBox.Text.Trim(), ModelPath = ModelPathBox.Text.Trim(), ProjectorPath = ProjectorBox.Text.Trim(), Vision = VisionBox.IsChecked == true, GpuLayers = gpu, ContextSize = context };
        Action = action; DialogResult = true;
    }
    private void Save(object sender, RoutedEventArgs e) => Finish("connect");
    private void Login(object sender, RoutedEventArgs e) => Finish("login");
    private void CancelLogin(object sender, RoutedEventArgs e) => Finish("cancel");
    private void Logout(object sender, RoutedEventArgs e) => Finish("logout");
    private static void Open(string target) => Process.Start(new ProcessStartInfo(target) { UseShellExecute = true });
    private void OpenReleases(object sender, RoutedEventArgs e) => Open("https://github.com/openai/codex/releases");
    private void OpenRuntime(object sender, RoutedEventArgs e) => Open("https://github.com/ggml-org/llama.cpp/releases");
    private void OpenRepository(object sender, RoutedEventArgs e) => Open("https://github.com/Laudarisd/vectra");
    private void OpenData(object sender, RoutedEventArgs e) => Open(Path.GetDirectoryName(CodexConnection.Home)!);
}
