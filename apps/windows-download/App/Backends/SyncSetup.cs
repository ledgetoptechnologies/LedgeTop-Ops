using System.Net;
using System.Security.Principal;
using System.Text.Json;
using LedgeTop.WindowsDownload;
using LedgeTop.WindowsDownload.Sync;

namespace LedgeTop.Files.Backends;

/// <summary>Everything the tray needs to run one sync root, or a plain reason it can't.</summary>
public sealed record SyncPlan(string? Problem, string Root, string SyncRootId, string DisplayName, string StatePath, int OfflineIdleDays,
    Func<FilesApi>? CreateApi = null, CloudflareAccessSession? Session = null, IReadOnlyList<string>? Controls = null);

/// <summary>
/// Developer sync-settings.json (developer builds only; packaged builds use their compiled profile):
/// {"filesSyncUrl": "...", "devTokenFile": "C:\\...\\token.txt" | "cloudflaredPath": "...", "cloudflaredSha256": "...",
///  "syncRoot": "C:\\...", "offlineIdleDays": 14}. A token file sends that token as Cf-Access-Jwt-Assertion straight to a
/// local files-sync (there is no Cloudflare edge locally), so it is allowed only to this PC (http or https).
/// </summary>
public sealed record SyncSettings(Uri FilesSyncUrl, string? DevTokenFile, string? CloudflaredPath, string? CloudflaredSha256,
    string? SyncRoot, int OfflineIdleDays)
{
    public const int DefaultOfflineIdleDays = 14;
    private static readonly string[] Keys = ["filesSyncUrl", "devTokenFile", "cloudflaredPath", "cloudflaredSha256", "syncRoot", "offlineIdleDays"];

    public static SyncSettings Parse(ReadOnlySpan<byte> json)
    {
        using var document = JsonDocument.Parse(json.ToArray(), new JsonDocumentOptions { MaxDepth = 2 });
        var root = document.RootElement;
        if (root.ValueKind != JsonValueKind.Object || root.EnumerateObject().Any(p => !Keys.Contains(p.Name))
            || root.EnumerateObject().Select(p => p.Name).Distinct().Count() != root.EnumerateObject().Count()) throw new FormatException();
        string? Text(string name) => root.TryGetProperty(name, out var value) ? value.GetString() ?? throw new FormatException() : null;
        static string Local(string path) => Path.IsPathFullyQualified(path) && !path.StartsWith(@"\\", StringComparison.Ordinal) ? path : throw new FormatException();
        var url = Uri.TryCreate(Text("filesSyncUrl"), UriKind.Absolute, out var parsed) && parsed.UserInfo.Length == 0
            && parsed.Query.Length == 0 && parsed.Fragment.Length == 0 ? parsed : throw new FormatException();
        var token = Text("devTokenFile") is { } file ? Local(file) : null;
        var helper = Text("cloudflaredPath") is { } exe ? Local(exe) : null;
        var hash = Text("cloudflaredSha256");
        if ((token is null) == (helper is null) || (helper is null) != (hash is null)) throw new FormatException(); // exactly one sign-in source
        var loopback = IPAddress.TryParse(url.Host, out var ip) && IPAddress.IsLoopback(ip);
        if (token is not null && !loopback) throw new FormatException(); // a raw token never leaves this PC
        if (url.Scheme != Uri.UriSchemeHttps && !(url.Scheme == Uri.UriSchemeHttp && token is not null)) throw new FormatException();
        var days = root.TryGetProperty("offlineIdleDays", out var value) ? value.GetInt32() : DefaultOfflineIdleDays;
        if (days is < 1 or > 365) throw new FormatException();
        return new(url, token, helper, hash, Text("syncRoot") is { } folder ? Local(folder) : null, days);
    }
}

public static class SyncSetup
{
    public const string NotSetUp = "This developer copy has no sync-settings.json.";
    public const string HelperProblem = "The sign-in helper installed with Ledge Top Files is missing or has been changed, so it can't be trusted. Reinstall Ledge Top Files or ask your Ledge Top contact to check it.";
    public const string UnreviewedProblem = "This release of Ledge Top Files isn't ready to connect yet. Use a newer release or ask your Ledge Top contact.";
    public const string UnknownReleaseProblem = "This copy of Ledge Top Files has an unknown release setting, so it won't connect. Reinstall Ledge Top Files or ask your Ledge Top contact.";
    public const string ControlInsideProblem = "The developer settings, token file and sync state must be outside the synced folder, and not behind a link.";

    /// <summary>The developer settings file: its own name, so it never meets an older app's settings.json.</summary>
    public static string DeveloperSettingsPath(string localAppData) => Path.Combine(localAppData, "LedgeTop", "Files", "developer", "sync-settings.json");

    /// <summary>The pinned helper exists as a plain local file (no links on its path) with exactly the expected SHA-256.</summary>
    internal static bool HelperTrusted(string path, string sha256)
    {
        try {
            if (!Path.IsPathFullyQualified(path) || path.StartsWith(@"\\", StringComparison.Ordinal)) return false;
            for (string? part = Path.GetFullPath(path); part is not null; part = Path.GetDirectoryName(part))
                if ((File.GetAttributes(part) & FileAttributes.ReparsePoint) != 0) return false;
            using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
            return Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(stream)).Equals(sha256, StringComparison.OrdinalIgnoreCase);
        } catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException) { return false; }
    }

    /// <summary>One sync root per Windows user and channel: "LedgeTop.Files!&lt;SID&gt;!&lt;channel&gt;".</summary>
    public static string SyncRootId(string channel)
    {
        using var identity = WindowsIdentity.GetCurrent();
        return "LedgeTop.Files!" + identity.User!.Value + "!" + channel;
    }

    public static SyncPlan Choose((bool Packaged, ReleaseChannel? Channel) compiled, IReadOnlyList<string> arguments,
        string localAppData, string userProfile, string installDirectory, Func<ReleaseChannel, ReleaseProfile?> profiles)
    {
        if (compiled.Packaged) {
            // Packaged: only the compiled profile counts. Pilot gets its own folder so it can sit beside Stable.
            var channel = compiled.Channel;
            var folder = channel == ReleaseChannel.Pilot ? "pilot" : "stable";
            var root = Path.Combine(userProfile, channel == ReleaseChannel.Pilot ? "Ledge Top Pilot" : "Ledge Top");
            var plan = new SyncPlan(null, root, SyncRootId(folder), channel == ReleaseChannel.Pilot ? "Ledge Top Pilot" : "Ledge Top",
                Path.Combine(localAppData, "LedgeTop", "Files", folder, "sync-state.json"), SyncSettings.DefaultOfflineIdleDays);
            if (channel is not { } known) return plan with { Problem = UnknownReleaseProblem };
            var profile = profiles(known);
            if (profile?.FilesSyncApplicationUrl is not { } url || profile.CloudflaredSha256 is not { } sha
                || ReleaseProfiles.InstalledPath(installDirectory, profile.CloudflaredRelativePath) is not { } helper)
                return plan with { Problem = UnreviewedProblem };
            if (!HelperTrusted(helper, sha)) return plan with { Problem = HelperProblem };
            var session = new CloudflareAccessSession(url, helper, sha);
            return plan with { Session = session, CreateApi = () => FilesApi.WithAccess(url, session) };
        }
        var index = arguments.ToList().IndexOf("--settings");
        var path = Path.GetFullPath(index >= 0 && index + 1 < arguments.Count ? arguments[index + 1] : DeveloperSettingsPath(localAppData));
        var developer = new SyncPlan(NotSetUp, Path.Combine(userProfile, "Ledge Top Dev"), SyncRootId("developer"), "Ledge Top Dev",
            Path.Combine(Path.GetDirectoryName(path)!, "sync-state.json"), SyncSettings.DefaultOfflineIdleDays);
        if (!File.Exists(path)) return developer;
        SyncSettings settings;
        try { settings = SyncSettings.Parse(File.ReadAllBytes(path)); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException or FormatException or InvalidOperationException) {
            return developer with { Problem = "The developer settings.json for the sync client is damaged or incomplete." };
        }
        developer = developer with { Problem = null, Root = settings.SyncRoot ?? developer.Root, OfflineIdleDays = settings.OfflineIdleDays };
        if (SyncRules.ToRemote(developer.Root, Path.GetDirectoryName(path)!) is not null) return developer with { Problem = ControlInsideProblem };
        developer = developer with { Controls = [path] };
        if (settings.DevTokenFile is { } tokenFile) {
            if (SyncRules.ToRemote(developer.Root, tokenFile) is not null || SyncEngine.HasLink(tokenFile)) return developer with { Problem = ControlInsideProblem };
            return developer with { Controls = [path, tokenFile], CreateApi = () => FilesApi.WithTokenFile(settings.FilesSyncUrl, tokenFile) };
        }
        if (!HelperTrusted(settings.CloudflaredPath!, settings.CloudflaredSha256!)) return developer with { Problem = HelperProblem };
        var access = new CloudflareAccessSession(settings.FilesSyncUrl, settings.CloudflaredPath!, settings.CloudflaredSha256!);
        return developer with { Session = access, CreateApi = () => FilesApi.WithAccess(settings.FilesSyncUrl, access) };
    }
}
