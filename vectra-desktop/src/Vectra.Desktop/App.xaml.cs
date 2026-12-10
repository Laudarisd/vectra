using System.Threading;
using System.Windows;

namespace Vectra.Desktop;

public partial class App : Application
{
    private Mutex? instanceLock;
    private bool ownsLock;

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

    protected override void OnExit(ExitEventArgs e)
    {
        if (ownsLock) instanceLock?.ReleaseMutex();
        instanceLock?.Dispose();
        base.OnExit(e);
    }
}
