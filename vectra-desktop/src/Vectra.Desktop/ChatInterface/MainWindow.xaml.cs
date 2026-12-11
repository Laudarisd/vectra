using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Threading;
using Vectra.Codex;
using Vectra.Core;

namespace Vectra.Desktop;

// The main window. This file holds the shared state, start-up, shutdown and small helpers;
// the other MainWindow.*.cs files each hold one job (chat, history, workspace, screens, ...).
public partial class MainWindow : Window
{
    // Windows message sent when a registered global shortcut is pressed.
    private const int HotKeyMessage = 0x0312;

    // Our own number for the capture shortcut.
    private const int HotKeyId = 31;

    // Ctrl + Shift, without repeating while the keys are held down.
    private const uint HotKeyModifiers = 0x4000 | 0x0002 | 0x0004;

    // The Space key.
    private const uint HotKeySpace = 0x20;

    // Connection to the Codex app-server used for ChatGPT account mode.
    private readonly CodexConnection engine = new();

    // Rescans the workspace every five seconds while tracking is on.
    private readonly DispatcherTimer timer = new() { Interval = TimeSpan.FromSeconds(5) };

    // Conversations listed in the left panel.
    private readonly List<HistoryEntry> history = [];

    // Answer boxes that are still receiving streamed text, by Codex item ID.
    private readonly Dictionary<string, TextBox> answers = [];

    // Paths of files the user attached to the next message.
    private readonly List<string> attachments = [];

    // Paths of the saved screen captures.
    private readonly List<string> screenPaths = [];

    // Starts and stops llama-server for local models.
    private readonly LocalModelRuntime localRuntime = new();

    // The saved AI connection choices.
    private ModelSettings modelSettings = new();

    // The connected local or remote model; null when not connected.
    private CompatibleModelProvider? ownProvider;

    // Cancels the running local/remote model task when Stop is pressed.
    private CancellationTokenSource? ownCancellation;

    // The remote server access key; kept in memory only.
    private string remoteToken = "";

    // Saved local/remote model conversations and the file they live in.
    private readonly ModelConversationStore ownStore;
    private List<SavedConversation> ownHistory = [];

    // The local/remote conversation that is open now.
    private SavedConversation? ownChat;

    // True when a local or remote model is selected instead of the ChatGPT account.
    private bool IsOwnModel => modelSettings.Provider != "ChatGPT";

    // True when the selected engine is connected and can take a prompt.
    private bool Ready => IsOwnModel ? ownProvider is not null : signedIn;

    // Folder for this app's settings, chats, captures and backups.
    private readonly string dataRoot = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "VectraDesktopUI");

    // The file that stores the AI connection choices.
    private string SettingsPath => Path.Combine(dataRoot, "model-settings.json");

    // The open project folder, the Codex thread and turn in progress, text read from the
    // captured window, and the ID of a sign-in that has been started.
    private string? workspace, threadId, turnId, focusedText, loginId;

    // Names of what was captured, for the model's context.
    private string captureTitle = "";

    // Path to codex.exe.
    private string executable = "";

    // State flags: a task is running, a scan is running, the ChatGPT account is signed in,
    // the history list is being refilled by code, the window is closing, a connect is in progress.
    private bool busy, scanning, signedIn, updatingHistory, closing, connecting;

    // The most recent workspace inventory.
    private WorkspaceSnapshot? snapshot;

    // The native window handle, needed for the global shortcut.
    private HwndSource? source;

    // Windows functions that turn the global capture shortcut on and off.
    [DllImport("user32.dll")]
    private static extern bool RegisterHotKey(nint hwnd, int id, uint modifiers, uint key);

    [DllImport("user32.dll")]
    private static extern bool UnregisterHotKey(nint hwnd, int id);

    // Load saved settings and chats, and listen for Codex events.
    public MainWindow()
    {
        InitializeComponent();
        Directory.CreateDirectory(dataRoot);
        modelSettings = ModelSettings.Load(SettingsPath);
        ownStore = new(Path.Combine(dataRoot, "own-model-conversations.json"));
        ownHistory = ownStore.Load();
        PopulateScreens();
        var config = Path.Combine(dataRoot, "engine-path.txt");
        executable = File.Exists(config) ? File.ReadAllText(config).Trim() : FindEngine();

        // Codex events arrive on a background thread; hand them to the UI thread.
        engine.Notification += (method, args) => Dispatcher.BeginInvoke(new Action(() => HandleEvent(method, args)));
        engine.Disconnected += message => Dispatcher.BeginInvoke(new Action(() => OnEngineDisconnected(message)));
        engine.Request += (method, args, _) => Dispatcher.InvokeAsync(() => HandleApproval(method, args)).Task;
        timer.Tick += async (_, _) =>
        {
            if (TrackBox.IsChecked == true)
                await ScanAsync(false);
        };
    }

    // Register the capture shortcut and connect to the saved engine.
    private async void OnLoaded(object sender, RoutedEventArgs e)
    {
        source = HwndSource.FromHwnd(new WindowInteropHelper(this).Handle);
        source?.AddHook(WindowMessage);
        if (source is not null && !RegisterHotKey(source.Handle, HotKeyId, HotKeyModifiers, HotKeySpace))
            Log("Global shortcut unavailable; use Capture screen instead.");
        timer.Start();
        if (IsOwnModel)
        {
            LoadOwnHistory();
            StatusLabel.Text = "Connect model in Settings";
            AccountLabel.Text = modelSettings.Provider + " model";
        }
        else if (File.Exists(executable))
        {
            await Guard(ConnectAsync);
        }
        else
        {
            StatusLabel.Text = "Choose an AI connection in Settings";
        }
    }

    // Ctrl+Shift+Space: capture the active application and bring Vectra to the front.
    private nint WindowMessage(nint hwnd, int message, nint wParam, nint lParam, ref bool handled)
    {
        if (message == HotKeyMessage && wParam == HotKeyId)
        {
            handled = true;
            try
            {
                CaptureCurrent();
                if (WindowState == WindowState.Minimized)
                    WindowState = WindowState.Normal;
                Activate();
                PromptBox.Focus();
            }
            catch (Exception ex)
            {
                Log(ex.Message);
            }
        }
        return 0;
    }

    // Run an action and show any error to the user instead of crashing.
    private async Task Guard(Func<Task> action)
    {
        try
        {
            await action();
        }
        catch (Exception ex)
        {
            if (closing)
                return;
            Log(ex.Message);
            StatusLabel.Text = "Action failed";
            MessageBox.Show(this, ex.Message, "VectraDesktopUI", MessageBoxButton.OK, MessageBoxImage.Warning);
        }
    }

    // Switch the buttons and status text between "working" and "idle".
    private void SetBusy(bool value)
    {
        busy = value;
        SendButton.IsEnabled = Ready && !busy;
        StopButton.IsEnabled = busy;
        NewButton.IsEnabled = FolderButton.IsEnabled = HistoryList.IsEnabled = !busy;
        StatusLabel.Text = busy ? "Working..." : Ready ? "Ready" : "Not connected";
    }

    // Add a time-stamped line to the Activity tab, keeping the box from growing forever.
    private void Log(string text)
    {
        if (ActivityBox.Text.Length > 90_000)
            ActivityBox.Text = ActivityBox.Text[^50_000..];
        ActivityBox.AppendText($"[{DateTime.Now:HH:mm:ss}] {text}\n");
        ActivityBox.ScrollToEnd();
    }

    // Put text on the clipboard; another program may be holding it for a moment.
    private static void CopyText(string value)
    {
        if (value.Length == 0)
            return;
        try
        {
            Clipboard.SetText(value);
        }
        catch (COMException)
        {
            MessageBox.Show("Clipboard is busy. Try again.");
        }
    }

    // Shorten long text and mark the cut with "…".
    private static string Truncate(string value, int maximum) => value.Length > maximum ? value[..maximum] + "…" : value;

    // Read the text of a saved Office document.
    private static string ReadOffice(string path) => OfficeDocumentReader.Read(path, CancellationToken.None);

    // True when a folder is, contains, or is inside Vectra's own data folder.
    private bool IsPrivateFolder(string path)
    {
        var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
        return root.Equals(dataRoot, StringComparison.OrdinalIgnoreCase)
            || root.StartsWith(dataRoot + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)
            || dataRoot.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
    }

    // Confirm closing during a running task, then stop every engine and the shortcut.
    private void OnClosing(object? sender, CancelEventArgs e)
    {
        if (busy && MessageBox.Show(this, "Stop the running agent and close? Completed file changes are not undone.", "Exit", MessageBoxButton.YesNo) != MessageBoxResult.Yes)
        {
            e.Cancel = true;
            return;
        }
        closing = true;
        ownCancellation?.Cancel();
        ownProvider?.Dispose();
        localRuntime.Dispose();
        timer.Stop();
        if (source is not null)
        {
            UnregisterHotKey(source.Handle, HotKeyId);
            source.RemoveHook(WindowMessage);
        }
        engine.Dispose();
    }
}
