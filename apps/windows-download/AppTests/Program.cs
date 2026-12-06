// App acceptance for Ledge Top Files. Always: startup and settings rules (no network, nothing registered).
// With --real-sync-root: the sync engine on a real temporary Explorer sync root on this PC, against an in-process fake
// files-sync (no network). That registers and then removes a test sync root; nothing else on the PC is touched.
if (args.Length > 0 && args[0] == "--child") return await Child.RunAsync(args);
if (args.Length > 1 && args[0] == "--clear-test-root") { await SyncRootTests.ClearLeftoverAsync(args[1]); return 0; } // a crashed run's leftover
var groups = new List<(string Name, Func<Task> Run)> {
    ("the sync client takes its developer token only in developer builds; packaged builds use their profile", SyncSetupTests.Run),
};
var only = Array.IndexOf(args, "--only") is var at and >= 0 ? args[at + 1] : null; // --only <words>: just the groups whose name has them
if (args.Contains("--real-sync-root")) groups.AddRange(SyncRootTests.Groups.Where(g => only is null || g.Name.Contains(only)));
var passed = 0;
foreach (var group in groups) {
    try { await group.Run(); passed++; Console.WriteLine("PASS " + group.Name); }
    catch (Exception error) { Console.Error.WriteLine("FAIL " + group.Name + ": " + error.GetType().Name + " " + error.Message); }
}
if (args.Contains("--real-sync-root")) {
    try { await SyncRootTests.CleanUpAsync(); Console.WriteLine("Cleanup: test sync roots unregistered, temporary folders removed."); }
    catch (Exception error) { passed = -1; Console.Error.WriteLine("CLEANUP FAILED: " + error.Message); }
}
Console.WriteLine($"{Math.Max(passed, 0)}/{groups.Count} app groups passed.");
return passed == groups.Count ? 0 : 1;
