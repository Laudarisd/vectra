using System.IO;
using System.Text.Json;

namespace Vectra.Desktop;

// The AI connection choices saved in model-settings.json.
public sealed record ModelSettings
{
    // Which engine to use: "ChatGPT", "Local" or "Remote".
    public string Provider { get; init; } = "ChatGPT";

    // Remote server URL; it must end in /v1.
    public string Endpoint { get; init; } = "http://localhost:8000/v1";

    // The model ID to request from the remote server.
    public string RemoteModel { get; init; } = "Qwen/Qwen3.5-35B-A3B";

    // Path to llama-server.exe for local models.
    public string RuntimePath { get; init; } = "";

    // Path to the local .gguf model file.
    public string ModelPath { get; init; } = "";

    // Path to the optional vision projector .gguf file.
    public string ProjectorPath { get; init; } = "";

    // True when the model accepts images and screenshots.
    public bool Vision { get; init; }

    // How many model layers run on the GPU; 0 means CPU only.
    public int GpuLayers { get; init; } = 0;

    // The context window size, in tokens, for a local model.
    public int ContextSize { get; init; } = 8192;

    // Read saved settings; a missing or damaged file gives the defaults.
    public static ModelSettings Load(string path)
    {
        try
        {
            return JsonSerializer.Deserialize<ModelSettings>(File.ReadAllText(path)) ?? new();
        }
        catch (Exception ex) when (ex is IOException or JsonException)
        {
            return new();
        }
    }

    // Write to a temporary file first, then swap it in, so a crash cannot leave half a file.
    public void Save(string path)
    {
        File.WriteAllText(path + ".tmp", JsonSerializer.Serialize(this, new JsonSerializerOptions { WriteIndented = true }));
        File.Move(path + ".tmp", path, true);
    }
}
