using System.Text;
using System.Text.Json;

namespace LedgeTop.WindowsDownload.Sync;

/// <summary>What the client knows about one local item: a placeholder (with its server etag) or a plain local file.</summary>
public sealed record LocalItem(string Name, bool Dir, bool Placeholder, bool InSync, string? Etag);

/// <summary>What one name needs. <see cref="ReplaceType"/>: the server item became the other type and the local one is
/// unchanged, so it goes and the server's is shown. <see cref="Blocked"/>: types differ and the local item has changes (or
/// is new), so it is kept and reported. <see cref="RenameLocal"/>: the server spells the name with other capitals.
/// <see cref="Ambiguous"/>: the server has two names that differ only in capitals; neither is shown, and it is reported.</summary>
public enum SyncAction { None, CreatePlaceholder, UpdatePlaceholder, DeleteLocal, ConflictCopy, Upload, ReplaceType, Blocked, RenameLocal, Ambiguous }

/// <summary>Pure sync decisions, kept apart from Windows so the harness can check them.</summary>
public static class SyncRules
{
    private static readonly string[] Junk = ["thumbs.db", ".ds_store", ".stfolder", ".stignore"];
    private static readonly string[] Reserved = ["CON", "PRN", "AUX", "NUL",
        "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9"];

    /// <summary>OS and sync-tool junk, Office lock files ("~$...") and the temporary files programs save through ("~*.tmp",
    /// such as Word's ~WRL0001.tmp): never uploaded, and a rename into such a name stays on this PC.
    /// shortcut: Excel's extensionless 8-hex temp names aren't recognised (they'd sync briefly); add them if Excel saves misbehave.</summary>
    /// <summary>How long to wait before trying a failed item again: 5 s, doubling each time, at most 10 minutes.</summary>
    public static TimeSpan Backoff(int failures) => TimeSpan.FromSeconds(Math.Min(600, 5 * Math.Pow(2, Math.Clamp(failures, 1, 20) - 1)));

    /// <summary>A program in Windows' own folders or Defender's: its opens of a file aren't someone using it.</summary>
    public static bool IsSystemProgram(string? image)
    {
        if (string.IsNullOrEmpty(image)) return true; // unknown: not counted
        // Windows gives a device path (\Device\HarddiskVolume3\Windows\...): compared without its volume part.
        static string WithoutVolume(string path) =>
            path.StartsWith(@"\Device\", StringComparison.OrdinalIgnoreCase) && path.IndexOf('\\', 8) is var at and > 0 ? path[at..]
            : path.StartsWith(@"\??\", StringComparison.Ordinal) ? WithoutVolume(path[4..])
            : path.Length > 2 && path[1] == ':' ? path[2..] : path;
        string[] system = [Environment.GetFolderPath(Environment.SpecialFolder.Windows),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "Microsoft", "Windows Defender")];
        return system.Any(folder => folder.Length > 2
            && WithoutVolume(image).StartsWith(WithoutVolume(folder) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase));
    }

    /// <summary>Windows itself ended the callback request, so nothing more can be sent for it (winerror.h, as HRESULTs:
    /// ERROR_CLOUD_FILE_REQUEST_ABORTED 393, ERROR_CLOUD_FILE_REQUEST_CANCELED 398, ERROR_CLOUD_FILE_REQUEST_TIMEOUT 426).
    /// Any other refusal is not proof the request is gone.</summary>
    public static bool GoneRequest(int result) =>
        result is unchecked((int)0x80070189) or unchecked((int)0x8007018E) or unchecked((int)0x800701AA);

    public static bool IsJunk(string name) => name.StartsWith("~$", StringComparison.Ordinal)
        || (name.StartsWith('~') && name.EndsWith(".tmp", StringComparison.OrdinalIgnoreCase))
        || name.StartsWith(".~ltsync-", StringComparison.OrdinalIgnoreCase) || Junk.Contains(name.ToLowerInvariant());

    /// <summary>A server name Windows can hold as-is. Others (made on Linux) are skipped rather than renamed.</summary>
    public static bool IsWindowsName(string name) =>
        name.Length is > 0 and <= 255 && name.IndexOfAny(['\\', '/', ':', '*', '?', '"', '<', '>', '|']) < 0
        && !name.Any(char.IsControl) && name == name.TrimEnd(' ', '.')
        && !Reserved.Contains(name.Split('.')[0].TrimEnd(' '), StringComparer.OrdinalIgnoreCase);

    /// <summary>"Report.docx" becomes "Report (conflict Ana Diaz 2026-12-05 1430).docx"; the <paramref name="n"/>th try
    /// "Report (conflict Ana Diaz 2026-12-05 1430 2).docx". The time and number are never shortened, so every try is a new name.</summary>
    public static string ConflictName(string name, string user, DateTime localTime, int n = 1)
    {
        var extension = Path.GetExtension(name);
        var stem = name[..^extension.Length];
        if (stem.Length == 0) { stem = name; extension = ""; }
        var who = new string(user.Where(c => IsWindowsName(c.ToString()) || c == ' ').ToArray()).Trim();
        if (who.Length == 0) who = "user";
        var when = $"{localTime:yyyy-MM-dd HHmm}" + (n > 1 ? $" {n}" : "");
        // files-sync takes names up to 255 UTF-8 bytes (Windows 255 UTF-16 units): shorten the stem, then the name, then the extension.
        string Name() => $"{stem} (conflict {who} {when}){extension}";
        bool TooLong() => Encoding.UTF8.GetByteCount(Name()) > 255 || Name().Length > 255;
        while (TooLong() && stem.Length > 1) stem = Trim(stem);
        while (TooLong() && who.Length > 1) who = Trim(who);
        while (TooLong() && extension.Length > 0) extension = Trim(extension);
        return Name().TrimEnd(' ', '.');
    }

    /// <summary>Only a listing of a folder the person can edit shows everything in it; a "traverse" listing is filtered, and
    /// files-sync answers 404 for hidden and missing alike. So only an edit listing proves something is gone.</summary>
    public static bool ShowsEverything(RemoteListing listing) => listing.Access == "edit";

    private static string Trim(string text) => text[..^(text.Length > 1 && char.IsLowSurrogate(text[^1]) ? 2 : 1)];

    /// <summary>The server path for a local path under <paramref name="root"/>: "" for the root, null outside it.</summary>
    public static string? ToRemote(string root, string fullPath)
    {
        root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(root));
        var full = Path.TrimEndingDirectorySeparator(Path.GetFullPath(fullPath));
        if (string.Equals(full, root, StringComparison.OrdinalIgnoreCase)) return "";
        if (!full.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) return null;
        return full[(root.Length + 1)..].Replace(Path.DirectorySeparatorChar, '/');
    }

    public static string ToLocal(string root, string remote) =>
        remote.Length == 0 ? root : Path.Combine(root, remote.Replace('/', Path.DirectorySeparatorChar));

    public static string Parent(string remote) => remote.LastIndexOf('/') is var i and >= 0 ? remote[..i] : "";

    /// <summary>The placeholder identity: the server etag and the path it was made for (the path is informational).</summary>
    public static byte[] Identity(string? etag, string path)
    {
        var bytes = JsonSerializer.SerializeToUtf8Bytes(new IdentityBlob(etag, path));
        return bytes.Length <= 4000 ? bytes : JsonSerializer.SerializeToUtf8Bytes(new IdentityBlob(etag, null));
    }

    public static string? EtagOf(ReadOnlySpan<byte> identity)
    {
        try { return JsonSerializer.Deserialize<IdentityBlob>(identity)?.Etag; }
        catch (JsonException) { return null; }
    }

    private sealed record IdentityBlob(string? Etag, string? Path);

    /// <summary>What one remote/local pair needs. Remote-only, local-only, changed on either side, or both.</summary>
    public static SyncAction Decide(RemoteEntry? remote, LocalItem? local)
    {
        if (local is null) return remote is null ? SyncAction.None : SyncAction.CreatePlaceholder;
        if (remote is not null && remote.Dir != local.Dir)
            return local.Placeholder && (local.Dir || local.InSync) ? SyncAction.ReplaceType : SyncAction.Blocked; // a folder's changes are checked before it goes
        if (!local.Placeholder) return SyncAction.Upload; // new locally (or a same-named new file on both sides: the upload sorts it out)
        if (remote is null) return local.Dir || local.InSync ? SyncAction.DeleteLocal : SyncAction.ConflictCopy;
        if (local.Dir) return SyncAction.None;
        if (!local.InSync) return SyncAction.Upload; // the upload's If-Match finds a remote change and keeps a conflict copy
        return remote.Etag == local.Etag ? SyncAction.None : SyncAction.UpdatePlaceholder;
    }

    /// <summary>Pairs one folder's listing with its local items by Windows (case-insensitive) name. Junk and names Windows
    /// can't hold are skipped. Two server names that differ only in capitals are <see cref="SyncAction.Ambiguous"/> (the
    /// local item, if any, is kept as it is); a local name spelled with other capitals than the server's is
    /// <see cref="SyncAction.RenameLocal"/> first (the next comparison decides the rest).</summary>
    public static List<(string Name, RemoteEntry? Remote, LocalItem? Local, SyncAction Action)> Diff(
        IEnumerable<RemoteEntry> remote, IEnumerable<LocalItem> local)
    {
        var groups = remote.Where(entry => !IsJunk(entry.Name) && IsWindowsName(entry.Name))
            .GroupBy(entry => entry.Name, StringComparer.OrdinalIgnoreCase).ToList();
        var remotes = groups.Where(g => g.Count() == 1).ToDictionary(g => g.Key, g => g.Single(), StringComparer.OrdinalIgnoreCase);
        var ambiguous = groups.Where(g => g.Count() > 1).Select(g => g.Key).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var locals = local.Where(item => !IsJunk(item.Name)).ToDictionary(item => item.Name, StringComparer.OrdinalIgnoreCase);
        return remotes.Keys.Union(locals.Keys, StringComparer.OrdinalIgnoreCase).Union(ambiguous, StringComparer.OrdinalIgnoreCase)
            .Order(StringComparer.OrdinalIgnoreCase)
            .Select(name => (name, Remote: remotes.GetValueOrDefault(name), Local: locals.GetValueOrDefault(name)))
            .Select(pair => (pair.name, pair.Remote, pair.Local,
                ambiguous.Contains(pair.name) ? SyncAction.Ambiguous
                : pair.Remote is { } r && pair.Local is { } l && r.Name != l.Name && r.Dir == l.Dir ? SyncAction.RenameLocal
                : Decide(pair.Remote, pair.Local))).ToList();
    }

    /// <summary>Pinned folders that have no pinned folder above them: the unit that is kept offline or expires.</summary>
    public static List<string> TopPinned(IEnumerable<string> pinned)
    {
        var set = pinned.ToHashSet(StringComparer.OrdinalIgnoreCase);
        return set.Where(path => !Ancestors(path).Any(set.Contains)).Order(StringComparer.OrdinalIgnoreCase).ToList();
    }

    /// <summary>The topmost pinned folder holding <paramref name="path"/> (itself included), or null.</summary>
    public static string? PinnedOwner(string path, Func<string, bool> isPinned) =>
        Ancestors(path).Reverse().Append(path).FirstOrDefault(p => p.Length > 0 && isPinned(p));

    private static IEnumerable<string> Ancestors(string path)
    {
        for (var parent = Parent(path); parent.Length > 0; parent = Parent(parent)) yield return parent;
    }

    public static bool IdleExpired(DateTimeOffset lastActivity, DateTimeOffset now, int idleDays) =>
        now - lastActivity >= TimeSpan.FromDays(idleDays);

    /// <summary>One Windows FILETIME from the server's nanoseconds since 1970.</summary>
    public static long FileTime(long unixNanoseconds) => unixNanoseconds / 100 + 116444736000000000L;

    /// <summary>CF_EOF: a length meaning "to the end of the file".</summary>
    public const long ToEnd = -1;
    private const long Page = 4096;

    /// <summary>
    /// The range a FETCH_DATA must answer with: [offset, offset+length) widened to 4 KiB pages, ending on a page or at the
    /// end of the file, and never past it. Null when the request isn't a valid nonempty range of this file (only
    /// <see cref="ToEnd"/> means "to the end"; any other negative or zero length is invalid).
    /// </summary>
    public static (long Start, long End)? FetchRange(long offset, long length, long fileSize)
    {
        if (fileSize <= 0 || offset < 0 || offset >= fileSize) return null;
        if (length == ToEnd) length = fileSize - offset;
        if (length <= 0) return null;
        var end = length > fileSize - offset ? fileSize : offset + length; // no overflow: compared before adding
        var up = end > fileSize - (Page - 1) ? fileSize : (end + Page - 1) & ~(Page - 1);
        return (offset & ~(Page - 1), Math.Min(up, fileSize));
    }

    /// <summary>A cancelled range: like <see cref="FetchRange"/>, but not widened (Windows names the bytes it no longer needs).</summary>
    public static (long Start, long End)? CancelRange(long offset, long length, long fileSize)
    {
        if (fileSize <= 0 || offset < 0 || offset >= fileSize) return null;
        if (length == ToEnd) length = fileSize - offset;
        if (length <= 0) return null;
        return (offset, length > fileSize - offset ? fileSize : offset + length);
    }

    /// <summary>The parts of [from, to) not covered by any cancelled range, in order: what is still owed to Windows.</summary>
    public static List<(long Start, long End)> Needed(long from, long to, IEnumerable<(long Start, long End)> cancelled)
    {
        var parts = new List<(long, long)>();
        var at = from;
        foreach (var (start, end) in cancelled.Where(c => c.End > from && c.Start < to).OrderBy(c => c.Start)) {
            if (start > at) parts.Add((at, Math.Min(start, to)));
            at = Math.Max(at, end);
            if (at >= to) break;
        }
        if (at < to) parts.Add((at, to));
        return parts;
    }

    /// <summary>
    /// What may be handed to Windows for the bytes still <paramref name="owed"/> within [<paramref name="from"/>,
    /// <paramref name="to"/>): each owed part widened to whole 4 KiB pages (the last one may end at the end of the file),
    /// kept inside that window, joined where they touch. A page with no owed byte in it is never sent. Windows takes
    /// extra bytes on success and needs page-aligned offsets and lengths on success and failure alike.
    /// <paramref name="from"/> must be page-aligned.
    /// </summary>
    public static List<(long Start, long End)> Submissions(IEnumerable<(long Start, long End)> owed, long from, long to, long fileSize)
    {
        var parts = new List<(long Start, long End)>();
        foreach (var (start, end) in owed.Where(o => o.End > o.Start).OrderBy(o => o.Start)) {
            var down = Math.Max(from, start & ~(Page - 1));
            var up = Math.Min(to, end > fileSize - (Page - 1) ? fileSize : (end + Page - 1) & ~(Page - 1));
            if (up <= down) continue;
            if (parts.Count > 0 && down <= parts[^1].End) parts[^1] = (parts[^1].Start, Math.Max(parts[^1].End, up));
            else parts.Add((down, up));
        }
        return parts;
    }

    /// <summary>
    /// Which running fetches a CANCEL_FETCH_DATA reaches, and the part of each it cancels. A cancel naming a request reaches
    /// only that request, and nothing once it has finished; a cancel naming none reaches every fetch of the same transfer
    /// that overlaps the range. A fetch is only ever cancelled within the cancelled range.
    /// </summary>
    public static List<(long Id, long Start, long End)> CancelScope(IEnumerable<(long Id, long Transfer, long Request, long Start, long End)> fetches,
        long transfer, long request, long start, long end)
    {
        var live = fetches.Where(f => f.Transfer == transfer && (request == 0 || f.Request == request)).ToList();
        return live.Where(f => f.End > start && f.Start < end).Select(f => (f.Id, Math.Max(f.Start, start), Math.Min(f.End, end))).ToList();
    }
}
