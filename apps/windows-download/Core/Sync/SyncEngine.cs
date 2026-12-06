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
    private long fetchIds;
    private readonly ConcurrentDictionary<Task, byte> running = new();
    private readonly SyncState state;
    private readonly string user;
    private readonly int offlineIdleDays;
    private readonly ConcurrentDictionary<string, byte> hydrating = new(StringComparer.OrdinalIgnoreCase);
    // Local paths waiting to be checked, with when; local changes this client is making itself (callbacks skip the server).
    private readonly ConcurrentDictionary<string, DateTime> due = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, byte> own = new(StringComparer.OrdinalIgnoreCase);
    private readonly SemaphoreSlim work = new(1, 1);
    private Anchor? anchor;
    private Connection? connection;
    private FileSystemWatcher? watcher;
    private Task? loop;
    private bool disposed;
    /// <summary>Test harness only: the background loop waits, so a test drives each pass itself.</summary>
    internal volatile bool HoldBackground;
    /// <summary>Test harness only: local paths this client is changing itself.</summary>
    internal ConcurrentDictionary<string, byte> Own => own;
    /// <summary>Test harness only: runs just before a local item is uploaded, so a test can swap it meanwhile.</summary>
    internal Action<string>? BeforeChange;

    private sealed record Fetch(long Transfer, long Start, long End, CancellationTokenSource Cancel);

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
            (CallbackType.CancelFetchData, Guard(OnCancelFetchData)), (CallbackType.NotifyDelete, Guard(OnNotifyDelete)),
            (CallbackType.NotifyRename, Guard(OnNotifyRename)),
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
            foreach (var path in due.Where(item => item.Value <= now).Select(item => item.Key).ToList()) {
                if (due.TryGetValue(path, out var when) && when <= now) due.TryRemove(path, out _);
                await Safely(() => ReconcileAsync(path, token), "A change");
            }
            if (now >= poll) {
                poll = now.AddSeconds(60);
                await Safely(() => PublishPendingAsync(token), "Uploading conflict copies");
                if (await Safely(() => PollAsync(token), "Checking for changes")) status("Up to date", false);
                if (DateTimeOffset.UtcNow - state.LastExpiry >= TimeSpan.FromDays(1)) await Safely(() => ExpireAsync(token), "Releasing idle folders");
                Save();
            }
        }
    }

    private async Task<bool> Safely(Func<Task> action, string what)
    {
        try { await action(); return true; }
        catch (Exception error) { Report(error, what); return false; }
    }

    // No managed exception may cross back into cldapi.
    private static Callback Guard(Action<nint, nint> handler) => (info, parameters) => { try { handler(info, parameters); } catch { } };

    /// <summary>Callback work runs off the callback thread; shutdown waits for all of it before disconnecting.</summary>
    private void Track(Func<Task> action)
    {
        var task = Task.Run(action);
        running[task] = 0;
        task.ContinueWith(done => running.TryRemove(done, out _), TaskScheduler.Default);
    }

    private void Report(Exception error, string what)
    {
        if (error is AccountChangedException)
            status("You're signed in as a different person than this folder belongs to. Syncing has stopped so the two accounts' files don't mix. Quit Ledge Top Files and sign in as the right person.", false);
        else if (error is LinkRefusedException) status(error.Message, false);
        else if (error is LoginRequiredException) status("Sign in to keep your files in sync", true);
        else if (error is HttpRequestException) status("Can't reach Ledge Top. Files you open will download when it's back.", false);
        else if (error is not OperationCanceledException) status($"{what} didn't work. It will be tried again.", false);
    }

    private void Acked(int result, string what)
    {
        if (result < 0) Report(new IOException($"{what} wasn't confirmed to Windows (0x{result:X8})."), what);
    }

    private static int StatusFor(Exception error, bool cancelled = false) =>
        cancelled || error is OperationCanceledException ? Canceled
        : error is HttpRequestException ? NetworkUnavailable
        : error is FilesApiException { Status: 403 } or AccountChangedException or LinkRefusedException ? AccessDenied : Unsuccessful;

    private string Remote(string path) => SyncRules.ToRemote(root, path) ?? throw new LinkRefusedException(path);

    private void OnFetchPlaceholders(nint info, nint parameters)
    {
        var callback = CallbackInfo.Read(info);
        Track(async () => {
            var transferred = false;
            try {
                var folder = Remote(callback.Path);
                using (OpenIn(callback.Path)) { } // the folder really is inside the root
                // A 404 (gone, or not shared with this account: files-sync answers both alike) is refused, never shown as empty.
                IReadOnlyList<RemoteEntry> entries = (await api.ListAsync(folder, stop.Token)).Entries;
                var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                // Items already on disk (kept from an earlier connection, or made here) are not sent again: Windows rejects them and asks again.
                entries = entries.Where(e => !SyncRules.IsJunk(e.Name) && SyncRules.IsWindowsName(e.Name) && names.Add(e.Name)
                    && !Path.Exists(Path.Combine(callback.Path, e.Name))).ToList();
                TransferPlaceholders(callback, folder, entries);
                transferred = true;
                MarkFull(callback.Path, folder);
                state.Populate(folder);
                Save();
            } catch (Exception error) {
                if (!transferred) Acked(RefusePlaceholders(callback, StatusFor(error)), "Opening a folder");
                Report(error, "Opening a folder");
            }
        });
    }

    private void OnFetchData(nint info, nint parameters)
    {
        var callback = CallbackInfo.Read(info);
        long offset = Marshal.ReadInt64(parameters, 16), length = Marshal.ReadInt64(parameters, 24);
        if (length < 0) length = callback.FileSize - offset;
        // Transfers must start on a 4 KiB boundary and end on one or at the end of the file.
        var start = offset & ~4095L;
        var end = Math.Min(callback.FileSize, (offset + length + 4095) & ~4095L);
        var cancel = CancellationTokenSource.CreateLinkedTokenSource(stop.Token);
        var id = Interlocked.Increment(ref fetchIds);
        fetches[id] = new(callback.Transfer, start, end, cancel);
        Track(async () => {
            try {
                var etag = SyncRules.EtagOf(callback.Identity) ?? throw new IOException("The placeholder has no server version.");
                await using var body = await api.ReadRangeAsync(Remote(callback.Path), etag, start, end - start, cancel.Token);
                var buffer = GC.AllocateArray<byte>(1 << 20, pinned: true);
                var address = Marshal.UnsafeAddrOfPinnedArrayElement(buffer, 0);
                for (var at = start; at < end;) {
                    var count = (int)Math.Min(buffer.Length, end - at);
                    await body.ReadExactlyAsync(buffer.AsMemory(0, count), cancel.Token);
                    Check(TransferData(callback, Ok, address, at, count), "Download");
                    at += count;
                }
                OnDownloaded(callback.Path);
            } catch (Exception error) {
                Acked(TransferData(callback, StatusFor(error, cancel.IsCancellationRequested), 0, offset, length), "A download");
                if (error is FilesApiException { Status: 412 }) status("A file changed on the server while it downloaded. Open it again.", false);
                else Report(error, "A download");
            } finally {
                fetches.TryRemove(id, out _);
                cancel.Dispose();
            }
        });
    }

    /// <summary>Windows gave up on (part of) a download: stop each running fetch of that transfer whose range overlaps.</summary>
    private void OnCancelFetchData(nint info, nint parameters)
    {
        var callback = CallbackInfo.Read(info);
        long offset = Marshal.ReadInt64(parameters, 16), length = Marshal.ReadInt64(parameters, 24);
        foreach (var fetch in fetches.Values) {
            if (fetch.Transfer != callback.Transfer || (length > 0 && (fetch.End <= offset || offset + length <= fetch.Start))) continue;
            try { fetch.Cancel.Cancel(); } catch (ObjectDisposedException) { }
        }
    }

    private void OnNotifyDelete(nint info, nint parameters)
    {
        var callback = CallbackInfo.Read(info);
        var folder = (Marshal.ReadInt32(parameters, 8) & 1) != 0; // CF_CALLBACK_DELETE_FLAG_IS_DIRECTORY
        if (IsOwn(callback.Path)) { Acked(AckDelete(callback, Ok), "A delete"); return; }
        Track(async () => {
            var result = await RemoveRemoteAsync(callback.Path, folder, SyncRules.EtagOf(callback.Identity));
            Acked(AckDelete(callback, result), "A delete");
        });
    }

    private void OnNotifyRename(nint info, nint parameters)
    {
        var callback = CallbackInfo.Read(info);
        var folder = (Marshal.ReadInt32(parameters, 8) & 1) != 0; // CF_CALLBACK_RENAME_FLAG_IS_DIRECTORY
        var target = CallbackInfo.VolumePath(info, Marshal.ReadIntPtr(parameters, 16));
        if (IsOwn(callback.Path)) { Acked(AckRename(callback, Ok), "A rename"); return; }
        Track(async () => {
            var etag = SyncRules.EtagOf(callback.Identity);
            var to = SyncRules.ToRemote(root, target);
            // Out of the folder (the Recycle Bin, another drive) is a delete on the server.
            var result = to is null ? await RemoveRemoteAsync(callback.Path, folder, etag) : await MoveRemoteAsync(callback.Path, target, to, folder, etag);
            Acked(AckRename(callback, result), "A rename");
            if (result == Ok && to is not null) {
                state.Rename(Remote(callback.Path), to);
                Touch(target); // a renamed file with local edits still has to upload
            }
        });
    }

    /// <summary>Server delete for a local delete. A file must send the version it shows (If-Match); a folder sends none
    /// (it goes with everything in it). 403 granted-folder and other refusals leave the item where it was.</summary>
    private async Task<int> RemoveRemoteAsync(string path, bool folder, string? etag)
    {
        try {
            var remote = Remote(path);
            if (remote.Length == 0 || (!folder && etag is null)) return AccessDenied;
            await api.DeleteAsync(remote, folder ? null : etag, stop.Token);
            state.Forget(remote);
            return Ok;
        } catch (Exception error) {
            if (error is FilesApiException { Status: 404 } && await GoneAsync(path)) {
                state.Forget(Remote(path));
                return Ok; // already gone: the parent's full listing doesn't have it
            }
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
        } catch (Exception error) when (error is FilesApiException or HttpRequestException) { return false; }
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
        if (error is FilesApiException { Status: 403 }) status($"\"{name}\" is a shared folder and can't be {verb} here.", false);
        else if (error is FilesApiException { Status: 404 }) status($"\"{name}\" isn't available to you on the server, so it wasn't {verb} there.", false);
        else if (error is FilesApiException { Status: 412 }) {
            status($"\"{name}\" changed on the server, so it wasn't {verb}. It has been refreshed.", false);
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
            if (folder && state.IsPopulated(remote)) await RefreshAsync(remote, token); // filled already: compare now
            if (remote.Length == 0) return;
            if (folder) {
                if (info is null) await AdoptFolderAsync(path, remote, token);
                else if (WantsOffline(path)) foreach (var child in Directory.EnumerateFileSystemEntries(path)) Touch(child, 0); // fills it, then each item
            }
            else if (info is null || !info.InSync) await UploadAsync(path, remote, token); // decided again on its own handle
            else KeepAvailability(path);
        } catch (FileNotFoundException) { } catch (DirectoryNotFoundException) { }
        catch (LinkRefusedException error) { status(error.Message, false); } // a refusal, not a failure to retry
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
        if (!here && WantsOffline(path) && hydrating.TryAdd(path, 0)) {
            Track(() => {
                try { using var handle = OpenIn(path, ReadData); Hydrate(handle); } catch (IOException) { Touch(path, 60); }
                finally { hydrating.TryRemove(path, out _); }
                return Task.CompletedTask;
            });
        }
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
    private async Task ExpireAsync(CancellationToken token)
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
                using (var handle = OpenIn(path, WriteAttributes)) SetPinState(handle, 0 /* UNSPECIFIED */, recurse: true);
                foreach (var file in FilesUnder(path)) {
                    try { if ((File.GetAttributes(file) & Dehydrated) == 0) FreeIfUnchanged(file); }
                    catch (IOException) { } // open right now: stays until the next day
                }
                state.ForgetActivity(folder);
                status($"\"{Path.GetFileName(path)}\" wasn't used for {offlineIdleDays} days, so it's no longer kept on this PC.", false);
            }
            foreach (var gone in state.ActivityFolders().Except(top, StringComparer.OrdinalIgnoreCase).ToList()) state.ForgetActivity(gone);
            state.LastExpiry = now;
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
            if (IsControl(id)) { status($"\"{name}\" is one of Ledge Top Files' own control files, so it isn't synced.", false); return; }
            if (info is null && id.Links > 1) { status($"\"{name}\" also has another name on this PC (a hard link), so it isn't synced.", false); return; }
            if (PendingConflictNames(pendingFolder).Contains(remote)) return; // a kept conflict copy: uploaded from its pending bytes
            using var file = new FileStream(handle, FileAccess.ReadWrite, 1);
            string etag;
            try { etag = await PutAsync(remote, file, info?.Etag, token); }
            catch (FilesApiException error) when (error.Status == 412) { etag = ""; }
            if (etag.Length > 0) {
                var identity = SyncRules.Identity(etag, remote);
                if (info is null) Convert(handle, identity); else Update(handle, identity, MarkInSync);
                RecordActivity(path);
                status("Up to date", false);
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
                status($"\"{name}\" was changed by someone else too. Your version is kept as \"{Path.GetFileName(copy)}\" and will be uploaded when the server takes it.", false);
                return;
            }
            status($"\"{name}\" was changed by someone else too. Your version is kept as \"{Path.GetFileName(copy)}\".", false);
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
        foreach (var (id, record) in PendingRecords(pendingFolder)) {
            if (record.Binding != binding) {
                status($"Conflict copies from another Ledge Top account are kept in {pendingFolder}. Nothing was uploaded.", false);
                continue;
            }
            if (record.Conflict is null) {
                status($"A conflict copy couldn't be made, so its bytes are kept in {pendingFolder}.", false);
                continue;
            }
            await work.WaitAsync(token);
            var marked = new ConcurrentBag<string>();
            try {
                await PublishAsync(api, anchor!, pendingFolder, id, (file, identity) => Convert(file.SafeFileHandle, identity),
                    mine => { own[mine] = 0; marked.Add(mine); }, token);
            } catch (Exception error) when (error is not OperationCanceledException) {
                status($"A conflict copy (\"{Path.GetFileName(record.Conflict)}\") is still waiting to upload. It's kept on this PC.", false);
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
        await using var body = await api.ReadRangeAsync(remote, etag, 0, record.Length, token);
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

    /// <summary>Compares one locally filled folder with the server and applies what changed on either side.</summary>
    private async Task RefreshAsync(string folder, CancellationToken token)
    {
        var path = SyncRules.ToLocal(root, folder);
        if (!Directory.Exists(path)) { state.Forget(folder); return; }
        RemoteListing listing;
        try { listing = await api.ListAsync(folder, token); }
        catch (FilesApiException error) when (error.Status == 404) { return; } // removed or hidden: its parent's refresh decides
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
        foreach (var (name, server, item, action) in SyncRules.Diff(listing.Entries, local)) {
            var child = Path.Combine(path, item?.Name ?? name);
            var remote = folder.Length == 0 ? name : folder + "/" + name;
            try {
                switch (action) {
                    case SyncAction.CreatePlaceholder: CloudFilesApi.Create(path, folder, server!); break;
                    case SyncAction.UpdatePlaceholder: ReplaceIfUnchanged(child, remote, item!.Etag, server!); break;
                    case SyncAction.DeleteLocal or SyncAction.ConflictCopy when !full: kept = true; break;
                    case SyncAction.DeleteLocal: DeleteLocal(child, remote, item!); break;
                    case SyncAction.ConflictCopy: await KeepConflictAsync(child, remote, placeholder: true, token); break;
                    case SyncAction.Upload: Touch(child, 0); break;
                    case SyncAction.None when item is { Placeholder: true, InSync: true, Dir: false } && NeedsAvailabilityChange(child): Touch(child, 0); break;
                    case SyncAction.None when item is { Placeholder: true, Dir: true } && !state.IsPopulated(remote) && WantsOffline(child): Touch(child, 0); break;
                }
            } catch (IOException) { } // in use: the next refresh tries again
        }
        if (kept) status($"Some items in \"{Path.GetFileName(path)}\" aren't shown to you on the server any more. They're kept on this PC.", false);
    }

    /// <summary>A newer server version: the placeholder takes it (its old bytes are freed) only if nobody has it open and
    /// it still shows the version the listing was compared with. The bytes download again when next opened (or now, if kept).</summary>
    private void ReplaceIfUnchanged(string path, string remote, string? etag, RemoteEntry server)
    {
        using (var handle = OpenIn(path, WriteData | WriteAttributes, ShareNone)) {
            if (IdOf(handle).IsDirectory || CloudFilesApi.Info(handle) is not { InSync: true } now || now.Etag != etag) return; // changed meanwhile: the next pass decides
            Update(handle, SyncRules.Identity(server.Etag, remote), VerifyInSync | MarkInSync | Dehydrate, server);
        }
        Touch(path, 0);
    }

    private async Task PollAsync(CancellationToken token)
    {
        foreach (var folder in state.Populated()) {
            await work.WaitAsync(token);
            try { await RefreshAsync(folder, token); } finally { work.Release(); }
        }
    }

    /// <summary>Removed on the server: a file goes if it is unchanged and nobody has it open; a folder goes only if nothing
    /// in it changed here (otherwise it is created on the server again, with the local changes). Nothing goes if it isn't
    /// the type it was when compared.</summary>
    private void DeleteLocal(string path, string remote, LocalItem item)
    {
        if (!item.Dir) {
            if (DeleteIfUnchanged(path, dir: false, item.Etag)) state.Forget(remote);
            return;
        }
        if (ChangedHere(path)) {
            foreach (var child in Directory.EnumerateFileSystemEntries(path)) Touch(child, 0);
            Touch(path, 0);
            return;
        }
        if (DeleteTree(path)) state.Forget(remote);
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

    private void Save()
    {
        try { state.Save(statePath); } catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }

    /// <summary>Stops: no new work, every running callback answered, then the disconnect (whose result is checked).</summary>
    public void Dispose()
    {
        if (disposed) return;
        disposed = true;
        stop.Cancel();
        watcher?.Dispose();
        try { loop?.Wait(TimeSpan.FromSeconds(10)); } catch (AggregateException) { }
        Drain(TimeSpan.FromSeconds(30));
        try { connection?.Dispose(); }
        catch (IOException error) { status("Ledge Top Files couldn't disconnect its folder cleanly: " + error.Message, false); }
        Drain(TimeSpan.FromSeconds(5)); // work Windows started just before the disconnect
        Save();
        anchor?.Dispose();
    }

    /// <summary>Waits for running callback work. True when none is left.</summary>
    internal bool Drain(TimeSpan limit)
    {
        try { return Task.WaitAll(running.Keys.ToArray(), limit); }
        catch (AggregateException) { return running.IsEmpty; }
    }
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
            foreach (var key in activity.Keys.Where(f => Under(f, from)).ToList()) { activity[to + key[from.Length..]] = activity[key]; activity.Remove(key); }
        }
    }

    internal static bool Under(string path, string folder) =>
        folder.Length == 0 || path.Equals(folder, StringComparison.OrdinalIgnoreCase) || path.StartsWith(folder + "/", StringComparison.OrdinalIgnoreCase);
    internal List<string> Populated() { lock (sync) return populated.Order(StringComparer.OrdinalIgnoreCase).ToList(); }

    private Dictionary<string, DateTimeOffset> activity = new(StringComparer.OrdinalIgnoreCase);
    internal DateTimeOffset LastExpiry { get { lock (sync) return lastExpiry; } set { lock (sync) lastExpiry = value; } }
    private DateTimeOffset lastExpiry;
    internal void Touch(string folder, DateTimeOffset when) { lock (sync) activity[folder] = when; }
    internal DateTimeOffset? LastActivity(string folder) { lock (sync) return activity.TryGetValue(folder, out var when) ? when : null; }
    internal void ForgetActivity(string folder) { lock (sync) activity.Remove(folder); }
    internal List<string> ActivityFolders() { lock (sync) return activity.Keys.ToList(); }

    private sealed record Document(string? Binding, List<string> Populated, Dictionary<string, DateTimeOffset>? Activity, DateTimeOffset LastExpiry);

    internal static SyncState Load(string path, string binding)
    {
        var state = new SyncState { binding = binding };
        try {
            var document = JsonSerializer.Deserialize<Document>(File.ReadAllBytes(path));
            if (document?.Binding != binding) return state;
            if (document.Populated is { } folders) state.populated = new(folders, StringComparer.OrdinalIgnoreCase);
            if (document.Activity is { } activity) state.activity = new(activity, StringComparer.OrdinalIgnoreCase);
            state.lastExpiry = document.LastExpiry;
        } catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException) { }
        return state;
    }

    internal void Save(string path)
    {
        byte[] bytes;
        lock (sync) bytes = JsonSerializer.SerializeToUtf8Bytes(new Document(binding, Populated(), new(activity), lastExpiry));
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp"; // each save its own, so two saves never share one
        File.WriteAllBytes(temporary, bytes);
        File.Move(temporary, path, overwrite: true);
    }
}
