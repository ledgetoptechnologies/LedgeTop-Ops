using System.Windows;
using LedgeTop.Files.Backends;

namespace LedgeTop.Files;

/// <summary>
/// Ledge Top Files runs as a tray app that keeps the Ledge Top folder in File Explorer in sync. Developer builds also
/// accept --settings &lt;path&gt; and --unregister (see <see cref="UnregisterDeveloperRoot"/>).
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
            Shutdown(UnregisterDeveloperRoot(plan.SyncRootId));
            return;
        }
        tray = new SyncTray(plan, () => Shutdown(0));
        await tray.StartAsync();
    }

    /// <summary>
    /// Developer cleanup. Acts only on a root this app registered under <paramref name="id"/> (with its recorded binding),
    /// never on a plain folder, and only unregisters it: nothing is deleted, freed or sent, so every file that has its bytes
    /// here keeps them (freeing them first made Windows drop those files at unregister). 0 done (or nothing registered),
    /// 1 refused or failed.
    /// </summary>
    internal static int UnregisterDeveloperRoot(string id)
    {
        try {
            if (SyncRoot.Registered(id) is not { } registered) return 0;
            if (registered.Binding is null) return 1; // not recorded by this app: left alone
            SyncRoot.Unregister(id);
            return 0;
        } catch (Exception) { return 1; }
    }

    protected override void OnExit(ExitEventArgs e)
    {
        tray?.Dispose();
        base.OnExit(e);
    }
}
