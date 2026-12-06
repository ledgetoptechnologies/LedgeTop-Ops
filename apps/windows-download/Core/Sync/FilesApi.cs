using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;

namespace LedgeTop.WindowsDownload.Sync;

public sealed record RemoteEntry(string Name, bool Dir, long Size, long Mtime, string? Etag, string? Access);
public sealed record RemoteListing(string Path, string? Access, IReadOnlyList<RemoteEntry> Entries);
public sealed record RemoteUser(string Id, string Email, string Name);

/// <summary>A files-sync error reply. <see cref="Code"/> is the server's short reason, such as "granted-folder".</summary>
public sealed class FilesApiException(int status, string code) : Exception($"files-sync answered {status} {code}")
{
    public int Status { get; } = status;
    public string Code { get; } = code;
}

/// <summary>The sign-in now belongs to a different person than the one this folder syncs for. Nothing more is sent.</summary>
public sealed class AccountChangedException() : Exception("Signed in as a different account than this folder belongs to.");

/// <summary>
/// The files-sync API (apps/files-sync). Paths use '/' and are relative to the dataset root. Each request carries one
/// auth header: the Access token as cf-access-token through the Cloudflare edge, or, in developer builds only, a local
/// test token as Cf-Access-Jwt-Assertion straight to a local server. Tokens are never logged or stored by this class.
/// </summary>
public sealed class FilesApi : IDisposable
{
    private readonly HttpClient http;
    private readonly Uri origin;
    private readonly string header;
    private readonly Func<bool, CancellationToken, Task<string>> token;
    private string? boundUser, verifiedToken;
    private volatile bool accountChanged;
    private int renew;

    /// <summary>The next request asks for a fresh token (after an explicit sign-in) instead of a cached one.</summary>
    public void Renew() => Interlocked.Exchange(ref renew, 1);

    /// <summary>The server origin every request goes to.</summary>
    public Uri Origin => origin;

    /// <param name="token">Returns the current token; true asks for a fresh one after a 401.</param>
    public FilesApi(Uri origin, string header, Func<bool, CancellationToken, Task<string>> token, HttpMessageHandler? handler = null)
    {
        this.origin = new Uri(origin.GetLeftPart(UriPartial.Authority));
        this.header = header; this.token = token;
        http = new HttpClient(handler ?? new SocketsHttpHandler { AllowAutoRedirect = false, UseCookies = false, UseProxy = true }) {
            // No overall timeout, so multi-GB transfers finish. Requests without a body (listings, deletes, moves, range
            // headers) get MetadataLimit; an upload fails once its body stops moving for UploadIdleLimit; a download body is
            // bounded by inactivity in the engine.
            Timeout = Timeout.InfiniteTimeSpan,
        };
    }

    /// <summary>Production: the Access token from cloudflared's cache, reused for two minutes and refreshed after a 401.</summary>
    public static FilesApi WithAccess(Uri origin, CloudflareAccessSession session, HttpMessageHandler? handler = null)
    {
        string? cached = null; var at = DateTime.MinValue; var gate = new SemaphoreSlim(1, 1);
        return new FilesApi(origin, "cf-access-token", async (refresh, cancel) => {
            await gate.WaitAsync(cancel);
            try {
                if (refresh || cached is null || DateTime.UtcNow - at > TimeSpan.FromMinutes(2)) {
                    cached = await session.GetTokenAsync(cancel); at = DateTime.UtcNow;
                }
                return cached;
            } finally { gate.Release(); }
        }, handler);
    }

    /// <summary>Developer builds only: a test token read from a local file (never through a link), sent directly to a local server.</summary>
    public static FilesApi WithTokenFile(Uri origin, string path) =>
        new(origin, "Cf-Access-Jwt-Assertion", async (_, cancel) =>
            CloudFilesApi.LinkOnPath(path) ? throw new LinkRefusedException(Path.GetFileName(path)) : (await File.ReadAllTextAsync(path, cancel)).Trim());

    private Uri Url(string route, string path, string? to = null) =>
        new(origin, route + "?path=" + Uri.EscapeDataString(path) + (to is null ? "" : "&to=" + Uri.EscapeDataString(to)));

    /// <summary>How long a request without a body may take to answer before it counts as a network failure. Under Windows'
    /// 60-second callback timeout, so a listing answered late is still answered to Windows.</summary>
    public static TimeSpan MetadataLimit { get; set; } = TimeSpan.FromSeconds(40);

    /// <summary>How long an upload may go without sending a byte (or, once sent, without an answer) before it fails.</summary>
    public static TimeSpan UploadIdleLimit { get; set; } = TimeSpan.FromMinutes(2);

    private async Task<HttpResponseMessage> SendAsync(Func<HttpRequestMessage> make, CancellationToken cancel,
        HttpCompletionOption completion = HttpCompletionOption.ResponseContentRead)
    {
        using var bounded = CancellationTokenSource.CreateLinkedTokenSource(cancel);
        try { return await SendOnceAsync(make, bounded, completion); }
        catch (OperationCanceledException) when (!cancel.IsCancellationRequested) {
            throw new HttpRequestException("files-sync didn't answer in time.");
        }
    }

    private async Task<HttpResponseMessage> SendOnceAsync(Func<HttpRequestMessage> make, CancellationTokenSource bounded, HttpCompletionOption completion)
    {
        var cancel = bounded.Token;
        // One MetadataLimit for the whole call (a 401 retry, its new token, the account check, headers, an error body);
        // only the time a request body is being sent is left to its own idle limit.
        var spent = System.Diagnostics.Stopwatch.StartNew();
        void Arm() => bounded.CancelAfter(MetadataLimit > spent.Elapsed ? MetadataLimit - spent.Elapsed : TimeSpan.Zero);
        for (var attempt = 0; ; attempt++) {
            if (accountChanged) throw new AccountChangedException();
            Arm();
            var value = await token(attempt > 0 || Interlocked.Exchange(ref renew, 0) == 1, cancel);
            if (boundUser is not null && value != Volatile.Read(ref verifiedToken)) await VerifyAsync(value, cancel);
            var request = make();
            request.Headers.TryAddWithoutValidation(header, value);
            // files-sync refuses changes without it: a cross-site form can't send a custom header.
            if (request.Method != HttpMethod.Get && request.Method != HttpMethod.Head) request.Headers.TryAddWithoutValidation("X-Files-Client", "1");
            if (request.Content is not null) { spent.Stop(); bounded.CancelAfter(Timeout.InfiniteTimeSpan); } // a body has its own idle limit
            var response = await http.SendAsync(request, completion, cancel);
            spent.Start();
            if (response.StatusCode == HttpStatusCode.Unauthorized && attempt == 0) { response.Dispose(); continue; }
            if (response.IsSuccessStatusCode) { bounded.CancelAfter(Timeout.InfiniteTimeSpan); return response; } // the payload is the caller's
            using (response) {
                Arm(); // an error body that never ends still fails within the same limit
                var code = "error";
                try {
                    using var json = JsonDocument.Parse(await response.Content.ReadAsByteArrayAsync(cancel));
                    code = json.RootElement.GetProperty("error").GetString() ?? code;
                } catch (Exception error) when (error is JsonException or InvalidOperationException or KeyNotFoundException) { }
                if (response.StatusCode == HttpStatusCode.Unauthorized) throw new LoginRequiredException();
                throw new FilesApiException((int)response.StatusCode, code);
            }
        }
    }

    /// <summary>From now on every new token is first checked to belong to <paramref name="userId"/> (the /v1/me id);
    /// one that doesn't stops this API for good, so a later sign-in as someone else never reads or changes this person's folder.</summary>
    public void BindTo(string userId) => boundUser = userId;

    private async Task VerifyAsync(string value, CancellationToken cancel)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, new Uri(origin, "/v1/me"));
        request.Headers.TryAddWithoutValidation(header, value);
        using var response = await http.SendAsync(request, cancel);
        if (response.StatusCode == HttpStatusCode.Unauthorized) throw new LoginRequiredException();
        if (!response.IsSuccessStatusCode) throw new FilesApiException((int)response.StatusCode, "me");
        using var me = JsonDocument.Parse(await response.Content.ReadAsByteArrayAsync(cancel));
        if (me.RootElement.GetProperty("id").GetString() != boundUser) { accountChanged = true; throw new AccountChangedException(); }
        Volatile.Write(ref verifiedToken, value);
    }

    private static async Task<JsonElement> JsonAsync(HttpResponseMessage response, CancellationToken cancel)
    {
        using (response) {
            using var json = JsonDocument.Parse(await response.Content.ReadAsByteArrayAsync(cancel));
            return json.RootElement.Clone();
        }
    }

    public async Task<RemoteUser> MeAsync(CancellationToken cancel = default)
    {
        var me = await JsonAsync(await SendAsync(() => new(HttpMethod.Get, new Uri(origin, "/v1/me")), cancel), cancel);
        return new(me.GetProperty("id").GetString()!, me.GetProperty("email").GetString() ?? "", me.GetProperty("name").GetString() ?? "");
    }

    public async Task<RemoteListing> ListAsync(string path, CancellationToken cancel = default)
    {
        var body = await JsonAsync(await SendAsync(() => new(HttpMethod.Get, Url("/v1/list", path)), cancel), cancel);
        var entries = body.GetProperty("entries").EnumerateArray().Select(e => new RemoteEntry(
            e.GetProperty("name").GetString()!, e.GetProperty("dir").GetBoolean(), e.GetProperty("size").GetInt64(),
            e.GetProperty("mtime").GetInt64(), e.TryGetProperty("etag", out var tag) ? tag.GetString() : null,
            e.TryGetProperty("access", out var access) ? access.GetString() : null)).ToList();
        return new(body.GetProperty("path").GetString() ?? path, body.TryGetProperty("access", out var a) ? a.GetString() : null, entries);
    }

    /// <summary>Bytes [offset, offset+length) of exactly version <paramref name="etag"/>, a file of <paramref name="size"/>
    /// bytes; a changed file, another range or another size fails before any byte is used.</summary>
    public async Task<Stream> ReadRangeAsync(string path, string etag, long offset, long length, long size, CancellationToken cancel = default)
    {
        var response = await SendAsync(() => {
            var request = new HttpRequestMessage(HttpMethod.Get, Url("/v1/file", path));
            request.Headers.Range = new RangeHeaderValue(offset, offset + length - 1);
            return request;
        }, cancel, HttpCompletionOption.ResponseHeadersRead);
        var range = response.Content.Headers.ContentRange;
        if (response.Headers.ETag?.ToString() != etag || response.StatusCode != HttpStatusCode.PartialContent
            || range?.Unit != "bytes" || range.From != offset || range.To != offset + length - 1 || range.Length != size) {
            response.Dispose();
            throw new FilesApiException(412, "changed");
        }
        return new OwnedStream(await response.Content.ReadAsStreamAsync(cancel), response);
    }

    /// <summary>Uploads <paramref name="length"/> bytes from the start of <paramref name="body"/>. A null etag means "only if new".
    /// Returns the server's new etag. 412: the file changed (or exists) on the server.</summary>
    public async Task<string> PutAsync(string path, Stream body, long length, string? ifMatch, CancellationToken cancel = default)
    {
        using var idle = CancellationTokenSource.CreateLinkedTokenSource(cancel);
        var watched = new WatchedStream(body, () => idle.CancelAfter(UploadIdleLimit));
        idle.CancelAfter(UploadIdleLimit);
        HttpResponseMessage response;
        try {
            response = await SendAsync(() => {
                body.Position = 0;
                var request = new HttpRequestMessage(HttpMethod.Put, Url("/v1/file", path)) { Content = new NonDisposingContent(watched) };
            request.Content.Headers.ContentLength = length;
                if (ifMatch is null) request.Headers.TryAddWithoutValidation("If-None-Match", "*");
                else request.Headers.TryAddWithoutValidation("If-Match", ifMatch);
                return request;
            }, idle.Token);
        } catch (OperationCanceledException) when (!cancel.IsCancellationRequested) {
            throw new HttpRequestException("An upload stopped moving.");
        }
        return (await JsonAsync(response, cancel)).GetProperty("etag").GetString()!;
    }

    public async Task DeleteAsync(string path, string? ifMatch, CancellationToken cancel = default) =>
        (await SendAsync(() => {
            var request = new HttpRequestMessage(HttpMethod.Delete, Url("/v1/file", path));
            if (ifMatch is not null) request.Headers.TryAddWithoutValidation("If-Match", ifMatch);
            return request;
        }, cancel)).Dispose();

    public async Task MkdirAsync(string path, CancellationToken cancel = default) =>
        (await SendAsync(() => new(HttpMethod.Post, Url("/v1/mkdir", path)), cancel)).Dispose();

    public async Task MoveAsync(string path, string to, string? ifMatch, CancellationToken cancel = default) =>
        (await SendAsync(() => {
            var request = new HttpRequestMessage(HttpMethod.Post, Url("/v1/move", path, to));
            if (ifMatch is not null) request.Headers.TryAddWithoutValidation("If-Match", ifMatch);
            return request;
        }, cancel)).Dispose();

    public void Dispose() => http.Dispose();

    // The upload stream belongs to the caller, who may retry with it or convert its handle afterwards.
    private sealed class NonDisposingContent(Stream body) : StreamContent(body)
    {
        protected override void Dispose(bool disposing) { }
    }

    // Calls back on every read, so an upload's inactivity timer restarts while bytes move.
    private sealed class WatchedStream(Stream inner, Action moved) : Stream
    {
        public override bool CanRead => true;
        public override bool CanSeek => inner.CanSeek;
        public override bool CanWrite => false;
        public override long Length => inner.Length;
        public override long Position { get => inner.Position; set => inner.Position = value; }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) { moved(); return inner.Read(buffer, offset, count); }
        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            moved();
            return await inner.ReadAsync(buffer, cancellationToken);
        }
        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
            ReadAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();
        public override long Seek(long offset, SeekOrigin origin) => inner.Seek(offset, origin);
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        protected override void Dispose(bool disposing) { } // the caller owns the upload stream
    }

    private sealed class OwnedStream(Stream inner, IDisposable owner) : Stream
    {
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => inner.Read(buffer, offset, count);
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) => inner.ReadAsync(buffer, cancellationToken);
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        protected override void Dispose(bool disposing) { if (disposing) { inner.Dispose(); owner.Dispose(); } base.Dispose(disposing); }
    }
}
