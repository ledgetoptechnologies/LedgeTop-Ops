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
    private readonly string root, statePath, pendingFolder;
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
    private string rootFinal = "";
    private Connection? connection;
    private FileSystemWatcher? watcher;
    private Task? loop;
    private bool disposed;
    /// <summary>Test harness only: the background loop waits, so a test drives each pass itself.</summary>
    internal volatile bool HoldBackground;
    /// <summary>Test harness only: local paths this client is changing itself.</summary>
    internal ConcurrentDictionary<string, byte> Own => own;

    private sealed record Fetch(long Transfer, long Start, long End, CancellationTokenSource Cancel);

    /// <param name="binding">The server origin and account this root belongs to; state saved for another binding is ignored.</param>
    /// <param name="user">The signed-in person's name, used in conflict copy names.</param>
    /// <param name="status">A short line for the tray, and whether the person has to sign in again.</param>
    /// <param name="offlineIdleDays">A kept-offline folder with no activity for this many days is released.</param>
    public SyncEngine(FilesApi api, string root, string statePath, string binding, string user, int offlineIdleDays, Action<string, bool> status)
    {
        this.api = api; this.root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(root));
        this.statePath = Path.GetFullPath(statePath); this.user = user; this.status = status;
        this.offlineIdleDays = offlineIdleDays;
        // Control files live outside the synced folder and never behind a link.
        var control = Path.GetDirectoryName(this.statePath)!;
        if (SyncRules.ToRemote(this.root, control) is not null) throw new IOException("The sync state can't be inside the synced folder.");
        Directory.CreateDirectory(control);
        if (LinkOnPath(this.statePath)) throw new LinkRefusedException(this.statePath);
        pendingFolder = Path.Combine(control, "pending");
        state = SyncState.Load(this.statePath, binding);
    }

    public void Start()
    {
        rootFinal = RootFinalPath(root);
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
        if (Directory.Exists(pendingFolder) && Directory.EnumerateFiles(pendingFolder).Any())
            status($"Some conflict copies weren't confirmed by the server. Their bytes are kept in {pendingFolder}.", false);
        loop = Task.Run(() => RunAsync(stop.Token));
    }

    /// <summary>Checks a local path once nothing has touched it for <paramref name="seconds"/>.</summary>
    private void Touch(string path, double seconds = 2) => due[path] = DateTime.UtcNow.AddSeconds(seconds);

    private bool IsOwn(string path) =>
        own.Keys.Any(mine => path.Equals(mine, StringComparison.OrdinalIgnoreCase) || path.StartsWith(mine + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase));

    private SafeFileHandle OpenIn(string path, uint access = ReadAttributes, uint share = ShareAll) => Open(path, rootFinal, access, share);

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
                IReadOnlyList<RemoteEntry> entries;
                try { entries = (await api.ListAsync(folder, stop.Token)).Entries; }
                catch (FilesApiException error) when (error.Status == 404) { entries = []; } // gone or no longer shared: show it empty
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
        } catch (FilesApiException error) when (error.Status == 404) {
            return Ok; // already gone (or hidden from this account: files-sync answers both the same way)
        } catch (Exception error) {
            return Refused(error, path, "deleted");
        }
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
            using (var handle = OpenIn(path)) info = CloudFilesApi.Info(handle);
            var folder = Directory.Exists(path);
            if (folder && state.IsPopulated(remote)) await RefreshAsync(remote, token); // filled already: compare now
            if (remote.Length == 0) return;
            if (folder) {
                if (info is null) await AdoptFolderAsync(path, remote, token);
                else if (WantsOffline(path)) foreach (var child in Directory.EnumerateFileSystemEntries(path)) Touch(child, 0); // fills it, then each item
            }
            else if (info is null || !info.InSync) await UploadAsync(path, remote, info, token);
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
    private bool FreeIfUnchanged(string path) => FreeIfUnchanged(path, rootFinal);

    private static bool FreeIfUnchanged(string path, string rootFinal)
    {
        using var handle = Open(path, rootFinal, WriteData | WriteAttributes, ShareNone);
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
    private static IEnumerable<string> FilesUnder(string folder, string rootFinal)
    {
        foreach (var item in Directory.EnumerateFileSystemEntries(folder)) {
            bool directory;
            try { using (Open(item, rootFinal)) directory = Directory.Exists(item); }
            catch (IOException) { continue; }
            if (!directory) yield return item;
            else foreach (var file in FilesUnder(item, rootFinal)) yield return file;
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
                foreach (var file in FilesUnder(path, rootFinal)) {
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

    private async Task UploadAsync(string path, string remote, PlaceholderInfo? info, CancellationToken token)
    {
        SafeFileHandle handle;
        // Read+write with only readers allowed: fails while anyone still has it open for writing, and blocks writers during the upload.
        try { handle = OpenIn(path, ReadData | WriteData | WriteAttributes, ShareRead); }
        catch (IOException error) when (error is not (LinkRefusedException or FileNotFoundException or DirectoryNotFoundException)) {
            Touch(path, error.HResult == unchecked((int)0x80070005) ? 60 : 5); // read-only or locked down: later; in use: soon
            return;
        }
        string etag;
        using (var file = new FileStream(handle, FileAccess.ReadWrite, 1)) {
            try { etag = await PutAsync(remote, file, info?.Etag, token); }
            catch (FilesApiException error) when (error.Status == 412) { etag = ""; }
            if (etag.Length > 0) {
                var identity = SyncRules.Identity(etag, remote);
                if (info is null) Convert(file.SafeFileHandle, identity); else Update(file.SafeFileHandle, identity, MarkInSync);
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
    /// The server has a different version (or none, or a same-named new file). The local file is kept and uploaded under a
    /// conflict name; the original name then shows the server's version (downloaded when opened).
    /// </summary>
    private async Task KeepConflictAsync(string path, string remote, bool placeholder, CancellationToken token)
    {
        var marked = new ConcurrentBag<string>();
        string copy;
        try {
            copy = await KeepConflictCopyAsync(api, root, rootFinal, pendingFolder, path, user, DateTime.Now,
                placeholder ? RevertAt : null, (file, identity) => Convert(file.SafeFileHandle, identity),
                mine => { own[mine] = 0; marked.Add(mine); }, token);
        }
        finally { foreach (var mine in marked) own.TryRemove(mine, out _); }
        var parent = SyncRules.Parent(remote);
        var name = Path.GetFileName(path);
        var server = (await api.ListAsync(parent, token)).Entries.FirstOrDefault(e => e.Name.Equals(name, StringComparison.OrdinalIgnoreCase));
        if (server is not null && !Path.Exists(path)) CloudFilesApi.Create(Path.GetDirectoryName(path)!, parent, server);
        status($"\"{name}\" was changed by someone else too. Your version is kept as \"{Path.GetFileName(copy)}\".", false);
    }

    private void RevertAt(string path)
    {
        using var handle = OpenIn(path, WriteData | WriteAttributes, ShareNone);
        Revert(handle);
    }

    /// <summary>
    /// Keeps the local bytes as a conflict copy on the server, never losing them:
    /// 1. a durable copy goes to <paramref name="pendingFolder"/> (outside the synced folder);
    /// 2. the file is renamed to a conflict name and (a placeholder) reverted to a plain file;
    /// 3. it uploads as a new file (If-None-Match: *), taking the next name while the server already has one.
    /// Only the server's confirmation drops the pending copy. If the rename, revert or upload fails, the file goes back to
    /// its original name (or, if its bytes went missing, is restored there from the pending copy) and the error is rethrown.
    /// <paramref name="mine"/> learns each local path this changes first, so its own renames aren't sent to the server.
    /// </summary>
    internal static async Task<string> KeepConflictCopyAsync(FilesApi api, string root, string rootFinal, string pendingFolder, string path,
        string user, DateTime now, Action<string>? revert, Action<FileStream, byte[]> convert, Action<string> mine, CancellationToken token)
    {
        var folder = Path.GetDirectoryName(path)!;
        var name = Path.GetFileName(path);
        string Candidate(int n) => Path.Combine(folder, SyncRules.ConflictName(name, n == 1 ? user : $"{user} {n}", now));
        Directory.CreateDirectory(pendingFolder);
        if (LinkOnPath(pendingFolder)) throw new LinkRefusedException(pendingFolder);
        var pending = Path.Combine(pendingFolder, System.Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(SyncRules.ToRemote(root, path) ?? path)))[..32] + ".pending");
        long length;
        using (var source = new FileStream(Open(path, rootFinal, ReadData, ShareRead), FileAccess.Read, 1)) {
            var temporary = pending + "." + Guid.NewGuid().ToString("N") + ".tmp";
            await using (var target = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None, 1 << 16, FileOptions.WriteThrough)) {
                await source.CopyToAsync(target, token);
                target.Flush(flushToDisk: true);
                length = target.Length;
            }
            File.Move(temporary, pending, overwrite: true);
        }
        var n = 1;
        while (Path.Exists(Candidate(n))) n++;
        var copy = Candidate(n);
        mine(path); mine(copy);
        var confirmed = false;
        FileStream? uploaded = null;
        try {
            File.Move(path, copy);
            revert?.Invoke(copy); // a placeholder becomes a plain file again, so it uploads as new
            for (var attempt = 0; ; attempt++) {
                var remote = SyncRules.ToRemote(root, copy)!;
                var file = new FileStream(Open(copy, rootFinal, ReadData | WriteData | WriteAttributes, ShareRead), FileAccess.ReadWrite, 1);
                try {
                    var etag = await api.PutAsync(remote, file, file.Length, null, token);
                    confirmed = true;
                    uploaded = file;
                    File.Delete(pending);
                    convert(file, SyncRules.Identity(etag, remote));
                    return copy;
                } catch (FilesApiException error) when (error.Status == 412 && attempt < 20) {
                    await file.DisposeAsync();
                    for (n++; Path.Exists(Candidate(n)); n++) { }
                    mine(Candidate(n));
                    File.Move(copy, Candidate(n));
                    copy = Candidate(n);
                } finally { if (!confirmed) await file.DisposeAsync(); }
            }
        } catch when (!confirmed) {
            Restore(copy, path, pending, length);
            throw;
        } finally { if (uploaded is not null) await uploaded.DisposeAsync(); }
    }

    /// <summary>Puts the local bytes back under their original name. The pending copy goes only once they verifiably are somewhere.</summary>
    private static void Restore(string copy, string path, string pending, long length)
    {
        try { if (File.Exists(copy) && !Path.Exists(path)) File.Move(copy, path); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
        try {
            var kept = File.Exists(path) && new FileInfo(path).Length == length ? path : File.Exists(copy) && new FileInfo(copy).Length == length ? copy : null;
            if (kept is not null) File.Delete(pending);
            else if (!Path.Exists(path)) File.Copy(pending, path); // the bytes went missing: bring them back (the pending copy stays too)
        } catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }

    /// <summary>Compares one locally filled folder with the server and applies what changed on either side.</summary>
    private async Task RefreshAsync(string folder, CancellationToken token)
    {
        var path = SyncRules.ToLocal(root, folder);
        if (!Directory.Exists(path)) { state.Forget(folder); return; }
        RemoteListing listing;
        try { listing = await api.ListAsync(folder, token); }
        catch (FilesApiException error) when (error.Status == 404) { return; } // removed: its parent's refresh handles it
        var local = new List<LocalItem>();
        foreach (var item in Directory.EnumerateFileSystemEntries(path)) {
            try {
                using var handle = OpenIn(item);
                var info = CloudFilesApi.Info(handle);
                local.Add(new LocalItem(Path.GetFileName(item), Directory.Exists(item), info is not null, info?.InSync ?? false, info?.Etag));
            } catch (IOException) { } // a link (never synced) or gone meanwhile
        }
        foreach (var (name, server, item, action) in SyncRules.Diff(listing.Entries, local)) {
            var child = Path.Combine(path, item?.Name ?? name);
            var remote = folder.Length == 0 ? name : folder + "/" + name;
            try {
                switch (action) {
                    case SyncAction.CreatePlaceholder: CloudFilesApi.Create(path, folder, server!); break;
                    case SyncAction.UpdatePlaceholder: ReplaceIfUnchanged(child, remote, item!.Etag, server!); break;
                    case SyncAction.DeleteLocal: DeleteLocal(child, remote, item!.Etag); break;
                    case SyncAction.ConflictCopy: await KeepConflictAsync(child, remote, placeholder: true, token); break;
                    case SyncAction.Upload: Touch(child, 0); break;
                    case SyncAction.None when item is { Placeholder: true, InSync: true, Dir: false } && NeedsAvailabilityChange(child): Touch(child, 0); break;
                    case SyncAction.None when item is { Placeholder: true, Dir: true } && !state.IsPopulated(remote) && WantsOffline(child): Touch(child, 0); break;
                }
            } catch (IOException) { } // in use: the next refresh tries again
        }
    }

    /// <summary>A newer server version: the placeholder takes it (its old bytes are freed) only if nobody has it open and
    /// it still shows the version the listing was compared with. The bytes download again when next opened (or now, if kept).</summary>
    private void ReplaceIfUnchanged(string path, string remote, string? etag, RemoteEntry server)
    {
        using (var handle = OpenIn(path, WriteData | WriteAttributes, ShareNone)) {
            if (CloudFilesApi.Info(handle) is not { InSync: true } now || now.Etag != etag) return; // changed meanwhile: the next pass decides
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
    /// in it changed here (otherwise it is created on the server again, with the local changes).</summary>
    private void DeleteLocal(string path, string remote, string? etag)
    {
        if (!Directory.Exists(path)) {
            if (DeleteIfUnchanged(path, etag, rootFinal)) state.Forget(remote);
            return;
        }
        if (ChangedHere(path)) {
            foreach (var item in Directory.EnumerateFileSystemEntries(path)) Touch(item, 0);
            Touch(path, 0);
            return;
        }
        if (DeleteTree(path)) state.Forget(remote);
    }

    private bool ChangedHere(string folder)
    {
        foreach (var item in Directory.EnumerateFileSystemEntries(folder)) {
            PlaceholderInfo? info;
            try { using var handle = OpenIn(item); info = CloudFilesApi.Info(handle); }
            catch (LinkRefusedException) { return true; } // never removed through a link, and never followed
            if (Directory.Exists(item) ? info is null || ChangedHere(item) : info is not { InSync: true }) return true;
        }
        return false;
    }

    /// <summary>Bottom-up, one exclusive handle at a time. Stops (leaving the rest) at the first item that changed or is open.</summary>
    private bool DeleteTree(string folder)
    {
        foreach (var item in Directory.EnumerateFileSystemEntries(folder).ToList()) {
            if (Directory.Exists(item) ? !DeleteTree(item) : !DeleteIfUnchanged(item, null, rootFinal)) return false;
        }
        return DeleteIfUnchanged(folder, null, rootFinal);
    }

    /// <summary>Deletes one placeholder through an exclusive handle, after checking on that handle that it is still in sync
    /// (and still <paramref name="etag"/>, when given). A folder must be empty by then.</summary>
    private bool DeleteIfUnchanged(string path, string? etag, string rootFinal)
    {
        own[path] = 0;
        try {
            using var handle = Open(path, rootFinal, Delete, ShareNone);
            var info = CloudFilesApi.Info(handle);
            if (info is null || (!Directory.Exists(path) && (!info.InSync || (etag is not null && info.Etag != etag)))) return false;
            DeleteOnClose(handle);
            return true;
        } finally { own.TryRemove(path, out _); }
    }

    private void OnDownloaded(string path)
    {
        if (!hydrating.ContainsKey(path)) RecordActivity(path); // someone opened it; this client's own keep-offline downloads don't count
    }

    /// <summary>Throws <see cref="LinkRefusedException"/> unless <paramref name="root"/> is a folder reached without any link.</summary>
    public static void CheckRoot(string root) => RootFinalPath(root);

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
