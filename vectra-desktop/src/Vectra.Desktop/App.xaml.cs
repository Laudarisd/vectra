using System.Windows;

namespace Vectra.Desktop;

// Application start-up: allows one running copy and opens the main window.
public partial class App : Application
{
    // A named Windows lock that only one running copy of the app can hold.
    private Mutex? instanceLock;

    // True when this copy holds the lock.
    private bool ownsLock;

    // Open the main window, or exit if the app is already running.
    protected override void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
        // Keep one Vectra instance per Windows user session.
        instanceLock = new Mutex(true, "Local\\VectraDesktopUI", out ownsLock);
        if (!ownsLock)
        {
            MessageBox.Show("VectraDesktopUI is already running. Use Ctrl + Shift + Space to open it.", "Vectra");
            Shutdown();
            return;
        }
        try
        {
            MainWindow = new MainWindow();
            MainWindow.Show();
        }
        catch (Exception error)
        {
            MessageBox.Show("Vectra could not start: " + error.Message, "Startup error");
            Shutdown(1);
        }
    }

    // Release the single-instance lock when the app closes.
    protected override void OnExit(ExitEventArgs e)
    {
        if (ownsLock)
            instanceLock?.ReleaseMutex();
        instanceLock?.Dispose();
        base.OnExit(e);
    }
}
