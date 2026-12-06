using System.Collections.Concurrent;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;
using static LedgeTop.WindowsDownload.Sync.CloudFilesApi;

namespace LedgeTop.WindowsDownload.Sync;

/// <summary>
/// Keeps one registered sync root in step with files-sync. Windows asks for folder contents (FETCH_PLACEHOLDERS) and file
/// bytes (FETCH_DATA) through callbacks; this answers them from the server. Deletes and renames reach the server before
/// Windows completes them. New and changed local files upload once they have been closed and quiet for two seconds.
/// Every 60 seconds each folder that is filled locally is compared with the server. Items kept on this device (Explorer's
/// "Always keep on this device") are downloaded; a kept folder nobody used for the idle days is released once a day.
/// Every item is opened through <see cref="CloudFilesApi.Open"/>: links are never followed and nothing outside the root
/// is read or changed. A file is only deleted or freed through an exclusive handle, after its state is checked on that handle.
/// </summary>
public sealed class SyncEngine : IDisposable
{
    private readonly FilesApi api;
    private readonly string root, statePath, pendingFolder, binding;
    private readonly string[] controlFiles;
    private readonly Action<string, bool> status;
    private readonly CancellationTokenSource stop = new();
    private readonly ConcurrentDictionary<long, Fetch> fetches = new();
    private readonly ConcurrentDictionary<long, Listing> listings = new();
    private long workIds;
    // Callback work is accepted only while not stopping, and counted under the same lock, so shutdown waits for all of it.
    private readonly object gate = new();
    private bool stopping;
    private int active;
    private readonly ManualResetEventSlim idle = new(true);
    private readonly SyncState state;
    private readonly string user;
    private readonly int offlineIdleDays;
    private readonly ConcurrentDictionary<string, byte> hydrating = new(StringComparer.OrdinalIgnoreCase);
    // Local paths waiting to be checked, with when; local changes this client is making itself (callbacks skip the server).
    private readonly ConcurrentDictionary<string, DateTime> due = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, byte> own = new(StringComparer.OrdinalIgnoreCase);
    private readonly SemaphoreSlim work = new(1, 1);
    // What the tray shows: a path (or "folder:", "records", ...) whose last try failed, with its cause and next try; items
    // the server and this PC disagree on that need a person; a short notice; and whether syncing is paused.
    private readonly ConcurrentDictionary<string, (string Cause, DateTime RetryAt)> problems = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, int> failures = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, string> blocked = new(StringComparer.OrdinalIgnoreCase);
    private readonly object showing = new();
    private (string Text, DateTime Until)? notice;
    private string? shown;
    private volatile bool loginNeeded, accountChanged, synced, pollNow;
    private int pendingCopies;
    private Anchor? anchor;
    private Connection? connection;
    private FileSystemWatcher? watcher;
    private Task? loop;
    /// <summary>True once <see cref="Dispose"/> finished: all accepted work done and the folder disconnected.</summary>
    public bool Stopped { get; private set; }
    /// <summary>Test harness only: the background loop waits, so a test drives each pass itself.</summary>
    internal volatile bool HoldBackground;
    /// <summary>Test harness only: local paths this client is changing itself.</summary>
    internal ConcurrentDictionary<string, byte> Own => own;
    internal SyncState Records => state;
    /// <summary>Test harness only: runs just before a local item is uploaded, so a test can swap it meanwhile.</summary>
    internal Action<string>? BeforeChange;
    /// <summary>Test harness only: changes the callback an ACK is sent for, to see an ACK Windows refuses handled.</summary>
    internal Func<CallbackInfo, CallbackInfo>? AckHook;
    /// <summary>Tests: each range handed to Windows for a download (offset, length, HRESULT).</summary>
    internal Action<long, long, int>? Submitted;
    /// <summary>A download body must make progress within this, however large the file.</summary>
    internal static TimeSpan StallLimit = TimeSpan.FromSeconds(60);

    /// <summary>One FETCH_DATA being answered: its request, the page range owed, how far it is settled (bytes sent, or
    /// cancelled), and the parts Windows cancelled. Changed under its own lock.</summary>
    private sealed class Fetch(long transfer, long request, long start, long end, long size, CancellationTokenSource cancel)
    {
        internal readonly long Transfer = transfer, Request = request, Start = start, End = end, Size = size;
        internal readonly CancellationTokenSource Cancel = cancel;
        internal readonly List<(long Start, long End)> Cancelled = [];
        internal long Cursor = start;

        /// <summary>What of [from, to) is still owed: not yet settled and not cancelled (exact bytes).</summary>
        internal List<(long Start, long End)> Owed(long from, long to) { lock (this) return SyncRules.Needed(Math.Max(from, Cursor), to, Cancelled); }

        /// <summary>The next range to hand to Windows at or after <paramref name="at"/> within [at, to): whole pages around
        /// what is owed right now. Computed afresh before every native call, so a cancel that arrived meanwhile is respected
        /// (no lock is held across the native call: Windows may call back on another thread).</summary>
        internal (long Start, long End)? Next(long at, long to)
        {
            lock (this) {
                var parts = SyncRules.Submissions(SyncRules.Needed(Math.Max(at, Cursor), to, Cancelled), at, to, Size);
                return parts.Count > 0 ? parts[0] : null;
            }
        }

        /// <summary>Windows took [.., end): settled up to there.</summary>
        internal void Settled(long end) { lock (this) Cursor = Math.Max(Cursor, end); }
    }

    private sealed record Listing(long Transfer, long Request, CancellationTokenSource Cancel);

    /// <param name="binding">The server origin and account this root belongs to; state saved for another binding is ignored.</param>
    /// <param name="user">The signed-in person's name, used in conflict copy names.</param>
    /// <param name="status">A short line for the tray, and whether the person has to sign in again.</param>
    /// <param name="offlineIdleDays">A kept-offline folder with no activity for this many days is released.</param>
    /// <param name="controls">Other files this client reads its settings or sign-in from; never synced, never inside the root.</param>
    public SyncEngine(FilesApi api, string root, string statePath, string binding, string user, int offlineIdleDays, Action<string, bool> status,
        IReadOnlyCollection<string>? controls = null)
    {
        this.api = api; this.root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(root));
        this.statePath = Path.GetFullPath(statePath); this.user = user; this.status = status; this.binding = binding;
        this.offlineIdleDays = offlineIdleDays;
        controlFiles = [this.statePath, .. (controls ?? []).Select(Path.GetFullPath)];
        // Control files live outside the synced folder and never behind a link.
        var control = Path.GetDirectoryName(this.statePath)!;
        if (controlFiles.Append(control).Any(file => SyncRules.ToRemote(this.root, file) is not null))
            throw new IOException("Ledge Top Files' own settings can't be inside the synced folder.");
        Directory.CreateDirectory(control);
        if (LinkOnPath(this.statePath)) throw new LinkRefusedException(this.statePath);
        pendingFolder = Path.Combine(control, "pending");
        state = SyncState.Load(this.statePath, binding);
    }

    public void Start()
    {
        anchor = new Anchor(root);
        connection = new Connection(root, [
            (CallbackType.FetchPlaceholders, Guard(OnFetchPlaceholders)), (CallbackType.FetchData, Guard(OnFetchData)),
            (CallbackType.CancelFetchData, Guard(OnCancelFetchData)), (CallbackType.CancelFetchPlaceholders, Guard(OnCancelFetchPlaceholders)),
            (CallbackType.NotifyDelete, Guard(OnNotifyDelete)),
            (CallbackType.NotifyRename, Guard(OnNotifyRename)), (CallbackType.NotifyFileOpenCompletion, Guard(OnOpened)),
        ]);
        watcher = new FileSystemWatcher(root) { IncludeSubdirectories = true, InternalBufferSize = 64 * 1024,
            NotifyFilter = NotifyFilters.FileName | NotifyFilters.DirectoryName | NotifyFilters.LastWrite | NotifyFilters.Size | NotifyFilters.Attributes };
        watcher.Created += (_, e) => Touch(e.FullPath);
        watcher.Changed += (_, e) => Touch(e.FullPath);
        watcher.Renamed += (_, e) => Touch(e.FullPath);
        watcher.Error += (_, _) => state.Populated().ForEach(folder => Touch(SyncRules.ToLocal(root, folder))); // missed events: recheck
        watcher.EnableRaisingEvents = true;
        loop = Task.Run(() => RunAsync(stop.Token));
    }

    /// <summary>Checks a local path once nothing has touched it for <paramref name="seconds"/>.</summary>
    private void Touch(string path, double seconds = 2) => due[path] = DateTime.UtcNow.AddSeconds(seconds);

    private bool IsOwn(string path) =>
        own.Keys.Any(mine => path.Equals(mine, StringComparison.OrdinalIgnoreCase) || path.StartsWith(mine + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase));

    private SafeFileHandle OpenIn(string path, uint access = ReadAttributes, uint share = ShareAll) => Open(path, anchor!, access, share);

    /// <summary>The same object as one of this client's own control files (another name for it: a hard link).</summary>
    private bool IsControl(ObjectId id) => controlFiles.Any(file => IdOfPath(file) is { } control && control.Same(id));

    private async Task RunAsync(CancellationToken token)
    {
        var poll = DateTime.UtcNow.AddSeconds(5);
        while (!token.IsCancellationRequested) {
            try { await Task.Delay(500, token); } catch (OperationCanceledException) { return; }
            if (HoldBackground) continue;
            var now = DateTime.UtcNow;
            foreach (var (path, when) in due.Where(item => item.Value <= now).ToList()) {
                if (!due.TryRemove(KeyValuePair.Create(path, when))) continue; // touched again meanwhile: its new time decides
                if (await TrackedAsync(path, $"\"{Path.GetFileName(path)}\"", () => ReconcileAsync(path, token)) is { } wait)
                    due.TryAdd(path, DateTime.UtcNow + wait); // retried on its own, with no new event needed
            }
            if (now >= poll || pollNow) {
                poll = now.AddSeconds(60); pollNow = false;
                await TrackedAsync("conflict copies", "Uploading conflict copies", () => PublishPendingAsync(token), TimeSpan.FromMinutes(1));
                synced = await PollAsync(token);
                if (DateTimeOffset.UtcNow - state.LastExpiry >= TimeSpan.FromDays(1)) await TrackedAsync("expiry", "Releasing idle folders", () => ExpireAsync(token), TimeSpan.FromMinutes(1));
                if (state.Releasing().Count > 0) await TrackedAsync("releasing", "Freeing space", () => ReleaseAsync(token), TimeSpan.FromMinutes(1));
                await TrackedAsync("records", "Saving its records", () => { Save(); return Task.CompletedTask; }, TimeSpan.FromMinutes(1));
            }
            ShowState();
        }
    }

    /// <summary>Runs one piece of background work. Success clears its problem; a failure records the cause and when it is
    /// tried next (backing off, or <paramref name="next"/>), and returns that wait. Sign-in problems pause instead.</summary>
    private async Task<TimeSpan?> TrackedAsync(string key, string what, Func<Task> action, TimeSpan? next = null)
    {
        try {
            await action();
            failures.TryRemove(key, out _);
            problems.TryRemove(key, out _);
            return null;
        } catch (Exception error) {
            if (stop.IsCancellationRequested) return null;
            if (Pause(error)) return TimeSpan.FromMinutes(1);
            var wait = next ?? SyncRules.Backoff(failures.AddOrUpdate(key, 1, (_, n) => n + 1));
            problems[key] = (error is HttpRequestException ? "can't reach Ledge Top" : $"{what} didn't sync", DateTime.UtcNow + wait);
            ShowState();
            return wait;
        }
    }

    /// <summary>A sign-in that ended pauses syncing until it works again; a sign-in as someone else pauses it for good.</summary>
    private bool Pause(Exception error)
    {
        if (error is AccountChangedException) accountChanged = true;
        else if (error is LoginRequiredException) loginNeeded = true;
        else return false;
        ShowState();
        return true;
    }

    /// <summary>After an explicit sign-in: try again now.</summary>
    public void Resume() { loginNeeded = false; pollNow = true; ShowState(); }

    /// <summary>A short message (a refusal, a conflict copy) shown for half a minute, unless an error or pause outranks it.</summary>
    private void Notice(string text)
    {
        lock (showing) notice = (text, DateTime.UtcNow.AddSeconds(30));
        ShowState();
    }

    /// <summary>"Up to date" only when nothing is waiting and the last check finished without an error.</summary>
    internal (string Text, bool SignIn) State()
    {
        if (accountChanged) return ("Paused \u2013 you're signed in as a different person than this folder belongs to. Syncing has stopped so the two accounts' files don't mix. Quit Ledge Top Files and sign in as the right person.", false);
        if (loginNeeded) return ("Paused \u2013 sign in to keep your files in sync", true);
        var errors = problems.Select(p => p.Value)
            .Concat(blocked.Values.Select(cause => (Cause: cause, RetryAt: DateTime.UtcNow.AddMinutes(1)))).OrderBy(p => p.RetryAt).ToList();
        if (errors.Count > 0)
            return ($"Error \u2013 {errors[0].Cause}{(errors.Count > 1 ? $" (and {errors.Count - 1} more)" : "")}. Retrying at {errors[0].RetryAt.ToLocalTime():HH:mm}", false);
        lock (showing) if (notice is { } n && n.Until > DateTime.UtcNow) return (n.Text, false);
        var pending = due.Count + Volatile.Read(ref active) + Volatile.Read(ref pendingCopies) + state.Unsettled().Count;
        if (pending > 0) return ($"Syncing {pending} item{(pending == 1 ? "" : "s")}", false);
        return synced ? ("Up to date", false) : ("Checking for changes", false);
    }

    private void ShowState()
    {
        var (text, signIn) = State();
        lock (showing) { if (text == shown) return; shown = text; }
        status(text, signIn);
    }

    // No managed exception may cross back into cldapi.
    private static Callback Guard(Action<nint, nint> handler) => (info, parameters) => { try { handler(info, parameters); } catch { } };

    /// <summary>Runs work off the callback thread, unless stopping. It is counted before it starts, so shutdown waits for
    /// every piece accepted; its faults are reported, never left unobserved. False when stopping: the caller then answers
    /// Windows itself, right away, while the connection is still live.</summary>
    private bool Admit(Func<Task> action)
    {
        lock (gate) { if (stopping) return false; if (active++ == 0) idle.Reset(); }
        _ = Task.Run(async () => {
            try { await action(); }
            catch (Exception error) { Report(error, "Background work"); }
            finally { lock (gate) if (--active == 0) idle.Set(); }
        });
        return true;
    }

    /// <summary>Sends an ACK (through the test hook, if set). True when Windows took it.</summary>
    private bool Ack(Func<CallbackInfo, int, int> ack, CallbackInfo callback, int result, string what)
    {
        var answer = ack(AckHook?.Invoke(callback) ?? callback, result);
        if (answer < 0) answer = ack(AckHook?.Invoke(callback) ?? callback, result); // once more: the HTTP change is never repeated
        Acked(answer, what);
        return answer >= 0;
    }

    /// <summary>The server took a delete or move, but Windows didn't confirm it here. None of this client's records move;
    /// the folders involved are compared with the server again (now, and on every check, since they stay recorded).</summary>
    private void Unconfirmed(string path, string? target, string verb)
    {
        Notice($"\"{Path.GetFileName(path)}\" was {verb} on the server, but Windows didn't confirm it here. Its folder is being checked again.");
        Touch(Path.GetDirectoryName(path)!, 0);
        if (target is not null) Touch(Path.GetDirectoryName(target)!, 0);
    }

    /// <summary>The server took a delete or move: its folders are recorded (and saved) as unsettled before Windows is
    /// answered, so a refused ACK or a crash in between still ends in a check that matches them to the server.</summary>
    private void Unsettle(string path, string? target)
    {
        foreach (var item in new[] { path, target }.OfType<string>())
            if (SyncRules.ToRemote(root, Path.GetDirectoryName(item)!) is { } folder) state.Unsettle(folder);
        try { Save(); } catch (Exception error) when (error is IOException or UnauthorizedAccessException) { Touch(Path.GetDirectoryName(path)!, 0); }
    }

    /// <summary>True once shutdown began: a callback that would change records is answered "cancelled".</summary>
    private bool Stopping { get { lock (gate) return stopping; } }

    private void Report(Exception error, string what)
    {
        if (Pause(error)) return;
        if (error is LinkRefusedException) Notice(error.Message);
        else if (error is HttpRequestException) Notice("Can't reach Ledge Top. Files you open will download when it's back.");
        else if (error is not OperationCanceledException) Notice($"{what} didn't work.");
    }

    private void Acked(int result, string what)
    {
        if (result < 0) Notice($"{what} wasn't confirmed to Windows (0x{result:X8}).");
    }

    private static int StatusFor(Exception error, bool cancelled = false) =>
        cancelled || error is OperationCanceledException ? Canceled
        : error is HttpRequestException ? NetworkUnavailable
        : error is FilesApiException { Status: 403 } or AccountChangedException or LinkRefusedException ? AccessDenied : Unsuccessful;

    private string Remote(string path) => SyncRules.ToRemote(root, path) ?? throw new LinkRefusedException(path);

    private void OnFetchPlaceholders(nint info, nint parameters)
    {
        var callback = CallbackInfo.Read(info);
        var cancel = CancellationTokenSource.CreateLinkedTokenSource(stop.Token);
        var id = Interlocked.Increment(ref workIds);
        listings[id] = new(callback.Transfer, callback.Request, cancel);
        if (Admit(async () => {
            try { await PopulateAsync(callback, cancel.Token); } finally { listings.TryRemove(id, out _); cancel.Dispose(); }
        })) return;
        listings.TryRemove(id, out _);
        cancel.Dispose();
        Acked(RefusePlaceholders(callback, Canceled), "Opening a folder");
    }

    /// <summary>
    /// Answers one FETCH_PLACEHOLDERS exactly once. Shown: the entries <see cref="Representable"/> decides (one per Windows
    /// name). The folder is marked filled (here and in the saved state) only when that is every server entry, from a full
    /// listing, and each is here: sent and created by Windows, or already here (this root's placeholder of that type, or
    /// a local item under that name, which is checked as a local change). Otherwise Windows asks again next time.
    /// </summary>
    private async Task PopulateAsync(CallbackInfo callback, CancellationToken token)
    {
        var answered = false;
        try {
            var folder = Remote(callback.Path);
            using (OpenIn(callback.Path)) { } // the folder really is inside the root
            // A 404 (gone, or not shared with this account: files-sync answers both alike) is refused, never shown as empty.
            var (entries, whole) = Representable(callback.Path, await api.ListAsync(folder, token));
            var fresh = new List<RemoteEntry>();
            foreach (var entry in entries) {
                var local = Path.Combine(callback.Path, entry.Name);
                if (!Path.Exists(local)) fresh.Add(entry);
                else if (!Shows(local, entry)) Touch(local, 0); // a collision: decided as a local change
            }
            token.ThrowIfCancellationRequested();
            var sent = TransferPlaceholders(callback, folder, fresh, entries.Count, final: whole);
            if (!sent.Accepted) throw new IOException($"Windows didn't take the folder's contents (0x{sent.Result:X8}).");
            answered = true; // complete now: never answered a second time
            var created = sent.Processed == fresh.Count;
            for (var i = 0; i < fresh.Count; i++) {
                if (sent.Items[i] >= 0) continue;
                var local = Path.Combine(callback.Path, fresh[i].Name);
                if (Transferred.Exists(sent.Items[i]) && Path.Exists(local)) { if (!Shows(local, fresh[i])) Touch(local, 0); } // made here meanwhile
                else created = false;
            }
            if (!created) Notice($"Not everything in \"{Path.GetFileName(callback.Path)}\" could be shown yet. It's asked for again when the folder is opened.");
            if (!created || !whole) return;
            MarkFull(callback.Path, folder);
            state.Populate(folder);
            Save();
        } catch (Exception error) {
            // Windows' own cancel already ended the request: nothing may be sent for it (stopping is not Windows' cancel).
            if (!answered && (!token.IsCancellationRequested || stop.IsCancellationRequested))
                Acked(RefusePlaceholders(callback, StatusFor(error, token.IsCancellationRequested)), "Opening a folder");
            Report(error, "Opening a folder");
        }
    }

    /// <summary>
    /// The server entries a folder shows here, decided like a refresh (<see cref="SyncRules.Diff"/>): one per Windows name.
    /// Two names that differ only in capitals, and names Windows can't hold, are not shown and are reported. Whole: the
    /// listing is full (not filtered) and every entry in it is shown, so the folder may be marked filled.
    /// </summary>
    private (List<RemoteEntry> Entries, bool Whole) Representable(string path, RemoteListing listing)
    {
        foreach (var key in blocked.Keys.Where(key => Path.GetDirectoryName(key) == path).ToList()) blocked.TryRemove(key, out _);
        var decided = SyncRules.Diff(listing.Entries, []);
        foreach (var (name, _, _, _) in decided.Where(d => d.Action == SyncAction.Ambiguous))
            blocked[Path.Combine(path, name)] = $"the server has two items named \"{name}\" that differ only in capitals, so neither is shown here";
        foreach (var entry in listing.Entries.Where(e => !SyncRules.IsJunk(e.Name) && !SyncRules.IsWindowsName(e.Name)))
            blocked[Path.Combine(path, entry.Name.Replace('/', '_').Replace('\\', '_'))] = $"\"{entry.Name}\" on the server isn't a name Windows can hold, so it isn't shown here";
        var entries = decided.Where(d => d.Action == SyncAction.CreatePlaceholder).Select(d => d.Remote!).ToList();
        var shown = listing.Entries.Count(e => !SyncRules.IsJunk(e.Name)) == entries.Count;
        return (entries, shown && SyncRules.ShowsEverything(listing));
    }

    /// <summary>The local item is this root's placeholder for the server entry, of the same type.</summary>
    private bool Shows(string path, RemoteEntry entry)
    {
        try { using var handle = OpenIn(path); return CloudFilesApi.Info(handle) is not null && IdOf(handle).IsDirectory == entry.Dir; }
        catch (IOException) { return false; }
    }

    /// <summary>Windows no longer wants a folder's contents: stop that request's listing (only that one, when it is named).</summary>
    private void OnCancelFetchPlaceholders(nint info, nint parameters)
    {
        var callback = CallbackInfo.Read(info);
        // A named request reaches only that request (nothing once it has finished); none named reaches the transfer's.
        var mine = listings.Values.Where(l => l.Transfer == callback.Transfer && (callback.Request == 0 || l.Request == callback.Request)).ToList();
        foreach (var listing in mine) try { listing.Cancel.Cancel(); } catch (ObjectDisposedException) { }
    }

    private void OnFetchData(nint info, nint parameters)
    {
        var callback = CallbackInfo.Read(info);
        CallbackInfo.NeedParameters(parameters, 32);
        long offset = Marshal.ReadInt64(parameters, 16), length = Marshal.ReadInt64(parameters, 24);
        // Transfers must start on a 4 KiB boundary and end on one or at the end of the file.
        if (SyncRules.FetchRange(offset, length, callback.FileSize) is not { } range) {
            Notice($"Windows asked for bytes outside \"{Path.GetFileName(callback.Path)}\", so nothing was sent.");
            return;
        }
        var byUser = IsSomeone(info);
        var cancel = CancellationTokenSource.CreateLinkedTokenSource(stop.Token);
        var id = Interlocked.Increment(ref workIds);
        var fetch = new Fetch(callback.Transfer, callback.Request, range.Start, range.End, callback.FileSize, cancel);
        fetches[id] = fetch;
        if (Admit(async () => {
            try { await FetchAsync(callback, fetch, byUser); } finally { fetches.TryRemove(id, out _); cancel.Dispose(); }
        })) return;
        fetches.TryRemove(id, out _);
        cancel.Dispose();
        Acked(TransferData(callback, Canceled, 0, range.Start, range.End - range.Start), "A download");
    }

    /// <summary>Sends the bytes still owed, chunk by chunk, skipping any part Windows cancelled (checked again right before
    /// each send). On failure only what is still owed is failed: never bytes already sent, never a cancelled part.</summary>
    private async Task FetchAsync(CallbackInfo callback, Fetch fetch, bool byUser)
    {
        var token = fetch.Cancel.Token;
        var buffer = GC.AllocateArray<byte>(1 << 20, pinned: true); // 1 MiB: every chunk starts on a page
        try {
            var etag = SyncRules.EtagOf(callback.Identity) ?? throw new IOException("The placeholder has no server version.");
            await using var body = await api.ReadRangeAsync(Remote(callback.Path), etag, fetch.Start, fetch.End - fetch.Start, callback.FileSize, token);
            var address = Marshal.UnsafeAddrOfPinnedArrayElement(buffer, 0);
            for (var at = fetch.Start; at < fetch.End && fetch.Owed(at, fetch.End).Count > 0;) {
                var count = (int)Math.Min(buffer.Length, fetch.End - at);
                await ReadAllAsync(body, buffer.AsMemory(0, count), token);
                for (var next = at; !token.IsCancellationRequested && fetch.Next(next, at + count) is { } part; next = part.End) {
                    var result = TransferData(callback, Ok, address + (nint)(part.Start - at), part.Start, part.End - part.Start);
                    Submitted?.Invoke(part.Start, part.End - part.Start, result);
                    Check(result, "Download");
                    fetch.Settled(part.End); // only what Windows took
                }
                GC.KeepAlive(buffer); // the native call read it through a raw address
                token.ThrowIfCancellationRequested();
                fetch.Settled(at + count); // the rest of the chunk was cancelled
                at += count;
            }
            if (byUser) OnDownloaded(callback.Path);
        } catch (Exception error) {
            var failed = 0;
            for (var next = fetch.Start; !fetch.Cancel.IsCancellationRequested || stop.IsCancellationRequested; ) {
                if (fetch.Next(next, fetch.End) is not { } part) break;
                var result = TransferData(callback, StatusFor(error, token.IsCancellationRequested), 0, part.Start, part.End - part.Start);
                Submitted?.Invoke(part.Start, part.End - part.Start, result);
                Acked(result, "A download");
                fetch.Settled(part.End);
                next = part.End;
                failed++;
            }
            if (failed == 0 && token.IsCancellationRequested) return; // all of it cancelled by Windows: nothing to answer
            if (error is FilesApiException { Status: 412 }) Notice("A file changed on the server while it downloaded. Open it again.");
            else Report(error, "A download");
        }
    }

    /// <summary>Fills <paramref name="buffer"/>; each read must make progress within <see cref="StallLimit"/>.</summary>
    private static async Task ReadAllAsync(Stream body, Memory<byte> buffer, CancellationToken token)
    {
        for (var got = 0; got < buffer.Length;) {
            using var stalled = CancellationTokenSource.CreateLinkedTokenSource(token);
            stalled.CancelAfter(StallLimit);
            int read;
            try { read = await body.ReadAsync(buffer[got..], stalled.Token); }
            catch (OperationCanceledException) when (!token.IsCancellationRequested) { throw new HttpRequestException("The download stalled."); }
            if (read == 0) throw new EndOfStreamException("The download ended early.");
            got += read;
        }
    }

    /// <summary>Windows no longer needs part of a download: only that part of the fetches it reaches is dropped, and a
    /// fetch stops only once nothing it owes is left.</summary>
    private void OnCancelFetchData(nint info, nint parameters)
    {
        var callback = CallbackInfo.Read(info);
        CallbackInfo.NeedParameters(parameters, 32);
        long offset = Marshal.ReadInt64(parameters, 16), length = Marshal.ReadInt64(parameters, 24);
        if (SyncRules.CancelRange(offset, length, callback.FileSize) is not { } range) return; // not a range of this file: nothing to drop
        var running = fetches.Select(f => (f.Key, f.Value.Transfer, f.Value.Request, f.Value.Start, f.Value.End));
        foreach (var (id, from, to) in SyncRules.CancelScope(running, callback.Transfer, callback.Request, range.Start, range.End)) {
            if (!fetches.TryGetValue(id, out var fetch)) continue;
            bool done;
            lock (fetch) { fetch.Cancelled.Add((from, to)); done = SyncRules.Needed(fetch.Cursor, fetch.End, fetch.Cancelled).Count == 0; }
            if (done) try { fetch.Cancel.Cancel(); } catch (ObjectDisposedException) { }
        }
    }

    // Server first, then Windows, then this client's own records: each step only once the one before it is certain.
    private void OnNotifyDelete(nint info, nint parameters)
    {
        var callback = CallbackInfo.Read(info);
        CallbackInfo.NeedParameters(parameters, 12);
        var folder = ((uint)Marshal.ReadInt32(parameters, 8) & DeleteIsDirectory) != 0;
        // Ours, or under a temporary name a program saved through: that name never reached the server.
        if (IsOwn(callback.Path) || Junky(callback.Path)) { Acked(AckDelete(callback, Ok), "A delete"); return; }
        if (Admit(async () => {
            int result;
            try { result = await RemoveRemoteAsync(callback.Path, folder, SyncRules.EtagOf(callback.Identity)); }
            catch (Exception error) { result = StatusFor(error); } // whatever happens, Windows gets an answer
            if (result == Ok) Unsettle(callback.Path, null);
            var acked = Ack(AckDelete, callback, result, "A delete");
            if (result != Ok) return;
            if (acked) { state.Forget(Remote(callback.Path)); Touch(Path.GetDirectoryName(callback.Path)!, 0); }
            else Unconfirmed(callback.Path, null, "deleted");
        })) return;
        Acked(AckDelete(callback, Canceled), "A delete");
    }

    private void OnNotifyRename(nint info, nint parameters)
    {
        var callback = CallbackInfo.Read(info);
        CallbackInfo.NeedParameters(parameters, 24);
        var folder = ((uint)Marshal.ReadInt32(parameters, 8) & RenameIsDirectory) != 0;
        var target = CallbackInfo.VolumePath(info, Marshal.ReadIntPtr(parameters, 16));
        if (IsOwn(callback.Path)) { Acked(AckRename(callback, Ok), "A rename"); return; }
        if (Stopping) { Acked(AckRename(callback, Canceled), "A rename"); return; }
        if (!Junky(callback.Path) && Junky(target) && SyncRules.ToRemote(root, callback.Path) is { } original) {
            // A program saving (Word: the original steps aside as ~WRL0002.tmp, the new file takes its name): nothing
            // changes on the server; the new file uploads over the version this one showed.
            // Recorded (and saved) once Windows took the rename, so it lasts over a restart.
            if (Ack(AckRename, callback, Ok, "A rename") && !folder && SyncRules.EtagOf(callback.Identity) is { } shown) KeepBase(original, shown);
            return;
        }
        if (Junky(callback.Path)) { // never on the server
            // Over a file this client shows (a direct save over it): the new file uploads over the version that one showed.
            string? replaced = null;
            if (!folder && SyncRules.ToRemote(root, target) is { } over && !Junky(target)) {
                try { using var handle = OpenIn(target); replaced = CloudFilesApi.Info(handle)?.Etag; } catch (IOException) { }
                if (Ack(AckRename, callback, Ok, "A rename") && replaced is not null) KeepBase(over, replaced);
            }
            else Acked(AckRename(callback, Ok), "A rename");
            Touch(target);
            return;
        }
        if (Admit(async () => {
            var etag = SyncRules.EtagOf(callback.Identity);
            var to = SyncRules.ToRemote(root, target);
            // Out of the folder (the Recycle Bin, another drive) is a delete on the server.
            int result;
            try { result = to is null ? await RemoveRemoteAsync(callback.Path, folder, etag) : await MoveRemoteAsync(callback.Path, target, to, folder, etag); }
            catch (Exception error) { result = StatusFor(error); }
            if (result == Ok) Unsettle(callback.Path, to is null ? null : target);
            var acked = Ack(AckRename, callback, result, "A rename");
            if (result != Ok) return;
            if (!acked) { Unconfirmed(callback.Path, to is null ? null : target, to is null ? "deleted" : "moved"); return; }
            Touch(Path.GetDirectoryName(callback.Path)!, 0); // settles the recorded folders
            if (to is null) { state.Forget(Remote(callback.Path)); return; }
            state.Rename(Remote(callback.Path), to);
            Touch(Path.GetDirectoryName(target)!, 0);
            Touch(target); // a renamed file with local edits still has to upload
        })) return;
        Acked(AckRename(callback, Canceled), "A rename");
    }

    private void KeepBase(string remote, string etag)
    {
        state.SetBase(remote, etag, DateTimeOffset.UtcNow);
        try { Save(); } catch (Exception error) when (error is IOException or UnauthorizedAccessException) { } // kept in memory; saved with the next save
    }

    /// <summary>A path with a junk or temporary-save name in it, inside the root.</summary>
    private bool Junky(string path) => SyncRules.ToRemote(root, path) is { } remote && remote.Split('/').Any(SyncRules.IsJunk);

    /// <summary>Server delete for a local delete. A file must send the version it shows (If-Match); a folder sends none
    /// (it goes with everything in it). 403 granted-folder and other refusals leave the item where it was.</summary>
    private async Task<int> RemoveRemoteAsync(string path, bool folder, string? etag)
    {
        try {
            var remote = Remote(path);
            if (remote.Length == 0 || (!folder && etag is null)) return AccessDenied;
            await api.DeleteAsync(remote, folder ? null : etag, stop.Token);
            return Ok;
        } catch (Exception error) {
            if (error is FilesApiException { Status: 404 } && await GoneAsync(path)) return Ok; // already gone: the parent's full listing doesn't have it
            return Refused(error, path, "deleted");
        }
    }

    /// <summary>A 404 means gone only if the parent can be listed in full (an edit listing) and doesn't have the name;
    /// hidden from this account looks the same, and is refused.</summary>
    private async Task<bool> GoneAsync(string path)
    {
        try {
            var listing = await api.ListAsync(SyncRules.Parent(Remote(path)), stop.Token);
            return SyncRules.ShowsEverything(listing) && !listing.Entries.Any(e => e.Name.Equals(Path.GetFileName(path), StringComparison.OrdinalIgnoreCase));
        } catch (Exception) { return false; } // a cancel or anything else: not known gone, so refused
    }

    private async Task<int> MoveRemoteAsync(string path, string target, string to, bool folder, string? etag)
    {
        try {
            var from = Remote(path);
            if (from.Length == 0 || to.Split('/').Any(SyncRules.IsJunk) || (!folder && etag is null)) return AccessDenied;
            await api.MoveAsync(from, to, folder ? null : etag, stop.Token);
            return Ok;
        } catch (Exception error) {
            if (error is FilesApiException { Status: 412 }) Touch(Path.GetDirectoryName(target)!, 0);
            return Refused(error, path, "moved or renamed");
        }
    }

    private int Refused(Exception error, string path, string verb)
    {
        var name = Path.GetFileName(path);
        if (error is FilesApiException { Status: 403 }) Notice($"\"{name}\" is a shared folder and can't be {verb} here.");
        else if (error is FilesApiException { Status: 404 }) Notice($"\"{name}\" isn't available to you on the server, so it wasn't {verb} there.");
        else if (error is FilesApiException { Status: 412 }) {
            Notice($"\"{name}\" changed on the server, so it wasn't {verb}. It has been refreshed.");
            Touch(Path.GetDirectoryName(path)!, 0); // refresh that folder from the server
        }
        else Report(error, "That change");
        return StatusFor(error);
    }

    /// <summary>Uploads what changed at <paramref name="path"/>: a new or edited file, or a new folder.</summary>
    internal async Task ReconcileAsync(string path, CancellationToken token)
    {
        var remote = SyncRules.ToRemote(root, path);
        if (remote is null || IsOwn(path) || remote.Split('/').Any(SyncRules.IsJunk)) return;
        if (!Path.Exists(path)) return;
        await work.WaitAsync(token);
        try {
            PlaceholderInfo? info;
            bool folder;
            using (var handle = OpenIn(path)) { info = CloudFilesApi.Info(handle); folder = IdOf(handle).IsDirectory; }
            // Filled already, or a delete/move here isn't settled yet: compare now.
            if (folder && (state.IsPopulated(remote) || state.Unsettled().Contains(remote, StringComparer.OrdinalIgnoreCase))
                && await RefreshAsync(remote, token)) state.Settle(remote);
            if (remote.Length == 0) return;
            if (folder) {
                if (info is null) await AdoptFolderAsync(path, remote, token);
                else if (WantsOffline(path)) {
                    if (!state.IsPopulated(remote)) await FillAsync(path, remote, token);
                    foreach (var child in Directory.EnumerateFileSystemEntries(path)) Touch(child, 0); // then each item downloads
                }
            }
            else if (info is null || !info.InSync) await UploadAsync(path, remote, token); // decided again on its own handle
            else { RestorePin(path, remote); KeepAvailability(path); }
        } catch (FileNotFoundException) { } catch (DirectoryNotFoundException) { }
        catch (LinkRefusedException error) { Notice(error.Message); } // a refusal, not a failure to retry
        finally { work.Release(); }
    }

    /// <summary>Kept on this device: pinned itself, or inside a pinned folder and not set to "free up space".</summary>
    private bool WantsOffline(string path)
    {
        var attributes = File.GetAttributes(path);
        if ((attributes & Pinned) != 0) return true;
        return (attributes & Unpinned) == 0 && SyncRules.PinnedOwner(SyncRules.Parent(Remote(path)), IsPinned) is not null;
    }

    private bool IsPinned(string remote)
    {
        try { return (File.GetAttributes(SyncRules.ToLocal(root, remote)) & Pinned) != 0; }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { return false; }
    }

    /// <summary>Downloads a kept-offline file that isn't here; frees the space of one set to "free up space". In-sync files only.</summary>
    private void KeepAvailability(string path)
    {
        var attributes = File.GetAttributes(path);
        var here = (attributes & Dehydrated) == 0;
        if (!here && WantsOffline(path) && hydrating.TryAdd(path, 0) && !Admit(() => {
                try { using var handle = OpenIn(path, ReadData); Hydrate(handle); } catch (IOException) { Touch(path, 60); }
                finally { hydrating.TryRemove(path, out _); }
                return Task.CompletedTask;
            }))
            hydrating.TryRemove(path, out _); // stopping: not now
        else if (here && (attributes & Unpinned) != 0) FreeIfUnchanged(path);
    }

    /// <summary>Frees a file's local bytes only if nobody has it open and it is still the in-sync server version.</summary>
    private bool FreeIfUnchanged(string path)
    {
        using var handle = OpenIn(path, WriteData | WriteAttributes, ShareNone);
        if (CloudFilesApi.Info(handle) is not { InSync: true }) return false;
        DehydrateFile(handle);
        return true;
    }

    private bool NeedsAvailabilityChange(string path)
    {
        var attributes = File.GetAttributes(path);
        var here = (attributes & Dehydrated) == 0;
        return here ? (attributes & Unpinned) != 0 : WantsOffline(path);
    }

    /// <summary>Activity in a kept-offline folder (a download someone opened, an upload) keeps it on this device.</summary>
    private void RecordActivity(string path)
    {
        try {
            if (SyncRules.PinnedOwner(Remote(path), IsPinned) is { } owner) state.Touch(owner, DateTimeOffset.UtcNow);
        } catch (IOException) { }
    }

    /// <summary>Files under a folder, never through a link (links and vanished items are skipped).</summary>
    private IEnumerable<string> FilesUnder(string folder)
    {
        foreach (var item in Directory.EnumerateFileSystemEntries(folder)) {
            bool directory;
            try { using (var handle = OpenIn(item)) directory = IdOf(handle).IsDirectory; }
            catch (IOException) { continue; }
            if (!directory) yield return item;
            else foreach (var file in FilesUnder(item)) yield return file;
        }
    }

    /// <summary>
    /// Once a day: each top kept-offline folder idle for <see cref="offlineIdleDays"/> is unpinned and its in-sync files freed.
    /// A file with local changes, or open right now, is never freed. A folder seen for the first time starts its clock now.
    /// </summary>
    internal async Task ExpireAsync(CancellationToken token)
    {
        var now = DateTimeOffset.UtcNow;
        var pinned = state.Populated().SelectMany(folder => Directory.Exists(SyncRules.ToLocal(root, folder))
            ? Directory.EnumerateDirectories(SyncRules.ToLocal(root, folder)).Select(Remote).Append(folder) : [])
            .Where(folder => folder.Length > 0 && IsPinned(folder));
        var top = SyncRules.TopPinned(pinned);
        await work.WaitAsync(token);
        try {
            foreach (var folder in top) {
                if (state.LastActivity(folder) is not { } last) { state.Touch(folder, now); continue; }
                if (!SyncRules.IdleExpired(last, now, offlineIdleDays)) continue;
                var path = SyncRules.ToLocal(root, folder);
                using (var handle = OpenIn(path, WriteAttributes)) SetPinState(handle, UnspecifiedState, recurse: true);
                state.ForgetActivity(folder);
                state.Release(folder, true);
                Notice($"\"{Path.GetFileName(path)}\" wasn't used for {offlineIdleDays} days, so it's no longer kept on this PC.");
            }
            foreach (var gone in state.ActivityFolders().Except(top, StringComparer.OrdinalIgnoreCase).ToList()) state.ForgetActivity(gone);
            state.LastExpiry = now;
        } finally { work.Release(); }
    }

    /// <summary>Frees the in-sync files of each released folder. Files open or changed now are tried again on the next check,
    /// until all are free; a folder (or file) kept on this device again meanwhile is left alone.</summary>
    internal async Task ReleaseAsync(CancellationToken token)
    {
        await work.WaitAsync(token);
        try {
            foreach (var folder in state.Releasing()) {
                var path = SyncRules.ToLocal(root, folder);
                if (!Directory.Exists(path) || IsPinned(folder)) { state.Release(folder, false); continue; }
                var busy = 0;
                foreach (var file in FilesUnder(path)) {
                    try {
                        var attributes = File.GetAttributes(file);
                        if ((attributes & (Dehydrated | Pinned)) == 0 && !FreeIfUnchanged(file)) busy++;
                    } catch (IOException) { busy++; } // open right now
                }
                if (busy == 0) state.Release(folder, false);
                else Notice($"{busy} file{(busy == 1 ? "" : "s")} in \"{Path.GetFileName(path)}\" {(busy == 1 ? "is" : "are")} open or changed, so {(busy == 1 ? "it stays" : "they stay")} on this PC for now.");
            }
        } finally { work.Release(); }
    }

    /// <summary>Makes a server folder, and its missing parents (a shared parent the person can only pass through stays a 404).</summary>
    private async Task EnsureFoldersAsync(string remote, CancellationToken token)
    {
        if (remote.Length == 0) return;
        try { await api.MkdirAsync(remote, token); }
        catch (FilesApiException error) when (error.Status == 404 && SyncRules.Parent(remote).Length > 0) {
            await EnsureFoldersAsync(SyncRules.Parent(remote), token);
            await api.MkdirAsync(remote, token);
        }
    }

    private async Task AdoptFolderAsync(string path, string remote, CancellationToken token)
    {
        await EnsureFoldersAsync(remote, token);
        using (var handle = OpenIn(path, WriteAttributes)) Convert(handle, SyncRules.Identity(null, remote));
        state.Populate(remote);
        foreach (var child in Directory.EnumerateFileSystemEntries(path)) Touch(child, 0);
    }

    private async Task UploadAsync(string path, string remote, CancellationToken token)
    {
        BeforeChange?.Invoke(path);
        var name = Path.GetFileName(path);
        SafeFileHandle handle;
        // Read+write with only readers allowed: fails while anyone still has it open for writing, and blocks writers (and a
        // rename or replace of this name) during the upload.
        try { handle = OpenIn(path, ReadData | WriteData | WriteAttributes, ShareRead); }
        catch (IOException error) when (error is not (LinkRefusedException or FileNotFoundException or DirectoryNotFoundException)) {
            Touch(path, error.HResult == unchecked((int)0x80070005) ? 60 : 5); // read-only or locked down: later; in use: soon
            return;
        }
        PlaceholderInfo? info;
        using (handle) {
            // What is uploaded, its type and the server version it replaces all come from this one handle.
            var id = IdOf(handle);
            if (id.IsDirectory) { Touch(path, 0); return; } // replaced by a folder meanwhile: decided again
            info = CloudFilesApi.Info(handle);
            if (info is { InSync: true }) return;
            if (IsControl(id)) { Notice($"\"{name}\" is one of Ledge Top Files' own control files, so it isn't synced."); return; }
            if (info is null && id.Links > 1) { Notice($"\"{name}\" also has another name on this PC (a hard link), so it isn't synced."); return; }
            if (PendingConflictNames(pendingFolder).Contains(remote)) return; // a kept conflict copy: uploaded from its pending bytes
            using var file = new FileStream(handle, FileAccess.ReadWrite, 1);
            string etag;
            // After a temporary save: the version the old file showed (a file saved straight over it carries its own new identity).
            var saved = state.Base(remote)?.Etag;
            var expected = saved ?? info?.Etag;
            try { etag = await PutAsync(remote, file, expected, token); }
            catch (FilesApiException error) when (error.Status == 412) { etag = ""; }
            if (saved is not null) state.ClearBase(remote); // used: the server took it, or it became a conflict copy
            if (etag.Length > 0) {
                var identity = SyncRules.Identity(etag, remote);
                if (info is null) Convert(handle, identity); else Update(handle, identity, MarkInSync);
                RecordActivity(path);
                return;
            }
        }
        await KeepConflictAsync(path, remote, info is not null, token);
    }

    private async Task<string> PutAsync(string remote, FileStream file, string? etag, CancellationToken token)
    {
        try { return await api.PutAsync(remote, file, file.Length, etag, token); }
        catch (FilesApiException error) when (error.Status == 404) {
            await EnsureFoldersAsync(SyncRules.Parent(remote), token); // the folder was removed on the server meanwhile
            return await api.PutAsync(remote, file, file.Length, etag, token);
        }
    }

    /// <summary>
    /// The server has a different version (or none, or a same-named new file). The local bytes are kept as a conflict copy
    /// and the original name shows the server's version again, whether or not the copy reaches the server now. A copy the
    /// server didn't take is uploaded again from its pending bytes on each check.
    /// </summary>
    private async Task KeepConflictAsync(string path, string remote, bool placeholder, CancellationToken token)
    {
        var marked = new ConcurrentBag<string>();
        void Mine(string mine) { own[mine] = 0; marked.Add(mine); }
        var name = Path.GetFileName(path);
        try {
            var (copy, id) = await KeepConflictCopyAsync(anchor!, pendingFolder, binding, path, user, DateTime.Now, placeholder ? RevertAt : null, Mine, token);
            await ShowServerVersionAsync(path, remote, token);
            try { copy = await PublishAsync(api, anchor!, pendingFolder, id, (file, identity) => Convert(file.SafeFileHandle, identity), Mine, token); }
            catch (Exception error) when (error is not OperationCanceledException) {
                Notice($"\"{name}\" was changed by someone else too. Your version is kept as \"{Path.GetFileName(copy)}\" and will be uploaded when the server takes it.");
                return;
            }
            Notice($"\"{name}\" was changed by someone else too. Your version is kept as \"{Path.GetFileName(copy)}\".");
        } finally { foreach (var mine in marked) own.TryRemove(mine, out _); }
    }

    /// <summary>Puts the server's entry back under the original name, if the server has one and the name is free here.</summary>
    private async Task ShowServerVersionAsync(string path, string remote, CancellationToken token)
    {
        try {
            var parent = SyncRules.Parent(remote);
            var name = Path.GetFileName(path);
            var server = (await api.ListAsync(parent, token)).Entries.FirstOrDefault(e => e.Name.Equals(name, StringComparison.OrdinalIgnoreCase));
            var folder = Path.GetDirectoryName(path)!;
            if (server is null) return;
            using (Hold(folder, anchor!)) if (!Path.Exists(path)) CloudFilesApi.Create(folder, parent, server);
        } catch (Exception error) when (error is FilesApiException or HttpRequestException or IOException) { } // the next refresh shows it
    }

    /// <summary>Uploads every kept conflict copy of this account that the server hasn't confirmed yet.</summary>
    internal async Task PublishPendingAsync(CancellationToken token)
    {
        try { await PublishEachAsync(token); }
        finally { Volatile.Write(ref pendingCopies, PendingRecords(pendingFolder).Count); }
    }

    private async Task PublishEachAsync(CancellationToken token)
    {
        foreach (var (id, record) in PendingRecords(pendingFolder)) {
            if (record.Binding != binding) {
                Notice($"Conflict copies from another Ledge Top account are kept in {pendingFolder}. Nothing was uploaded.");
                continue;
            }
            if (record.Conflict is null) {
                Notice($"A conflict copy couldn't be made, so its bytes are kept in {pendingFolder}.");
                continue;
            }
            await work.WaitAsync(token);
            var marked = new ConcurrentBag<string>();
            try {
                await PublishAsync(api, anchor!, pendingFolder, id, (file, identity) => Convert(file.SafeFileHandle, identity),
                    mine => { own[mine] = 0; marked.Add(mine); }, token);
            } catch (Exception error) when (error is not OperationCanceledException) {
                Notice($"A conflict copy (\"{Path.GetFileName(record.Conflict)}\") is still waiting to upload. It's kept on this PC.");
            } finally { foreach (var mine in marked) own.TryRemove(mine, out _); work.Release(); }
        }
    }

    private void RevertAt(string path)
    {
        using var handle = OpenIn(path, WriteData | WriteAttributes, ShareNone);
        Revert(handle);
    }

    /// <summary>A conflict copy's bytes, kept outside the synced folder until the server has them ("&lt;id&gt;.bytes"), and this
    /// record ("&lt;id&gt;.json"): the account and server they belong to, the original server path, the conflict name once the
    /// file has it, their SHA-256 and length, and how the name is made (so a taken name moves on to the next).</summary>
    internal sealed record PendingCopy(string Binding, string Original, string? Conflict, string Sha256, long Length, string User, DateTime When, int N);

    private static string BytesPath(string folder, string id) => Path.Combine(folder, id + ".bytes");
    private static string RecordPath(string folder, string id) => Path.Combine(folder, id + ".json");

    private static void WriteRecord(string folder, string id, PendingCopy record)
    {
        var temporary = RecordPath(folder, id) + "." + Guid.NewGuid().ToString("N") + ".tmp";
        using (var file = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, FileOptions.WriteThrough)) {
            file.Write(JsonSerializer.SerializeToUtf8Bytes(record));
            file.Flush(flushToDisk: true);
        }
        File.Move(temporary, RecordPath(folder, id), overwrite: true);
    }

    /// <summary>Drops a pending copy: only once the server confirmed it, or its exact bytes are verifiably back in place.</summary>
    private static void Retire(string folder, string id)
    {
        File.Delete(RecordPath(folder, id));
        File.Delete(BytesPath(folder, id));
    }

    internal static List<(string Id, PendingCopy Record)> PendingRecords(string folder)
    {
        var records = new List<(string, PendingCopy)>();
        if (!Directory.Exists(folder) || LinkOnPath(folder)) return records;
        foreach (var file in Directory.EnumerateFiles(folder, "*.json")) {
            try {
                if (JsonSerializer.Deserialize<PendingCopy>(File.ReadAllBytes(file)) is { } record)
                    records.Add((Path.GetFileNameWithoutExtension(file), record));
            } catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException) { }
        }
        return records;
    }

    private static HashSet<string> PendingConflictNames(string folder) =>
        PendingRecords(folder).Select(r => r.Record.Conflict).OfType<string>().ToHashSet(StringComparer.OrdinalIgnoreCase);

    private static async Task<string> Sha256Of(Stream stream, CancellationToken token)
    {
        stream.Position = 0;
        return System.Convert.ToHexStringLower(await SHA256.HashDataAsync(stream, token));
    }

    /// <summary>
    /// Keeps the local bytes of <paramref name="path"/> as a conflict copy, never losing them:
    /// 1. all of its bytes, read through one handle, go to a new pending copy outside the synced folder, with its record
    ///    (if they can't all be read, nothing else happens: the file stays as it is and this throws);
    /// 2. the file is renamed to a free conflict name and (a placeholder) reverted to a plain file.
    /// If the rename or revert fails, the file goes back to its name; the pending copy is dropped only if exactly its bytes are
    /// back there. Returns the conflict path and the pending copy's id; <see cref="PublishAsync"/> uploads it.
    /// <paramref name="mine"/> learns each local path this changes first, so its own renames aren't sent to the server.
    /// </summary>
    internal static async Task<(string Copy, string Id)> KeepConflictCopyAsync(Anchor anchor, string pendingFolder, string binding, string path,
        string user, DateTime now, Action<string>? revert, Action<string> mine, CancellationToken token)
    {
        var folder = Path.GetDirectoryName(path)!;
        var name = Path.GetFileName(path);
        var original = SyncRules.ToRemote(anchor.Path, path) ?? throw new LinkRefusedException(name);
        Directory.CreateDirectory(pendingFolder);
        if (LinkOnPath(pendingFolder)) throw new LinkRefusedException(pendingFolder);
        var id = Guid.NewGuid().ToString("N");
        string sha;
        long length;
        var temporary = BytesPath(pendingFolder, id) + ".tmp";
        try {
            using (var source = new FileStream(Open(path, anchor, ReadData, ShareRead), FileAccess.Read, 1))
            await using (var target = new FileStream(temporary, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None, 1 << 16, FileOptions.WriteThrough)) {
                var expected = source.Length;
                await source.CopyToAsync(target, token);
                target.Flush(flushToDisk: true);
                length = target.Length;
                if (length != expected) throw new IOException($"Only part of \"{name}\" could be read, so it was left as it is.");
                sha = await Sha256Of(target, token);
            }
            File.Move(temporary, BytesPath(pendingFolder, id));
        } catch { File.Delete(temporary); throw; }
        var record = new PendingCopy(binding, original, null, sha, length, user, now, 1);
        WriteRecord(pendingFolder, id, record);
        var n = 1;
        while (Path.Exists(Path.Combine(folder, SyncRules.ConflictName(name, user, now, n)))) n++;
        var copy = Path.Combine(folder, SyncRules.ConflictName(name, user, now, n));
        mine(path); mine(copy);
        try {
            using (Hold(folder, anchor)) File.Move(path, copy);
            revert?.Invoke(copy); // a placeholder becomes a plain file again, so it uploads as new
        } catch {
            await RestoreAsync(anchor, copy, path, pendingFolder, id, sha, token);
            throw;
        }
        WriteRecord(pendingFolder, id, record with { Conflict = SyncRules.ToRemote(anchor.Path, copy), N = n });
        return (copy, id);
    }

    /// <summary>
    /// Uploads a pending copy under its conflict name, only as a new file (If-None-Match: *). A name the server already has
    /// counts as this copy only if it holds exactly these bytes (an earlier upload whose answer was lost); otherwise the local
    /// file moves on to the next name. After the server confirms, the pending copy goes, and the local file under that name
    /// becomes the in-sync copy if it still has exactly those bytes (otherwise it stays a local file and uploads as a change).
    /// </summary>
    internal static async Task<string> PublishAsync(FilesApi api, Anchor anchor, string pendingFolder, string id,
        Action<FileStream, byte[]> convert, Action<string> mine, CancellationToken token)
    {
        var record = JsonSerializer.Deserialize<PendingCopy>(File.ReadAllBytes(RecordPath(pendingFolder, id)))!;
        for (var attempt = 0; attempt < 20; attempt++) {
            var remote = record.Conflict ?? throw new IOException("This conflict copy has no name yet.");
            string? etag;
            await using (var bytes = new FileStream(BytesPath(pendingFolder, id), FileMode.Open, FileAccess.Read, FileShare.Read)) {
                if (bytes.Length != record.Length || await Sha256Of(bytes, token) != record.Sha256) throw new IOException("A kept conflict copy is damaged.");
                try { etag = await api.PutAsync(remote, bytes, record.Length, null, token); }
                catch (FilesApiException error) when (error.Status == 412) { etag = await ServerHoldsAsync(api, remote, record, token); }
            }
            var local = SyncRules.ToLocal(anchor.Path, remote);
            if (etag is null) { // the name is taken by something else: the next one
                var folder = Path.GetDirectoryName(local)!;
                var name = Path.GetFileName(SyncRules.ToLocal(anchor.Path, record.Original));
                var n = record.N + 1;
                while (Path.Exists(Path.Combine(folder, SyncRules.ConflictName(name, record.User, record.When, n)))) n++;
                var next = Path.Combine(folder, SyncRules.ConflictName(name, record.User, record.When, n));
                mine(local); mine(next);
                using (Hold(folder, anchor)) if (File.Exists(local)) File.Move(local, next);
                record = record with { Conflict = SyncRules.ToRemote(anchor.Path, next), N = n };
                WriteRecord(pendingFolder, id, record);
                continue;
            }
            try {
                if (File.Exists(local)) {
                    using var file = new FileStream(Open(local, anchor, ReadData | WriteData | WriteAttributes, ShareRead), FileAccess.ReadWrite, 1);
                    if (CloudFilesApi.Info(file.SafeFileHandle) is null && await Sha256Of(file, token) == record.Sha256) convert(file, SyncRules.Identity(etag, remote));
                }
            } catch (IOException) { } // in use or changed meanwhile: it stays a local file and is checked again later
            Retire(pendingFolder, id);
            return local;
        }
        throw new IOException("No free conflict name was found.");
    }

    /// <summary>The server's etag when <paramref name="remote"/> holds exactly the pending bytes; null when it holds something else.</summary>
    private static async Task<string?> ServerHoldsAsync(FilesApi api, string remote, PendingCopy record, CancellationToken token)
    {
        var name = remote[(remote.LastIndexOf('/') + 1)..];
        var entry = (await api.ListAsync(SyncRules.Parent(remote), token)).Entries.FirstOrDefault(e => e.Name == name);
        if (entry is not { Dir: false, Etag: { } etag } || entry.Size != record.Length) return null;
        if (record.Length == 0) return etag;
        await using var body = await api.ReadRangeAsync(remote, etag, 0, record.Length, record.Length, token);
        return System.Convert.ToHexStringLower(await SHA256.HashDataAsync(body, token)) == record.Sha256 ? etag : null;
    }

    /// <summary>Puts the file back under its original name. The pending copy goes only if exactly its bytes are back there;
    /// if nothing is there any more, its bytes are copied back (and the pending copy stays too).</summary>
    private static async Task RestoreAsync(Anchor anchor, string copy, string path, string pendingFolder, string id, string sha, CancellationToken token)
    {
        try { using (Hold(Path.GetDirectoryName(path)!, anchor)) if (File.Exists(copy) && !Path.Exists(path)) File.Move(copy, path); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
        try {
            var same = false;
            if (File.Exists(path)) {
                using var file = new FileStream(Open(path, anchor, ReadData, ShareRead), FileAccess.Read, 1);
                same = await Sha256Of(file, token) == sha;
            }
            if (same) Retire(pendingFolder, id);
            else if (!Path.Exists(path)) File.Copy(BytesPath(pendingFolder, id), path);
        } catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }

    /// <summary>Compares one locally filled folder with the server and applies what changed on either side. An item that
    /// couldn't be changed (open, or busy) is recorded as a problem until a later pass settles it. True when the listing
    /// was full and every item was settled.</summary>
    private async Task<bool> RefreshAsync(string folder, CancellationToken token)
    {
        var path = SyncRules.ToLocal(root, folder);
        if (!Directory.Exists(path)) { state.Forget(folder); return true; }
        RemoteListing listing;
        try { listing = await api.ListAsync(folder, token); }
        catch (FilesApiException error) when (error.Status == 404) { // removed, or hidden from this account: kept here, and said so
            throw new IOException($"\"{Path.GetFileName(path)}\" isn't available to you on the server any more; it's kept on this PC", error);
        }
        // Only a full listing proves an item is gone; a filtered one ("traverse") never removes anything here.
        var full = SyncRules.ShowsEverything(listing);
        using var held = Hold(path, anchor!); // the folder compared is the folder changed
        var local = new List<LocalItem>();
        foreach (var item in Directory.EnumerateFileSystemEntries(path)) {
            try {
                using var handle = OpenIn(item);
                var info = CloudFilesApi.Info(handle);
                local.Add(new LocalItem(Path.GetFileName(item), IdOf(handle).IsDirectory, info is not null, info?.InSync ?? false, info?.Etag));
            } catch (IOException) { } // a link (never synced) or gone meanwhile
        }
        var kept = false;
        Representable(path, listing); // reports the names that can't be shown here
        var settled = true;
        foreach (var (name, server, item, action) in SyncRules.Diff(listing.Entries, local)) {
            var child = Path.Combine(path, item?.Name ?? name);
            var remote = folder.Length == 0 ? name : folder + "/" + name;
            var retry = DateTime.UtcNow.AddMinutes(1);
            try {
                switch (action) {
                    // A program is saving through a temporary name: its new file takes this name in a moment.
                    case SyncAction.CreatePlaceholder when state.Base(remote) is { } saving && DateTimeOffset.UtcNow - saving.When < TimeSpan.FromMinutes(2): break;
                    case SyncAction.CreatePlaceholder: state.ClearBase(remote); CloudFilesApi.Create(path, folder, server!); break;
                    case SyncAction.RenameLocal: RenameLocal(child, Path.Combine(path, server!.Name), remote, folder.Length == 0 ? server.Name : folder + "/" + server.Name, item!); break;
                    case SyncAction.ReplaceType: ReplaceType(child, path, folder, remote, item!, server!); break;
                    case SyncAction.Blocked:
                        blocked[child] = $"\"{name}\" is a {(server!.Dir ? "folder" : "file")} on the server but a changed {(item!.Dir ? "folder" : "file")} here, so it's kept here";
                        break;
                    case SyncAction.Ambiguous:
                        blocked[child] = $"the server has two items named \"{name}\" that differ only in capitals, so neither is shown here";
                        break;
                    case SyncAction.UpdatePlaceholder: ReplaceIfUnchanged(child, remote, item!.Etag, server!); break;
                    case SyncAction.DeleteLocal or SyncAction.ConflictCopy when !full: kept = true; break;
                    case SyncAction.DeleteLocal: DeleteLocal(child, remote, item!); break;
                    case SyncAction.ConflictCopy: await KeepConflictAsync(child, remote, placeholder: true, token); break;
                    case SyncAction.Upload: Touch(child, 0); break;
                    case SyncAction.None when item is { Placeholder: true, InSync: true, Dir: false } && NeedsAvailabilityChange(child): Touch(child, 0); break;
                    // Filled before (records lost or from an older run): compared from now on.
                    case SyncAction.None when item is { Placeholder: true, Dir: true } && !state.IsPopulated(remote) && (File.GetAttributes(child) & RecallOnOpen) == 0:
                        state.Populate(remote); Touch(child, 0); break;
                    case SyncAction.None when item is { Placeholder: true, Dir: true } && !state.IsPopulated(remote) && WantsOffline(child): Touch(child, 0); break;
                }
                // Settled here; an upload's own retry and a blocked name keep their own record.
                if (action is not (SyncAction.Upload or SyncAction.Blocked or SyncAction.Ambiguous)) problems.TryRemove(child, out _);
            } catch (IOException error) { // open or busy: shown, and tried again on the next check
                settled = false;
                problems[child] = ($"\"{name}\" couldn't be updated from the server yet ({error.Message.TrimEnd('.')})", retry);
            }
        }
        if (kept) Notice($"Some items in \"{Path.GetFileName(path)}\" aren't shown to you on the server any more. They're kept on this PC.");
        return full && settled;
    }

    /// <summary>A newer server version: the placeholder takes it (its old bytes are freed) only if nobody has it open and
    /// it still shows the version the listing was compared with. The bytes download again when next opened (or now, if kept).</summary>
    private void ReplaceIfUnchanged(string path, string remote, string? etag, RemoteEntry server)
    {
        var restored = true;
        using (var handle = OpenIn(path, WriteData | WriteAttributes, ShareNone)) {
            if (IdOf(handle).IsDirectory || CloudFilesApi.Info(handle) is not { InSync: true } now || now.Etag != etag) return; // changed meanwhile: the next pass decides
            // Windows won't free a kept-offline file's old bytes: its pin is lifted for the update and put back, so it downloads
            // again. The intent is recorded first, so a pin that can't be put back is put back by a later pass (or after a restart).
            var pinned = now.PinState == PinnedState;
            if (pinned) { state.Repin(remote, true); Save(); SetPinState(handle, UnspecifiedState, recurse: false); }
            try { Update(handle, SyncRules.Identity(server.Etag, remote), VerifyInSync | MarkInSync | Dehydrate, server); }
            finally {
                if (pinned) {
                    try { SetPinState(handle, PinnedState, recurse: false); state.Repin(remote, false); }
                    catch (IOException) { restored = false; }
                }
            }
        }
        Touch(path, 0); // its next pass puts a pin back that couldn't be (RestorePin)
        if (!restored) throw new IOException("its keep-on-this-device setting couldn't be put back yet");
    }

    /// <summary>Puts back a keep-on-this-device pin an update had to lift. Throws while it still can't (retried).</summary>
    private void RestorePin(string path, string remote)
    {
        if (!state.NeedsRepin(remote)) return;
        using (var handle = OpenIn(path, WriteAttributes)) SetPinState(handle, PinnedState, recurse: false);
        state.Repin(remote, false);
    }

    /// <summary>Compares every filled folder. True when all of them were checked without an error.</summary>
    internal async Task<bool> PollAsync(CancellationToken token)
    {
        var clean = true;
        if (!state.IsPopulated("") && (File.GetAttributes(root) & RecallOnOpen) == 0) state.Populate(""); // records lost: the root was filled before
        // Filled folders, and the folders of a delete or move not yet seen settled here (kept over a restart).
        foreach (var folder in state.Populated().Union(state.Unsettled(), StringComparer.OrdinalIgnoreCase).ToList()) {
            var path = SyncRules.ToLocal(root, folder);
            clean &= await TrackedAsync(path, $"Checking \"{Path.GetFileName(path)}\"", async () => {
                await work.WaitAsync(token);
                try { if (await RefreshAsync(folder, token)) state.Settle(folder); } finally { work.Release(); }
            }, TimeSpan.FromMinutes(1)) is null;
        }
        // A problem about something no longer here is over.
        foreach (var key in problems.Keys.Where(key => key.Length > 3 && Path.IsPathRooted(key) && !Path.Exists(key)).ToList()) problems.TryRemove(key, out _);
        if (clean) loginNeeded = false;
        return clean;
    }

    /// <summary>The server spells a name with other capitals: the item here takes that spelling (checked to be the same
    /// item afterwards). Its rename isn't sent back to the server.</summary>
    private void RenameLocal(string from, string to, string remoteFrom, string remoteTo, LocalItem item)
    {
        own[from] = 0;
        try {
            ObjectId before;
            using (var handle = OpenIn(from)) before = IdOf(handle);
            if (before.IsDirectory != item.Dir) return; // replaced meanwhile: the next pass decides
            if (item.Dir) Directory.Move(from, to); else File.Move(from, to);
            using (var handle = OpenIn(to)) if (!IdOf(handle).Same(before)) throw new IOException($"\"{Path.GetFileName(to)}\" changed while it was renamed.");
            if (item.Dir) state.Rename(remoteFrom, remoteTo);
        } finally { own.TryRemove(from, out _); }
    }

    /// <summary>The server item became the other type and the one here is unchanged: it goes (through the same checks as a
    /// delete) and the server's is shown. A folder with changes in it stays, and is reported.</summary>
    private void ReplaceType(string child, string path, string folder, string remote, LocalItem item, RemoteEntry server)
    {
        if (item.Dir) {
            if (ChangedHere(child)) { blocked[child] = $"\"{item.Name}\" is a file on the server but a changed folder here, so it's kept here"; return; }
            if (!DeleteTree(child)) throw new IOException("something in it is open");
            state.Forget(remote);
        }
        else if (!DeleteIfUnchanged(child, dir: false, item.Etag)) throw new IOException("it is open or changed");
        CloudFilesApi.Create(path, folder, server);
    }

    /// <summary>Fills a kept-offline folder Windows never asked for, deciding what it shows like a first open
    /// (<see cref="Representable"/>). It is marked filled only when that is everything and each one is here: created now,
    /// or this root's placeholder of that type already (a local item under the name is checked as a local change).</summary>
    private async Task FillAsync(string path, string remote, CancellationToken token)
    {
        var (entries, whole) = Representable(path, await api.ListAsync(remote, token));
        using (Hold(path, anchor!)) {
            foreach (var entry in entries) {
                var local = Path.Combine(path, entry.Name);
                try { if (!Path.Exists(local)) CloudFilesApi.Create(path, remote, entry); }
                catch (IOException) when (Path.Exists(local)) { } // made meanwhile: checked below
                catch (IOException) { whole = false; continue; }
                if (!Shows(local, entry)) Touch(local, 0);
            }
            if (!whole) return;
            MarkFull(path, remote);
        }
        state.Populate(remote);
    }

    /// <summary>Removed on the server: a file goes if it is unchanged and nobody has it open; a folder goes only if nothing
    /// in it changed here (otherwise it is created on the server again, with the local changes). Nothing goes if it isn't
    /// the type it was when compared.</summary>
    private void DeleteLocal(string path, string remote, LocalItem item)
    {
        if (!item.Dir) {
            if (!DeleteIfUnchanged(path, dir: false, item.Etag)) throw new IOException("it is open or changed");
            state.Forget(remote);
            return;
        }
        if (ChangedHere(path)) {
            foreach (var child in Directory.EnumerateFileSystemEntries(path)) Touch(child, 0);
            Touch(path, 0);
            return;
        }
        if (!DeleteTree(path)) throw new IOException("something in it is open");
        state.Forget(remote);
    }

    private bool ChangedHere(string folder)
    {
        foreach (var item in Directory.EnumerateFileSystemEntries(folder)) {
            PlaceholderInfo? info;
            bool directory;
            try { using var handle = OpenIn(item); info = CloudFilesApi.Info(handle); directory = IdOf(handle).IsDirectory; }
            catch (LinkRefusedException) { return true; } // never removed through a link, and never followed
            if (directory ? info is null || ChangedHere(item) : info is not { InSync: true }) return true;
        }
        return false;
    }

    /// <summary>Bottom-up, one exclusive handle at a time. Stops (leaving the rest) at the first item that changed or is open.
    /// Each folder is held while its items are listed and removed, then released so it can go itself.</summary>
    private bool DeleteTree(string folder)
    {
        using (Hold(folder, anchor!)) {
            foreach (var item in Directory.EnumerateFileSystemEntries(folder).ToList()) {
                bool directory;
                try { using var handle = OpenIn(item); directory = IdOf(handle).IsDirectory; }
                catch (IOException) { return false; }
                if (directory ? !DeleteTree(item) : !DeleteIfUnchanged(item, dir: false, null)) return false;
            }
        }
        return DeleteIfUnchanged(folder, dir: true, null);
    }

    /// <summary>Deletes one placeholder through an exclusive handle, after checking on that handle that it is still the type
    /// expected, in sync (and still <paramref name="etag"/>, when given). A folder must be empty by then.</summary>
    private bool DeleteIfUnchanged(string path, bool dir, string? etag)
    {
        own[path] = 0;
        try {
            using var handle = OpenIn(path, Delete, ShareNone);
            var info = CloudFilesApi.Info(handle);
            if (info is null || IdOf(handle).IsDirectory != dir || (!dir && (!info.InSync || (etag is not null && info.Etag != etag)))) return false;
            try { DeleteOnClose(handle); } catch (IOException) { return false; } // a folder that isn't empty any more
            return true;
        } finally { own.TryRemove(path, out _); }
    }

    /// <summary>Someone opened a file here: activity for its kept-offline folder. This client's own opens don't count, nor
    /// Windows' own programs (a virus scan, the search indexer, Explorer's previews), which open files nobody is using.</summary>
    private void OnOpened(nint info, nint parameters)
    {
        if (!IsSomeone(info)) return;
        var path = CallbackInfo.Read(info).Path;
        if (hydrating.ContainsKey(path) || IsOwn(path)) return;
        Admit(() => { RecordActivity(path); return Task.CompletedTask; }); // counted, so shutdown waits for it; skipped while stopping
    }

    /// <summary>The request comes from a person's program: not this client, not one of Windows' or Defender's own.</summary>
    private static bool IsSomeone(nint info) =>
        CallbackInfo.ProcessId(info) != Environment.ProcessId && !SyncRules.IsSystemProgram(CallbackInfo.ProcessImage(info));

    private void OnDownloaded(string path)
    {
        if (!hydrating.ContainsKey(path)) RecordActivity(path); // someone opened it; this client's own keep-offline downloads don't count
    }

    /// <summary>Throws <see cref="LinkRefusedException"/> unless <paramref name="root"/> is a folder reached without any link.</summary>
    public static void CheckRoot(string root) => RootFinalPath(root);

    /// <summary>True when any existing part of a control path (settings, token, state) is a link.</summary>
    public static bool HasLink(string path) => LinkOnPath(path);

    // The transfer flag alone left folders asking again on every listing; marking the folder full stops that.
    private void MarkFull(string path, string folder)
    {
        using var handle = OpenIn(path, WriteAttributes);
        Update(handle, SyncRules.Identity(null, folder), DisableOnDemandPopulation | MarkInSync);
    }

    private void Save() => state.Save(statePath);

    /// <summary>
    /// Stops. From the first moment no new callback work is accepted (Windows gets "cancelled" right away), then all accepted
    /// work is waited for, then the folder is disconnected. If work doesn't finish in time or Windows refuses the disconnect,
    /// that is reported and the engine stays connected and owned, still refusing callbacks; calling Dispose again retries.
    /// <see cref="Stopped"/> says whether it finished.
    /// </summary>
    public void Dispose()
    {
        if (Stopped) return;
        CloseAdmission();
        stop.Cancel();
        watcher?.Dispose();
        var looped = true;
        try { looped = loop?.Wait(TimeSpan.FromSeconds(10)) ?? true; } catch (AggregateException) { }
        if (!looped || !Drain(TimeSpan.FromSeconds(30))) {
            Notice("Ledge Top Files is still finishing a download or change, so it hasn't stopped yet. Quit again in a moment.");
            return;
        }
        try { connection?.Dispose(); }
        catch (IOException error) {
            Notice("Ledge Top Files couldn't disconnect its folder cleanly: " + error.Message + " Quit again; if it keeps happening, restart Windows.");
            return;
        }
        try { Save(); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { Notice("Ledge Top Files couldn't save its records: " + error.Message); }
        anchor?.Dispose();
        Stopped = true;
    }

    /// <summary>From now on callbacks are answered "cancelled" right away instead of being worked on.</summary>
    internal void CloseAdmission() { lock (gate) stopping = true; }

    /// <summary>Waits for accepted callback work. True when none is left.</summary>
    internal bool Drain(TimeSpan limit) => idle.Wait(limit);
}

/// <summary>What survives a restart: which server folders Windows has filled locally (those are polled). Saved with the
/// origin and account it belongs to; a file saved for another one is ignored.</summary>
internal sealed class SyncState
{
    private readonly object sync = new();
    private HashSet<string> populated = new(StringComparer.OrdinalIgnoreCase);
    private string binding = "";

    internal void Populate(string folder) { lock (sync) populated.Add(folder); }
    internal bool IsPopulated(string folder) { lock (sync) return populated.Contains(folder); }

    /// <summary>Drops a folder (and everything below it) after it was removed.</summary>
    internal void Forget(string path)
    {
        lock (sync) {
            populated.RemoveWhere(f => Under(f, path));
            foreach (var key in activity.Keys.Where(f => Under(f, path)).ToList()) activity.Remove(key);
        }
    }

    internal void Rename(string from, string to)
    {
        lock (sync) {
            var moved = populated.Where(f => Under(f, from)).ToList();
            populated.ExceptWith(moved);
            populated.UnionWith(moved.Select(f => to + f[from.Length..]));
            foreach (var key in activity.Keys.Where(f => Under(f, from)).ToList()) { var when = activity[key]; activity.Remove(key); activity[to + key[from.Length..]] = when; }
        }
    }

    internal static bool Under(string path, string folder) =>
        folder.Length == 0 || path.Equals(folder, StringComparison.OrdinalIgnoreCase) || path.StartsWith(folder + "/", StringComparison.OrdinalIgnoreCase);
    internal List<string> Populated() { lock (sync) return populated.Order(StringComparer.OrdinalIgnoreCase).ToList(); }

    private Dictionary<string, DateTimeOffset> activity = new(StringComparer.OrdinalIgnoreCase);
    private Dictionary<string, Saving> bases = new(StringComparer.OrdinalIgnoreCase);
    private HashSet<string> releasing = new(StringComparer.OrdinalIgnoreCase);
    private readonly object saving = new();

    /// <summary>The version a file showed when a program renamed it aside to save through a temporary name.</summary>
    internal sealed record Saving(string Etag, DateTimeOffset When);
    internal void SetBase(string remote, string etag, DateTimeOffset when) { lock (sync) bases[remote] = new(etag, when); }
    internal Saving? Base(string remote) { lock (sync) return bases.GetValueOrDefault(remote); }
    internal void ClearBase(string remote) { lock (sync) bases.Remove(remote); }
    internal void Release(string folder, bool on) { lock (sync) { if (on) releasing.Add(folder); else releasing.Remove(folder); } }
    internal List<string> Releasing() { lock (sync) return releasing.ToList(); }
    private HashSet<string> repin = new(StringComparer.OrdinalIgnoreCase), unsettled = new(StringComparer.OrdinalIgnoreCase);
    /// <summary>A keep-on-this-device pin an update lifted and still has to put back.</summary>
    internal void Repin(string remote, bool on) { lock (sync) { if (on) repin.Add(remote); else repin.Remove(remote); } }
    internal bool NeedsRepin(string remote) { lock (sync) return repin.Contains(remote); }
    /// <summary>A folder whose delete or move happened on the server but wasn't confirmed to Windows: checked until it matches.</summary>
    internal void Unsettle(string folder) { lock (sync) unsettled.Add(folder); }
    internal void Settle(string folder) { lock (sync) unsettled.Remove(folder); }
    internal List<string> Unsettled() { lock (sync) return unsettled.ToList(); }
    internal DateTimeOffset LastExpiry { get { lock (sync) return lastExpiry; } set { lock (sync) lastExpiry = value; } }
    private DateTimeOffset lastExpiry;
    internal void Touch(string folder, DateTimeOffset when) { lock (sync) activity[folder] = when; }
    internal DateTimeOffset? LastActivity(string folder) { lock (sync) return activity.TryGetValue(folder, out var when) ? when : null; }
    internal void ForgetActivity(string folder) { lock (sync) activity.Remove(folder); }
    internal List<string> ActivityFolders() { lock (sync) return activity.Keys.ToList(); }

    private sealed record Document(string? Binding, List<string> Populated, Dictionary<string, DateTimeOffset>? Activity, DateTimeOffset LastExpiry,
        Dictionary<string, Saving>? Bases = null, List<string>? Releasing = null, List<string>? Repin = null, List<string>? Unsettled = null);

    internal static SyncState Load(string path, string binding)
    {
        var state = new SyncState { binding = binding };
        try {
            var document = JsonSerializer.Deserialize<Document>(File.ReadAllBytes(path));
            if (document?.Binding != binding) return state;
            if (document.Populated is { } folders) state.populated = new(folders, StringComparer.OrdinalIgnoreCase);
            if (document.Activity is { } activity) state.activity = new(activity, StringComparer.OrdinalIgnoreCase);
            state.lastExpiry = document.LastExpiry;
            if (document.Bases is { } saved) state.bases = new(saved, StringComparer.OrdinalIgnoreCase);
            if (document.Releasing is { } released) state.releasing = new(released, StringComparer.OrdinalIgnoreCase);
            if (document.Repin is { } repin) state.repin = new(repin, StringComparer.OrdinalIgnoreCase);
            if (document.Unsettled is { } unsettled) state.unsettled = new(unsettled, StringComparer.OrdinalIgnoreCase);
        } catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException) { }
        return state;
    }

    /// <summary>One save at a time, each from one snapshot; a failure throws (the caller reports it and tries again).</summary>
    internal void Save(string path)
    {
        lock (saving) {
            byte[] bytes;
            lock (sync) bytes = JsonSerializer.SerializeToUtf8Bytes(new Document(binding, Populated(), new(activity), lastExpiry, new(bases), releasing.ToList(), repin.ToList(), unsettled.ToList()));
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            var temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try { File.WriteAllBytes(temporary, bytes); File.Move(temporary, path, overwrite: true); }
            catch { File.Delete(temporary); throw; }
        }
    }
}
