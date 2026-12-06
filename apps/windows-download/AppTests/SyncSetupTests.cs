using System.Security.Cryptography;
using System.Text;
using LedgeTop.Files.Backends;

internal static class SyncSetupTests
{
    private static void Assert(bool value, string message) { if (!value) throw new Exception(message); }

    /// <summary>The developer token file is a developer-build-only path; packaged builds use only their compiled profile.</summary>
    public static async Task Run()
    {
        var folder = Path.Combine(Path.GetTempPath(), "ltfiles-sync-setup-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(folder);
        try {
            var token = Path.Combine(folder, "token.txt");
            var settings = Path.Combine(folder, "settings.json");
            SyncSettings Parse(string json) => SyncSettings.Parse(Encoding.UTF8.GetBytes(json));
            string Json(string body) => "{" + body.Replace("TOKEN", token.Replace("\\", "\\\\")) + "}";

            var parsed = Parse(Json("\"filesSyncUrl\":\"http://127.0.0.1:18080\",\"devTokenFile\":\"TOKEN\",\"offlineIdleDays\":3"));
            Assert(parsed.DevTokenFile == token && parsed.OfflineIdleDays == 3, "Developer settings parsed wrongly.");
            Assert(Parse(Json("\"filesSyncUrl\":\"https://127.0.0.1:8443\",\"devTokenFile\":\"TOKEN\"")).OfflineIdleDays == SyncSettings.DefaultOfflineIdleDays, "Idle days default lost.");
            foreach (var bad in new[] {
                "\"filesSyncUrl\":\"http://files.example.invalid\",\"devTokenFile\":\"TOKEN\"", // plain http off this PC
                "\"filesSyncUrl\":\"https://files.example.invalid\",\"devTokenFile\":\"TOKEN\"", // a raw token off this PC, even over https
                "\"filesSyncUrl\":\"http://127.0.0.1:1\"", // no sign-in source
                "\"filesSyncUrl\":\"http://127.0.0.1:1\",\"devTokenFile\":\"relative.txt\"",
                "\"filesSyncUrl\":\"http://127.0.0.1:1\",\"devTokenFile\":\"TOKEN\",\"offlineIdleDays\":0",
                "\"filesSyncUrl\":\"http://127.0.0.1:1\",\"devTokenFile\":\"TOKEN\",\"token\":\"inline\"",
            }) {
                try { Parse(Json(bad)); throw new Exception("Accepted: " + bad); } catch (Exception error) when (error.Message.StartsWith("Accepted") is false) { }
            }

            await File.WriteAllTextAsync(settings, Json("\"filesSyncUrl\":\"http://127.0.0.1:18080\",\"devTokenFile\":\"TOKEN\",\"syncRoot\":\"" + Path.Combine(folder, "root").Replace("\\", "\\\\") + "\""));
            var developer = SyncSetup.Choose((false, null), ["--settings", settings], folder, folder, folder, _ => null);
            Assert(developer.Problem is null && developer.CreateApi is not null && developer.Session is null, "Developer token setup refused.");
            Assert(developer.Root == Path.Combine(folder, "root") && developer.SyncRootId.EndsWith("!developer", StringComparison.Ordinal), "Developer root or ID wrong.");
            Assert(developer.StatePath == Path.Combine(folder, "sync-state.json"), "Developer state is not beside its settings.");
            Assert(developer.Controls is [var c1, var c2] && c1 == Path.GetFullPath(settings) && c2 == token, "The settings and token file aren't the engine's control files.");
            var unset = SyncSetup.Choose((false, null), [], folder, folder, folder, _ => null);
            Assert(unset.Problem == SyncSetup.NotSetUp && Path.GetFileName(SyncSetup.DeveloperSettingsPath(folder)) == "sync-settings.json", "Default developer settings name wrong.");

            // The settings (and so the sync state beside them) may not live inside the synced folder.
            var inside = Path.Combine(folder, "root", "nested");
            Directory.CreateDirectory(inside);
            await File.WriteAllTextAsync(Path.Combine(inside, "s.json"), Json("\"filesSyncUrl\":\"http://127.0.0.1:18080\",\"devTokenFile\":\"TOKEN\",\"syncRoot\":\"" + Path.Combine(folder, "root").Replace("\\", "\\\\") + "\""));
            var nested = SyncSetup.Choose((false, null), ["--settings", Path.Combine(inside, "s.json")], folder, folder, folder, _ => null);
            Assert(nested.Problem == SyncSetup.ControlInsideProblem && nested.CreateApi is null, "Control files inside the synced folder were accepted.");
            // The token file may not live inside the synced folder either.
            await File.WriteAllTextAsync(settings, "{\"filesSyncUrl\":\"http://127.0.0.1:18080\",\"devTokenFile\":\"" + Path.Combine(inside, "t.txt").Replace("\\", "\\\\")
                + "\",\"syncRoot\":\"" + Path.Combine(folder, "root").Replace("\\", "\\\\") + "\"}");
            var tokenInside = SyncSetup.Choose((false, null), ["--settings", settings], folder, folder, folder, _ => null);
            Assert(tokenInside.Problem == SyncSetup.ControlInsideProblem && tokenInside.CreateApi is null, "A token file inside the synced folder was accepted.");

            // A packaged build never reads the settings file or arguments: no profile URL means not ready, whatever the file says.
            var pilot = SyncSetup.Choose((true, ReleaseChannel.Pilot), ["--settings", settings], folder, folder, folder, ReleaseProfiles.For);
            Assert(pilot.Problem == SyncSetup.UnreviewedProblem && pilot.CreateApi is null, "Packaged build used developer settings.");
            Assert(pilot.SyncRootId.EndsWith("!pilot", StringComparison.Ordinal) && pilot.Root == Path.Combine(folder, "Ledge Top Pilot"), "Pilot root or ID wrong.");
            var unknown = SyncSetup.Choose((true, null), [], folder, folder, folder, ReleaseProfiles.For);
            Assert(unknown.Problem == SyncSetup.UnknownReleaseProblem, "Unknown channel was allowed.");

            // A configured profile needs its pinned helper next to the app.
            var helper = Path.Combine(folder, "helper", "cloudflared.exe");
            Directory.CreateDirectory(Path.GetDirectoryName(helper)!);
            await File.WriteAllBytesAsync(helper, "inert synthetic bytes, never executed"u8.ToArray());
            var pin = Convert.ToHexStringLower(SHA256.HashData(await File.ReadAllBytesAsync(helper)));
            ReleaseProfile Profile(string sha) => new(ReleaseChannel.Pilot, new Uri("https://files.example.invalid/v1/me"), @"helper\cloudflared.exe", sha);
            var ready = SyncSetup.Choose((true, ReleaseChannel.Pilot), [], folder, folder, folder, _ => Profile(pin));
            Assert(ready.Problem is null && ready.Session?.ProtectedApplicationUrl.Host == "files.example.invalid", "Configured profile refused.");
            var changed = SyncSetup.Choose((true, ReleaseChannel.Pilot), [], folder, folder, folder, _ => Profile(new string('0', 64)));
            Assert(changed.Problem == SyncSetup.HelperProblem && changed.CreateApi is null, "A changed helper was trusted.");
        } finally { Directory.Delete(folder, recursive: true); }
    }
}
