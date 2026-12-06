using LedgeTop.WindowsDownload;

if (args.Length > 0 && args[0] == "--synthetic-access-child-v1") {
    Environment.ExitCode = await AccessSessionTests.RunChildAsync(args);
    return;
}

var passed = 0;
var tests = AccessSessionTests.Groups.Concat(SyncTests.Groups).ToArray();
foreach (var test in tests) {
    try { await test.Run(); passed++; Console.WriteLine("PASS " + test.Name); }
    catch (Exception error) { Console.Error.WriteLine("FAIL " + test.Name + ": " + error.GetType().Name + " " + error.Message); Environment.ExitCode = 1; }
}
Console.WriteLine($"{passed}/{tests.Length} synthetic groups passed. No production network access.");
