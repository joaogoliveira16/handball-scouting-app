using System.Net;
using HandballScouting.Api;

namespace HandballScouting.Tests;

public class LimitePorIpTests
{
    private sealed class RelogioFalso : TimeProvider
    {
        public DateTimeOffset Agora { get; set; } = new(2026, 11, 27, 20, 0, 0, TimeSpan.Zero);
        public override DateTimeOffset GetUtcNow() => Agora;
    }

    private const string Atacante = "198.51.100.7";

    [Fact]
    public void Muitas_entradas_falhadas_do_mesmo_endereco_bloqueiam_esse_endereco()
    {
        var limite = new LimitePorIp(new RelogioFalso(), maxEntradasFalhadas: 20);
        for (var i = 0; i < 19; i++) limite.Registar(LimitePorIp.Grupo.EntradaFalhada, Atacante);
        Assert.False(limite.Bloqueado(LimitePorIp.Grupo.EntradaFalhada, Atacante));
        limite.Registar(LimitePorIp.Grupo.EntradaFalhada, Atacante);
        Assert.True(limite.Bloqueado(LimitePorIp.Grupo.EntradaFalhada, Atacante));
    }

    [Fact]
    public void Os_valores_por_omissao_travam_quem_experimenta_emails_diferentes_do_mesmo_sitio()
    {
        // 20 tentativas falhadas em 10 minutos é muito mais do que qualquer pessoa precisa para acertar na palavra-passe
        var limite = new LimitePorIp(new RelogioFalso());
        for (var i = 0; i < 20; i++) limite.Registar(LimitePorIp.Grupo.EntradaFalhada, Atacante);
        Assert.True(limite.Bloqueado(LimitePorIp.Grupo.EntradaFalhada, Atacante));
        for (var i = 0; i < 10; i++) limite.Registar(LimitePorIp.Grupo.Registo, Atacante);
        Assert.True(limite.Bloqueado(LimitePorIp.Grupo.Registo, Atacante));
    }

    [Fact]
    public void Cada_endereco_tem_a_sua_contagem()
    {
        var limite = new LimitePorIp(new RelogioFalso(), maxEntradasFalhadas: 2);
        limite.Registar(LimitePorIp.Grupo.EntradaFalhada, Atacante);
        limite.Registar(LimitePorIp.Grupo.EntradaFalhada, Atacante);
        Assert.True(limite.Bloqueado(LimitePorIp.Grupo.EntradaFalhada, Atacante));
        Assert.False(limite.Bloqueado(LimitePorIp.Grupo.EntradaFalhada, "203.0.113.20"));
    }

    [Fact]
    public void Cada_grupo_tem_o_seu_limite()
    {
        var limite = new LimitePorIp(new RelogioFalso(), maxEntradasFalhadas: 1);
        limite.Registar(LimitePorIp.Grupo.EntradaFalhada, Atacante);
        Assert.True(limite.Bloqueado(LimitePorIp.Grupo.EntradaFalhada, Atacante));
        Assert.False(limite.Bloqueado(LimitePorIp.Grupo.Registo, Atacante));
        Assert.False(limite.Bloqueado(LimitePorIp.Grupo.PedidoDeEmail, Atacante));
        Assert.False(limite.Bloqueado(LimitePorIp.Grupo.Link, Atacante));
    }

    [Fact]
    public void O_bloqueio_acaba_quando_a_janela_passa()
    {
        var relogio = new RelogioFalso();
        var limite = new LimitePorIp(relogio, maxEntradasFalhadas: 1);
        limite.Registar(LimitePorIp.Grupo.EntradaFalhada, Atacante);
        Assert.True(limite.Bloqueado(LimitePorIp.Grupo.EntradaFalhada, Atacante));
        relogio.Agora += limite.Janela(LimitePorIp.Grupo.EntradaFalhada) + TimeSpan.FromSeconds(1);
        Assert.False(limite.Bloqueado(LimitePorIp.Grupo.EntradaFalhada, Atacante));
    }

    [Fact]
    public void Enderecos_ignorados_nunca_bloqueiam_em_qualquer_forma_de_os_escrever()
    {
        var limite = new LimitePorIp(new RelogioFalso(), ignorar: ["127.0.0.1", "::1"], maxEntradasFalhadas: 1);
        foreach (var ip in new[] { "127.0.0.1", "::1", IpDoCliente.Normalizar("::ffff:127.0.0.1") })
        {
            limite.Registar(LimitePorIp.Grupo.EntradaFalhada, ip);
            limite.Registar(LimitePorIp.Grupo.EntradaFalhada, ip);
            Assert.False(limite.Bloqueado(LimitePorIp.Grupo.EntradaFalhada, ip));
        }
        limite.Registar(LimitePorIp.Grupo.EntradaFalhada, Atacante);
        Assert.True(limite.Bloqueado(LimitePorIp.Grupo.EntradaFalhada, Atacante));
    }

    [Fact]
    public void O_endereco_do_cliente_e_o_ultimo_de_X_Forwarded_For()
    {
        // o nginx põe sozinho o endereço do cliente; o que o cliente escrever vem antes e não conta
        Assert.Equal("203.0.113.9", IpDoCliente.Escolher("203.0.113.9", IPAddress.Parse("172.18.0.2")));
        Assert.Equal("203.0.113.9", IpDoCliente.Escolher("6.6.6.6, 7.7.7.7, 203.0.113.9", IPAddress.Parse("172.18.0.2")));
        Assert.Equal("2001:db8::1", IpDoCliente.Escolher(" 2001:db8::1 ", IPAddress.Parse("172.18.0.2")));
    }

    [Fact]
    public void Sem_cabecalho_valido_usa_a_ligacao_direta()
    {
        Assert.Equal("172.18.0.2", IpDoCliente.Escolher(null, IPAddress.Parse("172.18.0.2")));
        Assert.Equal("172.18.0.2", IpDoCliente.Escolher("", IPAddress.Parse("172.18.0.2")));
        Assert.Equal("172.18.0.2", IpDoCliente.Escolher("não-é-um-ip", IPAddress.Parse("172.18.0.2")));
        Assert.Equal("desconhecido", IpDoCliente.Escolher(null, null));
    }

    [Fact]
    public void Um_endereco_IPv4_dentro_de_IPv6_e_o_mesmo_endereco()
    {
        Assert.Equal("203.0.113.9", IpDoCliente.Escolher("::ffff:203.0.113.9", null));
        Assert.Equal("203.0.113.9", IpDoCliente.Normalizar("::FFFF:203.0.113.9"));
        Assert.Equal("", IpDoCliente.Normalizar("isto não é um ip"));
    }
}
