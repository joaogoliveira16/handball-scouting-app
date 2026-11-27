// Quem pode chamar cada rota da API está decidido em Program.cs pelo grupo onde a rota nasce:
//   api        -> pública (cada rota pública tem de estar na lista abaixo)
//   leitura    -> ExigirAcessoAoJogo (dono do jogo, link de partilha ou jogo ao vivo visível a convidados)
//   protegido  -> ExigirConta (sessão iniciada)
//   admin      -> ExigirAdmin (sessão de administrador: 401 sem sessão, 403 sem ser admin)
// Este teste lê Program.cs e fixa isso: uma rota nova posta no grupo errado (por exemplo uma rota de administração fora do
// grupo /admin, ou uma rota que escreve dados no grupo público) faz o teste falhar, em vez de ficar aberta sem ninguém reparar.
// Que cada guarda faz mesmo o que promete (401, 403, 404) é visto pelos testes de integração, com a API a sério.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const API = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../api/HandballScouting.Api');
const program = fs.readFileSync(path.join(API, 'Program.cs'), 'utf8');
const autenticacao = fs.readFileSync(path.join(API, 'Autenticacao.cs'), 'utf8');

/** Os grupos de rotas declarados em Program.cs: nome -> { prefixo completo, guarda (a do grupo ou a herdada) }. */
function lerGrupos() {
  const grupos = { app: { prefixo: '', guarda: 'publica' } };
  const declaracao = /^var (\w+) = (\w+)\.MapGroup\("([^"]*)"\)(?:\.(Exigir\w+)\(\))?;/gm;
  for (const [, nome, pai, prefixo, guarda] of program.matchAll(declaracao)) {
    assert.ok(grupos[pai], `o grupo «${nome}» nasce de «${pai}», que não foi declarado antes`);
    grupos[nome] = { prefixo: grupos[pai].prefixo + prefixo, guarda: guarda ?? grupos[pai].guarda };
  }
  return grupos;
}

/** Todas as rotas «grupo.MapGet("/caminho", ...)»: { metodo, caminho, grupo, guarda }. */
function lerRotas() {
  const grupos = lerGrupos();
  const rotas = [];
  for (const [, grupo, metodo, caminho] of program.matchAll(/^(\w+)\.Map(Get|Post|Put|Delete|Patch)\(\s*"([^"]*)"/gm)) {
    assert.ok(grupos[grupo], `a rota ${metodo.toUpperCase()} ${caminho} está num grupo que não conheço («${grupo}»)`);
    rotas.push({ metodo: metodo.toUpperCase(), caminho: grupos[grupo].prefixo + caminho, grupo, guarda: grupos[grupo].guarda });
  }
  return rotas;
}

const grupos = lerGrupos();
const rotas = lerRotas();
const nomeDe = (r) => `${r.metodo} ${r.caminho}`;

// As únicas rotas que qualquer pessoa pode chamar sem sessão. Acrescentar uma aqui é uma decisão, não um acaso.
const PUBLICAS = [
  'GET /api/saude',
  'GET /api/tipos-evento',
  'GET /api/equipas/{id:int}/escudo',
  'GET /api/convidado/jogos-em-direto',
  'GET /api/conta',
  'POST /api/conta/registar',
  'POST /api/conta/confirmar-email',
  'POST /api/conta/reenviar-confirmacao',
  'POST /api/conta/esqueci-palavra-passe',
  'POST /api/conta/redefinir-palavra-passe',
  'POST /api/conta/entrar',
  'POST /api/conta/sair',
];

test('o teste lê as rotas de Program.cs (e não ficou cego)', () => {
  assert.ok(rotas.length >= 55, `só encontrei ${rotas.length} rotas`);
  for (const guarda of ['publica', 'ExigirAcessoAoJogo', 'ExigirConta', 'ExigirAdmin'])
    assert.ok(rotas.some((r) => r.guarda === guarda), `não encontrei nenhuma rota com a guarda ${guarda}`);
});

test('os grupos têm a guarda certa (ponto 1: /admin; ponto 2: ler e escrever só o que é teu)', () => {
  assert.equal(grupos.api.prefixo, '/api');
  assert.equal(grupos.api.guarda, 'publica');
  assert.equal(grupos.conta.guarda, 'publica');
  assert.equal(grupos.leitura.guarda, 'ExigirAcessoAoJogo');
  assert.equal(grupos.protegido.guarda, 'ExigirConta');
  assert.equal(grupos.admin.guarda, 'ExigirAdmin');
  assert.equal(grupos.admin.prefixo, '/api/admin');
});

test('as rotas públicas são exatamente as combinadas', () => {
  const publicas = rotas.filter((r) => r.guarda === 'publica').map(nomeDe).sort();
  assert.deepEqual(publicas, [...PUBLICAS].sort());
});

test('tudo o que está debaixo de /api/admin passa pela guarda de administrador, e só isso', () => {
  for (const r of rotas) {
    const naAdmin = r.caminho === '/api/admin' || r.caminho.startsWith('/api/admin/');
    if (naAdmin) assert.equal(r.guarda, 'ExigirAdmin', `${nomeDe(r)} está na área de administração sem guarda de administrador`);
    else assert.notEqual(r.guarda, 'ExigirAdmin', `${nomeDe(r)} usa a guarda de administrador fora de /api/admin`);
  }
  assert.ok(rotas.filter((r) => r.guarda === 'ExigirAdmin').length >= 15);
});

test('nenhuma rota que cria, muda ou apaga dados é pública, a não ser as da conta', () => {
  for (const r of rotas.filter((x) => x.metodo !== 'GET' && x.guarda === 'publica'))
    assert.ok(r.caminho.startsWith('/api/conta/'), `${nomeDe(r)} escreve dados sem sessão`);
});

test('as rotas que mexem num jogo ou numa equipa pedem sessão (a posse é conferida a seguir, no serviço)', () => {
  const sensiveis = rotas.filter((r) => /^\/api\/(jogos|equipas|jogadores)\b/.test(r.caminho) && r.caminho !== '/api/equipas/{id:int}/escudo');
  assert.ok(sensiveis.length > 25);
  for (const r of sensiveis) {
    if (r.metodo !== 'GET') assert.equal(r.guarda, 'ExigirConta', `${nomeDe(r)} muda dados e não pede sessão`);
    else assert.notEqual(r.guarda, 'publica', `${nomeDe(r)} mostra dados de jogos ou equipas a qualquer pessoa`);
  }
});

test('o hub de tempo real é um só e o acesso ao jogo é conferido lá dentro', () => {
  assert.equal([...program.matchAll(/\.MapHub</g)].length, 1);
  const hub = fs.readFileSync(path.join(API, 'Hubs', 'JogoHub.cs'), 'utf8');
  assert.match(hub, /PodeVerJogoAsync/, 'EntrarNoJogo tem de voltar a perguntar se esta pessoa pode ver o jogo');
});

test('a guarda de administrador responde 401 sem sessão e 403 a quem não é admin, sem guardar em cache', () => {
  const inicio = autenticacao.indexOf('ExigirAdmin');
  assert.ok(inicio >= 0, 'ExigirAdmin não existe em Autenticacao.cs');
  const corpo = autenticacao.slice(inicio, inicio + 1800);
  assert.match(corpo, /401/);
  assert.match(corpo, /403/);
  assert.match(corpo, /\.Admin\b/);
  assert.match(corpo, /no-store/i);
});
