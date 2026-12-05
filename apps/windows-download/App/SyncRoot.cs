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

    /// <summary>Removes the registration (Windows converts what is left in the folder back to plain files).</summary>
    public static void Unregister(string id)
    {
        if (StorageProviderSyncRootManager.GetCurrentSyncRoots().Any(info => info.Id == id)) StorageProviderSyncRootManager.Unregister(id);
    }
}
