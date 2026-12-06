using System.Runtime.InteropServices.WindowsRuntime;
using System.Text;
using LedgeTop.WindowsDownload.Sync;
using Windows.Storage;
using Windows.Storage.Provider;

namespace LedgeTop.Files;

/// <summary>This folder belongs to another server or account (or holds files nobody recorded). Nothing is synced.</summary>
public sealed class SyncRootMismatchException(string message) : Exception(message);

/// <summary>
/// Registers the Explorer sync root through the supported broker (it also adds the navigation-pane entry):
/// files download when opened (full hydration), folders fill when opened (full population), pinning allowed.
/// The registration records which server origin and account the folder belongs to; any other one is refused.
/// </summary>
public static class SyncRoot
{
    private const string Prefix = "LedgeTop.Files.binding.v1\n";

    /// <summary>The server origin and the /v1/me id: what a folder's files belong to.</summary>
    public static string Binding(Uri origin, string userId) => origin.GetLeftPart(UriPartial.Authority).ToLowerInvariant() + "\n" + userId;

    /// <summary>The binding recorded with our registration of <paramref name="id"/>, its folder; null when not registered by this app.</summary>
    public static (string Path, string? Binding)? Registered(string id)
    {
        var info = StorageProviderSyncRootManager.GetCurrentSyncRoots().FirstOrDefault(root => root.Id == id);
        if (info is null) return null;
        var context = info.Context is { Length: > 0 } buffer ? Encoding.UTF8.GetString(buffer.ToArray()) : "";
        return (info.Path.Path, context.StartsWith(Prefix, StringComparison.Ordinal) ? context[Prefix.Length..] : null);
    }

    /// <summary>
    /// Registers <paramref name="path"/> for <paramref name="binding"/>, or checks an existing registration is exactly that.
    /// Refused (<see cref="SyncRootMismatchException"/>): the registration is for another folder, origin or account; the
    /// folder is reached through a link; or a new registration would adopt a folder that already has files in it.
    /// </summary>
    public static async Task RegisterAsync(string id, string path, string displayName, string binding)
    {
        path = Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
        if (Registered(id) is { } existing) {
            if (!string.Equals(Path.TrimEndingDirectorySeparator(existing.Path), path, StringComparison.OrdinalIgnoreCase) || existing.Binding != binding)
                throw new SyncRootMismatchException($"\"{path}\" belongs to another Ledge Top account or server, so it isn't synced and nothing in it was shown or changed. Sign in as the person it belongs to.");
            CheckNoLink(path);
            return;
        }
        Directory.CreateDirectory(path);
        CheckNoLink(path);
        if (Directory.EnumerateFileSystemEntries(path).Any())
            throw new SyncRootMismatchException($"\"{path}\" already has files that Ledge Top Files didn't record for this account, so it isn't synced. Move them out, or sign in as the person they belong to.");
        var folder = await StorageFolder.GetFolderFromPathAsync(path);
        StorageProviderSyncRootManager.Register(new StorageProviderSyncRootInfo {
            Id = id, Path = folder, DisplayNameResource = displayName, Version = "1",
            IconResource = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "imageres.dll") + ",-1043",
            HydrationPolicy = StorageProviderHydrationPolicy.Full, HydrationPolicyModifier = StorageProviderHydrationPolicyModifier.None,
            PopulationPolicy = StorageProviderPopulationPolicy.Full, InSyncPolicy = StorageProviderInSyncPolicy.Default,
            HardlinkPolicy = StorageProviderHardlinkPolicy.None, AllowPinning = true, ShowSiblingsAsGroup = false,
            Context = Encoding.UTF8.GetBytes(Prefix + binding).AsBuffer(),
        });
        // Seen on Windows 11 26300: a folder under %TEMP% got its registry entries but never became a sync root.
        if (Registered(id) is not { } made || made.Binding != binding) {
            Unregister(id);
            throw new IOException("Windows didn't accept \"" + path + "\" as a synced folder.");
        }
    }

    private static void CheckNoLink(string path)
    {
        try { SyncEngine.CheckRoot(path); }
        catch (LinkRefusedException) { throw new SyncRootMismatchException($"\"{path}\" is reached through a link, so it isn't synced."); }
    }

    /// <summary>
    /// Removes the registration. Seen on Windows 11 26300: the first call after disconnecting removed the root but left its
    /// shell entries (SyncRootManager key, navigation-pane CLSID); a second call removed those. So this repeats while either remains.
    /// </summary>
    public static void Unregister(string id)
    {
        bool Remains() {
            using var key = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\SyncRootManager\" + id);
            return key is not null || StorageProviderSyncRootManager.GetCurrentSyncRoots().Any(info => info.Id == id);
        }
        for (var attempt = 0; Remains(); attempt++) {
            if (attempt == 3) throw new IOException("The sync root is still registered.");
            if (attempt > 0) Thread.Sleep(500);
            StorageProviderSyncRootManager.Unregister(id);
        }
    }
}
