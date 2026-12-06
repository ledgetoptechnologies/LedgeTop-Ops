using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace LedgeTop.WindowsDownload.Sync;

/// <summary>The local state of one placeholder: pin state (CF_PIN_STATE), whether Windows still marks it in sync, its server etag.</summary>
internal sealed record PlaceholderInfo(int PinState, bool InSync, string? Etag);

/// <summary>A link (symlink, junction or other non-cloud reparse point), or a path that resolves outside the sync root.</summary>
public sealed class LinkRefusedException(string name) : IOException($"\"{name}\" is a link or leads outside the Ledge Top folder, so it isn't synced.");

[StructLayout(LayoutKind.Sequential)]
internal struct CloudOperationInfo {
    internal uint StructSize;
    internal int Type;
    internal long ConnectionKey, TransferKey;
    internal nint CorrelationVector, SyncStatus;
    internal long RequestKey;
}

/// <summary>
/// A thin wrapper over the Windows Cloud Files API (cldapi.dll), x64 only. Callback and operation structures are read
/// and written by their documented offsets (https://learn.microsoft.com/windows/win32/api/cfapi/), checked in AssertAbi.
/// Every file or folder is opened through <see cref="Open"/>, which never follows a link and refuses anything outside the root.
/// </summary>
internal static class CloudFilesApi
{
    internal const int Ok = 0;
    internal const int NetworkUnavailable = unchecked((int)0xC000CF11), Unsuccessful = unchecked((int)0xC000CF12),
        AccessDenied = unchecked((int)0xC000CF18), Canceled = unchecked((int)0xC000CF1B);
    internal const FileAttributes Pinned = (FileAttributes)0x80000, Unpinned = (FileAttributes)0x100000,
        Dehydrated = (FileAttributes)0x400000; // FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS: the bytes are not on this PC
    private const int NotACloudFile = unchecked((int)0x80070178), AlreadyExists = unchecked((int)0x800700B7);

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
        if (IntPtr.Size != 8 || Marshal.SizeOf<CloudOperationInfo>() != 48
            || Marshal.OffsetOf<CloudOperationInfo>(nameof(CloudOperationInfo.TransferKey)).ToInt32() != 16
            || Marshal.OffsetOf<CloudOperationInfo>(nameof(CloudOperationInfo.RequestKey)).ToInt32() != 40
            || Marshal.SizeOf<FsMetadata>() != 48 || Marshal.SizeOf<PlaceholderCreateInfo>() != 88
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
        private bool disconnected;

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

        /// <summary>Returns once Windows has finished calling back. If it refuses, the callbacks stay alive (and this throws).</summary>
        public void Dispose()
        {
            if (disconnected) return;
            var result = CfDisconnectSyncRoot(key);
            if (result < 0) {
                GCHandle.Alloc(rooted); // still connected: Windows may call these, so they must never be collected
                Check(result, "Disconnect the sync root");
            }
            disconnected = true;
            Marshal.FreeHGlobal(table);
            GC.KeepAlive(rooted);
        }
    }

    private static int Execute(CallbackInfo callback, Operation type, int paramSize, Action<nint> fill, Action<nint>? read = null)
    {
        var info = new CloudOperationInfo { StructSize = 48, Type = (int)type, ConnectionKey = callback.Connection,
            TransferKey = callback.Transfer, RequestKey = callback.Request };
        var parameters = Marshal.AllocHGlobal(64);
        try {
            for (var i = 0; i < 64; i += 8) Marshal.WriteInt64(parameters, i, 0);
            Marshal.WriteInt32(parameters, 0, paramSize);
            fill(parameters);
            var result = CfExecute(ref info, parameters);
            if (result >= 0) read?.Invoke(parameters);
            return result;
        } finally { Marshal.FreeHGlobal(parameters); }
    }

    internal static int TransferData(CallbackInfo callback, int status, nint buffer, long offset, long length) =>
        Execute(callback, Operation.TransferData, 40, p => {
            Marshal.WriteInt32(p, 12, status); Marshal.WriteIntPtr(p, 16, buffer); Marshal.WriteInt64(p, 24, offset); Marshal.WriteInt64(p, 32, length);
        });

    /// <summary>Answers FETCH_PLACEHOLDERS with the whole folder, which then counts as populated (no further fetch).
    /// Throws unless Windows took every entry (one that already exists counts as taken).</summary>
    internal static void TransferPlaceholders(CallbackInfo callback, string parentRemote, IReadOnlyList<RemoteEntry> entries)
    {
        using var batch = new Batch(parentRemote, entries);
        var processed = -1;
        Check(Execute(callback, Operation.TransferPlaceholders, 40, p => {
            Marshal.WriteInt32(p, 8, 2); // CF_OPERATION_TRANSFER_PLACEHOLDERS_FLAG_DISABLE_ON_DEMAND_POPULATION
            Marshal.WriteInt32(p, 12, Ok); Marshal.WriteInt64(p, 16, entries.Count);
            Marshal.WriteIntPtr(p, 24, batch.Array); Marshal.WriteInt32(p, 32, entries.Count);
        }, p => processed = Marshal.ReadInt32(p, 36)), "Show folder contents");
        for (var i = 0; i < entries.Count; i++) {
            var result = Marshal.ReadInt32(batch.Array, 88 * i + 72);
            if (result != AlreadyExists) Check(result, "Show " + entries[i].Name);
        }
        if (processed != entries.Count) throw new IOException($"Windows took {processed} of {entries.Count} items.");
    }

    /// <summary>Fails a FETCH_PLACEHOLDERS request (no entries).</summary>
    internal static int RefusePlaceholders(CallbackInfo callback, int status) =>
        Execute(callback, Operation.TransferPlaceholders, 40, p => Marshal.WriteInt32(p, 12, status));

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
                    Result = Unsuccessful,
                }, Array + 88 * i, false);
            }
        }

        private nint Own(nint pointer) { owned.Add(pointer); return pointer; }
        public void Dispose() { foreach (var pointer in owned) Marshal.FreeHGlobal(pointer); }
    }

    internal const uint ReadAttributes = 0x80, ReadData = 0x1, WriteData = 0x2, WriteAttributes = 0x100, Delete = 0x10000;
    internal const uint ShareNone = 0, ShareRead = 1, ShareAll = 7;

    /// <summary>
    /// Opens an item inside <paramref name="root"/> (a <see cref="FinalPath"/>) without following a link at the end of the
    /// path, and refuses it unless it is a plain item or a cloud placeholder that really lives under the root (so a junction
    /// higher up can't lead out either). <see cref="ShareNone"/> fails while anyone else has the file open. Opening without
    /// <see cref="ReadData"/> doesn't download a placeholder.
    /// </summary>
    internal static SafeFileHandle Open(string path, string root, uint access = ReadAttributes, uint share = ShareAll)
    {
        var handle = CreateFileW(path, access | ReadAttributes, share, 0, 3 /* OPEN_EXISTING */,
            0x02000000 /* BACKUP_SEMANTICS: folders too */ | 0x00200000 /* OPEN_REPARSE_POINT */, 0);
        if (handle.IsInvalid) throw new IOException("Open " + Path.GetFileName(path), Marshal.GetHRForLastWin32Error());
        try {
            if (!GetFileInformationByHandleEx(handle, 9 /* FileAttributeTagInfo */, out var tag, 8))
                throw new IOException("Read " + Path.GetFileName(path), Marshal.GetHRForLastWin32Error());
            // IO_REPARSE_TAG_CLOUD..CLOUD_F (0x9000x01A) are placeholders; every other reparse point is a link of some kind.
            if ((tag.Attributes & 0x400) != 0 && (tag.ReparseTag & 0xFFFF0FFF) != 0x9000001A) throw new LinkRefusedException(Path.GetFileName(path));
            var final = FinalPath(handle);
            if (!final.Equals(root, StringComparison.OrdinalIgnoreCase) && !final.StartsWith(root + "\\", StringComparison.OrdinalIgnoreCase))
                throw new LinkRefusedException(Path.GetFileName(path));
            return handle;
        } catch { handle.Dispose(); throw; }
    }

    /// <summary>Where an open handle really is, as "\\?\C:\...".</summary>
    internal static string FinalPath(SafeFileHandle handle)
    {
        var buffer = new char[32768];
        var length = GetFinalPathNameByHandleW(handle, buffer, (uint)buffer.Length, 0);
        if (length == 0 || length >= buffer.Length) throw new IOException("Resolve a path", Marshal.GetHRForLastWin32Error());
        return Path.TrimEndingDirectorySeparator(new string(buffer, 0, (int)length));
    }

    /// <summary>The root's own final path. It must be the path as given: a root reached through a link is refused.</summary>
    internal static string RootFinalPath(string root)
    {
        root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(root));
        using var handle = CreateFileW(root, ReadAttributes, ShareAll, 0, 3, 0x02000000 | 0x00200000, 0);
        if (handle.IsInvalid) throw new IOException("Open the sync root", Marshal.GetHRForLastWin32Error());
        var final = FinalPath(handle);
        if (!final.Equals(@"\\?\" + root, StringComparison.OrdinalIgnoreCase)) throw new LinkRefusedException(root);
        if (!GetFileInformationByHandleEx(handle, 9, out var tag, 8) || (tag.Attributes & 0x10) == 0) throw new LinkRefusedException(root);
        if ((tag.Attributes & 0x400) != 0 && (tag.ReparseTag & 0xFFFF0FFF) != 0x9000001A) throw new LinkRefusedException(root);
        return final;
    }

    /// <summary>True when any existing part of a control path (state, pending copies) is a link.</summary>
    internal static bool LinkOnPath(string path)
    {
        for (string? part = Path.GetFullPath(path); part is not null; part = Path.GetDirectoryName(part)) {
            try { if ((File.GetAttributes(part) & FileAttributes.ReparsePoint) != 0) return true; }
            catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException) { }
        }
        return false;
    }

    /// <summary>Null when the item is not a placeholder (a new local file or folder).</summary>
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

    internal const uint VerifyInSync = 0x1, MarkInSync = 0x2, Dehydrate = 0x4, DisableOnDemandPopulation = 0x10;

    /// <summary>New identity (and, with a server entry, new size and times) for an existing placeholder. With
    /// <see cref="Dehydrate"/> the handle must be exclusive (<see cref="ShareNone"/>).</summary>
    internal static void Update(SafeFileHandle handle, byte[] identity, uint flags, RemoteEntry? entry = null)
    {
        nint pointer = 0;
        try {
            if (entry is not null) { pointer = Marshal.AllocHGlobal(48); Marshal.StructureToPtr(Metadata(entry), pointer, false); }
            Check(CfUpdatePlaceholder(handle, pointer, identity, (uint)identity.Length, 0, 0, flags, 0, 0), "Update a placeholder");
        } finally { if (pointer != 0) Marshal.FreeHGlobal(pointer); }
    }

    /// <summary>A placeholder becomes a plain local file again (it must be fully on this PC).</summary>
    internal static void Revert(SafeFileHandle handle) => Check(CfRevertPlaceholder(handle, 0, 0), "Revert a placeholder");

    /// <summary>Downloads the whole file now (the handle needs <see cref="ReadData"/>). Blocks until this client's own FETCH_DATA has delivered it.</summary>
    internal static void Hydrate(SafeFileHandle handle) => Check(CfHydratePlaceholder(handle, 0, -1, 0, 0), "Download");

    /// <summary>Frees the local bytes. The handle must be exclusive (<see cref="ShareNone"/>), so nobody is reading or saving.</summary>
    internal static void DehydrateFile(SafeFileHandle handle) => Check(CfDehydratePlaceholder(handle, 0, -1, 0, 0), "Free up space");

    /// <summary>Deletes the item when the handle (opened with <see cref="Delete"/>) closes; a folder must be empty.</summary>
    internal static void DeleteOnClose(SafeFileHandle handle)
    {
        byte delete = 1;
        if (!SetFileInformationByHandle(handle, 4 /* FileDispositionInfo */, ref delete, 1))
            throw new IOException("Delete", Marshal.GetHRForLastWin32Error());
    }

    /// <summary>CF_PIN_STATE: 0 unspecified, 1 pinned, 2 unpinned.</summary>
    internal static void SetPinState(SafeFileHandle handle, int state, bool recurse) =>
        Check(CfSetPinState(handle, state, recurse ? 1u : 0u, 0), "Change keep-offline");

    internal static void Check(int result, string what)
    {
        if (result < 0) throw new IOException($"{what} failed (0x{result:X8}).", result);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct AttributeTagInfo { internal uint Attributes, ReparseTag; }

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
    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)] [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int infoClass, out AttributeTagInfo info, uint size);
    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)] [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetFileInformationByHandle(SafeFileHandle handle, int infoClass, ref byte info, uint size);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)] [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, [Out] char[] buffer, uint length, uint flags);
}
