using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace LedgeTop.WindowsDownload.Sync;

/// <summary>The local state of one placeholder: pin state (CF_PIN_STATE), whether Windows still marks it in sync, its server etag.</summary>
internal sealed record PlaceholderInfo(int PinState, bool InSync, string? Etag);

/// <summary>
/// A thin wrapper over the Windows Cloud Files API (cldapi.dll), x64 only. Callback and operation structures are read
/// and written by their documented offsets (https://learn.microsoft.com/windows/win32/api/cfapi/), checked in AssertAbi.
/// </summary>
internal static class CloudFilesApi
{
    internal const int Ok = 0;
    internal const int NetworkUnavailable = unchecked((int)0xC000CF11), Unsuccessful = unchecked((int)0xC000CF12),
        AccessDenied = unchecked((int)0xC000CF18), Canceled = unchecked((int)0xC000CF1B);
    internal const FileAttributes Pinned = (FileAttributes)0x80000, Unpinned = (FileAttributes)0x100000,
        Dehydrated = (FileAttributes)0x400000; // FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS: the bytes are not on this PC
    private const int NotACloudFile = unchecked((int)0x80070178);

    internal enum CallbackType { FetchData = 0, CancelFetchData = 2, FetchPlaceholders = 3, NotifyDelete = 9, NotifyRename = 11, None = -1 }
    private enum Operation { TransferData = 0, TransferPlaceholders = 4, AckDelete = 6, AckRename = 7 }

    [UnmanagedFunctionPointer(CallingConvention.Winapi)]
    internal delegate void Callback(nint info, nint parameters);

    /// <summary>The CF_CALLBACK_INFO fields this client uses, copied before the callback returns.</summary>
    internal sealed record CallbackInfo(long Connection, long Transfer, long Request, long FileSize, byte[] Identity, string Path)
    {
        internal static CallbackInfo Read(nint info)
        {
            var identity = new byte[Math.Clamp(Marshal.ReadInt32(info, 96), 0, 4096)];
            var pointer = Marshal.ReadIntPtr(info, 88);
            if (identity.Length > 0 && pointer != 0) Marshal.Copy(pointer, identity, 0, identity.Length);
            return new(Marshal.ReadInt64(info, 8), Marshal.ReadInt64(info, 112), Marshal.ReadInt64(info, 144),
                Marshal.ReadInt64(info, 80), identity, VolumePath(info, Marshal.ReadIntPtr(info, 104)));
        }

        /// <summary>A volume-relative path from a callback ("\Users\...") as a full path ("C:\Users\...").</summary>
        internal static string VolumePath(nint info, nint relative) =>
            Marshal.PtrToStringUni(Marshal.ReadIntPtr(info, 32)) + Marshal.PtrToStringUni(relative);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FsMetadata { internal long Creation, LastAccess, LastWrite, Change; internal uint Attributes; internal long FileSize; }
    [StructLayout(LayoutKind.Sequential)]
    private struct PlaceholderCreateInfo {
        internal nint RelativeFileName; internal FsMetadata Metadata; internal nint FileIdentity;
        internal uint FileIdentityLength, Flags; internal int Result; internal long CreateUsn;
    }

    internal static void AssertAbi()
    {
        CloudFilesNativeTransfer.AssertAbi();
        if (Marshal.SizeOf<FsMetadata>() != 48 || Marshal.SizeOf<PlaceholderCreateInfo>() != 88
            || Marshal.OffsetOf<PlaceholderCreateInfo>(nameof(PlaceholderCreateInfo.FileIdentity)).ToInt32() != 56
            || Marshal.OffsetOf<PlaceholderCreateInfo>(nameof(PlaceholderCreateInfo.Result)).ToInt32() != 72)
            throw new PlatformNotSupportedException("Unsupported Cloud Files ABI.");
    }

    /// <summary>A live connection to one registered sync root. The callback delegates stay rooted until disposal.</summary>
    internal sealed class Connection : IDisposable
    {
        private readonly Callback[] rooted;
        private readonly nint table;
        private readonly long key;

        internal Connection(string root, IReadOnlyList<(CallbackType Type, Callback Callback)> callbacks)
        {
            AssertAbi();
            rooted = callbacks.Select(c => c.Callback).ToArray();
            table = Marshal.AllocHGlobal(16 * (callbacks.Count + 1));
            for (var i = 0; i <= callbacks.Count; i++) {
                Marshal.WriteInt32(table, 16 * i, i < callbacks.Count ? (int)callbacks[i].Type : (int)CallbackType.None);
                Marshal.WriteIntPtr(table, 16 * i + 8, i < callbacks.Count ? Marshal.GetFunctionPointerForDelegate(callbacks[i].Callback) : 0);
            }
            var result = CfConnectSyncRoot(root, table, 0, 4 /* REQUIRE_FULL_FILE_PATH */, out key);
            if (result < 0) { Marshal.FreeHGlobal(table); Check(result, "Connect the sync root"); }
        }

        public void Dispose()
        {
            CfDisconnectSyncRoot(key); // returns after in-flight callbacks; Windows fails pending requests
            Marshal.FreeHGlobal(table);
            GC.KeepAlive(rooted);
        }
    }

    private static int Execute(CallbackInfo callback, Operation type, int paramSize, Action<nint> fill, Action<nint>? after = null)
    {
        var info = new CloudOperationInfo { StructSize = 48, Type = (int)type, ConnectionKey = new() { Internal = callback.Connection },
            TransferKey = callback.Transfer, RequestKey = callback.Request };
        var parameters = Marshal.AllocHGlobal(64);
        try {
            for (var i = 0; i < 64; i += 8) Marshal.WriteInt64(parameters, i, 0);
            Marshal.WriteInt32(parameters, 0, paramSize);
            fill(parameters);
            var result = CfExecute(ref info, parameters);
            after?.Invoke(parameters);
            return result;
        } finally { Marshal.FreeHGlobal(parameters); }
    }

    internal static int TransferData(CallbackInfo callback, int status, nint buffer, long offset, long length) =>
        Execute(callback, Operation.TransferData, 40, p => {
            Marshal.WriteInt32(p, 12, status); Marshal.WriteIntPtr(p, 16, buffer); Marshal.WriteInt64(p, 24, offset); Marshal.WriteInt64(p, 32, length);
        });

    /// <summary>Answers FETCH_PLACEHOLDERS with the whole folder, which then counts as populated (no further fetch).</summary>
    internal static int TransferPlaceholders(CallbackInfo callback, int status, string parentRemote, IReadOnlyList<RemoteEntry> entries)
    {
        using var batch = new Batch(parentRemote, entries);
        var processed = -1;
        var hr = Execute(callback, Operation.TransferPlaceholders, 40, p => {
            Marshal.WriteInt32(p, 8, 1); // DISABLE_ON_DEMAND_POPULATION
            Marshal.WriteInt32(p, 12, status); Marshal.WriteInt64(p, 16, entries.Count);
            Marshal.WriteIntPtr(p, 24, batch.Array); Marshal.WriteInt32(p, 32, entries.Count);
        }, p => processed = Marshal.ReadInt32(p, 36));
        SyncEngine.Dbg($"transfer placeholders hr=0x{hr:X8} processed={processed} results=" + string.Join(",", Enumerable.Range(0, entries.Count).Select(i => Marshal.ReadInt32(batch.Array + 88 * i + 72).ToString("X8"))));
        return hr;
    }

    internal static int AckDelete(CallbackInfo callback, int status) =>
        Execute(callback, Operation.AckDelete, 16, p => Marshal.WriteInt32(p, 12, status));

    internal static int AckRename(CallbackInfo callback, int status) =>
        Execute(callback, Operation.AckRename, 16, p => Marshal.WriteInt32(p, 12, status));

    /// <summary>Creates one placeholder in a local folder, in sync with the server entry. Folders fill when opened.</summary>
    internal static void Create(string localParent, string parentRemote, RemoteEntry entry)
    {
        using var batch = new Batch(parentRemote, [entry]);
        Check(CfCreatePlaceholders(localParent, batch.Array, 1, 0, out _), "Create a placeholder");
        Check(Marshal.ReadInt32(batch.Array, 72), "Create a placeholder");
    }

    private static FsMetadata Metadata(RemoteEntry entry)
    {
        var time = SyncRules.FileTime(entry.Mtime);
        return new() { Creation = time, LastAccess = time, LastWrite = time, Change = time,
            Attributes = entry.Dir ? 0x10u : 0x80u, FileSize = entry.Dir ? 0 : entry.Size };
    }

    /// <summary>Native memory for CF_PLACEHOLDER_CREATE_INFO entries; freed on disposal.</summary>
    private sealed class Batch : IDisposable
    {
        private readonly List<nint> owned = [];
        internal nint Array { get; }

        internal Batch(string parentRemote, IReadOnlyList<RemoteEntry> entries)
        {
            if (entries.Count == 0) return;
            Array = Own(Marshal.AllocHGlobal(88 * entries.Count));
            for (var i = 0; i < entries.Count; i++) {
                var entry = entries[i];
                var identity = SyncRules.Identity(entry.Etag, parentRemote.Length == 0 ? entry.Name : parentRemote + "/" + entry.Name);
                var blob = Own(Marshal.AllocHGlobal(identity.Length));
                Marshal.Copy(identity, 0, blob, identity.Length);
                Marshal.StructureToPtr(new PlaceholderCreateInfo {
                    RelativeFileName = Own(Marshal.StringToHGlobalUni(entry.Name)), Metadata = Metadata(entry),
                    FileIdentity = blob, FileIdentityLength = (uint)identity.Length, Flags = 2, // MARK_IN_SYNC
                }, Array + 88 * i, false);
            }
        }

        private nint Own(nint pointer) { owned.Add(pointer); return pointer; }
        public void Dispose() { foreach (var pointer in owned) Marshal.FreeHGlobal(pointer); }
    }

    private const uint ReadAttributes = 0x80, ReadData = 0x1, WriteData = 0x2, WriteAttributes = 0x100;

    /// <summary>Opens a file or folder without reading its data (so a placeholder isn't hydrated by the open).</summary>
    internal static SafeFileHandle Open(string path, bool write = false, bool readData = false)
    {
        var handle = CreateFileW(path, ReadAttributes | (readData ? ReadData : 0) | (write ? WriteData | WriteAttributes : 0),
            7 /* share read, write, delete */, 0, 3 /* OPEN_EXISTING */, 0x02000000 /* BACKUP_SEMANTICS: folders too */, 0);
        if (handle.IsInvalid) throw new IOException("Open " + Path.GetFileName(path), Marshal.GetHRForLastWin32Error());
        return handle;
    }

    /// <summary>Null when the item is not a placeholder (a new local file or folder).</summary>
    internal static PlaceholderInfo? Info(string path)
    {
        using var handle = Open(path);
        return Info(handle);
    }

    internal static PlaceholderInfo? Info(SafeFileHandle handle)
    {
        var buffer = new byte[4096 + 64];
        var result = CfGetPlaceholderInfo(handle, 0 /* BASIC */, buffer, (uint)buffer.Length, out _);
        if (result == NotACloudFile) return null;
        Check(result, "Read placeholder state");
        var length = Math.Clamp(BitConverter.ToInt32(buffer, 24), 0, 4096);
        return new(BitConverter.ToInt32(buffer, 0), BitConverter.ToInt32(buffer, 4) == 1, SyncRules.EtagOf(buffer.AsSpan(28, length)));
    }

    /// <summary>Turns an uploaded local file or new folder into a placeholder in sync with the server.</summary>
    internal static void Convert(SafeFileHandle handle, byte[] identity) =>
        Check(CfConvertToPlaceholder(handle, identity, (uint)identity.Length, 1 /* MARK_IN_SYNC */, out _, 0), "Convert to a placeholder");

    internal const uint VerifyInSync = 0x1, MarkInSync = 0x2, Dehydrate = 0x4;

    /// <summary>New identity (and, with a server entry, new size and times) for an existing placeholder.</summary>
    internal static void Update(SafeFileHandle handle, byte[] identity, uint flags, RemoteEntry? entry = null)
    {
        nint pointer = 0;
        try {
            if (entry is not null) { pointer = Marshal.AllocHGlobal(48); Marshal.StructureToPtr(Metadata(entry), pointer, false); }
            Check(CfUpdatePlaceholder(handle, pointer, identity, (uint)identity.Length, 0, 0, flags, 0, 0), "Update a placeholder");
        } finally { if (pointer != 0) Marshal.FreeHGlobal(pointer); }
    }

    /// <summary>A placeholder becomes a plain local file again (it must be fully on this PC).</summary>
    internal static void Revert(string path)
    {
        using var handle = Open(path, write: true);
        Check(CfRevertPlaceholder(handle, 0, 0), "Revert a placeholder");
    }

    /// <summary>Downloads the whole file now. Blocks until this client's own FETCH_DATA has delivered it.</summary>
    internal static void Hydrate(string path)
    {
        using var handle = Open(path, readData: true);
        Check(CfHydratePlaceholder(handle, 0, -1, 0, 0), "Download");
    }

    internal static void DehydrateFile(string path)
    {
        using var handle = Open(path, write: true);
        Check(CfDehydratePlaceholder(handle, 0, -1, 0, 0), "Free up space");
    }

    /// <summary>CF_PIN_STATE: 0 unspecified, 1 pinned, 2 unpinned.</summary>
    internal static void SetPinState(string path, int state, bool recurse)
    {
        using var handle = Open(path, write: true);
        Check(CfSetPinState(handle, state, recurse ? 1u : 0u, 0), "Change keep-offline");
    }

    internal static void Check(int result, string what)
    {
        if (result < 0) throw new IOException($"{what} failed (0x{result:X8}).", result);
    }

    [DllImport("cldapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern int CfConnectSyncRoot(string root, nint callbacks, nint context, uint flags, out long key);
    [DllImport("cldapi.dll", ExactSpelling = true)] [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern int CfDisconnectSyncRoot(long key);
    [DllImport("cldapi.dll", ExactSpelling = true)] [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern int CfExecute(ref CloudOperationInfo info, nint parameters);
    [DllImport("cldapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern int CfCreatePlaceholders(string baseDirectory, nint entries, uint count, uint flags, out uint processed);
    [DllImport("cldapi.dll", ExactSpelling = true)] [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern int CfGetPlaceholderInfo(SafeFileHandle handle, int infoClass, [Out] byte[] info, uint length, out uint returned);
    [DllImport("cldapi.dll", ExactSpelling = true)] [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern int CfConvertToPlaceholder(SafeFileHandle handle, byte[] identity, uint identityLength, uint flags, out long usn, nint overlapped);
    [DllImport("cldapi.dll", ExactSpelling = true)] [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern int CfUpdatePlaceholder(SafeFileHandle handle, nint metadata, byte[] identity, uint identityLength,
        nint dehydrateRanges, uint rangeCount, uint flags, nint usn, nint overlapped);
    [DllImport("cldapi.dll", ExactSpelling = true)] [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern int CfRevertPlaceholder(SafeFileHandle handle, uint flags, nint overlapped);
    [DllImport("cldapi.dll", ExactSpelling = true)] [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern int CfHydratePlaceholder(SafeFileHandle handle, long offset, long length, uint flags, nint overlapped);
    [DllImport("cldapi.dll", ExactSpelling = true)] [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern int CfDehydratePlaceholder(SafeFileHandle handle, long offset, long length, uint flags, nint overlapped);
    [DllImport("cldapi.dll", ExactSpelling = true)] [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern int CfSetPinState(SafeFileHandle handle, int state, uint flags, nint overlapped);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)] [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern SafeFileHandle CreateFileW(string path, uint access, uint share, nint security, uint disposition, uint flags, nint template);
}
