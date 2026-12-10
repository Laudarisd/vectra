using System.IO.Compression;
using System.Text;
using System.Xml;
using System.Xml.Linq;

namespace Vectra.Core;

// Read saved Open XML documents without launching Office or executing macros.
public static class OfficeDocumentReader
{
    private const int MaxXmlBytes = 4_000_000;
    private const int MaxOutput = 64_000;

    public static string Read(string path, CancellationToken cancellation)
    {
        if (new FileInfo(path).Length > 20_000_000)
            throw new InvalidDataException("Office file exceeds the 20 MB preview limit.");
        using var archive = ZipFile.OpenRead(path);
        cancellation.ThrowIfCancellationRequested();
        return Path.GetExtension(path).ToLowerInvariant() switch
        {
            ".docx" => ReadWord(archive, cancellation),
            ".xlsx" => ReadExcel(archive, cancellation),
            ".pptx" => ReadSlides(archive, cancellation),
            _ => throw new NotSupportedException("Unsupported Office format.")
        };
    }

    private static XDocument LoadXml(ZipArchiveEntry entry)
    {
        // Bound decompression and disable external entities.
        if (entry.Length > MaxXmlBytes) throw new InvalidDataException("Office XML exceeds preview limit.");
        using var stream = entry.Open();
        using var reader = XmlReader.Create(stream, new XmlReaderSettings
        {
            DtdProcessing = DtdProcessing.Prohibit,
            XmlResolver = null,
            MaxCharactersInDocument = MaxXmlBytes
        });
        return XDocument.Load(reader);
    }

    private static string Finish(StringBuilder output)
        => output.Length > MaxOutput ? output.ToString(0, MaxOutput) + "\n[Document preview truncated]" : output.ToString();

    private static string ReadWord(ZipArchive archive, CancellationToken cancellation)
    {
        var entry = archive.GetEntry("word/document.xml") ?? throw new InvalidDataException("Missing Word document XML.");
        var xml = LoadXml(entry);
        XNamespace w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
        var output = new StringBuilder();
        foreach (var paragraph in xml.Descendants(w + "p"))
        {
            cancellation.ThrowIfCancellationRequested();
            output.AppendLine(string.Concat(paragraph.Descendants(w + "t").Select(t => t.Value)));
            if (output.Length > MaxOutput) break;
        }
        return Finish(output);
    }

    private static string ReadExcel(ZipArchive archive, CancellationToken cancellation)
    {
        XNamespace s = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
        string[] sharedStrings = [];
        if (archive.GetEntry("xl/sharedStrings.xml") is { } stringsEntry)
            sharedStrings = LoadXml(stringsEntry).Descendants(s + "si")
                .Select(si => string.Concat(si.Descendants(s + "t").Select(t => t.Value))).ToArray();
        var output = new StringBuilder("Saved spreadsheet cells (raw/cached values; formulas are not recalculated).\n");
        foreach (var entry in archive.Entries.Where(e => e.FullName.StartsWith("xl/worksheets/sheet", StringComparison.Ordinal)
            && e.FullName.EndsWith(".xml", StringComparison.Ordinal)).OrderBy(e => e.FullName).Take(20))
        {
            cancellation.ThrowIfCancellationRequested();
            output.AppendLine("\n" + entry.Name);
            foreach (var row in LoadXml(entry).Descendants(s + "row").Take(300))
            {
                cancellation.ThrowIfCancellationRequested();
                foreach (var cell in row.Elements(s + "c").Take(100))
                {
                    var value = cell.Element(s + "v")?.Value ?? "";
                    var type = (string?)cell.Attribute("t");
                    if (type == "s" && int.TryParse(value, out var index) && index >= 0 && index < sharedStrings.Length)
                        value = sharedStrings[index];
                    else if (type == "inlineStr")
                        value = string.Concat(cell.Descendants(s + "t").Select(t => t.Value));
                    var formula = cell.Element(s + "f")?.Value;
                    output.Append($"{(string?)cell.Attribute("r")}: {value}");
                    if (formula is not null) output.Append(" [=" + formula + "]");
                    output.Append(" | ");
                    if (output.Length > MaxOutput) return Finish(output);
                }
                output.AppendLine();
            }
        }
        return Finish(output);
    }

    private static string ReadSlides(ZipArchive archive, CancellationToken cancellation)
    {
        XNamespace a = "http://schemas.openxmlformats.org/drawingml/2006/main";
        var output = new StringBuilder("Saved slide text (not a rendered layout).\n");
        var slides = archive.Entries.Where(e => e.FullName.StartsWith("ppt/slides/slide", StringComparison.Ordinal)
            && e.FullName.EndsWith(".xml", StringComparison.Ordinal));
        foreach (var slide in slides.OrderBy(e => int.TryParse(Path.GetFileNameWithoutExtension(e.Name)[5..], out var n) ? n : int.MaxValue).Take(100))
        {
            cancellation.ThrowIfCancellationRequested();
            output.AppendLine("\n" + slide.Name);
            foreach (var text in LoadXml(slide).Descendants(a + "t"))
            {
                output.AppendLine(text.Value);
                if (output.Length > MaxOutput) return Finish(output);
            }
        }
        return Finish(output);
    }
}
