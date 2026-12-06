using System.Diagnostics;
using System.Windows.Threading;
using LedgeTop.Files.Backends;
using LedgeTop.WindowsDownload;
using LedgeTop.WindowsDownload.Sync;
using Forms = System.Windows.Forms;

namespace LedgeTop.Files;

/// <summary>The whole UI: a tray icon with a status line, Sign in, Open folder and Quit.</summary>
public sealed class SyncTray : IDisposable
{
    private readonly SyncPlan plan;
    private readonly Dispatcher dispatcher = Dispatcher.CurrentDispatcher;
    private readonly Forms.NotifyIcon icon;
    private readonly Forms.ToolStripMenuItem status, signIn;
    private FilesApi? api;
    private SyncEngine? engine;
    private bool connecting;

    public SyncTray(SyncPlan plan, Action quit)
    {
        this.plan = plan;
        status = new Forms.ToolStripMenuItem("Starting") { Enabled = false };
        signIn = new Forms.ToolStripMenuItem("Sign in", null, async (_, _) => await SignInAsync()) { Visible = false };
        var menu = new Forms.ContextMenuStrip();
        var quitting = new Forms.ToolStripMenuItem("Quit");
        quitting.Click += async (_, _) => {
            quitting.Enabled = false;
            try { await QuitAsync(engine, quit); } finally { quitting.Enabled = true; }
        };
        menu.Items.AddRange([status, new Forms.ToolStripSeparator(), signIn,
            new Forms.ToolStripMenuItem("Open folder", null, (_, _) => OpenFolder()), quitting]);
        icon = new Forms.NotifyIcon { Icon = System.Drawing.SystemIcons.Application, Text = plan.DisplayName, ContextMenuStrip = menu, Visible = true };
        icon.DoubleClick += (_, _) => OpenFolder();
    }

    public async Task StartAsync()
    {
        if (plan.Problem is { } problem) { Show(problem); return; }
        await ConnectAsync();
    }

    private void Show(string text, bool needsSignIn = false)
    {
        status.Text = text;
        icon.Text = text.Length > 60 ? text[..60] : text;
        signIn.Visible = needsSignIn && plan.Session is not null;
    }

    private async Task ConnectAsync()
    {
        if (connecting || engine is not null) return;
        connecting = true;
        try {
            Show("Connecting");
            api ??= plan.CreateApi!();
            var me = await api.MeAsync();
            api.BindTo(me.Id); // a later sign-in as anyone else stops this API instead of reaching this folder
            var binding = SyncRoot.Binding(api.Origin, me.Id);
            await SyncRoot.RegisterAsync(plan.SyncRootId, plan.Root, plan.DisplayName, binding);
            var started = new SyncEngine(api, plan.Root, plan.StatePath, binding, me.Name, plan.OfflineIdleDays,
                (text, needsSignIn) => dispatcher.BeginInvoke(() => Show(text, needsSignIn)), plan.Controls);
            try { started.Start(); } catch { started.Dispose(); throw; }
            engine = started;
            Show($"Signed in as {me.Name}");
        } catch (LoginRequiredException) {
            Show("Sign in to see your Ledge Top files", needsSignIn: true);
        } catch (SyncRootMismatchException error) {
            Show(error.Message); // never connected: the other account's folder is neither shown from the server nor changed
        } catch (AccountChangedException) {
            Show("You're signed in as a different person than before. Quit Ledge Top Files and start it again.");
        } catch (FilesApiException error) when (error.Status == 403) {
            Show("This account isn't set up for Ledge Top files. Ask your Ledge Top contact.");
        } catch (HttpRequestException) {
            Show("Can't reach Ledge Top. Trying again in a minute.");
            RetryLater();
        } catch (Exception error) {
            Show("Ledge Top Files couldn't start its folder: " + error.Message);
        } finally { connecting = false; }
    }

    private void RetryLater()
    {
        var timer = new DispatcherTimer { Interval = TimeSpan.FromMinutes(1) };
        timer.Tick += async (_, _) => { timer.Stop(); await ConnectAsync(); };
        timer.Start();
    }

    private async Task SignInAsync()
    {
        signIn.Enabled = false;
        try {
            Show("Finish signing in in your browser", needsSignIn: true);
            await plan.Session!.ExplicitLoginAsync();
            api?.Renew(); // the new sign-in's token, not the one cached before it
            if (engine is null) await ConnectAsync();
            else { await api!.MeAsync(); engine.Resume(); } // checks the new sign-in is the same person; an account switch stays latched
        } catch (AccountChangedException) {
            Show("You signed in as a different person than this folder belongs to. Syncing has stopped so the two accounts' files don't mix. Quit Ledge Top Files and sign in as the right person.");
        } catch (Exception) {
            Show("Sign-in didn't finish. Try again.", needsSignIn: true);
        } finally { signIn.Enabled = true; }
    }

    private void OpenFolder()
    {
        if (Directory.Exists(plan.Root)) Process.Start(new ProcessStartInfo("explorer.exe") { ArgumentList = { plan.Root } });
    }

    /// <summary>Quit: the engine stops first (off the UI thread); the app ends only once it has. If it couldn't yet (work
    /// still running, Windows refused the disconnect) it said why, stays running, and Quit again retries.</summary>
    internal static async Task<bool> QuitAsync(SyncEngine? engine, Action quit)
    {
        if (engine is not null) await Task.Run(engine.Dispose);
        if (engine is { Stopped: false }) return false;
        quit();
        return true;
    }

    public void Dispose()
    {
        engine?.Dispose(); // before the icon goes, so a refusal is still shown
        icon.Visible = false;
        icon.Dispose();
        if (engine is null || engine.Stopped) api?.Dispose(); // work still running keeps its API until the process ends
    }
}
