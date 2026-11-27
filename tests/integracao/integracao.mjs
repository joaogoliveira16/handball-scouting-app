// Teste de integração da API verdadeira (contas, HTTP, SignalR e Excel) contra uma base PostgreSQL com os dados de exemplo.
//
//   API_URL=http://localhost:5080 EXCEL_DIR=./resultados node integracao/integracao.mjs
//
// Precisa da API a correr e de uma base de dados ACABADA DE CRIAR com db/init/*.sql: a primeira conta que o teste
// regista e confirma herda os dados de exemplo (equipas e jogos sem dono). A API tem de enviar os emails para uma caixa
// de correio de teste (Mailpit: SMTP 1025, API http em EMAIL_API=http://localhost:8025). A API tem de ter
// Administracao__Emails=admin-teste@exemplo.pt (é o email da conta de admin que o passo da administração regista; ver
// tests/api.sh). Sai com código 1 se alguma verificação falhar.
import fs from 'node:fs';
import path from 'node:path';
import * as signalR from '@microsoft/signalr';
import { esperarMensagens, lerMensagem, mensagensPara, tokenDe, ultimoToken } from '../correio.mjs';

const API = process.env.API_URL ?? 'http://localhost:5080';
const EXCEL_DIR = process.env.EXCEL_DIR ?? path.join(process.cwd(), 'resultados');
fs.mkdirSync(EXCEL_DIR, { recursive: true });

const falhas = [];
const linhas = [];
function ok(condicao, mensagem, detalhe = '') {
  const linha = `${condicao ? 'OK   ' : 'FALHA'} ${mensagem}${!condicao && detalhe ? `  -> ${detalhe}` : ''}`;
  linhas.push(linha);
  console.log(linha);
  if (!condicao) falhas.push(`${mensagem}${detalhe ? ` (${detalhe})` : ''}`);
}

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
async function ate(condicao, ms = 8000) {
  const limite = Date.now() + ms;
  while (Date.now() < limite) {
    if (condicao()) return true;
    await esperar(50);
  }
  return condicao();
}

// Cada "sessão" é um cliente com o seu cookie (como um browser). A anónima nunca tem cookie.
class Sessao {
  constructor(nome) { this.nome = nome; this.cookie = null; }
}
const principal = new Sessao('principal');   // a 1.ª conta: fica com os dados de exemplo
const segunda = new Sessao('segunda');       // a 2.ª conta: começa vazia
const anonima = new Sessao('anónima');       // quem só tem o link

function guardarCookie(sessao, resposta) {
  for (const linha of resposta.headers.getSetCookie?.() ?? []) {
    const par = linha.split(';')[0];
    const nome = par.slice(0, par.indexOf('='));
    const valor = par.slice(par.indexOf('=') + 1);
    if (nome === 'sessao') sessao.cookie = valor === '' ? null : `sessao=${valor}`;
  }
}

async function http(metodo, caminho, corpo, sessao = principal) {
  const cabecalhos = {};
  if (corpo !== undefined) cabecalhos['Content-Type'] = 'application/json';
  if (sessao.cookie) cabecalhos.Cookie = sessao.cookie;
  const resposta = await fetch(API + caminho, {
    method: metodo,
    headers: cabecalhos,
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  guardarCookie(sessao, resposta);
  const texto = await resposta.text();
  let json = null;
  try { json = texto ? JSON.parse(texto) : null; } catch { /* resposta sem JSON */ }
  return { status: resposta.status, json, texto, cabecalhos: resposta.headers, setCookie: resposta.headers.getSetCookie?.() ?? [] };
}

/** Pedido sem interpretar a resposta (ficheiros). */
function bruto(caminho, sessao = principal) {
  return fetch(API + caminho, { headers: sessao.cookie ? { Cookie: sessao.cookie } : {} });
}

/** Ligação ao hub com o cookie da sessão (o browser envia-o sozinho; aqui põe-se à mão). */
function ligarHub(sessao, nivel = signalR.LogLevel.Error) {
  return new signalR.HubConnectionBuilder()
    .withUrl(`${API}/hub/jogo`, { headers: sessao.cookie ? { Cookie: sessao.cookie } : {} })
    .configureLogging(nivel)
    .build();
}

/** O hub recusa o jogo? (jogo que não existe, de outra conta ou sem o código certo) */
async function hubRecusa(ligacao, jogoId, codigo) {
  try {
    await ligacao.invoke('EntrarNoJogo', jogoId, codigo ?? null);
    return false;
  } catch (erro) {
    return /Jogo não encontrado/.test(String(erro?.message ?? erro));
  }
}
const descricao = (r) => `HTTP ${r.status} ${r.texto.slice(0, 200)}`;

async function passo(nome, funcao) {
  console.log(`\n== ${nome}`);
  try {
    await funcao();
  } catch (erro) {
    ok(false, `${nome}: exceção inesperada`, String(erro?.stack ?? erro).split('\n').slice(0, 3).join(' | '));
  }
}

const sufixo = Date.now().toString(36);
let jogoNovo = null;   // { id, casaId, foraId, jogadores... } criado nos passos de cadastro

const emailPrincipal = `principal-${sufixo}@exemplo.pt`;
const emailSegunda = `segunda-${sufixo}@exemplo.pt`;
const SENHA = 'palavra-passe-123';
const equipaPrincipal = `Principal FC ${sufixo}`;   // a equipa da conta principal (pedida no registo)
const equipaSegunda = `Segunda FC ${sufixo}`;
const URL_PUBLICO = process.env.URL_PUBLICO ?? 'http://localhost:8080';   // App__UrlPublico da API: vai nos links dos emails

// ----------------------------------------------------------------------
await passo('Contas: sem sessão, registo, entrada, saída', async () => {
  // Sem sessão: tudo o que é da conta pede entrada (401); um jogo alheio "não existe" (404)
  const protegidas = [
    ['GET', '/api/conta'], ['GET', '/api/jogos'], ['GET', '/api/equipas'], ['POST', '/api/equipas'],
    ['GET', '/api/equipas/1/jogadores'], ['GET', '/api/equipas/1/estatisticas'], ['POST', '/api/equipas/1/jogadores'], ['PUT', '/api/jogadores/4'], ['DELETE', '/api/jogadores/4'],
    ['GET', '/api/jogos/2/eventos'], ['PUT', '/api/jogos/2/eventos/1'], ['POST', '/api/jogos'], ['PUT', '/api/jogos/2'], ['PUT', '/api/jogos/2/terminado'], ['DELETE', '/api/jogos/2'], ['GET', '/api/jogos/2/convocados'], ['PUT', '/api/jogos/2/convocados'],
    ['POST', '/api/jogos/2/eventos'], ['DELETE', '/api/jogos/2/eventos/1'],
  ];
  for (const [metodo, caminho] of protegidas) {
    const r = await http(metodo, caminho, ['POST', 'PUT'].includes(metodo) ? {} : undefined, anonima);
    ok(r.status === 401, `sem sessão: ${metodo} ${caminho} = 401`, descricao(r));
  }
  ok((await http('GET', '/api/saude', undefined, anonima)).status === 200, 'sem sessão: /api/saude continua aberto');
  for (const caminho of ['/api/jogos/2', '/api/jogos/2/estatisticas', '/api/jogos/2/estatisticas/eficacia', '/api/jogos/2/exportar.xlsx']) {
    const r = await http('GET', caminho, undefined, anonima);
    ok(r.status === 404, `sem sessão nem código: GET ${caminho} = 404 (o jogo "não existe")`, descricao(r));
  }

  // Registo com dados inválidos
  const invalidos = [
    ['sem campos', {}],
    ['nome vazio', { nome: '  ', equipa: 'Equipa', email: emailPrincipal, palavraPasse: SENHA }],
    ['nome gigante', { nome: 'x'.repeat(81), equipa: 'Equipa', email: emailPrincipal, palavraPasse: SENHA }],
    ['sem equipa', { nome: 'Ana', email: emailPrincipal, palavraPasse: SENHA }],
    ['equipa vazia', { nome: 'Ana', equipa: '   ', email: emailPrincipal, palavraPasse: SENHA }],
    ['equipa com nome gigante', { nome: 'Ana', equipa: 'x'.repeat(81), email: emailPrincipal, palavraPasse: SENHA }],
    ['email sem @', { nome: 'Ana', equipa: 'Equipa', email: 'sem-arroba', palavraPasse: SENHA }],
    ['email sem domínio', { nome: 'Ana', equipa: 'Equipa', email: 'ana@', palavraPasse: SENHA }],
    ['palavra-passe curta', { nome: 'Ana', equipa: 'Equipa', email: emailPrincipal, palavraPasse: 'curta' }],
    ['palavra-passe só com espaços', { nome: 'Ana', equipa: 'Equipa', email: emailPrincipal, palavraPasse: ' '.repeat(10) }],
    ['palavra-passe gigante', { nome: 'Ana', equipa: 'Equipa', email: emailPrincipal, palavraPasse: 'x'.repeat(129) }],
    ['palavra-passe sem número', { nome: 'Ana', equipa: 'Equipa', email: emailPrincipal, palavraPasse: 'so-com-letras' }],
    ['palavra-passe sem letra', { nome: 'Ana', equipa: 'Equipa', email: emailPrincipal, palavraPasse: '12345678' }],
    ['palavra-passe comum', { nome: 'Ana', equipa: 'Equipa', email: emailPrincipal, palavraPasse: 'Password123' }],
  ];
  for (const [nome, corpo] of invalidos) {
    const r = await http('POST', '/api/conta/registar', corpo, new Sessao('inválida'));
    ok(r.status === 400 && typeof r.json?.erro === 'string' && r.setCookie.length === 0, `registo recusado (400, sem cookie): ${nome}`, descricao(r));
  }

  // Registo da conta principal (email com maiúsculas: fica guardado em minúsculas). Não inicia sessão: falta confirmar o email.
  const registo = await http('POST', '/api/conta/registar', { nome: `  Principal ${sufixo} `, equipa: `  ${equipaPrincipal} `, email: emailPrincipal.toUpperCase(), palavraPasse: SENHA }, principal);
  ok(registo.status === 201 && registo.json?.email === emailPrincipal && registo.json.emailEnviado === true,
    'registo da conta principal = 201 (email em minúsculas e email de confirmação enviado)', descricao(registo));
  ok(JSON.stringify(Object.keys(registo.json ?? {}).sort()) === '["email","emailEnviado"]', 'a resposta do registo não traz a palavra-passe nem o código da sessão', registo.texto);
  ok(registo.setCookie.length === 0 && principal.cookie === null, 'registar não inicia sessão (só depois de confirmar o email)', registo.setCookie.join(' '));
  ok(/no-store/.test(registo.cabecalhos.get('cache-control') ?? ''), 'a resposta do registo não vai para a cache');

  // O email de confirmação chega à caixa de correio de teste, com o link para a página de confirmação
  const primeiro = (await esperarMensagens(emailPrincipal, 1))[0];
  const mensagem1 = primeiro ? await lerMensagem(primeiro.ID) : null;
  const token1 = tokenDe(mensagem1?.Text);
  ok(!!primeiro && /confirma/i.test(mensagem1.Subject) && mensagem1.From?.Address === 'scouting@exemplo.pt',
    'o email de confirmação chegou (assunto "Confirma...", do remetente configurado)', JSON.stringify(mensagem1?.Subject));
  ok(!!token1 && mensagem1.Text.includes(`${URL_PUBLICO}/verificar.html?t=${token1}`) && mensagem1.Text.includes(`Olá Principal ${sufixo},`),
    'o email tem o nome (sem espaços) e o link para a página de confirmação no endereço público', mensagem1?.Text?.slice(0, 160));
  ok(!!token1 && mensagem1.HTML.includes(`verificar.html?t=${token1}`), 'a versão HTML do email tem o mesmo link');
  ok(/^[0-9a-f]{64}$/.test(token1 ?? ''), 'o código do link tem 32 bytes aleatórios (64 hexadecimais)');

  // Antes de confirmar não se entra: 403 com código (a página oferece "reenviar"), sem cookie
  const antes = await http('POST', '/api/conta/entrar', { email: emailPrincipal, palavraPasse: SENHA }, principal);
  ok(antes.status === 403 && antes.json?.codigo === 'email_por_confirmar' && antes.setCookie.length === 0 && principal.cookie === null,
    'entrar sem ter confirmado o email = 403 com o código email_por_confirmar (e sem cookie)', descricao(antes));
  const antesErrada = await http('POST', '/api/conta/entrar', { email: emailPrincipal, palavraPasse: 'errada-errada' }, new Sessao('antes'));
  ok(antesErrada.status === 401 && antesErrada.json?.codigo === undefined, 'com a palavra-passe errada continua a ser 401 igual aos outros (não revela que a conta existe)', descricao(antesErrada));
  ok((await http('GET', '/api/jogos', undefined, principal)).status === 401, 'e sem sessão não vê nada');

  // Registar outra vez o mesmo email, ainda por confirmar, diz para pedir outro email
  const repetidoPorConfirmar = await http('POST', '/api/conta/registar', { nome: 'Outra', equipa: 'Outra FC', email: emailPrincipal, palavraPasse: 'outra-palavra-1' }, new Sessao('repetida'));
  ok(repetidoPorConfirmar.status === 409 && repetidoPorConfirmar.json?.codigo === 'email_por_confirmar' && repetidoPorConfirmar.setCookie.length === 0,
    'registar o mesmo email antes de o confirmar = 409 com o código email_por_confirmar', descricao(repetidoPorConfirmar));
  ok((await mensagensPara(emailPrincipal)).length === 1, 'e esse registo não enviou outro email');

  // Códigos inválidos
  for (const [nome, corpo] of [['sem código', {}], ['código curto', { token: 'abc' }], ['maiúsculas', { token: 'A'.repeat(64) }], ['desconhecido', { token: 'f'.repeat(64) }], ['com lixo no fim', { token: `${token1}\n` }]]) {
    const r = await http('POST', '/api/conta/confirmar-email', corpo, anonima);
    ok(r.status === 400 && typeof r.json?.erro === 'string', `confirmar com código inválido (${nome}) = 400`, descricao(r));
  }
  ok((await http('GET', '/api/conta', undefined, principal)).status === 401, 'e a conta continua sem sessão');

  // Reenviar: responde igual para contas que existem e que não existem (e só envia quando há uma conta por confirmar)
  const desconhecidoReenvio = await http('POST', '/api/conta/reenviar-confirmacao', { email: `ninguem-${sufixo}@exemplo.pt` }, anonima);
  ok(desconhecidoReenvio.status === 204, 'reenviar para um email sem conta = 204 (não revela se a conta existe)', descricao(desconhecidoReenvio));
  await esperar(400);
  ok((await mensagensPara(`ninguem-${sufixo}@exemplo.pt`)).length === 0, 'e não envia nenhum email');
  ok((await http('POST', '/api/conta/reenviar-confirmacao', {}, anonima)).status === 400, 'reenviar sem email = 400');
  const reenvio1 = await http('POST', '/api/conta/reenviar-confirmacao', { email: emailPrincipal.toUpperCase() }, anonima);
  ok(reenvio1.status === 204, 'reenviar o email de confirmação = 204', descricao(reenvio1));
  const token2 = await ultimoToken(emailPrincipal, 2);
  ok(!!token2 && token2 !== token1 && (await mensagensPara(emailPrincipal)).length === 2, 'chega um segundo email, com um código novo');
  ok((await http('POST', '/api/conta/reenviar-confirmacao', { email: emailPrincipal }, anonima)).status === 204, 'e um terceiro pedido ainda é aceite');
  const token3 = await ultimoToken(emailPrincipal, 3);
  const quarto = await http('POST', '/api/conta/reenviar-confirmacao', { email: emailPrincipal }, anonima);
  ok(quarto.status === 429 && typeof quarto.json?.erro === 'string', 'depois de 3 pedidos para o mesmo email o quarto = 429 (limite)', descricao(quarto));
  await esperar(300);
  ok((await mensagensPara(emailPrincipal)).length === 3, 'e o pedido recusado não envia email');

  // Confirmar com o código do último email; o do primeiro (link aberto outra vez) também continua a servir
  const confirmou = await http('POST', '/api/conta/confirmar-email', { token: token3 }, anonima);
  ok(confirmou.status === 204 && confirmou.setCookie.length === 0, 'confirmar o email com o código do link = 204 (sem iniciar sessão)', descricao(confirmou));
  ok((await http('POST', '/api/conta/confirmar-email', { token: token1 }, anonima)).status === 204, 'abrir um link anterior ou o mesmo link outra vez continua a dar 204');

  // Agora entra
  const entrouPrincipal = await http('POST', '/api/conta/entrar', { email: emailPrincipal, palavraPasse: SENHA }, principal);
  ok(entrouPrincipal.status === 200 && entrouPrincipal.json?.id > 0 && entrouPrincipal.json.email === emailPrincipal && entrouPrincipal.json.nome === `Principal ${sufixo}`,
    'depois de confirmar, entrar = 200 (nome sem espaços, email em minúsculas)', descricao(entrouPrincipal));
  const galleta = entrouPrincipal.setCookie.find((c) => c.startsWith('sessao='));
  ok(!!galleta && /httponly/i.test(galleta) && /samesite=lax/i.test(galleta) && /path=\//i.test(galleta) && /max-age=\d{6,}/i.test(galleta) && !/secure/i.test(galleta),
    'cookie de sessão: HttpOnly, SameSite=Lax, com validade (sem Secure em HTTP simples)', galleta ?? 'sem cookie');
  ok(/^sessao=[0-9a-f]{64}$/.test(principal.cookie ?? ''), 'o código da sessão tem 32 bytes aleatórios (64 hexadecimais)', principal.cookie ?? '');

  const repetido = await http('POST', '/api/conta/registar', { nome: 'Outra', equipa: 'Outra FC', email: emailPrincipal, palavraPasse: SENHA }, new Sessao('repetida'));
  ok(repetido.status === 409 && repetido.json?.codigo === undefined && repetido.setCookie.length === 0, 'registo com o mesmo email de uma conta confirmada = 409 (sem cookie, sem pedir confirmação)', descricao(repetido));

  // Sessão
  const eu = await http('GET', '/api/conta', undefined, principal);
  ok(eu.status === 200 && eu.json?.email === emailPrincipal && eu.json.nome === `Principal ${sufixo}`, 'GET /api/conta com sessão devolve a conta', descricao(eu));
  ok(/no-store/.test(eu.cabecalhos.get('cache-control') ?? ''), 'GET /api/conta sem cache');
  ok((await http('GET', '/api/conta', undefined, Object.assign(new Sessao('falsa'), { cookie: `sessao=${'0'.repeat(64)}` }))).status === 401, 'um código de sessão inventado = 401');

  // A primeira conta de todas herda os dados de exemplo
  const jogos = await http('GET', '/api/jogos');
  ok(jogos.status === 200 && jogos.json?.some((j) => j.id === 2),
    'a primeira conta ficou com os jogos de exemplo (se falhar: usa uma base de dados acabada de criar)', descricao(jogos));
  const equipasPrincipal = await http('GET', '/api/equipas');
  const propriaPrincipal = equipasPrincipal.json?.filter((e) => e.propria) ?? [];
  ok(propriaPrincipal.length === 1 && propriaPrincipal[0].nome === equipaPrincipal && propriaPrincipal[0].jogadores === 0 && equipasPrincipal.json[0].propria === true,
    'a conta tem uma só equipa sua (a do registo, sem espaços nas pontas), e vem primeiro na lista', descricao(equipasPrincipal));
  ok(['Águias do Norte', 'Leões do Sul'].every((n) => equipasPrincipal.json?.some((e) => e.nome === n && e.propria === false)),
    'as equipas de exemplo que a primeira conta herdou são adversárias (propria = false)');

  // Entrar: mesma mensagem para email desconhecido e para palavra-passe errada
  const tmp = new Sessao('temporária');
  const errada = await http('POST', '/api/conta/entrar', { email: emailPrincipal, palavraPasse: 'errada-errada' }, tmp);
  const desconhecido = await http('POST', '/api/conta/entrar', { email: `ninguem-${sufixo}@exemplo.pt`, palavraPasse: SENHA }, tmp);
  ok(errada.status === 401 && desconhecido.status === 401 && errada.json?.erro === desconhecido.json?.erro && errada.setCookie.length === 0,
    'entrar com palavra-passe errada ou email desconhecido: 401 com a mesma mensagem e sem cookie', `${errada.texto} / ${desconhecido.texto}`);
  ok((await http('POST', '/api/conta/entrar', {}, tmp)).status === 401, 'entrar sem email nem palavra-passe = 401');

  const entrada = await http('POST', '/api/conta/entrar', { email: ` ${emailPrincipal.toUpperCase()} `, palavraPasse: SENHA }, tmp);
  ok(entrada.status === 200 && entrada.json?.email === emailPrincipal && /^sessao=[0-9a-f]{64}$/.test(tmp.cookie ?? ''), 'entrar (email com maiúsculas e espaços) = 200 com cookie novo', descricao(entrada));
  ok(tmp.cookie !== principal.cookie, 'cada entrada cria uma sessão nova');

  // Sair: apaga a sessão no servidor (o cookie antigo deixa de servir) e só essa
  const antigo = Object.assign(new Sessao('antiga'), { cookie: tmp.cookie });
  const saida = await http('POST', '/api/conta/sair', undefined, tmp);
  ok(saida.status === 204 && saida.setCookie.some((c) => c.startsWith('sessao=;')) && tmp.cookie === null, 'sair = 204 e o cookie é apagado', `${descricao(saida)} ${saida.setCookie}`);
  ok((await http('GET', '/api/conta', undefined, antigo)).status === 401, 'depois de sair o cookie antigo já não serve (sessão apagada no servidor)');
  ok((await http('GET', '/api/conta', undefined, principal)).status === 200, 'sair numa sessão não termina as outras');
  ok((await http('POST', '/api/conta/sair', undefined, anonima)).status === 204, 'sair sem sessão também é 204');

  // Travão contra tentativas: 5 falhas seguidas para o mesmo email e a 6.ª já é 429
  const alvo = `limite-${sufixo}@exemplo.pt`;
  const estados = [];
  for (let i = 0; i < 6; i++) estados.push((await http('POST', '/api/conta/entrar', { email: alvo, palavraPasse: `errada-${i}-xxxxx` }, tmp)).status);
  ok(estados.slice(0, 5).every((e) => e === 401) && estados[5] === 429, `5 falhas seguidas bloqueiam o email: 401×5 e depois 429 (${estados})`);
  ok((await http('POST', '/api/conta/entrar', { email: emailPrincipal, palavraPasse: SENHA }, tmp)).status === 200, 'o bloqueio é só desse email: a conta principal continua a entrar');

  // Segunda conta: regista, confirma e entra; começa vazia
  const registo2 = await http('POST', '/api/conta/registar', { nome: `Segunda ${sufixo}`, equipa: equipaSegunda, email: emailSegunda, palavraPasse: SENHA }, segunda);
  ok(registo2.status === 201, 'registo da segunda conta = 201', descricao(registo2));
  ok((await http('POST', '/api/conta/confirmar-email', { token: await ultimoToken(emailSegunda) }, anonima)).status === 204, 'a segunda conta confirma o email');
  const entrou2 = await http('POST', '/api/conta/entrar', { email: emailSegunda, palavraPasse: SENHA }, segunda);
  ok(entrou2.status === 200 && entrou2.json?.id !== entrouPrincipal.json?.id, 'a segunda conta entra (conta diferente da primeira)', descricao(entrou2));
  ok((await http('POST', '/api/conta/reenviar-confirmacao', { email: emailSegunda }, anonima)).status === 204, 'reenviar para uma conta já confirmada = 204');
  await esperar(300);
  ok((await mensagensPara(emailSegunda)).length === 1, 'e não envia outro email a quem já confirmou');
  const equipasSegunda = await http('GET', '/api/equipas', undefined, segunda);
  const jogosSegunda = await http('GET', '/api/jogos', undefined, segunda);
  ok(equipasSegunda.json?.length === 1 && equipasSegunda.json[0].nome === equipaSegunda && equipasSegunda.json[0].propria === true && JSON.stringify(jogosSegunda.json) === '[]',
    'a segunda conta começa só com a sua equipa e sem jogos (não herda os dados de exemplo)', `${equipasSegunda.texto} / ${jogosSegunda.texto}`);
});

// ----------------------------------------------------------------------
await passo('Recuperação da palavra-passe', async () => {
  const email = `recuperar-${sufixo}@exemplo.pt`;
  const NOVA = 'palavra-passe-nova-9';
  const aparelho1 = new Sessao('aparelho 1');
  const aparelho2 = new Sessao('aparelho 2');

  // Pedir o link: valida o email e responde igual exista a conta ou não
  ok((await http('POST', '/api/conta/esqueci-palavra-passe', {}, anonima)).status === 400, 'esqueci a palavra-passe sem email = 400');
  const semConta = await http('POST', '/api/conta/esqueci-palavra-passe', { email: `ninguem-${sufixo}@exemplo.pt` }, anonima);
  ok(semConta.status === 204 && semConta.setCookie.length === 0 && /no-store/.test(semConta.cabecalhos.get('cache-control') ?? ''),
    'esqueci a palavra-passe com um email sem conta = 204 (não revela se existe)', descricao(semConta));
  await esperar(400);
  ok((await mensagensPara(`ninguem-${sufixo}@exemplo.pt`)).length === 0, 'e não envia nenhum email');

  // Uma conta confirmada com duas sessões abertas (dois aparelhos)
  ok((await http('POST', '/api/conta/registar', { nome: `Recuperar ${sufixo}`, equipa: `Recuperar FC ${sufixo}`, email, palavraPasse: SENHA }, anonima)).status === 201, 'conta para recuperar criada');
  ok((await http('POST', '/api/conta/confirmar-email', { token: await ultimoToken(email) }, anonima)).status === 204, 'e confirmada');
  ok((await http('POST', '/api/conta/entrar', { email, palavraPasse: SENHA }, aparelho1)).status === 200
    && (await http('POST', '/api/conta/entrar', { email, palavraPasse: SENHA }, aparelho2)).status === 200, 'com a sessão aberta em dois aparelhos');
  const cookies = [aparelho1.cookie, aparelho2.cookie];

  // Quem errou a palavra-passe 5 vezes fica bloqueado... até a redefinir
  const estados = [];
  for (let i = 0; i < 6; i++) estados.push((await http('POST', '/api/conta/entrar', { email, palavraPasse: `errada-${i}-xxxxx` }, new Sessao('falhas'))).status);
  ok(estados[5] === 429, `a conta ficou bloqueada por tentativas falhadas (${estados})`);

  // Três pedidos de link: três emails; o quarto é travado (e não se mistura com o limite dos emails de confirmação)
  const pedido1 = await http('POST', '/api/conta/esqueci-palavra-passe', { email: email.toUpperCase() }, anonima);
  ok(pedido1.status === 204, 'esqueci a palavra-passe com o email da conta (maiúsculas) = 204', descricao(pedido1));
  const mensagens1 = await esperarMensagens(email, 2);
  const mensagem = await lerMensagem(mensagens1[0].ID);
  const tokenA = tokenDe(mensagem.Text, 'redefinir');
  ok(/palavra-passe/i.test(mensagem.Subject) && mensagem.From?.Address === 'scouting@exemplo.pt', 'chega o email de recuperação (assunto sobre a palavra-passe)', JSON.stringify(mensagem.Subject));
  ok(!!tokenA && mensagem.Text.includes(`${URL_PUBLICO}/redefinir.html?t=${tokenA}`) && mensagem.Text.includes(`Olá Recuperar ${sufixo},`) && mensagem.Text.includes('1 hora'),
    'o email tem o nome e o link para a página de palavra-passe nova no endereço público', mensagem.Text?.slice(0, 200));
  ok(!!tokenA && mensagem.HTML.includes(`redefinir.html?t=${tokenA}`), 'a versão HTML tem o mesmo link');
  ok((await http('POST', '/api/conta/esqueci-palavra-passe', { email }, anonima)).status === 204, 'segundo pedido = 204');
  const tokenB = await ultimoToken(email, 3, 'redefinir');
  ok((await http('POST', '/api/conta/esqueci-palavra-passe', { email }, anonima)).status === 204, 'terceiro pedido = 204');
  const tokenC = await ultimoToken(email, 4, 'redefinir');
  const quarto = await http('POST', '/api/conta/esqueci-palavra-passe', { email }, anonima);
  ok(quarto.status === 429 && typeof quarto.json?.erro === 'string', 'o quarto pedido em 15 minutos = 429', descricao(quarto));
  await esperar(300);
  ok((await mensagensPara(email)).length === 4, 'e o pedido travado não envia email (1 de confirmação + 3 de recuperação)');
  ok(!!tokenB && !!tokenC && new Set([tokenA, tokenB, tokenC]).size === 3, 'cada email traz um código diferente');

  // Códigos e palavras-passe inválidos
  for (const [nome, corpo] of [['sem código', { palavraPasse: NOVA }], ['código curto', { token: 'abc', palavraPasse: NOVA }],
    ['maiúsculas', { token: 'A'.repeat(64), palavraPasse: NOVA }], ['desconhecido', { token: 'f'.repeat(64), palavraPasse: NOVA }], ['com lixo no fim', { token: `${tokenA}\n`, palavraPasse: NOVA }]]) {
    const r = await http('POST', '/api/conta/redefinir-palavra-passe', corpo, anonima);
    ok(r.status === 400 && r.json?.codigo === 'link_invalido' && r.setCookie.length === 0, `palavra-passe nova com código inválido (${nome}) = 400 link_invalido`, descricao(r));
  }
  for (const [nome, palavraPasse, parte] of [['curta', 'curta', 'pelo menos 8'], ['só espaços', ' '.repeat(10), 'só espaços'], ['gigante', 'x'.repeat(129), '128'], ['em falta', undefined, 'pelo menos 8'],
    ['sem número', 'so-com-letras', 'uma letra e um número'], ['sem letra', '12345678', 'uma letra e um número'], ['comum', 'Password123', 'demasiado comum']]) {
    const r = await http('POST', '/api/conta/redefinir-palavra-passe', { token: tokenA, palavraPasse }, anonima);
    ok(r.status === 400 && r.json?.codigo === undefined && r.json?.erro?.includes(parte) && /^[A-ZÁ-Ú]/.test(r.json.erro), `palavra-passe nova ${nome} = 400 com a explicação (e o código não se gasta)`, descricao(r));
  }
  ok((await http('POST', '/api/conta/entrar', { email, palavraPasse: SENHA }, new Sessao('ainda'))).status === 429, 'nada se gastou nem mudou: a conta continua bloqueada pelas tentativas falhadas');

  // Escolher a palavra-passe nova: não inicia sessão, termina as sessões abertas, desbloqueia a conta
  const feito = await http('POST', '/api/conta/redefinir-palavra-passe', { token: tokenB, palavraPasse: NOVA }, anonima);
  ok(feito.status === 204 && feito.setCookie.length === 0 && /no-store/.test(feito.cabecalhos.get('cache-control') ?? ''), 'escolher a palavra-passe nova = 204 (sem iniciar sessão)', descricao(feito));
  for (const [i, cookie] of cookies.entries()) {
    const r = await http('GET', '/api/conta', undefined, Object.assign(new Sessao('antiga'), { cookie }));
    ok(r.status === 401, `a sessão do aparelho ${i + 1} terminou`, descricao(r));
  }
  const antiga = await http('POST', '/api/conta/entrar', { email, palavraPasse: SENHA }, new Sessao('antiga'));
  ok(antiga.status === 401, 'a palavra-passe antiga já não entra', descricao(antiga));
  const nova = await http('POST', '/api/conta/entrar', { email, palavraPasse: NOVA }, aparelho1);
  ok(nova.status === 200 && nova.json?.email === email && aparelho1.cookie !== null && aparelho1.cookie !== cookies[0], 'a palavra-passe nova entra (e o bloqueio por tentativas acabou)', descricao(nova));

  // Cada link só funciona uma vez, e gasta os outros da mesma conta
  for (const [nome, token] of [['o mesmo', tokenB], ['o primeiro', tokenA], ['o terceiro', tokenC]]) {
    const r = await http('POST', '/api/conta/redefinir-palavra-passe', { token, palavraPasse: 'outra-palavra-passe-1' }, anonima);
    ok(r.status === 400 && r.json?.codigo === 'link_invalido', `${nome} link já não serve depois de usado = 400`, descricao(r));
  }
  ok((await http('POST', '/api/conta/entrar', { email, palavraPasse: NOVA }, new Sessao('conferir'))).status === 200, 'e a palavra-passe ficou a escolhida');

  // Quem nunca confirmou o email também recupera a palavra-passe, e o link confirma-lhe o email
  const emailU = `porconfirmar-${sufixo}@exemplo.pt`;
  ok((await http('POST', '/api/conta/registar', { nome: 'Por Confirmar', equipa: 'Por Confirmar FC', email: emailU, palavraPasse: SENHA }, anonima)).status === 201, 'conta por confirmar criada');
  ok((await http('POST', '/api/conta/entrar', { email: emailU, palavraPasse: SENHA }, anonima)).status === 403, 'ainda não entra (falta confirmar)');
  ok((await http('POST', '/api/conta/esqueci-palavra-passe', { email: emailU }, anonima)).status === 204, 'pede a recuperação = 204');
  const tokenU = await ultimoToken(emailU, 2, 'redefinir');
  ok(!!tokenU, 'chega o email de recuperação (a seguir ao de confirmação)');
  ok((await http('POST', '/api/conta/redefinir-palavra-passe', { token: tokenU, palavraPasse: NOVA }, anonima)).status === 204, 'escolhe a palavra-passe nova');
  const entrouU = await http('POST', '/api/conta/entrar', { email: emailU, palavraPasse: NOVA }, new Sessao('por confirmar'));
  ok(entrouU.status === 200, 'e entra logo: abrir o link do email também confirmou a conta', descricao(entrouU));
});

// ----------------------------------------------------------------------
// Quem se regista só escolhe nome, equipa, email e palavra-passe. Campos a mais no pedido (papel, admin, email já confirmado,
// conta ativa, id...) são ignorados: ninguém se faz administrador nem salta a confirmação do email por escrever mais campos.
await passo('Registo: campos a mais não dão privilégios', async () => {
  const email = `extras-${sufixo}@exemplo.pt`;
  const extras = {
    role: 'admin', papel: 'admin', tipo: 'admin', admin: true, Admin: true, isAdmin: true, eAdmin: true,
    emailConfirmado: true, emailVerificado: true, verificado: true, confirmado: true,
    ativa: false, ativo: false, id: 1, contaId: 1, equipaId: 1, propria: false,
  };
  const sessao = new Sessao('com campos a mais');
  const registo = await http('POST', '/api/conta/registar', { nome: `Extras ${sufixo}`, equipa: `Extras FC ${sufixo}`, email, palavraPasse: SENHA, ...extras }, anonima);
  ok(registo.status === 201, 'registo com campos a mais = 201 (os campos que não existem são ignorados)', descricao(registo));

  // «emailConfirmado: true» não saltou a confirmação: sem abrir o link do email não se entra
  const antes = await http('POST', '/api/conta/entrar', { email, palavraPasse: SENHA }, sessao);
  ok(antes.status === 403 && antes.json?.codigo === 'email_por_confirmar' && antes.setCookie.length === 0, 'e o email continua por confirmar (403, sem sessão)', descricao(antes));

  ok((await http('POST', '/api/conta/confirmar-email', { token: await ultimoToken(email) }, anonima)).status === 204, 'a pessoa abre o link do email');
  const entrada = await http('POST', '/api/conta/entrar', { email, palavraPasse: SENHA }, sessao);
  ok(entrada.status === 200 && entrada.json?.admin === false, 'entra como utilizador normal (admin = false)', descricao(entrada));
  ok((await http('GET', '/api/conta', undefined, sessao)).json?.admin === false, 'e a conta continua a não ser de administração');
  const idDela = entrada.json?.id;
  ok(Number.isInteger(idDela) && idDela !== 1, 'o id da conta é o que a base de dados deu, não o que o pedido trazia', JSON.stringify(entrada.json));

  // sem poderes de administração
  for (const [metodo, caminho, corpo] of [
    ['GET', '/api/admin/utilizadores'], ['GET', '/api/admin/jogos'], ['GET', '/api/admin/registo'],
    ['PUT', `/api/admin/utilizadores/${idDela}/papel`, { admin: true }], ['PUT', `/api/admin/utilizadores/${idDela}/papel`, { papel: 'admin' }],
  ]) {
    const r = await http(metodo, caminho, corpo, sessao);
    ok(r.status === 403, `a conta nova não entra na administração: ${metodo} ${caminho} = 403`, descricao(r));
  }
  const equipas = (await http('GET', '/api/equipas', undefined, sessao)).json ?? [];
  ok(equipas.filter((e) => e.propria).length === 1 && equipas.every((e) => e.id !== 1), 'e a equipa é a sua (uma só, que não é a de exemplo)', JSON.stringify(equipas));
});

// ----------------------------------------------------------------------
// Entradas hostis: texto com SQL e números que não fazem sentido. O SQL vai sempre com parâmetros (o texto é só texto) e os
// números são conferidos no servidor (e outra vez na base de dados, com CHECK).
await passo('Entradas hostis: SQL injection e números inválidos', async () => {
  const email = `hostil-${sufixo}@exemplo.pt`;
  const sessao = new Sessao('hostil');
  ok((await http('POST', '/api/conta/registar', { nome: `Hostil ${sufixo}`, equipa: `Hostil FC ${sufixo}`, email, palavraPasse: SENHA }, anonima)).status === 201, 'conta para os testes hostis criada');
  ok((await http('POST', '/api/conta/confirmar-email', { token: await ultimoToken(email) }, anonima)).status === 204, 'e confirmada');
  ok((await http('POST', '/api/conta/entrar', { email, palavraPasse: SENHA }, sessao)).status === 200, 'e com a sessão aberta');
  const minhaEquipa = (await http('GET', '/api/equipas', undefined, sessao)).json?.find((e) => e.propria);
  ok(!!minhaEquipa, 'a conta tem a sua equipa');

  // SQL na entrada: nunca entra, nunca dá erro de servidor
  const tentativas = [
    { email: "' OR 1=1; --", palavraPasse: "' OR '1'='1" },
    { email: "a' OR '1'='1@exemplo.pt", palavraPasse: "x' OR '1'='1" },
    { email, palavraPasse: "' OR '1'='1" },
    { email, palavraPasse: "x'; UPDATE contas SET admin = true; --" },
    { email: `${email}' --`, palavraPasse: SENHA },
  ];
  for (const t of tentativas) {
    const r = await http('POST', '/api/conta/entrar', t, new Sessao('injeção'));
    ok([400, 401].includes(r.status) && r.setCookie.length === 0, `entrar com SQL (${t.email.slice(0, 24)} / ${t.palavraPasse.slice(0, 18)}) = ${r.status} e sem sessão`, descricao(r));
  }
  ok((await http('GET', '/api/conta', undefined, sessao)).json?.admin === false, 'e nenhuma conta passou a administradora');

  // SQL guardado como texto: fica igual ao que se escreveu e a tabela continua lá
  const nomeEquipa = "Robert'); DROP TABLE equipas;--";
  const criada = await http('POST', '/api/equipas', { nome: nomeEquipa }, sessao);
  ok(criada.status === 201, 'uma equipa com SQL no nome é criada como outra qualquer', descricao(criada));
  const lista = await http('GET', '/api/equipas', undefined, sessao);
  ok(lista.status === 200 && lista.json?.some((e) => e.nome === nomeEquipa), 'e o nome fica guardado tal e qual (texto) e a tabela das equipas continua a existir', descricao(lista));
  const nomeJogador = "'; DELETE FROM jogadores; --";
  const jogador = await http('POST', `/api/equipas/${minhaEquipa?.id}/jogadores`, { numero: 7, nome: nomeJogador, posicao: 'PE' }, sessao);
  ok(jogador.status === 201, 'um jogador com SQL no nome também', descricao(jogador));
  ok((await http('GET', `/api/equipas/${minhaEquipa?.id}/jogadores`, undefined, sessao)).json?.some((j) => j.nome === nomeJogador && j.numero === 7), 'e fica guardado como texto');
  // SQL no endereço
  for (const caminho of ['/api/jogos/1%20OR%201=1', `/api/equipas/${minhaEquipa?.id}%20OR%201=1/jogadores`, `/api/equipas/${minhaEquipa?.id}/estatisticas?parte=1%20OR%201=1`, "/api/jogos/1;DROP%20TABLE%20jogos"]) {
    const r = await http('GET', caminho, undefined, sessao);
    ok([400, 404].includes(r.status), `SQL no endereço (${caminho.slice(0, 40)}) = ${r.status}, não 200 nem 500`, descricao(r));
  }

  // Números que não fazem sentido: -1, 0, 1.5, enormes, texto, vazio
  for (const [nome, numero] of [['-1', -1], ['0', 0], ['100', 100], ['1,5', 1.5], ['999999999', 999999999], ['99999999999999999999', 99999999999999999999], ['texto', 'abc'], ['vazio', null], ['lista', [1]]]) {
    const r = await http('POST', `/api/equipas/${minhaEquipa?.id}/jogadores`, { numero, nome: 'Numero', posicao: 'PE' }, sessao);
    ok(r.status === 400, `número de camisola ${nome} = 400`, descricao(r));
  }
  ok((await http('GET', `/api/equipas/${minhaEquipa?.id}/jogadores`, undefined, sessao)).json?.length === 1, 'e nenhum destes pedidos criou jogadores');
  for (const [nome, id] of [['-1', -1], ['0', 0], ['1,5', 1.5], ['999999999', 999999999], ['texto', 'abc']]) {
    const r = await http('POST', '/api/jogos', { casaId: minhaEquipa?.id, foraId: id }, sessao);
    ok(r.status >= 400 && r.status < 500, `jogo contra a equipa ${nome} = ${r.status} (recusado)`, descricao(r));
  }
  ok(((await http('GET', '/api/jogos', undefined, sessao)).json ?? []).length === 0, 'e nenhum jogo foi criado');
});

// ----------------------------------------------------------------------
// O nginx põe em X-Forwarded-For um único endereço (o do cliente). Aqui fala-se com a API diretamente, por isso cada
// "cliente" é um endereço inventado (gama de documentação 198.51.100.0/24); o do próprio teste (127.0.0.1) fica de fora
// dos limites por Limites__Ignorar (ver tests/api.sh), senão o resto do teste, que faz centenas de pedidos, bloqueava-se.
await passo('Limites por endereço IP: entrar, registar e pedir emails', async () => {
  const novoIp = () => `198.51.100.${1 + Math.floor(Math.random() * 250)}`;
  const ips = new Set();
  while (ips.size < 4) ips.add(novoIp());
  const [atacante, outro, registador, pedinte] = [...ips];
  const comIp = async (ip, caminho, corpo) => {
    const r = await fetch(API + caminho, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip }, body: JSON.stringify(corpo) });
    return { status: r.status, espera: r.headers.get('retry-after'), texto: await r.text() };
  };

  // Entrar: um email diferente a cada tentativa (não é o limite por email); 20 falhas e a 21.ª já é 429
  const estados = [];
  for (let i = 0; i < 21; i++) estados.push((await comIp(atacante, '/api/conta/entrar', { email: `ninguem-${sufixo}-${i}@exemplo.pt`, palavraPasse: `errada-${i}-xxxxx` })).status);
  ok(estados.slice(0, 20).every((e) => e === 401) && estados[20] === 429, `20 falhas com emails diferentes bloqueiam o endereço: 401×20 e depois 429 (${estados})`);
  const seguinte = await comIp(atacante, '/api/conta/entrar', { email: `ninguem-${sufixo}-x@exemplo.pt`, palavraPasse: 'errada-xxxxx' });
  ok(seguinte.status === 429 && Number(seguinte.espera) > 0 && typeof JSON.parse(seguinte.texto).erro === 'string',
    'o 429 traz a mensagem e quanto esperar (Retry-After)', `${seguinte.status} ${seguinte.espera} ${seguinte.texto}`);
  ok((await comIp(outro, '/api/conta/entrar', { email: `ninguem-${sufixo}-y@exemplo.pt`, palavraPasse: 'errada-xxxxx' })).status === 401, 'outro endereço não é afetado (401 e não 429)');
  // Escrever endereços falsos à frente não serve de nada: conta o último, que é o que o nginx pôs
  ok((await comIp(`6.6.6.6, 7.7.7.7, ${atacante}`, '/api/conta/entrar', { email: `ninguem-${sufixo}-z@exemplo.pt`, palavraPasse: 'errada-xxxxx' })).status === 429,
    'um X-Forwarded-For com endereços inventados à frente não contorna o limite');

  // Registar: 10 pedidos por hora e por endereço (pedidos inválidos: não criam contas)
  const registos = [];
  for (let i = 0; i < 11; i++) registos.push((await comIp(registador, '/api/conta/registar', {})).status);
  ok(registos.slice(0, 10).every((e) => e === 400) && registos[10] === 429, `registar: 10 pedidos passam e o 11.º é 429 (${registos})`);

  // Pedir emails (confirmação e recuperação partilham o limite): 10 em 15 minutos
  const pedidos = [];
  for (let i = 0; i < 11; i++) pedidos.push((await comIp(pedinte, i % 2 ? '/api/conta/esqueci-palavra-passe' : '/api/conta/reenviar-confirmacao', { email: `ninguem-${sufixo}-p${i}@exemplo.pt` })).status);
  ok(pedidos.slice(0, 10).every((e) => e === 204) && pedidos[10] === 429, `pedir emails: 10 pedidos passam e o 11.º é 429 (${pedidos})`);
});

// ----------------------------------------------------------------------
await passo('Saúde e dados de exemplo', async () => {
  const saude = await http('GET', '/api/saude');
  ok(saude.status === 200 && saude.json?.estado === 'ok', 'GET /api/saude', descricao(saude));

  const jogos = await http('GET', '/api/jogos');
  ok(jogos.status === 200 && Array.isArray(jogos.json) && jogos.json.length >= 2, 'GET /api/jogos lista os jogos de exemplo', descricao(jogos));

  const tipos = await http('GET', '/api/tipos-evento');
  ok(tipos.status === 200 && tipos.json?.some((t) => t.codigo === 'REMATE' && t.eRemate === true), 'GET /api/tipos-evento', descricao(tipos));
  ok(tipos.json?.some((t) => t.codigo === 'VERMELHO' && t.eRemate === false), 'GET /api/tipos-evento inclui o vermelho direto', descricao(tipos));
  ok(['SETE_SEIS_INICIO', 'SETE_SEIS_FIM'].every((c) => tipos.json?.some((t) => t.codigo === c && t.eRemate === false)), 'GET /api/tipos-evento inclui o início e o fim do ataque 7×6', descricao(tipos));

  const detalhe = await http('GET', '/api/jogos/2');
  ok(detalhe.status === 200 && detalhe.json?.jogadores?.length === 16, 'GET /api/jogos/2 devolve os 16 jogadores', descricao(detalhe));
  ok(detalhe.json?.jogadores?.every((j) => j.convocado === true), 'jogo 2: os 16 jogadores estão convocados (dados de exemplo)');
  ok(detalhe.json?.maxConvocados === 16, 'jogo 2: maxConvocados = 16');
  ok(typeof detalhe.json?.dataHora === 'string' && !Number.isNaN(Date.parse(detalhe.json.dataHora)), 'jogo 2: dataHora válida', String(detalhe.json?.dataHora));

  ok((await http('GET', '/api/jogos/99999')).status === 404, 'GET /api/jogos/99999 = 404');
});

// ----------------------------------------------------------------------
await passo('Estatísticas (GROUP BY / COUNT) sobre os dados de exemplo', async () => {
  const est = await http('GET', '/api/jogos/2/estatisticas');
  ok(est.status === 200, 'GET /api/jogos/2/estatisticas', descricao(est));
  const [casa, fora] = est.json?.equipas ?? [];
  ok(casa?.eCasa === true && casa?.golos === 6 && fora?.golos === 9, `placar 6–9 (${casa?.golos}–${fora?.golos})`);
  ok(casa?.remates === 17 && fora?.remates === 16, `remates 17 e 16 (${casa?.remates} e ${fora?.remates})`);
  ok(est.json?.remates?.length === 33, `mapa com 33 remates (${est.json?.remates?.length})`);
  const defesasExemplo = est.json?.remates?.filter((r) => r.resultado === 'DEFESA') ?? [];
  ok(defesasExemplo.length === 11 && defesasExemplo.every((r) => r.balizaX != null && r.balizaY != null && r.balizaZona),
    `jogo 2: as 11 defesas de exemplo têm local na baliza (${defesasExemplo.length})`, JSON.stringify(defesasExemplo[0]));
  ok(est.json.remates.filter((r) => !['DEFESA', 'GOLO'].includes(r.resultado)).every((r) => r.balizaX == null && r.balizaY == null && r.balizaZona == null),
    'jogo 2: só as defesas e os golos têm local na baliza');
  const golosExemplo = est.json.remates.filter((r) => r.resultado === 'GOLO');
  ok(golosExemplo.length === 15 && golosExemplo.every((r) => r.balizaX != null && r.balizaY != null && r.balizaZona),
    `jogo 2: os 15 golos de exemplo têm local na baliza (${golosExemplo.length})`, JSON.stringify(golosExemplo[0]));
  ok(new Set(golosExemplo.map((r) => r.balizaZona)).size >= 8, 'jogo 2: os golos de exemplo cobrem pelo menos 8 zonas da baliza');
  const posicionaisExemplo = est.json.remates.filter((r) => r.situacao === 'POSICIONAL');
  const porSistemaExemplo = Object.fromEntries(['6_0', '5_1', null].map((sis) => [sis, posicionaisExemplo.filter((r) => (r.sistemaDefensivo ?? null) === sis).length]));
  ok(posicionaisExemplo.length === 30 && porSistemaExemplo['6_0'] === 18 && porSistemaExemplo['5_1'] === 8 && porSistemaExemplo.null === 4,
    `jogo 2: os remates posicionais de exemplo trazem a defesa do adversário (6:0 ${porSistemaExemplo['6_0']}, 5:1 ${porSistemaExemplo['5_1']}, sem ${porSistemaExemplo.null})`);
  ok(est.json.remates.filter((r) => r.situacao !== 'POSICIONAL').every((r) => r.sistemaDefensivo == null), 'jogo 2: o contra-ataque e os 7 metros não têm sistema defensivo');
  const zonasExemplo = new Set(defesasExemplo.map((r) => r.balizaZona));
  ok(zonasExemplo.size === 9, `jogo 2: as defesas de exemplo cobrem as 9 zonas da baliza (${zonasExemplo.size})`);
  ok(est.json?.parcial?.length === 2 && est.json.parcial.find((p) => p.equipaId === fora?.equipaId)?.golos === 3, 'parcial dos últimos 5 minutos: 3 golos da equipa de fora');
  ok(est.json?.guardaRedes?.length >= 2, 'estatísticas de guarda-redes presentes');
  ok(est.json?.outrosEventos?.length > 0, 'outros eventos (faltas, perdas...) presentes');
  ok(est.json?.sancoes?.length === 1 && est.json.sancoes[0].jogadorId === 14 && est.json.sancoes[0].doisMinutos === 1 && est.json.sancoes[0].vermelhos === 0 && est.json.sancoes[0].expulso === false,
    'sanções: o jogo de exemplo tem um jogador com um 2 minutos (ainda não expulso)', JSON.stringify(est.json?.sancoes));
  const numericaExemplo = est.json?.numerica;
  ok(numericaExemplo?.relogioUsado === true && numericaExemplo.duracaoSegundos === 120 && numericaExemplo.suspensoes?.length === 1
    && numericaExemplo.suspensoes[0].jogadorId === 14 && numericaExemplo.suspensoes[0].tipo === 'DOIS_MINUTOS' && numericaExemplo.suspensoes[0].segundoJogo === 1900,
  'superioridade: o jogo de exemplo traz o seu 2 minutos (aos 1900 s) e o relógio como usado', JSON.stringify(numericaExemplo?.suspensoes));
  ok(numericaExemplo?.seteSeis?.length === 2 && numericaExemplo.seteSeis.every((e) => e.ativo === false && e.desde == null), 'superioridade: sem 7×6 registado as duas equipas estão em «não ativo»', JSON.stringify(numericaExemplo?.seteSeis));
  ok(Array.isArray(numericaExemplo?.eficacia) && numericaExemplo.eficacia.length > 0
    && numericaExemplo.eficacia.reduce((t, e) => t + e.remates, 0) <= 33
    && numericaExemplo.eficacia.every((e) => ['SUPERIORIDADE', 'IGUALDADE', 'INFERIORIDADE', 'SETE_SEIS', 'BALIZA_VAZIA'].includes(e.situacao) && e.golos <= e.remates),
  'superioridade: a eficácia por situação cobre os remates (sem os 7 metros)', JSON.stringify(numericaExemplo?.eficacia));
  ok(est.json?.relogio?.aCorrer === false && est.json.relogio.segundo >= 1900, 'superioridade: sem relógio avisado pelo banco, o relógio é o do último evento e está parado', JSON.stringify(est.json?.relogio));
  ok(est.json?.remates?.every((r) => Number.isInteger(r.segundoJogo)), 'superioridade: cada remate do mapa traz o segundo de jogo');

  // relatório do intervalo: cada remate traz a parte, o corredor, a distância e o guarda-redes; os outros eventos vêm também por parte
  const corredoresApi = ['PONTA_ESQ', 'LATERAL_ESQ', 'CENTRAL', 'LATERAL_DIR', 'PONTA_DIR'];
  const distanciasApi = ['ATE_6M', 'DE_6_A_9M', 'LINHA_9M', 'MAIS_9M'];
  ok(est.json.remates.every((r) => [1, 2].includes(r.parte) && corredoresApi.includes(r.corredor) && distanciasApi.includes(r.distancia) && (r.guardaRedesId == null || Number.isInteger(r.guardaRedesId))),
    'intervalo: cada remate do mapa traz a parte, o corredor, a distância e o guarda-redes', JSON.stringify(est.json.remates[0]));
  ok(est.json.remates.some((r) => r.parte === 1) && est.json.remates.some((r) => r.parte === 2), 'intervalo: o jogo de exemplo tem remates nas duas partes');
  const totalPorTipo = (lista) => Object.entries(Object.groupBy(lista, (o) => o.tipo)).map(([tipo, itens]) => `${tipo}=${itens.reduce((t, o) => t + Number(o.total), 0)}`).sort().join(',');
  ok(Array.isArray(est.json.outrosEventosPorParte) && est.json.outrosEventosPorParte.every((o) => [1, 2].includes(o.parte) && Number.isInteger(o.equipaId))
    && totalPorTipo(est.json.outrosEventosPorParte) === totalPorTipo(est.json.outrosEventos),
    'intervalo: os outros eventos por parte somam os mesmos totais que os outros eventos', JSON.stringify(est.json.outrosEventosPorParte?.slice(0, 3)));

  // treinador-assistente: no jogo de exemplo o adversário marcou 4 golos seguidos depois do time-out da casa
  const assistenteExemplo = est.json?.assistente;
  const sugestaoTimeout = assistenteExemplo?.sugestoes?.find((x) => x.codigo === 'TIMEOUT');
  ok(Array.isArray(assistenteExemplo?.sugestoes) && assistenteExemplo.sugestoes.length > 0 && assistenteExemplo.sugestoes.length <= 6, 'assistente: o jogo de exemplo traz sugestões (no máximo 6)', JSON.stringify(assistenteExemplo));
  ok(sugestaoTimeout?.nivel === 'urgente' && sugestaoTimeout.equipaId === casa?.equipaId && sugestaoTimeout.detalhe.includes('4 golos seguidos') && sugestaoTimeout.detalhe.includes('parcial de 3–0'),
    'assistente: série de golos e parcial do adversário -> time-out urgente para a casa', JSON.stringify(sugestaoTimeout));
  ok(assistenteExemplo?.sugestoes?.every((x) => x.id && x.codigo && x.titulo && x.detalhe && ['urgente', 'atencao', 'sugestao', 'info'].includes(x.nivel) && !('prioridade' in x)),
    'assistente: cada sugestão traz id, regra, nível, título e detalhe (a prioridade fica no servidor)');
  ok(new Set(assistenteExemplo?.sugestoes?.map((x) => x.id)).size === assistenteExemplo?.sugestoes?.length, 'assistente: os ids das sugestões são únicos');
  const direitos = (equipaId) => assistenteExemplo?.timeouts?.find((t) => t.equipaId === equipaId);
  ok(assistenteExemplo?.timeouts?.length === 2 && direitos(casa?.equipaId)?.usados === 1 && direitos(fora?.equipaId)?.usados === 0 && direitos(fora?.equipaId)?.restantes === 2,
    'assistente: o time-out do jogo de exemplo conta para a casa (1 usado) e o adversário tem os 2 da parte', JSON.stringify(assistenteExemplo?.timeouts));

  // lateral esquerdo, linha de 9 m, segunda parte
  const e1 = await http('GET', '/api/jogos/2/estatisticas/eficacia?posicao=LE&distancia=LINHA_9M&parte=2');
  ok(e1.status === 200 && e1.json?.resultado?.remates === 2 && e1.json.resultado.golos === 1 && Number(e1.json.resultado.eficacia) === 50,
    'eficácia LE + linha de 9 m + 2.ª parte = 1/2 (50%)', descricao(e1));

  // pontas da equipa 2
  const e2 = await http('GET', '/api/jogos/2/estatisticas/eficacia?equipaId=2&corredor=PONTA');
  ok(e2.status === 200 && e2.json?.resultado?.remates === 5 && e2.json.resultado.golos === 3 && Number(e2.json.resultado.eficacia) === 60,
    'eficácia das pontas da equipa 2 = 3/5 (60%)', descricao(e2));

  const gr = await http('GET', '/api/jogos/2/estatisticas/guarda-redes?corredor=PONTA');
  ok(gr.status === 200 && Array.isArray(gr.json?.guardaRedes), 'defesas dos guarda-redes nos remates das pontas', descricao(gr));

  ok((await http('GET', '/api/jogos/99999/estatisticas')).status === 404, 'estatísticas de jogo inexistente = 404');
  ok((await http('GET', '/api/jogos/99999/estatisticas/eficacia')).status === 404, 'eficácia de jogo inexistente = 404');
});

// ----------------------------------------------------------------------
await passo('Equipas e jogadores (cadastro)', async () => {
  // A equipa da conta vem do registo; as outras equipas da conta são adversárias
  const inicial = (await http('GET', '/api/equipas')).json ?? [];
  const nomeA = equipaPrincipal;
  const equipaA = inicial.find((e) => e.propria)?.id;
  ok(equipaA > 0, 'a conta tem a sua equipa', JSON.stringify(inicial));

  const repetida = await http('POST', '/api/equipas', { nome: nomeA });
  ok(repetida.status === 409, 'equipa com o nome da equipa da conta = 409', descricao(repetida));
  ok((await http('POST', '/api/equipas', { nome: '   ' })).status === 400, 'equipa sem nome = 400');
  ok((await http('POST', '/api/equipas', { nome: 'x'.repeat(81) })).status === 400, 'equipa com nome gigante = 400');

  const lista = await http('GET', '/api/equipas');
  const naLista = lista.json?.find((e) => e.id === equipaA);
  ok(lista.status === 200 && naLista?.nome === nomeA && naLista.jogadores === 0 && naLista.propria === true, 'GET /api/equipas inclui a equipa da conta com 0 jogadores', descricao(lista));
  ok(lista.json?.find((e) => e.id === 1)?.jogadores === 8 && lista.json.find((e) => e.id === 1).propria === false, 'as equipas de exemplo têm 8 jogadores cada e são adversárias');

  ok(JSON.stringify((await http('GET', `/api/equipas/${equipaA}/jogadores`)).json) === '[]', 'plantel novo vazio');
  ok((await http('GET', '/api/equipas/99999/jogadores')).status === 404, 'plantel de equipa inexistente = 404');

  // jogadores
  const j1 = await http('POST', `/api/equipas/${equipaA}/jogadores`, { numero: 1, nome: '  Rui Teste ', posicao: 'GR' });
  ok(j1.status === 201 && j1.json?.id > 0, 'POST jogador (guarda-redes)', descricao(j1));
  const j2 = await http('POST', `/api/equipas/${equipaA}/jogadores`, { numero: 9, nome: 'Tiago Teste', posicao: 'LE' });
  ok(j2.status === 201, 'POST jogador (lateral esquerdo)', descricao(j2));
  ok((await http('POST', `/api/equipas/${equipaA}/jogadores`, { numero: 9, nome: 'Outro', posicao: 'PE' })).status === 409, 'número repetido na equipa = 409');
  ok((await http('POST', `/api/equipas/${equipaA}/jogadores`, { numero: 0, nome: 'X', posicao: 'PE' })).status === 400, 'número 0 = 400');
  ok((await http('POST', `/api/equipas/${equipaA}/jogadores`, { numero: 100, nome: 'X', posicao: 'PE' })).status === 400, 'número 100 = 400');
  ok((await http('POST', `/api/equipas/${equipaA}/jogadores`, { numero: 5, nome: '', posicao: 'PE' })).status === 400, 'nome vazio = 400');
  ok((await http('POST', `/api/equipas/${equipaA}/jogadores`, { numero: 5, nome: 'X', posicao: 'ZZ' })).status === 400, 'posição inválida = 400');
  ok((await http('POST', '/api/equipas/99999/jogadores', { numero: 5, nome: 'X', posicao: 'PE' })).status === 404, 'jogador numa equipa inexistente = 404');

  let plantel = (await http('GET', `/api/equipas/${equipaA}/jogadores`)).json ?? [];
  ok(plantel.length === 2 && plantel[0].numero === 1 && plantel[0].nome === 'Rui Teste' && plantel[0].posicao === 'GR' && plantel[0].eventos === 0,
    'plantel ordenado por número, nome sem espaços, 0 eventos', JSON.stringify(plantel));

  // editar
  const jogadorId = j2.json?.id;
  const editado = await http('PUT', `/api/jogadores/${jogadorId}`, { numero: 10, nome: 'Tiago Editado', posicao: 'LD' });
  ok(editado.status === 204, 'PUT jogador = 204', descricao(editado));
  plantel = (await http('GET', `/api/equipas/${equipaA}/jogadores`)).json ?? [];
  const alterado = plantel.find((j) => j.id === jogadorId);
  ok(alterado?.numero === 10 && alterado.nome === 'Tiago Editado' && alterado.posicao === 'LD', 'edição visível no plantel', JSON.stringify(alterado));
  ok((await http('PUT', `/api/jogadores/${jogadorId}`, { numero: 1, nome: 'Conflito', posicao: 'LD' })).status === 409, 'editar para número já usado = 409');
  ok((await http('PUT', '/api/jogadores/99999', { numero: 3, nome: 'X', posicao: 'LD' })).status === 404, 'editar jogador inexistente = 404');
  ok((await http('PUT', `/api/jogadores/${jogadorId}`, { numero: 3, nome: 'X', posicao: '??' })).status === 400, 'editar com posição inválida = 400');

  // apagar
  const extra = await http('POST', `/api/equipas/${equipaA}/jogadores`, { numero: 33, nome: 'Para apagar', posicao: 'UN' });
  ok(extra.status === 201 && (await http('GET', `/api/equipas/${equipaA}/jogadores`)).json?.find((j) => j.id === extra.json?.id)?.posicao === 'UN', 'a posição «Universal» (UN) é aceite e fica guardada', descricao(extra));
  ok((await http('DELETE', `/api/jogadores/${extra.json?.id}`)).status === 204, 'DELETE jogador sem eventos = 204');
  ok((await http('DELETE', `/api/jogadores/${extra.json?.id}`)).status === 404, 'apagar outra vez = 404');
  const comEventos = await http('DELETE', '/api/jogadores/4');
  ok(comEventos.status === 409, 'apagar jogador com eventos = 409', descricao(comEventos));
  const doExemplo = (await http('GET', '/api/equipas/1/jogadores')).json ?? [];
  ok(doExemplo.find((j) => j.id === 4)?.eventos > 0, 'o plantel de exemplo mostra os eventos de cada jogador');

  // segunda equipa com guarda-redes e remateiro, para o jogo
  const criadaB = await http('POST', '/api/equipas', { nome: `Teste B ${sufixo}` });
  const equipaB = criadaB.json?.id;
  ok(criadaB.status === 201, 'POST /api/equipas cria uma equipa adversária', descricao(criadaB));
  const depoisDeB = (await http('GET', '/api/equipas')).json ?? [];
  ok(depoisDeB.find((e) => e.id === equipaB)?.propria === false && depoisDeB.filter((e) => e.propria).map((e) => e.id).join() === String(equipaA),
    'a nova equipa é adversária: a equipa da conta continua a ser a mesma e vem primeiro', JSON.stringify(depoisDeB.map((e) => [e.id, e.propria])));
  const grB = (await http('POST', `/api/equipas/${equipaB}/jogadores`, { numero: 12, nome: 'GR B', posicao: 'GR' })).json?.id;
  const lateralB = (await http('POST', `/api/equipas/${equipaB}/jogadores`, { numero: 7, nome: 'LE B', posicao: 'LE' })).json?.id;
  jogoNovo = { casaId: equipaA, foraId: equipaB, grCasa: j1.json?.id, lateralCasa: jogadorId, grFora: grB, lateralFora: lateralB };
});

// ----------------------------------------------------------------------
await passo('Novo jogo', async () => {
  if (!jogoNovo) return ok(false, 'sem equipas do passo anterior');
  const { casaId, foraId } = jogoNovo;

  ok((await http('POST', '/api/jogos', { casaId, foraId: casaId })).status === 400, 'jogo de uma equipa contra ela própria = 400');
  ok((await http('POST', '/api/jogos', { casaId, foraId: 99999 })).status === 400, 'jogo com equipa inexistente = 400');
  ok((await http('POST', '/api/jogos', { casaId, foraId, local: 'x'.repeat(121) })).status === 400, 'local gigante = 400');

  const criado = await http('POST', '/api/jogos', { casaId, foraId, local: ' Pavilhão Teste ', dataHora: '2026-11-20T18:30:00+01:00' });
  ok(criado.status === 201 && criado.json?.id > 0, 'POST /api/jogos (com data e hora com fuso)', descricao(criado));
  jogoNovo.id = criado.json?.id;

  const detalhe = await http('GET', `/api/jogos/${jogoNovo.id}`);
  ok(detalhe.json?.local === 'Pavilhão Teste', 'local guardado sem espaços', String(detalhe.json?.local));
  ok(new Date(detalhe.json?.dataHora).toISOString() === '2026-11-20T17:30:00.000Z', 'data e hora convertidas para UTC', String(detalhe.json?.dataHora));
  ok(detalhe.json?.jogadores?.length === 4 && detalhe.json.jogadores.every((j) => j.convocado === false), 'jogo novo: 4 jogadores, nenhum convocado');

  const semData = await http('POST', '/api/jogos', { casaId, foraId });
  ok(semData.status === 201, 'POST /api/jogos sem data nem local', descricao(semData));
  const semDataDetalhe = await http('GET', `/api/jogos/${semData.json?.id}`);
  ok(Math.abs(Date.now() - Date.parse(semDataDetalhe.json?.dataHora)) < 5 * 60 * 1000 && semDataDetalhe.json?.local === null, 'sem data: usa a hora atual; sem local: null');

  const todos = await http('GET', '/api/jogos');
  const nosJogos = todos.json?.find((j) => j.id === jogoNovo.id);
  ok(nosJogos?.golosCasa === 0 && nosJogos?.golosFora === 0, 'o jogo novo aparece na lista com 0–0');
});

// ----------------------------------------------------------------------
await passo('Convocatória', async () => {
  if (!jogoNovo?.id) return ok(false, 'sem jogo do passo anterior');
  const { id, grCasa, lateralCasa, grFora, lateralFora, casaId } = jogoNovo;
  const caminho = `/api/jogos/${id}/convocados`;

  const vazia = await http('GET', caminho);
  ok(vazia.status === 200 && vazia.json?.jogadorIds?.length === 0 && vazia.json?.maximoPorEquipa === 16, 'convocatória inicial vazia, máximo 16', descricao(vazia));
  ok((await http('GET', '/api/jogos/99999/convocados')).status === 404, 'convocatória de jogo inexistente = 404');

  const guardada = await http('PUT', caminho, { jogadorIds: [grCasa, lateralCasa, grFora] });
  ok(guardada.status === 204, 'PUT convocados = 204', descricao(guardada));
  const lida = await http('GET', caminho);
  ok(JSON.stringify([...(lida.json?.jogadorIds ?? [])].sort((a, b) => a - b)) === JSON.stringify([grCasa, lateralCasa, grFora].sort((a, b) => a - b)), 'GET convocados devolve os guardados', descricao(lida));

  const detalhe = await http('GET', `/api/jogos/${id}`);
  const marcados = detalhe.json?.jogadores?.filter((j) => j.convocado).map((j) => j.id).sort((a, b) => a - b);
  ok(JSON.stringify(marcados) === JSON.stringify([grCasa, lateralCasa, grFora].sort((a, b) => a - b)), 'o detalhe do jogo marca quem está convocado');

  // substituir (não acumular)
  ok((await http('PUT', caminho, { jogadorIds: [lateralFora, lateralFora, grCasa] })).status === 204, 'PUT substitui a lista (ids repetidos aceites)');
  const substituida = (await http('GET', caminho)).json?.jogadorIds ?? [];
  ok(substituida.length === 2 && substituida.includes(lateralFora) && substituida.includes(grCasa), 'a lista anterior foi substituída', JSON.stringify(substituida));

  // erros
  ok((await http('PUT', caminho, { jogadorIds: [1] })).status === 400, 'jogador de outra equipa = 400');
  ok((await http('PUT', caminho, { jogadorIds: [99999] })).status === 400, 'jogador inexistente = 400');
  ok((await http('PUT', caminho, {})).status === 400, 'sem jogadorIds = 400');
  ok((await http('PUT', '/api/jogos/99999/convocados', { jogadorIds: [] })).status === 404, 'PUT em jogo inexistente = 404');
  const depoisDosErros = (await http('GET', caminho)).json?.jogadorIds ?? [];
  ok(depoisDosErros.length === 2, 'os pedidos recusados não alteraram a convocatória');

  // máximo de 16 por equipa
  const ids = [];
  for (let n = 40; n < 57; n++) {
    const r = await http('POST', `/api/equipas/${casaId}/jogadores`, { numero: n, nome: `Extra ${n}`, posicao: 'LE' });
    ids.push(r.json?.id);
  }
  const mais = await http('PUT', caminho, { jogadorIds: ids });
  ok(mais.status === 400 && /16/.test(mais.texto), '17 convocados na mesma equipa = 400', descricao(mais));
  const dezasseis = await http('PUT', caminho, { jogadorIds: ids.slice(0, 16) });
  ok(dezasseis.status === 204, '16 convocados na mesma equipa = 204', descricao(dezasseis));

  // limpar
  ok((await http('PUT', caminho, { jogadorIds: [] })).status === 204, 'PUT com lista vazia = 204');
  ok((await http('GET', caminho)).json?.jogadorIds?.length === 0, 'convocatória limpa');

  // o jogo de exemplo não foi tocado
  ok(((await http('GET', '/api/jogos/2/convocados')).json?.jogadorIds?.length) === 16, 'o jogo 2 continua com 16 convocados');
});

// ----------------------------------------------------------------------
await passo('Eventos e tempo real (SignalR / WebSockets)', async () => {
  if (!jogoNovo?.id) return ok(false, 'sem jogo do passo anterior');
  const { id, casaId, foraId, lateralCasa, grFora } = jogoNovo;

  const recebidos = [];
  const ligacao = ligarHub(principal, signalR.LogLevel.Warning);
  ligacao.on('EstatisticasAtualizadas', (estado) => recebidos.push(estado));

  await ligacao.start();
  ok(ligacao.state === signalR.HubConnectionState.Connected, 'ligação ao hub /hub/jogo');
  const inicial = await ligacao.invoke('EntrarNoJogo', id, null);
  ok(inicial?.jogoId === id && inicial.equipas?.length === 2, 'EntrarNoJogo devolve o estado atual', JSON.stringify(inicial)?.slice(0, 120));

  ok(await hubRecusa(ligacao, 99999, null), 'EntrarNoJogo de jogo inexistente dá erro "Jogo não encontrado."');

  const remate = { tipoEvento: 'REMATE', equipaId: casaId, jogadorId: lateralCasa, guardaRedesId: grFora, resultado: 'GOLO', situacao: 'POSICIONAL', x: 50, y: 25, parte: 1, segundoJogo: 120 };

  // validações
  ok((await http('POST', `/api/jogos/${id}/eventos`, { ...remate, x: undefined })).status === 400, 'remate sem coordenadas = 400');
  ok((await http('POST', `/api/jogos/${id}/eventos`, { ...remate, resultado: 'ENTROU' })).status === 400, 'resultado inválido = 400');
  ok((await http('POST', `/api/jogos/${id}/eventos`, { ...remate, parte: 3 })).status === 400, 'parte 3 = 400');
  ok((await http('POST', `/api/jogos/${id}/eventos`, { ...remate, jogadorId: grFora })).status === 400, 'jogador de outra equipa = 400');
  ok((await http('POST', `/api/jogos/${id}/eventos`, { ...remate, guardaRedesId: lateralFora(jogoNovo) })).status === 400, 'guarda-redes que não é guarda-redes = 400');
  ok((await http('POST', `/api/jogos/${id}/eventos`, { ...remate, tipoEvento: 'NAO_EXISTE' })).status === 400, 'tipo de evento inexistente = 400');
  ok((await http('POST', '/api/jogos/99999/eventos', remate)).status === 404, 'evento num jogo inexistente = 404');
  const defesaBaliza = { ...remate, resultado: 'DEFESA', balizaX: 50, balizaY: 50 };
  ok((await http('POST', `/api/jogos/${id}/eventos`, { ...defesaBaliza, balizaY: undefined })).status === 400, 'baliza: só o X sem o Y = 400');
  ok((await http('POST', `/api/jogos/${id}/eventos`, { ...defesaBaliza, balizaX: undefined })).status === 400, 'baliza: só o Y sem o X = 400');
  ok((await http('POST', `/api/jogos/${id}/eventos`, { ...defesaBaliza, balizaX: 100.5 })).status === 400, 'baliza: X acima de 100 = 400');
  ok((await http('POST', `/api/jogos/${id}/eventos`, { ...defesaBaliza, balizaY: -1 })).status === 400, 'baliza: Y abaixo de 0 = 400');
  for (const resultado of ['FORA', 'POSTE', 'BLOQUEADO']) {
    const r = await http('POST', `/api/jogos/${id}/eventos`, { ...remate, resultado, balizaX: 50, balizaY: 50 });
    ok(r.status === 400 && r.texto.includes('defesa ou num golo'), `baliza: um remate «${resultado}» não tem local na baliza = 400`, descricao(r));
  }
  ok((await http('POST', `/api/jogos/${id}/eventos`, { ...remate, balizaY: undefined, balizaX: 50 })).status === 400, 'baliza: golo só com o X sem o Y = 400');
  ok((await http('POST', `/api/jogos/${id}/eventos`, { tipoEvento: 'FALTA_OFENSIVA', equipaId: casaId, jogadorId: lateralCasa, parte: 1, segundoJogo: 200, balizaX: 50, balizaY: 50 })).status === 400, 'baliza: uma falta não tem local na baliza = 400');
  ok(recebidos.length === 0, 'pedidos recusados não enviam nada ao dashboard');

  // golo -> o dashboard recebe a atualização
  const golo = await http('POST', `/api/jogos/${id}/eventos`, remate);
  ok(golo.status === 201 && golo.json?.id > 0, 'POST remate (golo) = 201', descricao(golo));
  ok(await ate(() => recebidos.length >= 1), 'o dashboard recebe EstatisticasAtualizadas após o golo');
  const casa = recebidos.at(-1)?.equipas?.find((e) => e.equipaId === casaId);
  ok(casa?.golos === 1 && casa?.remates === 1, 'o estado recebido tem 1 golo e 1 remate', JSON.stringify(casa));
  ok(recebidos.at(-1)?.remates?.length === 1 && Number(recebidos.at(-1).remates[0].x) === 50, 'o mapa recebido tem o remate nas coordenadas enviadas');

  // defesa e evento sem resultado
  const defesa = await http('POST', `/api/jogos/${id}/eventos`, { ...remate, resultado: 'DEFESA', x: 20, y: 60, segundoJogo: 180, balizaX: 83.5, balizaY: 91.2 });
  ok(defesa.status === 201, 'POST remate (defesa com local na baliza)', descricao(defesa));
  const falta = await http('POST', `/api/jogos/${id}/eventos`, { tipoEvento: 'FALTA_OFENSIVA', equipaId: casaId, jogadorId: lateralCasa, parte: 1, segundoJogo: 200 });
  ok(falta.status === 201, 'POST falta ofensiva sem resultado nem coordenadas', descricao(falta));
  ok(await ate(() => recebidos.length >= 3), 'mais duas atualizações recebidas');
  const ultimo = recebidos.at(-1);
  ok(ultimo.equipas.find((e) => e.equipaId === casaId)?.remates === 2 && ultimo.outrosEventos.some((o) => o.tipo === 'FALTA_OFENSIVA' && o.total === 1), 'estado com 2 remates e 1 falta ofensiva');
  const gr = ultimo.guardaRedes.find((g) => g.jogadorId === grFora);
  ok(gr?.defesas === 1 && gr.golosSofridos === 1 && Number(gr.percentagemDefesa) === 50, 'guarda-redes adversário: 1 defesa, 1 golo sofrido, 50%', JSON.stringify(gr));

  // as estatísticas por HTTP batem com as recebidas
  const http_ = await http('GET', `/api/jogos/${id}/estatisticas`);
  ok(http_.json?.equipas?.find((e) => e.equipaId === casaId)?.remates === 2, 'GET estatísticas coincide com o tempo real');

  // local na baliza: chega ao mapa e aos últimos eventos
  const defesaMapa = ultimo.remates.find((r) => r.id === defesa.json.id);
  ok(Number(defesaMapa?.balizaX) === 83.5 && Number(defesaMapa?.balizaY) === 91.2 && defesaMapa?.balizaZona === 'BAIXO_DIR',
    'baliza: o remate recebido traz o local e a zona (baixo à direita)', JSON.stringify(defesaMapa));
  ok(ultimo.ultimosEventos.find((e) => e.id === defesa.json.id)?.balizaZona === 'BAIXO_DIR', 'baliza: os últimos eventos trazem a zona da defesa');
  const golosNoMapa = ultimo.remates.find((r) => r.resultado === 'GOLO');
  ok(golosNoMapa && golosNoMapa.balizaX == null && golosNoMapa.balizaZona == null, 'baliza: o golo registado sem local fica sem coordenadas nem zona');

  // defesa sem local (continua válida)
  const semLocal = await http('POST', `/api/jogos/${id}/eventos`, { ...remate, resultado: 'DEFESA', x: 25, y: 70, segundoJogo: 190 });
  ok(semLocal.status === 201, 'POST remate (defesa sem local na baliza)', descricao(semLocal));
  ok(await ate(() => recebidos.length >= 4), 'a defesa sem local também atualiza o dashboard');
  const semLocalMapa = recebidos.at(-1).remates.find((r) => r.id === semLocal.json.id);
  ok(semLocalMapa && semLocalMapa.balizaX == null && semLocalMapa.balizaY == null && semLocalMapa.balizaZona == null,
    'baliza: a defesa sem local fica sem coordenadas nem zona', JSON.stringify(semLocalMapa));
  ok(recebidos.at(-1).remates.filter((r) => r.balizaZona != null).length === 1, 'baliza: só uma das duas defesas tem local');

  // golo com local na baliza (onde entrou a bola): chega ao dashboard com a zona e conta no placar
  const goloBaliza = await http('POST', `/api/jogos/${id}/eventos`, { ...remate, x: 60, y: 30, segundoJogo: 195, balizaX: 12.5, balizaY: 20 });
  ok(goloBaliza.status === 201, 'POST golo com local na baliza = 201', descricao(goloBaliza));
  ok(await ate(() => recebidos.at(-1)?.remates?.some((r) => r.id === goloBaliza.json?.id)), 'baliza: o golo com local chega ao dashboard');
  const goloMapa = recebidos.at(-1).remates.find((r) => r.id === goloBaliza.json.id);
  ok(goloMapa?.resultado === 'GOLO' && Number(goloMapa.balizaX) === 12.5 && Number(goloMapa.balizaY) === 20 && goloMapa.balizaZona === 'ALTO_ESQ',
    'baliza: o golo traz o local onde entrou e a zona (alto à esquerda)', JSON.stringify(goloMapa));
  ok(recebidos.at(-1).ultimosEventos.find((e) => e.id === goloBaliza.json.id)?.balizaZona === 'ALTO_ESQ', 'baliza: os últimos eventos trazem a zona do golo');
  ok(recebidos.at(-1).equipas.find((e) => e.equipaId === casaId).golos === 2, 'baliza: o golo com local conta no placar');
  ok((await http('DELETE', `/api/jogos/${id}/eventos/${goloBaliza.json.id}`)).status === 204, 'baliza: apagar o golo com local = 204');
  ok(await ate(() => recebidos.at(-1)?.equipas?.find((e) => e.equipaId === casaId)?.golos === 1), 'baliza: depois de apagar volta a haver um só golo');

  // sistema defensivo do adversário: opcional, só num remate em ataque posicional
  ok((await http('POST', `/api/jogos/${id}/eventos`, { ...remate, resultado: 'FORA', sistemaDefensivo: 'ZONA' })).status === 400, 'sistema defensivo: um sistema desconhecido = 400');
  const semSistema = await http('POST', `/api/jogos/${id}/eventos`, { ...remate, resultado: 'FORA', situacao: 'CONTRA_ATAQUE', sistemaDefensivo: '6_0' });
  ok(semSistema.status === 400 && semSistema.texto.includes('ataque posicional'), 'sistema defensivo: no contra-ataque = 400', descricao(semSistema));
  ok((await http('POST', `/api/jogos/${id}/eventos`, { ...remate, resultado: 'FORA', situacao: 'SETE_METROS', sistemaDefensivo: '6_0' })).status === 400, 'sistema defensivo: num 7 metros = 400');
  ok((await http('POST', `/api/jogos/${id}/eventos`, { tipoEvento: 'FALTA_OFENSIVA', equipaId: casaId, jogadorId: lateralCasa, parte: 1, segundoJogo: 200, sistemaDefensivo: '6_0' })).status === 400, 'sistema defensivo: num evento que não é remate = 400');
  const comSistema = await http('POST', `/api/jogos/${id}/eventos`, { ...remate, resultado: 'FORA', segundoJogo: 205, sistemaDefensivo: '3_2_1' });
  ok(comSistema.status === 201, 'POST remate com a defesa do adversário (3:2:1) = 201', descricao(comSistema));
  ok(await ate(() => recebidos.at(-1)?.remates?.some((r) => r.id === comSistema.json?.id)), 'sistema defensivo: o remate chega ao dashboard');
  ok(recebidos.at(-1).remates.find((r) => r.id === comSistema.json.id)?.sistemaDefensivo === '3_2_1', 'sistema defensivo: o remate traz a defesa do adversário (3_2_1)');
  ok(recebidos.at(-1).remates.find((r) => r.id === golo.json.id)?.sistemaDefensivo == null, 'sistema defensivo: um remate sem defesa escolhida vem sem sistema');
  ok((await http('DELETE', `/api/jogos/${id}/eventos/${comSistema.json.id}`)).status === 204, 'sistema defensivo: apagar o remate = 204');

  // apagar -> nova atualização
  const antes = recebidos.length;
  ok((await http('DELETE', `/api/jogos/${id}/eventos/${golo.json.id}`)).status === 204, 'DELETE evento = 204');
  ok(await ate(() => recebidos.length > antes), 'o dashboard recebe a atualização após apagar');
  ok(await ate(() => recebidos.at(-1)?.equipas.find((e) => e.equipaId === casaId)?.golos === 0), 'depois de apagar o golo, 0 golos');
  ok((await http('DELETE', `/api/jogos/${id}/eventos/${golo.json.id}`)).status === 404, 'apagar o mesmo evento outra vez = 404');
  ok((await http('DELETE', `/api/jogos/99999/eventos/${defesa.json.id}`)).status === 404, 'apagar evento com jogo errado = 404');

  // um segundo cliente noutro jogo não recebe nada deste
  const outro = ligarHub(principal);
  const doOutroJogo = [];
  outro.on('EstatisticasAtualizadas', (e) => doOutroJogo.push(e));
  await outro.start();
  await outro.invoke('EntrarNoJogo', 2, null);
  await http('POST', `/api/jogos/${id}/eventos`, { ...remate, segundoJogo: 300 });
  await esperar(500);
  ok(doOutroJogo.length === 0, 'quem está noutro jogo não recebe as atualizações deste');
  await outro.stop();

  // sanções: o 3.º 2 minutos e o vermelho direto desqualificam o jogador (os eventos dele continuam nas estatísticas)
  const { foraId: equipaFora, lateralFora: jogadorFora } = jogoNovo;
  const sancionar = (tipo, equipaId, jogadorId, segundoJogo) => http('POST', `/api/jogos/${id}/eventos`, { tipoEvento: tipo, equipaId, jogadorId, parte: 1, segundoJogo });
  const sancaoDe = async (jogadorId) => (await http('GET', `/api/jogos/${id}/estatisticas`)).json?.sancoes?.find((x) => x.jogadorId === jogadorId);
  const sancoesCriadas = [];
  for (const [vez, segundo] of [[1, 400], [2, 500]]) {
    const r = await sancionar('DOIS_MINUTOS', casaId, lateralCasa, segundo);
    ok(r.status === 201, `sanções: ${vez}.º 2 minutos = 201`, descricao(r));
    sancoesCriadas.push(r.json?.id);
    const x = await sancaoDe(lateralCasa);
    ok(x?.doisMinutos === vez && x.vermelhos === 0 && x.expulso === false, `sanções: com ${vez} 2 minutos o jogador não está expulso`, JSON.stringify(x));
  }
  const terceiro = await sancionar('DOIS_MINUTOS', casaId, lateralCasa, 600);
  ok(terceiro.status === 201, 'sanções: 3.º 2 minutos = 201', descricao(terceiro));
  sancoesCriadas.push(terceiro.json?.id);
  ok(await ate(() => recebidos.at(-1)?.sancoes?.find((x) => x.jogadorId === lateralCasa)?.expulso === true), 'sanções: o dashboard recebe o jogador expulso ao 3.º 2 minutos');
  const expulso = recebidos.at(-1).sancoes.find((x) => x.jogadorId === lateralCasa);
  ok(expulso.doisMinutos === 3 && expulso.equipaId === casaId && expulso.numero > 0 && expulso.nome, 'sanções: traz a equipa, o número, o nome e os 3 2 minutos', JSON.stringify(expulso));
  ok(recebidos.at(-1).remates.length >= 1 && recebidos.at(-1).equipas.find((e) => e.equipaId === casaId)?.remates >= 1, 'sanções: os remates do jogador expulso continuam nas estatísticas');

  const vermelho = await sancionar('VERMELHO', equipaFora, jogadorFora, 700);
  ok(vermelho.status === 201, 'sanções: vermelho direto = 201', descricao(vermelho));
  sancoesCriadas.push(vermelho.json?.id);
  const v = await sancaoDe(jogadorFora);
  ok(v?.vermelhos === 1 && v.doisMinutos === 0 && v.expulso === true && v.equipaId === equipaFora, 'sanções: o vermelho direto expulsa logo', JSON.stringify(v));
  ok((await sancionar('VERMELHO', casaId, null, 750)).status === 400, 'sanções: o vermelho direto sem jogador = 400');
  ok((await http('POST', `/api/jogos/${id}/eventos`, { tipoEvento: 'VERMELHO', equipaId: casaId, jogadorId: lateralCasa, parte: 1, segundoJogo: 800, x: 50, y: 50 })).status === 400, 'sanções: o vermelho não tem posição no campo = 400');

  // apagar os eventos devolve os jogadores ao jogo (e deixa o jogo como estava)
  for (const eventoId of sancoesCriadas) {
    ok((await http('DELETE', `/api/jogos/${id}/eventos/${eventoId}`)).status === 204, 'sanções: apagar o evento = 204');
  }
  ok((await http('GET', `/api/jogos/${id}/estatisticas`)).json?.sancoes?.length === 0, 'sanções: sem os eventos ninguém tem sanções');

  // superioridade numérica: o relógio do banco chega ao servidor; os 2 minutos, o vermelho e o 7×6 entram na conta
  const relogioDe = (corpo, sessao = principal, caminho = `/api/jogos/${id}/relogio`) => http('PUT', caminho, corpo, sessao);
  ok((await relogioDe({ segundo: 600, aCorrer: true }, anonima)).status === 401, 'relógio: sem conta = 401');
  ok((await relogioDe({ segundo: 600, aCorrer: true }, principal, '/api/jogos/99999/relogio')).status === 404, 'relógio: jogo que não existe = 404');
  for (const [corpo, quando] of [[{ segundo: -1, aCorrer: true }, 'segundo negativo'], [{ segundo: 7201, aCorrer: true }, 'mais de 2 horas'],
    [{ segundo: 10 }, 'sem aCorrer'], [{ aCorrer: true }, 'sem segundo'], [{}, 'corpo vazio']]) {
    ok((await relogioDe(corpo)).status === 400, `relógio: ${quando} = 400`);
  }

  const mensagensAntes = recebidos.length;
  const arranque = await relogioDe({ segundo: 600, aCorrer: true });
  ok(arranque.status === 204, 'relógio: o banco arranca o relógio = 204', descricao(arranque));
  ok(await ate(() => recebidos.length > mensagensAntes), 'relógio: arrancar chega ao dashboard (SignalR)');
  const comRelogio = recebidos.at(-1);
  ok(comRelogio.relogio?.aCorrer === true && comRelogio.relogio.segundo >= 600 && comRelogio.relogio.segundo < 660, 'relógio: o estado traz o relógio a andar a partir dos 600 s', JSON.stringify(comRelogio.relogio));
  // o aviso periódico (o relógio continua a andar sem saltos) não incomoda os dashboards
  const mensagensDepois = recebidos.length;
  ok((await relogioDe({ segundo: 601, aCorrer: true })).status === 204, 'relógio: aviso periódico = 204');
  await esperar(700);
  ok(recebidos.length === mensagensDepois, 'relógio: o aviso periódico sem mudanças não gera atualizações');
  const salto = await relogioDe({ segundo: 1000, aCorrer: false });
  ok(salto.status === 204 && await ate(() => recebidos.length > mensagensDepois), 'relógio: parar e saltar para os 1000 s chega ao dashboard');
  ok(recebidos.at(-1).relogio?.aCorrer === false && recebidos.at(-1).relogio.segundo === 1000, 'relógio: parado nos 1000 s', JSON.stringify(recebidos.at(-1).relogio));

  // fora com 2 minutos aos 900 s: a casa remata em superioridade aos 930 s
  const criados = [];
  const registar = async (corpo) => { const r = await http('POST', `/api/jogos/${id}/eventos`, corpo); if (r.json?.id) criados.push(r.json.id); return r; };
  ok((await registar({ tipoEvento: 'DOIS_MINUTOS', equipaId: equipaFora, jogadorId: jogadorFora, parte: 1, segundoJogo: 900 })).status === 201, 'superioridade: 2 minutos do adversário = 201');
  ok((await registar({ ...remate, segundoJogo: 930, resultado: 'GOLO' })).status === 201, 'superioridade: remate da casa durante os 2 minutos = 201');
  ok(await ate(() => recebidos.at(-1)?.numerica?.eficacia?.some((e) => e.equipaId === casaId && e.situacao === 'SUPERIORIDADE')), 'superioridade: o dashboard recebe a eficácia em superioridade');
  let n = recebidos.at(-1).numerica;
  const sup = n.eficacia.find((e) => e.equipaId === casaId && e.situacao === 'SUPERIORIDADE');
  ok(sup.remates === 1 && sup.golos === 1, 'superioridade: a casa tem 1 remate e 1 golo em superioridade', JSON.stringify(n.eficacia));
  const suspensao = n.suspensoes.find((x) => x.segundoJogo === 900);
  ok(suspensao?.equipaId === equipaFora && suspensao.jogadorId === jogadorFora && suspensao.jogadorNumero > 0 && suspensao.tipo === 'DOIS_MINUTOS' && suspensao.eventoId > 0,
    'superioridade: a sanção traz a equipa, o jogador, o número e o tipo', JSON.stringify(suspensao));
  ok(n.tempo.find((t) => t.equipaId === casaId && t.situacao === 'SUPERIORIDADE')?.segundos === 100
    && n.tempo.find((t) => t.equipaId === equipaFora && t.situacao === 'INFERIORIDADE')?.segundos === 100,
  'superioridade: 100 s em superioridade para a casa e em inferioridade para o adversário (900 a 1000 s)', JSON.stringify(n.tempo));

  // um vermelho direto também deixa a equipa 2 minutos a menos
  ok((await registar({ tipoEvento: 'VERMELHO', equipaId: casaId, jogadorId: lateralCasa, parte: 1, segundoJogo: 940 })).status === 201, 'superioridade: vermelho direto = 201');
  ok(await ate(() => recebidos.at(-1)?.numerica?.suspensoes?.some((x) => x.tipo === 'VERMELHO')), 'superioridade: o vermelho entra nas sanções');

  // 7×6: início e fim da equipa de fora, sem jogador nem coordenadas
  const inicio76 = await registar({ tipoEvento: 'SETE_SEIS_INICIO', equipaId: equipaFora, parte: 1, segundoJogo: 960 });
  ok(inicio76.status === 201, 'superioridade: início do 7×6 = 201', descricao(inicio76));
  ok(await ate(() => recebidos.at(-1)?.numerica?.seteSeis?.find((e) => e.equipaId === equipaFora)?.ativo === true), 'superioridade: o dashboard recebe o 7×6 ligado');
  ok(recebidos.at(-1).numerica.seteSeis.find((e) => e.equipaId === equipaFora).desde === 960, 'superioridade: o 7×6 traz o segundo em que começou');
  ok((await registar({ ...remate, segundoJogo: 970, resultado: 'GOLO' })).status === 201, 'superioridade: remate da casa durante o 7×6 do adversário = 201');
  ok(await ate(() => recebidos.at(-1)?.numerica?.eficacia?.some((e) => e.equipaId === casaId && e.situacao === 'BALIZA_VAZIA')), 'superioridade: o remate contra a baliza vazia entra na conta');
  ok((await registar({ ...remate, segundoJogo: 975, resultado: 'GOLO', situacao: 'SETE_METROS' })).status === 201, 'superioridade: 7 metros = 201');
  const fim76 = await registar({ tipoEvento: 'SETE_SEIS_FIM', equipaId: equipaFora, parte: 1, segundoJogo: 990 });
  ok(fim76.status === 201, 'superioridade: fim do 7×6 = 201', descricao(fim76));
  ok(await ate(() => recebidos.at(-1)?.numerica?.seteSeis?.find((e) => e.equipaId === equipaFora)?.ativo === false), 'superioridade: o dashboard recebe o 7×6 desligado');
  n = recebidos.at(-1).numerica;
  ok(!n.eficacia.some((e) => e.situacao === 'BALIZA_VAZIA' && e.remates !== 1), 'superioridade: o 7 metros não conta (só o remate das 970 s está contra a baliza vazia)', JSON.stringify(n.eficacia));
  ok(n.tempo.find((t) => t.equipaId === equipaFora && t.situacao === 'SETE_SEIS')?.segundos === 30, 'superioridade: o 7×6 durou 30 s (960 a 990 s)', JSON.stringify(n.tempo));
  ok(recebidos.at(-1).outrosEventos.every((o) => !String(o.tipo).startsWith('SETE_SEIS')), 'superioridade: o 7×6 não conta em «outros eventos»');
  ok((await http('POST', `/api/jogos/${id}/eventos`, { tipoEvento: 'SETE_SEIS_INICIO', equipaId: casaId, parte: 1, segundoJogo: 1, x: 50, y: 50 })).status === 400, 'superioridade: o 7×6 não leva coordenadas = 400');
  ok((await http('POST', `/api/jogos/${id}/eventos`, { tipoEvento: 'SETE_SEIS_INICIO', equipaId: 999999, parte: 1, segundoJogo: 1 })).status === 400, 'superioridade: o 7×6 de uma equipa que não é do jogo = 400');

  // treinador-assistente: 4 golos seguidos do adversário -> time-out; o time-out pedido tira a sugestão e gasta direitos
  const golosFora = [1010, 1020, 1030, 1040];
  for (const [i, segundoJogo] of golosFora.entries()) {
    const r = await registar({ ...remate, equipaId: equipaFora, jogadorId: jogadorFora, guardaRedesId: null, segundoJogo, y: 25 + i });
    ok(r.status === 201, `assistente: golo ${i + 1} de 4 do adversário = 201`, descricao(r));
  }
  const sugestaoDe = (codigo) => recebidos.at(-1)?.assistente?.sugestoes?.find((x) => x.codigo === codigo);
  ok(await ate(() => sugestaoDe('TIMEOUT')?.equipaId === casaId), 'assistente: o dashboard recebe a sugestão de time-out para a equipa que sofre');
  ok(sugestaoDe('TIMEOUT').nivel === 'urgente' && sugestaoDe('TIMEOUT').detalhe.includes('4 golos seguidos') && sugestaoDe('TIMEOUT').detalhe.includes('Restam 2 time-outs'),
    'assistente: a sugestão diz porquê e quantos time-outs restam', JSON.stringify(sugestaoDe('TIMEOUT')));
  ok(sugestaoDe('MARCAR_JOGADOR')?.equipaId === casaId && sugestaoDe('MARCAR_JOGADOR').detalhe.includes('4 golos em 4 remates (100%)'),
    'assistente: o jogador do adversário que marcou sempre é para marcar de perto', JSON.stringify(sugestaoDe('MARCAR_JOGADOR')));
  ok(recebidos.at(-1).assistente.sugestoes[0].codigo === 'TIMEOUT', 'assistente: o time-out é a primeira sugestão');

  const pedirTimeout = (segundoJogo) => registar({ tipoEvento: 'TIMEOUT', equipaId: casaId, parte: 1, segundoJogo });
  const direitosDaCasa = () => recebidos.at(-1)?.assistente?.timeouts?.find((t) => t.equipaId === casaId);
  ok((await pedirTimeout(1050)).status === 201, 'assistente: a casa pede time-out = 201');
  ok(await ate(() => direitosDaCasa()?.usados === 1 && !sugestaoDe('TIMEOUT')), 'assistente: depois do time-out a sugestão desaparece e conta 1 usado');
  ok(direitosDaCasa().naParte === 1 && direitosDaCasa().restantes === 1, 'assistente: um time-out na 1.ª parte deixa mais 1 para pedir', JSON.stringify(direitosDaCasa()));
  ok((await pedirTimeout(1060)).status === 201, 'assistente: a casa pede o 2.º time-out = 201');
  ok(await ate(() => direitosDaCasa()?.usados === 2 && direitosDaCasa().restantes === 0), 'assistente: dois time-outs na parte esgotam os da 1.ª parte', JSON.stringify(direitosDaCasa()));
  // na 2.ª parte (o relógio do banco passa dos 30:00) volta a haver direito a um, porque no jogo são 3
  ok((await relogioDe({ segundo: 1900, aCorrer: false })).status === 204, 'assistente: o relógio passa para a 2.ª parte = 204');
  ok(await ate(() => direitosDaCasa()?.restantes === 1 && direitosDaCasa().naParte === 0), 'assistente: na 2.ª parte a casa ainda pode pedir 1 time-out', JSON.stringify(direitosDaCasa()));
  ok((await relogioDe({ segundo: 1000, aCorrer: false })).status === 204, 'assistente: o relógio volta aos 1000 s = 204');

  // limpar (deixa o jogo como estava) e confirmar que o relógio é do jogo
  for (const eventoId of criados) ok((await http('DELETE', `/api/jogos/${id}/eventos/${eventoId}`)).status === 204, 'superioridade: apagar o evento = 204');
  ok(await ate(() => recebidos.at(-1)?.numerica?.suspensoes?.length === 0), 'superioridade: sem os eventos já não há sanções');

  await ligacao.stop();
  ok(true, 'ligações fechadas');
});

// ----------------------------------------------------------------------
// Sem rede no pavilhão: o banco guarda os eventos no tablet e envia-os quando a rede volta. Cada evento leva um
// identificador gerado no tablet (clienteId); se o envio se repetir (a resposta perdeu-se) o servidor não regista outra vez.
await passo('Sem rede: eventos com clienteId não se registam duas vezes', async () => {
  if (!jogoNovo?.id) return ok(false, 'sem jogo do passo anterior');
  const { id, casaId, lateralCasa, grFora } = jogoNovo;
  const remate = { tipoEvento: 'REMATE', equipaId: casaId, jogadorId: lateralCasa, guardaRedesId: grFora, resultado: 'GOLO', situacao: 'POSICIONAL', x: 40, y: 30, parte: 1, segundoJogo: 330 };
  const criados = [];

  const recebidos = [];
  const ligacao = ligarHub(principal);
  ligacao.on('EstatisticasAtualizadas', (estado) => recebidos.push(estado));
  await ligacao.start();
  await ligacao.invoke('EntrarNoJogo', id, null);

  const ultimos = async () => (await http('GET', `/api/jogos/${id}/estatisticas`)).json.ultimosEventos;
  const doCliente = async (clienteId) => (await ultimos()).filter((e) => e.clienteId === clienteId);

  // O 1.º envio regista o evento com a hora a que o adjunto o registou (5 minutos atrás, por exemplo)
  const clienteId = crypto.randomUUID();
  const ocorridoEm = new Date(Date.now() - 5 * 60 * 1000);
  const corpo = { ...remate, clienteId, ocorridoEm: ocorridoEm.toISOString() };
  const primeiro = await http('POST', `/api/jogos/${id}/eventos`, corpo);
  ok(primeiro.status === 201 && primeiro.json?.id > 0 && primeiro.json.repetido !== true, 'clienteId: o 1.º envio regista o evento = 201', descricao(primeiro));
  criados.push(primeiro.json?.id);
  const registado = (await doCliente(clienteId))[0];
  ok(registado?.id === primeiro.json.id, 'clienteId: os últimos eventos trazem o clienteId do banco', JSON.stringify(registado));
  ok(registado && Math.abs(new Date(registado.criadoEm) - ocorridoEm) < 1000, `clienteId: o evento fica com a hora do tablet (ocorridoEm), não a do envio (${registado?.criadoEm})`);

  // O mesmo envio outra vez: 200 com o mesmo id, sem evento novo; o dashboard recebe o estado na mesma
  const antes = recebidos.length;
  const repetido = await http('POST', `/api/jogos/${id}/eventos`, corpo);
  ok(repetido.status === 200 && repetido.json?.repetido === true && repetido.json.id === primeiro.json.id, 'clienteId: reenviar o mesmo evento = 200 «repetido» com o mesmo id', descricao(repetido));
  ok((await doCliente(clienteId)).length === 1, 'clienteId: continua a existir um só evento');
  ok(await ate(() => recebidos.length > antes), 'clienteId: o reenvio também atualiza o dashboard (o primeiro aviso pode ter-se perdido)');
  const golosAntes = recebidos.at(-1).equipas.find((e) => e.equipaId === casaId).golos;
  await http('POST', `/api/jogos/${id}/eventos`, corpo);
  await esperar(300);
  ok(recebidos.at(-1).equipas.find((e) => e.equipaId === casaId).golos === golosAntes, 'clienteId: reenviar mais vezes não muda o placar');

  // O identificador é que manda: o mesmo clienteId com outro conteúdo também não regista nada
  const outroConteudo = await http('POST', `/api/jogos/${id}/eventos`, { ...corpo, resultado: 'DEFESA', x: 20, y: 60 });
  ok(outroConteudo.status === 200 && outroConteudo.json?.repetido === true && outroConteudo.json.id === primeiro.json.id, 'clienteId: o mesmo identificador com outro conteúdo também é repetido');
  ok((await doCliente(clienteId))[0].resultado === 'GOLO', 'clienteId: o evento original não é alterado pelo reenvio');

  // Outro identificador é outro evento
  const segundoCliente = crypto.randomUUID();
  const segundo = await http('POST', `/api/jogos/${id}/eventos`, { ...remate, clienteId: segundoCliente });
  ok(segundo.status === 201 && segundo.json.id !== primeiro.json.id, 'clienteId: outro identificador = outro evento = 201', descricao(segundo));
  criados.push(segundo.json?.id);

  // Clientes sem identificador (outras versões) continuam a funcionar e cada envio é um evento
  const semA = await http('POST', `/api/jogos/${id}/eventos`, remate);
  const semB = await http('POST', `/api/jogos/${id}/eventos`, remate);
  ok(semA.status === 201 && semB.status === 201 && semA.json.id !== semB.json.id, 'sem clienteId: cada envio regista um evento (como antes)', descricao(semB));
  criados.push(semA.json?.id, semB.json?.id);
  ok((await ultimos()).find((e) => e.id === semA.json.id)?.clienteId == null, 'sem clienteId: o evento fica sem identificador');

  // Identificador inválido
  const zeros = await http('POST', `/api/jogos/${id}/eventos`, { ...remate, clienteId: '00000000-0000-0000-0000-000000000000' });
  ok(zeros.status === 400 && zeros.texto.includes('clienteId'), 'clienteId: o identificador de zeros = 400', descricao(zeros));
  ok((await http('POST', `/api/jogos/${id}/eventos`, { ...remate, clienteId: 'isto-nao-e-um-uuid' })).status === 400, 'clienteId: texto que não é um UUID = 400');
  ok((await http('POST', `/api/jogos/${id}/eventos`, { ...remate, ocorridoEm: 'ontem' })).status === 400, 'ocorridoEm: texto que não é uma data = 400');

  // O relógio do tablet não é de confiança: nunca no futuro, e um evento muito antigo leva a hora do envio
  const noFuturo = await http('POST', `/api/jogos/${id}/eventos`, { ...remate, clienteId: crypto.randomUUID(), ocorridoEm: new Date(Date.now() + 3600 * 1000).toISOString() });
  const muitoAntigo = await http('POST', `/api/jogos/${id}/eventos`, { ...remate, clienteId: crypto.randomUUID(), ocorridoEm: new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString() });
  criados.push(noFuturo.json?.id, muitoAntigo.json?.id);
  const hora = async (eventoId) => new Date((await ultimos()).find((e) => e.id === eventoId)?.criadoEm).getTime();
  ok(Math.abs((await hora(noFuturo.json.id)) - Date.now()) < 10000, 'ocorridoEm: um tablet adiantado não regista eventos no futuro');
  ok(Math.abs((await hora(muitoAntigo.json.id)) - Date.now()) < 10000, 'ocorridoEm: um evento com mais de 12 horas leva a hora do envio');

  // Dois envios ao mesmo tempo do mesmo evento (a lista de jogos e o banco abertos juntos): um só evento
  const simultaneo = { ...remate, clienteId: crypto.randomUUID() };
  const respostas = await Promise.all(Array.from({ length: 4 }, () => http('POST', `/api/jogos/${id}/eventos`, simultaneo)));
  ok(respostas.every((r) => r.status === 201 || r.status === 200), 'clienteId: envios simultâneos do mesmo evento não dão erro', respostas.map((r) => r.status).join(','));
  ok(respostas.filter((r) => r.status === 201).length === 1 && new Set(respostas.map((r) => r.json?.id)).size === 1, 'clienteId: envios simultâneos criam um só evento (um 201, os outros «repetido»)', respostas.map((r) => `${r.status}:${r.json?.id}`).join(' '));
  criados.push(respostas[0].json?.id);
  ok((await doCliente(simultaneo.clienteId)).length === 1, 'clienteId: só existe um evento depois dos envios simultâneos');

  // Sem sessão não se regista nada, com ou sem clienteId
  ok((await http('POST', `/api/jogos/${id}/eventos`, { ...corpo, clienteId: crypto.randomUUID() }, anonima)).status === 401, 'clienteId: sem sessão = 401');

  for (const eventoId of criados.filter(Boolean)) await http('DELETE', `/api/jogos/${id}/eventos/${eventoId}`);
  ok((await ultimos()).every((e) => !criados.includes(e.id)), 'clienteId: eventos de teste apagados');
  await ligacao.stop();
});

function lateralFora(j) { return j.lateralFora; }

// ----------------------------------------------------------------------
// Um jogo está aberto a convidados durante 24 horas: a partir do último evento ou, sem eventos, da hora do jogo.
// O jogo do passo anterior acabou de receber eventos. (Os jogos 1 e 2 dos dados de exemplo são de há 3 dias.)
// No fim os jogos criados aqui ficam escondidos, para os passos de privacidade que se seguem.
await passo('Estatísticas dos jogadores da equipa (uma linha por jogador e jogo)', async () => {
  if (!jogoNovo) return ok(false, 'sem equipas do passo "Equipas e jogadores"');
  const { casaId, foraId, grCasa, lateralCasa, lateralFora } = jogoNovo;   // a equipa da conta (casa), um adversário e os seus jogadores
  const caminho = `/api/equipas/${casaId}/estatisticas`;
  const novo = await http('POST', '/api/jogos', { casaId, foraId, dataHora: '2026-10-03T18:00:00Z' });
  const vazio = await http('POST', '/api/jogos', { casaId, foraId, dataHora: '2026-10-04T18:00:00Z' });   // sem eventos: não conta
  const jogoId = novo.json?.id;
  const evento = (corpo) => http('POST', `/api/jogos/${jogoId}/eventos`, { parte: 1, segundoJogo: 60, ...corpo });
  const remate = (equipaId, jogadorId, resultado, extra = {}) => evento({ tipoEvento: 'REMATE', equipaId, jogadorId, resultado, situacao: 'POSICIONAL', x: 50, y: 25, ...extra });
  const registos = [
    ...['GOLO', 'GOLO', 'FORA'].map((r) => remate(casaId, lateralCasa, r)),
    remate(casaId, lateralCasa, 'GOLO', { situacao: 'SETE_METROS' }),
    evento({ tipoEvento: 'PERDA_BOLA', equipaId: casaId, jogadorId: lateralCasa }),
    ...['DEFESA', 'DEFESA', 'GOLO'].map((r) => remate(foraId, lateralFora, r, { guardaRedesId: grCasa })),
  ];
  const respostas = [];
  for (const r of registos) respostas.push((await r).status);   // um de cada vez, na ordem
  ok(novo.status === 201 && vazio.status === 201 && respostas.every((e) => e === 201), 'estatísticas: jogo com remates, 7 metros, uma perda de bola e remates contra o guarda-redes registados', respostas.join());

  const r = await http('GET', caminho);
  ok(r.status === 200 && r.json?.equipaId === casaId && Array.isArray(r.json?.plantel) && Array.isArray(r.json?.jogos) && Array.isArray(r.json?.linhas),
    'GET /api/equipas/{id}/estatisticas = 200 com plantel, jogos e linhas', descricao(r));
  const jogador = r.json?.plantel?.find((j) => j.id === lateralCasa);
  ok(jogador?.numero === 10 && jogador.nome === 'Tiago Editado' && jogador.posicao === 'LD', 'o plantel traz o número, o nome e a posição', JSON.stringify(jogador));
  const jogo = r.json?.jogos?.find((j) => j.jogoId === jogoId);
  ok(jogo && jogo.golos === 3 && jogo.golosAdversario === 1 && jogo.emCasa === true && jogo.adversarioId === foraId && new Date(jogo.dataHora).toISOString() === '2026-10-03T18:00:00.000Z',
    'o jogo traz o resultado (3–1), o adversário, em casa e a data', JSON.stringify(jogo));
  ok(!r.json?.jogos?.some((j) => j.jogoId === vazio.json?.id), 'um jogo sem eventos não conta');
  ok(!r.json?.jogos?.some((j) => j.jogoId === 2) && !r.json?.linhas?.some((l) => l.jogoId === 2), 'os jogos de outras equipas (o jogo de exemplo) não entram');
  const datas = (r.json?.jogos ?? []).map((j) => Date.parse(j.dataHora));
  ok(datas.every((d, i) => i === 0 || d >= datas[i - 1]), 'os jogos vêm do mais antigo para o mais recente');

  const linhaDe = (id) => r.json?.linhas?.find((l) => l.jogoId === jogoId && l.jogadorId === id);
  const l = linhaDe(lateralCasa);
  ok(l && l.remates === 4 && l.golos === 3 && l.fora === 1 && l.defendidos === 0 && l.seteMetros === 1 && l.golosSeteMetros === 1 && l.perdasBola === 1 && l.defesas === 0,
    'o lateral: 4 remates (3 golos, 1 fora), 1 sete metros marcado e 1 perda de bola', JSON.stringify(l));
  const g = linhaDe(grCasa);
  ok(g && g.defesas === 2 && g.golosSofridos === 1 && g.seteMetrosSofridos === 0 && g.remates === 0, 'o guarda-redes: 2 defesas e 1 golo sofrido (os remates contra ele)', JSON.stringify(g));
  ok(r.json?.linhas?.filter((x) => x.jogoId === jogoId).length === 2, 'só têm linha neste jogo quem jogou (o lateral e o guarda-redes)');
  ok(r.json?.linhas?.every((x) => r.json.plantel.some((j) => j.id === x.jogadorId) && r.json.jogos.some((j) => j.jogoId === x.jogoId)), 'todas as linhas são de jogadores do plantel e de jogos da lista');

  // Convocado sem eventos também entra no jogo
  const convocados = [grCasa, lateralCasa, (r.json.plantel.find((j) => j.id !== grCasa && j.id !== lateralCasa))?.id];
  ok((await http('PUT', `/api/jogos/${jogoId}/convocados`, { jogadorIds: convocados.filter(Boolean) })).status === 204, 'convocar mais um jogador');
  const comConvocado = await http('GET', caminho);
  const convocadoSemEventos = comConvocado.json?.linhas?.find((x) => x.jogoId === jogoId && x.jogadorId === convocados[2]);
  ok(convocadoSemEventos && convocadoSemEventos.remates === 0 && convocadoSemEventos.golos === 0, 'um convocado sem eventos tem uma linha com zeros (jogou o jogo)', JSON.stringify(convocadoSemEventos));
  await http('PUT', `/api/jogos/${jogoId}/convocados`, { jogadorIds: [] });

  // Só uma parte: ?parte=1|2 conta só o que aconteceu nessa parte (golos do jogo e números dos jogadores)
  const segundaParte = await remate(casaId, lateralCasa, 'GOLO', { parte: 2, segundoJogo: 2500 });
  ok(segundaParte.status === 201, 'estatísticas: um golo da casa na 2.ª parte registado', descricao(segundaParte));
  const todo = await http('GET', caminho);
  const parte1 = await http('GET', `${caminho}?parte=1`);
  const parte2 = await http('GET', `${caminho}?parte=2`);
  const deste = (resposta) => resposta.json?.jogos?.find((j) => j.jogoId === jogoId);
  const linhaNeste = (resposta, id) => resposta.json?.linhas?.find((x) => x.jogoId === jogoId && x.jogadorId === id);
  ok(todo.status === 200 && deste(todo)?.golos === 4 && deste(todo)?.golosAdversario === 1 && linhaNeste(todo, lateralCasa)?.remates === 5,
    'sem ?parte: o jogo todo (4–1, o lateral com 5 remates)', JSON.stringify(deste(todo)));
  ok(parte1.status === 200 && deste(parte1)?.golos === 3 && deste(parte1)?.golosAdversario === 1 && linhaNeste(parte1, lateralCasa)?.remates === 4 && linhaNeste(parte1, grCasa)?.defesas === 2,
    '?parte=1: só a 1.ª parte (3–1, o lateral com 4 remates, o guarda-redes com as 2 defesas)', JSON.stringify(deste(parte1)));
  ok(parte2.status === 200 && deste(parte2)?.golos === 1 && deste(parte2)?.golosAdversario === 0 && linhaNeste(parte2, lateralCasa)?.remates === 1 && linhaNeste(parte2, lateralCasa)?.perdasBola === 0 && !linhaNeste(parte2, grCasa),
    '?parte=2: só a 2.ª parte (1–0, o lateral com 1 remate e sem a perda de bola; quem não fez nada nessa parte não tem linha)', JSON.stringify(deste(parte2)));
  ok(parte2.json?.plantel?.length === todo.json?.plantel?.length && parte2.json?.jogos?.every((j) => todo.json.jogos.some((t) => t.jogoId === j.jogoId)),
    '?parte=2: o plantel é o mesmo e os jogos são alguns dos do jogo todo (só os que têm eventos nessa parte)');
  // Um jogo só com a 1.ª parte registada: entra no jogo todo e na 1.ª parte, mas não na 2.ª (não seria um 0–0, seria um jogo sem registo)
  const soPrimeira = await http('POST', '/api/jogos', { casaId, foraId, dataHora: '2026-10-05T18:00:00Z' });
  const idSoPrimeira = soPrimeira.json?.id;
  await http('POST', `/api/jogos/${idSoPrimeira}/eventos`, { tipoEvento: 'REMATE', equipaId: casaId, jogadorId: lateralCasa, resultado: 'GOLO', situacao: 'POSICIONAL', x: 50, y: 25, parte: 1, segundoJogo: 90 });
  const estaEm = async (sufixoPedido) => (await http('GET', `${caminho}${sufixoPedido}`)).json?.jogos?.some((j) => j.jogoId === idSoPrimeira);
  ok(await estaEm('') && await estaEm('?parte=1') && !(await estaEm('?parte=2')), 'um jogo só com a 1.ª parte registada está no jogo todo e na 1.ª parte, mas não na 2.ª');
  ok(!(await http('GET', `${caminho}?parte=2`)).json?.linhas?.some((x) => x.jogoId === idSoPrimeira), 'e também não tem linhas de jogadores na 2.ª parte');
  await http('DELETE', `/api/jogos/${idSoPrimeira}`);
  for (const mau of ['0', '3', '-1', 'x']) {
    const recusa = await http('GET', `${caminho}?parte=${mau}`);
    // um número fora de 1 e 2 leva a explicação; o que nem é número recusa-o o próprio ASP.NET (400 sem corpo)
    ok(recusa.status === 400 && (mau === 'x' || /parte/.test(recusa.json?.erro ?? '')), `?parte=${mau} = 400`, descricao(recusa));
  }
  ok((await http('GET', `/api/equipas/99999/estatisticas?parte=1`)).status === 404 && (await http('GET', `${caminho}?parte=1`, undefined, segunda)).status === 404 && (await http('GET', `${caminho}?parte=1`, undefined, anonima)).status === 401,
    '?parte=1 respeita o dono: equipa que não existe 404, outra conta 404, sem sessão 401');
  ok((await http('DELETE', `/api/jogos/${jogoId}/eventos/${segundaParte.json?.id}`)).status === 204, 'e o golo da 2.ª parte apaga-se (os passos seguintes ficam como estavam)');

  // Só a dona da equipa lê: outra conta, sem sessão e uma equipa que não existe
  ok((await http('GET', caminho, undefined, segunda)).status === 404, 'outra conta não lê as estatísticas da equipa (404)');
  ok((await http('GET', caminho, undefined, anonima)).status === 401, 'sem sessão = 401');
  ok((await http('GET', '/api/equipas/99999/estatisticas')).status === 404, 'equipa que não existe = 404');
  const propriaSegunda = (await http('GET', '/api/equipas', undefined, segunda)).json?.find((e) => e.propria)?.id;
  const daSegunda = await http('GET', `/api/equipas/${propriaSegunda}/estatisticas`, undefined, segunda);
  ok(daSegunda.status === 200 && daSegunda.json?.jogos?.length === 0 && daSegunda.json?.linhas?.length === 0 && daSegunda.json?.plantel?.length === 0, 'a equipa da segunda conta (sem jogos nem jogadores) = 200 com listas vazias', descricao(daSegunda));
  ok((await http('GET', `/api/equipas/${propriaSegunda}/estatisticas`)).status === 404, 'e a primeira conta não a lê (404)');
});

// ----------------------------------------------------------------------
await passo('Relatório do adversário (GET /api/equipas/{id}/adversario)', async () => {
  if (!jogoNovo) return ok(false, 'sem equipas do passo "Equipas e jogadores"');
  const { casaId, foraId, grCasa, lateralCasa, grFora, lateralFora } = jogoNovo;   // a equipa da conta (casa), um adversário (fora) e os seus jogadores
  const caminho = `/api/equipas/${foraId}/adversario`;
  const antes = await http('GET', caminho);
  ok(antes.status === 200 && antes.json?.equipaId === foraId && typeof antes.json?.nome === 'string' && antes.json.nome.length > 0
    && ['jogadores', 'jogos', 'remates', 'outrosEventos'].every((c) => Array.isArray(antes.json?.[c])), 'GET /api/equipas/{id}/adversario = 200 com nome, jogadores, jogos, remates e outrosEventos', descricao(antes));

  // Um jogo novo (o adversário fora) e um jogo sem eventos (não conta)
  const novo = await http('POST', '/api/jogos', { casaId, foraId, dataHora: '2026-10-07T18:00:00Z' });
  const vazio = await http('POST', '/api/jogos', { casaId, foraId, dataHora: '2026-10-08T18:00:00Z' });
  const jogoId = novo.json?.id;
  const evento = (corpo) => http('POST', `/api/jogos/${jogoId}/eventos`, { parte: 1, segundoJogo: 60, ...corpo });
  const remate = (equipaId, jogadorId, resultado, extra = {}) => evento({ tipoEvento: 'REMATE', equipaId, jogadorId, resultado, situacao: 'POSICIONAL', x: 50, y: 25, ...extra });
  const registos = [
    // o adversário rematou: um golo posicional contra a 5:1 pelo lateral esquerdo, um 7 metros e um remate falhado em contra-ataque
    remate(foraId, lateralFora, 'GOLO', { x: 20, y: 30, sistemaDefensivo: '5_1', guardaRedesId: grCasa, balizaX: 15, balizaY: 15 }),
    remate(foraId, lateralFora, 'GOLO', { situacao: 'SETE_METROS', guardaRedesId: grCasa, balizaX: 85, balizaY: 85 }),
    remate(foraId, lateralFora, 'FORA', { situacao: 'CONTRA_ATAQUE' }),
    // os remates da equipa da conta ao guarda-redes do adversário: uma defesa e um golo (contra a 6:0)
    remate(casaId, lateralCasa, 'DEFESA', { guardaRedesId: grFora, balizaX: 50, balizaY: 50 }),
    remate(casaId, lateralCasa, 'GOLO', { sistemaDefensivo: '6_0', guardaRedesId: grFora, balizaX: 90, balizaY: 10 }),
    // outros eventos: uma perda de bola do adversário, uma exclusão da equipa da conta e um aviso de 7×6 (este não conta)
    evento({ tipoEvento: 'PERDA_BOLA', equipaId: foraId, jogadorId: lateralFora }),
    evento({ tipoEvento: 'DOIS_MINUTOS', equipaId: casaId, jogadorId: lateralCasa }),
    evento({ tipoEvento: 'SETE_SEIS_INICIO', equipaId: foraId }),
  ];
  const respostas = [];
  for (const r of registos) respostas.push((await r).status);   // um de cada vez, na ordem
  ok(novo.status === 201 && vazio.status === 201 && respostas.every((e) => e === 201), 'adversário: jogo com remates dos dois lados, perda de bola, exclusão e aviso 7×6 registados', respostas.join());

  const r = await http('GET', caminho);
  const jogo = r.json?.jogos?.find((j) => j.jogoId === jogoId);
  ok(r.status === 200 && jogo && jogo.golos === 2 && jogo.golosAdversario === 1 && jogo.emCasa === false && jogo.adversarioId === casaId && new Date(jogo.dataHora).toISOString() === '2026-10-07T18:00:00.000Z',
    'o jogo traz o resultado visto do adversário (2–1, fora, contra a equipa da conta)', JSON.stringify(jogo));
  ok(!r.json?.jogos?.some((j) => j.jogoId === vazio.json?.id) && r.json.jogos.length === antes.json.jogos.length + 1, 'um jogo sem eventos não conta');
  ok(r.json?.jogos?.every((j) => j.adversarioId !== foraId) && r.json.jogadores.every((j) => j.equipaId === foraId) && r.json.jogadores.some((j) => j.id === lateralFora && j.id !== lateralCasa), 'os jogos são da equipa e os jogadores são só os dela (o plantel do adversário)');

  const doJogo = (r.json?.remates ?? []).filter((x) => x.jogoId === jogoId);
  ok(doJogo.length === 5 && doJogo.filter((x) => x.equipaId === foraId).length === 3 && doJogo.filter((x) => x.equipaId === casaId).length === 2,
    'os remates do jogo são os dos dois lados (3 do adversário e 2 da equipa da conta)', JSON.stringify(doJogo.map((x) => [x.equipaId, x.resultado])));
  const golo = doJogo.find((x) => x.equipaId === foraId && x.situacao === 'POSICIONAL');
  ok(golo && golo.resultado === 'GOLO' && golo.jogadorId === lateralFora && typeof golo.jogadorNumero === 'number' && golo.guardaRedesId === grCasa && golo.parte === 1
    && golo.corredor === 'LATERAL_ESQ' && typeof golo.distancia === 'string' && golo.balizaX === 15 && golo.balizaY === 15 && golo.balizaZona === 'ALTO_ESQ' && golo.sistemaDefensivo === '5_1',
    'cada remate traz o jogador, o guarda-redes, a parte, o corredor, a distância, o local na baliza e a defesa', JSON.stringify(golo));
  const sete = doJogo.find((x) => x.situacao === 'SETE_METROS');
  ok(sete && sete.balizaZona === 'BAIXO_DIR' && sete.sistemaDefensivo == null, 'o 7 metros traz o local na baliza e não tem defesa');
  const defendido = doJogo.find((x) => x.equipaId === casaId && x.resultado === 'DEFESA');
  ok(defendido && defendido.guardaRedesId === grFora && defendido.balizaZona === 'MEIO_CENTRO', 'o remate da equipa da conta traz o guarda-redes do adversário que defendeu');
  ok(!r.json?.remates?.some((x) => x.jogoId === vazio.json?.id), 'o jogo sem eventos não tem remates');

  const outros = (r.json?.outrosEventos ?? []).filter((o) => o.jogoId === jogoId);
  ok(outros.length === 2 && outros.some((o) => o.equipaId === foraId && o.tipo === 'PERDA_BOLA' && o.total === 1) && outros.some((o) => o.equipaId === casaId && o.tipo === 'DOIS_MINUTOS' && o.total === 1),
    'os outros eventos vêm por jogo, equipa e tipo (a perda de bola e a exclusão)', JSON.stringify(outros));
  ok(!(r.json?.outrosEventos ?? []).some((o) => /SETE_SEIS/.test(o.tipo)), 'o início e o fim do 7×6 não entram nos outros eventos');
  ok(r.json?.remates?.every((x) => r.json.jogos.some((j) => j.jogoId === x.jogoId)), 'todos os remates são de jogos da lista');

  // O relatório lê-se também pela equipa da conta e por uma equipa sem jogos
  const daConta = await http('GET', `/api/equipas/${casaId}/adversario`);
  ok(daConta.status === 200 && daConta.json?.jogos?.some((j) => j.jogoId === jogoId && j.emCasa === true && j.golos === 1 && j.golosAdversario === 2), 'a equipa da conta também tem relatório (vê o mesmo jogo do outro lado: 1–2, em casa)', descricao(daConta));

  // Só a dona da equipa lê
  ok((await http('GET', caminho, undefined, segunda)).status === 404, 'outra conta não lê o relatório da equipa (404)');
  ok((await http('GET', caminho, undefined, anonima)).status === 401, 'sem sessão = 401');
  ok((await http('GET', '/api/equipas/99999/adversario')).status === 404, 'equipa que não existe = 404');
  const propriaSegunda = (await http('GET', '/api/equipas', undefined, segunda)).json?.find((e) => e.propria)?.id;
  const daSegunda = await http('GET', `/api/equipas/${propriaSegunda}/adversario`, undefined, segunda);
  ok(daSegunda.status === 200 && daSegunda.json?.jogos?.length === 0 && daSegunda.json?.remates?.length === 0 && daSegunda.json?.outrosEventos?.length === 0 && daSegunda.json?.jogadores?.length === 0,
    'uma equipa sem jogos nem jogadores = 200 com listas vazias', descricao(daSegunda));
  ok((await http('GET', `/api/equipas/${propriaSegunda}/adversario`)).status === 404, 'e a primeira conta não a lê (404)');

  // Os dados que a página usa são os mesmos do jogo: arrumar para os passos seguintes ficarem como estavam
  ok((await http('DELETE', `/api/jogos/${jogoId}`)).status === 204 && (await http('DELETE', `/api/jogos/${vazio.json?.id}`)).status === 204, 'o jogo de teste apaga-se');
  const depois = await http('GET', caminho);
  ok(depois.json?.jogos?.length === antes.json?.jogos?.length && depois.json?.remates?.length === antes.json?.remates?.length, 'depois de apagar o jogo, o relatório volta ao que era');
});

// ----------------------------------------------------------------------
await passo('Corrigir, terminar e apagar um jogo', async () => {
  if (!jogoNovo) return ok(false, 'sem equipas do passo "Equipas e jogadores"');
  const { casaId, foraId, lateralCasa, grFora } = jogoNovo;
  const criado = await http('POST', '/api/jogos', { casaId, foraId, local: 'Pavilhão 1', dataHora: '2026-10-20T18:00:00Z' });
  const id = criado.json?.id;
  const caminho = `/api/jogos/${id}`;
  const ver = async () => (await http('GET', caminho)).json;
  const propriaSegunda = (await http('GET', '/api/equipas', undefined, segunda)).json?.find((e) => e.propria)?.id;
  ok(criado.status === 201 && (await ver())?.terminadoEm === null, 'jogo novo: ainda não está terminado', descricao(criado));

  // Corrigir: data, local, e trocar a casa com a de fora
  const igual = { casaId, foraId, local: ' Pavilhão 2 ', dataHora: '2026-10-21T19:30:00+01:00' };
  ok((await http('PUT', caminho, igual)).status === 204, 'PUT jogo (data e local) = 204');
  let jogo = await ver();
  ok(jogo?.local === 'Pavilhão 2' && new Date(jogo.dataHora).toISOString() === '2026-10-21T18:30:00.000Z', 'o local sai sem espaços e a data converte-se para UTC', JSON.stringify(jogo));
  ok((await http('PUT', caminho, { casaId, foraId, local: null, dataHora: null })).status === 204, 'PUT sem data nem local = 204');
  jogo = await ver();
  ok(jogo?.local === null && new Date(jogo.dataHora).toISOString() === '2026-10-21T18:30:00.000Z', 'sem local fica sem local; sem data fica a que estava', JSON.stringify(jogo));
  ok((await http('PUT', caminho, { casaId: foraId, foraId: casaId })).status === 204 && (await ver())?.casaId === foraId, 'trocar a casa com a de fora = 204');
  ok((await http('PUT', caminho, { casaId, foraId: casaId })).status === 400, 'a mesma equipa nos dois lados = 400');
  ok((await http('PUT', caminho, { casaId, foraId, local: 'x'.repeat(121) })).status === 400, 'local gigante = 400');
  ok((await http('PUT', caminho, { casaId, foraId: 99999 })).status === 400, 'equipa que não existe = 400');
  ok((await http('PUT', caminho, { casaId, foraId: propriaSegunda })).status === 400, 'equipa de outra conta = 400');
  ok((await http('PUT', '/api/jogos/99999', igual)).status === 404, 'corrigir um jogo que não existe = 404');
  ok((await http('PUT', caminho, igual, segunda)).status === 404, 'outra conta não corrige o jogo (404)');

  // Mudar de adversário: só sem eventos (e leva a convocatória do que saiu)
  const outra = (await http('POST', '/api/equipas', { nome: `Teste C ${sufixo}` })).json?.id;
  const jogadorC = (await http('POST', `/api/equipas/${outra}/jogadores`, { numero: 5, nome: 'C Cinco', posicao: 'PV' })).json?.id;
  ok((await http('PUT', `${caminho}/convocados`, { jogadorIds: [lateralCasa, grFora] })).status === 204, 'convocar um jogador de cada equipa');
  ok((await http('PUT', caminho, { casaId, foraId: outra })).status === 204 && (await ver())?.foraId === outra, 'sem eventos muda-se de adversário = 204');
  ok(JSON.stringify((await http('GET', `${caminho}/convocados`)).json?.jogadorIds) === JSON.stringify([lateralCasa]), 'e saem da convocatória os jogadores do adversário que saiu');
  ok((await http('POST', `${caminho}/eventos`, { tipoEvento: 'REMATE', equipaId: casaId, jogadorId: lateralCasa, resultado: 'GOLO', situacao: 'POSICIONAL', x: 50, y: 25, parte: 1, segundoJogo: 30 })).status === 201, 'um golo registado');
  const mudar = await http('PUT', caminho, { casaId, foraId });
  ok(mudar.status === 409 && /eventos/.test(mudar.texto) && (await ver())?.foraId === outra, 'com eventos não se muda de adversário (409, nada muda)', descricao(mudar));
  ok((await http('PUT', caminho, { casaId: outra, foraId: casaId })).status === 204, 'com eventos dá para trocar a casa com a de fora');
  ok((await http('GET', '/api/jogos')).json?.find((j) => j.id === id)?.golosFora === 1, 'e o golo continua a ser da mesma equipa (agora a de fora)');

  // Terminar e reabrir
  ok((await http('PUT', `${caminho}/terminado`, {})).status === 400, 'terminado é obrigatório = 400');
  ok((await http('PUT', '/api/jogos/99999/terminado', { terminado: true })).status === 404, 'terminar um jogo que não existe = 404');
  ok((await http('PUT', `${caminho}/terminado`, { terminado: true }, segunda)).status === 404, 'outra conta não termina o jogo (404)');
  ok((await http('PUT', `${caminho}/terminado`, { terminado: true })).status === 204, 'PUT terminado = 204');
  const fim = (await ver())?.terminadoEm;
  ok(fim && Math.abs(Date.now() - Date.parse(fim)) < 5 * 60 * 1000, 'o detalhe do jogo diz quando terminou', String(fim));
  ok((await http('GET', '/api/jogos')).json?.find((j) => j.id === id)?.terminadoEm === fim, 'a lista de jogos também');
  ok((await http('GET', `${caminho}/estatisticas`)).json?.terminadoEm === fim, 'e o estado que o dashboard recebe');
  ok((await http('PUT', `${caminho}/terminado`, { terminado: true })).status === 204 && (await ver())?.terminadoEm === fim, 'terminar outra vez não muda a hora do fim');
  ok((await http('PUT', `${caminho}/terminado`, { terminado: false })).status === 204 && (await ver())?.terminadoEm === null && (await http('GET', `${caminho}/estatisticas`)).json?.terminadoEm === null, 'reabrir = 204 e o jogo deixa de estar terminado');

  // Apagar: leva os eventos e a convocatória
  ok((await http('DELETE', caminho, undefined, segunda)).status === 404 && (await ver())?.id === id, 'outra conta não apaga o jogo (404)');
  ok((await http('DELETE', caminho)).status === 204, 'DELETE jogo = 204');
  ok((await http('GET', caminho)).status === 404 && (await http('GET', `${caminho}/estatisticas`)).status === 404, 'o jogo apagado já não existe');
  ok(!(await http('GET', '/api/jogos')).json?.some((j) => j.id === id), 'e sai da lista de jogos');
  ok((await http('DELETE', caminho)).status === 404, 'apagar outra vez = 404');
  ok((await http('GET', '/api/jogos')).json?.some((j) => j.id === 2), 'os outros jogos ficam como estavam');
  ok((await http('GET', `/api/equipas/${outra}/jogadores`)).json?.some((j) => j.id === jogadorC), 'e as equipas e os jogadores também (só o jogo se apaga)');
});

// ----------------------------------------------------------------------
await passo('Corrigir eventos: ver todos, corrigir e apagar', async () => {
  if (!jogoNovo) return ok(false, 'sem equipas do passo "Equipas e jogadores"');
  const { casaId, foraId, grCasa, lateralCasa, grFora, lateralFora } = jogoNovo;
  const id = (await http('POST', '/api/jogos', { casaId, foraId })).json?.id;
  const eventos = `/api/jogos/${id}/eventos`;
  const remate = { tipoEvento: 'REMATE', equipaId: casaId, jogadorId: lateralCasa, guardaRedesId: grFora, resultado: 'FORA', situacao: 'POSICIONAL', x: 50, y: 40, parte: 1, segundoJogo: 120 };
  const doisMin = { tipoEvento: 'DOIS_MINUTOS', equipaId: foraId, jogadorId: lateralFora, parte: 2, segundoJogo: 2100 };
  const idRemate = (await http('POST', eventos, { ...remate, clienteId: crypto.randomUUID() })).json?.id;
  const idDois = (await http('POST', eventos, doisMin)).json?.id;
  const verTodos = async (sessao = principal) => (await http('GET', eventos, undefined, sessao)).json;
  const evento = async (eventoId) => (await verTodos()).find((e) => e.id === eventoId);
  const golos = async (equipaId) => (await http('GET', `/api/jogos/${id}/estatisticas`)).json?.equipas?.find((e) => e.equipaId === equipaId)?.golos;

  // Listar: tudo o que é preciso para corrigir, pela ordem do jogo
  const todos = await verTodos();
  ok(Array.isArray(todos) && todos.map((e) => e.id).join() === [idRemate, idDois].join(), 'GET eventos: todos os eventos do jogo, por parte e minuto', JSON.stringify(todos)?.slice(0, 200));
  const r = todos?.[0];
  ok(r?.tipoEvento === 'REMATE' && r.eRemate === true && r.equipaId === casaId && r.jogadorId === lateralCasa && r.jogadorNumero > 0 && !!r.jogadorNome
    && r.guardaRedesId === grFora && r.guardaRedesNumero > 0 && r.resultado === 'FORA' && r.situacao === 'POSICIONAL' && Number(r.x) === 50 && Number(r.y) === 40 && r.parte === 1 && r.segundoJogo === 120,
  'cada remate traz o jogador, o guarda-redes, o resultado, a situação, o sítio, a parte e o segundo', JSON.stringify(r));
  const d = todos?.[1];
  ok(d?.tipoEvento === 'DOIS_MINUTOS' && d.eRemate === false && d.tipoNome === '2 minutos' && d.resultado === null && d.x === null && d.guardaRedesId === null, 'e os outros eventos vêm sem remate', JSON.stringify(d));
  ok((await http('GET', '/api/jogos/99999/eventos')).status === 404, 'GET eventos de um jogo que não existe = 404');
  ok((await http('GET', eventos, undefined, segunda)).status === 404, 'outra conta não vê a lista de eventos (404)');
  ok((await http('GET', eventos, undefined, anonima)).status === 401, 'sem conta: ver a lista de eventos = 401');

  // Corrigir: o remate fora passa a golo de outro jogador, com local na baliza
  const golo = { ...remate, resultado: 'GOLO', jogadorId: lateralCasa, x: 40.5, y: 22, balizaX: 80, balizaY: 15, segundoJogo: 185, sistemaDefensivo: '6_0' };
  ok((await golos(casaId)) === 0, 'antes da correção a casa não tem golos');
  const certo = await http('PUT', `${eventos}/${idRemate}`, golo);
  ok(certo.status === 204, 'PUT evento = 204', descricao(certo));
  let e = await evento(idRemate);
  ok(e?.resultado === 'GOLO' && Number(e.x) === 40.5 && Number(e.y) === 22 && Number(e.balizaX) === 80 && e.balizaZona === 'ALTO_DIR' && e.sistemaDefensivo === '6_0' && e.segundoJogo === 185 && e.id === idRemate,
    'o remate ficou golo, com outro sítio, local na baliza, defesa do adversário e minuto', JSON.stringify(e));
  ok((await golos(casaId)) === 1, 'e as estatísticas contam o golo corrigido');
  ok((await verTodos()).length === 2, 'corrigir não cria outro evento');

  // Voltar a pôr sem local na baliza, noutra parte, noutra situação
  ok((await http('PUT', `${eventos}/${idRemate}`, { ...remate, resultado: 'POSTE', situacao: 'CONTRA_ATAQUE', parte: 2 })).status === 204, 'mudar para poste, contra-ataque e 2.ª parte = 204');
  e = await evento(idRemate);
  ok(e?.resultado === 'POSTE' && e.balizaX === null && e.balizaZona === null && e.situacao === 'CONTRA_ATAQUE' && e.sistemaDefensivo === null && e.parte === 2, 'e o local na baliza e a defesa do adversário deixam de existir', JSON.stringify(e));
  ok((await golos(casaId)) === 0, 'o golo deixa de contar');

  // Mudar de equipa e de tipo num evento que não é remate
  const outro = { tipoEvento: 'FALTA_OFENSIVA', equipaId: casaId, jogadorId: lateralCasa, parte: 2, segundoJogo: 2200 };
  ok((await http('PUT', `${eventos}/${idDois}`, outro)).status === 204, 'passar um 2 minutos à outra equipa e a falta ofensiva = 204');
  e = await evento(idDois);
  ok(e?.tipoEvento === 'FALTA_OFENSIVA' && e.equipaId === casaId && e.jogadorId === lateralCasa && e.segundoJogo === 2200, 'o evento mudou de tipo, de equipa e de jogador', JSON.stringify(e));
  ok((await http('PUT', `${eventos}/${idDois}`, { ...outro, jogadorId: null })).status === 204 && (await evento(idDois))?.jogadorId === null, 'um evento da equipa fica sem jogador');

  // O que a API recusa (e nada muda)
  const antes = JSON.stringify(await verTodos());
  const recusa = async (corpo, status, texto, nome) => {
    const resp = await http('PUT', `${eventos}/${idRemate}`, corpo);
    ok(resp.status === status && (texto ? texto.test(resp.texto) : true), `${nome} = ${status}`, descricao(resp));
  };
  await recusa({ ...remate, equipaId: 99999 }, 400, /equipaId/, 'equipa que não joga o jogo');
  await recusa({ ...remate, tipoEvento: 'NAO_EXISTE' }, 400, /não existe/, 'tipo que não existe');
  await recusa({ ...remate, jogadorId: null }, 400, /jogadorId/, 'remate sem jogador');
  await recusa({ ...remate, jogadorId: lateralFora }, 400, /não pertence à equipa/, 'jogador da outra equipa');
  await recusa({ ...remate, guardaRedesId: grCasa }, 400, /guarda-redes/, 'guarda-redes da própria equipa');
  await recusa({ ...remate, guardaRedesId: lateralFora }, 400, /guarda-redes/, 'guarda-redes que não é guarda-redes');
  await recusa({ ...remate, x: null }, 400, /x e y/, 'remate sem sítio');
  await recusa({ ...remate, resultado: 'FORA', balizaX: 10, balizaY: 10 }, 400, /baliza/, 'local na baliza num remate fora');
  await recusa({ ...remate, situacao: 'SETE_METROS', sistemaDefensivo: '6_0' }, 400, /sistema defensivo/, 'defesa do adversário num 7 metros');
  await recusa({ ...remate, parte: 3 }, 400, /parte/, 'parte 3');
  await recusa({ ...remate, segundoJogo: 7201 }, 400, /segundoJogo/, 'minuto acima do limite');
  await recusa({ tipoEvento: 'PERDA_BOLA', equipaId: casaId, jogadorId: lateralCasa, resultado: 'GOLO', parte: 1, segundoJogo: 1 }, 400, /não são remates/, 'resultado num evento que não é remate');
  await recusa({ tipoEvento: 'VERMELHO', equipaId: casaId, jogadorId: null, parte: 1, segundoJogo: 1 }, 400, /vermelho/, 'vermelho sem jogador');
  ok(JSON.stringify(await verTodos()) === antes, 'e depois de tudo isto nenhum evento mudou');
  ok((await http('PUT', `${eventos}/99999999`, remate)).status === 404, 'corrigir um evento que não existe = 404');
  ok((await http('PUT', `/api/jogos/99999/eventos/${idRemate}`, remate)).status === 404, 'corrigir um evento de um jogo que não existe = 404');
  ok((await http('PUT', `${eventos}/${idRemate}`, remate, segunda)).status === 404, 'outra conta não corrige eventos (404)');
  ok((await http('PUT', `/api/jogos/2/eventos/${idRemate}`, { tipoEvento: 'REMATE', equipaId: 1, jogadorId: 4, resultado: 'GOLO', situacao: 'POSICIONAL', x: 50, y: 25, parte: 1, segundoJogo: 5 })).status === 404, 'um evento só se corrige dentro do seu jogo (404)');
  ok((await http('PUT', `${eventos}/${idRemate}`, remate, anonima)).status === 401, 'sem conta: corrigir um evento = 401');
  ok((await http('PUT', `${eventos}/${idRemate}?c=x`, remate, anonima)).status === 401, 'nem com um código de partilha (401)');

  // Quem está a ver o dashboard recebe os números corrigidos
  const dono = ligarHub(principal);
  const recebidos = [];
  dono.on('EstatisticasAtualizadas', (estado) => recebidos.push(estado));
  await dono.start();
  await dono.invoke('EntrarNoJogo', id, null);
  const antesDoHub = recebidos.length;
  ok((await http('PUT', `${eventos}/${idRemate}`, { ...remate, resultado: 'GOLO' })).status === 204, 'corrigir com o dashboard aberto');
  ok(await ate(() => recebidos.length > antesDoHub), 'o dashboard recebe a atualização em direto');
  ok(recebidos.at(-1)?.equipas?.find((q) => q.equipaId === casaId)?.golos === 1, 'e o estado recebido já tem o golo corrigido');
  await dono.stop();

  // Apagar continua a funcionar e a lista acompanha
  ok((await http('DELETE', `${eventos}/${idDois}`)).status === 204 && (await verTodos()).length === 1, 'apagar um evento tira-o da lista');
  ok((await http('DELETE', `${eventos}/${idDois}`)).status === 404, 'apagar outra vez = 404');
  ok((await http('DELETE', `/api/jogos/${id}`)).status === 204, 'o jogo de teste apaga-se com o que sobrou');
});

// ----------------------------------------------------------------------
await passo('Jogos das últimas 24 horas: a área de convidado vê-os sem link', async () => {
  if (!jogoNovo?.id) return ok(false, 'sem jogo do passo anterior');
  const { id, casaId, foraId } = jogoNovo;
  const doDono = (await http('GET', '/api/jogos')).json ?? [];
  const codigoNovo = doDono.find((j) => j.id === id)?.codigo;
  ok(doDono.length > 0 && doDono.every((j) => j.visivelConvidados === true), 'por omissão todos os jogos aparecem na área de convidado (visivelConvidados = true)');

  // A lista é aberta e não se guarda em cache
  const lista = await http('GET', '/api/convidado/jogos-em-direto', undefined, anonima);
  ok(lista.status === 200 && Array.isArray(lista.json) && /no-store/.test(lista.cabecalhos.get('cache-control') ?? ''), 'a lista de jogos da área de convidado abre-se sem sessão e não se guarda em cache', descricao(lista));
  const meu = lista.json?.find((j) => j.id === id);
  ok(!!meu, 'o jogo que acabou de receber eventos aparece em direto');
  const est = (await http('GET', `/api/jogos/${id}/estatisticas`)).json;
  ok(meu?.golosCasa === est?.equipas?.find((e) => e.equipaId === casaId)?.golos && meu?.golosFora === est?.equipas?.find((e) => e.equipaId === foraId)?.golos,
    `mostra o resultado (${meu?.golosCasa}–${meu?.golosFora}), igual ao das estatísticas`);
  ok(typeof meu?.casaNome === 'string' && typeof meu?.foraNome === 'string' && !Number.isNaN(Date.parse(meu?.ultimoEvento)), 'com os nomes das equipas e a hora do último evento');
  ok(!!codigoNovo && !lista.texto.includes(codigoNovo) && !lista.json.some((j) => 'codigo' in j), 'sem o código do link de partilha');
  ok(!lista.json?.some((j) => j.id === 1 || j.id === 2), 'os jogos de exemplo (de há 3 dias) não aparecem: passaram as 24 horas');
  ok(JSON.stringify(lista.json) === JSON.stringify((await http('GET', '/api/convidado/jogos-em-direto', undefined, segunda)).json), 'quem tem outra conta vê a mesma lista');

  // Quem o abre pela lista (sem código) pode ver tudo o que o link deixa ver, mas não recebe o código
  for (const [nome, sessao] of [['sem conta', anonima], ['com outra conta', segunda]]) {
    const detalhe = await http('GET', `/api/jogos/${id}`, undefined, sessao);
    ok(detalhe.status === 200 && detalhe.json?.jogadores?.length > 0 && (detalhe.json.codigo ?? null) === null, `${nome}: GET /api/jogos/{id} = 200, com jogadores e sem o código de partilha`, descricao(detalhe));
    ok((await http('GET', `/api/jogos/${id}/estatisticas`, undefined, sessao)).status === 200, `${nome}: estatísticas em direto = 200`);
    ok((await http('GET', `/api/jogos/${id}/estatisticas/eficacia?equipaId=${casaId}`, undefined, sessao)).status === 200, `${nome}: eficácia com filtros = 200`);
    const excel = await bruto(`/api/jogos/${id}/exportar.xlsx`, sessao);
    ok(excel.status === 200 && (await excel.arrayBuffer()).byteLength > 1000, `${nome}: pode exportar o Excel`, `HTTP ${excel.status}`);
  }
  ok((await http('GET', `/api/jogos/${id}`)).json?.codigo === codigoNovo, 'o dono continua a receber o código de partilha');
  ok((await http('GET', `/api/jogos/${id}?c=${encodeURIComponent(codigoNovo)}`, undefined, anonima)).status === 200, 'e o link com código continua a servir');

  // Só se pode ler: o resto continua a pedir conta, e só o dono mexe na visibilidade
  const remate = { tipoEvento: 'REMATE', equipaId: casaId, jogadorId: jogoNovo.lateralCasa, guardaRedesId: jogoNovo.grFora, resultado: 'GOLO', situacao: 'POSICIONAL', x: 50, y: 25, parte: 1, segundoJogo: 900 };
  ok((await http('POST', `/api/jogos/${id}/eventos`, remate, anonima)).status === 401, 'sem conta: registar eventos = 401');
  ok((await http('POST', `/api/jogos/${id}/eventos`, remate, segunda)).status === 404, 'outra conta: registar eventos = 404');
  ok((await http('GET', `/api/jogos/${id}/convocados`, undefined, anonima)).status === 401, 'sem conta: a convocatória continua fechada (401)');
  ok((await http('PUT', `/api/jogos/${id}/visibilidade`, { visivel: false }, anonima)).status === 401, 'sem conta: esconder o jogo = 401');
  ok((await http('PUT', `/api/jogos/${id}/visibilidade`, { visivel: false }, segunda)).status === 404, 'outra conta: esconder o jogo = 404');
  ok((await http('PUT', '/api/jogos/99999/visibilidade', { visivel: false })).status === 404, 'esconder um jogo que não existe = 404');
  ok((await http('PUT', `/api/jogos/${id}/visibilidade`, {})).status === 400, 'esconder sem dizer se é para mostrar ou esconder = 400');
  ok((await http('PUT', `/api/jogos/${id}/visibilidade`, { visivel: 'sim' })).status === 400, 'esconder com um valor que não é verdadeiro/falso = 400');
  ok((await http('GET', `/api/convidado/jogos-em-direto`, undefined, anonima)).json?.some((j) => j.id === id), 'nada disto o tirou da lista');

  // Tempo real para quem entra sem link
  const visitante = ligarHub(anonima);
  const recebidos = [];
  visitante.on('EstatisticasAtualizadas', (e) => recebidos.push(e));
  await visitante.start();
  const inicial = await visitante.invoke('EntrarNoJogo', id, null);
  ok(inicial?.jogoId === id && inicial.equipas?.length === 2, 'hub: um jogo em direto abre-se sem código', JSON.stringify(inicial)?.slice(0, 100));
  const golo = await http('POST', `/api/jogos/${id}/eventos`, remate);
  ok(golo.status === 201 && await ate(() => recebidos.length >= 1), 'o convidado recebe a atualização em direto, sem código nem conta', descricao(golo));
  await http('DELETE', `/api/jogos/${id}/eventos/${golo.json?.id}`);
  await visitante.stop();

  // O dono esconde o jogo: sai da lista e fecha-se a quem não tem o link
  ok((await http('PUT', `/api/jogos/${id}/visibilidade`, { visivel: false })).status === 204, 'o dono esconde o jogo = 204');
  ok((await http('GET', '/api/jogos')).json?.find((j) => j.id === id)?.visivelConvidados === false, 'a lista do dono mostra-o como escondido');
  ok(!(await http('GET', '/api/convidado/jogos-em-direto', undefined, anonima)).json?.some((j) => j.id === id), 'escondido: já não está na lista de jogos em direto');
  ok((await http('GET', `/api/jogos/${id}/estatisticas`, undefined, anonima)).status === 404, 'escondido: sem código volta a ser 404');
  ok((await http('GET', `/api/jogos/${id}/exportar.xlsx`, undefined, anonima)).status === 404, 'escondido: o Excel sem código = 404');
  const hubFechado = ligarHub(anonima);
  await hubFechado.start();
  ok(await hubRecusa(hubFechado, id, null), 'escondido: o hub recusa quem não traz o código');
  ok((await hubFechado.invoke('EntrarNoJogo', id, codigoNovo))?.jogoId === id, 'escondido: mas quem tem o link continua a entrar');
  await hubFechado.stop();
  ok((await http('GET', `/api/jogos/${id}/estatisticas?c=${encodeURIComponent(codigoNovo)}`, undefined, anonima)).status === 200, 'escondido: o link de partilha continua a funcionar');

  // Mostrar outra vez
  ok((await http('PUT', `/api/jogos/${id}/visibilidade`, { visivel: true })).status === 204, 'o dono volta a mostrá-lo = 204');
  ok((await http('GET', '/api/convidado/jogos-em-direto', undefined, anonima)).json?.some((j) => j.id === id), 'e volta à lista');
  ok((await http('GET', `/api/jogos/${id}/estatisticas`, undefined, anonima)).status === 200, 'e volta a abrir-se sem código');

  // Sem eventos conta a hora do jogo: de 24 horas antes a 24 horas depois está aberto; fora disso só com o link
  const hora = (horas) => new Date(Date.now() + horas * 3600 * 1000).toISOString();
  const criarJogo = async (dataHora) => (await http('POST', '/api/jogos', { casaId, foraId, ...(dataHora ? { dataHora } : {}) })).json?.id;
  const semHora = await criarJogo();          // sem data: usa a hora atual
  const daquiA3h = await criarJogo(hora(3));
  const ha20h = await criarJogo(hora(-20));
  const daquiA2d = await criarJogo(hora(48));
  const ha3d = await criarJogo(hora(-72));
  const aberta = (await http('GET', '/api/convidado/jogos-em-direto', undefined, anonima)).json ?? [];
  const novoNaLista = aberta.find((j) => j.id === semHora);
  ok(!!novoNaLista && novoNaLista.ultimoEvento === null && novoNaLista.golosCasa === 0 && novoNaLista.golosFora === 0,
    'um jogo novo, ainda sem eventos, aparece na lista (ultimoEvento = null, 0–0)', JSON.stringify(novoNaLista));
  ok(aberta.some((j) => j.id === daquiA3h) && aberta.some((j) => j.id === ha20h), 'um jogo que começa daqui a 3 horas e um de há 20 horas também aparecem');
  ok(!aberta.some((j) => j.id === daquiA2d) && !aberta.some((j) => j.id === ha3d), 'um jogo marcado para daqui a 2 dias e um de há 3 dias não aparecem');
  ok(aberta.findIndex((j) => j.id === id) < aberta.findIndex((j) => j.id === semHora), 'os jogos com eventos vêm antes dos que ainda não começaram');
  for (const [nome, jogo, esperado] of [['sem hora marcada', semHora, 200], ['daqui a 3 horas', daquiA3h, 200], ['de há 20 horas', ha20h, 200], ['daqui a 2 dias', daquiA2d, 404], ['de há 3 dias', ha3d, 404]]) {
    const r = await http('GET', `/api/jogos/${jogo}/estatisticas`, undefined, anonima);
    ok(r.status === esperado, `sem eventos, jogo ${nome}: abrir sem código = ${esperado}`, descricao(r));
  }
  ok((await http('GET', `/api/jogos/${semHora}`, undefined, anonima)).json?.codigo == null, 'e o código do link não é revelado');

  // Escondido, sai da lista e fecha-se a quem não tem o link
  for (const jogo of [semHora, daquiA3h, ha20h]) await http('PUT', `/api/jogos/${jogo}/visibilidade`, { visivel: false });
  const depoisDeEsconder = (await http('GET', '/api/convidado/jogos-em-direto', undefined, anonima)).json ?? [];
  ok(![semHora, daquiA3h, ha20h].some((jogo) => depoisDeEsconder.some((j) => j.id === jogo)), 'os jogos sem eventos escondidos pelo dono saem da lista');
  ok((await http('GET', `/api/jogos/${semHora}/estatisticas`, undefined, anonima)).status === 404, 'e já não se abrem sem código (404)');
  // o jogo da primeira parte do teste (criado sem eventos, em 'Novo jogo') também é visível por omissão: esconde-o
  for (const j of (await http('GET', '/api/jogos')).json ?? []) {
    if (j.id > 2 && j.id !== id && j.visivelConvidados) await http('PUT', `/api/jogos/${j.id}/visibilidade`, { visivel: false });
  }

  // Fica escondido para os passos de privacidade que se seguem
  ok((await http('PUT', `/api/jogos/${id}/visibilidade`, { visivel: false })).status === 204, 'o jogo fica escondido para os passos seguintes');
});

// ----------------------------------------------------------------------
await passo('Cada conta só vê e altera o que é seu', async () => {
  if (!jogoNovo?.id) return ok(false, 'sem jogo do passo anterior');
  const dadosJogo2 = (await http('GET', '/api/jogos/2/estatisticas')).json;
  const eventoAlheio = dadosJogo2?.ultimosEventos?.[0]?.id;
  ok(eventoAlheio > 0, 'o jogo 2 tem eventos da conta principal', JSON.stringify(dadosJogo2?.ultimosEventos?.[0]));
  const remate = { tipoEvento: 'REMATE', equipaId: 1, jogadorId: 4, guardaRedesId: null, resultado: 'GOLO', situacao: 'POSICIONAL', x: 50, y: 25, parte: 1, segundoJogo: 10 };
  const nome4 = (await http('GET', '/api/equipas/1/jogadores')).json?.find((j) => j.id === 4)?.nome;

  // Tudo o que é da conta principal "não existe" para a segunda (404, nunca 403: nem se revela que existe)
  const alheios = [
    ['GET', '/api/jogos/2'], ['GET', '/api/jogos/2/estatisticas'], ['GET', '/api/jogos/2/estatisticas/eficacia'],
    ['GET', '/api/jogos/2/estatisticas/guarda-redes'], ['GET', '/api/jogos/2/exportar.xlsx'], ['GET', '/api/jogos/2/convocados'],
    ['PUT', '/api/jogos/2/convocados', { jogadorIds: [] }],
    ['POST', '/api/jogos/2/eventos', remate], ['DELETE', `/api/jogos/2/eventos/${eventoAlheio}`],
    ['GET', '/api/equipas/1/jogadores'], ['POST', '/api/equipas/1/jogadores', { numero: 77, nome: 'Intruso', posicao: 'PV' }],
    ['PUT', '/api/jogadores/4', { numero: 4, nome: 'Alterado', posicao: 'PV' }], ['DELETE', '/api/jogadores/4'],
    ['GET', `/api/jogos/${jogoNovo.id}`],
  ];
  for (const [metodo, caminho, corpo] of alheios) {
    const r = await http(metodo, caminho, corpo, segunda);
    ok(r.status === 404, `conta alheia: ${metodo} ${caminho} = 404`, descricao(r));
  }
  const listas = [(await http('GET', '/api/equipas', undefined, segunda)).json, (await http('GET', '/api/jogos', undefined, segunda)).json];
  ok(listas[0]?.length === 1 && listas[0][0].nome === equipaSegunda && listas[1]?.length === 0, 'conta alheia: a lista de equipas só tem a sua e a de jogos continua vazia');
  const jogoComEquipaAlheia = await http('POST', '/api/jogos', { casaId: 1, foraId: 2 }, segunda);
  ok(jogoComEquipaAlheia.status === 400, 'criar um jogo com equipas de outra conta = 400', descricao(jogoComEquipaAlheia));

  // Nada mudou na conta principal
  const depois = (await http('GET', '/api/jogos/2/estatisticas')).json;
  ok(depois?.remates?.length === 33 && depois.ultimosEventos.some((e) => e.id === eventoAlheio), 'os pedidos da conta alheia não apagaram nem criaram eventos no jogo 2');
  ok((await http('GET', '/api/jogos/2/convocados')).json?.jogadorIds?.length === 16, 'nem alteraram a convocatória do jogo 2');
  ok((await http('GET', '/api/equipas/1/jogadores')).json?.find((j) => j.id === 4)?.nome === nome4, 'nem o plantel da equipa 1');

  // O mesmo nome de equipa pode existir em contas diferentes; dentro da mesma conta não
  const a = await http('POST', '/api/equipas', { nome: 'Águias do Norte' }, segunda);   // adversária da segunda conta
  ok(a.status === 201, 'a segunda conta pode ter uma equipa com o mesmo nome da primeira', descricao(a));
  ok((await http('POST', '/api/equipas', { nome: 'Águias do Norte' }, segunda)).status === 409, 'mas não duas com o mesmo nome na mesma conta');
  const b = await http('POST', '/api/equipas', { nome: `Equipa B ${sufixo}` }, segunda);
  const meuJogo = await http('POST', '/api/jogos', { casaId: a.json?.id, foraId: b.json?.id }, segunda);
  ok(meuJogo.status === 201, 'a segunda conta cria o seu jogo', descricao(meuJogo));
  // um jogo novo está aberto a convidados durante 24 horas (por omissão): esconde-o para testar o isolamento entre contas
  ok((await http('PUT', `/api/jogos/${meuJogo.json?.id}/visibilidade`, { visivel: false }, segunda)).status === 204, 'a segunda conta esconde o jogo da área de convidado');
  ok((await http('POST', '/api/jogos', { casaId: a.json?.id, foraId: 1 }, principal)).status === 400, 'a conta principal não consegue juntar uma equipa da segunda a um jogo seu');
  ok((await http('GET', `/api/jogos/${meuJogo.json?.id}`, undefined, principal)).status === 404, 'o jogo da segunda conta "não existe" para a principal');
  ok((await http('GET', '/api/jogos', undefined, principal)).json?.every((j) => j.id !== meuJogo.json?.id), 'e não aparece na lista da principal');
  ok((await http('GET', '/api/jogos', undefined, segunda)).json?.length === 1, 'a lista da segunda conta tem só o seu jogo');

  // Tempo real: o hub aplica as mesmas regras
  const hubSegunda = ligarHub(segunda);
  await hubSegunda.start();
  ok(await hubRecusa(hubSegunda, 2, null), 'hub: a conta alheia não entra no jogo 2');
  const proprio = await hubSegunda.invoke('EntrarNoJogo', meuJogo.json?.id, null);
  ok(proprio?.jogoId === meuJogo.json?.id, 'hub: a segunda conta entra no seu próprio jogo');
  await hubSegunda.stop();
  const hubAnonimo = ligarHub(anonima);
  await hubAnonimo.start();
  ok(await hubRecusa(hubAnonimo, 2, null), 'hub: sem sessão nem código não entra');
  ok(await hubRecusa(hubAnonimo, meuJogo.json?.id, null), 'hub: sem sessão nem código não entra (jogo da segunda conta)');
  await hubAnonimo.stop();
});

// ----------------------------------------------------------------------
// Escudos: cada equipa pode ter um (PNG, JPEG ou WebP, até 200 KB). Só o dono o muda; qualquer pessoa o vê.
const PNG_MINIMO = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
// Imagens de 1x1 pixel verdadeiras (completas do princípio ao fim): a API confere a estrutura do ficheiro inteiro, não só o início
const JPEG_MINIMO = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDCooorzj7E/9k=', 'base64');
const WEBP_MINIMO = Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAdQjyLXo/+BiOh/AAA=', 'base64');

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const b of bytes) {
    crc ^= b;
    for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** O PNG mínimo com um bloco extra (privado, ignorado pelos leitores) antes do IEND, para ter o tamanho que se quer. */
function pngComEnchimento(bytesDeEnchimento) {
  const nome = Buffer.from('prVt');
  const dados = Buffer.alloc(bytesDeEnchimento);
  const tamanho = Buffer.alloc(4); tamanho.writeUInt32BE(bytesDeEnchimento);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([nome, dados])));
  return Buffer.concat([PNG_MINIMO.subarray(0, PNG_MINIMO.length - 12), tamanho, nome, dados, crc, PNG_MINIMO.subarray(PNG_MINIMO.length - 12)]);
}

/** Envia os bytes de uma imagem (não JSON) como corpo do pedido. */
async function enviarImagem(metodo, caminho, bytes, sessao = principal, tipo = 'image/png') {
  const cabecalhos = { 'Content-Type': tipo };
  if (sessao.cookie) cabecalhos.Cookie = sessao.cookie;
  const resposta = await fetch(API + caminho, { method: metodo, headers: cabecalhos, body: bytes });
  const texto = await resposta.text();
  let json = null;
  try { json = texto ? JSON.parse(texto) : null; } catch { /* sem JSON */ }
  return { status: resposta.status, json, texto };
}

await passo('Escudos das equipas', async () => {
  const principalEq = (await http('GET', '/api/equipas')).json?.find((e) => e.propria);
  const adversaria = (await http('GET', '/api/equipas')).json?.find((e) => !e.propria);
  ok(principalEq && adversaria && principalEq.escudo == null && adversaria.escudo == null, 'escudos: as equipas começam sem escudo (escudo = null)', JSON.stringify(principalEq));
  const caminho = `/api/equipas/${principalEq.id}/escudo`;

  // sem escudo
  const sem = await fetch(API + caminho);
  ok(sem.status === 404, 'escudos: sem escudo, GET = 404');
  ok((await fetch(API + '/api/equipas/99999/escudo')).status === 404, 'escudos: equipa que não existe, GET = 404');

  // só o dono (e só com sessão) o altera
  ok((await enviarImagem('PUT', caminho, PNG_MINIMO, anonima)).status === 401, 'escudos: sem sessão, PUT = 401');
  ok((await http('DELETE', caminho, undefined, anonima)).status === 401, 'escudos: sem sessão, DELETE = 401');
  ok((await enviarImagem('PUT', caminho, PNG_MINIMO, segunda)).status === 404, 'escudos: a conta de outra pessoa não consegue pôr o escudo (404)');
  ok((await http('DELETE', caminho, undefined, segunda)).status === 404, 'escudos: nem tirá-lo (404)');
  ok((await enviarImagem('PUT', '/api/equipas/99999/escudo', PNG_MINIMO)).status === 404, 'escudos: PUT numa equipa que não existe = 404');

  // validações: só PNG, JPEG e WebP (os primeiros bytes mandam, não o que o cliente diz), até 200 KB
  const vazio = await enviarImagem('PUT', caminho, Buffer.alloc(0));
  ok(vazio.status === 400 && /Falta a imagem/.test(vazio.texto), 'escudos: corpo vazio = 400', descricao(vazio));
  const svg = await enviarImagem('PUT', caminho, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), principal, 'image/png');
  ok(svg.status === 400 && /PNG, JPEG ou WebP/.test(svg.texto), 'escudos: um SVG a fingir que é PNG = 400', descricao(svg));
  const html = await enviarImagem('PUT', caminho, Buffer.from('<html></html>'), principal, 'image/jpeg');
  ok(html.status === 400, 'escudos: HTML = 400', descricao(html));
  const grande = await enviarImagem('PUT', caminho, Buffer.concat([PNG_MINIMO, Buffer.alloc(200 * 1024)]));
  ok(grande.status === 413 && /200 KB/.test(grande.texto), 'escudos: mais de 200 KB = 413', descricao(grande));
  // ficheiros que só começam como imagem: o que vem depois (HTML, PHP...) não pode ir para a base de dados nem ser servido
  const intruso = Buffer.from('<html><script>alert(1)</script></html><?php echo 1; ?>');
  const poliglotas = {
    'um PNG com HTML colado a seguir ao IEND': [Buffer.concat([PNG_MINIMO, intruso]), 'image/png'],
    'um JPEG com HTML colado a seguir ao EOI': [Buffer.concat([JPEG_MINIMO, intruso]), 'image/jpeg'],
    'um JPEG com HTML e outro EOI no fim': [Buffer.concat([JPEG_MINIMO, intruso, Buffer.from([0xff, 0xd9])]), 'image/jpeg'],
    'um WebP com HTML colado no fim': [Buffer.concat([WEBP_MINIMO, intruso]), 'image/webp'],
    'um PNG cortado a meio': [PNG_MINIMO.subarray(0, PNG_MINIMO.length - 8), 'image/png'],
    'só a assinatura de um PNG': [Buffer.concat([PNG_MINIMO.subarray(0, 8), Buffer.alloc(64)]), 'image/png'],
  };
  for (const [nome, [bytes, tipo]] of Object.entries(poliglotas)) {
    const r = await enviarImagem('PUT', caminho, bytes, principal, tipo);
    ok(r.status === 400 && /incompleta ou tem dados a mais/.test(r.texto), `escudos: ${nome} = 400`, descricao(r));
  }
  // o nome do ficheiro e o Content-Type não contam: só o conteúdo (selfie.jpg.php com HTML dentro é HTML)
  const comoJpgPhp = await enviarImagem('PUT', caminho, Buffer.from('<?php system($_GET["c"]); ?>'), principal, 'image/jpeg');
  ok(comoJpgPhp.status === 400, 'escudos: código PHP a fingir que é JPEG = 400', descricao(comoJpgPhp));
  ok((await fetch(API + caminho)).status === 404, 'escudos: os pedidos recusados não guardaram nada');

  // guardar: PNG
  const guardado = await enviarImagem('PUT', caminho, PNG_MINIMO);
  ok(guardado.status === 200 && guardado.json?.escudo > 1700000000000, 'escudos: PUT de um PNG = 200 com a versão do escudo', descricao(guardado));
  const versao1 = guardado.json?.escudo;
  const imagem = await fetch(API + caminho);   // sem sessão nem versão: qualquer pessoa o vê
  const bytes = Buffer.from(await imagem.arrayBuffer());
  ok(imagem.status === 200 && imagem.headers.get('content-type') === 'image/png' && bytes.equals(PNG_MINIMO), 'escudos: GET devolve a mesma imagem, como PNG');
  ok(imagem.headers.get('x-content-type-options') === 'nosniff', 'escudos: o browser não adivinha o tipo da imagem (nosniff)');
  ok(imagem.headers.get('cache-control') === 'no-cache' && !!imagem.headers.get('etag'), 'escudos: sem versão no endereço o browser pergunta sempre (ETag)');
  const comVersao = await fetch(`${API}${caminho}?v=${versao1}`);
  ok(comVersao.headers.get('cache-control') === 'public, max-age=86400', 'escudos: com a versão no endereço a imagem fica um dia na cache');
  const semMudar = await fetch(API + caminho, { headers: { 'If-None-Match': imagem.headers.get('etag') } });
  ok(semMudar.status === 304, 'escudos: com o ETag certo a API responde 304 (sem a imagem)');

  // a versão chega a tudo o que mostra equipas
  ok((await http('GET', '/api/equipas')).json?.find((e) => e.id === principalEq.id)?.escudo === versao1, 'escudos: GET /api/equipas traz a versão do escudo');
  ok((await http('GET', '/api/equipas')).json?.find((e) => e.id === adversaria.id)?.escudo == null, 'escudos: a equipa sem escudo continua com null');
  const jogoComEscudo = await http('POST', '/api/jogos', { casaId: principalEq.id, foraId: adversaria.id });
  const idJogoEscudo = jogoComEscudo.json?.id;
  const detalhe = (await http('GET', `/api/jogos/${idJogoEscudo}`)).json;
  ok(detalhe?.casaEscudo === versao1 && detalhe.foraEscudo == null, 'escudos: o jogo traz a versão do escudo de cada equipa', JSON.stringify(detalhe));
  ok((await http('GET', '/api/jogos')).json?.find((j) => j.id === idJogoEscudo)?.casaEscudo === versao1, 'escudos: a lista de jogos também');
  const estado = (await http('GET', `/api/jogos/${idJogoEscudo}/estatisticas`)).json;
  ok(estado?.equipas?.find((e) => e.equipaId === principalEq.id)?.escudo === versao1 && estado.equipas.find((e) => e.equipaId === adversaria.id)?.escudo == null,
    'escudos: o estado do dashboard (e do tempo real) traz o escudo de cada equipa');
  const aoVivo = (await http('GET', '/api/convidado/jogos-em-direto', undefined, anonima)).json?.find((j) => j.id === idJogoEscudo);
  ok(aoVivo?.casaId === principalEq.id && aoVivo.casaEscudo === versao1 && aoVivo.foraId === adversaria.id && aoVivo.foraEscudo == null,
    'escudos: a lista da área de convidado traz os ids e o escudo', JSON.stringify(aoVivo));

  // trocar: JPEG e depois WebP (cada um muda a versão e o tipo); continua a haver um só
  await esperar(5);
  const troca = await enviarImagem('PUT', caminho, JPEG_MINIMO, principal, 'application/octet-stream');
  ok(troca.status === 200 && troca.json?.escudo > versao1, 'escudos: trocar por um JPEG muda a versão (o tipo vem dos bytes, não do cabeçalho)', descricao(troca));
  const jpeg = await fetch(API + caminho);
  ok(jpeg.headers.get('content-type') === 'image/jpeg' && Buffer.from(await jpeg.arrayBuffer()).equals(JPEG_MINIMO), 'escudos: GET passa a devolver o JPEG');
  const webp = await enviarImagem('PUT', caminho, WEBP_MINIMO);
  ok(webp.status === 200 && (await fetch(API + caminho)).headers.get('content-type') === 'image/webp', 'escudos: e depois um WebP');
  ok(webp.json?.escudo > troca.json?.escudo, 'escudos: cada troca tem uma versão nova');
  ok((await enviarImagem('PUT', caminho, pngComEnchimento(100 * 1024))).status === 200, 'escudos: até 200 KB é aceite (um PNG verdadeiro com 100 KB)');

  // tirar o escudo
  ok((await http('DELETE', caminho)).status === 204, 'escudos: DELETE = 204');
  ok((await fetch(API + caminho)).status === 404, 'escudos: depois de tirado, GET = 404');
  ok((await http('GET', '/api/equipas')).json?.find((e) => e.id === principalEq.id)?.escudo == null, 'escudos: e a equipa volta a ter escudo = null');
  ok((await http('DELETE', caminho)).status === 204, 'escudos: tirar um escudo que já não existe também dá 204');

  // o jogo criado aqui fica escondido, para os passos de privacidade que se seguem
  await http('PUT', `/api/jogos/${idJogoEscudo}/visibilidade`, { visivel: false });
});

// ----------------------------------------------------------------------
await passo('Link de partilha: ver o jogo em direto sem conta', async () => {
  if (!jogoNovo?.id) return ok(false, 'sem jogo do passo anterior');
  const lista = (await http('GET', '/api/jogos')).json ?? [];
  const codigo2 = lista.find((j) => j.id === 2)?.codigo;
  const codigoNovo = lista.find((j) => j.id === jogoNovo.id)?.codigo;
  const formato = /^[0-9a-f]{20}$/;
  ok(formato.test(codigo2 ?? '') && formato.test(codigoNovo ?? '') && codigo2 !== codigoNovo, `cada jogo tem o seu código de partilha de 20 caracteres (${codigo2}, ${codigoNovo})`);
  const doDetalhe = (await http('GET', '/api/jogos/2')).json?.codigo;
  ok(doDetalhe === codigo2, 'o dono vê o mesmo código no detalhe do jogo');

  // Quem tem o link lê (sem sessão)
  const c = encodeURIComponent(codigo2);
  const detalhe = await http('GET', `/api/jogos/2?c=${c}`, undefined, anonima);
  ok(detalhe.status === 200 && detalhe.json?.jogadores?.length === 16, 'com o código: GET /api/jogos/2 = 200', descricao(detalhe));
  const est = await http('GET', `/api/jogos/2/estatisticas?c=${c}`, undefined, anonima);
  ok(est.status === 200 && est.json?.equipas?.[0]?.golos === 6 && est.json.equipas[1].golos === 9, 'com o código: estatísticas em direto = 200 (6–9)', descricao(est));
  ok((await http('GET', `/api/jogos/2/estatisticas/eficacia?c=${c}&equipaId=2&corredor=PONTA`, undefined, anonima)).status === 200, 'com o código: eficácia com filtros = 200');
  ok((await http('GET', `/api/jogos/2/estatisticas/guarda-redes?c=${c}`, undefined, anonima)).status === 200, 'com o código: guarda-redes = 200');
  const excel = await bruto(`/api/jogos/2/exportar.xlsx?c=${c}`, anonima);
  const bytesExcel = Buffer.from(await excel.arrayBuffer());
  ok(excel.status === 200 && bytesExcel[0] === 0x50 && bytesExcel[1] === 0x4b, 'com o código: exportar para Excel = 200 (ZIP)', `HTTP ${excel.status}`);
  const excelEquipa = await bruto(`/api/jogos/2/exportar.xlsx?equipaId=2&c=${c}`, anonima);
  ok(excelEquipa.status === 200, 'com o código: Excel só de uma equipa = 200', `HTTP ${excelEquipa.status}`);

  // Códigos que não servem
  const falsos = [
    ['código errado', '0123456789abcdef0123'], ['código vazio', ''], ['código de outro jogo', codigoNovo],
    ['código com um carácter a menos', codigo2.slice(0, 19)], ['injeção SQL', "' OR '1'='1"],
  ];
  for (const [nome, valor] of falsos) {
    const r = await http('GET', `/api/jogos/2/estatisticas?c=${encodeURIComponent(valor)}`, undefined, anonima);
    ok(r.status === 404, `${nome}: 404`, descricao(r));
  }

  // O link só deixa ler: registar, apagar e listar continuam a exigir conta
  const escrita = [
    ['POST', `/api/jogos/2/eventos?c=${c}`, { tipoEvento: 'REMATE' }], ['DELETE', `/api/jogos/2/eventos/1?c=${c}`],
    ['PUT', `/api/jogos/2/convocados?c=${c}`, { jogadorIds: [] }], ['GET', `/api/jogos/2/convocados?c=${c}`],
    ['GET', `/api/jogos?c=${c}`], ['GET', `/api/equipas?c=${c}`], ['GET', `/api/equipas/1/jogadores?c=${c}`],
  ];
  for (const [metodo, caminho, corpo] of escrita) {
    const r = await http(metodo, caminho, corpo, anonima);
    ok(r.status === 401, `com o código mas sem conta: ${metodo} ${caminho.split('?')[0]} = 401`, descricao(r));
  }
  ok((await http('GET', '/api/jogos/2/estatisticas', undefined, anonima)).status === 404, 'o código não fica "guardado": sem ele volta a ser 404');

  // Uma conta que não é a dona também pode ver com o link, mas não regista
  ok((await http('GET', `/api/jogos/2?c=${c}`, undefined, segunda)).status === 200, 'uma conta que não é a dona vê o jogo com o código');
  ok((await http('POST', `/api/jogos/2/eventos?c=${c}`, { tipoEvento: 'REMATE', equipaId: 1, jogadorId: 4, resultado: 'GOLO', situacao: 'POSICIONAL', x: 50, y: 25, parte: 1, segundoJogo: 5 }, segunda)).status === 404,
    'mas essa conta não consegue registar eventos nele (404)');
  ok((await http('GET', '/api/jogos/2/estatisticas')).json?.remates?.length === 33, 'o jogo 2 continua com 33 remates');

  // Tempo real para quem só tem o link
  const visitante = ligarHub(anonima);
  const recebidos = [];
  visitante.on('EstatisticasAtualizadas', (e) => recebidos.push(e));
  await visitante.start();
  ok(await hubRecusa(visitante, jogoNovo.id, null), 'hub: sem código não entra');
  ok(await hubRecusa(visitante, jogoNovo.id, codigo2), 'hub: o código de outro jogo não serve');
  ok(await hubRecusa(visitante, jogoNovo.id, '0123456789abcdef0123'), 'hub: código errado não entra');
  const inicial = await visitante.invoke('EntrarNoJogo', jogoNovo.id, codigoNovo);
  ok(inicial?.jogoId === jogoNovo.id && inicial.equipas?.length === 2, 'hub: com o código entra e recebe o estado atual', JSON.stringify(inicial)?.slice(0, 100));
  const golosAntes = inicial?.equipas?.find((e) => e.equipaId === jogoNovo.casaId)?.golos ?? 0;

  const golo = await http('POST', `/api/jogos/${jogoNovo.id}/eventos`, {
    tipoEvento: 'REMATE', equipaId: jogoNovo.casaId, jogadorId: jogoNovo.lateralCasa, guardaRedesId: jogoNovo.grFora,
    resultado: 'GOLO', situacao: 'POSICIONAL', x: 40, y: 30, parte: 1, segundoJogo: 600,
  });
  ok(golo.status === 201, 'a conta dona regista um golo', descricao(golo));
  ok(await ate(() => recebidos.length >= 1), 'o visitante recebe a atualização em direto, sem conta');
  const golosVistos = recebidos.at(-1)?.equipas?.find((e) => e.equipaId === jogoNovo.casaId)?.golos;
  ok(golosVistos === golosAntes + 1, `e o estado recebido já tem o golo novo (${golosAntes} -> ${golosVistos})`);
  await http('DELETE', `/api/jogos/${jogoNovo.id}/eventos/${golo.json?.id}`);
  await visitante.stop();

  // Sair da conta tira o acesso de dono (também ao hub), mesmo para quem ainda tem o cookie antigo
  const cookieAntigo = principal.cookie;
  const aSair = Object.assign(new Sessao('a sair'), { cookie: cookieAntigo });
  await http('POST', '/api/conta/sair', undefined, aSair);
  const velha = Object.assign(new Sessao('velha'), { cookie: cookieAntigo });
  ok((await http('GET', '/api/jogos/2/estatisticas', undefined, velha)).status === 404, 'depois de sair, o cookie antigo já não dá acesso ao jogo sem o código');
  const hubDepois = ligarHub(velha);
  await hubDepois.start();
  ok(await hubRecusa(hubDepois, 2, null), 'hub: depois de sair, o cookie antigo já não entra no jogo sem o código');
  await hubDepois.stop();
  // volta a entrar para os passos seguintes
  const reentrada = await http('POST', '/api/conta/entrar', { email: emailPrincipal, palavraPasse: SENHA }, principal);
  ok(reentrada.status === 200, 'a conta principal volta a entrar', descricao(reentrada));
});

// ----------------------------------------------------------------------
await passo('Exportação para Excel', async () => {
  async function descarregar(caminho, ficheiro) {
    const r = await bruto(caminho);
    const bytes = Buffer.from(await r.arrayBuffer());
    if (ficheiro && r.status === 200) fs.writeFileSync(path.join(EXCEL_DIR, ficheiro), bytes);
    return { r, bytes };
  }

  const { r, bytes } = await descarregar('/api/jogos/2/exportar.xlsx', 'jogo-2.xlsx');
  ok(r.status === 200, 'GET /api/jogos/2/exportar.xlsx = 200', `HTTP ${r.status}`);
  ok(r.headers.get('content-type') === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'tipo de conteúdo do .xlsx', String(r.headers.get('content-type')));
  const disposicao = r.headers.get('content-disposition') ?? '';
  ok(/attachment/i.test(disposicao) && disposicao.includes('estatisticas-aguias-do-norte-vs-leoes-do-sul.xlsx'), 'descarrega como estatisticas-aguias-do-norte-vs-leoes-do-sul.xlsx', disposicao);
  ok(bytes.length > 2000 && bytes[0] === 0x50 && bytes[1] === 0x4b, 'o ficheiro é um ZIP (começa por PK)', `${bytes.length} bytes`);
  ok(/no-store/.test(r.headers.get('cache-control') ?? ''), 'resposta sem cache');

  const equipa = await descarregar('/api/jogos/2/exportar.xlsx?equipaId=2', 'jogo-2-equipa-2.xlsx');
  ok(equipa.r.status === 200 && (equipa.r.headers.get('content-disposition') ?? '').includes('estatisticas-leoes-do-sul-aguias-do-norte-vs-leoes-do-sul.xlsx'), 'exportar só a equipa 2: nome do ficheiro', equipa.r.headers.get('content-disposition') ?? `HTTP ${equipa.r.status}`);

  ok((await bruto('/api/jogos/2/exportar.xlsx?equipaId=999')).status === 400, 'equipa que não joga neste jogo = 400');
  ok((await bruto('/api/jogos/99999/exportar.xlsx')).status === 404, 'jogo inexistente = 404');

  // O Excel da página Estatísticas (a equipa da conta), com os mesmos filtros da página (?local, ?parte, ?ultimos).
  // Guardam-se também os números que a API dá para os mesmos filtros: o verificar_excel.py confere o Excel contra eles.
  if (jogoNovo) {
    const base = `/api/equipas/${jogoNovo.casaId}/estatisticas`;
    const tipoXlsx = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    const exportar = async (filtros, ficheiro) => {
      const d = await descarregar(`${base}.xlsx${filtros}`, ficheiro);
      return { ...d, nome: d.r.headers.get('content-disposition') ?? '' };
    };
    const todos = await exportar('', 'equipa-estatisticas.xlsx');
    ok(todos.r.status === 200 && todos.r.headers.get('content-type') === tipoXlsx && todos.bytes[0] === 0x50 && todos.bytes[1] === 0x4b && /no-store/.test(todos.r.headers.get('cache-control') ?? ''),
      'GET /api/equipas/{id}/estatisticas.xlsx = 200 (tipo .xlsx, ZIP, sem cache)', `HTTP ${todos.r.status} ${todos.r.headers.get('content-type')}`);
    ok(/attachment/i.test(todos.nome) && /estatisticas-[a-z0-9-]+\.xlsx/.test(todos.nome) && !/em-casa|parte|ultimos/.test(todos.nome), 'Excel das estatísticas: descarrega como estatisticas-<equipa>.xlsx', todos.nome);
    const casa = await exportar('?local=casa', 'equipa-estatisticas-casa.xlsx');
    ok(casa.r.status === 200 && casa.nome.includes('-em-casa.xlsx'), 'Excel das estatísticas: ?local=casa leva «em-casa» no nome', casa.nome);
    const fora = await exportar('?local=fora&parte=1&ultimos=3', 'equipa-estatisticas-fora.xlsx');
    ok(fora.r.status === 200 && fora.nome.includes('-fora-1-parte-ultimos-3-jogos.xlsx'), 'Excel das estatísticas: os filtros somam-se no nome do ficheiro', fora.nome);
    const parte2 = await exportar('?parte=2', 'equipa-estatisticas-parte-2.xlsx');
    ok(parte2.r.status === 200 && parte2.nome.includes('-2-parte.xlsx'), 'Excel das estatísticas: ?parte=2', parte2.nome);
    const ultimos = await exportar('?ultimos=2', 'equipa-estatisticas-ultimos-2.xlsx');
    ok(ultimos.r.status === 200 && ultimos.nome.includes('-ultimos-2-jogos.xlsx'), 'Excel das estatísticas: ?ultimos=2', ultimos.nome);
    fs.writeFileSync(path.join(EXCEL_DIR, 'equipa-estatisticas.json'), JSON.stringify((await http('GET', base)).json));
    fs.writeFileSync(path.join(EXCEL_DIR, 'equipa-estatisticas-parte-2.json'), JSON.stringify((await http('GET', `${base}?parte=2`)).json));
    fs.writeFileSync(path.join(EXCEL_DIR, 'equipa-estatisticas-parte-1.json'), JSON.stringify((await http('GET', `${base}?parte=1`)).json));

    for (const mau of ['?local=lado', '?parte=3', '?parte=0', '?ultimos=0', '?ultimos=201', '?ultimos=-1', '?parte=x', '?ultimos=x']) {
      const recusa = await bruto(`${base}.xlsx${mau}`);
      ok(recusa.status === 400, `Excel das estatísticas: ${mau} = 400`, `HTTP ${recusa.status}`);
    }
    ok((await bruto('/api/equipas/99999/estatisticas.xlsx')).status === 404, 'Excel das estatísticas: equipa que não existe = 404');
    ok((await bruto(`${base}.xlsx`, segunda)).status === 404, 'Excel das estatísticas: a equipa de outra conta = 404');
    ok((await bruto(`${base}.xlsx`, anonima)).status === 401, 'Excel das estatísticas: sem sessão = 401');
    const vazia = await bruto(`/api/equipas/${(await http('GET', '/api/equipas', undefined, segunda)).json?.find((e) => e.propria)?.id}/estatisticas.xlsx`, segunda);
    const bytesVazia = Buffer.from(await vazia.arrayBuffer());
    ok(vazia.status === 200 && bytesVazia[0] === 0x50, 'Excel das estatísticas: uma equipa sem jogos também descarrega (folhas só com os cabeçalhos)', `HTTP ${vazia.status}`);
  }

  if (jogoNovo?.id) {
    const novo = await descarregar(`/api/jogos/${jogoNovo.id}/exportar.xlsx`, 'jogo-novo.xlsx');
    ok(novo.r.status === 200 && novo.bytes[0] === 0x50, 'exportar um jogo com poucos eventos também funciona', `HTTP ${novo.r.status}`);
  }
});

// ----------------------------------------------------------------------
// Administração (/api/admin). O primeiro admin vem da configuração da API (Administracao__Emails, ver tests/api.sh):
// a conta regista-se como as outras e passa a admin ao entrar. Os outros papéis mudam-se pela própria API.
const emailAdmin = process.env.ADMIN_EMAIL ?? 'admin-teste@exemplo.pt';

await passo('Administração: acesso, contas, jogos, eventos e registo', async () => {
  const admin = new Sessao('admin');
  const nomeAdmin = 'Admin Teste';
  const utilizadores = async () => (await http('GET', '/api/admin/utilizadores', undefined, admin)).json;
  const daConta = async (email) => (await utilizadores())?.find((u) => u.email === email);
  const novaConta = async (nome, email, confirmar = true) => {
    const r = await http('POST', '/api/conta/registar', { nome, equipa: `${nome} FC ${sufixo}`, email, palavraPasse: SENHA }, anonima);
    ok(r.status === 201, `conta ${email} criada`, descricao(r));
    if (confirmar) ok((await http('POST', '/api/conta/confirmar-email', { token: await ultimoToken(email) }, anonima)).status === 204, `e confirmada (${email})`);
  };

  // ---- Quem não é admin não entra: sem sessão 401, com uma conta normal 403 (e nada muda)
  const rotas = [
    ['GET', '/api/admin/utilizadores'], ['PUT', '/api/admin/utilizadores/1/papel', { papel: 'admin' }],
    ['PUT', '/api/admin/utilizadores/1/ativa', { ativa: false }], ['POST', '/api/admin/utilizadores/1/repor-palavra-passe'],
    ['POST', '/api/admin/utilizadores/1/eliminar', { email: 'alguem@exemplo.pt' }],
    ['PUT', '/api/admin/utilizadores/1', { nome: 'Alguém', email: 'alguem@exemplo.pt' }], ['GET', '/api/admin/utilizadores/1/exportar'],
    ['GET', '/api/admin/jogos/2/exportar'], ['PUT', '/api/admin/jogos/2/terminado', { terminado: true }], ['DELETE', '/api/admin/jogos/2'],
    ['GET', '/api/admin/email'], ['POST', '/api/admin/email/testar'],
    ['GET', '/api/admin/jogos'], ['GET', '/api/admin/jogos/2'], ['GET', '/api/admin/jogos/2/eventos'],
    ['PUT', '/api/admin/jogos/2/eventos/1', {}], ['DELETE', '/api/admin/jogos/2/eventos/1'], ['GET', '/api/admin/registo'],
  ];
  for (const [metodo, caminho, corpo] of rotas) {
    const semSessao = await http(metodo, caminho, corpo, anonima);
    ok(semSessao.status === 401, `administração sem sessão: ${metodo} ${caminho} = 401`, descricao(semSessao));
    const normal = await http(metodo, caminho, corpo, segunda);
    ok(normal.status === 403 && typeof normal.json?.erro === 'string', `administração com uma conta normal: ${metodo} ${caminho} = 403`, descricao(normal));
  }
  ok((await http('GET', '/api/admin/jogos/2', undefined, anonima)).setCookie.length === 0, 'e a recusa não mexe nos cookies');
  const contaNormal = await http('GET', '/api/conta', undefined, segunda);
  ok(contaNormal.json?.admin === false, 'GET /api/conta de uma conta normal: admin = false', descricao(contaNormal));
  ok((await http('GET', '/api/conta', undefined, principal)).json?.admin === false, 'a conta principal também não é admin (registar-se não dá o papel)');

  // ---- O primeiro admin: o email está em Administracao__Emails; passa a admin ao entrar
  const registoAdmin = await http('POST', '/api/conta/registar', { nome: nomeAdmin, equipa: `Admin FC ${sufixo}`, email: emailAdmin, palavraPasse: SENHA }, anonima);
  if (registoAdmin.status === 201) {
    ok((await http('POST', '/api/conta/confirmar-email', { token: await ultimoToken(emailAdmin) }, anonima)).status === 204, 'a conta de admin confirma o email');
  } else {
    ok(registoAdmin.status === 409, 'a conta de admin já existia (de uma corrida anterior)', descricao(registoAdmin));
  }
  const entrouAdmin = await http('POST', '/api/conta/entrar', { email: emailAdmin, palavraPasse: SENHA }, admin);
  ok(entrouAdmin.status === 200 && entrouAdmin.json?.admin === true, 'o email da configuração entra como admin', descricao(entrouAdmin));
  ok((await http('GET', '/api/conta', undefined, admin)).json?.admin === true, 'GET /api/conta: admin = true');
  const idAdmin = (await daConta(emailAdmin))?.id;
  ok(idAdmin > 0, 'a conta de admin aparece na lista de contas');

  // ---- Contas: lista com tudo o que a página mostra, sem nada secreto
  const respostaLista = await http('GET', '/api/admin/utilizadores', undefined, admin);
  ok(respostaLista.status === 200 && /no-store/.test(respostaLista.cabecalhos.get('cache-control') ?? ''), 'GET utilizadores = 200 (e fora da cache)', descricao(respostaLista));
  const lista = respostaLista.json;
  ok(Array.isArray(lista) && lista.every((u) => JSON.stringify(Object.keys(u).sort()) === '["criadoEm","email","equipa","estado","id","jogos","nome","papel","ultimoAcessoEm"]'),
    'cada conta traz id, nome, email, papel, estado, equipa, jogos, data de criação e último acesso', JSON.stringify(lista?.[0]));
  ok(!/hash|palavra|token/i.test(respostaLista.texto), 'e nenhum campo guarda palavras-passe, hashes ou códigos');
  const dePrincipal = lista?.find((u) => u.email === emailPrincipal);
  ok(dePrincipal?.estado === 'ativo' && dePrincipal.papel === 'normal' && dePrincipal.nome === `Principal ${sufixo}` && dePrincipal.equipa === equipaPrincipal && dePrincipal.jogos > 0,
    'a conta principal: ativa, normal, com equipa e jogos', JSON.stringify(dePrincipal));
  const deSegunda = lista?.find((u) => u.email === emailSegunda);
  ok(deSegunda?.estado === 'ativo' && deSegunda.papel === 'normal' && deSegunda.equipa === equipaSegunda, 'a segunda conta: ativa, normal, com a sua equipa', JSON.stringify(deSegunda));
  ok(lista?.find((u) => u.id === idAdmin)?.papel === 'admin', 'e a conta de admin tem o papel admin');
  const emailPorConfirmar = `admin-porconfirmar-${sufixo}@exemplo.pt`;
  await novaConta('Por Confirmar Admin', emailPorConfirmar, false);
  const porConfirmar = await daConta(emailPorConfirmar);
  ok(porConfirmar?.estado === 'por_confirmar' && porConfirmar.papel === 'normal', 'uma conta que não confirmou o email aparece como por_confirmar', JSON.stringify(porConfirmar));

  // ---- Papel: normal / admin
  const idSegunda = deSegunda?.id;
  const papel = (id, corpo, sessao = admin) => http('PUT', `/api/admin/utilizadores/${id}/papel`, corpo, sessao);
  let r = await papel(idAdmin, { papel: 'normal' });
  ok(r.status === 400 && /própria conta/.test(r.texto), 'ninguém muda o próprio papel = 400', descricao(r));
  for (const [nome, corpo] of [['papel que não existe', { papel: 'dono' }], ['sem papel', {}], ['em maiúsculas', { papel: 'ADMIN' }]]) {
    r = await papel(idSegunda, corpo);
    ok(r.status === 400 && typeof r.json?.erro === 'string', `papel inválido (${nome}) = 400`, descricao(r));
  }
  ok((await papel(999999, { papel: 'admin' })).status === 404, 'papel de uma conta que não existe = 404');
  r = await papel(idSegunda, { papel: 'normal' });
  ok(r.status === 409, 'dar o papel que a conta já tem = 409', descricao(r));
  r = await papel(porConfirmar?.id, { papel: 'admin' });
  ok(r.status === 409 && /ativa/.test(r.texto), 'uma conta por confirmar não pode ser admin = 409', descricao(r));
  ok((await daConta(emailSegunda))?.papel === 'normal', 'e nada mudou depois destes pedidos');

  r = await papel(idSegunda, { papel: 'admin' });
  ok(r.status === 204, 'tornar a segunda conta admin = 204', descricao(r));
  ok((await daConta(emailSegunda))?.papel === 'admin', 'a lista mostra o papel novo');
  ok((await http('GET', '/api/conta', undefined, segunda)).json?.admin === true, 'a sessão que a segunda conta já tinha passa logo a admin');
  ok((await http('GET', '/api/admin/utilizadores', undefined, segunda)).status === 200, 'e já entra na administração');
  r = await papel(idSegunda, { papel: 'normal' }, segunda);
  ok(r.status === 400, 'o novo admin também não muda o próprio papel = 400', descricao(r));

  // Um admin tira o papel a outro; a conta da configuração volta a ser admin quando entra outra vez
  r = await papel(idAdmin, { papel: 'normal' }, segunda);
  ok(r.status === 204, 'um admin tira o papel a outro = 204', descricao(r));
  ok((await http('GET', '/api/admin/utilizadores', undefined, admin)).status === 403, 'a sessão da conta que perdeu o papel deixa logo de entrar (403)');
  const reentrou = await http('POST', '/api/conta/entrar', { email: emailAdmin, palavraPasse: SENHA }, admin);
  ok(reentrou.status === 200 && reentrou.json?.admin === true, 'o email da configuração volta a ser admin ao entrar', descricao(reentrou));
  ok((await http('GET', '/api/admin/utilizadores', undefined, admin)).status === 200, 'e a administração volta a abrir');

  r = await papel(idSegunda, { papel: 'normal' });
  ok(r.status === 204, 'tirar o papel de admin à segunda conta = 204', descricao(r));
  ok((await http('GET', '/api/admin/registo', undefined, segunda)).status === 403, 'a segunda conta deixa logo de ser admin (403)');
  ok((await http('GET', '/api/conta', undefined, segunda)).json?.admin === false, 'GET /api/conta: admin = false');

  // ---- Desativar e voltar a ativar uma conta
  const emailVitima = `desativar-${sufixo}@exemplo.pt`;
  await novaConta('Desativar', emailVitima);
  const aparelho1 = new Sessao('conta a desativar 1');
  const aparelho2 = new Sessao('conta a desativar 2');
  ok((await http('POST', '/api/conta/entrar', { email: emailVitima, palavraPasse: SENHA }, aparelho1)).status === 200
    && (await http('POST', '/api/conta/entrar', { email: emailVitima, palavraPasse: SENHA }, aparelho2)).status === 200, 'a conta a desativar tem a sessão aberta em dois aparelhos');
  const equipaVitima = (await http('GET', '/api/equipas', undefined, aparelho1)).json?.find((e) => e.propria)?.id;
  const adversariaVitima = (await http('POST', '/api/equipas', { nome: 'Adversária' }, aparelho1)).json?.id;
  const jogoVitima = await http('POST', '/api/jogos', { casaId: equipaVitima, foraId: adversariaVitima }, aparelho1);
  ok(jogoVitima.status === 201, 'e um jogo seu', descricao(jogoVitima));
  const idVitima = (await daConta(emailVitima))?.id;
  const ativa = (id, corpo) => http('PUT', `/api/admin/utilizadores/${id}/ativa`, corpo, admin);

  r = await ativa(idAdmin, { ativa: false });
  ok(r.status === 400 && /própria conta/.test(r.texto), 'ninguém desativa a própria conta = 400', descricao(r));
  ok((await ativa(idVitima, {})).status === 400, 'desativar sem dizer se fica ativa ou não = 400');
  ok((await ativa(999999, { ativa: false })).status === 404, 'desativar uma conta que não existe = 404');
  r = await ativa(idVitima, { ativa: true });
  ok(r.status === 409, 'ativar uma conta que já está ativa = 409', descricao(r));

  r = await ativa(idVitima, { ativa: false });
  ok(r.status === 204, 'desativar a conta = 204', descricao(r));
  for (const [i, aparelho] of [aparelho1, aparelho2].entries()) {
    const sessao = await http('GET', '/api/conta', undefined, aparelho);
    ok(sessao.status === 401, `a sessão do aparelho ${i + 1} termina logo (401)`, descricao(sessao));
  }
  const entrarDesativada = await http('POST', '/api/conta/entrar', { email: emailVitima, palavraPasse: SENHA }, new Sessao('desativada'));
  ok(entrarDesativada.status === 403 && entrarDesativada.json?.codigo === 'conta_desativada' && entrarDesativada.setCookie.length === 0 && /desativada/.test(entrarDesativada.json?.erro ?? ''),
    'entrar numa conta desativada = 403 com o código conta_desativada (e sem cookie)', descricao(entrarDesativada));
  const erradaDesativada = await http('POST', '/api/conta/entrar', { email: emailVitima, palavraPasse: 'errada-errada-1' }, new Sessao('desativada'));
  ok(erradaDesativada.status === 401 && erradaDesativada.json?.codigo === undefined, 'com a palavra-passe errada continua a ser o 401 de sempre (não revela a conta)', descricao(erradaDesativada));
  const desativada = await daConta(emailVitima);
  ok(desativada?.estado === 'desativado' && desativada.jogos === 1 && !!desativada.equipa, 'a lista mostra a conta desativada, com os dados que tinha (equipa e jogo)', JSON.stringify(desativada));
  ok((await ativa(idVitima, { ativa: false })).status === 409, 'desativar outra vez = 409');
  r = await papel(idVitima, { papel: 'admin' });
  ok(r.status === 409, 'uma conta desativada não pode ser admin = 409', descricao(r));
  r = await http('POST', `/api/admin/utilizadores/${idVitima}/repor-palavra-passe`, undefined, admin);
  ok(r.status === 409 && /desativada/.test(r.texto), 'repor a palavra-passe de uma conta desativada = 409', descricao(r));
  ok((await http('POST', '/api/conta/esqueci-palavra-passe', { email: emailVitima }, anonima)).status === 204, 'pedir a recuperação de uma conta desativada = 204 (responde igual)');
  await esperar(400);
  ok((await mensagensPara(emailVitima)).length === 1, 'mas não envia nenhum email (só o de confirmar a conta)');

  r = await ativa(idVitima, { ativa: true });
  ok(r.status === 204, 'voltar a ativar a conta = 204', descricao(r));
  ok((await ativa(idVitima, { ativa: true })).status === 409, 'ativar outra vez = 409');
  const voltou = await http('POST', '/api/conta/entrar', { email: emailVitima, palavraPasse: SENHA }, aparelho1);
  ok(voltou.status === 200 && voltou.json?.admin === false, 'a conta volta a entrar com a mesma palavra-passe', descricao(voltou));
  ok((await http('GET', '/api/jogos', undefined, aparelho1)).json?.some((j) => j.id === jogoVitima.json?.id), 'e continua a ter o jogo');
  ok((await daConta(emailVitima))?.estado === 'ativo', 'a lista volta a mostrá-la como ativa');

  // ---- Repor a palavra-passe: o admin só envia a ligação, nunca vê nem escolhe a palavra-passe
  r = await http('POST', `/api/admin/utilizadores/${idVitima}/repor-palavra-passe`, undefined, admin);
  ok(r.status === 204 && r.texto === '', 'repor a palavra-passe = 204 (sem nada para o admin ver)', descricao(r));
  ok((await http('POST', '/api/admin/utilizadores/999999/repor-palavra-passe', undefined, admin)).status === 404, 'repor a palavra-passe de uma conta que não existe = 404');
  const tokenRepor = await ultimoToken(emailVitima, 2, 'redefinir');
  const mensagensVitima = await mensagensPara(emailVitima);
  const textoRepor = mensagensVitima[0] ? (await lerMensagem(mensagensVitima[0].ID)).Text : '';
  ok(!!tokenRepor && textoRepor.includes(`${URL_PUBLICO}/redefinir.html?t=${tokenRepor}`) && textoRepor.includes('Olá Desativar,'),
    'a conta recebe o email com a ligação para escolher a palavra-passe nova', textoRepor.slice(0, 160));
  const NOVA = 'palavra-passe-nova-admin-9';
  ok((await http('POST', '/api/conta/redefinir-palavra-passe', { token: tokenRepor, palavraPasse: NOVA }, anonima)).status === 204, 'a ligação serve para escolher a palavra-passe nova');
  ok((await http('GET', '/api/conta', undefined, aparelho1)).status === 401, 'e as sessões abertas terminam');
  ok((await http('POST', '/api/conta/entrar', { email: emailVitima, palavraPasse: SENHA }, new Sessao('antiga'))).status === 401, 'a palavra-passe antiga já não entra');
  ok((await http('POST', '/api/conta/entrar', { email: emailVitima, palavraPasse: NOVA }, new Sessao('nova'))).status === 200, 'a nova entra');

  // ---- Emails: como estão configurados e um email de teste para o próprio admin
  r = await http('GET', '/api/admin/email', undefined, admin);
  ok(r.status === 200 && /no-store/.test(r.cabecalhos.get('cache-control') ?? ''), 'GET email = 200 (fora da cache)', descricao(r));
  ok(r.json?.modo === 'teste' && r.json.host === 'localhost' && r.json.porta === 1025 && r.json.urlPublicoLocal === true && r.json.temUtilizador === false,
    'o estado diz que os emails vão para a caixa de teste (localhost:1025) e que as ligações apontam para localhost', JSON.stringify(r.json));
  ok(JSON.stringify(Object.keys(r.json ?? {}).sort()) === '["de","host","modo","porta","temUtilizador","urlPublico","urlPublicoLocal","usaSsl"]', 'só traz o que a página precisa');
  ok(!/senha|password|segredo/i.test(r.texto), 'e nunca leva a senha do servidor');
  const antesTeste = (await mensagensPara(emailAdmin)).length;
  r = await http('POST', '/api/admin/email/testar', undefined, admin);
  ok(r.status === 204 && r.texto === '', 'POST email/testar = 204', descricao(r));
  let recebido = null;
  ok(await (async () => { for (let i = 0; i < 80; i++) { const m = await mensagensPara(emailAdmin); if (m.length > antesTeste) { recebido = m[0]; return true; } await esperar(100); } return false; })(), 'o email de teste chega ao próprio admin');
  const textoTeste = recebido ? (await lerMensagem(recebido.ID)).Text : '';
  ok(recebido?.Subject === 'Email de teste do Scouting de Andebol' && textoTeste.includes('Olá Admin Teste,') && /funcionar/.test(textoTeste), 'com o assunto e o texto certos', `${recebido?.Subject} / ${textoTeste.slice(0, 80)}`);
  const estados = [];
  for (let i = 0; i < 4; i++) estados.push((await http('POST', '/api/admin/email/testar', undefined, admin)).status);
  ok(estados.includes(429) && estados[0] === 204, 'pedir emails de teste sem parar é travado (429)', estados.join(','));

  // ---- Eliminar uma conta: apaga-a com tudo o que é dela, e só com o email dela escrito
  const emailAEliminar = `eliminar-${sufixo}@exemplo.pt`;
  await novaConta('Eliminar', emailAEliminar);
  const dela = new Sessao('conta a eliminar');
  ok((await http('POST', '/api/conta/entrar', { email: emailAEliminar, palavraPasse: SENHA }, dela)).status === 200, 'a conta a eliminar entra');
  const equipaDela = (await http('GET', '/api/equipas', undefined, dela)).json?.find((x) => x.propria)?.id;
  const adversariaDela = (await http('POST', '/api/equipas', { nome: 'Adversária da eliminada' }, dela)).json?.id;
  const jogadoraDela = (await http('POST', `/api/equipas/${equipaDela}/jogadores`, { numero: 8, nome: 'Jogadora Oito', posicao: 'LE' }, dela)).json?.id;
  const jogoDela = (await http('POST', '/api/jogos', { casaId: equipaDela, foraId: adversariaDela }, dela)).json?.id;
  const eventoDela = await http('POST', `/api/jogos/${jogoDela}/eventos`, { tipoEvento: 'DOIS_MINUTOS', equipaId: equipaDela, jogadorId: jogadoraDela, parte: 1, segundoJogo: 100 }, dela);
  ok(equipaDela > 0 && adversariaDela > 0 && jogadoraDela > 0 && jogoDela > 0 && eventoDela.status === 201, 'a conta tem equipas, uma jogadora, um jogo e um evento', `${equipaDela} ${adversariaDela} ${jogadoraDela} ${jogoDela} ${eventoDela.status}`);
  const idEliminar = (await daConta(emailAEliminar))?.id;
  const contasAntes = (await utilizadores()).length;
  const eliminar = (id, corpo) => http('POST', `/api/admin/utilizadores/${id}/eliminar`, corpo, admin);

  r = await eliminar(idAdmin, { email: emailAdmin });
  ok(r.status === 400 && /própria conta/.test(r.texto), 'ninguém elimina a própria conta = 400', descricao(r));
  ok((await eliminar(999999, { email: 'x@exemplo.pt' })).status === 404, 'eliminar uma conta que não existe = 404');
  r = await eliminar(idEliminar, {});
  ok(r.status === 400 && /email/.test(r.texto), 'eliminar sem escrever o email = 400', descricao(r));
  r = await eliminar(idEliminar, { email: 'outra-pessoa@exemplo.pt' });
  ok(r.status === 400 && /email/.test(r.texto), 'eliminar com o email de outra conta = 400', descricao(r));
  ok((await daConta(emailAEliminar)) !== undefined && (await http('GET', '/api/conta', undefined, dela)).status === 200
    && (await http('GET', '/api/jogos', undefined, dela)).json?.some((j) => j.id === jogoDela), 'e a conta, a sessão e o jogo ficam como estavam');
  ok((await papel(idEliminar, { papel: 'admin' })).status === 204, 'tornar a conta admin = 204');
  r = await eliminar(idEliminar, { email: emailAEliminar });
  ok(r.status === 409 && /admin/.test(r.texto), 'uma conta de admin não se elimina = 409', descricao(r));
  ok((await daConta(emailAEliminar)) !== undefined, 'e continua na lista');
  ok((await papel(idEliminar, { papel: 'normal' })).status === 204, 'tirar-lhe o papel de admin = 204');

  r = await eliminar(idEliminar, { email: `  ${emailAEliminar.toUpperCase()} ` });
  ok(r.status === 204 && r.texto === '', 'eliminar com o email certo (sem ligar a maiúsculas nem espaços) = 204', descricao(r));
  ok((await daConta(emailAEliminar)) === undefined && (await utilizadores()).length === contasAntes - 1, 'a conta sai da lista');
  ok((await http('POST', '/api/conta/entrar', { email: emailAEliminar, palavraPasse: SENHA }, new Sessao('eliminada'))).status === 401, 'já não entra');
  ok((await http('GET', '/api/conta', undefined, dela)).status === 401, 'e a sessão que tinha aberta deixa de servir');
  ok((await http('GET', `/api/admin/jogos/${jogoDela}`, undefined, admin)).status === 404
    && !(await http('GET', '/api/admin/jogos', undefined, admin)).json?.some((j) => j.id === jogoDela), 'o jogo dela também saiu (com os eventos)');
  ok((await eliminar(idEliminar, { email: emailAEliminar })).status === 404, 'eliminar outra vez = 404');
  ok((await daConta(emailPrincipal))?.jogos > 0 && (await http('GET', '/api/jogos', undefined, principal)).json?.length > 0, 'as outras contas ficam com os seus jogos');
  r = await http('POST', '/api/conta/registar', { nome: 'Eliminar', equipa: `Eliminar FC ${sufixo}`, email: emailAEliminar, palavraPasse: SENHA }, anonima);
  ok(r.status === 201, 'o email fica livre: dá para registar uma conta nova com ele', descricao(r));

  // ---- Editar o nome e o email de uma conta (e o último acesso)
  const emailEditar = `editar-${sufixo}@exemplo.pt`;
  const emailEditado = `editado-${sufixo}@exemplo.pt`;
  await novaConta('Editar', emailEditar);
  const editada = new Sessao('conta a editar');
  ok((await daConta(emailEditar))?.ultimoAcessoEm === null, 'uma conta que ainda não usou a app não tem último acesso');
  ok((await http('POST', '/api/conta/entrar', { email: emailEditar, palavraPasse: SENHA }, editada)).status === 200, 'a conta a editar entra');
  ok((await http('GET', '/api/conta', undefined, editada)).status === 200, 'e usa a app');
  const acessoEditar = (await daConta(emailEditar))?.ultimoAcessoEm;
  ok(typeof acessoEditar === 'string' && Math.abs(Date.now() - Date.parse(acessoEditar)) < 120000, 'a lista mostra agora o último acesso dela (há menos de 2 minutos)', acessoEditar);
  ok((await daConta(emailPorConfirmar))?.ultimoAcessoEm === null, 'e quem nunca entrou continua sem último acesso');
  const idEditar = (await daConta(emailEditar))?.id;
  const editar = (id, corpo, sessao = admin) => http('PUT', `/api/admin/utilizadores/${id}`, corpo, sessao);

  r = await editar(idAdmin, { nome: 'Outro Nome', email: emailAdmin });
  ok(r.status === 400 && /própria conta/.test(r.texto), 'ninguém edita a própria conta = 400', descricao(r));
  ok((await editar(999999, { nome: 'Alguém', email: 'alguem@exemplo.pt' })).status === 404, 'editar uma conta que não existe = 404');
  for (const [nome, corpo, parte] of [
    ['sem nome', { nome: '   ', email: emailEditar }, /nome/i], ['com um nome enorme', { nome: 'x'.repeat(81), email: emailEditar }, /80/],
    ['sem email', { nome: 'Editar', email: '' }, /email/i], ['com um email que não é válido', { nome: 'Editar', email: 'sem-arroba' }, /email/i],
    ['sem corpo', {}, /nome/i],
  ]) {
    r = await editar(idEditar, corpo);
    ok(r.status === 400 && parte.test(r.json?.erro ?? ''), `editar ${nome} = 400`, descricao(r));
  }
  r = await editar(idEditar, { nome: ' Editar ', email: emailEditar.toUpperCase() });
  ok(r.status === 400 && /nada/.test(r.texto), 'editar sem mudar nada (espaços e maiúsculas não contam) = 400', descricao(r));
  r = await editar(idEditar, { nome: 'Editar', email: emailSegunda });
  ok(r.status === 409 && /Já existe/.test(r.texto), 'editar para o email de outra conta = 409', descricao(r));
  ok((await papel(idEditar, { papel: 'admin' })).status === 204, 'tornar a conta admin = 204');
  r = await editar(idEditar, { nome: 'Editar Admin', email: emailEditar });
  ok(r.status === 409 && /admin/.test(r.texto), 'uma conta de admin não se edita = 409', descricao(r));
  ok((await papel(idEditar, { papel: 'normal' })).status === 204, 'tirar-lhe o papel de admin = 204');
  ok((await daConta(emailEditar))?.nome === 'Editar' && (await http('GET', '/api/conta', undefined, editada)).status === 200, 'e nada disto mudou a conta nem a sessão dela');
  ok((await mensagensPara(emailEditar)).length === 1, 'nem enviou emails (só o de confirmar a conta)');

  r = await editar(idEditar, { nome: ' Editar Novo ', email: emailEditar });
  ok(r.status === 200 && r.json?.emailMudou === false && r.json?.emailEnviado === false, 'mudar só o nome = 200 (o email não mudou)', descricao(r));
  const aposNome = await daConta(emailEditar);
  ok(aposNome?.nome === 'Editar Novo' && aposNome.estado === 'ativo', 'o nome muda (sem espaços nas pontas) e a conta continua ativa', JSON.stringify(aposNome));
  ok((await http('GET', '/api/conta', undefined, editada)).json?.nome === 'Editar Novo', 'a sessão dela continua a servir, já com o nome novo');
  ok((await mensagensPara(emailEditar)).length === 1, 'e não envia nenhum email');

  r = await editar(idEditar, { nome: 'Editar Novo', email: `  ${emailEditado.toUpperCase()} ` });
  ok(r.status === 200 && r.json?.emailMudou === true && r.json?.emailEnviado === true, 'mudar o email = 200 (e o email com a ligação saiu)', descricao(r));
  const aposEmail = await daConta(emailEditado);
  ok(aposEmail?.id === idEditar && aposEmail.estado === 'por_confirmar' && (await daConta(emailEditar)) === undefined, 'a conta passa a ter o email novo (em minúsculas) e fica por confirmar', JSON.stringify(aposEmail));
  ok((await http('GET', '/api/conta', undefined, editada)).status === 401, 'a sessão que tinha deixa de servir');
  ok((await http('POST', '/api/conta/entrar', { email: emailEditar, palavraPasse: SENHA }, new Sessao('email antigo'))).status === 401, 'o email antigo já não entra');
  r = await http('POST', '/api/conta/entrar', { email: emailEditado, palavraPasse: SENHA }, new Sessao('por confirmar'));
  ok(r.status === 403 && r.json?.codigo === 'email_por_confirmar', 'o email novo ainda não entra: falta confirmar', descricao(r));
  ok((await mensagensPara(emailEditado)).length === 1 && (await mensagensPara(emailEditar)).length === 1, 'o email de confirmação foi para o endereço novo (e nenhum novo para o antigo)');
  ok((await http('POST', '/api/conta/confirmar-email', { token: await ultimoToken(emailEditado) }, anonima)).status === 204, 'a pessoa confirma o email novo');
  ok((await http('POST', '/api/conta/entrar', { email: emailEditado, palavraPasse: SENHA }, new Sessao('confirmada'))).status === 200, 'e entra com ele');

  // ---- Jogos de todas as contas
  const equipaSegundaId = (await http('GET', '/api/equipas', undefined, segunda)).json?.find((e) => e.propria)?.id;
  const adversaria = (await http('POST', '/api/equipas', { nome: `Adversária Admin ${sufixo}` }, segunda)).json?.id;
  const jog = async (equipaId, numero, nome, posicao) => (await http('POST', `/api/equipas/${equipaId}/jogadores`, { numero, nome, posicao }, segunda)).json?.id;
  const lateral1 = await jog(equipaSegundaId, 71, 'Rui Admin', 'LE');
  const lateral2 = await jog(equipaSegundaId, 72, 'Tiago Admin', 'PE');
  const guardaRedes = await jog(adversaria, 1, 'Gil Admin', 'GR');
  const lateralAdv = await jog(adversaria, 5, 'Nuno Admin', 'LE');
  const jogoAdmin = (await http('POST', '/api/jogos', { casaId: equipaSegundaId, foraId: adversaria, local: 'Pavilhão Admin' }, segunda)).json?.id;
  ok(jogoAdmin > 0 && lateral1 > 0 && lateral2 > 0 && guardaRedes > 0 && lateralAdv > 0, 'a segunda conta cria um jogo com jogadores', `${jogoAdmin} ${lateral1} ${lateral2} ${guardaRedes} ${lateralAdv}`);
  const remate = { tipoEvento: 'REMATE', equipaId: equipaSegundaId, jogadorId: lateral1, guardaRedesId: guardaRedes, resultado: 'FORA', situacao: 'POSICIONAL', x: 50, y: 40, parte: 1, segundoJogo: 120 };
  const doisMin = { tipoEvento: 'DOIS_MINUTOS', equipaId: adversaria, jogadorId: lateralAdv, parte: 2, segundoJogo: 2100 };
  const idRemate = (await http('POST', `/api/jogos/${jogoAdmin}/eventos`, remate, segunda)).json?.id;
  const idDois = (await http('POST', `/api/jogos/${jogoAdmin}/eventos`, doisMin, segunda)).json?.id;
  ok(idRemate > 0 && idDois > 0, 'com dois eventos', `${idRemate} ${idDois}`);

  const respostaJogos = await http('GET', '/api/admin/jogos', undefined, admin);
  const jogos = respostaJogos.json;
  ok(respostaJogos.status === 200 && Array.isArray(jogos) && jogos.length > 0, 'GET jogos = 200', descricao(respostaJogos));
  ok(jogos?.every((j) => JSON.stringify(Object.keys(j).sort()) === '["casaNome","dataHora","donoId","donoNome","eventos","foraNome","golosCasa","golosFora","id","local","terminadoEm"]'),
    'cada jogo traz equipas, conta dona, golos, número de eventos, data e local', JSON.stringify(jogos?.[0]));
  const j2 = jogos?.find((j) => j.id === 2);
  const j2Dono = (await http('GET', '/api/jogos')).json?.find((j) => j.id === 2);
  ok(j2?.donoNome === `Principal ${sufixo}` && j2.eventos > 0 && j2Dono && j2.golosCasa === j2Dono.golosCasa && j2.golosFora === j2Dono.golosFora,
    'o jogo 2 mostra a conta dona e os mesmos golos que o dono vê', JSON.stringify(j2));
  const jAdmin = jogos?.find((j) => j.id === jogoAdmin);
  ok(jAdmin?.donoNome === `Segunda ${sufixo}` && jAdmin.local === 'Pavilhão Admin' && jAdmin.eventos === 2 && jAdmin.golosCasa === 0 && jAdmin.golosFora === 0, 'e o jogo da segunda conta aparece com a sua conta', JSON.stringify(jAdmin));
  ok(new Set(jogos?.map((j) => j.donoNome)).size >= 2, 'há jogos de várias contas na mesma lista');
  ok(jogos?.every((j, i) => i === 0 || Date.parse(jogos[i - 1].dataHora) >= Date.parse(j.dataHora)), 'por ordem: o mais recente primeiro');

  // ---- Eventos de um jogo que não é do admin: ver, corrigir e apagar
  const base = `/api/admin/jogos/${jogoAdmin}`;
  const detalheAdmin = await http('GET', base, undefined, admin);
  ok(detalheAdmin.status === 200 && detalheAdmin.json?.id === jogoAdmin && detalheAdmin.json.donoNome === `Segunda ${sufixo}` && detalheAdmin.json.casaId === equipaSegundaId
    && detalheAdmin.json.jogadores?.length >= 4 && typeof detalheAdmin.json.codigo === 'string' && detalheAdmin.json.codigo.length > 0, 'GET jogo: equipas, jogadores, código e nome da conta dona', descricao(detalheAdmin));
  ok((await http('GET', '/api/admin/jogos/99999', undefined, admin)).status === 404, 'jogo que não existe = 404');
  ok((await http('GET', '/api/admin/jogos/99999/eventos', undefined, admin)).status === 404, 'eventos de um jogo que não existe = 404');
  const eventosDoAdmin = await http('GET', `${base}/eventos`, undefined, admin);
  const eventosDoDono = await http('GET', `/api/jogos/${jogoAdmin}/eventos`, undefined, segunda);
  ok(eventosDoAdmin.status === 200 && eventosDoAdmin.texto === eventosDoDono.texto && eventosDoAdmin.json?.length === 2, 'o admin vê os mesmos eventos que o dono', descricao(eventosDoAdmin));
  ok((await http('GET', `/api/jogos/${jogoAdmin}/eventos`, undefined, principal)).status === 404, 'outra conta normal continua a não ver o jogo (404)');
  ok((await http('GET', `/api/jogos/${jogoAdmin}/eventos`, undefined, admin)).status === 404, 'e o admin também não o vê pelas rotas normais: a administração tem as suas rotas');

  const verEventos = async () => (await http('GET', `/api/jogos/${jogoAdmin}/eventos`, undefined, segunda)).json;
  const golosCasa = async () => (await http('GET', `/api/jogos/${jogoAdmin}/estatisticas`, undefined, segunda)).json?.equipas?.find((e) => e.equipaId === equipaSegundaId)?.golos;
  const corrigido = { ...remate, resultado: 'GOLO', jogadorId: lateral2, x: 40.5, y: 22, balizaX: 80, balizaY: 15, segundoJogo: 185, sistemaDefensivo: '6_0' };
  ok((await golosCasa()) === 0, 'antes da correção a casa não tem golos');

  // O que a API recusa (as mesmas regras do dono): nada muda
  const antes = JSON.stringify(await verEventos());
  r = await http('PUT', `${base}/eventos/${idRemate}`, { ...remate, jogadorId: lateralAdv }, admin);
  ok(r.status === 400 && /não pertence à equipa/.test(r.texto), 'corrigir com um jogador da outra equipa = 400', descricao(r));
  r = await http('PUT', `${base}/eventos/${idRemate}`, { ...remate, tipoEvento: 'NAO_EXISTE' }, admin);
  ok(r.status === 400 && /não existe/.test(r.texto), 'corrigir com um tipo que não existe = 400', descricao(r));
  ok(JSON.stringify(await verEventos()) === antes, 'e os eventos ficam como estavam');
  ok((await http('PUT', `${base}/eventos/99999999`, remate, admin)).status === 404, 'corrigir um evento que não existe = 404');
  ok((await http('PUT', '/api/admin/jogos/99999/eventos/1', remate, admin)).status === 404, 'corrigir num jogo que não existe = 404');
  ok((await http('PUT', `/api/admin/jogos/2/eventos/${idRemate}`, remate, admin)).status === 404, 'um evento só se corrige dentro do seu jogo (404)');
  ok((await http('DELETE', `/api/admin/jogos/2/eventos/${idRemate}`, undefined, admin)).status === 404, 'nem se apaga noutro jogo (404)');
  ok(JSON.stringify(await verEventos()) === antes, 'sem registo de nada disto: os eventos continuam iguais');

  // Corrigir: o remate fora passa a golo de outro jogador, e quem tem o dashboard aberto recebe os números novos
  const donoHub = ligarHub(segunda);
  const recebidos = [];
  donoHub.on('EstatisticasAtualizadas', (estado) => recebidos.push(estado));
  await donoHub.start();
  await donoHub.invoke('EntrarNoJogo', jogoAdmin, null);
  r = await http('PUT', `${base}/eventos/${idRemate}`, corrigido, admin);
  ok(r.status === 204, 'o admin corrige o remate de outra conta = 204', descricao(r));
  const e = (await verEventos()).find((x) => x.id === idRemate);
  ok(e?.resultado === 'GOLO' && e.jogadorId === lateral2 && Number(e.x) === 40.5 && Number(e.balizaX) === 80 && e.sistemaDefensivo === '6_0' && e.segundoJogo === 185, 'o dono vê o remate corrigido', JSON.stringify(e));
  ok((await golosCasa()) === 1, 'e as estatísticas contam o golo');
  ok(await ate(() => recebidos.at(-1)?.equipas?.find((q) => q.equipaId === equipaSegundaId)?.golos === 1), 'o dashboard aberto do dono recebe o golo em direto');
  ok((await http('GET', '/api/admin/jogos', undefined, admin)).json?.find((j) => j.id === jogoAdmin)?.golosCasa === 1, 'e a lista de jogos da administração também');
  r = await http('PUT', `${base}/eventos/${idRemate}`, { ...corrigido, resultado: 'POSTE', balizaX: null, balizaY: null, sistemaDefensivo: null }, admin);
  ok(r.status === 204 && (await golosCasa()) === 0, 'corrigir outra vez (de golo para poste) tira o golo');
  await donoHub.stop();

  // Apagar
  ok((await http('DELETE', `${base}/eventos/${idDois}`, undefined, admin)).status === 204 && (await verEventos()).length === 1, 'o admin apaga um evento = 204 (e sai da lista do dono)');
  ok((await http('DELETE', `${base}/eventos/${idDois}`, undefined, admin)).status === 404, 'apagar outra vez = 404');
  ok((await http('DELETE', '/api/admin/jogos/99999/eventos/1', undefined, admin)).status === 404, 'apagar num jogo que não existe = 404');


  // ---- Cópia de segurança (JSON) de uma conta e de um jogo
  const exportarConta = (id, sessao = admin) => http('GET', `/api/admin/utilizadores/${id}/exportar`, undefined, sessao);
  r = await exportarConta(idSegunda);
  const disposicaoConta = r.cabecalhos.get('content-disposition') ?? '';
  ok(r.status === 200 && /application\/json/.test(r.cabecalhos.get('content-type') ?? '') && /no-store/.test(r.cabecalhos.get('cache-control') ?? ''), 'GET exportar conta = 200, em JSON e fora da cache', descricao(r));
  ok(/attachment/.test(disposicaoConta) && new RegExp(`conta-${idSegunda}-segunda-[a-z0-9-]+-\\d{8}-\\d{4}\\.json`).test(disposicaoConta), 'e descarrega-se como ficheiro conta-<id>-<email>-<data>.json', disposicaoConta);
  const copiaConta = r.json;
  ok(copiaConta?.tipo === 'conta' && copiaConta.versao === 1 && typeof copiaConta.exportado_em === 'string' && copiaConta.conta?.email === emailSegunda, 'o ficheiro diz o que é, a versão, quando foi feito e de que conta', JSON.stringify(Object.keys(copiaConta ?? {})));
  ok(!/palavra_passe/.test(r.texto) && !('palavra_passe_hash' in (copiaConta?.conta ?? {})), 'e a palavra-passe (o hash) nunca sai');
  ok(copiaConta?.equipas?.some((e) => e.id === equipaSegundaId) && copiaConta.equipas.some((e) => e.id === adversaria), 'traz as equipas da conta');
  ok(copiaConta?.jogadores?.length >= 4 && copiaConta.jogadores.some((x) => x.id === lateral1), 'e os jogadores');
  ok(copiaConta?.jogos?.some((j) => j.id === jogoAdmin) && copiaConta.eventos?.filter((e) => e.jogo_id === jogoAdmin).length === (await verEventos()).length, 'e os jogos com os eventos (os mesmos que o dono vê)');
  ok(Array.isArray(copiaConta?.convocados) && Array.isArray(copiaConta?.relogios) && Array.isArray(copiaConta?.escudos), 'e a convocatória, os relógios e os escudos (mesmo vazios, como listas)');
  ok(!copiaConta?.equipas?.some((e) => e.dono_id !== null && e.dono_id !== idSegunda), 'sem equipas nem jogos de outras contas');
  ok((await exportarConta(999999)).status === 404, 'exportar uma conta que não existe = 404');
  r = await exportarConta(idAdmin);
  ok(r.status === 200 && r.json?.conta?.email === emailAdmin, 'um admin também se exporta');

  const jogoApagar = (await http('POST', '/api/jogos', { casaId: equipaSegundaId, foraId: adversaria, local: 'Pavilhão Apagar' }, segunda)).json?.id;
  ok(jogoApagar > 0 && (await http('POST', `/api/jogos/${jogoApagar}/eventos`, remate, segunda)).status === 201, 'a segunda conta cria mais um jogo, com um evento', `${jogoApagar}`);
  const daLista = async (id) => (await http('GET', '/api/admin/jogos', undefined, admin)).json?.find((j) => j.id === id);
  r = await http('GET', `/api/admin/jogos/${jogoApagar}/exportar`, undefined, admin);
  const disposicaoJogo = r.cabecalhos.get('content-disposition') ?? '';
  ok(r.status === 200 && /application\/json/.test(r.cabecalhos.get('content-type') ?? '') && /no-store/.test(r.cabecalhos.get('cache-control') ?? ''), 'GET exportar jogo = 200, em JSON e fora da cache', descricao(r));
  ok(new RegExp(`attachment.*jogo-${jogoApagar}-[a-z0-9-]+-vs-adversaria-admin-[a-z0-9-]+-\\d{8}-\\d{4}\\.json`).test(disposicaoJogo), 'e o nome do ficheiro tem o id e as duas equipas', disposicaoJogo);
  ok(r.json?.tipo === 'jogo' && r.json.jogo?.id === jogoApagar && r.json.equipas?.length === 2 && r.json.jogadores?.length >= 4 && r.json.eventos?.length === 1,
    'traz o jogo, as duas equipas, os jogadores e o evento', JSON.stringify(Object.keys(r.json ?? {})));
  ok((await http('GET', '/api/admin/jogos/99999/exportar', undefined, admin)).status === 404, 'exportar um jogo que não existe = 404');

  // ---- Terminar, reabrir e apagar o jogo de outra conta
  const terminar = (id, corpo, sessao = admin) => http('PUT', `/api/admin/jogos/${id}/terminado`, corpo, sessao);
  ok((await terminar(jogoApagar, {})).status === 400, 'terminar sem dizer se termina ou reabre = 400');
  ok((await terminar(99999, { terminado: true })).status === 404, 'terminar um jogo que não existe = 404');
  ok((await daLista(jogoApagar))?.terminadoEm === null, 'o jogo começa por terminar');
  r = await terminar(jogoApagar, { terminado: true });
  ok(r.status === 204 && r.texto === '', 'o admin termina o jogo = 204', descricao(r));
  ok(typeof (await daLista(jogoApagar))?.terminadoEm === 'string', 'e a lista mostra-o terminado');
  r = await terminar(jogoApagar, { terminado: true });
  ok(r.status === 409 && /já estava terminado/.test(r.texto), 'terminar um jogo já terminado = 409', descricao(r));
  r = await terminar(jogoApagar, { terminado: false });
  ok(r.status === 204 && (await daLista(jogoApagar))?.terminadoEm === null, 'reabrir = 204 (e volta a ficar por terminar)', descricao(r));
  r = await terminar(jogoApagar, { terminado: false });
  ok(r.status === 409 && /a decorrer/.test(r.texto), 'reabrir um jogo que já está a decorrer = 409', descricao(r));

  r = await http('DELETE', '/api/admin/jogos/99999', undefined, admin);
  ok(r.status === 404, 'apagar um jogo que não existe = 404', descricao(r));
  ok((await daLista(jogoApagar)) !== undefined, 'e nada foi apagado');
  r = await http('DELETE', `/api/admin/jogos/${jogoApagar}`, undefined, admin);
  ok(r.status === 204 && r.texto === '', 'o admin apaga o jogo = 204', descricao(r));
  ok((await daLista(jogoApagar)) === undefined && (await http('GET', `/api/admin/jogos/${jogoApagar}`, undefined, admin)).status === 404, 'o jogo sai da lista');
  ok(!(await http('GET', '/api/jogos', undefined, segunda)).json?.some((j) => j.id === jogoApagar), 'e a conta dona também já não o tem');
  ok((await http('GET', '/api/equipas', undefined, segunda)).json?.some((e) => e.id === equipaSegundaId) && (await verEventos()).length === 1, 'mas as equipas e o outro jogo (com o seu evento) ficam');
  ok((await http('DELETE', `/api/admin/jogos/${jogoApagar}`, undefined, admin)).status === 404, 'apagar outra vez = 404');

  // ---- Registo de alterações
  const respostaRegisto = await http('GET', '/api/admin/registo', undefined, admin);
  const registo = respostaRegisto.json;
  ok(respostaRegisto.status === 200 && Array.isArray(registo) && /no-store/.test(respostaRegisto.cabecalhos.get('cache-control') ?? ''), 'GET registo = 200 (fora da cache)', descricao(respostaRegisto));
  ok(registo?.every((l) => JSON.stringify(Object.keys(l).sort()) === '["acao","autorNome","detalhe","id","jogoId","quando","tipo"]'), 'cada linha traz quem, quando, o quê e o detalhe', JSON.stringify(registo?.[0]));
  ok(registo?.every((l, i) => i === 0 || Date.parse(registo[i - 1].quando) >= Date.parse(l.quando)), 'o mais recente primeiro');
  const linha = (acao, parte, extra = () => true) => registo?.find((l) => l.acao === acao && l.detalhe.includes(parte) && extra(l));
  ok(linha('Papel alterado', `${emailSegunda}: Normal passou a Admin`, (l) => l.autorNome === nomeAdmin && l.tipo === 'conta'), 'o registo tem: papel dado à segunda conta, por quem');
  ok(linha('Papel alterado', `${emailSegunda}: Admin passou a Normal`, (l) => l.autorNome === nomeAdmin), 'e o papel tirado');
  ok(linha('Papel alterado', `${emailAdmin}: Normal passou a Admin (configuração)`, (l) => l.autorNome === 'Sistema' && l.tipo === 'conta'), 'e a promoção do email da configuração (feita pelo Sistema)');
  ok(linha('Papel alterado', `${emailAdmin}: Admin passou a Normal`, (l) => l.autorNome === `Segunda ${sufixo}`), 'e o admin que tirou o papel a outro');
  ok(linha('Conta desativada', emailVitima, (l) => l.autorNome === nomeAdmin && l.tipo === 'conta' && l.jogoId === null), 'a conta desativada');
  ok(linha('Conta ativada', emailVitima, (l) => l.autorNome === nomeAdmin), 'a conta ativada');
  ok(linha('Ligação para repor a palavra-passe enviada', emailVitima, (l) => l.autorNome === nomeAdmin), 'a ligação para repor a palavra-passe');
  const eliminadaNoRegisto = linha('Conta eliminada', emailAEliminar, (l) => l.autorNome === nomeAdmin && l.tipo === 'conta' && l.jogoId === null);
  ok(!!eliminadaNoRegisto && eliminadaNoRegisto.detalhe.includes('(Eliminar)') && eliminadaNoRegisto.detalhe.includes('2 equipas, 1 jogador e 1 jogo eliminados'),
    'a conta eliminada fica no registo, com quem era e o que saiu com ela', eliminadaNoRegisto?.detalhe);
  ok(!registo?.some((l) => l.acao === 'Conta eliminada' && !l.detalhe.includes(emailAEliminar)), 'e só há essa conta eliminada (as recusadas não deixam linha)');
  const corrigida = linha('Evento corrigido', `conta Segunda ${sufixo}`, (l) => l.jogoId === jogoAdmin && l.detalhe.includes('resultado de Fora para Golo'));
  ok(!!corrigida && corrigida.tipo === 'evento' && corrigida.autorNome === nomeAdmin && corrigida.detalhe.includes('jogador de #71 Rui Admin para #72 Tiago Admin')
    && corrigida.detalhe.includes('tempo de 1.ª 02:00 para 1.ª 03:05') && corrigida.detalhe.includes('defesa do adversário de não indicado para 6:0'), 'a correção do evento diz o que mudou (de quê para quê)', corrigida?.detalhe);
  ok(!!linha('Evento corrigido', 'resultado de Golo para Poste', (l) => l.jogoId === jogoAdmin), 'e cada correção tem a sua linha');
  const apagada = linha('Evento apagado', `conta Segunda ${sufixo}`, (l) => l.jogoId === jogoAdmin);
  ok(!!apagada && apagada.tipo === 'evento' && /2 minutos/.test(apagada.detalhe) && apagada.detalhe.includes('#5 Nuno Admin') && apagada.detalhe.includes('2.ª 35:00'), 'o evento apagado fica descrito no registo', apagada?.detalhe);
  ok(registo?.filter((l) => l.acao === 'Evento corrigido').length === 2, 'e as correções recusadas não deixam linha (só as duas que se fizeram)');

  const nomeEditado = linha('Conta editada', emailEditar, (l) => l.tipo === 'conta' && l.autorNome === nomeAdmin && l.jogoId === null && l.detalhe.includes('nome de Editar para Editar Novo'));
  ok(!!nomeEditado && !nomeEditado.detalhe.includes('email de'), 'a edição do nome fica no registo, só com o nome', nomeEditado?.detalhe);
  const emailEditadoNoRegisto = linha('Conta editada', emailEditar, (l) => l.detalhe.includes(`email de ${emailEditar} para ${emailEditado}`));
  ok(!!emailEditadoNoRegisto && emailEditadoNoRegisto.detalhe.includes('volta a ficar por confirmar'), 'e a do email diz de qual para qual (e que ficou por confirmar)', emailEditadoNoRegisto?.detalhe);
  ok(registo?.filter((l) => l.acao === 'Conta editada').length === 2, 'e as edições recusadas não deixam linha (só as duas que se fizeram)');
  const terminada = linha('Jogo terminado', `conta Segunda ${sufixo}`, (l) => l.tipo === 'jogo' && l.jogoId === jogoApagar && l.autorNome === nomeAdmin);
  const reaberta = linha('Jogo reaberto', `conta Segunda ${sufixo}`, (l) => l.tipo === 'jogo' && l.jogoId === jogoApagar);
  ok(!!terminada && !!reaberta && terminada.detalhe === `${equipaSegunda} vs Adversária Admin ${sufixo} (conta Segunda ${sufixo})`, 'terminar e reabrir o jogo ficam no registo, com as equipas e a conta dona', terminada?.detalhe);
  const jogoApagadoNoRegisto = linha('Jogo apagado', `conta Segunda ${sufixo}`, (l) => l.tipo === 'jogo' && l.jogoId === null);
  ok(!!jogoApagadoNoRegisto && jogoApagadoNoRegisto.detalhe.includes('1 evento apagado'), 'e o jogo apagado, com quantos eventos tinha (e sem ligação para um jogo que já não existe)', jogoApagadoNoRegisto?.detalhe);
  ok(registo?.filter((l) => l.tipo === 'jogo').length === 3, 'só há essas três linhas de jogos (as ações recusadas não deixam linha)');

  const soEventos = (await http('GET', '/api/admin/registo?tipo=evento', undefined, admin)).json;
  const soContas = (await http('GET', '/api/admin/registo?tipo=conta', undefined, admin)).json;
  const soJogos = (await http('GET', '/api/admin/registo?tipo=jogo', undefined, admin)).json;
  ok(soEventos?.length > 0 && soEventos.every((l) => l.tipo === 'evento') && soContas?.length > 0 && soContas.every((l) => l.tipo === 'conta') && soJogos?.length > 0 && soJogos.every((l) => l.tipo === 'jogo')
    && soEventos.length + soContas.length + soJogos.length === registo?.length,
    '?tipo=evento, ?tipo=conta e ?tipo=jogo separam as linhas (e juntas dão o registo todo)', `${soEventos?.length} + ${soContas?.length} + ${soJogos?.length} / ${registo?.length}`);
  r = await http('GET', '/api/admin/registo?tipo=outro', undefined, admin);
  ok(r.status === 400 && typeof r.json?.erro === 'string', '?tipo=outro = 400', descricao(r));

  ok((await http('GET', '/api/admin/registo', undefined, segunda)).status === 403, 'no fim a segunda conta continua sem acesso ao registo (403)');
});

// ----------------------------------------------------------------------
console.log('');
fs.writeFileSync(path.join(EXCEL_DIR, 'integracao.txt'), linhas.join('\n') + '\n');
if (falhas.length) {
  console.log(`${falhas.length} verificação(ões) falharam:\n- ${falhas.join('\n- ')}`);
  // Anotação visível na página da execução do GitHub Actions
  const texto = falhas.slice(0, 25).join('%0A').replaceAll('\r', '').replaceAll('\n', '%0A');
  console.log(`::error title=Teste de integração da API::${texto}`);
  process.exit(1);
}
console.log(`Todas as ${linhas.length} verificações passaram.`);
