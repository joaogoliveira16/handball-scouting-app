using System.Buffers.Binary;
using System.Text;
using HandballScouting.Api;
using Xunit;

namespace HandballScouting.Tests;

public class EscudosTests
{
    private static readonly byte[] CabecalhoPng = { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0 };
    private static readonly byte[] CabecalhoJpeg = { 0xFF, 0xD8, 0xFF, 0xE0, 0, 0x10 };

    private static byte[] Webp() => Encoding.ASCII.GetBytes("RIFF").Concat(new byte[] { 0x24, 0, 0, 0 }).Concat(Encoding.ASCII.GetBytes("WEBPVP8 ")).ToArray();

    // Imagens de 1x1 pixel verdadeiras (feitas por uma biblioteca de imagens), completas do princípio ao fim.
    private static readonly byte[] PngValido = Convert.FromBase64String("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==");
    private static readonly byte[] JpegValido = Convert.FromBase64String("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDCooorzj7E/9k=");
    private static readonly byte[] WebpValido = Convert.FromBase64String("UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAdQjyLXo/+BiOh/AAA=");
    private static readonly byte[] Intruso = Encoding.ASCII.GetBytes("<html><script>alert(1)</script></html><?php echo 1; ?>");

    /// <summary>Um PNG verdadeiro com exatamente o tamanho pedido: um bloco extra (privado, ignorado pelos leitores) antes do IEND. O CRC do bloco não é verificado.</summary>
    private static byte[] PngDe(int bytes)
    {
        var enchimento = bytes - PngValido.Length - 12; // 12 = tamanho + nome + CRC do bloco extra
        var bloco = new byte[12 + enchimento];
        BinaryPrimitives.WriteUInt32BigEndian(bloco, (uint)enchimento);
        Encoding.ASCII.GetBytes("prVt").CopyTo(bloco, 4);
        return PngValido[..^12].Concat(bloco).Concat(PngValido[^12..]).ToArray();
    }

    [Fact]
    public void O_limite_sao_200_KB()
    {
        Assert.Equal(200 * 1024, Escudos.MaxBytes);
    }

    [Fact]
    public void Reconhece_png_jpeg_e_webp_pelos_primeiros_bytes()
    {
        Assert.Equal(Escudos.Png, Escudos.DetetarTipo(CabecalhoPng));
        Assert.Equal(Escudos.Jpeg, Escudos.DetetarTipo(CabecalhoJpeg));
        Assert.Equal(Escudos.Webp, Escudos.DetetarTipo(Webp()));
    }

    [Theory]
    [InlineData("<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>")]
    [InlineData("<?xml version=\"1.0\"?><svg/>")]
    [InlineData("GIF89a")]
    [InlineData("<html><body>não sou uma imagem</body></html>")]
    [InlineData("RIFF....WAVE")]
    public void Outros_formatos_nao_sao_aceites(string conteudo)
    {
        var (tipo, erro, status) = Escudos.Validar(Encoding.UTF8.GetBytes(conteudo));
        Assert.Null(tipo);
        Assert.Contains("PNG, JPEG ou WebP", erro);
        Assert.Equal(400, status);
    }

    [Fact]
    public void Um_png_curto_demais_para_ter_cabecalho_nao_e_aceite()
    {
        Assert.Null(Escudos.DetetarTipo(new byte[] { 0x89, 0x50, 0x4E }));
        Assert.Null(Escudos.DetetarTipo(new byte[] { 0xFF, 0xD8 }));
        Assert.Null(Escudos.DetetarTipo(Array.Empty<byte>()));
    }

    [Fact]
    public void Imagem_vazia_e_recusada()
    {
        var (tipo, erro, status) = Escudos.Validar(Array.Empty<byte>());
        Assert.Null(tipo);
        Assert.Contains("Falta a imagem", erro);
        Assert.Equal(400, status);
    }

    [Fact]
    public void Ate_200_KB_cabe_e_um_byte_a_mais_nao()
    {
        var (tipo, erro, status) = Escudos.Validar(PngDe(Escudos.MaxBytes));
        Assert.Equal(Escudos.Png, tipo);
        Assert.Null(erro);
        Assert.Equal(200, status);

        var (tipoGrande, erroGrande, statusGrande) = Escudos.Validar(PngDe(Escudos.MaxBytes + 1));
        Assert.Null(tipoGrande);
        Assert.Contains("200 KB", erroGrande);
        Assert.Equal(413, statusGrande);
    }

    [Fact]
    public void Imagens_completas_dos_tres_tipos_sao_aceites()
    {
        foreach (var (imagem, esperado) in new[] { (PngValido, Escudos.Png), (JpegValido, Escudos.Jpeg), (WebpValido, Escudos.Webp) })
        {
            var (tipo, erro, status) = Escudos.Validar(imagem);
            Assert.Equal(esperado, tipo);
            Assert.Null(erro);
            Assert.Equal(200, status);
        }
    }

    [Fact]
    public void Um_png_so_com_o_cabecalho_ou_cortado_nao_e_aceite()
    {
        var soCabecalho = CabecalhoPng.Concat(new byte[100]).ToArray();
        var cortado = PngValido[..^5];
        foreach (var imagem in new[] { soCabecalho, cortado })
        {
            var (tipo, erro, status) = Escudos.Validar(imagem);
            Assert.Null(tipo);
            Assert.Contains("incompleta ou tem dados a mais", erro);
            Assert.Equal(400, status);
        }
    }

    [Fact]
    public void Dados_escondidos_a_seguir_a_uma_imagem_verdadeira_sao_recusados()
    {
        // Começa como imagem (e até abre como imagem), mas traz HTML/PHP colado no fim: um «poliglota».
        var poliglotas = new[]
        {
            PngValido.Concat(Intruso).ToArray(),
            JpegValido.Concat(Intruso).ToArray(),
            JpegValido.Concat(Intruso).Concat(new byte[] { 0xFF, 0xD9 }).ToArray(), // acaba em EOI, mas o primeiro EOI não é o fim
            WebpValido.Concat(Intruso).ToArray(),
        };
        foreach (var ficheiro in poliglotas)
        {
            var (tipo, erro, status) = Escudos.Validar(ficheiro);
            Assert.Null(tipo);
            Assert.Contains("incompleta ou tem dados a mais", erro);
            Assert.Equal(400, status);
        }
    }

    [Fact]
    public void Um_webp_com_o_tamanho_do_riff_errado_ou_um_jpeg_cortado_nao_e_aceite()
    {
        var tamanhoErrado = (byte[])WebpValido.Clone();
        tamanhoErrado[4] += 4;
        Assert.Null(Escudos.Validar(tamanhoErrado).Tipo);
        Assert.Null(Escudos.Validar(JpegValido[..^2]).Tipo);   // sem o EOI
        Assert.Null(Escudos.Validar(JpegValido[..20]).Tipo);   // cortado a meio de um segmento
    }
}
