using System.Collections.Concurrent;
using System.Runtime.InteropServices;
using System.Text.Json;
using static LedgeTop.WindowsDownload.Sync.CloudFilesApi;

namespace LedgeTop.WindowsDownload.Sync;

/// <summary>
/// Keeps one registered sync root in step with files-sync. Windows asks for folder contents (FETCH_PLACEHOLDERS) and file
/// bytes (FETCH_DATA) through callbacks; this answers them from the server. Deletes and renames reach the server before
/// Windows completes them. New and changed local files upload once they have been closed and quiet for two seconds.
/// Every 60 seconds each folder that is filled locally is compared with the server. Items kept on this device (Explorer's
/// "Always keep on this device") are downloaded; a kept folder nobody used for the idle days is released once a day.
/// </summary>
public sealed class SyncEngine : IDisposable
{
    private readonly FilesApi api;
    private readonly string root, statePath;
    private readonly Action<string, bool> status;
    private readonly CancellationTokenSource stop = new();
    private readonly ConcurrentDictionary<long, CancellationTokenSource> fetches = new();
    private readonly SyncState state;
    private readonly string user;
    private readonly int offlineIdleDays;
    private readonly ConcurrentDictionary<string, byte> hydrating = new(StringComparer.OrdinalIgnoreCase);
    // Local paths waiting to be checked, with when; local changes this client is making itself (callbacks skip the server).
    private readonly ConcurrentDictionary<string, DateTime> due = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, byte> own = new(StringComparer.OrdinalIgnoreCase);
    private readonly SemaphoreSlim work = new(1, 1);
    private Connection? connection;
    private FileSystemWatcher? watcher;
    private Task? loop;

    /// <param name="user">The signed-in person's name, used in conflict copy names.</param>
    /// <param name="status">A short line for the tray, and whether the person has to sign in again.</param>
    /// <param name="offlineIdleDays">A kept-offline folder with no activity for this many days is released.</param>
    public SyncEngine(FilesApi api, string root, string statePath, string user, int offlineIdleDays, Action<string, bool> status)
    {
        this.api = api; this.root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(root));
        this.statePath = statePath; this.user = user; this.status = status;
        this.offlineIdleDays = offlineIdleDays;
        state = SyncState.Load(statePath);
    }

    public void Start()
    {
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

    private async Task RunAsync(CancellationToken token)
    {
        var poll = DateTime.UtcNow.AddSeconds(5);
        while (!token.IsCancellationRequested) {
            try { await Task.Delay(500, token); } catch (OperationCanceledException) { return; }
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

    private void Report(Exception error, string what)
    {
        if (error is LoginRequiredException) status("Sign in to keep your files in sync", true);
        else if (error is HttpRequestException) status("Can't reach Ledge Top. Files you open will download when it's back.", false);
        else if (error is not OperationCanceledException) status($"{what} didn't work. It will be tried again.", false);
    }

    private string Remote(string path) => SyncRules.ToRemote(root, path) ?? throw new IOException("Outside the sync root.");

    private void OnFetchPlaceholders(nint info, nint parameters)
    {
        var callback = CallbackInfo.Read(info);
        _ = Task.Run(async () => {
            try {
                var folder = Remote(callback.Path);
                IReadOnlyList<RemoteEntry> entries;
                try { entries = (await api.ListAsync(folder, stop.Token)).Entries; }
                catch (FilesApiException error) when (error.Status == 404) { entries = []; } // gone or no longer shared: show it empty
                var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                // Items already on disk (kept from an earlier connection, or made here) are not sent again: Windows rejects them and asks again.
                entries = entries.Where(e => !SyncRules.IsJunk(e.Name) && SyncRules.IsWindowsName(e.Name) && names.Add(e.Name)
                    && !Path.Exists(Path.Combine(callback.Path, e.Name))).ToList();
                Check(TransferPlaceholders(callback, Ok, folder, entries), "Show folder contents");
                MarkFull(callback.Path, folder);
                state.Populate(folder);
                Save();
            } catch (Exception error) {
                TransferPlaceholders(callback, error is HttpRequestException ? NetworkUnavailable : Unsuccessful, "", []);
                Report(error, "Opening a folder");
            }
        });
    }

    private void OnFetchData(nint info, nint parameters)
    {
        var callback = CallbackInfo.Read(info);
        long offset = Marshal.ReadInt64(parameters, 16), length = Marshal.ReadInt64(parameters, 24);
        if (length < 0) length = callback.FileSize - offset;
        var cancel = CancellationTokenSource.CreateLinkedTokenSource(stop.Token);
        fetches[callback.Transfer] = cancel;
        _ = Task.Run(async () => {
            try {
                var etag = SyncRules.EtagOf(callback.Identity) ?? throw new IOException("The placeholder has no server version.");
                // Transfers must start on a 4 KiB boundary and end on one or at the end of the file.
                var start = offset & ~4095L;
                var end = Math.Min(callback.FileSize, (offset + length + 4095) & ~4095L);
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
                TransferData(callback, cancel.IsCancellationRequested ? Canceled : error is HttpRequestException ? NetworkUnavailable : Unsuccessful, 0, offset, length);
                if (error is FilesApiException { Status: 412 }) status("A file changed on the server while it downloaded. Open it again.", false);
                else Report(error, "A download");
            } finally {
                fetches.TryRemove(callback.Transfer, out _);
                cancel.Dispose();
            }
        });
    }

    private void OnCancelFetchData(nint info, nint parameters)
    {
        if (fetches.TryGetValue(CallbackInfo.Read(info).Transfer, out var cancel)) try { cancel.Cancel(); } catch (ObjectDisposedException) { }
    }

    private void OnNotifyDelete(nint info, nint parameters)
    {
        var callback = CallbackInfo.Read(info);
        var folder = (Marshal.ReadInt32(parameters, 8) & 1) != 0; // CF_CALLBACK_DELETE_FLAG_IS_DIRECTORY
        if (IsOwn(callback.Path)) { AckDelete(callback, Ok); return; }
        _ = Task.Run(async () => {
            var result = await RemoveRemoteAsync(callback.Path, folder ? null : SyncRules.EtagOf(callback.Identity));
            AckDelete(callback, result);
        });
    }

    private void OnNotifyRename(nint info, nint parameters)
    {
        var callback = CallbackInfo.Read(info);
        var folder = (Marshal.ReadInt32(parameters, 8) & 1) != 0; // CF_CALLBACK_RENAME_FLAG_IS_DIRECTORY
        var target = CallbackInfo.VolumePath(info, Marshal.ReadIntPtr(parameters, 16));
        if (IsOwn(callback.Path)) { AckRename(callback, Ok); return; }
        _ = Task.Run(async () => {
            var etag = folder ? null : SyncRules.EtagOf(callback.Identity);
            var to = SyncRules.ToRemote(root, target);
            // Out of the folder (the Recycle Bin, another drive) is a delete on the server.
            var result = to is null ? await RemoveRemoteAsync(callback.Path, etag) : await MoveRemoteAsync(callback.Path, to, etag);
            AckRename(callback, result);
            if (result == Ok && to is not null) {
                state.Rename(Remote(callback.Path), to);
                Touch(target); // a renamed file with local edits still has to upload
            }
        });
    }

    /// <summary>Server delete for a local delete. A file sends its known etag; a folder none (it goes with everything in it).
    /// 403 granted-folder and other refusals leave the item where it was.</summary>
    private async Task<int> RemoveRemoteAsync(string path, string? etag)
    {
        try {
            var remote = Remote(path);
            if (remote.Length == 0) return AccessDenied;
            await api.DeleteAsync(remote, etag, stop.Token);
            state.Forget(remote);
            return Ok;
        } catch (FilesApiException error) when (error.Status == 404) {
            return Ok; // already gone
        } catch (Exception error) {
            return Refused(error, path, "deleted");
        }
    }

    private async Task<int> MoveRemoteAsync(string path, string to, string? etag)
    {
        try {
            var from = Remote(path);
            if (from.Length == 0 || to.Split('/').Any(SyncRules.IsJunk)) return AccessDenied;
            await api.MoveAsync(from, to, etag, stop.Token);
            return Ok;
        } catch (Exception error) {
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
        return error is FilesApiException { Status: 403 } ? AccessDenied : error is HttpRequestException ? NetworkUnavailable : Unsuccessful;
    }

    /// <summary>Uploads what changed at <paramref name="path"/>: a new or edited file, or a new folder.</summary>
    private async Task ReconcileAsync(string path, CancellationToken token)
    {
        var remote = SyncRules.ToRemote(root, path);
        if (remote is null || IsOwn(path) || remote.Split('/').Any(SyncRules.IsJunk)) return;
        if (!Path.Exists(path)) return;
        var folder = Directory.Exists(path);
        await work.WaitAsync(token);
        try {
            if (folder && state.IsPopulated(remote)) await RefreshAsync(remote, token); // filled already: compare now
            if (remote.Length == 0) return;
            var info = CloudFilesApi.Info(path);
            if (folder) {
                if (info is null) await AdoptFolderAsync(path, remote, token);
                else if (WantsOffline(path)) foreach (var child in Directory.EnumerateFileSystemEntries(path)) Touch(child, 0); // fills it, then each item
            }
            else if (info is null || !info.InSync) await UploadAsync(path, remote, info, token);
            else KeepAvailability(path);
        } catch (FileNotFoundException) { } catch (DirectoryNotFoundException) { }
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
            _ = Task.Run(() => {
                try { Hydrate(path); } catch (IOException) { Touch(path, 60); }
                finally { hydrating.TryRemove(path, out _); }
            });
        }
        else if (here && (attributes & Unpinned) != 0) DehydrateFile(path);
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

    /// <summary>
    /// Once a day: each top kept-offline folder idle for <see cref="offlineIdleDays"/> is unpinned and its in-sync files freed.
    /// A file with local changes not yet uploaded is never freed. A folder seen for the first time starts its clock now.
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
                SetPinState(path, 0 /* UNSPECIFIED */, recurse: true);
                foreach (var file in Directory.EnumerateFiles(path, "*", SearchOption.AllDirectories)) {
                    try { if ((File.GetAttributes(file) & Dehydrated) == 0 && CloudFilesApi.Info(file) is { InSync: true }) DehydrateFile(file); }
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
        using (var handle = Open(path, write: true)) Convert(handle, SyncRules.Identity(null, remote));
        state.Populate(remote);
        foreach (var child in Directory.EnumerateFileSystemEntries(path)) Touch(child, 0);
    }

    private async Task UploadAsync(string path, string remote, PlaceholderInfo? info, CancellationToken token)
    {
        FileStream file;
        // Read+write with only readers allowed: fails while anyone still has it open for writing, and blocks writers during the upload.
        try { file = new FileStream(path, FileMode.Open, FileAccess.ReadWrite, FileShare.Read, 1, FileOptions.SequentialScan); }
        catch (Exception error) when (error is IOException and not FileNotFoundException and not DirectoryNotFoundException) { Touch(path, 5); return; }
        catch (UnauthorizedAccessException) { Touch(path, 60); return; } // read-only or locked down: try again later
        string etag;
        using (file) {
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
        own[path] = 0;
        string copy;
        try {
            copy = await KeepConflictCopyAsync(api, root, path, user, DateTime.Now, placeholder ? Revert : null,
                (file, identity) => Convert(file.SafeFileHandle, identity), token);
        }
        finally { own.TryRemove(path, out _); }
        var parent = SyncRules.Parent(remote);
        var name = Path.GetFileName(path);
        var server = (await api.ListAsync(parent, token)).Entries.FirstOrDefault(e => e.Name.Equals(name, StringComparison.OrdinalIgnoreCase));
        if (server is not null && !Path.Exists(path)) CloudFilesApi.Create(Path.GetDirectoryName(path)!, parent, server);
        status($"\"{name}\" was changed by someone else too. Your version is kept as \"{Path.GetFileName(copy)}\".", false);
    }

    /// <summary>
    /// Renames the local file to a conflict name and uploads it as a new file (If-None-Match: *), picking another name while
    /// the server already has one. Then marks it in sync. The bytes never leave the local disk; returns the copy's path.
    /// </summary>
    internal static async Task<string> KeepConflictCopyAsync(FilesApi api, string root, string path, string user, DateTime now,
        Action<string>? revert, Action<FileStream, byte[]> convert, CancellationToken token)
    {
        var folder = Path.GetDirectoryName(path)!;
        var name = Path.GetFileName(path);
        string Candidate(int n) => Path.Combine(folder, SyncRules.ConflictName(name, n == 1 ? user : $"{user} {n}", now));
        var n = 1;
        while (Path.Exists(Candidate(n))) n++;
        var copy = Candidate(n);
        File.Move(path, copy);
        revert?.Invoke(copy); // a placeholder becomes a plain file again, so it uploads as new
        for (var attempt = 0; ; attempt++) {
            var remote = SyncRules.ToRemote(root, copy)!;
            await using var file = new FileStream(copy, FileMode.Open, FileAccess.ReadWrite, FileShare.Read);
            try {
                var etag = await api.PutAsync(remote, file, file.Length, null, token);
                convert(file, SyncRules.Identity(etag, remote));
                return copy;
            } catch (FilesApiException error) when (error.Status == 412 && attempt < 20) {
                await file.DisposeAsync();
                for (n++; Path.Exists(Candidate(n)); n++) { }
                File.Move(copy, Candidate(n));
                copy = Candidate(n);
            }
        }
    }

    /// <summary>Compares one locally filled folder with the server and applies what changed on either side.</summary>
    private async Task RefreshAsync(string folder, CancellationToken token)
    {
        var path = SyncRules.ToLocal(root, folder);
        if (!Directory.Exists(path)) { state.Forget(folder); return; }
        RemoteListing listing;
        try { listing = await api.ListAsync(folder, token); }
        catch (FilesApiException error) when (error.Status == 404) { return; } // removed: its parent's refresh handles it
        var local = Directory.EnumerateFileSystemEntries(path).Select(item => {
            var info = CloudFilesApi.Info(item);
            return new LocalItem(Path.GetFileName(item), Directory.Exists(item), info is not null, info?.InSync ?? false, info?.Etag);
        }).ToList();
        foreach (var (name, server, item, action) in SyncRules.Diff(listing.Entries, local)) {
            var child = Path.Combine(path, item?.Name ?? name);
            var remote = folder.Length == 0 ? name : folder + "/" + name;
            try {
                switch (action) {
                    case SyncAction.CreatePlaceholder: CloudFilesApi.Create(path, folder, server!); break;
                    case SyncAction.UpdatePlaceholder:
                        // Only while still unchanged locally; the bytes download again when next opened (or now, if pinned).
                        using (var handle = Open(child, write: true))
                            Update(handle, SyncRules.Identity(server!.Etag, remote), VerifyInSync | MarkInSync | Dehydrate, server);
                        Touch(child, 0);
                        break;
                    case SyncAction.DeleteLocal: DeleteLocal(child, remote); break;
                    case SyncAction.ConflictCopy: await KeepConflictAsync(child, remote, placeholder: true, token); break;
                    case SyncAction.Upload: Touch(child, 0); break;
                    case SyncAction.None when item is { Placeholder: true, InSync: true, Dir: false } && NeedsAvailabilityChange(child): Touch(child, 0); break;
                    case SyncAction.None when item is { Placeholder: true, Dir: true } && !state.IsPopulated(remote) && WantsOffline(child): Touch(child, 0); break;
                }
            } catch (IOException) { } // in use: the next refresh tries again
        }
    }

    private async Task PollAsync(CancellationToken token)
    {
        foreach (var folder in state.Populated()) {
            await work.WaitAsync(token);
            try { await RefreshAsync(folder, token); } finally { work.Release(); }
        }
    }

    /// <summary>Removed on the server: a file goes if unchanged here; a folder goes only if nothing in it changed here.</summary>
    private void DeleteLocal(string path, string remote)
    {
        if (Directory.Exists(path) && Directory.EnumerateFileSystemEntries(path, "*", SearchOption.AllDirectories)
                .Any(item => !Directory.Exists(item) && CloudFilesApi.Info(item) is not { InSync: true })) {
            foreach (var item in Directory.EnumerateFileSystemEntries(path)) Touch(item, 0); // re-create it with the local changes
            Touch(path, 0);
            return;
        }
        own[path] = 0;
        try {
            if (Directory.Exists(path)) Directory.Delete(path, recursive: true); else File.Delete(path);
            state.Forget(remote);
        } finally { own.TryRemove(path, out _); }
    }

    private void OnDownloaded(string path)
    {
        if (!hydrating.ContainsKey(path)) RecordActivity(path); // someone opened it; this client's own keep-offline downloads don't count
    }

    /// <summary>
    /// Empties a registered sync root on this PC only: nothing is sent to the server. Windows can't remove placeholders
    /// once no provider is connected, so this connects one that answers locally, deletes everything, and disconnects.
    /// </summary>
    public static void ClearLocal(string root)
    {
        using (new Connection(root, [
            (CallbackType.FetchPlaceholders, (info, _) => { var c = CallbackInfo.Read(info); TransferPlaceholders(c, Ok, "", []); MarkFull(c.Path, ""); }),
            (CallbackType.FetchData, (info, parameters) => TransferData(CallbackInfo.Read(info), Unsuccessful, 0, Marshal.ReadInt64(parameters, 16), Marshal.ReadInt64(parameters, 24))),
            (CallbackType.NotifyDelete, (info, _) => AckDelete(CallbackInfo.Read(info), Ok)),
            (CallbackType.NotifyRename, (info, _) => AckRename(CallbackInfo.Read(info), Ok)),
        ])) {
            foreach (var path in Directory.EnumerateFileSystemEntries(root)) {
                if (Directory.Exists(path)) Directory.Delete(path, recursive: true); else File.Delete(path);
            }
        }
    }

    // The transfer flag alone left folders asking again on every listing; marking the folder full stops that.
    private static void MarkFull(string path, string folder)
    {
        try { using var handle = Open(path, write: true); Update(handle, SyncRules.Identity(null, folder), 0x10 /* DISABLE_ON_DEMAND_POPULATION */ | MarkInSync); }
        catch (IOException) { }
    }

    private void Save()
    {
        try { state.Save(statePath); } catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }

    public void Dispose()
    {
        stop.Cancel();
        watcher?.Dispose();
        try { loop?.Wait(TimeSpan.FromSeconds(10)); } catch (AggregateException) { }
        connection?.Dispose();
        Save();
    }
}

/// <summary>What survives a restart: which server folders Windows has filled locally (those are polled).</summary>
internal sealed class SyncState
{
    private readonly object sync = new();
    private HashSet<string> populated = new(StringComparer.OrdinalIgnoreCase);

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

    private sealed record Document(List<string> Populated, Dictionary<string, DateTimeOffset>? Activity, DateTimeOffset LastExpiry);

    internal static SyncState Load(string path)
    {
        var state = new SyncState();
        try {
            var document = JsonSerializer.Deserialize<Document>(File.ReadAllBytes(path));
            if (document?.Populated is { } folders) state.populated = new(folders, StringComparer.OrdinalIgnoreCase);
            if (document?.Activity is { } activity) state.activity = new(activity, StringComparer.OrdinalIgnoreCase);
            state.lastExpiry = document?.LastExpiry ?? default;
        } catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException) { }
        return state;
    }

    internal void Save(string path)
    {
        byte[] bytes;
        lock (sync) bytes = JsonSerializer.SerializeToUtf8Bytes(new Document(Populated(), new(activity), lastExpiry));
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllBytes(path + ".tmp", bytes);
        File.Move(path + ".tmp", path, overwrite: true);
    }
}
