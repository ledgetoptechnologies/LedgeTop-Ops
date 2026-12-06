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
    private volatile bool stopping;
    private int active;
    private readonly ManualResetEventSlim idle = new(true);
    private readonly SyncState state;
    private readonly string user;
    private readonly int offlineIdleDays;
    private readonly ConcurrentDictionary<string, byte> hydrating = new(StringComparer.OrdinalIgnoreCase);
    // Local paths waiting to be checked, with when; local changes this client is making itself (callbacks skip the server).
    private readonly ConcurrentDictionary<string, DateTime> due = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, byte> own = new(StringComparer.OrdinalIgnoreCase);
    // Folders the server moved and Windows was told about: their records follow only once a check sees the same folder
    // at the target. Folders whose first fill couldn't show everything: the client fills them again.
    /// <summary>Folder moves not yet seen at their target. Only a positive sighting there ends one; nothing else does.</summary>
    private readonly ConcurrentDictionary<string, (string To, ObjectId Id)> moves = new(StringComparer.OrdinalIgnoreCase);
    /// <summary>Folders the client still fills itself, each with the mark of the attempt that queued it (newest wins).</summary>
    private readonly ConcurrentDictionary<string, long> filling = new(StringComparer.OrdinalIgnoreCase);
    private long fillMarks;
    private readonly SemaphoreSlim work = new(1, 1);
    // What the tray shows: a path (or "folder:", "records", ...) whose last try failed, with its cause and next try; items
    // the server and this PC disagree on that need a person; a short notice; and whether syncing is paused.
    private readonly ConcurrentDictionary<string, (string Cause, DateTime RetryAt)> problems = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, int> failures = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, string> blocked = new(StringComparer.OrdinalIgnoreCase);
    private readonly object showing = new();
    private (string Text, DateTime Until)? notice;
    private volatile string? stopFailure;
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
    /// <summary>Test harness only: runs just before a local item is uploaded or renamed, or a fill intent for a folder no
    /// longer here is retired, so a test can change it meanwhile.</summary>
    internal Action<string>? BeforeChange;
    /// <summary>Test: runs in a folder's check right before it clears a child's error.</summary>
    internal Action<string>? BeforeClear;
    /// <summary>Test harness only: changes the callback an ACK is sent for, to see an ACK Windows refuses handled.</summary>
    internal Func<CallbackInfo, CallbackInfo>? AckHook;
    /// <summary>Tests: each range handed to Windows for a download (offset, length, HRESULT).</summary>
    internal Action<long, long, int>? Submitted;
    /// <summary>Test harness only: changes the callback a download failure is answered on, to see a refused answer handled.</summary>
    internal Func<CallbackInfo, CallbackInfo>? FailHook;
    /// <summary>Tests: a check's placeholder create for that name fails, as Windows can refuse one.</summary>
    internal Func<string, bool>? FailCreate;
    /// <summary>Tests: runs as a listing refused at admission is about to be answered, so Windows' cancel can come first.</summary>
    internal Action<CallbackInfo>? Unadmitted;
    /// <summary>Test harness only: folders the client still has to fill itself.</summary>
    internal ICollection<string> Filling => filling.Keys;
    /// <summary>A download body must make progress within this, however large the file.</summary>
    internal static TimeSpan StallLimit = TimeSpan.FromSeconds(60);

    /// <summary>
    /// One FETCH_DATA being answered. The debt is exactly the bytes Windows asked for; the page window around it is only
    /// what a submission may cover. Owed: debt not cancelled and not yet taken by Windows. A part is reserved before it is
    /// handed over (computed afresh under the lock, so a cancel that came first is respected) and settled only when Windows
    /// accepted it. No lock is held across the native call: Windows may call back on another thread.
    /// </summary>
    internal sealed class Fetch(long transfer, long request, (long Start, long End) window, (long Start, long End) debt, long size, CancellationTokenSource cancel,
        Func<bool>? stopping = null)
    {
        internal readonly long Transfer = transfer, Request = request, Start = window.Start, End = window.End, Size = size;
        internal readonly (long Start, long End) Debt = debt;
        internal readonly CancellationTokenSource Cancel = cancel;
        private readonly List<(long Start, long End)> cancelled = [], taken = [];
        private (long Start, long End)? reserved;
        // Gone: Windows itself ended the request (a known terminal answer). Exhausted: answers it refused twice for another
        // reason; nothing more is tried, and the debt stays unpaid (Windows ends the request after its timeout).
        private bool gone, exhausted;
        private int refused;
        internal bool Gone { get { lock (this) return gone; } }
        internal bool Exhausted { get { lock (this) return exhausted; } }

        private List<(long Start, long End)> OwedLocked(long from, long to) =>
            SyncRules.Needed(Math.Max(from, Debt.Start), Math.Min(to, Debt.End), cancelled.Concat(taken));

        /// <summary>What of [from, to) is still owed (exact bytes).</summary>
        internal List<(long Start, long End)> Owed(long from, long to) { lock (this) return OwedLocked(from, to); }

        /// <summary>Reserves the next part to hand to Windows at or after <paramref name="at"/> within [at, to): whole pages
        /// around what is owed right now. Null when nothing is owed there, another part is still being handed over, the
        /// request is gone, or (for data) stop or Windows' cancel came first: the claim is ordered against both here.</summary>
        internal (long Start, long End)? Reserve(long at, long to, bool data = true)
        {
            lock (this) {
                if (reserved is not null || gone || exhausted || (data && (Cancel.IsCancellationRequested || stopping?.Invoke() == true))) return null;
                var parts = SyncRules.Submissions(OwedLocked(at, to), at, to, Size);
                return reserved = parts.Count > 0 ? parts[0] : null;
            }
        }

        /// <summary>Windows answered the reserved part: settled only if it accepted it. A known terminal refusal means the
        /// request is gone; another refused failure answer is tried once more, then the fetch is exhausted. True when
        /// nothing more will be sent.</summary>
        internal bool Commit((long Start, long End) part, int result, bool failure = false)
        {
            lock (this) {
                reserved = null;
                if (result >= 0) { taken.Add(part); refused = 0; }
                else if (SyncRules.GoneRequest(result)) gone = true;
                else if (failure && ++refused >= 2) exhausted = true;
                return gone || exhausted || OwedLocked(Start, End).Count == 0;
            }
        }

        /// <summary>Windows no longer needs [from, to). True when nothing is owed and nothing is being handed over: the fetch
        /// can stop (a part being handed over finishes and is committed first).</summary>
        internal bool Drop(long from, long to)
        {
            lock (this) {
                cancelled.Add((from, to));
                return reserved is null && OwedLocked(Start, End).Count == 0;
            }
        }
    }

    /// <summary>One FETCH_PLACEHOLDERS being answered. Its one answer is claimed against Windows' cancel (no lock across the
    /// native call): once Windows ended it nothing more is sent, stopping or not; once claimed the answer goes out.</summary>
    internal sealed record Listing(long Transfer, long Request, CancellationTokenSource Cancel)
    {
        private bool ended, claimed;
        /// <summary>The worker's answer (and a fallback after a refused batch): false once Windows ended the request.</summary>
        internal bool Claim() { lock (this) { if (ended) return false; claimed = true; return true; } }
        /// <summary>Windows' cancel, latched even while an answer is being handed over (a refused batch then gets no
        /// fallback). True when nothing was claimed yet, so the work can stop.</summary>
        internal bool End() { lock (this) { ended = true; return !claimed; } }
    }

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
        foreach (var remote in state.Repins()) Touch(SyncRules.ToLocal(root, remote), 0); // a pin an update lifted before a restart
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
        var before = problems.TryGetValue(key, out var was) ? was : ((string, DateTime)?)null;
        try {
            await action();
            failures.TryRemove(key, out _);
            if (before is { } old) problems.TryRemove(KeyValuePair.Create(key, old)); // a newer one (another view's) stays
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

    /// <summary>"Up to date" only when nothing is waiting and the last check finished everything without an error.</summary>
    internal (string Text, bool SignIn) State()
    {
        if (stopFailure is { } failed) return (failed, false); // a Quit that has to be tried again outranks everything

        if (accountChanged) return ("Paused \u2013 you're signed in as a different person than this folder belongs to. Syncing has stopped so the two accounts' files don't mix. Quit Ledge Top Files and sign in as the right person.", false);
        if (loginNeeded) return ("Paused \u2013 sign in to keep your files in sync", true);
        var errors = problems.Select(p => p.Value)
            .Concat(blocked.Values.Select(cause => (Cause: cause, RetryAt: DateTime.UtcNow.AddMinutes(1)))).OrderBy(p => p.RetryAt).ToList();
        if (errors.Count > 0)
            return ($"Error \u2013 {errors[0].Cause}{(errors.Count > 1 ? $" (and {errors.Count - 1} more)" : "")}. Retrying at {errors[0].RetryAt.ToLocalTime():HH:mm}", false);
        lock (showing) if (notice is { } n && n.Until > DateTime.UtcNow) return (n.Text, false);
        var pending = due.Count + Volatile.Read(ref active) + Volatile.Read(ref pendingCopies) + state.Unsettled().Count + filling.Count;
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
        if (!Enter()) return false;
        _ = Task.Run(async () => {
            try { await action(); }
            catch (Exception error) { Report(error, "Background work"); }
            finally { Leave(); }
        });
        return true;
    }

    /// <summary>Counts work done right on the callback thread the same way: false (nothing counted) once stopping.</summary>
    private bool Enter() { lock (gate) { if (stopping) return false; if (active++ == 0) idle.Reset(); return true; } }
    private void Leave() { lock (gate) if (--active == 0) idle.Set(); }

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
        var listing = listings[id] = new(callback.Transfer, callback.Request, cancel);
        if (Admit(async () => {
            try { await PopulateAsync(callback, listing); } finally { listings.TryRemove(id, out _); cancel.Dispose(); }
        })) return;
        Unadmitted?.Invoke(callback);
        // Claimed while still registered, so Windows' cancel is latched against it: once Windows ended it nothing is sent.
        if (listing.Claim()) Acked(RefusePlaceholders(callback, Canceled), "Opening a folder");
        listings.TryRemove(id, out _);
        cancel.Dispose();
    }

    /// <summary>
    /// Answers one FETCH_PLACEHOLDERS exactly once. Shown: the entries <see cref="Representable"/> decides (one per Windows
    /// name). The folder is marked filled (here and in the saved state) only when that is every server entry, from a full
    /// listing, and each is here: sent and created by Windows, or already here (this root's placeholder of that type, or
    /// a local item under that name, which is checked as a local change). Otherwise Windows asks again next time.
    /// </summary>
    private async Task PopulateAsync(CallbackInfo callback, Listing request)
    {
        var token = request.Cancel.Token;
        var answered = false;
        try {
            var folder = Remote(callback.Path);
            using (OpenIn(callback.Path)) { } // the folder really is inside the root
            var seen = Pending(callback.Path); // before listing: work queued after this view is newer than it
            // A 404 (gone, or not shared with this account: files-sync answers both alike) is refused, never shown as empty.
            var (entries, whole) = Representable(callback.Path, await api.ListAsync(folder, token));
            var fresh = new List<RemoteEntry>();
            var represented = true; // each entry shown by this root's placeholder of its type (a local item under its name isn't)
            foreach (var entry in entries) {
                var local = Path.Combine(callback.Path, entry.Name);
                if (!Path.Exists(local) && Arriving(folder.Length == 0 ? entry.Name : folder + "/" + entry.Name)) represented = false; // filled once it arrived
                else if (!Path.Exists(local)) fresh.Add(entry);
                else if (!Shows(local, entry)) { Touch(local, 0); represented = false; } // a collision: decided as a local change, kept
            }
            var held = FailCreate is { } fail ? fresh.RemoveAll(entry => fail(entry.Name)) : 0; // test: Windows can't take these
            token.ThrowIfCancellationRequested();
            if (!request.Claim()) throw new OperationCanceledException(); // Windows' cancel came first
            // The total is what this answer sends (Windows waits for a larger one); final only when every entry is represented.
            var sent = TransferPlaceholders(callback, folder, fresh, fresh.Count, final: whole && represented && held == 0);
            if (!sent.Accepted) throw new IOException($"Windows didn't take the folder's contents (0x{sent.Result:X8}).");
            answered = true; // complete now: never answered a second time
            var created = sent.Processed == fresh.Count && held == 0;
            for (var i = 0; i < fresh.Count; i++) {
                if (sent.Items[i] >= 0) continue;
                var local = Path.Combine(callback.Path, fresh[i].Name);
                if (Transferred.Exists(sent.Items[i]) && Shows(local, fresh[i])) continue; // made by this client meanwhile
                if (Path.Exists(local)) { Touch(local, 0); represented = false; } // something else took the name: a local change
                else created = false;
            }
            // Something shown failed or collided: the client fills it again, filtered or not. The mark goes first, so a
            // parent's check that reads the error below also sees that the fill owns it.
            if (!created || !represented) filling[callback.Path] = Interlocked.Increment(ref fillMarks);
            if (!created) // kept as an error until each one is shown
                problems[callback.Path] = ($"not everything in \"{Path.GetFileName(callback.Path)}\" could be shown yet", DateTime.UtcNow.AddMinutes(1));
            if (!created || !represented) { Touch(callback.Path, 5); return; }
            if (!Retire(callback.Path, seen)) return; // everything it shows is here, unless newer work came meanwhile
            if (!whole) return; // a filtered folder isn't marked filled
            MarkFull(callback.Path, folder);
            state.Populate(folder);
            Save();
        } catch (Exception error) {
            // Windows' own cancel already ended the request: nothing may be sent for it, even if stopping began after.
            if (!answered && request.Claim())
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
        EndListings(callback.Transfer, callback.Request);
    }

    internal void EndListings(long transfer, long request)
    {
        // A named request reaches only that request (nothing once it has finished); none named reaches the transfer's.
        var mine = listings.Values.Where(l => l.Transfer == transfer && (request == 0 || l.Request == request)).ToList();
        foreach (var listing in mine) if (listing.End()) try { listing.Cancel.Cancel(); } catch (ObjectDisposedException) { }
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
        var debt = (offset, length == SyncRules.ToEnd || length > callback.FileSize - offset ? callback.FileSize : offset + length);
        var fetch = new Fetch(callback.Transfer, callback.Request, range, debt, callback.FileSize, cancel, () => stopping);
        fetches[id] = fetch;
        if (Admit(async () => {
            try { await FetchAsync(callback, fetch, byUser); } finally { fetches.TryRemove(id, out _); cancel.Dispose(); }
        })) return;
        FailOwed(callback, fetch, Canceled); // through the ledger: a cancel that came meanwhile is respected
        fetches.TryRemove(id, out _);
        cancel.Dispose();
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
                for (var next = at; fetch.Reserve(next, at + count) is { } part; next = part.End) {
                    var result = TransferData(callback, Ok, address + (nint)(part.Start - at), part.Start, part.End - part.Start);
                    Submitted?.Invoke(part.Start, part.End - part.Start, result);
                    fetch.Commit(part, result); // settled only if Windows took it
                    Check(result, "Download");
                }
                GC.KeepAlive(buffer); // the native call read it through a raw address
                token.ThrowIfCancellationRequested();
                // A part still owed here wasn't claimed (stopping began, or the request ended): failed below, never skipped.
                if (fetch.Owed(at, at + count).Count > 0) throw new OperationCanceledException();
                at += count;
            }
            if (byUser) OnDownloaded(callback.Path);
        } catch (Exception error) {
            var failed = !fetch.Cancel.IsCancellationRequested || stop.IsCancellationRequested
                ? FailOwed(callback, fetch, StatusFor(error, token.IsCancellationRequested || stopping)) : 0;
            if (fetch.Exhausted) Notice($"Windows didn't take the answer for \"{Path.GetFileName(callback.Path)}\"; it ends the download itself shortly.");
            if (failed == 0 && token.IsCancellationRequested) return; // all of it cancelled by Windows: nothing to answer
            if (error is FilesApiException { Status: 412 }) Notice("A file changed on the server while it downloaded. Open it again.");
            else Report(error, "A download");
        }
    }

    /// <summary>Fails what a fetch still owes, through its ledger (never a part Windows cancelled or one already taken). A
    /// refused answer is tried once more; a request Windows ended gets nothing. Returns how many answers were sent.</summary>
    private int FailOwed(CallbackInfo callback, Fetch fetch, int status)
    {
        var sent = 0;
        while (fetch.Reserve(fetch.Start, fetch.End, data: false) is { } part) {
            var result = TransferData(FailHook?.Invoke(callback) ?? callback, status, 0, part.Start, part.End - part.Start);
            Submitted?.Invoke(part.Start, part.End - part.Start, result);
            fetch.Commit(part, result, failure: true);
            Acked(result, "A download");
            sent++;
        }
        return sent;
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
            if (fetch.Drop(from, to)) try { fetch.Cancel.Cancel(); } catch (ObjectDisposedException) { }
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
            using var budget = Budget();
            try { result = await RemoveRemoteAsync(callback.Path, folder, SyncRules.EtagOf(callback.Identity), budget.Token); }
            catch (Exception error) { result = StatusFor(error); } // whatever happens, Windows gets an answer
            if (result == Ok) Unsettle(callback.Path, null);
            var acked = Ack(AckDelete, callback, result, "A delete");
            if (result != Ok) return;
            // Windows took the ACK but may not have finished: records change only once a check sees it (unsettled until then).
            if (acked) Touch(Path.GetDirectoryName(callback.Path)!, 0);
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
        if ((!Junky(callback.Path) && Junky(target)) || Junky(callback.Path)) {
            // A temporary-save step changes only records here: counted like other work, so shutdown waits for it.
            if (!Enter()) { Acked(AckRename(callback, Canceled), "A rename"); return; }
            try { TemporaryRename(callback, target, folder); } finally { Leave(); }
            return;
        }
        if (Admit(async () => {
            var etag = SyncRules.EtagOf(callback.Identity);
            var to = SyncRules.ToRemote(root, target);
            // Out of the folder (the Recycle Bin, another drive) is a delete on the server.
            ObjectId? moving = null;
            if (folder && to is not null)
                try { using var handle = OpenIn(callback.Path); moving = IdOf(handle); }
                catch (IOException error) { Ack(AckRename, callback, StatusFor(error), "A rename"); return; } // unidentified: not moved
            // Published before the server is asked (it may show the folder at the target before answering): until a check
            // sees the folder at the target, nothing is made there and the records wait. A hint that ended where this one
            // starts, for the same folder, now ends at the new target.
            var from = Remote(callback.Path);
            var redirected = new List<(string Key, (string, ObjectId) Was)>();
            if (to is not null && moving is { } id) {
                foreach (var (key, hint) in moves)
                    if (hint.To.Equals(from, StringComparison.OrdinalIgnoreCase) && hint.Id.Same(id)) { moves[key] = (to, id); redirected.Add((key, hint)); }
                moves[from] = (to, id);
            }
            void Unmove() { // Windows doesn't move it: the hints end where they did before
                if (moving is { } kept) moves.TryRemove(KeyValuePair.Create(from, (to!, kept)));
                foreach (var (key, was) in redirected) moves[key] = was;
            }
            int result;
            using var budget = Budget();
            try { result = to is null ? await RemoveRemoteAsync(callback.Path, folder, etag, budget.Token) : await MoveRemoteAsync(callback.Path, target, to, folder, etag, budget.Token); }
            catch (Exception error) { result = StatusFor(error); }
            if (result == Ok) Unsettle(callback.Path, to is null ? null : target);
            else Unmove();
            var acked = Ack(AckRename, callback, result, "A rename");
            if (result != Ok) return;
            if (!acked) {
                Unmove();
                Unconfirmed(callback.Path, to is null ? null : target, to is null ? "deleted" : "moved"); return; }
            // Records change only once a check sees Windows finished it (the folders stay unsettled until then).
            Touch(Path.GetDirectoryName(callback.Path)!, 0);
            if (to is null) return;
            Touch(Path.GetDirectoryName(target)!, 0);
            Touch(target); // a renamed file with local edits still has to upload
        })) return;
        Acked(AckRename(callback, Canceled), "A rename");
    }

    /// <summary>
    /// A rename that is one step of a program's temporary save; nothing changes on the server. The version the document
    /// showed is kept as the base its replacement uploads over, bound to that replacement: a temporary placeholder renamed
    /// over the document binds it to that very file. Stepping aside (Word: the original becomes ~WRL0002.tmp, then a new
    /// plain file takes the name) identifies no replacement: its base only holds back the refresh, and the new file at the
    /// name is a conflict copy if the server has a version there. Recorded (and saved) only once Windows took the rename;
    /// it lapses after <see cref="SaveWindow"/>.
    /// </summary>
    private void TemporaryRename(CallbackInfo callback, string target, bool folder)
    {
        if (!Junky(callback.Path)) {
            var shown = folder ? null : SyncRules.EtagOf(callback.Identity);
            if (Ack(AckRename, callback, Ok, "A rename") && shown is not null) KeepBase(Remote(callback.Path), shown, null);
            return;
        }
        string? replaced = null, replacement = null;
        if (!folder && SyncRules.ToRemote(root, target) is { } over && !Junky(target)) {
            try {
                using (var handle = OpenIn(target)) replaced = CloudFilesApi.Info(handle)?.Etag;
                using (var handle = OpenIn(callback.Path)) replacement = Key(IdOf(handle));
            } catch (IOException) { replaced = null; }
            if (Ack(AckRename, callback, Ok, "A rename") && replaced is not null) KeepBase(over, replaced, replacement);
        }
        else Acked(AckRename(callback, Ok), "A rename");
        Touch(target);
    }

    /// <summary>How long a temporary save may take between its steps.</summary>
    internal static readonly TimeSpan SaveWindow = TimeSpan.FromMinutes(2);

    private static string Key(ObjectId id) => $"{id.Volume:x}:{id.Index:x}";

    private void KeepBase(string remote, string etag, string? replacement)
    {
        state.SetBase(remote, etag, DateTimeOffset.UtcNow, replacement);
        try { Save(); } catch (Exception error) when (error is IOException or UnauthorizedAccessException) { } // kept in memory; saved with the next save
    }

    /// <summary>A path with a junk or temporary-save name in it, inside the root.</summary>
    private bool Junky(string path) => SyncRules.ToRemote(root, path) is { } remote && remote.Split('/').Any(SyncRules.IsJunk);

    /// <summary>Server delete for a local delete. A file must send the version it shows (If-Match); a folder sends none
    /// (it goes with everything in it). 403 granted-folder and other refusals leave the item where it was.</summary>
    /// <summary>One deadline for all of a delete or rename callback's server work (its 404 check included), inside
    /// Windows' callback timeout; stopping ends it too.</summary>
    private CancellationTokenSource Budget()
    {
        var budget = CancellationTokenSource.CreateLinkedTokenSource(stop.Token);
        budget.CancelAfter(FilesApi.MetadataLimit);
        return budget;
    }

    /// <summary>The deadline running out is a server that didn't answer, not a cancel.</summary>
    private Exception Late(Exception error) =>
        error is OperationCanceledException && !stop.IsCancellationRequested ? new HttpRequestException("files-sync didn't answer in time.", error) : error;

    private async Task<int> RemoveRemoteAsync(string path, bool folder, string? etag, CancellationToken token)
    {
        try {
            var remote = Remote(path);
            if (remote.Length == 0 || (!folder && etag is null)) return AccessDenied;
            await api.DeleteAsync(remote, folder ? null : etag, token);
            return Ok;
        } catch (Exception error) {
            // A 404 is gone only once checked; a check that fails is reported as itself, not as the 404.
            var outcome = error is FilesApiException { Status: 404 } ? await GoneAsync(path, folder, error, token) : Late(error);
            return outcome is null ? Ok : Refused(outcome, path, "deleted");
        }
    }

    /// <summary>A 404 means gone only if the parent can be listed in full (an edit listing) and doesn't have the name, or
    /// the parent is gone too by the same proof further up; hidden from this account looks the same, and is refused.
    /// Null: gone; <paramref name="there"/> (when given): the parent's full listing has it, of the same type; otherwise the
    /// error to report (not proved either way).</summary>
    private async Task<Exception?> GoneAsync(string path, bool folder, Exception notFound, CancellationToken token, Exception? there = null)
    {
        try {
            var parent = SyncRules.Parent(Remote(path));
            RemoteListing listing;
            try { listing = await api.ListAsync(parent, token); }
            catch (FilesApiException error) when (error.Status == 404 && parent.Length > 0) {
                return await GoneAsync(Path.GetDirectoryName(path)!, true, notFound, token); // the parent too: proved further up, or not at all
            }
            // Only an entry of the same type holds it: a file now under a folder's name doesn't.
            if (!SyncRules.ShowsEverything(listing)) return notFound;
            return listing.Entries.Any(e => e.Dir == folder && e.Name.Equals(Path.GetFileName(path), StringComparison.OrdinalIgnoreCase)) ? there ?? notFound : null;
        } catch (Exception error) { return Late(error); }
    }

    private async Task<int> MoveRemoteAsync(string path, string target, string to, bool folder, string? etag, CancellationToken token)
    {
        try {
            var from = Remote(path);
            if (from.Length == 0 || to.Split('/').Any(SyncRules.IsJunk) || (!folder && etag is null)) return AccessDenied;
            await api.MoveAsync(from, to, folder ? null : etag, token);
            return Ok;
        } catch (Exception error) {
            if (error is FilesApiException { Status: 412 }) Touch(Path.GetDirectoryName(target)!, 0);
            return Refused(Late(error), path, "moved or renamed");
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
        // Removed, moved or now a file here: retires only the intent seen before looking (a newer one stays).
        if (Pending(path) is { Mark: > 0 } intent && !Directory.Exists(path)) { BeforeChange?.Invoke(path); Retire(path, intent); }
        if (!Path.Exists(path)) return;
        await work.WaitAsync(token);
        try {
            PlaceholderInfo? info;
            bool folder;
            using (var handle = OpenIn(path)) { info = CloudFilesApi.Info(handle); folder = IdOf(handle).IsDirectory; }
            // Filled already, or a delete/move here isn't settled yet: compare now.
            var seen = state.UnsettledAt(remote);
            if (folder && (state.IsPopulated(remote) || seen != 0)) {
                var (full, settled) = await RefreshAsync(remote, token);
                if (full && settled) state.Settle(remote, seen);
                if (!settled) synced = false; // something was left for later: not "Up to date" until a check finishes it
            }
            if (remote.Length == 0) { // the root: a first listing that couldn't show everything is filled by the client too
                if (folder && filling.ContainsKey(path)) await FillAsync(path, remote, token);
                return;
            }
            if (folder) {
                if (info is null) await AdoptFolderAsync(path, remote, token);
                else if (WantsOffline(path)) {
                    if (!state.IsPopulated(remote)) await FillAsync(path, remote, token);
                    foreach (var child in Directory.EnumerateFileSystemEntries(path)) Touch(child, 0); // then each item downloads
                }
                else if (filling.ContainsKey(path)) await FillAsync(path, remote, token); // a first listing that couldn't show everything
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
            var leaving = Leaving(); // a moved folder's clock waits for the check that carries it to its target
            foreach (var gone in state.ActivityFolders().Except(top, StringComparer.OrdinalIgnoreCase).Where(g => !leaving.Any(k => SyncState.Under(g, k))).ToList())
                state.ForgetActivity(gone);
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
        SyncState.Saving? saving;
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
            // After a temporary save: the version the old file showed, used only by the replacement it was recorded for
            // and in time. Anything else uploads as what it is (a new file, or its own placeholder version): a conflict
            // copy when the server has something else, never an overwrite without proof of the version it replaces.
            // A step-aside alone (no replacement known) only delays the refresh; it never authorizes an overwrite.
            saving = state.Base(remote) is { Replacement: { } bound } b && DateTimeOffset.UtcNow - b.When < SaveWindow && bound == Key(id) ? b : null;
            var expected = saving?.Etag ?? info?.Etag;
            try { etag = await PutAsync(remote, file, expected, token); }
            catch (FilesApiException error) when (error.Status == 412) { etag = ""; }
            if (saving is not null && etag.Length > 0) state.ClearBase(remote, saving); // the save completed (only that record)
            if (etag.Length > 0) {
                var identity = SyncRules.Identity(etag, remote);
                if (info is null) Convert(handle, identity); else Update(handle, identity, MarkInSync);
                RecordActivity(path);
                return;
            }
        }
        await KeepConflictAsync(path, remote, info is not null, token);
        if (saving is not null) state.ClearBase(remote, saving); // the save completed as a conflict copy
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
    /// couldn't be changed (open, or busy) is recorded as a problem until a later pass settles it. Full: the listing was
    /// full. Settled: nothing was left for later (a filtered listing settles what it shows).</summary>
    private async Task<(bool Full, bool Settled)> RefreshAsync(string folder, CancellationToken token)
    {
        var path = SyncRules.ToLocal(root, folder);
        if (!Directory.Exists(path)) {
            // A delete or move recorded here isn't settled by the folder being missing here: only once the server lacks it too.
            // Still on the server under a folder never opened here (and not being filled): nothing here waits for it, since
            // Windows lists that folder afresh when it is opened.
            if (state.UnsettledAt(folder) != 0) {
                var parent = Path.GetDirectoryName(path)!;
                var present = new IOException($"\"{Path.GetFileName(path)}\" isn't here yet");
                var there = new IOException(present.Message); // proved on the server by its parent's full listing
                var outcome = await GoneAsync(path, true, present, token, there);
                var unopened = Directory.Exists(parent) && (File.GetAttributes(parent) & Dehydrated) != 0 && !filling.ContainsKey(parent);
                if (outcome == there && unopened) { } // settles: nothing here waits for it
                else if (outcome == present || outcome == there) { Touch(parent, 0); return (true, false); } // unproved, or on its way here
                else if (outcome is not null) throw outcome;
            }
            // Inside a moved folder: that folder's own check carries it.
            if (moves.Keys.Any(k => !k.Equals(folder, StringComparison.OrdinalIgnoreCase) && SyncState.Under(folder, k))) return (true, true);
            // Moved: its records follow once the same folder is seen at the target. Not seen (yet, or the probe failed):
            // records and hint are kept, and it is checked again.
            if (moves.ContainsKey(folder)) return (true, Moved(folder));
            // Gone, except folders inside it that moved out and are still to be seen at their target.
            state.Forget(folder, Leaving());
            return (true, true);
        }
        Moved(folder); // moved and seen at its target already, or there and back: the hints for it end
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
        // Settled: everything the listing has is represented here and every action below completed. Queued, blocked or
        // skipped work isn't settled; the folder is checked again.
        var settled = Representable(path, listing).Whole || !full;
        foreach (var (name, server, item, action) in SyncRules.Diff(listing.Entries, local)) {
            var child = Path.Combine(path, item?.Name ?? name);
            var remote = folder.Length == 0 ? name : folder + "/" + name;
            var retry = DateTime.UtcNow.AddMinutes(1);
            var was = problems.TryGetValue(child, out var problem) ? problem : ((string, DateTime)?)null;
            try {
                var done = true;
                switch (action) {
                    // A program is saving through a temporary name: its new file takes this name in a moment.
                    case SyncAction.CreatePlaceholder when state.Base(remote) is { } saving && DateTimeOffset.UtcNow - saving.When < SaveWindow: done = false; break;
                    // A folder move Windows hasn't been told of yet: it leaves here and arrives there in a moment.
                    case SyncAction.CreatePlaceholder when Arriving(remote): done = false; break;
                    case SyncAction.DeleteLocal when moves.ContainsKey(remote): done = false; break;
                    case SyncAction.CreatePlaceholder:
                        if (FailCreate?.Invoke(name) == true) throw new IOException("Create placeholder failed (test).");
                        state.ClearBase(remote); CloudFilesApi.Create(path, folder, server!); break;
                    // Spelling only: a file's version is compared on the next pass, so this one doesn't settle.
                    case SyncAction.RenameLocal: done = RenameLocal(child, Path.Combine(path, server!.Name), remote, folder.Length == 0 ? server.Name : folder + "/" + server.Name, item!) && (item!.Dir || item.Etag == server.Etag); break;
                    case SyncAction.ReplaceType: done = ReplaceType(child, path, folder, remote, item!, server!); break;
                    case SyncAction.Blocked:
                        blocked[child] = $"\"{name}\" is a {(server!.Dir ? "folder" : "file")} on the server but a changed {(item!.Dir ? "folder" : "file")} here, so it's kept here";
                        done = false; break;
                    case SyncAction.Ambiguous:
                        blocked[child] = $"the server has two items named \"{name}\" that differ only in capitals, so neither is shown here";
                        done = false; break;
                    case SyncAction.UpdatePlaceholder: done = ReplaceIfUnchanged(child, remote, item!.Etag, server!); break;
                    case SyncAction.DeleteLocal or SyncAction.ConflictCopy when !full: kept = true; break;
                    case SyncAction.DeleteLocal: done = DeleteLocal(child, remote, item!); break;
                    case SyncAction.ConflictCopy: await KeepConflictAsync(child, remote, placeholder: true, token); break;
                    case SyncAction.Upload: Touch(child, 0); done = false; break;
                    case SyncAction.None when item is { Placeholder: true, InSync: true, Dir: false } && NeedsAvailabilityChange(child): Touch(child, 0); break;
                    // Filled before (records lost or from an older run): compared from now on. One never opened stays as it is.
                    case SyncAction.None when item is { Placeholder: true, Dir: true } && !state.IsPopulated(remote) && (File.GetAttributes(child) & Dehydrated) == 0:
                        state.Populate(remote); Touch(child, 0); break;
                    case SyncAction.None when item is { Placeholder: true, Dir: true } && !state.IsPopulated(remote) && WantsOffline(child): Touch(child, 0); break;
                }
                settled &= done;
                // Settled here; an upload's own retry and a blocked name keep their own record.
                // A folder's own fill error stays until its fill completes; only the error seen before this action goes.
                BeforeClear?.Invoke(child);
                if (action is not (SyncAction.Upload or SyncAction.Blocked or SyncAction.Ambiguous) && was is { } old && !filling.ContainsKey(child))
                    problems.TryRemove(KeyValuePair.Create(child, old));
            } catch (Exception error) when (error is IOException or UnauthorizedAccessException) { // open, busy or refused: shown, and tried again on the next check
                settled = false;
                problems[child] = ($"\"{name}\" couldn't be updated from the server yet ({error.Message.TrimEnd('.')})", retry);
            }
        }
        if (kept) Notice($"Some items in \"{Path.GetFileName(path)}\" aren't shown to you on the server any more. They're kept on this PC.");
        // A problem about a name that is neither on the server nor here any more is over (only once it was listed in full).
        if (full)
            foreach (var item in problems.Where(item => Path.GetDirectoryName(item.Key) == path && !Path.Exists(item.Key) && !filling.ContainsKey(item.Key)
                && !listing.Entries.Any(e => e.Name.Equals(Path.GetFileName(item.Key), StringComparison.OrdinalIgnoreCase))).ToList())
                problems.TryRemove(item); // only the error read here: a newer one stays
        return (full, settled);
    }

    /// <summary>A folder move to here isn't seen yet: its name is left free for it.</summary>
    private bool Arriving(string remote) => moves.Values.Any(m => m.To.Equals(remote, StringComparison.OrdinalIgnoreCase));

    /// <summary>A folder under this one moved out and isn't seen at its target yet: its records wait for that check.</summary>
    private List<string> Leaving() => moves.Keys.ToList();

    /// <summary>The folder moved from here is seen at its target: the records of every hint for that folder and target
    /// (the earlier steps of the same move) follow it there, and those hints end. Each is consumed only as read, so a
    /// redirect or rollback meanwhile wins.</summary>
    private bool Moved(string folder)
    {
        if (!moves.TryGetValue(folder, out var moved) || !IsAt(moved.To, moved.Id)) return false;
        if (!moves.TryRemove(KeyValuePair.Create(folder, moved))) return false;
        var steps = moves.Where(h => h.Value.To.Equals(moved.To, StringComparison.OrdinalIgnoreCase) && h.Value.Id.Same(moved.Id)).ToList();
        foreach (var key in steps.Where(moves.TryRemove).Select(h => h.Key).Append(folder))
            if (!key.Equals(moved.To, StringComparison.OrdinalIgnoreCase)) state.Rename(key, moved.To);
        return true;
    }

    private bool IsAt(string remote, ObjectId id)
    {
        try { using var handle = OpenIn(SyncRules.ToLocal(root, remote)); return IdOf(handle).Same(id); }
        catch (IOException) { return false; }
    }

    /// <summary>A newer server version: the placeholder takes it (its old bytes are freed) only if nobody has it open and
    /// it still shows the version the listing was compared with. The bytes download again when next opened (or now, if kept).</summary>
    private bool ReplaceIfUnchanged(string path, string remote, string? etag, RemoteEntry server)
    {
        var restored = true;
        using (var handle = OpenIn(path, WriteData | WriteAttributes, ShareNone)) {
            if (IdOf(handle).IsDirectory || CloudFilesApi.Info(handle) is not { InSync: true } now || now.Etag != etag) return false; // changed meanwhile: the next pass decides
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
        return true;
    }

    /// <summary>Puts back a keep-on-this-device pin an update had to lift. Throws while it still can't (retried).</summary>
    private void RestorePin(string path, string remote)
    {
        if (!state.NeedsRepin(remote)) return;
        using (var handle = OpenIn(path, WriteAttributes)) SetPinState(handle, PinnedState, recurse: false);
        state.Repin(remote, false);
    }

    /// <summary>Compares every filled folder. True when all of them were checked without an error and nothing was left for later.</summary>
    internal async Task<bool> PollAsync(CancellationToken token)
    {
        bool clean = true, unfinished = false;
        if (!state.IsPopulated("") && (File.GetAttributes(root) & Dehydrated) == 0) state.Populate(""); // records lost: the root was filled before
        // Moved folders seen at their target, also ones never opened (no check of their own reaches them).
        await work.WaitAsync(token);
        try { foreach (var key in moves.Keys.Order(StringComparer.OrdinalIgnoreCase).ToList()) Moved(key); } finally { work.Release(); }
        // Filled folders, and the folders of a delete or move not yet seen settled here (kept over a restart).
        foreach (var folder in state.Populated().Union(state.Unsettled(), StringComparer.OrdinalIgnoreCase).ToList()) {
            var path = SyncRules.ToLocal(root, folder);
            clean &= await TrackedAsync(path, $"Checking \"{Path.GetFileName(path)}\"", async () => {
                await work.WaitAsync(token);
                var seen = state.UnsettledAt(folder); // before the check: a change after it isn't cleared by it
                try {
                    var (full, settled) = await RefreshAsync(folder, token);
                    if (full && settled) state.Settle(folder, seen);
                    unfinished |= !settled;
                } finally { work.Release(); }
            }, TimeSpan.FromMinutes(1)) is null;
        }
        state.ExpireBases(DateTimeOffset.UtcNow - SaveWindow); // a temporary save whose replacement never came
        if (clean) loginNeeded = false;
        return clean && !unfinished;
    }

    /// <summary>The server spells a name with other capitals: the item here takes that spelling (checked to be the same
    /// item afterwards). Its rename isn't sent back to the server.</summary>
    private bool RenameLocal(string from, string to, string remoteFrom, string remoteTo, LocalItem item)
    {
        own[from] = 0;
        try {
            BeforeChange?.Invoke(from);
            if (!item.Dir) {
                // Checked and renamed on one exclusive handle, so no edit can come in between. Windows marks a renamed
                // placeholder out of sync: it is marked in sync again only if, on this handle, it is still the in-sync
                // version compared. A changed file keeps its changes (uploaded), and this pass doesn't settle.
                using var file = OpenIn(from, Delete | ReadAttributes | WriteAttributes, ShareNone);
                if (IdOf(file).IsDirectory) return false; // replaced meanwhile: the next pass decides
                var clean = CloudFilesApi.Info(file) is { InSync: true } now && now.Etag == item.Etag;
                RenameTo(file, to);
                if (clean) Update(file, SyncRules.Identity(item.Etag, remoteTo), MarkInSync);
                else Touch(to, 0);
                return clean;
            }
            ObjectId before;
            using (var handle = OpenIn(from)) before = IdOf(handle);
            if (!before.IsDirectory) return false;
            Directory.Move(from, to);
            using (var handle = OpenIn(to)) if (!IdOf(handle).Same(before)) throw new IOException($"\"{Path.GetFileName(to)}\" changed while it was renamed.");
            state.Rename(remoteFrom, remoteTo);
            return true;
        } finally { own.TryRemove(from, out _); }
    }

    /// <summary>The server item became the other type and the one here is unchanged: it goes (through the same checks as a
    /// delete) and the server's is shown. A folder with changes in it stays, and is reported.</summary>
    private bool ReplaceType(string child, string path, string folder, string remote, LocalItem item, RemoteEntry server)
    {
        if (item.Dir) {
            if (ChangedHere(child)) { blocked[child] = $"\"{item.Name}\" is a file on the server but a changed folder here, so it's kept here"; return false; }
            if (!DeleteTree(child)) throw new IOException("something in it is open");
            state.Forget(remote, Leaving());
        }
        else if (!DeleteIfUnchanged(child, dir: false, item.Etag)) throw new IOException("it is open or changed");
        CloudFilesApi.Create(path, folder, server);
        return true;
    }

    /// <summary>Fills a kept-offline folder Windows never asked for, deciding what it shows like a first open
    /// (<see cref="Representable"/>). It is marked filled only when that is everything and each one is here: created now,
    /// or this root's placeholder of that type already (a local item under the name is checked as a local change).</summary>
    private async Task FillAsync(string path, string remote, CancellationToken token)
    {
        var seen = Pending(path);
        var (entries, whole) = Representable(path, await api.ListAsync(remote, token));
        var failed = 0;
        var collided = false;
        using (Hold(path, anchor!)) {
            foreach (var entry in entries) {
                var local = Path.Combine(path, entry.Name);
                if (!Path.Exists(local) && Arriving(remote.Length == 0 ? entry.Name : remote + "/" + entry.Name)) { collided = true; continue; } // filled once it arrived
                try {
                    if (FailCreate?.Invoke(entry.Name) == true) throw new IOException("Create placeholder failed (test).");
                    if (!Path.Exists(local)) CloudFilesApi.Create(path, remote, entry);
                }
                catch (IOException) when (Path.Exists(local)) { } // made meanwhile: checked below
                catch (IOException) { failed++; continue; }
                if (!Shows(local, entry)) { Touch(local, 0); whole = false; collided = true; } // another item under the name: a local change, kept
            }
            if (failed > 0 || collided) { filling[path] = Interlocked.Increment(ref fillMarks); Touch(path, 5); } // filled again once that is settled
            if (failed > 0) throw new IOException($"{failed} item{(failed == 1 ? "" : "s")} in it couldn't be shown yet"); // retried
            if (collided || !Retire(path, seen)) return; // newer failed work stays queued, with its error
            if (whole) MarkFull(path, remote); // a filtered folder still isn't marked filled
        }
        if (whole) state.Populate(remote);
    }

    /// <summary>The fill intent and the error a view started under, to retire once that view is complete.</summary>
    private (long Mark, (string, DateTime)? Problem) Pending(string path) =>
        (filling.GetValueOrDefault(path), problems.TryGetValue(path, out var problem) ? problem : null);

    /// <summary>Retires what <see cref="Pending"/> saw, only if nothing newer replaced it. False: newer work is queued.</summary>
    private bool Retire(string path, (long Mark, (string, DateTime)? Problem) seen)
    {
        if (seen.Mark == 0 ? filling.ContainsKey(path) : !filling.TryRemove(KeyValuePair.Create(path, seen.Mark))) return false;
        if (seen.Problem is { } problem) problems.TryRemove(KeyValuePair.Create(path, problem));
        return true;
    }

    /// <summary>Removed on the server: a file goes if it is unchanged and nobody has it open; a folder goes only if nothing
    /// in it changed here (otherwise it is created on the server again, with the local changes). Nothing goes if it isn't
    /// the type it was when compared.</summary>
    private bool DeleteLocal(string path, string remote, LocalItem item)
    {
        if (!item.Dir) {
            if (!DeleteIfUnchanged(path, dir: false, item.Etag)) throw new IOException("it is open or changed");
            state.Forget(remote, Leaving());
            return true;
        }
        if (ChangedHere(path)) { // created on the server again, with the local changes
            foreach (var child in Directory.EnumerateFileSystemEntries(path)) Touch(child, 0);
            Touch(path, 0);
            return false;
        }
        if (!DeleteTree(path)) throw new IOException("something in it is open");
        state.Forget(remote, Leaving());
        return true;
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
            StopFailed("Ledge Top Files is still finishing a download or change, so it hasn't stopped yet. Quit again in a moment.");
            return;
        }
        try { connection?.Dispose(); }
        catch (IOException error) {
            StopFailed("Ledge Top Files couldn't disconnect its folder cleanly: " + error.Message + " Quit again; if it keeps happening, restart Windows.");
            return;
        }
        stopFailure = null;
        try { Save(); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { Notice("Ledge Top Files couldn't save its records: " + error.Message); }
        anchor?.Dispose();
        Stopped = true;
    }

    private void StopFailed(string text) { stopFailure = text; ShowState(); }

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
    internal void Forget(string path, IReadOnlyCollection<string>? keep = null)
    {
        bool Goes(string f) => Under(f, path) && keep?.Any(k => !k.Equals(path, StringComparison.OrdinalIgnoreCase) && Under(f, k)) != true;
        lock (sync) {
            populated.RemoveWhere(Goes);
            foreach (var key in activity.Keys.Where(Goes).ToList()) activity.Remove(key);
        }
    }

    internal void Rename(string from, string to)
    {
        lock (sync) {
            var moved = populated.Where(f => Under(f, from)).ToList();
            populated.ExceptWith(moved);
            populated.UnionWith(moved.Select(f => to + f[from.Length..]));
            foreach (var key in activity.Keys.Where(f => Under(f, from)).ToList()) {
                var when = activity[key]; activity.Remove(key);
                var at = to + key[from.Length..];
                if (!activity.TryGetValue(at, out var there) || there < when) activity[at] = when; // the newest use wins
            }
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
    internal sealed record Saving(string Etag, DateTimeOffset When, string? Replacement = null);
    internal void SetBase(string remote, string etag, DateTimeOffset when, string? replacement = null) { lock (sync) bases[remote] = new(etag, when, replacement); }
    /// <summary>Drops save bases whose replacement never came.</summary>
    internal void ExpireBases(DateTimeOffset before) { lock (sync) foreach (var key in bases.Where(b => b.Value.When < before).Select(b => b.Key).ToList()) bases.Remove(key); }
    internal Saving? Base(string remote) { lock (sync) return bases.GetValueOrDefault(remote); }
    internal void ClearBase(string remote) { lock (sync) bases.Remove(remote); }
    /// <summary>Drops the base only if it is still <paramref name="used"/>, not a newer one recorded meanwhile.</summary>
    internal void ClearBase(string remote, Saving used) { lock (sync) if (bases.GetValueOrDefault(remote) == used) bases.Remove(remote); }
    internal void Release(string folder, bool on) { lock (sync) { if (on) releasing.Add(folder); else releasing.Remove(folder); } }
    internal List<string> Releasing() { lock (sync) return releasing.ToList(); }
    private HashSet<string> repin = new(StringComparer.OrdinalIgnoreCase);
    private Dictionary<string, long> unsettled = new(StringComparer.OrdinalIgnoreCase);
    private long mutations;
    /// <summary>A keep-on-this-device pin an update lifted and still has to put back.</summary>
    internal void Repin(string remote, bool on) { lock (sync) { if (on) repin.Add(remote); else repin.Remove(remote); } }
    internal bool NeedsRepin(string remote) { lock (sync) return repin.Contains(remote); }
    internal List<string> Repins() { lock (sync) return repin.ToList(); }
    /// <summary>A folder a delete or move changed on the server: checked until a check that began after its latest change
    /// finds it matching. Each change gets a new number, so a check that began earlier can't clear a later one.</summary>
    internal void Unsettle(string folder) { lock (sync) unsettled[folder] = ++mutations; }
    /// <summary>The folder's latest change number (0: settled).</summary>
    internal long UnsettledAt(string folder) { lock (sync) return unsettled.GetValueOrDefault(folder); }
    /// <summary>Settled by a check that began at change <paramref name="seen"/>: cleared only if nothing changed since.</summary>
    internal void Settle(string folder, long seen) { lock (sync) if (seen != 0 && unsettled.GetValueOrDefault(folder) == seen) unsettled.Remove(folder); }
    internal List<string> Unsettled() { lock (sync) return unsettled.Keys.ToList(); }
    internal DateTimeOffset LastExpiry { get { lock (sync) return lastExpiry; } set { lock (sync) lastExpiry = value; } }
    private DateTimeOffset lastExpiry;
    internal void Touch(string folder, DateTimeOffset when) { lock (sync) activity[folder] = when; }
    internal DateTimeOffset? LastActivity(string folder) { lock (sync) return activity.TryGetValue(folder, out var when) ? when : null; }
    internal void ForgetActivity(string folder) { lock (sync) activity.Remove(folder); }
    internal List<string> ActivityFolders() { lock (sync) return activity.Keys.ToList(); }

    private sealed record Document(string? Binding, List<string> Populated, Dictionary<string, DateTimeOffset>? Activity, DateTimeOffset LastExpiry,
        Dictionary<string, Saving>? Bases = null, List<string>? Releasing = null, List<string>? Repin = null, Dictionary<string, long>? Unsettled = null);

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
            if (document.Unsettled is { } unsettled) { state.unsettled = new(unsettled, StringComparer.OrdinalIgnoreCase); state.mutations = unsettled.Values.DefaultIfEmpty().Max(); }
        } catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException) { }
        return state;
    }

    /// <summary>One save at a time, each from one snapshot; a failure throws (the caller reports it and tries again).</summary>
    internal void Save(string path)
    {
        lock (saving) {
            byte[] bytes;
            lock (sync) bytes = JsonSerializer.SerializeToUtf8Bytes(new Document(binding, Populated(), new(activity), lastExpiry, new(bases), releasing.ToList(), repin.ToList(), new(unsettled)));
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            var temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try { File.WriteAllBytes(temporary, bytes); File.Move(temporary, path, overwrite: true); }
            catch { File.Delete(temporary); throw; }
        }
    }
}
