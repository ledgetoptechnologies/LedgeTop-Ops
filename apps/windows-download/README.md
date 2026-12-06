# Ledge Top Files for Windows (sync client, not released)

A tray app that keeps a "Ledge Top" folder in File Explorer in step with the files-sync server
(`apps/files-sync`), OneDrive-style: folders fill when opened, files download when opened, local
changes upload, and "Always keep on this device" folders stay downloaded until idle. It replaced the
earlier download window; that code and its harnesses are gone. Nothing here is signed, installed or
qualified against a live server.

- `Core/Sync/FilesApi.cs`: the files-sync API (`/v1/me`, list, ranged reads, conditional PUT/DELETE/move,
  mkdir). After sign-in it is bound to one account: a token for anyone else stops it for good.
- `Core/Sync/CloudFilesApi.cs`: the Windows Cloud Files API (cldapi.dll, x64) by documented offsets. Every
  item is opened without following links and must really be inside the sync root.
- `Core/Sync/SyncEngine.cs`: callbacks, uploads, refreshes, conflicts, keep-offline. Deletes and
  dehydration only go through exclusive handles after rechecking the item on that handle. Conflict
  copies keep a pending copy of the bytes outside the folder until the server confirms them.
- `App/SyncRoot.cs`: registration through `StorageProviderSyncRootManager`. The registration records the
  server origin and `/v1/me` id; another account, server or folder is refused and nothing is shown.
- `App/SyncTray.cs`, `App/Backends/SyncSetup.cs`: the tray and how a build finds its server and sign-in.

## Build and test

Use the pinned SDK (`global.json`, 10.0.402). `NuGet.Config` clears package sources; the only package is
the Windows SDK projection already in the SDK's pack cache.

```powershell
$env:DOTNET_CLI_TELEMETRY_OPTOUT='1'; $env:DOTNET_SKIP_FIRST_TIME_EXPERIENCE='1'
dotnet run --project Tests/WindowsDownload.Tests.csproj -c Release
dotnet run --project AppTests/WindowsDownload.App.Tests.csproj -c Release -p:UseSharedCompilation=false
dotnet run --project AppTests/WindowsDownload.App.Tests.csproj -c Release -p:UseSharedCompilation=false -- --real-sync-root
```

`Tests` covers the API, sign-in helper and sync rules with synthetic handlers. `AppTests` covers startup
rules; with `--real-sync-root` it also registers temporary sync roots under
`%USERPROFILE%\LedgeTop sync tests` (Windows doesn't make sync roots of folders under `%TEMP%`) and drives
the engine against an in-process fake files-sync: population, links, account switches, saves racing
deletes and dehydration, conflict failures, cancellation and shutdown, and `--unregister`. A child process
plays Explorer or an editor, because Windows never fills folders or downloads files for the provider's own
process. It removes every test root, registry entry and folder it made, and checks none is left.

## Developer runs

Developer builds need `-p:LedgeTopDeveloperBuild=true` and read
`%LOCALAPPDATA%\LedgeTop\Files\developer\sync-settings.json` (or `--settings <path>`):

```json
{"filesSyncUrl": "http://127.0.0.1:18080", "devTokenFile": "C:\\...\\token.txt", "syncRoot": "C:\\Users\\me\\Ledge Top Dev"}
```

A token file is only for a local files-sync (plain http only to this PC); otherwise give `cloudflaredPath`
and `cloudflaredSha256`. The settings and the sync state beside them must be outside the synced folder.
`--unregister` acts only on a root this app registered (with its recorded binding) and only unregisters
it: nothing is deleted, freed or sent. Placeholders whose bytes were never downloaded disappear with the
registration (Windows does that; the server still has them).

Packaged builds use only their compiled profile. Pilot has no files-sync hostname yet, so it says it isn't
ready to connect.
