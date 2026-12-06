using System.Diagnostics;
using System.Text;

/// <summary>
/// The "other program" in the real sync-root tests. Windows never asks a sync provider to fill folders or download files
/// for its own process, so listing, reading, writing and holding files open happen here, in a child process, the way
/// Explorer or an editor would.
/// </summary>
internal static class Child
{
    /// <summary>Child side. list DIR | read FILE | delete FILE | new FILE TEXT | move FROM TO | replace FROM TO | write FILE TEXT | hold FILE r|rw r|rwd READY GO [TEXT]</summary>
    public static async Task<int> RunAsync(string[] args)
    {
        Console.OutputEncoding = Encoding.UTF8;
        try {
            switch (args[1]) {
                case "list":
                    Console.Write(string.Join("\n", Directory.GetFileSystemEntries(args[2]).Select(Path.GetFileName).Order(StringComparer.OrdinalIgnoreCase)));
                    return 0;
                case "read": Console.Write(await File.ReadAllTextAsync(args[2])); return 0;
                case "delete": File.Delete(args[2]); return File.Exists(args[2]) ? 3 : 0;
                case "new": await File.WriteAllTextAsync(args[2], args[3]); return 0; // a new plain file (a program's temporary save)
                case "move": File.Move(args[2], args[3]); return 0;
                case "rmdir": Directory.Delete(args[2], recursive: true); return 0;
                case "movedir": Directory.Move(args[2], args[3]); return 0;
                case "replace": File.Move(args[2], args[3], overwrite: true); return 0; // a save straight over the original
                case "sha": Console.Write(Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(await File.ReadAllBytesAsync(args[2])))); return 0;
                case "write": { // an in-place save: the same file (File.WriteAllText would supersede it with a new plain file)
                    await using var stream = new FileStream(args[2], FileMode.Open, FileAccess.ReadWrite, FileShare.Read);
                    stream.SetLength(0);
                    await stream.WriteAsync(Encoding.UTF8.GetBytes(args[3]));
                    return 0;
                }
                case "hold": {
                    var share = args[4] == "r" ? FileShare.Read : FileShare.ReadWrite | FileShare.Delete;
                    await using var stream = new FileStream(args[2], FileMode.Open, args[3] == "r" ? FileAccess.Read : FileAccess.ReadWrite, share);
                    await File.WriteAllTextAsync(args[5], "ready");
                    while (!File.Exists(args[6])) await Task.Delay(20);
                    if (args.Length > 7) {
                        stream.SetLength(0);
                        await stream.WriteAsync(Encoding.UTF8.GetBytes(args[7]));
                        stream.Flush(flushToDisk: true);
                    }
                    return 0;
                }
                default: return 64;
            }
        } catch (Exception error) {
            Console.Write(error.GetType().Name + ": " + error.Message);
            return 2;
        }
    }

    public static Process Start(params string[] args)
    {
        var start = new ProcessStartInfo(Environment.ProcessPath!) { UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardOutput = true, RedirectStandardError = true, StandardOutputEncoding = Encoding.UTF8 };
        start.ArgumentList.Add("--child");
        foreach (var arg in args) start.ArgumentList.Add(arg);
        var process = Process.Start(start)!;
        lock (Started) Started.Add((process.Id, process.StartTime));
        return process;
    }

    // Ids, not Process objects: a test that disposes its Process would make HasExited throw and leave the child running.
    private static readonly List<(int Id, DateTime StartTime)> Started = [];

    /// <summary>Ends every child still running (a failed test can leave one holding a file).</summary>
    public static void KillAll()
    {
        lock (Started) {
            foreach (var (id, startTime) in Started) {
                try {
                    using var process = Process.GetProcessById(id);
                    if (process.StartTime == startTime && !process.HasExited) { process.Kill(); process.WaitForExit(10_000); }
                } catch (Exception error) when (error is ArgumentException or InvalidOperationException) { } // already gone
            }
            Started.Clear();
        }
    }

    /// <summary>Runs one child command; its output, or an IOException with it when the command failed.</summary>
    public static async Task<string> Run(params string[] args)
    {
        using var process = Start(args);
        var output = process.StandardOutput.ReadToEndAsync();
        var error = process.StandardError.ReadToEndAsync();
        await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(90));
        if (process.ExitCode != 0) throw new IOException($"child {args[0]} failed ({process.ExitCode}): {await output} {await error}");
        return await output;
    }

    /// <summary>A child holding a file open until disposed (then, with text, it saves that text through the same handle).</summary>
    public sealed class Hold : IAsyncDisposable
    {
        private readonly Process process;
        private readonly string go;

        private Hold(Process process, string go) { this.process = process; this.go = go; }

        public static async Task<Hold> OpenAsync(string folder, string path, string access, string share, string? text = null)
        {
            var ready = Path.Combine(folder, "ready-" + Guid.NewGuid().ToString("N"));
            var go = Path.Combine(folder, "go-" + Guid.NewGuid().ToString("N"));
            var process = Start(text is null ? ["hold", path, access, share, ready, go] : ["hold", path, access, share, ready, go, text]);
            var clock = Stopwatch.StartNew();
            while (!File.Exists(ready)) {
                if (process.HasExited) throw new IOException("hold failed: " + await process.StandardOutput.ReadToEndAsync());
                if (clock.Elapsed > TimeSpan.FromSeconds(60)) throw new TimeoutException("hold");
                await Task.Delay(20);
            }
            return new(process, go);
        }

        public async ValueTask DisposeAsync()
        {
            await File.WriteAllTextAsync(go, "go");
            await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(60));
            var exit = process.ExitCode;
            var output = await process.StandardOutput.ReadToEndAsync();
            process.Dispose();
            if (exit != 0) throw new IOException("hold ended badly: " + output);
        }
    }
}
