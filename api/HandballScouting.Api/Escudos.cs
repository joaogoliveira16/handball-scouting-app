using System.Buffers.Binary;

namespace HandballScouting.Api;

/// <summary>Regras do escudo (símbolo) de uma equipa: tamanho máximo, tipos de imagem aceites e estrutura do ficheiro.</summary>
public static class Escudos
{
    /// <summary>Tamanho máximo da imagem guardada. O browser reduz o escudo antes de o enviar, por isso chega a poucos KB.</summary>
    public const int MaxBytes = 200 * 1024;

    public const string Png = "image/png";
    public const string Jpeg = "image/jpeg";
    public const string Webp = "image/webp";

    /// <summary>
    /// Descobre o tipo da imagem pelos primeiros bytes (e não pelo que o cliente diz): PNG, JPEG ou WebP.
    /// Devolve null para qualquer outra coisa (por exemplo SVG, que pode trazer scripts).
    /// </summary>
    public static string? DetetarTipo(ReadOnlySpan<byte> dados)
    {
        if (dados.Length >= 8 && dados[..8].SequenceEqual(new byte[] { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A }))
            return Png;
        if (dados.Length >= 3 && dados[0] == 0xFF && dados[1] == 0xD8 && dados[2] == 0xFF)
            return Jpeg;
        // WebP: "RIFF" + 4 bytes de tamanho + "WEBP"
        if (dados.Length >= 12 && dados[..4].SequenceEqual("RIFF"u8) && dados.Slice(8, 4).SequenceEqual("WEBP"u8))
            return Webp;
        return null;
    }

    /// <summary>
    /// Valida a imagem enviada. Devolve o tipo (e nenhum erro) ou o erro a mostrar com o estado HTTP
    /// (400 imagem em falta, de outro tipo ou mal formada, 413 demasiado grande).
    /// </summary>
    public static (string? Tipo, string? Erro, int Status) Validar(ReadOnlySpan<byte> dados)
    {
        if (dados.Length == 0)
            return (null, "Falta a imagem do escudo.", 400);
        if (dados.Length > MaxBytes)
            return (null, $"O escudo tem de ter no máximo {MaxBytes / 1024} KB.", 413);
        var tipo = DetetarTipo(dados);
        if (tipo is null)
            return (null, "O escudo tem de ser uma imagem PNG, JPEG ou WebP.", 400);
        // Os primeiros bytes não chegam: um ficheiro pode começar como PNG e trazer a seguir outra coisa (HTML, PHP, um zip...).
        if (!EstruturaValida(tipo, dados))
            return (null, "A imagem do escudo está incompleta ou tem dados a mais. Escolhe outra imagem.", 400);
        return (tipo, null, 200);
    }

    /// <summary>
    /// Percorre o ficheiro inteiro, do princípio ao fim, e confirma que é só a imagem do tipo detetado: sem nada antes nem
    /// depois e com os blocos todos certos (PNG até ao IEND, JPEG até ao EOI, WebP com o tamanho do RIFF certo).
    /// Não descodifica os pixels nem tira os metadados: isso exigiria uma biblioteca de imagens.
    /// </summary>
    public static bool EstruturaValida(string tipo, ReadOnlySpan<byte> dados) => tipo switch
    {
        Png => PngCompleto(dados),
        Jpeg => JpegCompleto(dados),
        Webp => WebpCompleto(dados),
        _ => false,
    };

    private static bool Letra(byte b) => (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z');

    /// <summary>PNG: assinatura + blocos «tamanho, nome, dados, CRC»; começa em IHDR, tem IDAT e acaba em IEND, sem nada a seguir.</summary>
    private static bool PngCompleto(ReadOnlySpan<byte> d)
    {
        var pos = 8;
        var primeiro = true;
        var temDados = false;
        while (pos + 12 <= d.Length)
        {
            var tamanho = (long)BinaryPrimitives.ReadUInt32BigEndian(d.Slice(pos, 4));
            var nome = d.Slice(pos + 4, 4);
            foreach (var b in nome)
                if (!Letra(b)) return false;
            var fim = pos + 12L + tamanho;
            if (fim > d.Length) return false;
            if (primeiro)
            {
                if (!nome.SequenceEqual("IHDR"u8) || tamanho != 13) return false;
                if (BinaryPrimitives.ReadUInt32BigEndian(d.Slice(pos + 8, 4)) == 0 || BinaryPrimitives.ReadUInt32BigEndian(d.Slice(pos + 12, 4)) == 0)
                    return false;
                primeiro = false;
            }
            else if (nome.SequenceEqual("IDAT"u8))
                temDados = true;
            else if (nome.SequenceEqual("IEND"u8))
                return tamanho == 0 && temDados && fim == d.Length;
            pos = (int)fim;
        }
        return false;
    }

    /// <summary>
    /// JPEG: SOI + segmentos «FF marcador tamanho dados» + imagem (depois de SOS, onde um FF só pode vir seguido de 00, de um RSTn ou de
    /// FF) + EOI como últimos dois bytes. Tudo o que não for isto (bytes soltos entre segmentos, dados depois do EOI) é recusado.
    /// </summary>
    private static bool JpegCompleto(ReadOnlySpan<byte> d)
    {
        var pos = 2;
        var temQuadro = false;
        var temImagem = false;
        while (pos + 2 <= d.Length)
        {
            if (d[pos] != 0xFF) return false;
            var marcador = d[pos + 1];
            if (marcador == 0xFF) { pos++; continue; }
            if (marcador == 0xD9) return temImagem && pos + 2 == d.Length;
            if (marcador == 0x00 || marcador == 0x01 || marcador == 0xD8 || (marcador >= 0xD0 && marcador <= 0xD7)) return false;
            if (pos + 4 > d.Length) return false;
            var tamanho = (d[pos + 2] << 8) | d[pos + 3];
            if (tamanho < 2 || pos + 2 + tamanho > d.Length) return false;
            if (marcador >= 0xC0 && marcador <= 0xCF && marcador != 0xC4 && marcador != 0xC8 && marcador != 0xCC) temQuadro = true;
            pos += 2 + tamanho;
            if (marcador != 0xDA) continue;
            if (!temQuadro) return false;
            temImagem = true;
            while (pos + 1 < d.Length && !(d[pos] == 0xFF && d[pos + 1] != 0x00 && d[pos + 1] != 0xFF && !(d[pos + 1] >= 0xD0 && d[pos + 1] <= 0xD7)))
                pos++;
            if (pos + 1 >= d.Length) return false;
        }
        return false;
    }

    /// <summary>WebP: «RIFF» + tamanho (tudo o que vem depois dos 8 primeiros bytes) + «WEBP» + blocos «nome, tamanho, dados» até ao fim exato do ficheiro.</summary>
    private static bool WebpCompleto(ReadOnlySpan<byte> d)
    {
        if (d.Length < 20) return false;
        if (BinaryPrimitives.ReadUInt32LittleEndian(d.Slice(4, 4)) != (uint)(d.Length - 8)) return false;
        var primeiro = d.Slice(12, 4);
        if (!(primeiro.SequenceEqual("VP8 "u8) || primeiro.SequenceEqual("VP8L"u8) || primeiro.SequenceEqual("VP8X"u8))) return false;
        var pos = 12;
        while (pos + 8 <= d.Length)
        {
            var tamanho = (long)BinaryPrimitives.ReadUInt32LittleEndian(d.Slice(pos + 4, 4));
            var fim = pos + 8L + tamanho + (tamanho & 1); // blocos de tamanho ímpar levam 1 byte de enchimento
            if (fim > d.Length) return false;
            pos = (int)fim;
        }
        return pos == d.Length;
    }
}

/// <summary>A imagem de um escudo tal como está na base de dados.</summary>
public class EscudoImagem
{
    public string Tipo { get; set; } = "";
    public byte[] Dados { get; set; } = Array.Empty<byte>();
    public long Versao { get; set; }
}
