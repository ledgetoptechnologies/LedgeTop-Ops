using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using LedgeTop.Files;
using LedgeTop.WindowsDownload.Sync;
using Windows.Storage;
using Windows.Storage.Provider;
using static LedgeTop.WindowsDownload.Sync.CloudFilesApi;

/// <summary>
/// The sync engine on real temporary sync roots on this PC (Cloud Files callbacks, placeholders, exclusive handles),
/// against an in-process fake files-sync. Every root is registered under a "LedgeTop.Files.Test!" id in a new temp
/// folder and removed again by <see cref="CleanUpAsync"/>.
/// </summary>
internal static class SyncRootTests
{
    public static IEnumerable<(string Name, Func<Task> Run)> Groups => [
        ("real root: folders fill once (population flag), only when opened (never by the client's checks), and files download their exact bytes", Population),
        ("real root: links inside the root, at the root and at the control files are refused and never followed", Links),
        ("real root: a path through a junction, a second name (hard link) or a control file is refused; the root can't be renamed while syncing", Aliases),
        ("real root: an item replaced by a folder just before its upload is decided again on its own handle", Replacement),
        ("real root: a filtered or denied server answer never removes or empties anything here", Filtered),
        ("real root: another account or server never sees or changes the folder; a mid-run account switch stops syncing", AccountSwitch),
        ("real root: a remote delete never removes a file open for saving; the save survives as a conflict copy", SaveRacesDelete),
        ("real root: a server update or free-up-space never dehydrates a file open for saving; the save survives", SaveRacesDehydrate),
        ("real root: a failing conflict rename or revert puts the original back with its bytes; a failed upload stays pending, even over a restart", ConflictFailures),
        ("real root: a download whose server doesn't answer is stopped by the client's 40-second limit, inside Windows' 60-second timeout; the file still downloads after", Cancellation),
        ("real root: an odd-sized file downloads to its last byte; a body failing after the first chunk fails only the rest, and a reopen finishes it", FetchFailures),
        ("real root: a folder that fills while a local item has a server name keeps it, checks it as a change and is marked filled only once the name shows the server's item", PopulationCollision),
        ("real root: a delete and a rename the server took but Windows didn't confirm move no records, and checking the folders again puts them right", AckRefused),
        ("real root: a step-aside save (Word's ~WRL files) holds back the check meanwhile but never overwrites the server: the new file is a conflict copy, also after a restart", TemporarySave),
        ("real root: an accepted delete or move changes records only once a check sees it; a spelling-only pass, a folder missing here or a filtered listing under a never-opened folder doesn't settle a change", AckPending),
        ("real root: a server change of capitals marks the file in sync again only if it is unchanged on the renaming handle; an edit before or during it is uploaded", CaseRenameEdits),
        ("real root: a folder moved twice before a check carries its records (and its filled subfolders) once seen at the end, also with the second ACK held (accepted or refused) and the old parent removed here or on the server, a late server answer or an expiry pass meanwhile, and a delete on the server still applies after a move there and back (also of a folder never opened, and keeping the newest use), also with the later step checked first; a gone ancestor, also with a file under its name, settles its children and a filtered one doesn't; a due check left unfinished isn't \"Up to date\"", MovesAndStatus),
        ("real root: a program saving a temporary file straight over the original uploads over the version it showed; a server edit meanwhile makes a conflict copy", DirectReplace),
        ("real root: a first listing with a name Windows can't hold or two names differing in capitals shows the rest and isn't marked filled until it can be", ColdCollisions),
        ("real root: a server update to a file someone has open shows an error, not \"Up to date\", until it is applied", BusyRefresh),
        ("real root: a server item whose placeholder can't be created stays an error on every check until it shows; the client retries it also in a filtered folder, drops the retry for a folder moved away or replaced by a file, an older retry or a parent's check never clears newer failed work, and the client's own retry repairs it", FailedCreate),
        ("real root: a server change of capitals or of file/folder type is followed here; a changed item and two names differing in capitals are kept and shown as errors", CaseAndType),
        ("real root: a kept-offline file the server updates takes the new version and is downloaded again", PinnedRefresh),
        ("real root: a failed upload is retried with no new event; a stuck item shows an error while other checks pass; \"Up to date\" only once it succeeds", RetryStatus),
        ("real root: a filled folder whose records were lost is found and compared again; a kept-offline folder never opened is filled by the client", Rediscovery),
        ("real root: opening a file from another program counts as keep-offline activity, the client's own opens don't; an expired folder frees its open files once closed", ActivityAndRelease),
        ("real root: shutdown refuses new work at once (a listing Windows already ended gets nothing), answers in-flight downloads, and tray Quit keeps a refused disconnect owned until a retry succeeds", Shutdown),
        ("real root: --clear-test-root takes only a leftover run root, never another folder, a link or a registered sync root", ClearRefusals),
        ("real root: developer --unregister acts only on our own id, recorded binding and exact root folder, and deletes nothing", Unregister),
    ];

    // Windows doesn't list sync roots registered under %TEMP% (seen on 26300), so test roots live in one folder in the profile.
    // Everything a run makes lives in its own new folder; cleanup removes only what this run made (this is a real profile).
    private static readonly string TestParent = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "LedgeTop sync tests");
    private static readonly string TestBase = Path.Combine(TestParent, "run-" + Guid.NewGuid().ToString("N")[..12]);
    private static readonly string Sid = WindowsIdentity.GetCurrent().User!.Value;
    private static readonly List<Fixture> Fixtures = [];
    private static readonly List<string> MadeLinks = [], RawIds = [], Folders = [];

    private static void Assert(bool value, string message) { if (!value) throw new Exception(message); }

    private static async Task Throws<T>(Func<Task> action, string what) where T : Exception
    {
        try { await action(); } catch (T) { return; }
        throw new Exception(what + " did not fail with " + typeof(T).Name);
    }

    private static async Task Until(Func<bool> condition, string what, int seconds = 15)
    {
        var clock = Stopwatch.StartNew();
        while (!condition()) {
            if (clock.Elapsed > TimeSpan.FromSeconds(seconds)) throw new Exception("Timed out: " + what);
            await Task.Delay(50);
        }
    }

    private static string NewFolder()
    {
        var folder = Path.Combine(TestBase, "ltsync-real-" + Guid.NewGuid().ToString("N")[..12]);
        Directory.CreateDirectory(folder);
        lock (Folders) Folders.Add(folder);
        return folder;
    }

    /// <summary>A directory junction (no privilege needed). Only our own validated temp paths reach cmd.</summary>
    private static void Junction(string link, string target)
    {
        foreach (var path in new[] { link, target })
            Assert(Regex.IsMatch(path, @"\A[A-Za-z]:[\\A-Za-z0-9._ -]+\z") && path.StartsWith(TestBase, StringComparison.OrdinalIgnoreCase), "unsafe junction path");
        var start = new ProcessStartInfo("cmd.exe") { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true,
            Arguments = "/d /c mklink /J \"" + link + "\" \"" + target + "\"" };
        using var process = Process.Start(start)!;
        process.WaitForExit();
        Assert(process.ExitCode == 0, "mklink failed");
        lock (MadeLinks) MadeLinks.Add(link);
    }

    private static bool IsDehydrated(string path) => (File.GetAttributes(path) & Dehydrated) != 0;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateHardLinkW(string link, string existing, nint security);

    private static void HardLink(string link, string existing) =>
        Assert(link.StartsWith(TestBase, StringComparison.OrdinalIgnoreCase) && existing.StartsWith(TestBase, StringComparison.OrdinalIgnoreCase)
            && CreateHardLinkW(link, existing, 0), "hard link failed");

    private sealed class Fixture
    {
        public readonly string Id = "LedgeTop.Files.Test!" + Sid + "!" + Guid.NewGuid().ToString("N")[..8];
        public readonly string Folder = NewFolder();
        public readonly FakeServer Server = new();
        public readonly ConcurrentQueue<string> Statuses = new();
        public FilesApi Api = null!;
        public SyncEngine? Engine;
        public Anchor Anchor = null!;
        public string Root => Path.Combine(Folder, "root");
        public string StatePath => Path.Combine(Folder, "state", "sync-state.json");
        public string Pending => Path.Combine(Folder, "state", "pending");
        public string Binding => SyncRoot.Binding(Api.Origin, "staff-a");
        public string Local(string name) => Path.Combine(Root, name);

        public static async Task<Fixture> StartAsync(Action<FakeServer> seed)
        {
            var fixture = new Fixture();
            lock (Fixtures) Fixtures.Add(fixture);
            seed(fixture.Server);
            fixture.Api = fixture.NewApi();
            await SyncRoot.RegisterAsync(fixture.Id, fixture.Root, "LedgeTop Files Test", fixture.Binding);
            fixture.Api.BindTo("staff-a");
            fixture.StartEngine();
            fixture.Anchor = new Anchor(fixture.Root);
            return fixture;
        }

        public FilesApi NewApi() => new(new Uri("http://127.0.0.1:9"), "Cf-Access-Jwt-Assertion", (_, _) => Task.FromResult(Server.Token), Server);

        public void StartEngine(IReadOnlyCollection<string>? controls = null)
        {
            Engine = new SyncEngine(Api, Root, StatePath, Binding, "Ana", 14, (text, _) => Statuses.Enqueue(text), controls) { HoldBackground = true };
            Engine.Start();
        }

        /// <summary>Runs one conflict copy the way the engine does, with the engine told these renames are its own.</summary>
        public async Task<string> ConflictCopyAsync(string path, Action<string>? revert)
        {
            var marked = new List<string>();
            try {
                return (await SyncEngine.KeepConflictCopyAsync(Anchor, Pending, Binding, path, "Ana", new DateTime(2026, 12, 5, 9, 0, 0), revert,
                    mine => { Engine!.Own[mine] = 0; marked.Add(mine); }, default)).Copy;
            } finally { foreach (var mine in marked) Engine!.Own.TryRemove(mine, out _); }
        }

        public void RealRevert(string path)
        {
            using var handle = Open(path, Anchor, WriteData | WriteAttributes, ShareNone);
            Revert(handle);
        }

        public string Why() => "[statuses: " + string.Join(" | ", Statuses) + "]";

        public bool NothingPending() => !Directory.Exists(Pending) || !Directory.EnumerateFiles(Pending).Any();
    }

    private static async Task<string[]> List(string folder) => (await Child.Run("list", folder)).Split('\n', StringSplitOptions.RemoveEmptyEntries);
    private static Task<string> Read(string path) => Child.Run("read", path);
    private static Task Write(string path, string text) => Child.Run("write", path, text);
    private static Task<Child.Hold> HoldAsync(string path, string access, string share, string? text = null) => Child.Hold.OpenAsync(TestBase, path, access, share, text);

    private static async Task Population()
    {
        var f = await Fixture.StartAsync(s => { s.Dir("A"); s.Dir("A/Sub"); s.Put("A/x.txt", "x in A"); s.Put("top.txt", "top bytes"); });
        // A root nobody opened yet: the client's checks don't list it either.
        Console.WriteLine($"  root before it is opened: attributes 0x{(int)File.GetAttributes(f.Root):X}, filled {f.Engine!.Records.IsPopulated("")}");
        await f.Engine.PollAsync(default); await f.Engine.PollAsync(default);
        Assert(f.Server.Lists.GetValueOrDefault("") == 0 && !f.Engine.Records.IsPopulated(""), "The client's checks listed or filled the root nobody opened.");
        var names = await List(f.Root);
        Assert(names.SequenceEqual(["A", "top.txt"]), "Root listing wrong: " + string.Join(",", names) + " " + f.Why());
        await List(f.Root); await List(f.Root);
        Assert(f.Server.Lists.GetValueOrDefault("") == 1, $"The root was listed {f.Server.Lists.GetValueOrDefault("")} times; a filled folder must not ask again.");
        Assert((await List(f.Local("A"))).SequenceEqual(["Sub", "x.txt"]) && f.Server.Lists.GetValueOrDefault("A") == 1, "Folder A filled wrongly.");
        await List(f.Local("A"));
        Assert(f.Server.Lists.GetValueOrDefault("A") == 1, "A filled folder asked again.");
        await f.Engine!.PollAsync(default); await f.Engine.PollAsync(default);
        Assert(f.Server.Lists.GetValueOrDefault("A/Sub") == 0 && !f.Engine.Records.IsPopulated("A/Sub"), "The client's checks listed or filled a folder nobody opened.");
        Assert(IsDehydrated(f.Local("top.txt")), "A new placeholder already had its bytes.");
        Assert(await Read(f.Local("top.txt")) == "top bytes" && !IsDehydrated(f.Local("top.txt")), "Downloaded bytes wrong.");
        using (var handle = Open(f.Local("top.txt"), f.Anchor)) Assert(Info(handle) is { InSync: true, Etag: var etag } && etag == f.Server.Etags["top.txt"], "Downloaded file not in sync.");
        Assert(f.Server.Changes.IsEmpty, "Reading changed the server: " + string.Join(",", f.Server.Changes));
    }

    private static async Task TemporarySave()
    {
        // A plain new file taking the name gets no callback, so nothing proves it replaces the version that stepped aside
        // (an abandoned aside followed by an unrelated file looks the same): it is kept as a conflict copy, nothing is lost.
        var f = await Fixture.StartAsync(s => { s.Put("doc.docx", "version 1"); s.Put("later.docx", "later v1"); });
        await List(f.Root);
        var doc = f.Local("doc.docx");
        Assert(await Read(doc) == "version 1", "The document didn't download.");
        await Child.Run("new", f.Local("~WRL0001.tmp"), "version 2");             // the new contents, under a temporary name
        await Child.Run("move", doc, f.Local("~WRL0002.tmp"));                    // the original steps aside
        Assert(!await f.Engine!.PollAsync(default), "A check held back by a save in progress counted as finished.");
        Assert(!File.Exists(doc), "A check during the save put the server's file back at the name the save is about to use. " + f.Why());
        Assert(f.Engine.State().Text != "Up to date", "A held-back check showed \"Up to date\".");
        await Child.Run("move", f.Local("~WRL0001.tmp"), doc);                    // a new file takes the name
        await Child.Run("delete", f.Local("~WRL0002.tmp"));
        await f.Engine.ReconcileAsync(doc, default);
        var copies = Directory.GetFiles(f.Root, "doc (conflict*");
        Assert(f.Server.Text("doc.docx") == "version 1" && copies.Length == 1 && await Read(copies[0]) == "version 2" && await Read(doc) == "version 1",
            "An unidentified file at the name overwrote the server, or its bytes weren't kept: " + f.Server.Text("doc.docx") + " " + f.Why());
        Assert(f.Server.Changes.All(c => c.StartsWith("PUT doc (conflict", StringComparison.Ordinal)) && f.Server.Changes.Count == 1, "Server changes: " + string.Join(", ", f.Server.Changes));
        // The same after a restart: the saved step-aside record never lends its version to whatever arrives.
        var later = f.Local("later.docx");
        Assert(await Read(later) == "later v1", "The second document didn't download.");
        await Child.Run("move", later, f.Local("~WRL0003.tmp"));
        f.Engine.Dispose();
        Assert(f.Engine.Stopped && f.Engine.Records.Base("later.docx") is not null, "The engine didn't stop, or the step-aside wasn't recorded. " + f.Why());
        f.StartEngine();
        await Child.Run("new", later, "unrelated bytes");
        await f.Engine!.ReconcileAsync(later, default);
        Assert(f.Server.Text("later.docx") == "later v1" && Directory.GetFiles(f.Root, "later (conflict*").Length == 1,
            "After a restart an unrelated file overwrote the server through a step-aside record. " + f.Why());
    }

    private static async Task CaseRenameEdits()
    {
        var f = await Fixture.StartAsync(s => { s.Put("same.txt", "same"); s.Put("dirty.txt", "dirty v1"); s.Put("late.txt", "late v1"); });
        await List(f.Root);
        foreach (var name in new[] { "same.txt", "dirty.txt", "late.txt" }) await Read(f.Local(name));
        void Respell(string from, string to) { // the server changes only the capitals; the version stays
            var bytes = f.Server.Files[from]; var etag = f.Server.Etags[from];
            f.Server.Remove(from); f.Server.Files[to] = bytes; f.Server.Etags[to] = etag;
        }
        Respell("same.txt", "Same.txt"); Respell("dirty.txt", "Dirty.txt"); Respell("late.txt", "Late.txt");
        await Write(f.Local("dirty.txt"), "my edit");                                   // edited before the check
        f.Engine!.BeforeChange = p => {                                                   // edited between the scan and the rename
            if (Path.GetFileName(p) == "late.txt") Child.Run("write", p, "late edit").GetAwaiter().GetResult();
        };
        var passed = await f.Engine.PollAsync(default);
        f.Engine.BeforeChange = null;
        var names = Directory.GetFileSystemEntries(f.Root).Select(Path.GetFileName).Order(StringComparer.Ordinal).ToList();
        Assert(names.SequenceEqual(["Dirty.txt", "Late.txt", "Same.txt"], StringComparer.Ordinal), "Names here: " + string.Join(", ", names) + " " + f.Why());
        using (var handle = Open(f.Local("Same.txt"), f.Anchor)) Assert(Info(handle) is { InSync: true }, "An unchanged respelled file wasn't in sync again.");
        foreach (var name in new[] { "Dirty.txt", "Late.txt" })
            using (var handle = Open(f.Local(name), f.Anchor)) Assert(Info(handle) is { InSync: false }, $"\"{name}\" was edited but marked in sync by the rename.");
        Assert(!passed && f.Server.Changes.IsEmpty, "A pass with edited files left for upload counted as finished, or changed the server: " + string.Join(", ", f.Server.Changes));
        await f.Engine.ReconcileAsync(f.Local("Dirty.txt"), default);
        await f.Engine.ReconcileAsync(f.Local("Late.txt"), default);
        Assert(f.Server.Text("Dirty.txt") == "my edit" && f.Server.Text("Late.txt") == "late edit" && f.Server.Text("Same.txt") == "same",
            "An edit wasn't uploaded over the version it was made on. " + f.Why() + " " + string.Join(", ", f.Server.Changes));
        Assert(await f.Engine.PollAsync(default), "Once uploaded, the next pass didn't finish. " + f.Why());
    }

    private static async Task MovesAndStatus()
    {
        var f = await Fixture.StartAsync(s => { s.Dir("A"); s.Dir("A/P"); s.Put("A/P/x.txt", "x"); s.Dir("A/P/Q"); s.Put("A/P/Q/y.txt", "y");
            s.Dir("B"); s.Dir("C"); s.Dir("E"); s.Dir("E/K"); s.Put("doc.docx", "v1");
            s.Dir("W"); s.Dir("W/P"); s.Dir("W/P/Q"); s.Put("W/P/Q/w.txt", "w"); s.Dir("D"); s.Dir("F"); s.Dir("R"); s.Dir("R/P"); s.Put("R/P/r.txt", "r"); s.Dir("R2");
            foreach (var (a, b, c) in new[] { ("M", "N", "O"), ("S", "T", "U"), ("X", "Y", "Y2"), ("G", "J", "J2"), ("K", "L", "L2") }) { s.Dir(a); s.Dir(a + "/P"); s.Dir(a + "/P/Q"); s.Put(a + "/P/Q/z.txt", "z"); s.Dir(b); s.Dir(c); } });
        await List(f.Root); await List(f.Local("A")); await List(f.Local("A/P")); await List(f.Local("A/P/Q")); await List(f.Local("B")); await List(f.Local("C")); await List(f.Local("E"));
        foreach (var a in new[] { "M", "S", "X", "G", "K", "W" }) { await List(f.Local(a)); await List(f.Local(a + "/P")); await List(f.Local(a + "/P/Q")); }
        foreach (var a in new[] { "D", "F", "R", "R2" }) await List(f.Local(a)); // R/P stays cold: never opened
        var used = DateTimeOffset.UtcNow.AddDays(-3);
        f.Engine!.Records.Touch("A/P", used);
        Assert(f.Engine.Records.IsPopulated("A/P") && f.Engine.Records.IsPopulated("A/P/Q"), "Setup: A/P wasn't filled.");
        // Moved twice before any check (A/P to B/P to C/P): the records follow once a check sees the same folder at the end.
        await Child.Run("movedir", f.Local("A/P"), f.Local("B/P"));
        await Child.Run("movedir", f.Local("B/P"), f.Local("C/P"));
        Assert(f.Server.Dirs.ContainsKey("C/P") && f.Engine.Records.IsPopulated("A/P"), "Setup: the server didn't take the moves, or records moved on the ACK.");
        await f.Engine.PollAsync(default);
        Assert(f.Engine.Records.IsPopulated("C/P") && f.Engine.Records.IsPopulated("C/P/Q") && !f.Engine.Records.IsPopulated("A/P") && !f.Engine.Records.IsPopulated("B/P")
            && f.Engine.Records.LastActivity("C/P") == used,
            $"The moved folder's records didn't follow it (its keep-offline clock would restart): filled [{string.Join("|", f.Engine.Records.Populated())}]. " + f.Why());
        // There and back (C/P to B/P to C/P), used at each name before a check: no hint is left behind, so a later delete
        // on the server still removes it here, and the newest use is kept.
        await Child.Run("movedir", f.Local("C/P"), f.Local("B/P"));
        f.Engine.Records.Touch("B/P", DateTimeOffset.UtcNow.AddDays(-2));
        await Child.Run("movedir", f.Local("B/P"), f.Local("C/P"));
        var newest = DateTimeOffset.UtcNow.AddDays(-1);
        f.Engine.Records.Touch("C/P", newest);
        await f.Engine.PollAsync(default);
        Assert(f.Engine.Records.IsPopulated("C/P") && f.Engine.Records.IsPopulated("C/P/Q") && f.Engine.Records.LastActivity("C/P") == newest,
            $"A folder moved there and back lost its records or its newest use (activity {f.Engine.Records.LastActivity("C/P")}): " + f.Why());
        foreach (var key in f.Server.Files.Keys.Where(k => k.StartsWith("C/P/")).ToList()) f.Server.Remove(key);
        foreach (var key in f.Server.Dirs.Keys.Where(k => k == "C/P" || k.StartsWith("C/P/")).ToList()) f.Server.Dirs.TryRemove(key, out _);
        for (var i = 0; i < 3 && Directory.Exists(f.Local("C/P")); i++) await f.Engine.PollAsync(default);
        Assert(!Directory.Exists(f.Local("C/P")) && !f.Engine.Records.IsPopulated("C/P"),
            "A server delete of a folder moved there and back was never applied here (a hint left behind vetoes it): " + f.Why());
        // The same, for a folder never opened (no check of its own): R/P to R2/P to R/P, then deleted on the server.
        Assert(!f.Engine.Records.IsPopulated("R/P") && f.Server.Lists.GetValueOrDefault("R/P") == 0, "A never-opened folder was filled by the client's checks.");
        await Child.Run("movedir", f.Local("R/P"), f.Local("R2/P"));
        await Child.Run("movedir", f.Local("R2/P"), f.Local("R/P"));
        await f.Engine.PollAsync(default);
        f.Server.Remove("R/P/r.txt"); f.Server.Dirs.TryRemove("R/P", out _);
        for (var i = 0; i < 3 && Directory.Exists(f.Local("R/P")); i++) await f.Engine.PollAsync(default);
        Assert(!Directory.Exists(f.Local("R/P")) && f.Server.Lists.GetValueOrDefault("R/P") == 0, "A server delete of a never-opened folder moved there and back was never applied here (or it was listed): " + f.Why());
        // W/P to D/P, where a due check of D finds it filled (records at D/P too), then D/P to F/P. The poll reaches the
        // later step (D/P) first: W/P's records and clock follow to F/P as well.
        var usedW = DateTimeOffset.UtcNow.AddDays(-4);
        f.Engine.Records.Touch("W/P", usedW);
        await Child.Run("movedir", f.Local("W/P"), f.Local("D/P"));
        await f.Engine.ReconcileAsync(f.Local("D"), default);
        Assert(f.Engine.Records.IsPopulated("D/P") && f.Engine.Records.IsPopulated("W/P/Q"), "Setup: D's check didn't find D/P filled, or W/P's records moved: " + f.Why());
        await Child.Run("movedir", f.Local("D/P"), f.Local("F/P"));
        await f.Engine.PollAsync(default);
        Assert(f.Engine.Records.IsPopulated("F/P") && f.Engine.Records.IsPopulated("F/P/Q") && f.Engine.Records.LastActivity("F/P") == usedW
            && !f.Engine.Records.Populated().Any(p => SyncState.Under(p, "W/P") || SyncState.Under(p, "D/P")),
            $"A move whose later step was checked first lost the original records: filled [{string.Join("|", f.Engine.Records.Populated())}]. " + f.Why());
        // A change pending under a folder that is then removed, and a file made under its name: settled once a full listing
        // further up lacks a folder by that name.
        f.Engine.Records.Unsettle("E/K");
        await Child.Run("rmdir", f.Local("E"));
        Assert(!f.Server.Dirs.ContainsKey("E"), "Setup: the server didn't take the delete.");
        f.Server.Put("E", "now a file");
        await f.Engine.PollAsync(default);
        Assert(f.Engine.Records.UnsettledAt("E/K") == 0 && f.Engine.Records.UnsettledAt("E") == 0, "A gone ancestor (a file now under its name) didn't settle its pending child: " + string.Join("|", f.Engine.Records.Unsettled()) + " " + f.Why());
        // A filtered listing further up proves nothing: the pending child stays until a full one does.
        f.Engine.Records.Unsettle("H/K");
        f.Server.Hidden["H"] = 0;
        await f.Engine.PollAsync(default);
        Assert(f.Engine.Records.UnsettledAt("H/K") != 0, "A filtered listing settled a pending child.");
        f.Server.Hidden.Clear();
        await f.Engine.PollAsync(default);
        Assert(f.Engine.Records.UnsettledAt("H/K") == 0, "A full listing without the folder didn't settle its pending child.");
        // A second move held before its ACK (M/P to N/P done, then N/P to O/P), and the old parent M removed meanwhile: a
        // check while it is held keeps the records (the folder is still at N/P); once Windows is told, they follow to O/P.
        string Filled() => string.Join("|", f.Engine.Records.Populated());
        var usedM = DateTimeOffset.UtcNow.AddDays(-2);
        f.Engine.Records.Touch("M/P", usedM);
        await Child.Run("movedir", f.Local("M/P"), f.Local("N/P"));
        await Child.Run("rmdir", f.Local("M"));
        var gate = new ManualResetEventSlim();
        var refuse = false;
        f.Engine.AckHook = c => { gate.Wait(TimeSpan.FromSeconds(60)); return refuse ? c with { Connection = c.Connection ^ 0x5A5A5A5A } : c; };
        var second = Child.Start("movedir", f.Local("N/P"), f.Local("O/P"));
        await Until(() => f.Server.Dirs.ContainsKey("O/P"), "the server to take the second move");
        await f.Engine.PollAsync(default);
        await f.Engine.ExpireAsync(default); // the daily expiry pass: M/P isn't pinned where it was, but its clock waits
        var heldKept = f.Engine.Records.IsPopulated("M/P") && f.Engine.Records.IsPopulated("M/P/Q") && f.Engine.Records.LastActivity("M/P") == usedM;
        var heldFilled = Filled();
        gate.Set(); // released before asserting, so a failure never leaves Windows' rename (and the test root) held
        Assert(heldKept, $"A check or expiry while the second move's ACK was held, or the old parent's removal, dropped the moved folder's records: [{heldFilled}]. " + f.Why());
        await second.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(60));
        f.Engine.AckHook = null;
        Assert(second.ExitCode == 0 && !Directory.Exists(f.Local("N/P")), "The held move failed here (a check made the target meanwhile?): " + await second.StandardOutput.ReadToEndAsync());
        await f.Engine.PollAsync(default);
        Assert(f.Engine.Records.IsPopulated("O/P") && f.Engine.Records.IsPopulated("O/P/Q") && f.Engine.Records.LastActivity("O/P") == usedM
            && !f.Engine.Records.IsPopulated("M/P") && !f.Engine.Records.IsPopulated("N/P"), $"The records didn't follow to O/P once the ACK went out: [{Filled()}]. " + f.Why());
        // From an already clean running tray: a due check that leaves work for later doesn't stay "Up to date".
        f.Engine.HoldBackground = false;
        await Until(() => f.Engine.State().Text == "Up to date", "the running tray to show \"Up to date\": " + f.Engine.State().Text, 30);
        await Child.Run("move", f.Local("doc.docx"), f.Local("~WRL0002.tmp")); // a step-aside: the check holds back the name
        await f.Engine.ReconcileAsync(f.Root, default);                        // what a due check of the folder runs
        Assert(f.Engine.State().Text != "Up to date", "A due check that held work back showed \"Up to date\".");
        f.Engine.HoldBackground = true;
        // The same with the second ACK refused (S/P to T/P done, T/P to U/P held, then refused): Windows keeps the folder at
        // T/P, and the records follow it there.
        var usedS = DateTimeOffset.UtcNow.AddDays(-1);
        f.Engine.Records.Touch("S/P", usedS);
        await Child.Run("movedir", f.Local("S/P"), f.Local("T/P"));
        gate.Reset(); refuse = true;
        f.Engine.AckHook = c => { gate.Wait(TimeSpan.FromSeconds(60)); return refuse ? c with { Connection = c.Connection ^ 0x5A5A5A5A } : c; };
        var refused = Child.Start("movedir", f.Local("T/P"), f.Local("U/P"));
        await Until(() => f.Server.Dirs.ContainsKey("U/P"), "the server to take the refused move");
        await f.Engine.PollAsync(default);
        heldKept = f.Engine.Records.IsPopulated("S/P") && f.Engine.Records.IsPopulated("S/P/Q") && f.Engine.Records.LastActivity("S/P") == usedS;
        heldFilled = Filled();
        gate.Set();
        Assert(heldKept, $"A check while the second ACK was held dropped the records: [{heldFilled}]. " + f.Why());
        await Until(() => f.Statuses.Any(text => text.Contains("didn't confirm it here")), "the refused ACK to be reported", 60);
        f.Engine.AckHook = null;
        await f.Engine.PollAsync(default);
        Assert(f.Engine.Records.IsPopulated("T/P") && f.Engine.Records.IsPopulated("T/P/Q") && f.Engine.Records.LastActivity("T/P") == usedS
            && !f.Engine.Records.IsPopulated("S/P") && !f.Engine.Records.IsPopulated("U/P"), $"After a refused second ACK the records aren't at T/P: [{Filled()}]. " + f.Why());
        refused.Kill(); // Windows keeps a refused rename open until the program ends
        await refused.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(30));

        // The old parent removed on the server only (X), or made a file there (G), after its child moved here and before a
        // check: removing or replacing it here keeps the moved child's records for its own check at Y/P and J/P.
        var usedX = DateTimeOffset.UtcNow.AddDays(-4);
        f.Engine.Records.Touch("X/P", usedX); f.Engine.Records.Touch("G/P", usedX);
        await Child.Run("movedir", f.Local("X/P"), f.Local("Y/P"));
        await Child.Run("movedir", f.Local("G/P"), f.Local("J/P"));
        f.Server.Dirs.TryRemove("X", out _);
        f.Server.Dirs.TryRemove("G", out _); f.Server.Put("G", "now a file");
        await f.Engine.PollAsync(default);
        Assert(File.Exists(f.Local("G")) && !Directory.Exists(f.Local("X")), "Setup: the server-side removal or replacement wasn't followed here. " + f.Why());
        Assert(new[] { "Y/P", "Y/P/Q", "J/P", "J/P/Q" }.All(f.Engine.Records.IsPopulated) && f.Engine.Records.LastActivity("Y/P") == usedX && f.Engine.Records.LastActivity("J/P") == usedX,
            $"A server-side removal or replacement of the old parent dropped the moved child's records: [{Filled()}]. " + f.Why());

        // The server's answer to a move arrives late (K/P to L/P; the move is already made there). Meanwhile the cold
        // target parent L is opened and filled by the client: neither makes its own P there, so Windows' move completes.
        var answer = new TaskCompletionSource();
        f.Server.HoldMove = path => path == "K/P" ? answer.Task : Task.CompletedTask;
        var late = Child.Start("movedir", f.Local("K/P"), f.Local("L/P"));
        await Until(() => f.Server.Dirs.ContainsKey("L/P"), "the server to make the move");
        var meanwhile = await List(f.Local("L"));
        await f.Engine.ReconcileAsync(f.Local("L"), default); // the client's fill of L
        var made = Directory.Exists(f.Local("L/P"));
        answer.SetResult();
        await late.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(60));
        f.Server.HoldMove = null;
        Assert(!meanwhile.Contains("P") && !made && late.ExitCode == 0 && !Directory.Exists(f.Local("K/P")),
            $"A late server answer let L/P be made first (listed [{string.Join(",", meanwhile)}], made {made}), or the move failed here: " + await late.StandardOutput.ReadToEndAsync());
        await f.Engine.PollAsync(default);
        Assert(f.Engine.Records.IsPopulated("L/P") && f.Engine.Records.IsPopulated("L/P/Q") && !f.Engine.Records.IsPopulated("K/P"), $"The records didn't follow to L/P: [{Filled()}]. " + f.Why());
    }

    private static async Task AckPending()
    {
        var f = await Fixture.StartAsync(s => { s.Dir("D"); s.Put("D/d.txt", "d"); s.Put("report.txt", "r1"); s.Dir("A"); s.Dir("C"); s.Put("gone.txt", "g"); });
        await List(f.Root); await List(f.Local("D"));
        Assert(f.Engine!.Records.IsPopulated("D"), "Setup: D wasn't filled.");
        // Windows took the ACK: the records still show D until a check sees it gone here.
        await Child.Run("delete", f.Local("gone.txt"));
        await Child.Run("rmdir", f.Local("D"));
        Assert(f.Server.Changes.Contains("DELETE D") && f.Engine.Records.IsPopulated("D") && f.Engine.Records.UnsettledAt("") != 0,
            "An accepted ACK changed the records before a check saw it, or left nothing unsettled. " + f.Why());
        // The server changes a file's capitals and its version: the pass that only fixes the spelling doesn't settle the root.
        f.Server.Remove("report.txt"); f.Server.Put("Report.txt", "r2");
        Assert(!await f.Engine.PollAsync(default) && f.Engine.Records.UnsettledAt("") != 0, "A spelling-only pass settled the root. " + f.Why());
        Assert(!f.Engine.Records.IsPopulated("D"), "A check that saw D gone kept it.");
        var passed = await f.Engine.PollAsync(default);
        Assert(passed && f.Engine.Records.UnsettledAt("") == 0, $"The next pass didn't settle the root (poll {passed}, unsettled: {string.Join(",", f.Engine.Records.Unsettled())}, state: {f.Engine.State().Text}, here: {string.Join(",", Directory.GetFileSystemEntries(f.Root).Select(Path.GetFileName))}). " + f.Why());
        Assert(await Read(f.Local("Report.txt")) == "r2", "The new version wasn't followed.");
        // A recorded change in a folder missing here (its placeholder can't be made yet in the opened A): settled only once
        // the server lacks it too, or it is here. Under C, never opened, nothing here waits for it: C isn't filled.
        f.Server.Dir("A/M"); f.Server.Dir("C/N");
        f.Engine.FailCreate = name => name == "M";
        await List(f.Local("A"));
        f.Engine.Records.Unsettle("A/M"); f.Engine.Records.Unsettle("Z"); f.Engine.Records.Unsettle("C/N");
        passed = await f.Engine.PollAsync(default);
        Assert(!passed && f.Engine.Records.UnsettledAt("A/M") != 0 && f.Engine.Records.UnsettledAt("Z") == 0
            && f.Engine.Records.UnsettledAt("C/N") == 0 && !f.Engine.Records.IsPopulated("C") && (File.GetAttributes(f.Local("C")) & Dehydrated) != 0,
            $"A folder missing here settled while the server has it, or one gone on both sides stayed (poll {passed}, unsettled [{string.Join("|", f.Engine.Records.Unsettled())}], filled [{string.Join("|", f.Engine.Records.Populated())}], A/M here {Directory.Exists(f.Local("A/M"))}). " + f.Why());
        f.Engine.FailCreate = null;
        await f.Engine.ReconcileAsync(f.Local("A"), default); // the client's own retry of A's fill
        await f.Engine.PollAsync(default); await f.Engine.PollAsync(default);
        Assert(Directory.Exists(f.Local("A/M")) && f.Engine.Records.Unsettled().Count == 0, "Once here, the folder didn't settle: " + string.Join("|", f.Engine.Records.Unsettled()) + " " + f.Why());
        // Under the never-opened C, a filtered listing (O hidden) proves neither: C/O stays pending until a full one has it.
        f.Server.Dir("C/O"); f.Server.Hidden["C/O"] = 0;
        f.Engine.Records.Unsettle("C/O");
        await f.Engine.PollAsync(default); await f.Engine.PollAsync(default);
        Assert(f.Engine.Records.UnsettledAt("C/O") != 0 && !f.Engine.Records.IsPopulated("C"), "A filtered listing settled a change under a never-opened folder. " + f.Why());
        f.Server.Hidden.Clear();
        await f.Engine.PollAsync(default);
        Assert(f.Engine.Records.UnsettledAt("C/O") == 0 && !f.Engine.Records.IsPopulated("C") && (File.GetAttributes(f.Local("C")) & Dehydrated) != 0,
            "Once listed in full, the change under the never-opened C didn't settle, or C was filled. " + f.Why());
    }

    private static async Task CaseAndType()
    {
        var f = await Fixture.StartAsync(s => { s.Put("report.txt", "r"); s.Put("swap.txt", "s"); s.Put("mine.txt", "m"); s.Dir("F"); });
        await List(f.Root);
        await Write(f.Local("mine.txt"), "my change");
        f.Server.Remove("report.txt"); f.Server.Put("Report.TXT", "r");
        f.Server.Remove("swap.txt"); f.Server.Dir("swap.txt");
        f.Server.Remove("mine.txt"); f.Server.Dir("mine.txt");
        f.Server.Dirs.TryRemove("F", out _); f.Server.Put("F", "now a file");
        f.Server.Put("Dup.txt", "1"); f.Server.Put("dup.TXT", "2");
        await f.Engine!.PollAsync(default);
        var names = Directory.GetFileSystemEntries(f.Root).Select(Path.GetFileName).Order(StringComparer.Ordinal).ToList();
        Assert(names.SequenceEqual(["F", "Report.TXT", "mine.txt", "swap.txt"], StringComparer.Ordinal), "Names here: " + string.Join(", ", names) + " " + f.Why());
        Assert(Directory.Exists(f.Local("swap.txt")) && File.Exists(f.Local("F")), "A type change wasn't followed.");
        Assert(File.Exists(f.Local("mine.txt")) && await Read(f.Local("mine.txt")) == "my change", "A changed file lost to a server folder.");
        Assert(f.Engine.State().Text is var text && text.StartsWith("Error \u2013") && text.Contains("(and 1 more)"), "The kept item and the duplicate names weren't shown as errors: " + f.Engine.State().Text);
        Assert(f.Server.Changes.IsEmpty, "Following the server changed the server: " + string.Join(", ", f.Server.Changes));
        f.Server.Remove("dup.TXT");
        await f.Engine.PollAsync(default);
        Assert(File.Exists(f.Local("Dup.txt")) && f.Engine.State().Text.Contains("mine.txt") && !f.Engine.State().Text.Contains("more"), "Once one name is left it isn't shown, or the error stayed: " + f.Engine.State().Text);
    }

    private static async Task PinnedRefresh()
    {
        var f = await Fixture.StartAsync(s => s.Put("p.txt", "one"));
        await List(f.Root);
        var path = f.Local("p.txt");
        using (var handle = Open(path, f.Anchor, WriteAttributes)) SetPinState(handle, PinnedState, recurse: false);
        Assert(await Read(path) == "one", "The kept file didn't download.");
        f.Server.Put("p.txt", "two, longer");
        await f.Engine!.PollAsync(default);
        await f.Engine.ReconcileAsync(path, default);
        await Until(() => !IsDehydrated(path), "the kept file to download its new version");
        Assert(await Read(path) == "two, longer" && (File.GetAttributes(path) & Pinned) != 0, "The new version isn't here, or the file isn't kept any more.");
        using (var handle = Open(path, f.Anchor)) Assert(Info(handle) is { InSync: true, Etag: var etag } && etag == f.Server.Etags["p.txt"], "Not the in-sync new version.");
        // A pin lifted by an update and not put back before the app stopped (the version is current): put back after a restart.
        using (var handle = Open(path, f.Anchor, WriteAttributes)) SetPinState(handle, UnspecifiedState, recurse: false);
        f.Engine.Records.Repin("p.txt", true);
        f.Engine.Dispose();
        Assert(f.Engine.Stopped, "The engine didn't stop. " + f.Why());
        f.StartEngine();
        f.Engine!.HoldBackground = false; // nothing touches the file: only the saved intent can bring the pin back
        await Until(() => (File.GetAttributes(path) & Pinned) != 0 && !f.Engine.Records.NeedsRepin("p.txt"), "the lifted pin to be put back after a restart", 30);
    }

    private static async Task RetryStatus()
    {
        var f = await Fixture.StartAsync(s => { s.Dir("A"); s.Put("A/a.txt", "a"); });
        await List(f.Root); await List(f.Local("A"));
        f.Server.FailPut = path => path == "new.txt";
        await Child.Run("new", f.Local("new.txt"), "fresh");
        f.Engine!.HoldBackground = false; // the engine's own loop from here: its watcher saw the file, nothing touches it again
        await Until(() => f.Engine.State().Text.StartsWith("Error \u2013 \"new.txt\""), "the failed upload to show as an error", 30);
        await Until(() => f.Server.Lists.GetValueOrDefault("A") >= 2, "a check of the other folder to pass", 30);
        Assert(f.Engine.State().Text.StartsWith("Error"), "A passing check of another folder hid the stuck item: " + f.Engine.State().Text);
        f.Server.FailPut = _ => false;
        await Until(() => f.Server.Text("new.txt") == "fresh", "the upload to be retried on its own", 60);
        var shown = f.Statuses.ToList();
        var failed = shown.FindIndex(text => text.StartsWith("Error"));
        Assert(!shown.Skip(failed).Contains("Up to date"), "\"Up to date\" showed after the error and before the retry worked. " + f.Why());
        await Until(() => f.Engine.State().Text == "Up to date", "\"Up to date\" after the retry", 70);
    }

    private static async Task Rediscovery()
    {
        var f = await Fixture.StartAsync(s => { s.Dir("A"); s.Put("A/x.txt", "x"); s.Dir("B"); s.Put("B/y.txt", "y"); });
        await List(f.Root); await List(f.Local("A"));
        f.Engine!.Dispose();
        Assert(f.Engine.Stopped, "The engine didn't stop.");
        File.Delete(f.StatePath);
        f.StartEngine();
        f.Server.Put("A/new.txt", "new");
        await f.Engine.PollAsync(default); // the root: A is found filled
        await f.Engine.PollAsync(default); // A itself
        Assert((await List(f.Local("A"))).SequenceEqual(["new.txt", "x.txt"]) && f.Server.Lists.GetValueOrDefault("A") == 2,
            $"The filled folder wasn't compared again (A listed {f.Server.Lists.GetValueOrDefault("A")} times). " + f.Why());
        var b = f.Local("B");
        using (var handle = Open(b, f.Anchor, WriteAttributes)) SetPinState(handle, PinnedState, recurse: false);
        await f.Engine.ReconcileAsync(b, default);
        await f.Engine.ReconcileAsync(Path.Combine(b, "y.txt"), default);
        await Until(() => File.Exists(Path.Combine(b, "y.txt")) && !IsDehydrated(Path.Combine(b, "y.txt")), "the kept folder's file to download");
        // Windows may still ask (on the pin, and on the first outside listing) after the client marked the folder full (seen
        // on 26300: three listings in all); those answers find every name already there. From then on it doesn't ask.
        Assert((await List(b)).SequenceEqual(["y.txt"]), "The kept folder's listing is wrong.");
        var asked = f.Server.Lists.GetValueOrDefault("B");
        await List(b);
        Assert(f.Server.Lists.GetValueOrDefault("B") == asked, $"The kept folder keeps asking (listed {asked} times).");
    }

    private static async Task ActivityAndRelease()
    {
        var f = await Fixture.StartAsync(s => { s.Dir("P"); s.Put("P/z.txt", "z"); s.Put("P/w.txt", "w"); });
        await List(f.Root); await List(f.Local("P"));
        var p = f.Local("P");
        using (var handle = Open(p, f.Anchor, WriteAttributes)) SetPinState(handle, PinnedState, recurse: true);
        foreach (var name in new[] { "z.txt", "w.txt" }) await f.Engine!.ReconcileAsync(Path.Combine(p, name), default);
        await Until(() => !IsDehydrated(Path.Combine(p, "z.txt")) && !IsDehydrated(Path.Combine(p, "w.txt")), "the kept files to download");
        await Task.Delay(500);
        Assert(f.Engine!.Records.LastActivity("P") is null, "The client's own downloads and opens counted as activity.");
        await Read(Path.Combine(p, "z.txt"));
        await Until(() => f.Engine.Records.LastActivity("P") is not null, "another program's open to count as activity");

        await using (var hold = await HoldAsync(Path.Combine(p, "w.txt"), "r", "r")) {
            await Task.Delay(500); // the hold's own open counts as activity: the folder is made idle after it
            f.Engine.Records.Touch("P", DateTimeOffset.UtcNow.AddDays(-30));
            await f.Engine.ExpireAsync(default);
            await f.Engine.ReleaseAsync(default);
            Assert(IsDehydrated(Path.Combine(p, "z.txt")) && !IsDehydrated(Path.Combine(p, "w.txt")), "The closed file wasn't freed, or the open one was.");
            Assert(f.Engine.Records.Releasing().SequenceEqual(["P"]), "The folder stopped being released while a file was still open.");
        }
        await f.Engine.ReleaseAsync(default);
        Assert(IsDehydrated(Path.Combine(p, "w.txt")) && f.Engine.Records.Releasing().Count == 0, "The file closed later wasn't freed on the next check.");
    }

    private static async Task Links()
    {
        var f = await Fixture.StartAsync(s => s.Put("keep.txt", "k"));
        var outside = Path.Combine(f.Folder, "outside");
        Directory.CreateDirectory(outside);
        var secret = Path.Combine(outside, "secret.txt");
        await File.WriteAllTextAsync(secret, "outside secret");
        var escape = f.Local("Escape");
        Junction(escape, outside);
        await f.Engine!.ReconcileAsync(escape, default);
        await f.Engine.ReconcileAsync(Path.Combine(escape, "secret.txt"), default);
        await f.Engine.ReconcileAsync(f.Root, default); // the root's refresh sees the junction but never follows it
        var symlink = false;
        try { File.CreateSymbolicLink(f.Local("link.txt"), secret); symlink = true; lock (MadeLinks) MadeLinks.Add(f.Local("link.txt")); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { } // needs Developer Mode or admin
        if (symlink) await f.Engine.ReconcileAsync(f.Local("link.txt"), default);
        Assert(f.Server.Changes.IsEmpty, "A link was synced: " + string.Join(",", f.Server.Changes));
        Assert(f.Statuses.Any(text => text.Contains("is a link")), "The refusal wasn't reported. " + f.Why());
        Assert(await File.ReadAllTextAsync(secret) == "outside secret" && Directory.GetFileSystemEntries(outside).Length == 1, "The link target changed.");
        Console.WriteLine("  file symlink case " + (symlink ? "ran" : "skipped (no symlink privilege)"));

        // The root itself reached through a link: refused before anything registers or connects.
        var alias = Path.Combine(f.Folder, "alias");
        Junction(alias, f.Root);
        await Throws<SyncRootMismatchException>(() => SyncRoot.RegisterAsync(f.Id + "-alias", alias, "x", f.Binding), "Registering a linked root");
        Assert(SyncRoot.Registered(f.Id + "-alias") is null, "A linked root was registered.");
        using (var linked = new SyncEngine(f.Api, alias, Path.Combine(f.Folder, "s2", "s.json"), f.Binding, "Ana", 14, (_, _) => { }))
            await Throws<LinkRefusedException>(() => Task.Run(linked.Start), "Starting on a linked root");

        // Control files: state behind a link, or inside the root; pending conflict copies behind a link.
        var realState = Path.Combine(f.Folder, "real-state");
        Directory.CreateDirectory(realState);
        var linkedState = Path.Combine(f.Folder, "linked-state");
        Junction(linkedState, realState);
        await Throws<LinkRefusedException>(() => Task.FromResult(new SyncEngine(f.Api, f.Root, Path.Combine(linkedState, "s.json"), f.Binding, "Ana", 14, (_, _) => { })), "State behind a link");
        await Throws<IOException>(() => Task.FromResult(new SyncEngine(f.Api, f.Root, f.Local("s.json"), f.Binding, "Ana", 14, (_, _) => { })), "State inside the root");
        await File.WriteAllTextAsync(f.Local("mine.txt"), "local");
        await Throws<LinkRefusedException>(() => SyncEngine.KeepConflictCopyAsync(f.Anchor, linkedState, f.Binding, f.Local("mine.txt"), "Ana",
            DateTime.Now, null, _ => { }, default), "Pending copies behind a link");
        Assert(File.Exists(f.Local("mine.txt")) && !Directory.EnumerateFileSystemEntries(realState).Any(), "A refused conflict copy changed something.");
        File.Delete(f.Local("mine.txt"));
    }

    private static async Task AccountSwitch()
    {
        var f = await Fixture.StartAsync(s => { s.Put("a.txt", "for staff-a"); s.Dir("Later"); s.Put("Later/shared.txt", "s"); s.Put("Later/OnlyB.txt", "staff-b only"); s.Put("OnlyB-root.txt", "b"); });
        Assert((await List(f.Root)).SequenceEqual(["a.txt", "Later"]), "The fake server leaked staff-b's file to staff-a.");
        // Another account, server or folder can't take this registration over, and a folder with unrecorded files isn't adopted.
        await Throws<SyncRootMismatchException>(() => SyncRoot.RegisterAsync(f.Id, f.Root, "x", SyncRoot.Binding(f.Api.Origin, "staff-b")), "Another account");
        await Throws<SyncRootMismatchException>(() => SyncRoot.RegisterAsync(f.Id, f.Root, "x", SyncRoot.Binding(new Uri("http://127.0.0.2:9"), "staff-a")), "Another server");
        await Throws<SyncRootMismatchException>(() => SyncRoot.RegisterAsync(f.Id, Path.Combine(f.Folder, "elsewhere"), "x", f.Binding), "Another folder");
        var stray = Path.Combine(f.Folder, "stray");
        Directory.CreateDirectory(stray);
        await File.WriteAllTextAsync(Path.Combine(stray, "x.txt"), "unrecorded");
        await Throws<SyncRootMismatchException>(() => SyncRoot.RegisterAsync(f.Id + "-stray", stray, "x", f.Binding), "Adopting a full folder");
        Assert(SyncRoot.Registered(f.Id + "-stray") is null && File.Exists(Path.Combine(stray, "x.txt")), "A full folder was adopted or changed.");
        Assert(SyncRoot.Registered(f.Id) is { Binding: var recorded } && recorded == f.Binding, "The binding wasn't recorded with the registration.");

        // Mid-run, the sign-in becomes staff-b: nothing is listed, downloaded or changed with it.
        var reads = f.Server.ReadsStarted;
        f.Server.Token = "token-b";
        var later = "";
        try { later = string.Join(",", await List(f.Local("Later"))); } catch (IOException error) { later = "refused: " + error.Message; }
        try { await Read(f.Local("a.txt")); } catch (IOException) { }
        Assert(!later.Contains("OnlyB") && !later.Contains("shared"), "Another account's listing filled this folder: " + later);
        Assert(f.Server.ReadsStarted == reads && f.Server.Changes.IsEmpty && f.Server.Lists.GetValueOrDefault("Later") == 0,
            "Something was listed, read or changed with staff-b's sign-in.");
        await Until(() => f.Statuses.Any(text => text.Contains("different person")), "the account switch to be reported");
        // Even when staff-a signs in again, this API stays stopped (the tray asks for a restart).
        f.Server.Token = "token-a";
        await Throws<AccountChangedException>(() => f.Api.ListAsync(""), "The stopped API");
        Console.WriteLine("  folder after the switch: " + (later.Length == 0 ? "(empty)" : later));
    }

    private static async Task SaveRacesDelete()
    {
        var f = await Fixture.StartAsync(s => { s.Put("del.txt", "server v1"); s.Put("gone.txt", "g"); });
        Assert(await Read(f.Local("del.txt")) == "server v1" && await Read(f.Local("gone.txt")) == "g", "Download failed. " + f.Why());
        f.Server.Remove("gone.txt");
        await f.Engine!.ReconcileAsync(f.Root, default);
        Assert(!File.Exists(f.Local("gone.txt")), "An unchanged, closed file removed on the server stayed. " + f.Why());

        await using (await HoldAsync(f.Local("del.txt"), "rw", "rwd", "my unsaved edit")) {
            f.Server.Remove("del.txt");
            await f.Engine.ReconcileAsync(f.Root, default);
            Assert(File.Exists(f.Local("del.txt")), "A file open for saving was deleted.");
        } // the editor saves now, through the handle it held
        await f.Engine.ReconcileAsync(f.Root, default); // changed here, gone there: kept and uploaded as a conflict copy
        var copy = Directory.GetFiles(f.Root, "del (conflict*").Single();
        Assert(await Read(copy) == "my unsaved edit", "The save was lost.");
        Assert(f.Server.Text(Path.GetFileName(copy)) == "my unsaved edit" && !f.Server.Files.ContainsKey("del.txt"), "The conflict copy didn't reach the server.");
        Assert(!File.Exists(f.Local("del.txt")) && f.NothingPending(), "Leftovers after the conflict copy.");
    }

    private static async Task SaveRacesDehydrate()
    {
        var f = await Fixture.StartAsync(s => s.Put("upd.txt", "server v1"));
        var path = f.Local("upd.txt");
        Assert(await Read(path) == "server v1", "Download failed. " + f.Why());
        await using (await HoldAsync(path, "rw", "rwd", "my edit on v1")) {
            f.Server.Put("upd.txt", "server v2");
            await f.Engine!.ReconcileAsync(f.Root, default);
            Assert(!IsDehydrated(path), "A file open for saving was dehydrated by a server update.");
            using var handle = Open(path, f.Anchor);
            Assert(Info(handle) is { Etag: var shown } && shown != f.Server.Etags["upd.txt"], "A file open for saving took the server version.");
        }
        await f.Engine!.ReconcileAsync(path, default); // If-Match v1 finds v2: kept as a conflict copy
        var copy = Directory.GetFiles(f.Root, "upd (conflict*").Single();
        Assert(await Read(copy) == "my edit on v1" && f.Server.Text(Path.GetFileName(copy)) == "my edit on v1", "The save was lost.");
        Assert(await Read(path) == "server v2" && f.Server.Text("upd.txt") == "server v2", "The original name doesn't show the server version.");

        // "Free up space" while another program has the file open: kept until it closes.
        using (var handle = Open(path, f.Anchor, WriteAttributes)) SetPinState(handle, 2 /* UNPINNED */, recurse: false);
        await using (await HoldAsync(path, "r", "rwd")) {
            try { await f.Engine.ReconcileAsync(path, default); } catch (IOException) { }
            Assert(!IsDehydrated(path), "An open file was dehydrated.");
        }
        await f.Engine.ReconcileAsync(path, default);
        Assert(IsDehydrated(path), "A closed unpinned file wasn't freed. " + f.Why());
        Assert(await Read(path) == "server v2", "The freed file doesn't download again.");
    }

    private static async Task Aliases()
    {
        var f = await Fixture.StartAsync(s => s.Dir("Real"));
        Assert((await List(f.Root)).SequenceEqual(["Real"]) && File.Exists(f.StatePath), "The root didn't fill. " + f.Why());
        var token = Path.Combine(f.Folder, "token.txt");
        await File.WriteAllTextAsync(token, "synthetic token text");
        f.Engine!.Dispose();
        f.StartEngine([token]);
        // Second names, inside the root, for the token file, the sync state and an ordinary local file.
        HardLink(f.Local("token-name.txt"), token);
        HardLink(f.Local("state-name.json"), f.StatePath);
        await File.WriteAllTextAsync(f.Local("one.txt"), "two names");
        HardLink(f.Local("two.txt"), f.Local("one.txt"));
        foreach (var name in new[] { "token-name.txt", "state-name.json", "one.txt", "two.txt" }) await f.Engine!.ReconcileAsync(f.Local(name), default);
        Assert(f.Statuses.Count(text => text.Contains("own control files")) == 2 && f.Statuses.Any(text => text.Contains("hard link")), "Second names weren't refused. " + f.Why());
        // A junction inside the root to a folder inside the same root: the item is reached under another name, so refused.
        await File.WriteAllTextAsync(Path.Combine(f.Local("Real"), "x.txt"), "real");
        var alias = f.Local("Alias");
        Junction(alias, f.Local("Real"));
        await f.Engine!.ReconcileAsync(Path.Combine(alias, "x.txt"), default);
        Assert(f.Server.Changes.IsEmpty, "A second name or alias reached the server: " + string.Join(",", f.Server.Changes));
        Assert(await File.ReadAllTextAsync(token) == "synthetic token text", "The token file changed.");
        // The root is held while syncing: it can't be renamed or swapped for another folder.
        var moved = false;
        try { Directory.Move(f.Root, f.Root + "-moved"); moved = true; } catch (IOException) { }
        if (moved) Directory.Move(f.Root + "-moved", f.Root); // put back, so cleanup finds it
        Assert(!moved, "The root could be renamed while syncing.");
        Directory.Delete(alias);
        lock (MadeLinks) MadeLinks.Remove(alias);
        foreach (var name in new[] { "token-name.txt", "state-name.json", "one.txt", "two.txt" }) File.Delete(f.Local(name));
    }

    private static async Task Replacement()
    {
        var f = await Fixture.StartAsync(_ => { });
        await List(f.Root);
        var path = f.Local("swap.txt");
        await File.WriteAllTextAsync(path, "a file");
        f.Engine!.BeforeChange = p => { File.Delete(p); Directory.CreateDirectory(p); };
        await f.Engine.ReconcileAsync(path, default);
        f.Engine.BeforeChange = null;
        Assert(!f.Server.Files.ContainsKey("swap.txt"), "A folder swapped in before the upload was sent as a file.");
        await f.Engine.ReconcileAsync(path, default); // decided again: a folder now
        Assert(f.Server.Dirs.ContainsKey("swap.txt") && !f.Server.Files.ContainsKey("swap.txt"), "The replacing folder wasn't created as a folder. " + f.Why());
    }

    private static async Task Filtered()
    {
        var f = await Fixture.StartAsync(s => { s.Put("seen.txt", "seen"); s.Dir("Den"); s.Put("Den/d.txt", "d"); s.Put("kept.txt", "k"); });
        Assert((await List(f.Root)).SequenceEqual(["Den", "kept.txt", "seen.txt"]) && await Read(f.Local("kept.txt")) == "k", "Setup failed. " + f.Why());
        // kept.txt and Den are no longer shown to this account: the root listing is filtered ("traverse") and lacks them.
        f.Server.Hidden["kept.txt"] = 0;
        f.Server.Hidden["Den"] = 0;
        await f.Engine!.ReconcileAsync(f.Root, default);
        Assert(File.Exists(f.Local("kept.txt")) && Directory.Exists(f.Local("Den")), "A filtered listing removed something here.");
        Assert(f.Statuses.Any(text => text.Contains("kept on this PC")), "Keeping them wasn't reported. " + f.Why());
        // Opening Den: the server says 404, which is refused. Explorer then shows nothing, but the folder isn't marked filled,
        // so it asks the server again next time (a filled-as-empty folder never would).
        var asked = f.Server.Lists.GetValueOrDefault("Den");
        string den;
        try { den = string.Join(",", await List(f.Local("Den"))); } catch (IOException) { den = "refused"; }
        try { await List(f.Local("Den")); } catch (IOException) { }
        Assert(!den.Contains("d.txt") && f.Server.Lists.GetValueOrDefault("Den") >= asked + 2, $"A denied folder was filled: {den}, asked {f.Server.Lists.GetValueOrDefault("Den") - asked} times.");
        // Deleting kept.txt here: the server's 404 doesn't prove it's gone (the listing is filtered), so the delete is refused.
        try { await Child.Run("delete", f.Local("kept.txt")); } catch (IOException) { }
        Assert(File.Exists(f.Local("kept.txt")) && await Read(f.Local("kept.txt")) == "k", "A local delete went ahead on a hidden 404.");
        Assert(f.Server.Changes.IsEmpty, "The server changed: " + string.Join(",", f.Server.Changes));
        // Once it's really gone (a full listing without it), the same delete goes ahead.
        f.Server.Hidden.Clear();
        f.Server.Remove("kept.txt");
        await Child.Run("delete", f.Local("kept.txt"));
        Assert(!File.Exists(f.Local("kept.txt")), "A delete of a file already gone on the server was refused. " + f.Why());
    }

    private static async Task ConflictFailures()
    {
        var f = await Fixture.StartAsync(s => s.Put("c.txt", "server v1"));
        var path = f.Local("c.txt");
        Assert(await Read(path) == "server v1", "Download failed. " + f.Why());
        await Write(path, "local edit");
        bool NoCopies() => Directory.GetFiles(f.Root, "c (conflict*").Length == 0 && !f.Server.Files.Keys.Any(k => k.Contains("conflict"));

        // The rename fails (another program holds the file without delete sharing).
        await using (await HoldAsync(path, "r", "r"))
            await Throws<IOException>(() => f.ConflictCopyAsync(path, f.RealRevert), "A blocked rename");
        Assert(await Read(path) == "local edit" && NoCopies() && f.NothingPending(), "A failed rename lost or moved the bytes.");

        // The revert fails after the rename: the file goes back under its name, still a placeholder with its changes.
        await Throws<IOException>(() => f.ConflictCopyAsync(path, _ => throw new IOException("synthetic revert failure")), "A failed revert");
        Assert(await Read(path) == "local edit" && NoCopies() && f.NothingPending(), "A failed revert lost or moved the bytes.");
        using (var handle = Open(path, f.Anchor)) { var seen = Info(handle); Assert(seen is { InSync: false }, "The restored file isn't the changed placeholder: " + (seen?.ToString() ?? "not a placeholder") + " " + f.Why()); }

        // Other bytes of the same length come back under the name: not proof, so the kept copy stays pending.
        await Throws<IOException>(() => f.ConflictCopyAsync(path, copy => {
            using (var other = new FileStream(copy, FileMode.Open, FileAccess.Write, FileShare.Read)) other.Write("LOCAL EDIT"u8);
            throw new IOException("synthetic failure after a same-length change");
        }), "A failed revert after a change");
        Assert(await Read(path) == "LOCAL EDIT" && NoCopies() && SyncEngine.PendingRecords(f.Pending) is [{ Record.Length: 10 }],
            "A same-length change retired the pending copy.");
        foreach (var file in Directory.GetFiles(f.Pending)) File.Delete(file);
        await Write(path, "local edit");
        Assert(f.Server.Changes.IsEmpty, "The failed attempts changed the server: " + string.Join(",", f.Server.Changes));

        // Through the engine: the server moved on (412), and then the conflict-copy upload fails. The copy is kept here
        // and pending; the original name shows the server version.
        f.Server.Put("c.txt", "server v2");
        f.Server.FailPut = p => p.Contains("conflict");
        await f.Engine!.ReconcileAsync(path, default);
        var copy = Directory.GetFiles(f.Root, "c (conflict*").Single();
        Assert(await Read(copy) == "local edit" && !f.NothingPending() && !f.Server.Files.Keys.Any(k => k.Contains("conflict")), "The kept copy is wrong. " + f.Why());
        Assert(await Read(path) == "server v2" && f.Server.Text("c.txt") == "server v2", "The original name doesn't show the server version.");
        Assert(f.Statuses.Any(text => text.Contains("will be uploaded")), "The waiting copy wasn't reported. " + f.Why());

        // After a restart, once the server takes it, the pending copy is uploaded and retired, and the copy is in sync.
        f.Engine.Dispose();
        f.Server.FailPut = _ => false;
        f.StartEngine();
        await f.Engine!.PublishPendingAsync(default);
        Assert(f.Server.Text(Path.GetFileName(copy)) == "local edit" && f.NothingPending(), "The pending copy wasn't published after a restart. " + f.Why());
        using (var handle = Open(copy, f.Anchor)) Assert(Info(handle) is { InSync: true }, "The published copy isn't in sync.");
    }

    private static async Task Cancellation()
    {
        // The root hydrates fully (HydrationPolicy.Full): Windows downloads during the other program's open, and doesn't cancel
        // when that program goes away; it cancels a fetch that makes no progress for 60 s (measured in round 2: 60.4 s). The
        // client's own limit for an answer (FilesApi.MetadataLimit, 40 s) ends the request first, so Windows gets an answer.
        var bytes = RandomBytes(8 << 20);
        var f = await Fixture.StartAsync(s => s.PutBytes("big.bin", bytes));
        f.Server.StallRead = p => p == "big.bin";
        using (var reader = Child.Start("sha", f.Local("big.bin"))) {
            await Until(() => f.Server.ReadsStarted > 0, "the download to start");
            reader.Kill();
            await reader.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(60));
        }
        var clock = Stopwatch.StartNew();
        await Until(() => f.Server.ReadsCancelled > 0, "the 40-second limit to stop the server read", 90);
        Console.WriteLine($"  the stalled download was stopped {clock.Elapsed.TotalSeconds:0.0} s after the program went away");
        Assert(clock.Elapsed < TimeSpan.FromSeconds(55), "The client's limit didn't stop the request before Windows' 60-second timeout.");
        Assert(f.Engine!.Drain(TimeSpan.FromSeconds(10)), "Cancelled download work still running.");
        f.Server.StallRead = _ => false;
        Assert(await Child.Run("sha", f.Local("big.bin")) == System.Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(bytes)), "The file doesn't download after a cancel.");
    }

    private static byte[] RandomBytes(int length)
    {
        var bytes = new byte[length];
        System.Security.Cryptography.RandomNumberGenerator.Fill(bytes);
        return bytes;
    }

    private static async Task Shutdown()
    {
        var f = await Fixture.StartAsync(s => { s.PutBytes("slow.bin", RandomBytes(1 << 20)); s.Put("after.txt", "after");
            s.Dir("L1"); s.Put("L1/a.txt", "a"); s.Dir("L2"); s.Put("L2/b.txt", "b"); });
        f.Server.StallRead = p => p == "slow.bin";
        var reader = Child.Start("sha", f.Local("slow.bin"));
        await Until(() => f.Server.ReadsStarted > 0, "the download to start");

        // An unrelated error is showing.
        f.Server.Put("x.txt", "x");
        f.Engine!.FailCreate = name => name == "x.txt";
        await f.Engine.PollAsync(default);
        Assert(f.Engine.State().Text.StartsWith("Error"), "Setup: no error shown. " + f.Engine.State().Text);
        // Stopping begins: new callbacks are answered "cancelled" at once and never reach the server; the accepted one runs on.
        f.Engine.CloseAdmission();
        var reads = f.Server.ReadsStarted;
        async Task<string> Late() { try { return await Child.Run("read", f.Local("after.txt")); } catch (IOException) { return "refused"; } }
        var clock = Stopwatch.StartNew();
        Assert(await Late() == "refused" && f.Server.ReadsStarted == reads, "Work was accepted after stopping began.");
        Assert(clock.Elapsed < TimeSpan.FromSeconds(20) && !reader.HasExited, $"A late callback waited {clock.Elapsed.TotalSeconds:0.0} s, or the accepted download ended early.");
        // A temporary-save rename changes only records here, and is refused the same way.
        string aside;
        try { await Child.Run("move", f.Local("after.txt"), f.Local("~after.tmp")); aside = "moved"; } catch (IOException) { aside = "refused"; }
        Assert(aside == "refused" && f.Engine.Records.Base("after.txt") is null, "A temporary-save rename was taken after stopping began: " + aside);
        // A folder's listing after stopping began is refused at once (Windows then shows it empty)...
        var reached = 0;
        f.Engine.Unadmitted = _ => Interlocked.Increment(ref reached);
        string control;
        clock.Restart();
        try { control = string.Join(",", await List(f.Local("L1"))); } catch (IOException) { control = "refused"; }
        Assert(!control.Contains("a.txt") && reached > 0 && clock.Elapsed < TimeSpan.FromSeconds(20) && f.Server.Lists.GetValueOrDefault("L1") == 0,
            $"A listing after stopping began wasn't refused at once: [{control}], reached {reached}, {clock.Elapsed.TotalSeconds:0.0} s.");
        // ...but once Windows ended it first, nothing is sent: the program is still waiting (Windows times it out itself).
        f.Engine.Unadmitted = c => { Interlocked.Increment(ref reached); f.Engine.EndListings(c.Transfer, c.Request); };
        var before = reached;
        var lister = Child.Start("list", f.Local("L2"));
        await Until(() => Volatile.Read(ref reached) > before, "the late listing to arrive");
        await Task.Delay(TimeSpan.FromSeconds(3));
        var waiting = !lister.HasExited;
        lister.Kill();
        await lister.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(30));
        f.Engine.Unadmitted = null;
        Assert(waiting, "A listing Windows had already ended was answered.");
        Console.WriteLine($"  a late listing Windows had ended was still waiting after 3 s, then ended; the control was refused at once ({reached} late listings reached, control [{control}])");

        // Windows refuses the disconnect: reported, not stopped, and the connection stays live and owned (callbacks still answered).
        // Through the tray's Quit: the app doesn't end while the engine hasn't stopped.
        var quits = 0;
        Connection.DisconnectHook = _ => unchecked((int)0x80070005);
        try { Assert(!await SyncTray.QuitAsync(f.Engine, () => quits++).WaitAsync(TimeSpan.FromSeconds(60)) && quits == 0, "Quit ended the app with the engine still connected."); }
        finally { Connection.DisconnectHook = null; }
        await reader.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(60));
        var outcome = await reader.StandardOutput.ReadToEndAsync();
        Assert(reader.ExitCode != 0 && f.Server.ReadsCancelled > 0, "The in-flight download wasn't cancelled: " + outcome);
        Assert(!f.Engine.Stopped && f.Engine.State().Text.Contains("couldn't disconnect"), "A refused disconnect counted as stopped, or an older error hid it: " + f.Engine.State().Text);
        clock.Restart();
        Assert(await Late() == "refused" && f.Server.ReadsStarted == reads && clock.Elapsed < TimeSpan.FromSeconds(20), "After a refused disconnect a callback wasn't answered.");

        // The retry disconnects for real.
        clock.Restart();
        Assert(await SyncTray.QuitAsync(f.Engine, () => quits++).WaitAsync(TimeSpan.FromSeconds(60)) && quits == 1, "Quit again didn't end the app.");
        Assert(f.Engine.Stopped, "The retried shutdown didn't finish. " + f.Why());
        Console.WriteLine("  retried shutdown took " + clock.ElapsedMilliseconds + " ms; the waiting reader got: " + outcome);
        // Disconnected for real: a new engine connects to the same root and serves files.
        f.Server.StallRead = _ => false;
        f.StartEngine();
        Assert(await Read(f.Local("after.txt")) == "after", "The root didn't reconnect after shutdown.");
    }

    private static string Sha(byte[] bytes) => System.Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(bytes));

    private static async Task FetchFailures()
    {
        var bytes = RandomBytes(3 * (1 << 20) + 123); // not a whole number of pages: the last transfer ends at the file's end
        var f = await Fixture.StartAsync(s => { s.PutBytes("odd.bin", bytes); s.PutBytes("two.bin", RandomBytes(1 << 20)); s.PutBytes("three.bin", RandomBytes(3 << 20)); });
        f.Server.FailBodyAfter = p => p == "odd.bin" ? (1 << 20) + 5000 : -1; // the first 1 MiB chunk goes through, then the body breaks
        var submitted = new ConcurrentQueue<(long Offset, long Length, int Result)>();
        f.Engine!.Submitted = (offset, length, result) => submitted.Enqueue((offset, length, result));
        string first;
        try { first = await Child.Run("sha", f.Local("odd.bin")); } catch (IOException error) { first = "failed: " + error.Message; }
        Assert(first.StartsWith("failed", StringComparison.Ordinal), "A broken download was read as whole: " + first);
        Assert(f.Engine!.Drain(TimeSpan.FromSeconds(10)), "Failed download work still running.");
        Assert(!f.Statuses.Any(text => text.Contains("wasn't confirmed")), "Windows refused how the failure was answered (a range not owed?). " + f.Why());
        f.Server.FailBodyAfter = _ => -1;
        Assert(await Child.Run("sha", f.Local("odd.bin")) == Sha(bytes), "The file doesn't download whole after a failure.");
        Assert(!f.Statuses.Any(text => text.Contains("wasn't confirmed")), "A download answer was refused. " + f.Why());
        // Every range sent to Windows, data or failure, starts on a page and is whole pages long unless it ends at the file's end.
        var odd = submitted.Where(s => s.Offset % 4096 != 0 || (s.Length % 4096 != 0 && s.Offset + s.Length != bytes.Length)).ToList();
        Assert(submitted.Count > 0 && odd.Count == 0 && submitted.All(s => s.Result >= 0), $"{submitted.Count} ranges sent; not page-aligned or refused: " + string.Join(", ", odd));

        // The request is live but Windows refuses the failure answer once (sent on a key it doesn't know): it is answered again,
        // so the reader gets the failure now instead of after Windows' 60-second timeout.
        submitted.Clear();
        f.Server.FailBodyAfter = p => p == "two.bin" ? 0 : -1;
        var once = 1;
        f.Engine.FailHook = c => Interlocked.Exchange(ref once, 0) == 1 ? c with { Connection = c.Connection ^ 0x5A5A5A5A } : c;
        var clock = Stopwatch.StartNew();
        try { await Child.Run("sha", f.Local("two.bin")); throw new Exception("A failed download was read."); } catch (IOException) { }
        f.Engine.FailHook = null;
        var answers = submitted.ToList();
        Assert(clock.Elapsed < TimeSpan.FromSeconds(30) && answers.Count >= 2 && answers[0].Result < 0 && answers.Skip(1).All(a => a.Result >= 0)
            && answers[1].Offset == answers[0].Offset && answers[1].Length == answers[0].Length,
            $"A refused failure answer wasn't answered again once ({clock.Elapsed.TotalSeconds:0.0} s): " + string.Join(", ", answers));
        Console.WriteLine($"  the refused failure answer got 0x{answers[0].Result:X8}");

        // Stopping begins (admission closed, as Quit does first) right after the first data part: no data part is claimed
        // after that, and what is still owed is answered as cancelled through the ledger.
        f.Server.FailBodyAfter = _ => -1;
        var stopped = 0;
        var afterStop = new ConcurrentQueue<(long Offset, int Result, bool Failure)>();
        var failing = new System.Threading.ThreadLocal<bool>();
        f.Engine.FailHook = c => { failing.Value = true; return c; };
        f.Engine.Submitted = (offset, length, result) => {
            var failure = failing.Value; failing.Value = false;
            if (Volatile.Read(ref stopped) == 1) afterStop.Enqueue((offset, result, failure));
            else if (!failure && Interlocked.Exchange(ref stopped, 1) == 0) f.Engine.CloseAdmission();
        };
        try { await Child.Run("sha", f.Local("odd.bin").Replace("odd.bin", "three.bin")); throw new Exception("A download stopped midway was read whole."); } catch (IOException) { }
        Assert(f.Engine.Drain(TimeSpan.FromSeconds(10)), "Download work still running after stop began.");
        var late = afterStop.ToList();
        Assert(stopped == 1 && late.Count > 0 && late.All(a => a.Failure && a.Result >= 0), "After stopping began a data part was handed over, or the rest wasn't answered: " + string.Join(", ", late));
        f.Engine.FailHook = null; f.Engine.Submitted = null;
        f.Engine.Dispose();
        Assert(f.Engine.Stopped, "The engine didn't stop. " + f.Why());
    }

    private static async Task PopulationCollision()
    {
        var f = await Fixture.StartAsync(s => { s.Dir("Den"); s.Put("Den/dup.txt", "server dup"); s.Put("Den/other.txt", "o"); });
        Assert((await List(f.Root)).SequenceEqual(["Den"]), "Setup failed. " + f.Why());
        // Made by this process, so Windows doesn't fill the folder first: a local file already has a server name.
        var dup = Path.Combine(f.Local("Den"), "dup.txt");
        await File.WriteAllTextAsync(dup, "local dup");
        Assert(f.Server.Lists.GetValueOrDefault("Den") == 0, "The folder filled for the provider's own process.");
        var first = await List(f.Local("Den"));
        Assert(first.SequenceEqual(["dup.txt", "other.txt"]) && f.Server.Lists.GetValueOrDefault("Den") >= 1,
            $"The folder didn't fill around the collision: {string.Join(",", first)}. " + f.Why());
        // Not final while the name shows something else: Windows keeps asking (measured: twice per listing then).
        var before = f.Server.Lists.GetValueOrDefault("Den");
        await List(f.Local("Den"));
        Assert(f.Server.Lists.GetValueOrDefault("Den") > before, "A folder whose server item isn't shown (a local file has its name) was marked filled.");
        Assert(await File.ReadAllTextAsync(dup) == "local dup", "The local file was replaced when the folder filled.");
        // Checked as a local change: kept as a conflict copy, and the name shows the server's version.
        await f.Engine!.ReconcileAsync(dup, default);
        var copy = Directory.GetFiles(f.Local("Den"), "dup (conflict*").Single();
        Assert(await Read(copy) == "local dup" && f.Server.Text("Den/" + Path.GetFileName(copy)) == "local dup", "The local bytes didn't become a conflict copy. " + f.Why());
        Assert(await Read(dup) == "server dup" && f.Server.Text("Den/dup.txt") == "server dup", "The server version was overwritten or isn't shown.");
        // Now every server item shows: the client's own fill (the folder was queued again) marks it filled, and Windows stops asking.
        await f.Engine.ReconcileAsync(f.Local("Den"), default);
        var asked = f.Server.Lists.GetValueOrDefault("Den");
        await List(f.Local("Den")); await List(f.Local("Den"));
        Assert(f.Server.Lists.GetValueOrDefault("Den") == asked && f.Engine.Records.IsPopulated("Den"), "Once represented, the client didn't finish the fill.");
    }

    private static async Task AckRefused()
    {
        var f = await Fixture.StartAsync(s => { s.Put("del.txt", "d"); s.Put("ren.txt", "r"); s.Dir("B"); });
        Assert((await List(f.Root)).SequenceEqual(["B", "del.txt", "ren.txt"]) && (await List(f.Local("B"))).Length == 0, "Setup failed. " + f.Why());
        // Each ACK goes out on a connection key Windows doesn't know, so Windows refuses it (a wrong request key alone is accepted).
        f.Engine!.AckHook = c => c with { Connection = c.Connection ^ 0x5A5A5A5A };
        async Task<string> Outside(params string[] args) { try { await Child.Run(args); return args[0] + " done"; } catch (IOException) { return args[0] + " failed"; } }
        var deleting = Outside("delete", f.Local("del.txt"));
        var moving = Outside("move", f.Local("ren.txt"), Path.Combine(f.Local("B"), "ren.txt"));
        try { await Until(() => f.Statuses.Count(text => text.Contains("didn't confirm it here")) >= 2, "both refused ACKs to be reported", 60); }
        catch (Exception error) { throw new Exception(error.Message + " " + f.Why() + " server: " + string.Join(",", f.Server.Changes)); }
        f.Engine.AckHook = null;
        Assert(!f.Server.Files.ContainsKey("del.txt") && f.Server.Text("B/ren.txt") == "r", "The server didn't take both changes.");
        // The real requests were never answered (the hook sent each ACK elsewhere), and Windows keeps an unanswered delete or
        // rename open: measured, it doesn't time it out like a download, nor end it on a disconnect. So the outside programs
        // are ended here; then the app restarts, and the folders are checked from the saved records alone.
        await Task.Delay(TimeSpan.FromSeconds(5));
        var waited = !deleting.IsCompleted && !moving.IsCompleted;
        Child.KillAll();
        var outcomes = await Task.WhenAll(deleting, moving).WaitAsync(TimeSpan.FromSeconds(60));
        Console.WriteLine($"  the outside programs {(waited ? "were still waiting after 5 s and were ended" : "finished")}: " + string.Join(", ", outcomes)
            + $"; then here: del.txt {(File.Exists(f.Local("del.txt")) ? "kept" : "gone")}, ren.txt {(File.Exists(f.Local("ren.txt")) ? "kept" : "moved")}");
        f.Engine.Dispose();
        Assert(f.Engine.Stopped, "The engine didn't stop. " + f.Why());
        f.StartEngine();
        // Recorded as unsettled before Windows was answered, so the restart still knows; a check puts the folders right.
        var unsettled = f.Engine!.Records.Unsettled().Order().ToList();
        Assert(unsettled.SequenceEqual(["", "B"]) && f.Engine.State().Text.StartsWith("Syncing"), "The unconfirmed changes weren't kept as unsettled: "
            + string.Join(",", unsettled) + " / " + f.Engine.State().Text);
        Assert(await f.Engine.PollAsync(default) && f.Engine.Records.Unsettled().Count == 0, "Checking didn't settle the folders. " + f.Why());
        Assert(!File.Exists(f.Local("del.txt")) && !File.Exists(f.Local("ren.txt")) && await Read(Path.Combine(f.Local("B"), "ren.txt")) == "r",
            "The local folders didn't follow the server. " + f.Why());
        Assert(f.Server.Changes.Count(c => c == "DELETE del.txt") == 1 && f.Server.Changes.Count(c => c.StartsWith("MOVE ren.txt", StringComparison.Ordinal)) == 1
            && f.Server.Changes.Count == 2, "A change was sent again: " + string.Join(",", f.Server.Changes));
    }

    private static async Task DirectReplace()
    {
        // A program renames its own temporary file over the document. Windows tells the client only when that temporary file is
        // one of its placeholders (here: another document stepped aside to a temporary name, then edited); a plain new file
        // replacing it isn't reported, and is uploaded as a new file (a conflict copy when the name exists: nothing is lost).
        var f = await Fixture.StartAsync(s => { foreach (var n in new[] { "doc", "raced", "draft1", "draft2" }) s.Put(n + ".docx", n + " v1"); });
        await List(f.Root);
        foreach (var (draft, doc) in new[] { ("draft1", "doc"), ("draft2", "raced") }) {
            Assert(await Read(f.Local(doc + ".docx")) == doc + " v1" && await Read(f.Local(draft + ".docx")) == draft + " v1", "The documents didn't download.");
            await Child.Run("move", f.Local(draft + ".docx"), f.Local("~" + draft + ".tmp"));
            await Child.Run("write", f.Local("~" + draft + ".tmp"), "saved " + doc);
            await Child.Run("replace", f.Local("~" + draft + ".tmp"), f.Local(doc + ".docx"));
        }
        Assert(f.Engine!.Records.Base("doc.docx") is not null && File.ReadAllText(f.StatePath).Contains("doc.docx"), "The replaced version wasn't recorded and saved.");
        f.Server.Put("raced.docx", "someone else's version"); // changed on the server before this save uploads
        await f.Engine.ReconcileAsync(f.Local("doc.docx"), default);
        await f.Engine.ReconcileAsync(f.Local("raced.docx"), default);
        Assert(f.Server.Text("doc.docx") == "saved doc", "The save didn't reach the server over the version it replaced: " + f.Server.Text("doc.docx") + " " + f.Why());
        Assert(f.Server.Text("raced.docx") == "someone else's version" && await Read(f.Local("raced.docx")) == "someone else's version",
            "A save over a version the server no longer has overwrote it. " + f.Why());
        var copies = Directory.GetFiles(f.Root, "raced (conflict*");
        Assert(copies.Length == 1 && await Read(copies[0]) == "saved raced" && !Directory.GetFiles(f.Root, "doc (conflict*").Any(), "Files here: " + string.Join(", ", Directory.GetFiles(f.Root).Select(Path.GetFileName)));
        Assert(f.Server.Changes.All(c => c.StartsWith("PUT ", StringComparison.Ordinal)) && f.Server.Changes.Count(c => c == "PUT doc.docx") == 1,
            "The save sent more than uploads: " + string.Join(", ", f.Server.Changes));
        Assert(f.Engine.Records.Base("doc.docx") is null && f.Engine.Records.Base("raced.docx") is null, "A used save base was kept.");
    }

    private static async Task ColdCollisions()
    {
        var f = await Fixture.StartAsync(s => { s.Dir("Den"); s.Put("Den/bad:name", "b"); s.Put("Den/Dup.txt", "1"); s.Put("Den/dup.TXT", "2"); s.Put("Den/ok.txt", "ok"); });
        await List(f.Root);
        Assert((await List(f.Local("Den"))).SequenceEqual(["ok.txt"]), "The first listing showed more than the names Windows can hold once. " + f.Why());
        var asked = f.Server.Lists.GetValueOrDefault("Den");
        Assert((await List(f.Local("Den"))).SequenceEqual(["ok.txt"]) && f.Server.Lists.GetValueOrDefault("Den") > asked,
            "A listing missing names was marked filled (Windows stopped asking).");
        Assert(f.Engine!.State().Text.StartsWith("Error \u2013"), "The names that can't be shown aren't reported: " + f.Engine.State().Text);
        f.Server.Remove("Den/bad:name"); f.Server.Remove("Den/dup.TXT");
        Assert((await List(f.Local("Den"))).SequenceEqual(["Dup.txt", "ok.txt"]), "Fixed server names weren't shown. " + f.Why());
        asked = f.Server.Lists.GetValueOrDefault("Den");
        await List(f.Local("Den")); await List(f.Local("Den"));
        Assert(f.Server.Lists.GetValueOrDefault("Den") == asked, "Once whole, the folder still wasn't marked filled.");
        Assert(!f.Engine.State().Text.StartsWith("Error"), "The error stayed after the names were fixed: " + f.Engine.State().Text);
        Assert(f.Server.Changes.IsEmpty, "Listing changed the server: " + string.Join(", ", f.Server.Changes));
    }

    private static async Task FailedCreate()
    {
        var f = await Fixture.StartAsync(s => s.Put("a.txt", "a"));
        await List(f.Root);
        f.Server.Put("new.txt", "new");
        f.Engine!.FailCreate = name => name == "new.txt";
        await f.Engine.PollAsync(default);
        await f.Engine.PollAsync(default); // nothing exists at the name: the error must stay anyway
        Assert(f.Engine.State().Text is var text && text.StartsWith("Error –") && text.Contains("new.txt"), "A failed create showed: " + text);
        f.Engine.FailCreate = null;
        await f.Engine.PollAsync(default);
        Assert((await List(f.Root)).SequenceEqual(["a.txt", "new.txt"]) && !f.Engine.State().Text.StartsWith("Error"), "The item didn't show once it could: " + f.Engine.State().Text);

        // The same at a cold root's first listing: the client retries on its own (nothing lists the root again meanwhile).
        var g = await Fixture.StartAsync(s => { s.Put("a.txt", "a"); s.Put("new.txt", "new"); });
        g.Engine!.FailCreate = name => name == "new.txt";
        Assert((await List(g.Root)).SequenceEqual(["a.txt"]), "Setup: the failed item showed.");
        var lists = g.Server.Lists.GetValueOrDefault("");
        g.Engine.HoldBackground = false;
        await Task.Delay(TimeSpan.FromSeconds(8)); // a background retry that still fails
        Assert(g.Engine.State().Text.StartsWith("Error") && g.Server.Lists.GetValueOrDefault("") > lists,
            "The cold root wasn't retried in the background, or its error cleared: " + g.Engine.State().Text);
        g.Engine.FailCreate = null;
        await Until(() => g.Engine.Records.IsPopulated("") && !g.Engine.State().Text.StartsWith("Error"), "the cold root to fill on its own", 60);
        g.Engine.HoldBackground = true;
        Assert((await List(g.Root)).SequenceEqual(["a.txt", "new.txt"]), "The retried item isn't here.");

        // A failed item in a filtered folder (Q) is retried by the client too; so is one from a full listing whose folder is
        // filtered by the retry (W). Neither folder is marked filled. A pending folder moved here (R) retires its intent.
        var h = await Fixture.StartAsync(s => { s.Dir("Q"); s.Put("Q/q1.txt", "1"); s.Put("Q/q2.txt", "2");
            s.Dir("W"); s.Put("W/w1.txt", "1"); s.Put("W/w2.txt", "2"); s.Dir("R"); s.Put("R/r1.txt", "1"); });
        await List(h.Root);
        h.Server.Hidden["Q/hidden.txt"] = 0;
        h.Engine!.FailCreate = name => name is "q2.txt" or "w2.txt" or "r1.txt";
        Assert((await List(h.Local("Q"))).SequenceEqual(["q1.txt"]) && (await List(h.Local("W"))).SequenceEqual(["w1.txt"]) && (await List(h.Local("R"))).Length == 0,
            "Setup: a failed item showed.");
        Assert(new[] { "Q", "W", "R" }.All(n => h.Engine.Filling.Contains(h.Local(n))), "A failed item wasn't queued for the client: " + string.Join("|", h.Engine.Filling));
        h.Server.Hidden["W/hidden.txt"] = 0;
        await Child.Run("movedir", h.Local("R"), h.Local("R2"));
        File.WriteAllText(h.Local("R"), "now a file"); // a plain file takes the old name before the retry
        h.Engine.FailCreate = null;
        foreach (var name in new[] { "Q", "W", "R" }) await h.Engine.ReconcileAsync(h.Local(name), default);
        Assert(h.Engine.Filling.Count == 0, "Fill intent was left: " + string.Join("|", h.Engine.Filling));
        Assert(!h.Engine.Records.IsPopulated("Q") && !h.Engine.Records.IsPopulated("W"), "A filtered folder was marked filled.");
        await h.Engine.PollAsync(default);
        Assert((await List(h.Local("Q"))).SequenceEqual(["q1.txt", "q2.txt"]) && (await List(h.Local("W"))).SequenceEqual(["w1.txt", "w2.txt"])
            && (await List(h.Local("R2"))).SequenceEqual(["r1.txt"]) && !h.Engine.State().Text.StartsWith("Error"),
            "The retried items didn't show, or an error stayed: " + h.Engine.State().Text + " " + h.Why());

        // An older retry can't retire newer failed work. Z's retry lists (its answer held); a newer open meanwhile can't show
        // z3.txt; the older retry then completes. The newer intent and error stay, so the next due retry repairs it, before
        // anything opens Z again.
        h.Server.Dir("Z"); h.Server.Put("Z/z1.txt", "1"); h.Server.Put("Z/z2.txt", "2");
        h.Server.Hidden["Z/hidden.txt"] = 0;
        await h.Engine.PollAsync(default);
        h.Engine.FailCreate = name => name == "z2.txt";
        Assert((await List(h.Local("Z"))).SequenceEqual(["z1.txt"]) && h.Engine.Filling.Contains(h.Local("Z")), "Setup: Z's failure wasn't queued.");
        h.Engine.FailCreate = null;
        var release = new TaskCompletionSource();
        var holds = 0;
        h.Server.HoldList = p => p == "Z" && Interlocked.Increment(ref holds) == 1 ? release.Task : Task.CompletedTask;
        var older = h.Engine.ReconcileAsync(h.Local("Z"), default);
        await Until(() => Volatile.Read(ref holds) == 1, "the older retry to list");
        h.Server.Put("Z/z3.txt", "3");
        h.Engine.FailCreate = name => name == "z3.txt";
        var newer = await List(h.Local("Z"));
        Assert(!newer.Contains("z3.txt") && h.Engine.Filling.Contains(h.Local("Z")), "Setup: the newer open showed z3.txt or queued nothing: " + string.Join(",", newer));
        release.SetResult();
        await older;
        h.Server.HoldList = null;
        Assert(h.Engine.Filling.Contains(h.Local("Z")) && h.Engine.State().Text.StartsWith("Error"),
            "An older retry retired newer failed work: " + h.Engine.State().Text + ", queued [" + string.Join("|", h.Engine.Filling) + "]");
        h.Engine.FailCreate = null;
        var asked = h.Server.Lists.GetValueOrDefault("Z");
        await h.Engine.ReconcileAsync(h.Local("Z"), default); // the due retry
        Assert(h.Engine.Filling.Count == 0 && h.Server.Lists.GetValueOrDefault("Z") == asked + 1 && !h.Engine.State().Text.StartsWith("Error") && !h.Engine.Records.IsPopulated("Z"),
            $"The due retry didn't repair Z (asked {h.Server.Lists.GetValueOrDefault("Z") - asked}): " + h.Engine.State().Text);
        Assert((await List(h.Local("Z"))).SequenceEqual(["z1.txt", "z2.txt", "z3.txt"]), "Z's items aren't all here.");

        // Two more ways an error or intent could go before the folder's own repair. Pa: its parent's check (the root) sees
        // nothing to do for Pa itself. V: moved away (the check sees it missing), then moved back and opened, failing again,
        // before that check retires what it saw. Both stay errors until the client's own due retry repairs them.
        h.Server.Dir("Pa"); h.Server.Put("Pa/pa.txt", "a"); h.Server.Dir("V"); h.Server.Put("V/v1.txt", "1");
        await h.Engine.PollAsync(default);
        h.Engine.FailCreate = name => name is "pa.txt" or "v1.txt";
        Assert((await List(h.Local("Pa"))).Length == 0 && (await List(h.Local("V"))).Length == 0, "Setup: a failed item showed.");
        await h.Engine.PollAsync(default);
        Assert(h.Engine.Filling.Contains(h.Local("Pa")) && h.Engine.State().Text.StartsWith("Error"), "The parent's check cleared Pa's fill error: " + h.Engine.State().Text);
        await Child.Run("movedir", h.Local("V"), h.Local("V2"));
        var reopened = false;
        h.Engine.BeforeChange = p => {
            if (p != h.Local("V")) return;
            h.Engine.BeforeChange = null;
            Child.Run("movedir", h.Local("V2"), h.Local("V")).GetAwaiter().GetResult();
            reopened = List(h.Local("V")).GetAwaiter().GetResult().Length == 0 && h.Engine.Filling.Contains(h.Local("V")); // a reopened failed open
        };
        try { await h.Engine.ReconcileAsync(h.Local("V"), default); } catch (IOException) { } // its own retry still fails
        Assert(reopened && h.Engine.Filling.Contains(h.Local("V")) && h.Engine.State().Text.StartsWith("Error"),
            $"A check that saw V missing retired its reopened failed open (witnessed {reopened}): " + h.Engine.State().Text);
        // The client's own due retries (the running tray), before anything opens either folder again.
        h.Engine.FailCreate = null;
        var askedPa = h.Server.Lists.GetValueOrDefault("Pa"); var askedV = h.Server.Lists.GetValueOrDefault("V");
        h.Engine.HoldBackground = false;
        await Until(() => !h.Engine.Filling.Contains(h.Local("Pa")) && !h.Engine.Filling.Contains(h.Local("V")) && !h.Engine.State().Text.StartsWith("Error"),
            "the due retries to repair Pa and V: " + h.Engine.State().Text, 60);
        h.Engine.HoldBackground = true;
        Assert(h.Server.Lists.GetValueOrDefault("Pa") > askedPa && h.Server.Lists.GetValueOrDefault("V") > askedV, "Pa and V weren't retried by the client.");
        askedPa = h.Server.Lists.GetValueOrDefault("Pa"); askedV = h.Server.Lists.GetValueOrDefault("V");
        Assert((await List(h.Local("Pa"))).SequenceEqual(["pa.txt"]) && (await List(h.Local("V"))).SequenceEqual(["v1.txt"])
            && h.Server.Lists.GetValueOrDefault("Pa") == askedPa && h.Server.Lists.GetValueOrDefault("V") == askedV,
            "The repaired items weren't already here (opening them listed the server again).");
        // Pb: new on the server. The root's check makes it, and its first open fails right before that check clears Pb's
        // error. Pb's new error and intent stay.
        h.Server.Dir("Pb"); h.Server.Put("Pb/pb.txt", "b");
        h.Engine.FailCreate = name => name == "pb.txt";
        var opened = false;
        h.Engine.BeforeClear = p => {
            if (p != h.Local("Pb")) return;
            h.Engine.BeforeClear = null;
            opened = List(h.Local("Pb")).GetAwaiter().GetResult().Length == 0 && SpinWait.SpinUntil(() => h.Engine.Filling.Contains(h.Local("Pb")), 5000); // the mark follows the answer
        };
        await h.Engine.PollAsync(default);
        h.Engine.BeforeClear = null;
        Assert(opened && h.Engine.Filling.Contains(h.Local("Pb")) && h.Engine.State().Text.StartsWith("Error"),
            $"The root's check cleared Pb's newer fill error (witnessed {opened}): " + h.Engine.State().Text);
        h.Engine.FailCreate = null;
        h.Engine.HoldBackground = false;
        await Until(() => !h.Engine.Filling.Contains(h.Local("Pb")) && !h.Engine.State().Text.StartsWith("Error"), "the due retry to repair Pb: " + h.Engine.State().Text, 60);
        h.Engine.HoldBackground = true;
        Assert((await List(h.Local("Pb"))).SequenceEqual(["pb.txt"]), "Pb's item isn't here after its repair.");
    }

    private static async Task BusyRefresh()
    {
        var f = await Fixture.StartAsync(s => s.Put("s.txt", "one"));
        await List(f.Root);
        Assert(await Read(f.Local("s.txt")) == "one", "The file didn't download.");
        f.Server.Put("s.txt", "two");
        await using (var hold = await HoldAsync(f.Local("s.txt"), "r", "r")) {
            await f.Engine!.PollAsync(default);
            Assert(f.Engine.State().Text is var text && text.StartsWith("Error \u2013") && text.Contains("s.txt"), "A refresh that couldn't apply showed: " + text);
        }
        await f.Engine.PollAsync(default);
        Assert(await Read(f.Local("s.txt")) == "two" && !f.Engine.State().Text.StartsWith("Error"), "The update wasn't applied once closed: " + f.Engine.State().Text);
    }

    private static async Task ClearRefusals()
    {
        var f = await Fixture.StartAsync(_ => { });
        await File.WriteAllTextAsync(f.Local("keep.txt"), "keep");
        var shaped = Path.Combine(f.Folder, "root-moved"); // a leftover's name, but a junction to the live root
        Junction(shaped, f.Root);
        foreach (var bad in new[] { TestParent, TestBase, f.Folder, f.Root, shaped, Path.GetTempPath(), Environment.GetFolderPath(Environment.SpecialFolder.UserProfile) })
            await Throws<Exception>(() => ClearLeftoverAsync(bad), "Clearing " + bad);
        Assert(await File.ReadAllTextAsync(f.Local("keep.txt")) == "keep" && SyncRoot.Registered(f.Id) is not null && Directory.Exists(f.Root),
            "A refused clear changed something.");
        // A real leftover (an unregistered root in its run folder) is cleared.
        var leftover = Path.Combine(NewFolder(), "root");
        Directory.CreateDirectory(leftover);
        await File.WriteAllTextAsync(Path.Combine(leftover, "left.txt"), "left");
        await ClearLeftoverAsync(leftover);
        Assert(!Directory.Exists(leftover), "A leftover root wasn't cleared.");
    }

    private static async Task Unregister()
    {
        // Nothing registered under the id: nothing anywhere is touched.
        var plain = NewFolder();
        await File.WriteAllTextAsync(Path.Combine(plain, "ordinary.txt"), "ordinary");
        Assert(App.UnregisterDeveloperRoot("LedgeTop.Files.Test!" + Sid + "!none", plain) == 0 && File.Exists(Path.Combine(plain, "ordinary.txt")), "An ordinary folder was touched.");
        Assert(App.UnregisterDeveloperRoot("OneDrive!" + Sid + "!Personal", plain) == 1, "Another provider's id wasn't refused.");

        // A registration this app didn't record (no binding) is left alone.
        var foreignId = "LedgeTop.Files.Test!" + Sid + "!" + Guid.NewGuid().ToString("N")[..8];
        var foreign = Path.Combine(NewFolder(), "root");
        Directory.CreateDirectory(foreign);
        await File.WriteAllTextAsync(Path.Combine(foreign, "theirs.txt"), "theirs");
        await RawRegisterAsync(foreignId, foreign);
        Assert(SyncRoot.Registered(foreignId) is { Binding: null }, "The foreign registration isn't visible.");
        Assert(App.UnregisterDeveloperRoot(foreignId, foreign) == 1 && SyncRoot.Registered(foreignId) is not null && File.Exists(Path.Combine(foreign, "theirs.txt")),
            "A registration without our binding was acted on.");

        // Our root: only the registration goes; downloaded, changed and local-only files all stay with their bytes.
        var f = await Fixture.StartAsync(s => { s.Put("synced.txt", "synced"); s.Put("changed.txt", "server"); });
        Assert(await Read(f.Local("synced.txt")) == "synced" && await Read(f.Local("changed.txt")) == "server", "Download failed. " + f.Why());
        await Write(f.Local("changed.txt"), "changed here");
        await File.WriteAllTextAsync(f.Local("mine.txt"), "local only");
        f.Engine!.Dispose();
        Assert(f.Engine.Stopped, "The engine didn't stop. " + f.Why());
        f.Engine = null; // the app isn't running when a developer unregisters
        Assert(App.UnregisterDeveloperRoot(f.Id, Path.Combine(f.Folder, "elsewhere")) == 1 && SyncRoot.Registered(f.Id) is not null,
            "Our registration was acted on for a folder other than the one the app uses.");
        // A filled root is itself a Cloud Files placeholder (a reparse point that isn't a link): that must not count as one.
        Console.WriteLine("  root is a reparse point before unregister: " + ((File.GetAttributes(f.Root) & System.IO.FileAttributes.ReparsePoint) != 0));
        Assert(App.UnregisterDeveloperRoot(f.Id, f.Root) == 0, "Unregister refused our own root: " + App.UnregisterRefusal);
        Assert(SyncRoot.Registered(f.Id) is null, "Still registered.");
        Assert(Directory.Exists(f.Root) && await Read(f.Local("mine.txt")) == "local only" && await Read(f.Local("changed.txt")) == "changed here",
            "Unregister deleted or changed local data.");
        Assert(await Read(f.Local("synced.txt")) == "synced", "Unregister removed or changed a synced file.");
        Assert(f.Server.Changes.IsEmpty, "Unregister reached the server: " + string.Join(",", f.Server.Changes));
        Console.WriteLine("  after unregister: " + string.Join(", ", Directory.GetFiles(f.Root).Select(p => Path.GetFileName(p) + (IsDehydrated(p) ? " (not on this PC)" : ""))));
    }

    /// <summary>A root a crashed run left in its own run folder (unregistered, so nothing can delete its placeholders):
    /// registered under a new test id, cleared locally, unregistered, removed. Only folders under the test parent.</summary>
    public static async Task ClearLeftoverAsync(string root)
    {
        root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(root));
        // Only <test parent>\run-<id>\ltsync-real-<id>\root (or root-moved), reached without any link, and not registered.
        Assert(Regex.IsMatch(Path.GetRelativePath(TestParent, root), @"\Arun-[0-9a-f]{12}\\ltsync-real-[0-9a-f]{12}\\root(-moved)?\z") && Directory.Exists(root),
            "not a leftover test root: " + root);
        Assert(!SyncEngine.HasLink(Path.GetDirectoryName(root)!), "behind a link: " + root);
        using (new Anchor(root)) { } // the root itself is no link
        Assert(!StorageProviderSyncRootManager.GetCurrentSyncRoots().Any(r => string.Equals(Path.TrimEndingDirectorySeparator(r.Path?.Path ?? ""), root, StringComparison.OrdinalIgnoreCase)),
            "a registered sync root: " + root);
        var id = "LedgeTop.Files.Test!" + Sid + "!" + Guid.NewGuid().ToString("N")[..8];
        await RawRegisterAsync(id, root);
        try { ClearLocal(root); } finally { SyncRoot.Unregister(id); }
        Directory.Delete(root);
    }

    private static async Task RawRegisterAsync(string id, string path)
    {
        lock (RawIds) RawIds.Add(id);
        StorageProviderSyncRootManager.Register(new StorageProviderSyncRootInfo {
            Id = id, Path = await StorageFolder.GetFolderFromPathAsync(path), DisplayNameResource = "LedgeTop Files Test", Version = "1",
            IconResource = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "imageres.dll") + ",-1043",
            HydrationPolicy = StorageProviderHydrationPolicy.Full, PopulationPolicy = StorageProviderPopulationPolicy.Full,
            InSyncPolicy = StorageProviderInSyncPolicy.Default, HardlinkPolicy = StorageProviderHardlinkPolicy.None, AllowPinning = true,
            Context = Encoding.UTF8.GetBytes(id).AsBuffer(),
        });
    }

    /// <summary>
    /// Removes this run's test roots and nothing else: engines stopped, links removed (never followed), placeholders deleted
    /// through a provider that answers locally (Windows needs one), its registrations removed, its run folder deleted. Then
    /// checks none of its ids is left.
    /// </summary>
    public static async Task CleanUpAsync()
    {
        Child.KillAll();
        var problems = new List<string>();
        foreach (var link in MadeLinks.AsEnumerable().Reverse()) {
            try { if (Directory.Exists(link)) Directory.Delete(link); } catch (Exception error) { problems.Add("link " + link + ": " + error.Message); }
        }
        foreach (var f in Fixtures) {
            try {
                f.Engine?.Dispose();
                f.Anchor?.Dispose();
                if (Directory.Exists(f.Root) && Directory.EnumerateFileSystemEntries(f.Root).Any()) {
                    if (SyncRoot.Registered(f.Id) is null) await RawRegisterAsync(f.Id, f.Root);
                    ClearLocal(f.Root);
                }
                SyncRoot.Unregister(f.Id);
            } catch (Exception error) { problems.Add(f.Id + ": " + error.Message); }
        }
        foreach (var id in RawIds) {
            try { SyncRoot.Unregister(id); } catch (Exception error) { problems.Add(id + ": " + error.Message); }
        }
        foreach (var folder in Folders) {
            try { if (Directory.Exists(folder)) Directory.Delete(folder, recursive: true); } catch (Exception error) { problems.Add(folder + ": " + error.Message); }
        }
        try {
            if (Directory.Exists(TestBase)) {
                foreach (var marker in Directory.GetFiles(TestBase)) File.Delete(marker); // child ready/go markers
                if (!Directory.EnumerateFileSystemEntries(TestBase).Any()) Directory.Delete(TestBase);
            }
            if (Directory.Exists(TestParent) && !Directory.EnumerateFileSystemEntries(TestParent).Any()) Directory.Delete(TestParent);
        } catch (Exception error) { problems.Add(TestBase + ": " + error.Message); }
        // Only this run's ids are checked; another run's roots are never touched or reported.
        var ours = Fixtures.Select(f => f.Id).Concat(RawIds).ToHashSet(StringComparer.Ordinal);
        var left = StorageProviderSyncRootManager.GetCurrentSyncRoots().Select(r => r.Id).Where(ours.Contains).ToList();
        using (var key = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\SyncRootManager"))
            left.AddRange((key?.GetSubKeyNames() ?? []).Where(ours.Contains));
        if (left.Count > 0) problems.Add("still registered: " + string.Join(", ", left.Distinct()));
        if (problems.Count > 0) throw new Exception(string.Join(" | ", problems));
    }

    /// <summary>Test cleanup only: deletes everything in a test root, answering Windows locally (nothing reaches any server).</summary>
    private static void ClearLocal(string root)
    {
        using var anchor = new Anchor(root);
        Callback Quiet(Action<nint, nint> handler) => (info, parameters) => { try { handler(info, parameters); } catch { } };
        using (new Connection(root, [
            (CallbackType.FetchPlaceholders, Quiet((info, _) => {
                var callback = CallbackInfo.Read(info);
                TransferPlaceholders(callback, "", [], 0, final: true);
                using var handle = Open(callback.Path, anchor, WriteAttributes);
                Update(handle, SyncRules.Identity(null, ""), DisableOnDemandPopulation | MarkInSync);
            })),
            (CallbackType.FetchData, Quiet((info, parameters) => TransferData(CallbackInfo.Read(info), Unsuccessful, 0, Marshal.ReadInt64(parameters, 16), Marshal.ReadInt64(parameters, 24)))),
            (CallbackType.NotifyDelete, Quiet((info, _) => AckDelete(CallbackInfo.Read(info), Ok))),
            (CallbackType.NotifyRename, Quiet((info, _) => AckRename(CallbackInfo.Read(info), Ok))),
        ])) {
            foreach (var path in Directory.EnumerateFileSystemEntries(root).ToList()) {
                if (Directory.Exists(path)) Directory.Delete(path, recursive: true); else File.Delete(path);
            }
        }
    }

    /// <summary>A response body that fails after <paramref name="limit"/> bytes, like a dropped connection.</summary>
    private sealed class BreakingStream(byte[] bytes, long limit) : MemoryStream(bytes)
    {
        public override int Read(byte[] buffer, int offset, int count)
        {
            if (Position >= limit) throw new IOException("synthetic connection drop");
            return base.Read(buffer, offset, (int)Math.Min(count, limit - Position));
        }
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (Position >= limit) throw new IOException("synthetic connection drop");
            return base.ReadAsync(buffer[..(int)Math.Min(buffer.Length, limit - Position)], cancellationToken);
        }
        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
            ReadAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();
    }

    /// <summary>An in-memory files-sync: /v1/me, list, ranged GET, PUT and DELETE with preconditions, mkdir, move.
    /// "token-b" is staff-b, who alone sees names starting "OnlyB". Changes are recorded; reads can be held until cancelled.</summary>
    private sealed class FakeServer : HttpMessageHandler
    {
        public volatile string Token = "token-a";
        public readonly ConcurrentDictionary<string, byte[]> Files = new();
        public readonly ConcurrentDictionary<string, string> Etags = new();
        public readonly ConcurrentDictionary<string, byte> Dirs = new();
        public readonly ConcurrentDictionary<string, int> Lists = new();
        /// <summary>Paths staff-a can't see: 404 like a missing path, left out of listings, which then say "traverse".</summary>
        public readonly ConcurrentDictionary<string, byte> Hidden = new();
        public readonly ConcurrentQueue<string> Changes = new();
        public volatile Func<string, bool> StallRead = _ => false, FailPut = _ => false;
        /// <summary>A read of that path breaks after this many bytes of the body (-1: never).</summary>
        public volatile Func<string, long> FailBodyAfter = _ => -1;
        /// <summary>A listing of that path waits for this after its entries were taken (an older view answered late).</summary>
        public volatile Func<string, Task>? HoldList;
        /// <summary>A move of that path waits for this after it was made (the answer arrives late).</summary>
        public volatile Func<string, Task>? HoldMove;
        public int ReadsStarted, ReadsCancelled;
        private long version = 1;

        public void Put(string path, string text) => PutBytes(path, Encoding.UTF8.GetBytes(text));
        public void PutBytes(string path, byte[] bytes) => Store(path, bytes);
        public void Dir(string path) => Dirs[path] = 0;
        public void Remove(string path) { Files.TryRemove(path, out _); Etags.TryRemove(path, out _); }
        public string? Text(string path) => Files.TryGetValue(path, out var bytes) ? Encoding.UTF8.GetString(bytes) : null;

        private string Store(string path, byte[] bytes)
        {
            Files[path] = bytes;
            return Etags[path] = $"\"{bytes.Length:x}-{Interlocked.Increment(ref version):x}\"";
        }

        private static string Parent(string path) => path.LastIndexOf('/') is var i and >= 0 ? path[..i] : "";
        private static string Name(string path) => path[(path.LastIndexOf('/') + 1)..];
        private bool IsHidden(string path) => Hidden.Keys.Any(h => path == h || path.StartsWith(h + "/", StringComparison.Ordinal));
        private static bool Visible(string path, string user) => user == "staff-b" || !Name(path).StartsWith("OnlyB", StringComparison.Ordinal);

        private static HttpResponseMessage Json(int status, object body) =>
            new((HttpStatusCode)status) { Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json") };

        private static string? Header(HttpRequestMessage request, string name) => request.Headers.TryGetValues(name, out var values) ? values.Single() : null;

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel)
        {
            var user = Header(request, "Cf-Access-Jwt-Assertion") switch { "token-a" => "staff-a", "token-b" => "staff-b", _ => null };
            if (user is null) return Json(401, new { error = "unauthenticated" });
            var query = System.Web.HttpUtility.ParseQueryString(request.RequestUri!.Query);
            var path = query["path"] ?? "";
            var route = request.RequestUri.AbsolutePath;
            if (route == "/v1/me") return Json(200, new { id = user, email = user + "@example.invalid", name = user == "staff-a" ? "Ana" : "Bea" });
            if (request.Method != HttpMethod.Get && Header(request, "X-Files-Client") != "1") return Json(403, new { error = "client-header" });
            if (route == "/v1/list") Lists.AddOrUpdate(path, 1, (_, n) => n + 1); // every ask, answered or refused
            if (!Visible(path, user) || IsHidden(path)) return Json(404, new { error = "not-found" });
            switch (route, request.Method.Method) {
                case ("/v1/list", "GET"): {
                    if (path.Length > 0 && !Dirs.ContainsKey(path)) return Json(404, new { error = "not-found" });
                    const long mtime = 1_764_000_000_000_000_000;
                    var entries = Dirs.Keys.Where(d => Parent(d) == path && Visible(d, user) && !IsHidden(d))
                        .Select(d => (object)new { name = Name(d), dir = true, size = 0, mtime, access = "edit" })
                        .Concat(Files.Keys.Where(p => Parent(p) == path && Visible(p, user) && !IsHidden(p)).Select(p => (object)new {
                            name = Name(p), dir = false, size = Files[p].Length, mtime, etag = Etags[p], access = "edit" }))
                        .ToList();
                    var access = Hidden.Keys.Any(h => Parent(h) == path) ? "traverse" : "edit";
                    if (HoldList is { } hold) await hold(path);
                    return Json(200, new { path, access, entries });
                }
                case ("/v1/file", "GET"): {
                    if (!Files.TryGetValue(path, out var bytes)) return Json(404, new { error = "not-found" });
                    var etag = Etags[path];
                    Interlocked.Increment(ref ReadsStarted);
                    if (StallRead(path)) {
                        try { await Task.Delay(Timeout.Infinite, cancel); }
                        catch (OperationCanceledException) { Interlocked.Increment(ref ReadsCancelled); throw; }
                    }
                    var range = request.Headers.Range!.Ranges.Single();
                    long from = range.From!.Value, to = Math.Min(range.To!.Value, bytes.Length - 1);
                    var slice = bytes[(int)from..(int)(to + 1)];
                    var breakAt = FailBodyAfter(path);
                    var response = new HttpResponseMessage(HttpStatusCode.PartialContent) {
                        Content = breakAt >= 0 ? new StreamContent(new BreakingStream(slice, breakAt)) : new ByteArrayContent(slice) };
                    response.Headers.ETag = EntityTagHeaderValue.Parse(etag);
                    response.Content.Headers.ContentRange = new ContentRangeHeaderValue(from, to, bytes.Length);
                    return response;
                }
                case ("/v1/file", "PUT"): {
                    if (FailPut(path)) return Json(500, new { error = "synthetic-failure" });
                    var body = await request.Content!.ReadAsByteArrayAsync(cancel);
                    if (Header(request, "If-None-Match") == "*" && (Files.ContainsKey(path) || Dirs.ContainsKey(path))) return Json(412, new { error = "exists" });
                    if (Header(request, "If-Match") is { } match && Etags.GetValueOrDefault(path) != match) return Json(412, new { error = "changed" });
                    if (Parent(path).Length > 0 && !Dirs.ContainsKey(Parent(path))) return Json(404, new { error = "not-found" });
                    Changes.Enqueue("PUT " + path);
                    return Json(200, new { etag = Store(path, body) });
                }
                case ("/v1/file", "DELETE"): {
                    if (Files.ContainsKey(path)) {
                        if (Header(request, "If-Match") is not { } match || Etags.GetValueOrDefault(path) != match) return Json(412, new { error = "changed" });
                        Remove(path);
                    } else if (Dirs.ContainsKey(path)) {
                        foreach (var d in Dirs.Keys.Where(d => d == path || d.StartsWith(path + "/"))) Dirs.TryRemove(d, out _);
                        foreach (var p in Files.Keys.Where(p => p.StartsWith(path + "/"))) Remove(p);
                    } else return Json(404, new { error = "not-found" });
                    Changes.Enqueue("DELETE " + path);
                    return Json(200, new { ok = true });
                }
                case ("/v1/mkdir", "POST"): {
                    if (Parent(path).Length > 0 && !Dirs.ContainsKey(Parent(path))) return Json(404, new { error = "not-found" });
                    Dirs[path] = 0;
                    Changes.Enqueue("MKDIR " + path);
                    return Json(200, new { ok = true });
                }
                case ("/v1/move", "POST"): {
                    var target = query["to"] ?? "";
                    if (Files.TryGetValue(path, out var bytes)) {
                        if (Header(request, "If-Match") is not { } match || Etags.GetValueOrDefault(path) != match) return Json(412, new { error = "changed" });
                        Remove(path);
                        Store(target, bytes);
                    } else if (Dirs.ContainsKey(path)) {
                        foreach (var d in Dirs.Keys.Where(d => d == path || d.StartsWith(path + "/")).ToList()) { Dirs.TryRemove(d, out _); Dirs[target + d[path.Length..]] = 0; }
                        foreach (var p in Files.Keys.Where(p => p.StartsWith(path + "/")).ToList()) { var b = Files[p]; Remove(p); Store(target + p[path.Length..], b); }
                    } else return Json(404, new { error = "not-found" });
                    Changes.Enqueue("MOVE " + path + " " + target);
                    if (HoldMove is { } hold) await hold(path);
                    return Json(200, new { ok = true });
                }
                default: return Json(404, new { error = "unknown-route" });
            }
        }
    }
}
