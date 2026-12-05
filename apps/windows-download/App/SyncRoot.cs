using Windows.Security.Cryptography;
using Windows.Storage;
using Windows.Storage.Provider;

namespace LedgeTop.Files;

/// <summary>
/// Registers the Explorer sync root through the supported broker (it also adds the navigation-pane entry):
/// files download when opened (full hydration), folders fill when opened (full population), pinning allowed.
/// </summary>
public static class SyncRoot
{
    public static async Task RegisterAsync(string id, string path, string displayName)
    {
        Directory.CreateDirectory(path);
        if (StorageProviderSyncRootManager.GetCurrentSyncRoots().Any(info => info.Id == id
                && string.Equals(Path.TrimEndingDirectorySeparator(info.Path.Path), Path.TrimEndingDirectorySeparator(path), StringComparison.OrdinalIgnoreCase)))
            return;
        var folder = await StorageFolder.GetFolderFromPathAsync(path);
        StorageProviderSyncRootManager.Register(new StorageProviderSyncRootInfo {
            Id = id, Path = folder, DisplayNameResource = displayName, Version = "1",
            IconResource = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "imageres.dll") + ",-1043",
            HydrationPolicy = StorageProviderHydrationPolicy.Full, HydrationPolicyModifier = StorageProviderHydrationPolicyModifier.None,
            PopulationPolicy = StorageProviderPopulationPolicy.Full, InSyncPolicy = StorageProviderInSyncPolicy.Default,
            HardlinkPolicy = StorageProviderHardlinkPolicy.None, AllowPinning = true, ShowSiblingsAsGroup = false,
            Context = CryptographicBuffer.ConvertStringToBinary(id, BinaryStringEncoding.Utf8),
        });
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
