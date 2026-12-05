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
        menu.Items.AddRange([status, new Forms.ToolStripSeparator(), signIn,
            new Forms.ToolStripMenuItem("Open folder", null, (_, _) => OpenFolder()),
            new Forms.ToolStripMenuItem("Quit", null, (_, _) => quit())]);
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
            await SyncRoot.RegisterAsync(plan.SyncRootId, plan.Root, plan.DisplayName);
            engine = new SyncEngine(api, plan.Root, plan.StatePath, me.Name, plan.OfflineIdleDays,
                (text, needsSignIn) => dispatcher.BeginInvoke(() => Show(text, needsSignIn)));
            engine.Start();
            Show($"Signed in as {me.Name}");
        } catch (LoginRequiredException) {
            Show("Sign in to see your Ledge Top files", needsSignIn: true);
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
            if (engine is null) await ConnectAsync(); else Show("Signed in");
        } catch (Exception) {
            Show("Sign-in didn't finish. Try again.", needsSignIn: true);
        } finally { signIn.Enabled = true; }
    }

    private void OpenFolder()
    {
        if (Directory.Exists(plan.Root)) Process.Start(new ProcessStartInfo("explorer.exe") { ArgumentList = { plan.Root } });
    }

    public void Dispose()
    {
        icon.Visible = false;
        icon.Dispose();
        engine?.Dispose();
        api?.Dispose();
    }
}
