using System.Net;
using System.Net.Http.Headers;
using System.Text;
using LedgeTop.WindowsDownload;
using LedgeTop.WindowsDownload.Sync;

internal static class SyncTests {
    public static IEnumerable<(string Name, Func<Task> Run)> Groups => [
        ("sync paths map between the local root and server paths, and nothing outside the root", Paths),
        ("sync skips OS junk and names Windows can't hold", Names),
        ("sync placeholder identity carries the server etag and path", Identity),
        ("sync API sends one auth header, ranges and preconditions, and checks the version it reads", Api),
        ("sync conflict names keep the extension and say who and when", ConflictNames),
        ("sync decisions per remote/local pair: create, update, upload, delete or keep a conflict copy", Decisions),
        ("sync 412 on upload keeps the local file as a new conflict copy and loses no local data", ConflictUpload),
        ("sync keep-offline folders: the topmost pinned folder owns activity and expires after the idle days", OfflineExpiry),
        ("sync download ranges: pages, end of file, invalid lengths, what is still owed after cancels, and which fetches a cancel reaches", FetchRanges),
        ("sync a download owes exactly the bytes asked for; only an accepted answer settles a part; a cancel mid-handover waits for it; no data once stopping began; an unknown refusal is tried once more, then exhausted; Windows' end is gone; a listing cancel is latched", FetchLedger),
        ("sync records: a check that began before a newer delete/move can't settle it; lifted pins and change numbers survive a restart; abandoned save bases lapse", StateRecords),
        ("sync retries back off from 5 seconds to at most 10 minutes", Backoff),
        ("sync an upload whose body stops moving fails as a network error instead of hanging", UploadStall),
        ("sync a stalled token, account check or error body, a slow 401 retry, or a download's error body fails within one limit as a network error", MetadataStall),
    ];
    private static void Assert(bool value, string message) { if (!value) throw new Exception(message); }

    private static Task Paths() {
        var root = Path.Combine(Path.GetTempPath(), "ltsync-root");
        Assert(SyncRules.ToRemote(root, root) == "", "The root isn't the server root.");
        Assert(SyncRules.ToRemote(root, Path.Combine(root, "Clients", "A", "x.txt")) == "Clients/A/x.txt", "Nested path mapped wrongly.");
        Assert(SyncRules.ToRemote(root, root + "-other" + Path.DirectorySeparatorChar + "x") is null, "A sibling folder counted as inside the root.");
        Assert(SyncRules.ToRemote(root, Path.Combine(root, "..", "x")) is null, "A path escaping the root was mapped.");
        Assert(SyncRules.ToLocal(root, "Clients/A/x.txt") == Path.Combine(root, "Clients", "A", "x.txt"), "Server path mapped wrongly.");
        Assert(SyncRules.Parent("Clients/A/x.txt") == "Clients/A" && SyncRules.Parent("x") == "", "Parent is wrong.");
        return Task.CompletedTask;
    }

    private static Task Names() {
        foreach (var junk in new[] { "Thumbs.db", ".DS_Store", ".stfolder", ".stignore", "~$Report.docx", ".~ltsync-abc", "~WRL0001.tmp", "~WRD0000.TMP" })
            Assert(SyncRules.IsJunk(junk), junk + " was not treated as junk.");
        foreach (var name in new[] { "Report.docx", "~Report.docx", "Thumbs.db.txt", "data.tmp" }) Assert(!SyncRules.IsJunk(name), name + " was treated as junk.");
        foreach (var bad in new[] { "a:b", "trailing.", "trailing ", "CON", "con.txt", "LPT1.log", "a?b", "tab\tname" })
            Assert(!SyncRules.IsWindowsName(bad), bad + " was accepted.");
        foreach (var good in new[] { "Report.docx", "CONSOLE.txt", "élévation map.tif", ".gitignore" }) Assert(SyncRules.IsWindowsName(good), good + " was refused.");
        return Task.CompletedTask;
    }

    private static Task Identity() {
        var identity = SyncRules.Identity("\"10-abc\"", "Clients/A/x.txt");
        Assert(SyncRules.EtagOf(identity) == "\"10-abc\"", "Etag lost from the identity.");
        Assert(Encoding.UTF8.GetString(identity).Contains("Clients/A/x.txt"), "Path missing from the identity.");
        Assert(SyncRules.Identity("\"1-2\"", new string('a', 5000)).Length <= 4000, "Identity exceeds the Cloud Files limit.");
        Assert(SyncRules.EtagOf("not json"u8) is null && SyncRules.EtagOf(SyncRules.Identity(null, "folder")) is null, "Bad identity produced an etag.");
        return Task.CompletedTask;
    }

    private static async Task Api() {
        var handler = new RecordingHandler();
        using var api = new FilesApi(new Uri("http://127.0.0.1:9/ignored/path"), "Cf-Access-Jwt-Assertion",
            (refresh, _) => Task.FromResult(refresh ? "fresh-token" : "token"), handler);
        handler.Reply = _ => Json(HttpStatusCode.OK, "{\"path\":\"A\",\"access\":\"edit\",\"entries\":[{\"name\":\"x.txt\",\"dir\":false,\"size\":3,\"mtime\":5,\"etag\":\"\\\"3-5\\\"\",\"access\":\"edit\"}]}");
        var listing = await api.ListAsync("A b/c");
        var request = handler.Requests[^1];
        Assert(request.RequestUri!.PathAndQuery == "/v1/list?path=A%20b%2Fc", "List URL is wrong: " + request.RequestUri);
        Assert(request.Headers.GetValues("Cf-Access-Jwt-Assertion").Single() == "token" && !request.Headers.Contains("cf-access-token"), "Auth header wrong.");
        Assert(listing.Entries is [{ Name: "x.txt", Etag: "\"3-5\"", Size: 3 }], "Listing parsed wrongly.");

        // A 401 refreshes the token once, then reports that sign-in is needed.
        handler.Reply = _ => Json(HttpStatusCode.Unauthorized, "{\"error\":\"unauthenticated\"}");
        try { await api.ListAsync(""); throw new Exception("401 was accepted."); } catch (LoginRequiredException) { }
        Assert(handler.Requests[^1].Headers.GetValues("Cf-Access-Jwt-Assertion").Single() == "fresh-token", "401 did not refresh the token.");

        // Preconditions: new files say If-None-Match, changes say If-Match; the server's 412 surfaces as such.
        handler.Reply = _ => Json(HttpStatusCode.OK, "{\"etag\":\"\\\"3-9\\\"\"}");
        using var body = new MemoryStream("abc"u8.ToArray());
        Assert(await api.PutAsync("A/x.txt", body, 3, null) == "\"3-9\"", "New etag lost.");
        Assert(handler.Requests[^1].Headers.GetValues("If-None-Match").Single() == "*" && !handler.Requests[^1].Headers.Contains("If-Match"), "New upload precondition wrong.");
        Assert(handler.Requests[^1].Headers.GetValues("X-Files-Client").Single() == "1", "Upload lacks the X-Files-Client header files-sync requires on changes.");
        Assert(!request.Headers.Contains("X-Files-Client"), "Reads should not send X-Files-Client.");
        Assert(handler.Bodies[^1] == "abc", "Upload body wrong.");
        await api.PutAsync("A/x.txt", body, 3, "\"3-5\"");
        Assert(handler.Requests[^1].Headers.GetValues("If-Match").Single() == "\"3-5\"" && !handler.Requests[^1].Headers.Contains("If-None-Match"), "Change precondition wrong.");
        handler.Reply = _ => Json(HttpStatusCode.PreconditionFailed, "{\"error\":\"changed\"}");
        try { await api.PutAsync("A/x.txt", body, 3, "\"3-5\""); throw new Exception("412 was accepted."); }
        catch (FilesApiException error) { Assert(error.Status == 412 && error.Code == "changed", "412 surfaced wrongly."); }

        // Ranged reads must come back as exactly that range of exactly that version.
        handler.Reply = request => {
            var response = new HttpResponseMessage(HttpStatusCode.PartialContent) { Content = new ByteArrayContent(new byte[4096]) };
            response.Headers.ETag = EntityTagHeaderValue.Parse("\"2000-5\"");
            response.Content.Headers.ContentRange = new ContentRangeHeaderValue(4096, 8191, 8192);
            return response;
        };
        await using (var stream = await api.ReadRangeAsync("A/big.bin", "\"2000-5\"", 4096, 4096, 8192)) { }
        Assert(handler.Requests[^1].Headers.Range!.ToString() == "bytes=4096-8191", "Range header wrong.");
        try { await api.ReadRangeAsync("A/big.bin", "\"2000-4\"", 4096, 4096, 8192); throw new Exception("A changed file was read."); }
        catch (FilesApiException error) { Assert(error.Status == 412, "Changed version not reported as 412."); }
        try { await api.ReadRangeAsync("A/big.bin", "\"2000-5\"", 0, 4096, 8192); throw new Exception("A wrong range was read."); }
        catch (FilesApiException) { }
        try { await api.ReadRangeAsync("A/big.bin", "\"2000-5\"", 4096, 4096, 9000); throw new Exception("A file of another size was read."); }
        catch (FilesApiException) { }
    }

    private static Task ConflictNames() {
        var when = new DateTime(2026, 12, 5, 14, 30, 0);
        Assert(SyncRules.ConflictName("Report.docx", "Ana Diaz", when) == "Report (conflict Ana Diaz 2026-12-05 1430).docx", "Conflict name wrong.");
        Assert(SyncRules.ConflictName("archive.tar.gz", "Ana", when) == "archive.tar (conflict Ana 2026-12-05 1430).gz", "Last extension not kept.");
        Assert(SyncRules.ConflictName(".gitignore", "Ana", when) == ".gitignore (conflict Ana 2026-12-05 1430)", "Dot file named wrongly.");
        Assert(SyncRules.ConflictName("x.txt", "a/b:c", when) == "x (conflict abc 2026-12-05 1430).txt", "Unsafe user characters kept.");
        Assert(SyncRules.IsWindowsName(SyncRules.ConflictName("x.txt", "", when)), "Empty user gives a bad name.");
        Assert(SyncRules.ConflictName("x.txt", "Ana", when, 2) == "x (conflict Ana 2026-12-05 1430 2).txt", "Second try not numbered.");
        var longest = new string('a', 300) + ".txt"; // every try stays distinct even when the name is shortened
        Assert(SyncRules.ConflictName(longest, new string('b', 300), when, 2) != SyncRules.ConflictName(longest, new string('b', 300), when, 3)
            && SyncRules.ConflictName(longest, new string('b', 300), when, 12).Contains("1430 12)"), "Shortening cut the try number.");
        // files-sync takes at most 255 UTF-8 bytes: long and multi-byte names are shortened, keeping the tag and extension.
        foreach (var name in new[] { new string('a', 250) + ".docx", new string('é', 200) + ".txt", "😀" + new string('ü', 140) + ".pdf" }) {
            var conflict = SyncRules.ConflictName(name, "Ana Diaz", when);
            Assert(Encoding.UTF8.GetByteCount(conflict) <= 255 && SyncRules.IsWindowsName(conflict) && conflict.Contains("(conflict Ana Diaz 2026-12-05 1430)")
                && conflict.EndsWith(Path.GetExtension(name), StringComparison.Ordinal) && !conflict.Contains('�'), "Long conflict name wrong: " + conflict);
        }
        return Task.CompletedTask;
    }

    private static Task Decisions() {
        RemoteEntry File(string name, string etag) => new(name, false, 1, 1, etag, "edit");
        LocalItem Placeholder(string name, string etag, bool inSync = true) => new(name, false, true, inSync, etag);
        var cases = new (RemoteEntry? Remote, LocalItem? Local, SyncAction Expected)[] {
            (File("a", "\"1\""), null, SyncAction.CreatePlaceholder),
            (File("a", "\"1\""), Placeholder("a", "\"1\""), SyncAction.None),
            (File("a", "\"2\""), Placeholder("a", "\"1\""), SyncAction.UpdatePlaceholder),
            (File("a", "\"2\""), Placeholder("a", "\"1\"", inSync: false), SyncAction.Upload), // its If-Match then finds the conflict
            (null, Placeholder("a", "\"1\""), SyncAction.DeleteLocal),
            (null, Placeholder("a", "\"1\"", inSync: false), SyncAction.ConflictCopy),
            (null, new LocalItem("a", false, false, false, null), SyncAction.Upload),
            (File("a", "\"1\""), new LocalItem("a", false, false, false, null), SyncAction.Upload),
            (new("d", true, 0, 1, null, "edit"), new LocalItem("d", true, true, false, null), SyncAction.None),
            (null, new LocalItem("d", true, true, true, null), SyncAction.DeleteLocal),
            (new("a", true, 0, 1, null, "edit"), Placeholder("a", "\"1\""), SyncAction.ReplaceType), // unchanged file, now a folder
            (new("a", true, 0, 1, null, "edit"), Placeholder("a", "\"1\"", inSync: false), SyncAction.Blocked), // changed here: kept
            (new("a", true, 0, 1, null, "edit"), new LocalItem("a", false, false, false, null), SyncAction.Blocked), // new here: kept
            (File("d", "\"1\""), new LocalItem("d", true, true, true, null), SyncAction.ReplaceType), // its contents are checked before it goes
            (File("d", "\"1\""), new LocalItem("d", true, false, false, null), SyncAction.Blocked),
        };
        foreach (var (remote, local, expected) in cases)
            Assert(SyncRules.Decide(remote, local) == expected, $"{remote?.Name ?? "-"}/{local?.Name ?? "-"}: {SyncRules.Decide(remote, local)} not {expected}.");
        var diff = SyncRules.Diff([File("Same.txt", "\"1\""), File("same.TXT", "\"9\""), File("Thumbs.db", "\"1\""), File("bad:name", "\"1\""), File("new", "\"1\"")],
            [Placeholder("same.txt", "\"1\""), new LocalItem("~$lock.docx", false, false, false, null)]);
        Assert(diff.Count == 2 && diff[0].Name == "new" && diff[0].Action == SyncAction.CreatePlaceholder
            && diff[1].Remote is null && diff[1].Local!.Name == "same.txt" && diff[1].Action == SyncAction.Ambiguous, "Two server names differing in capitals weren't held back.");
        var renamed = SyncRules.Diff([File("Report.txt", "\"1\"")], [Placeholder("report.TXT", "\"1\"")]);
        Assert(renamed.Single() is { Action: SyncAction.RenameLocal, Remote.Name: "Report.txt", Local.Name: "report.TXT" }, "A case-only server rename wasn't followed.");
        return Task.CompletedTask;
    }

    private static async Task ConflictUpload() {
        var root = Path.Combine(Path.GetTempPath(), "ltsync-conflict-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(Path.Combine(root, "A"));
        try {
            var original = Path.Combine(root, "A", "Report.txt");
            await File.WriteAllTextAsync(original, "my local change");
            var when = new DateTime(2026, 12, 5, 14, 30, 0);
            // A conflict copy of that name already exists locally; on the server the next name is taken too (412), the one after is free.
            await File.WriteAllTextAsync(Path.Combine(root, "A", SyncRules.ConflictName("Report.txt", "Ana", when)), "an older conflict copy");
            var taken = SyncRules.ConflictName("Report.txt", "Ana", when, 2);
            var handler = new RecordingHandler();
            // The server already has the second name with other bytes (412, then the listing proves it isn't ours); the third is free.
            handler.Reply = request => request.Method == HttpMethod.Get
                ? Json(HttpStatusCode.OK, "{\"path\":\"A\",\"access\":\"edit\",\"entries\":[{\"name\":\"" + taken + "\",\"dir\":false,\"size\":3,\"mtime\":1,\"etag\":\"\\\"o\\\"\"}]}")
                : request.RequestUri!.Query.Contains("1430%202") ? Json(HttpStatusCode.PreconditionFailed, "{\"error\":\"exists\"}")
                : Json(HttpStatusCode.OK, "{\"etag\":\"\\\"f-1\\\"\"}");
            using var api = new FilesApi(new Uri("http://127.0.0.1:9"), "Cf-Access-Jwt-Assertion", (_, _) => Task.FromResult("t"), handler);
            var converted = new List<string>();
            var pending = Path.Combine(Path.GetTempPath(), "ltsync-pending-" + Guid.NewGuid().ToString("N"));
            var mine = new List<string>();
            string copy;
            using var anchor = new CloudFilesApi.Anchor(root);
            try {
                var (kept, id) = await SyncEngine.KeepConflictCopyAsync(anchor, pending, "binding", original, "Ana", when, null, mine.Add, CancellationToken.None);
                Assert(Path.GetFileName(kept) == taken, "The copy didn't take the first free local name.");
                Assert(SyncEngine.PendingRecords(pending).Single().Record is { Binding: "binding", Original: "A/Report.txt", Length: 15 } r && r.Conflict == "A/" + taken,
                    "The pending record doesn't say what it keeps.");
                copy = await SyncEngine.PublishAsync(api, anchor, pending, id, (_, identity) => converted.Add(Encoding.UTF8.GetString(identity)), mine.Add, CancellationToken.None);
                Assert(!Directory.EnumerateFiles(pending).Any(), "The pending copy outlived the server's confirmation.");
            } finally { Directory.Delete(pending, recursive: true); }
            Assert(mine.Contains(original) && mine.Contains(copy), "The client's own renames weren't marked as its own.");
            Assert(Path.GetFileName(copy) == SyncRules.ConflictName("Report.txt", "Ana", when, 3), "Unexpected conflict name " + copy);
            Assert(await File.ReadAllTextAsync(copy) == "my local change", "Local bytes lost.");
            Assert(await File.ReadAllTextAsync(Path.Combine(root, "A", SyncRules.ConflictName("Report.txt", "Ana", when))) == "an older conflict copy", "Older copy overwritten.");
            var puts = handler.Requests.Where(r => r.Method == HttpMethod.Put).ToList();
            Assert(puts.All(r => r.Headers.GetValues("If-None-Match").Single() == "*" && !r.Headers.Contains("If-Match")),
                "A conflict copy was uploaded without If-None-Match or over the original.");
            Assert(puts.Count == 2 && handler.Bodies.Where(b => b.Length > 0).All(b => b == "my local change"), "Conflict upload attempts wrong.");
            Assert(handler.Requests.All(r => !r.RequestUri!.Query.Contains("path=A%2FReport.txt")), "The original server file was written.");
            Assert(converted is [var c] && SyncRules.EtagOf(Encoding.UTF8.GetBytes(c)) == "\"f-1\"" && c.Contains(Path.GetFileName(copy)),
                "The uploaded copy was not marked in sync with its new etag.");
            Assert(!File.Exists(original), "The original name was not left for the server version.");
        } finally { Directory.Delete(root, recursive: true); }
    }

    private static Task StateRecords() {
        var file = Path.Combine(Path.GetTempPath(), "ltsync-state-" + Guid.NewGuid().ToString("N") + ".json");
        try {
            var state = SyncState.Load(file, "b");
            state.Unsettle("A");
            var seen = state.UnsettledAt("A");      // a check begins
            state.Unsettle("A");                    // a newer change lands meanwhile
            state.Settle("A", seen);                // the older check passes
            Assert(state.Unsettled().SequenceEqual(["A"]), "An older check cleared a newer change.");
            state.Settle("A", 0);
            Assert(state.Unsettled().Count == 1, "A check with no change number cleared one.");
            state.Repin("A/p.txt", true);
            var now = DateTimeOffset.UtcNow;
            state.SetBase("A/old.docx", "\"1\"", now - TimeSpan.FromMinutes(5));
            state.SetBase("A/new.docx", "\"2\"", now, "3:4");
            state.Save(file);
            var loaded = SyncState.Load(file, "b");
            var number = loaded.UnsettledAt("A");
            loaded.Unsettle("B");
            Assert(number == state.UnsettledAt("A") && loaded.UnsettledAt("B") > number, "Change numbers didn't survive a restart, or restarted below them.");
            loaded.Settle("A", number);
            Assert(loaded.Unsettled().SequenceEqual(["B"]) && loaded.Repins().SequenceEqual(["A/p.txt"]), "A settled check or a lifted pin wasn't kept over a restart.");
            loaded.ExpireBases(now - TimeSpan.FromMinutes(2));
            Assert(loaded.Base("A/old.docx") is null && loaded.Base("A/new.docx") is { Replacement: "3:4" }, "An abandoned save base didn't lapse, or a live one lost its replacement.");
        } finally { File.Delete(file); }
        return Task.CompletedTask;
    }

    private static Task FetchLedger() {
        const int Refused = unchecked((int)0x80070057), Ended = unchecked((int)0x8007018E); // E_INVALIDARG; ERROR_CLOUD_FILE_REQUEST_CANCELED
        static SyncEngine.Fetch Make(long offset, long length, long size, Func<bool>? stopping = null) =>
            new(1, 1, SyncRules.FetchRange(offset, length, size)!.Value, (offset, Math.Min(size, offset + length)), size, new CancellationTokenSource(), stopping);
        // Asked for 5000..8000: owed exactly that, handed over as its page window.
        var f = Make(5000, 3000, 20000);
        Assert(f.Owed(0, 20000).SequenceEqual([(5000L, 8000L)]), "The debt isn't the exact bytes asked for.");
        var part = f.Reserve(f.Start, f.End);
        Assert(part == (4096, 8192) && f.Reserve(f.Start, f.End) is null, "A part wasn't reserved as its page window, or was handed out twice.");
        Assert(!f.Commit(part!.Value, Refused) && f.Owed(0, 20000).Count == 1, "A refused answer settled the part.");
        part = f.Reserve(f.Start, f.End);
        Assert(part == (4096, 8192) && f.Commit(part!.Value, 0) && f.Owed(0, 20000).Count == 0, "An accepted answer didn't settle the part.");
        // A cancel of exact bytes in the middle: only the pages still needed are handed over.
        f = Make(0, 16384, 16384);
        Assert(!f.Drop(4096, 8192), "A partial cancel ended the fetch.");
        part = f.Reserve(0, 16384);
        Assert(part == (0, 4096) && !f.Commit(part!.Value, 0), "The part before the cancel wasn't handed over alone.");
        Assert(f.Reserve(4096, 16384) == (8192, 16384), "The cancelled pages were handed over.");
        // A cancel while a part is being handed over: the fetch ends only after that part is answered.
        Assert(!f.Drop(0, 16384), "A cancel ended a fetch with a part still being handed over.");
        Assert(f.Commit((8192, 16384), Refused) && f.Owed(0, 16384).Count == 0, "After the cancel something was still owed.");
        // Stopping began (admission closed, before any token is cancelled), or Windows' cancel: no data part is claimed any
        // more; the failure answer still is.
        var stopping = false;
        f = Make(0, 8192, 8192, () => stopping);
        Assert(f.Reserve(0, 8192) == (0, 8192) && !f.Commit((0, 4096), 0), "Setup: a data part wasn't claimed before stop.");
        stopping = true;
        Assert(f.Reserve(0, 8192) is null && f.Reserve(0, 8192, data: false) == (4096, 8192), "Data was claimed after stopping began, or the failure answer wasn't.");
        f.Commit((4096, 8192), 0, failure: true);
        f = Make(0, 8192, 8192);
        f.Cancel.Cancel();
        Assert(f.Reserve(0, 8192) is null && f.Reserve(0, 8192, data: false) == (0, 8192), "Data was claimed after the cancel, or the failure answer wasn't.");
        // An unknown refusal is tried once more, then the fetch is exhausted (debt unpaid, not called gone).
        Assert(!f.Commit((0, 8192), Refused, failure: true) && !f.Exhausted && f.Reserve(0, 8192, data: false) == (0, 8192), "A refused failure answer wasn't tried again.");
        Assert(f.Commit((0, 8192), Refused, failure: true) && f.Exhausted && !f.Gone && f.Owed(0, 8192).Count == 1 && f.Reserve(0, 8192, data: false) is null,
            "A twice-refused answer was retried again, or was taken for a request Windows ended.");
        // Windows' own end of the request: gone at once, nothing more is sent.
        f = Make(0, 8192, 8192);
        Assert(f.Reserve(0, 8192, data: false) is { } last && f.Commit(last, Ended, failure: true) && f.Gone && f.Reserve(0, 8192, data: false) is null,
            "A request Windows ended was answered again.");
        // A listing's one answer: Windows' cancel during a claimed hand-over is latched, so a refused batch gets no fallback.
        var listing = new SyncEngine.Listing(1, 1, new CancellationTokenSource());
        Assert(listing.Claim() && !listing.End() && !listing.Claim(), "A cancel during a claimed hand-over let a fallback through.");
        listing = new SyncEngine.Listing(1, 1, new CancellationTokenSource());
        Assert(listing.End() && !listing.Claim(), "An answer was claimed after Windows' cancel.");
        listing = new SyncEngine.Listing(1, 1, new CancellationTokenSource());
        Assert(listing.Claim() && listing.Claim(), "With no cancel, the worker couldn't fall back after a refused batch.");
        return Task.CompletedTask;
    }

    private static Task FetchRanges() {
        const long Mb = 1 << 20;
        Assert(SyncRules.FetchRange(5000, 100, 3 * Mb + 123) == (4096, 8192), "Not widened to pages.");
        Assert(SyncRules.FetchRange(3 * Mb, SyncRules.ToEnd, 3 * Mb + 123) == (3 * Mb, 3 * Mb + 123), "End of file not to the last byte.");
        Assert(SyncRules.FetchRange(3 * Mb + 100, 10, 3 * Mb + 123) == (3 * Mb, 3 * Mb + 123), "A short tail isn't the file's end.");
        Assert(SyncRules.FetchRange(0, long.MaxValue, 10) == (0, 10), "An overlong length went past the file.");
        Assert(SyncRules.FetchRange(long.MaxValue - 10, 5, long.MaxValue) is { } big && big.End == long.MaxValue, "Overflow near the largest size.");
        foreach (var (offset, length, size) in new[] { (0L, 0L, 10L), (0L, -2L, 10L), (-1L, 5L, 10L), (10L, 1L, 10L), (0L, 1L, 0L) })
            Assert(SyncRules.FetchRange(offset, length, size) is null, $"Invalid request accepted: {offset}+{length} of {size}.");
        Assert(SyncRules.CancelRange(4096, SyncRules.ToEnd, 9000) == (4096, 9000) && SyncRules.CancelRange(0, 0, 9000) is null, "Cancel range wrong.");

        // Owed: a cancel in the middle leaves both sides; one covering the rest leaves nothing.
        Assert(SyncRules.Needed(0, 12288, [(4096, 8192)]).SequenceEqual([(0L, 4096L), (8192L, 12288L)]), "Middle cancel wrong.");
        Assert(SyncRules.Needed(4096, 12288, [(0, 8192), (8192, 20000)]).Count == 0, "Covered range still owed.");
        Assert(SyncRules.Needed(0, 8192, [(4096, 6000), (5000, 7000)]).SequenceEqual([(0L, 4096L), (7000L, 8192L)]), "Overlapping cancels wrong.");

        // Two overlapping requests of one transfer: a cancel naming one request reaches only it, and only the cancelled part.
        var fetches = new[] { (1L, 7L, 100L, 0L, 8192L), (2L, 7L, 200L, 4096L, 12288L), (3L, 8L, 300L, 0L, 8192L) };
        Assert(SyncRules.CancelScope(fetches, 7, 200, 4096, 8192).SequenceEqual([(2L, 4096L, 8192L)]), "A named cancel reached another request.");
        Assert(SyncRules.CancelScope(fetches, 7, 0, 6000, 7000).SequenceEqual([(1L, 6000L, 7000L), (2L, 6000L, 7000L)]),
            "An unnamed cancel didn't reach every overlapping fetch of the transfer (and no other transfer).");
        Assert(SyncRules.CancelScope(fetches, 7, 200, 0, 2048).Count == 0, "A named request was cancelled outside its range.");
        Assert(SyncRules.CancelScope(fetches, 7, 999, 0, 8192).Count == 0, "A cancel naming a finished request reached the others.");

        // What is handed to Windows: whole pages (or the file's end) around what is owed, never a page with nothing owed.
        const long Size = 20000;
        Assert(SyncRules.Submissions(SyncRules.Needed(0, 8192, [(4096, 6000), (5000, 7000)]), 0, 8192, Size).SequenceEqual([(0L, 8192L)]),
            "The unaligned remainder [7000, 8192) wasn't widened to its page.");
        Assert(SyncRules.Submissions([(0, 100), (9000, 9100)], 0, Size, Size).SequenceEqual([(0L, 4096L), (8192L, 12288L)]),
            "A page with nothing owed was sent, or a page wasn't whole.");
        Assert(SyncRules.Submissions([(16384, 19000)], 16384, Size, Size).SequenceEqual([(16384L, Size)]), "The last page didn't end at the file's end.");
        Assert(SyncRules.Submissions([(5000, 6000)], 0, 4096 * 2, Size).SequenceEqual([(4096L, 8192L)]), "A part wasn't kept in its window.");
        foreach (var (start, end) in SyncRules.Submissions([(1, 2), (4095, 4097), (12000, 19999)], 0, Size, Size))
            Assert(start % 4096 == 0 && (end % 4096 == 0 || end == Size), $"Unaligned submission [{start}, {end}).");
        return Task.CompletedTask;
    }

    private static Task Backoff() {
        Assert(SyncRules.Backoff(1) == TimeSpan.FromSeconds(5) && SyncRules.Backoff(2) == TimeSpan.FromSeconds(10), "Backoff doesn't start at 5 s and double.");
        Assert(SyncRules.IsSystemProgram(@"C:\Windows\System32\SearchProtocolHost.exe") && SyncRules.IsSystemProgram(null)
            && SyncRules.IsSystemProgram(@"\Device\HarddiskVolume3\Windows\System32\SearchProtocolHost.exe")
            && !SyncRules.IsSystemProgram(@"\Device\HarddiskVolume3\Program Files\App\app.exe")
            && SyncRules.IsSystemProgram(@"C:\ProgramData\Microsoft\Windows Defender\Platform\4.18\MsMpEng.exe")
            && !SyncRules.IsSystemProgram(@"C:\Program Files\Microsoft Office\root\Office16\WINWORD.EXE"), "System programs told apart wrongly.");
        Assert(SyncRules.Backoff(8) == TimeSpan.FromMinutes(10) && SyncRules.Backoff(1000) == TimeSpan.FromMinutes(10), "Backoff isn't capped at 10 minutes.");
        return Task.CompletedTask;
    }

    private static async Task UploadStall() {
        var limit = FilesApi.UploadIdleLimit;
        FilesApi.UploadIdleLimit = TimeSpan.FromMilliseconds(300);
        try {
            var handler = new StallingHandler();
            using var api = new FilesApi(new Uri("http://127.0.0.1:9"), "Cf-Access-Jwt-Assertion", (_, _) => Task.FromResult("t"), handler);
            var started = DateTime.UtcNow;
            try { await api.PutAsync("A/x.bin", new MemoryStream(new byte[200_000]), 200_000, null).WaitAsync(TimeSpan.FromSeconds(10)); throw new Exception("A stalled upload succeeded."); }
            catch (HttpRequestException) { }
            Assert(handler.Read > 0 && DateTime.UtcNow - started < TimeSpan.FromSeconds(5), "The stalled upload wasn't stopped by its inactivity limit.");
        } finally { FilesApi.UploadIdleLimit = limit; }
    }

    private static async Task MetadataStall() {
        var limit = FilesApi.MetadataLimit;
        FilesApi.MetadataLimit = TimeSpan.FromMilliseconds(300);
        try {
            async Task Fails(string what, Func<FilesApi> make, Func<FilesApi, Task>? call = null) {
                using var api = make();
                var started = DateTime.UtcNow;
                try { await (call ?? (a => a.ListAsync("A")))(api).WaitAsync(TimeSpan.FromSeconds(10)); throw new Exception(what + " succeeded."); }
                catch (HttpRequestException) { }
                Assert(DateTime.UtcNow - started < TimeSpan.FromSeconds(2), what + " wasn't stopped within one metadata limit.");
            }
            var origin = new Uri("http://127.0.0.1:9");
            await Fails("A stalled token", () => new FilesApi(origin, "h", async (_, cancel) => { await Task.Delay(Timeout.Infinite, cancel); return "t"; }, new MetadataHandler(false)));
            await Fails("A stalled account check", () => { var api = new FilesApi(origin, "h", (_, _) => Task.FromResult("t"), new MetadataHandler(false)); api.BindTo("u"); return api; });
            await Fails("A stalled error body", () => new FilesApi(origin, "h", (_, _) => Task.FromResult("t"), new MetadataHandler(true)));
            await Fails("A download's stalled error body", () => new FilesApi(origin, "h", (_, _) => Task.FromResult("t"), new MetadataHandler(true)),
                api => api.ReadRangeAsync("A/x.bin", "\"e\"", 0, 4096, 8192));
            // Each answer alone is inside the limit (200 ms of 300), but a 401 and its retry together aren't.
            await Fails("A slow 401 and a slow retry", () => new FilesApi(origin, "h", (_, _) => Task.FromResult("t"), new SlowHandler()));
        } finally { FilesApi.MetadataLimit = limit; }
    }

    // /v1/me never answers; any other request answers 500 with a body that never ends (or, with errorBody false, never answers).
    private sealed class MetadataHandler(bool errorBody) : HttpMessageHandler {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel) {
            if (!errorBody || request.RequestUri!.AbsolutePath == "/v1/me") { await Task.Delay(Timeout.Infinite, cancel); throw new InvalidOperationException(); }
            return new(HttpStatusCode.InternalServerError) { Content = new StreamContent(new EndlessStream()) };
        }
    }

    // Every answer takes 200 ms: a 401 first, then a listing.
    private sealed class SlowHandler : HttpMessageHandler {
        private int calls;
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel) {
            await Task.Delay(200, cancel);
            return Interlocked.Increment(ref calls) == 1 ? new(HttpStatusCode.Unauthorized) : Json(HttpStatusCode.OK, "{\"path\":\"A\",\"access\":\"edit\",\"entries\":[]}");
        }
    }

    private sealed class EndlessStream : Stream {
        public override bool CanRead => true; public override bool CanSeek => false; public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException(); public override long Position { get => 0; set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => ReadAsync(buffer, offset, count).GetAwaiter().GetResult();
        public override async Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancel) { await Task.Delay(Timeout.Infinite, cancel); return 0; }
        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancel = default) { await Task.Delay(Timeout.Infinite, cancel); return 0; }
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }

    // Reads part of an upload body, then waits for ever (as a server whose connection stopped taking bytes).
    private sealed class StallingHandler : HttpMessageHandler {
        public int Read;
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel) {
            var body = await request.Content!.ReadAsStreamAsync(cancel);
            Read = await body.ReadAsync(new byte[4096], cancel);
            await Task.Delay(Timeout.Infinite, cancel);
            throw new InvalidOperationException();
        }
    }

    private static Task OfflineExpiry() {
        Assert(SyncRules.TopPinned(["Clients/A", "Clients/A/Sub", "Jobs/X/Y", "jobs/x"]).SequenceEqual(["Clients/A", "jobs/x"]), "Top pinned folders wrong.");
        var pinned = new HashSet<string>(["Clients/A", "Clients/A/Sub"]);
        Assert(SyncRules.PinnedOwner("Clients/A/Sub/x.txt", pinned.Contains) == "Clients/A", "The topmost pinned folder doesn't own the activity.");
        Assert(SyncRules.PinnedOwner("Clients/A", pinned.Contains) == "Clients/A", "A pinned folder doesn't own itself.");
        Assert(SyncRules.PinnedOwner("Clients/B/x.txt", pinned.Contains) is null, "Unpinned path has an owner.");
        var start = new DateTimeOffset(2026, 12, 1, 9, 0, 0, TimeSpan.Zero);
        Assert(!SyncRules.IdleExpired(start, start.AddDays(14).AddMinutes(-1), 14), "Expired before the idle days.");
        Assert(SyncRules.IdleExpired(start, start.AddDays(14), 14) && SyncRules.IdleExpired(start, start.AddDays(3), 2), "Didn't expire after the idle days.");
        return Task.CompletedTask;
    }

    private static HttpResponseMessage Json(HttpStatusCode status, string json) =>
        new(status) { Content = new StringContent(json, Encoding.UTF8, "application/json") };

    private sealed class RecordingHandler : HttpMessageHandler {
        public Func<HttpRequestMessage, HttpResponseMessage> Reply = _ => new(HttpStatusCode.NotFound);
        public List<HttpRequestMessage> Requests { get; } = [];
        public List<string> Bodies { get; } = [];
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) {
            Requests.Add(request);
            Bodies.Add(request.Content is null ? "" : await request.Content.ReadAsStringAsync(cancellationToken));
            return Reply(request);
        }
    }
}
