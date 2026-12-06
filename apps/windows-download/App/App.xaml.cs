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
            Shutdown(UnregisterDeveloperRoot(plan.SyncRootId, plan.Root));
            return;
        }
        tray = new SyncTray(plan, () => Shutdown(0));
        await tray.StartAsync();
    }

    /// <summary>
    /// Developer cleanup. Acts only on this app's own id for this Windows user, and only on a root this app registered there
    /// (with its recorded binding) at exactly <paramref name="root"/>, reached without a link; never on a plain folder or any
    /// other registration. It only unregisters: nothing is deleted, freed or sent, so every file that has its bytes
    /// here keeps them (freeing them first made Windows drop those files at unregister). 0 done (or nothing registered),
    /// 1 refused or failed.
    /// </summary>
    internal static int UnregisterDeveloperRoot(string id, string root)
    {
        try {
            var sid = System.Security.Principal.WindowsIdentity.GetCurrent().User!.Value;
            if (!id.StartsWith("LedgeTop.Files!" + sid + "!", StringComparison.Ordinal) && !id.StartsWith("LedgeTop.Files.Test!" + sid + "!", StringComparison.Ordinal))
                return Refuse("not this app's id for this user");
            if (SyncRoot.Registered(id) is not { } registered) return 0;
            if (registered.Binding is null) return Refuse("no binding recorded by this app"); // left alone
            if (!string.Equals(Path.TrimEndingDirectorySeparator(registered.Path), Path.TrimEndingDirectorySeparator(Path.GetFullPath(root)), StringComparison.OrdinalIgnoreCase)
                // The root itself is a Cloud Files placeholder once filled (a reparse point, not a link): only a junction or symlink counts there.
                || LedgeTop.WindowsDownload.Sync.SyncEngine.HasLink(Path.GetDirectoryName(registered.Path)!) || new DirectoryInfo(registered.Path).LinkTarget is not null)
                return Refuse($"registered at {registered.Path}, or behind a link"); // left alone
            SyncRoot.Unregister(id);
            return 0;
        } catch (Exception error) { return Refuse(error.GetType().Name + ": " + error.Message); }
    }

    /// <summary>Why the last developer unregister refused or failed (shown by the tests).</summary>
    internal static string? UnregisterRefusal;
    private static int Refuse(string why) { UnregisterRefusal = why; return 1; }

    protected override void OnExit(ExitEventArgs e)
    {
        tray?.Dispose();
        base.OnExit(e);
    }
}
