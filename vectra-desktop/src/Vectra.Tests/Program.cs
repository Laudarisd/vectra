using System.IO.Compression;
using System.Text.Json;
using Vectra.Core;

// Every check works inside a throwaway folder that is deleted at the end.
var temporary = Path.Combine(Path.GetTempPath(), "vectra-tests-" + Guid.NewGuid().ToString("N"));
var root = Path.Combine(temporary, "workspace");
var backups = Path.Combine(temporary, "backups");
Directory.CreateDirectory(root);
int passed = 0;

try
{
    // Workspace listing, change tracking and hidden-file exclusion.
    var original = Path.Combine(root, "example.txt");
    File.WriteAllText(original, "hello\nworld");
    var denied = new WorkspaceSkills(root, _ => false, backups);
    var approved = new WorkspaceSkills(root, _ => true, backups);
    Check(denied.ListFiles(default).Contains("example.txt"), "workspace listing");
    var baseline = WorkspaceSnapshot.Scan(root);
    File.WriteAllText(Path.Combine(root, "new.txt"), "new content");
    File.WriteAllText(Path.Combine(root, ".env"), "excluded test secret");
    var updated = WorkspaceSnapshot.Scan(root);
    Check(updated.DescribeChanges(baseline).Contains("1 added"), "folder tracking detects new file");
    Check(updated.Files.All(f => f.Path != ".env"), "snapshot excludes hidden path");
    Check(updated.BuildContext(root).Contains("new content") && !updated.BuildContext(root).Contains("excluded test secret"), "context preview excludes hidden file");
    File.Delete(Path.Combine(root, "new.txt"));
    File.Delete(Path.Combine(root, ".env"));

    // Unsafe paths must be rejected.
    foreach (var path in new[] { "../escape.txt", ".env", "a:stream", "secrets/key.txt", "CON.txt", "bin/result.txt", "test/../file.txt", "a//b.txt" })
        Expect<UnauthorizedAccessException>(() => denied.Resolve(path), "blocked unsafe path: " + path);
    Expect<UnauthorizedAccessException>(() => denied.Resolve(Path.GetFullPath(original)), "absolute path rejected");

    // Reading and searching need no approval.
    var read = await Execute(denied, "read_file", new { path = "example.txt" });
    Check(read == "hello\nworld", "actual text read");
    var search = await Execute(denied, "search_files", new { query = "world" });
    Check(search.Contains("example.txt:2: world"), "literal search with line number");

    // Writing needs approval, keeps a backup and refuses to overwrite a concurrent change.
    var blocked = await Execute(denied, "write_file", new { path = "example.txt", content = "changed" });
    Check(blocked == "Denied by user.", "edit requires approval");
    Check(File.ReadAllText(original) == "hello\nworld", "denied edit leaves file unchanged");

    var written = await Execute(approved, "write_file", new { path = "example.txt", content = "changed" });
    Check(written.Contains("Written:") && File.ReadAllText(original) == "changed", "approved write");
    var backup = Directory.GetFiles(backups, "example.txt", SearchOption.AllDirectories).Single();
    Check(File.ReadAllText(backup) == "hello\nworld", "backup preserves original bytes");
    Check(File.ReadAllText(Path.Combine(Path.GetDirectoryName(backup)!, "original-path.txt")) == original, "backup maps to original path");

    var racing = new WorkspaceSkills(root, _ => { File.WriteAllText(original, "external change"); return true; }, backups);
    await ExpectAsync<IOException>(() => Execute(racing, "write_file", new { path = "example.txt", content = "agent change" }), "concurrent file change rejected");
    Check(File.ReadAllText(original) == "external change", "external edit preserved");
    File.WriteAllText(original, "hello\nworld");

    // Commands need approval.
    var commandDenied = await Execute(denied, "run_command", new { exe = "not-executed", args = Array.Empty<string>() });
    Check(commandDenied == "Denied by user.", "process requires approval");
    var command = OperatingSystem.IsWindows()
        ? await Execute(approved, "run_command", new { exe = "cmd.exe", args = new[] { "/d", "/c", "echo vectra-ok" } })
        : await Execute(approved, "run_command", new { exe = "/bin/sh", args = new[] { "-c", "printf vectra-ok" } });
    Check(command.Contains("Exit code 0") && command.Contains("vectra-ok"), "approved real process result");

    // Minimal synthetic packages test actual XML extraction, without requiring Office installation.
    CreatePackage(Path.Combine(root, "sample.docx"), new Dictionary<string, string>
    {
        ["word/document.xml"] = "<w:document xmlns:w='http://schemas.openxmlformats.org/wordprocessingml/2006/main'><w:body><w:p><w:r><w:t>Document text</w:t></w:r></w:p></w:body></w:document>"
    });
    Check((await Execute(approved, "read_document", new { path = "sample.docx" })).Contains("Document text"), "Word extraction");
    CreatePackage(Path.Combine(root, "sample.xlsx"), new Dictionary<string, string>
    {
        ["xl/sharedStrings.xml"] = "<sst xmlns='http://schemas.openxmlformats.org/spreadsheetml/2006/main'><si><t>Revenue</t></si></sst>",
        ["xl/worksheets/sheet1.xml"] = "<worksheet xmlns='http://schemas.openxmlformats.org/spreadsheetml/2006/main'><sheetData><row><c r='A1' t='s'><v>0</v></c><c r='B1'><f>2+3</f><v>5</v></c></row></sheetData></worksheet>"
    });
    var excel = await Execute(approved, "read_document", new { path = "sample.xlsx" });
    Check(excel.Contains("A1: Revenue") && excel.Contains("B1: 5 [=2+3]"), "Excel values and formula extraction");
    CreatePackage(Path.Combine(root, "sample.pptx"), new Dictionary<string, string>
    {
        ["ppt/slides/slide1.xml"] = "<p:sld xmlns:p='http://schemas.openxmlformats.org/presentationml/2006/main' xmlns:a='http://schemas.openxmlformats.org/drawingml/2006/main'><a:t>Slide content</a:t></p:sld>"
    });
    Check((await Execute(approved, "read_document", new { path = "sample.pptx" })).Contains("Slide content"), "PowerPoint extraction");

    // The agent loop: tool results, denial, step limit, bad replies and cancellation.
    var provider = new ScriptedProvider((step, request) => step == 1
        ? "{\"action\":{\"tool\":\"read_file\",\"arguments\":{\"path\":\"example.txt\"}}}"
        : request.Input.Contains("hello") ? "{\"answer\":\"hello\"}" : "{\"answer\":\"failed\"}");
    var harness = new AgentHarness(denied.Register());
    Check(await harness.RunAsync(provider, "test", "read", "", null, _ => { }, default) == "hello", "provider-neutral action/result loop");
    Check(provider.Calls == 2, "model receives tool result before final answer");

    var denyProvider = new ScriptedProvider((_, _) => "{\"action\":{\"tool\":\"write_file\",\"arguments\":{\"path\":\"example.txt\",\"content\":\"unauthorized\"}}}");
    var denyAnswer = await harness.RunAsync(denyProvider, "test", "edit", "", null, _ => { }, default);
    Check(denyProvider.Calls == 1 && denyAnswer.Contains("denied"), "denial stops further actions");
    var looping = new ScriptedProvider((_, _) => "{\"action\":{\"tool\":\"list_files\",\"arguments\":{}}}");
    var limited = await harness.RunAsync(looping, "test", "loop", "", null, _ => { }, default);
    Check(looping.Calls == AgentHarness.MaxSteps && limited.Contains("limit"), "agent step limit enforced");

    Expect<InvalidDataException>(() => AgentHarness.ParseReply("{\"answer\":\"x\",\"action\":{\"tool\":\"list_files\",\"arguments\":{}}}"), "ambiguous action/answer rejected");
    Expect<JsonException>(() => AgentHarness.ParseReply("not json"), "malformed model response rejected");
    Check(AgentHarness.ParseReply("```json\n{\"answer\":\"ok\"}\n```").Answer == "ok", "JSON fence compatibility");
    var unknown = new ScriptedProvider((_, _) => "{\"action\":{\"tool\":\"unknown\",\"arguments\":{}}}");
    await ExpectAsync<InvalidDataException>(() => harness.RunAsync(unknown, "test", "x", "", null, _ => { }, default), "unknown tool rejected");
    using var cancelled = new CancellationTokenSource();
    cancelled.Cancel();
    await ExpectAsync<OperationCanceledException>(() => harness.RunAsync(provider, "test", "x", "", null, _ => { }, cancelled.Token), "cancellation before model call");

    // Readable text and the HTTP model provider.
    Check(ReadableText.Normalize(@"Hello \uD55C\uAE00") == "Hello 한글", "escaped Unicode displays normally");
    Check(ReadableText.Normalize(@"`\u0041` \u0042") == @"`\u0041` B", "code escapes preserved");
    Check(ReadableText.Normalize("Math π / Русский / 한국어") == "Math π / Русский / 한국어", "real Unicode preserved");
    using var modelTransport = new CompatibleTestHandler();
    using var compatible = new CompatibleModelProvider("http://127.0.0.1:12345/v1", "test-key", modelTransport);
    Check((await compatible.ListModelsAsync(default)).Single() == "test-model", "remote model discovery");
    Check(await compatible.CompleteAsync("test-model", new("system", "hello", null, new byte[][] { [1,2], [3,4] }), default) == "안녕하세요", "remote chat returns Unicode");
    Check(modelTransport.ImageCount == 2 && modelTransport.Authorized, "multiple images and optional bearer key serialized");
    Expect<ArgumentException>(() => new CompatibleModelProvider("file:///tmp/v1"), "invalid endpoint rejected");
    var plain = new ScriptedProvider((_, _) => "A plain answer.");
    Check(await harness.RunAsync(plain, "test", "hello", "", null, _ => { }, default) == "A plain answer.", "plain text fallback does not execute actions");

    Console.WriteLine($"\nAll {passed} deterministic checks passed.");
}
finally
{
    Directory.Delete(temporary, recursive: true);
}

// Count a passing check, or stop the run with its name.
void Check(bool condition, string name)
{
    if (!condition) throw new Exception("FAIL: " + name);
    passed++;
    Console.WriteLine("PASS: " + name);
}

// Pass only when the action throws the expected error type.
void Expect<T>(Action action, string name) where T : Exception
{
    try { action(); }
    catch (T) { Check(true, name); return; }
    throw new Exception("FAIL: " + name);
}

// The same check for asynchronous actions.
async Task ExpectAsync<T>(Func<Task> action, string name) where T : Exception
{
    try { await action(); }
    catch (T) { Check(true, name); return; }
    throw new Exception("FAIL: " + name);
}

// Run one registered skill by name with the given arguments.
static async Task<string> Execute(WorkspaceSkills workspace, string name, object args)
{
    var skill = workspace.Register().Single(item => item.Name == name);
    return await skill.Execute(JsonSerializer.SerializeToElement(args), default);
}

// Write a small zip file that stands in for an Office document.
static void CreatePackage(string path, Dictionary<string, string> entries)
{
    using var archive = ZipFile.Open(path, ZipArchiveMode.Create);
    foreach (var pair in entries)
    {
        using var writer = new StreamWriter(archive.CreateEntry(pair.Key).Open());
        writer.Write(pair.Value);
    }
}

// This deterministic double is restricted to the test executable; production always uses real provider HTTP calls.
sealed class ScriptedProvider(Func<int, ModelRequest, string> respond) : IModelProvider
{
    // How many times the fake model was asked.
    public int Calls { get; private set; }

    // Return the scripted reply for this step.
    public Task<string> CompleteAsync(string model, ModelRequest request, CancellationToken cancellation)
        => Task.FromResult(respond(++Calls, request));
}

// No external network or credentials are required for this transport contract test.
sealed class CompatibleTestHandler : HttpMessageHandler
{
    // What the fake server saw in the last request.
    public int ImageCount { get; private set; }
    public bool Authorized { get; private set; }

    // Answer /v1/models and chat requests with fixed JSON.
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellation)
    {
        Authorized = request.Headers.Authorization?.Parameter == "test-key";
        if (request.RequestUri?.AbsolutePath == "/v1/models")
            return new(System.Net.HttpStatusCode.OK) { Content = new StringContent("{\"data\":[{\"id\":\"test-model\"}]}") };
        using var json = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(cancellation));
        ImageCount = json.RootElement.GetProperty("messages")[1].GetProperty("content").EnumerateArray().Count(x => x.GetProperty("type").GetString() == "image_url");
        return new(System.Net.HttpStatusCode.OK) { Content = new StringContent("{\"choices\":[{\"message\":{\"content\":\"안녕하세요\"}}]}") };
    }
}
