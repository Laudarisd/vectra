using System.IO;
using System.Text.Json;

namespace Vectra.Desktop;

public sealed record ModelSettings
{
    public string Provider { get; init; } = "ChatGPT";
    public string Endpoint { get; init; } = "http://localhost:8000/v1";
    public string RemoteModel { get; init; } = "Qwen/Qwen3.5-35B-A3B";
    public string RuntimePath { get; init; } = "";
    public string ModelPath { get; init; } = "";
    public string ProjectorPath { get; init; } = "";
    public bool Vision { get; init; }
    public int GpuLayers { get; init; } = 0;
    public int ContextSize { get; init; } = 8192;
    public static ModelSettings Load(string path)
    {
        try { return JsonSerializer.Deserialize<ModelSettings>(File.ReadAllText(path)) ?? new(); }
        catch (Exception ex) when (ex is IOException or JsonException) { return new(); }
    }
    public void Save(string path)
    {
        File.WriteAllText(path + ".tmp", JsonSerializer.Serialize(this, new JsonSerializerOptions { WriteIndented = true }));
        File.Move(path + ".tmp", path, true);
    }
}
