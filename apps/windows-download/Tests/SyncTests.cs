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
        foreach (var junk in new[] { "Thumbs.db", ".DS_Store", ".stfolder", ".stignore", "~$Report.docx", ".~ltsync-abc" })
            Assert(SyncRules.IsJunk(junk), junk + " was not treated as junk.");
        foreach (var name in new[] { "Report.docx", "~Report.docx", "Thumbs.db.txt" }) Assert(!SyncRules.IsJunk(name), name + " was treated as junk.");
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
        await using (var stream = await api.ReadRangeAsync("A/big.bin", "\"2000-5\"", 4096, 4096)) { }
        Assert(handler.Requests[^1].Headers.Range!.ToString() == "bytes=4096-8191", "Range header wrong.");
        try { await api.ReadRangeAsync("A/big.bin", "\"2000-4\"", 4096, 4096); throw new Exception("A changed file was read."); }
        catch (FilesApiException error) { Assert(error.Status == 412, "Changed version not reported as 412."); }
        try { await api.ReadRangeAsync("A/big.bin", "\"2000-5\"", 0, 4096); throw new Exception("A wrong range was read."); }
        catch (FilesApiException) { }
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
