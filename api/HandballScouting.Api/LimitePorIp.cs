using System.Net;

namespace HandballScouting.Api;

/// <summary>
/// Limites por endereço IP nas rotas da conta (entrar, registar, pedir emails, usar links). Completam os limites por
/// email (<see cref="LimiteTentativas"/> e <see cref="LimiteEnvios"/>): quem tenta muitos emails diferentes a partir
/// do mesmo sítio, ou enche a base de dados de contas, esbarra aqui. Ficam em memória (reiniciam com a API).
/// </summary>
public sealed class LimitePorIp
{
    public enum Grupo
    {
        /// <summary>Entrar com email ou palavra-passe errados (só as falhas contam: entrar bem não limpa nada).</summary>
        EntradaFalhada,
        /// <summary>Criar contas.</summary>
        Registo,
        /// <summary>Pedir um email de confirmação ou de recuperação da palavra-passe.</summary>
        PedidoDeEmail,
        /// <summary>Usar o código de um link de email (confirmar a conta ou escolher outra palavra-passe).</summary>
        Link
    }

    private readonly Dictionary<Grupo, LimiteTentativas> _limites;
    private readonly HashSet<string> _ignorar;

    /// <param name="ignorar">Endereços sem limite (só para testes automáticos: Limites__Ignorar). Vazio em produção.</param>
    public LimitePorIp(TimeProvider relogio, IEnumerable<string>? ignorar = null,
        int maxEntradasFalhadas = 20, int maxRegistos = 10, int maxPedidosDeEmail = 10, int maxLinks = 30)
    {
        _limites = new Dictionary<Grupo, LimiteTentativas>
        {
            [Grupo.EntradaFalhada] = new(relogio, maxEntradasFalhadas, TimeSpan.FromMinutes(10)),
            [Grupo.Registo] = new(relogio, maxRegistos, TimeSpan.FromHours(1)),
            [Grupo.PedidoDeEmail] = new(relogio, maxPedidosDeEmail, TimeSpan.FromMinutes(15)),
            [Grupo.Link] = new(relogio, maxLinks, TimeSpan.FromMinutes(10)),
        };
        _ignorar = (ignorar ?? Array.Empty<string>()).Select(IpDoCliente.Normalizar).Where(ip => ip.Length > 0).ToHashSet(StringComparer.OrdinalIgnoreCase);
    }

    public bool Bloqueado(Grupo grupo, string ip) => !_ignorar.Contains(ip) && _limites[grupo].Bloqueado(ip);

    /// <summary>Conta um pedido (ou uma falha, no caso de <see cref="Grupo.EntradaFalhada"/>) deste endereço.</summary>
    public void Registar(Grupo grupo, string ip)
    {
        if (!_ignorar.Contains(ip)) _limites[grupo].RegistarFalha(ip);
    }

    /// <summary>Quanto tempo falta, no máximo, para o endereço poder tentar outra vez (cabeçalho Retry-After).</summary>
    public TimeSpan Janela(Grupo grupo) => _limites[grupo].Janela;

    private static readonly char[] Separadores = [',', ';', ' '];

    /// <summary>Lê Limites:Ignorar (endereços separados por vírgula, ponto e vírgula ou espaço).</summary>
    public static IReadOnlyList<string> LerIgnorados(Microsoft.Extensions.Configuration.IConfiguration configuracao) =>
        (configuracao["Limites:Ignorar"] ?? "").Split(Separadores, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
}

/// <summary>Qual é o endereço de quem fez o pedido.</summary>
public static class IpDoCliente
{
    /// <summary>
    /// O nginx põe em X-Forwarded-For um único endereço, o do cliente (o que o cliente mandar nesse cabeçalho não passa),
    /// e a API só se alcança através dele. Por isso conta-se o último endereço da lista; sem proxy (testes, desenvolvimento)
    /// usa-se o da ligação direta.
    /// </summary>
    public static string De(HttpContext http) =>
        Escolher(http.Request.Headers["X-Forwarded-For"].ToString(), http.Connection.RemoteIpAddress);

    /// <summary>A regra de <see cref="De"/> sobre os dois valores (separada para se poder testar sem um pedido).</summary>
    public static string Escolher(string? cabecalhoXForwardedFor, IPAddress? ligacaoDireta)
    {
        if (!string.IsNullOrWhiteSpace(cabecalhoXForwardedFor))
        {
            var ultimo = cabecalhoXForwardedFor.Split(',')[^1].Trim();
            var normalizado = Normalizar(ultimo);
            if (normalizado.Length > 0) return normalizado;
        }
        return ligacaoDireta is null ? "desconhecido" : Normalizar(ligacaoDireta.ToString());
    }

    /// <summary>Escreve o endereço sempre da mesma maneira (::ffff:1.2.3.4 é o mesmo que 1.2.3.4).</summary>
    public static string Normalizar(string? texto)
    {
        if (!IPAddress.TryParse(texto?.Trim(), out var ip)) return "";
        return (ip.IsIPv4MappedToIPv6 ? ip.MapToIPv4() : ip).ToString();
    }
}
