using System.Collections.Concurrent;
using System.Runtime.InteropServices;
using System.Text.Json;
using static LedgeTop.WindowsDownload.Sync.CloudFilesApi;

namespace LedgeTop.WindowsDownload.Sync;

/// <summary>
/// Keeps one registered sync root in step with files-sync. Windows asks for folder contents (FETCH_PLACEHOLDERS) and file
/// bytes (FETCH_DATA) through callbacks; this answers them from the server.
/// </summary>
public sealed class SyncEngine : IDisposable
{
    private readonly FilesApi api;
    private readonly string root, statePath;
    private readonly Action<string, bool> status;
    private readonly CancellationTokenSource stop = new();
    private readonly ConcurrentDictionary<long, CancellationTokenSource> fetches = new();
    private readonly SyncState state;
    private Connection? connection;

    /// <param name="status">A short line for the tray, and whether the person has to sign in again.</param>
    public SyncEngine(FilesApi api, string root, string statePath, Action<string, bool> status)
    {
        this.api = api; this.root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(root));
        this.statePath = statePath; this.status = status;
        state = SyncState.Load(statePath);
    }

    public void Start()
    {
        connection = new Connection(root, [
            (CallbackType.FetchPlaceholders, Guard(OnFetchPlaceholders)), (CallbackType.FetchData, Guard(OnFetchData)),
            (CallbackType.CancelFetchData, Guard(OnCancelFetchData)), (CallbackType.NotifyDelete, Guard(OnNotifyDelete)),
            (CallbackType.NotifyRename, Guard(OnNotifyRename)),
        ]);
    }

    // No managed exception may cross back into cldapi.
    private static Callback Guard(Action<nint, nint> handler) => (info, parameters) => { try { handler(info, parameters); } catch (Exception e) { Dbg("callback threw " + e); } };
    internal static void Dbg(string text) { var f = Environment.GetEnvironmentVariable("LEDGETOP_SYNC_DEBUG_LOG"); if (f is not null) lock (typeof(SyncEngine)) File.AppendAllText(f, DateTime.Now.ToString("HH:mm:ss.fff ") + text + Environment.NewLine); }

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
        Dbg($"FETCH_PLACEHOLDERS {callback.Path} t={callback.Transfer} r={callback.Request}");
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
                Dbg("fetch placeholders failed " + error);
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
        Dbg($"FETCH_DATA {callback.Path} {offset}+{length} of {callback.FileSize}");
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
                Dbg("fetch data failed " + error);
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

    private void OnNotifyDelete(nint info, nint parameters) => AckDelete(CallbackInfo.Read(info), Ok);

    private void OnNotifyRename(nint info, nint parameters) => AckRename(CallbackInfo.Read(info), Ok);

    private void OnDownloaded(string path) { }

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
    internal List<string> Populated() { lock (sync) return populated.Order(StringComparer.OrdinalIgnoreCase).ToList(); }

    private sealed record Document(List<string> Populated);

    internal static SyncState Load(string path)
    {
        var state = new SyncState();
        try {
            var document = JsonSerializer.Deserialize<Document>(File.ReadAllBytes(path));
            if (document?.Populated is { } folders) state.populated = new(folders, StringComparer.OrdinalIgnoreCase);
        } catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException) { }
        return state;
    }

    internal void Save(string path)
    {
        byte[] bytes;
        lock (sync) bytes = JsonSerializer.SerializeToUtf8Bytes(new Document(Populated()));
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllBytes(path + ".tmp", bytes);
        File.Move(path + ".tmp", path, overwrite: true);
    }
}
