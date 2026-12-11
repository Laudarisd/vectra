using System.IO.Compression;
using System.Text;
using System.Xml;
using System.Xml.Linq;

namespace Vectra.Core;

// Read saved Open XML documents without launching Office or executing macros.
public static class OfficeDocumentReader
{
    // The largest XML part that will be loaded from inside a document.
    private const int MaxXmlBytes = 4_000_000;

    // The most text characters returned for one document.
    private const int MaxOutput = 64_000;

    // Read the text of a .docx, .xlsx or .pptx file.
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

    // Bound decompression and disable external entities.
    private static XDocument LoadXml(ZipArchiveEntry entry)
    {
        if (entry.Length > MaxXmlBytes)
            throw new InvalidDataException("Office XML exceeds preview limit.");
        using var stream = entry.Open();
        using var reader = XmlReader.Create(stream, new XmlReaderSettings
        {
            DtdProcessing = DtdProcessing.Prohibit,
            XmlResolver = null,
            MaxCharactersInDocument = MaxXmlBytes
        });
        return XDocument.Load(reader);
    }

    // Return the collected text, cut to the output limit.
    private static string Finish(StringBuilder output)
    {
        return output.Length > MaxOutput
            ? output.ToString(0, MaxOutput) + "\n[Document preview truncated]"
            : output.ToString();
    }

    // True when a zip entry name looks like "<prefix>...xml", for example xl/worksheets/sheet1.xml.
    private static bool IsPart(ZipArchiveEntry entry, string prefix)
    {
        return entry.FullName.StartsWith(prefix, StringComparison.Ordinal)
            && entry.FullName.EndsWith(".xml", StringComparison.Ordinal);
    }

    // Word: one output line per paragraph.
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
            if (output.Length > MaxOutput)
                break;
        }
        return Finish(output);
    }

    // Excel: list cell values (and formulas) for up to 20 sheets, 300 rows and 100 cells per row.
    private static string ReadExcel(ZipArchive archive, CancellationToken cancellation)
    {
        XNamespace s = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";

        // Excel stores repeated text once in a shared table; cells refer to it by index.
        string[] sharedStrings = [];
        if (archive.GetEntry("xl/sharedStrings.xml") is { } stringsEntry)
            sharedStrings = LoadXml(stringsEntry).Descendants(s + "si")
                .Select(si => string.Concat(si.Descendants(s + "t").Select(t => t.Value))).ToArray();

        var output = new StringBuilder("Saved spreadsheet cells (raw/cached values; formulas are not recalculated).\n");
        var sheets = archive.Entries.Where(e => IsPart(e, "xl/worksheets/sheet")).OrderBy(e => e.FullName).Take(20);
        foreach (var entry in sheets)
        {
            cancellation.ThrowIfCancellationRequested();
            output.AppendLine("\n" + entry.Name);
            foreach (var row in LoadXml(entry).Descendants(s + "row").Take(300))
            {
                cancellation.ThrowIfCancellationRequested();
                foreach (var cell in row.Elements(s + "c").Take(100))
                {
                    AppendCell(output, cell, s, sharedStrings);
                    if (output.Length > MaxOutput)
                        return Finish(output);
                }
                output.AppendLine();
            }
        }
        return Finish(output);
    }

    // Write one cell as "A1: value [=formula] | ".
    private static void AppendCell(StringBuilder output, XElement cell, XNamespace s, string[] sharedStrings)
    {
        var value = cell.Element(s + "v")?.Value ?? "";
        var type = (string?)cell.Attribute("t");
        if (type == "s" && int.TryParse(value, out var index) && index >= 0 && index < sharedStrings.Length)
            value = sharedStrings[index];
        else if (type == "inlineStr")
            value = string.Concat(cell.Descendants(s + "t").Select(t => t.Value));
        var formula = cell.Element(s + "f")?.Value;
        output.Append($"{(string?)cell.Attribute("r")}: {value}");
        if (formula is not null)
            output.Append(" [=" + formula + "]");
        output.Append(" | ");
    }

    // The number in a slide file name such as "slide12.xml"; unknown names sort last.
    private static int SlideNumber(ZipArchiveEntry slide)
    {
        return int.TryParse(Path.GetFileNameWithoutExtension(slide.Name)[5..], out var number) ? number : int.MaxValue;
    }

    // PowerPoint: the text of up to 100 slides, in slide order.
    private static string ReadSlides(ZipArchive archive, CancellationToken cancellation)
    {
        XNamespace a = "http://schemas.openxmlformats.org/drawingml/2006/main";
        var output = new StringBuilder("Saved slide text (not a rendered layout).\n");
        var slides = archive.Entries.Where(e => IsPart(e, "ppt/slides/slide")).OrderBy(SlideNumber).Take(100);
        foreach (var slide in slides)
        {
            cancellation.ThrowIfCancellationRequested();
            output.AppendLine("\n" + slide.Name);
            foreach (var text in LoadXml(slide).Descendants(a + "t"))
            {
                output.AppendLine(text.Value);
                if (output.Length > MaxOutput)
                    return Finish(output);
            }
        }
        return Finish(output);
    }
}
