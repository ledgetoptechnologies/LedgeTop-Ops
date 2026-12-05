using System.Windows;
using LedgeTop.Files.Backends;

namespace LedgeTop.Files;

/// <summary>
/// Ledge Top Files runs as a tray app that keeps the Ledge Top folder in File Explorer in sync. The earlier download
/// window (MainWindow, FilesSession) is no longer opened. Developer builds also accept --settings &lt;path&gt; and
/// --unregister (removes this copy's sync root and exits).
/// </summary>
public partial class App : Application
{
    private SyncTray? tray;

    protected override async void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
        var compiled = ReleaseProfiles.Compiled(typeof(App).Assembly);
        SyncPlan plan;
        try {
            plan = SyncSetup.Choose(compiled, e.Args, Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), AppContext.BaseDirectory, ReleaseProfiles.For);
        } catch (Exception) {
            MessageBox.Show("Ledge Top Files couldn't start on this PC. Restart it, and if this keeps happening, ask your Ledge Top contact.", "Ledge Top Files");
            Shutdown(1);
            return;
        }
        if (!compiled.Packaged && e.Args.Contains("--unregister")) {
            // Developer cleanup: empty this PC's copy (nothing reaches the server), unregister, remove the folder.
            try {
                await SyncRoot.RegisterAsync(plan.SyncRootId, plan.Root, plan.DisplayName);
                WindowsDownload.Sync.SyncEngine.ClearLocal(plan.Root);
                SyncRoot.Unregister(plan.SyncRootId);
                Directory.Delete(plan.Root);
            } catch (Exception) { Shutdown(1); return; }
            Shutdown(0);
            return;
        }
        tray = new SyncTray(plan, () => Shutdown(0));
        await tray.StartAsync();
    }

    protected override void OnExit(ExitEventArgs e)
    {
        tray?.Dispose();
        base.OnExit(e);
    }
}
