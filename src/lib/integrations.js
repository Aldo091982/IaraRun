'use strict';
/**
 * Integrações configuradas pela administração (tela Administração › Integrações).
 *
 * - Cada integração é guardada na tabela settings com a chave "integration:<id>".
 * - Senhas, tokens e chaves secretas são criptografados (AES-256-GCM) antes de ir para o banco
 *   e nunca voltam para a tela: o formulário só mostra "configurado".
 * - Chave de criptografia: SETTINGS_ENCRYPTION_KEY, ou derivada do SESSION_SECRET.
 *   Se essa chave mudar, os segredos salvos deixam de abrir e precisam ser informados de novo.
 * - Valor salvo na tela tem prioridade; campo vazio volta a usar o valor do ambiente (.env).
 * - Depois de salvar, a configuração vale na hora (config.recompute), sem reiniciar.
 */
const crypto = require('node:crypto');
const db = require('../db');
const config = require('../config');

const KEY = crypto.createHash('sha256').update(`integrations:v1:${process.env.SETTINGS_ENCRYPTION_KEY || config.sessionSecret}`).digest();

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const data = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return { enc: 1, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
}
function decrypt(box) {
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', KEY, Buffer.from(box.iv, 'base64'));
    d.setAuthTag(Buffer.from(box.tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(box.data, 'base64')), d.final()]).toString('utf8');
  } catch { return null; } // chave mudou ou valor adulterado: tratado como não configurado
}
/** Objeto inteiro criptografado para guardar numa coluna de texto (dados bancários, tokens, certificados). */
const seal = (obj) => JSON.stringify(encrypt(JSON.stringify(obj)));
function unseal(text) {
  if (!text) return null;
  try { const plain = decrypt(JSON.parse(text)); return plain == null ? null : JSON.parse(plain); } catch { return null; }
}

/**
 * Campos de cada integração. "target" é o caminho em config (seção.campo).
 * type: text | secret | select | checkboxes | number | email
 */
const SPEC = [
  { id: 'mercadopago', title: 'Mercado Pago', group: 'Pagamentos', help: 'Painel do desenvolvedor do Mercado Pago › Suas integrações › Credenciais. Use credenciais de teste (TEST-) para homologar. Notificações (webhook): {BASE}/webhooks/mercadopago, tópico Pagamentos. Conexão das contas dos organizadores (marketplace/OAuth): use o client id e o client secret do mesmo aplicativo e cadastre nele a URL de redirecionamento {BASE}/organizador/recebimentos/mercadopago/retorno. Quem recebe o dinheiro é escolhido por cada organizador; regras e comissão em Administração › Recebimentos e repasses.',
    fields: [
      { name: 'access_token', label: 'Access token', type: 'secret', target: 'mp.accessToken', hint: 'Começa com TEST- (testes) ou APP_USR- (produção). É a conta da plataforma.' },
      { name: 'webhook_secret', label: 'Chave secreta das notificações (webhook)', type: 'secret', target: 'mp.webhookSecret', hint: 'A mesma chave confere as notificações das contas conectadas dos organizadores.' },
      { name: 'collector_id', label: 'ID da conta recebedora (opcional)', type: 'text', target: 'mp.collectorId', hint: 'Confere se cada pagamento foi para a conta certa.' },
      { name: 'client_id', label: 'Client ID do aplicativo (conexão das contas dos organizadores)', type: 'text', token: true, target: 'mp.clientId', hint: 'Suas integrações › aplicativo › Credenciais de produção › Client ID.' },
      { name: 'client_secret', label: 'Client secret do aplicativo', type: 'secret', token: true, target: 'mp.clientSecret' },
    ] },
  { id: 'paypal', title: 'PayPal', group: 'Pagamentos', help: 'developer.paypal.com › Apps & Credentials. Webhook: {BASE}/webhooks/paypal com os eventos CHECKOUT.ORDER.APPROVED e PAYMENT.CAPTURE.*.',
    fields: [
      { name: 'client_id', label: 'Client ID', type: 'text', token: true, target: 'paypal.clientId' },
      { name: 'client_secret', label: 'Secret', type: 'secret', token: true, target: 'paypal.clientSecret' },
      { name: 'env', label: 'Ambiente', type: 'select', target: 'paypal.env', options: [['sandbox', 'Sandbox (testes)'], ['live', 'Produção']] },
      { name: 'webhook_id', label: 'ID do webhook', type: 'text', target: 'paypal.webhookId' },
      { name: 'merchant_id', label: 'Merchant ID esperado (opcional)', type: 'text', target: 'paypal.merchantId' },
    ] },
  { id: 'picpay', title: 'PicPay', group: 'Pagamentos', help: 'Painel do lojista PicPay e-commerce. Callback: {BASE}/webhooks/picpay. O PicPay não tem ambiente de testes público: credenciais configuradas cobram de verdade.',
    fields: [
      { name: 'token', label: 'x-picpay-token', type: 'secret', target: 'picpay.token' },
      { name: 'seller_token', label: 'x-seller-token', type: 'secret', target: 'picpay.sellerToken' },
    ] },
  { id: 'pix_bank', title: 'Pix direto no banco', group: 'Pagamentos', multipart: true,
    help: 'Cobrança Pix com QR Code e confirmação automática pela API Pix padrão do Banco Central (OAuth2 + certificado mTLS). O dinheiro cai na conta da chave Pix informada. Webhook: registrado pelo botão abaixo em {BASE}/webhooks/pix/<banco> (o banco anexa /pix). Mesmo com webhook, cada pagamento é confirmado consultando a cobrança no banco. Cora: em breve (API própria, ainda não integrada). Nubank não oferece API Pix pública para empresas.',
    fields: [
      { name: 'bank', label: 'Banco', type: 'select', target: 'pixBank.bank', options: [['', 'Desativado'], ['inter', 'Banco Inter'], ['sicoob', 'Sicoob'], ['bb', 'Banco do Brasil'], ['itau', 'Itaú'], ['santander', 'Santander'], ['efi', 'Efí (antiga Gerencianet)']] },
      { name: 'env', label: 'Ambiente', type: 'select', target: 'pixBank.env', options: [['sandbox', 'Homologação (sandbox do banco)'], ['production', 'Produção']] },
      { name: 'client_id', label: 'Client ID', type: 'text', token: true, target: 'pixBank.clientId' },
      { name: 'client_secret', label: 'Client secret', type: 'secret', token: true, target: 'pixBank.clientSecret', hint: 'Cole só o código, sem espaços nem outros textos (no Banco Inter tem 36 caracteres, no mesmo formato do Client ID). Sicoob normalmente não usa secret: deixe vazio.' },
      { name: 'cert_type', label: 'Tipo de certificado', type: 'select', target: 'pixBank.certType', options: [['pem', 'Arquivos .crt/.pem + .key'], ['pfx', 'Arquivo .pfx/.p12 (com senha opcional)']] },
      { name: 'cert', label: 'Certificado (.crt/.pem/.cer)', type: 'file', accept: '.crt,.pem,.cer,.der', target: 'pixBank.cert', kind: 'cert' },
      { name: 'key', label: 'Chave privada (.key)', type: 'file', accept: '.key,.pem,.der', target: 'pixBank.key', kind: 'key' },
      { name: 'pfx', label: 'Certificado .pfx/.p12', type: 'file', accept: '.pfx,.p12', target: 'pixBank.pfx', kind: 'pfx' },
      { name: 'pfx_pass', label: 'Senha do .pfx/.p12', type: 'secret', target: 'pixBank.pfxPass' },
      { name: 'pix_key', label: 'Chave Pix recebedora', type: 'text', target: 'pixBank.pixKey', hint: 'Chave cadastrada na mesma conta das credenciais (CNPJ, e-mail, telefone ou aleatória).' },
      { name: 'account', label: 'Conta corrente (Inter: x-conta-corrente)', type: 'text', target: 'pixBank.account' },
      { name: 'app_key', label: 'Developer application key (Banco do Brasil)', type: 'secret', target: 'pixBank.appKey' },
      { name: 'base_url', label: 'Endereço da API Pix (opcional: substitui a sugestão)', type: 'text', target: 'pixBank.baseUrl' },
      { name: 'token_url', label: 'Endereço do token (opcional: substitui a sugestão)', type: 'text', target: 'pixBank.tokenUrl' },
      { name: 'scopes', label: 'Escopos (opcional: substitui a sugestão)', type: 'text', target: 'pixBank.scopes' },
    ] },
  { id: 'payment_methods', title: 'Meios oferecidos ao atleta', group: 'Pagamentos', help: 'Escolha quais meios aparecem na tela de pagamento, entre os que estiverem configurados.',
    fields: [
      { name: 'methods', label: 'Meios de pagamento', type: 'checkboxes', target: 'paymentMethods', options: [['mercadopago', 'Mercado Pago'], ['pix_bank', 'Pix direto no banco'], ['paypal', 'PayPal'], ['picpay', 'PicPay']] },
    ] },
  { id: 'mail', title: 'E-mail (servidor SMTP)', group: 'Mensagens', help: 'Use o SMTP do seu provedor (Google Workspace, Microsoft 365, Amazon SES, SendGrid, Brevo, Mailgun, Hostgator...). Sem servidor configurado, as mensagens ficam registradas, mas não são enviadas.',
    fields: [
      { name: 'smtp_host', label: 'Servidor SMTP', type: 'text', target: 'mail.smtpHost', placeholder: 'smtp.seuprovedor.com.br' },
      { name: 'smtp_port', label: 'Porta', type: 'number', target: 'mail.smtpPort', placeholder: '587' },
      { name: 'smtp_secure', label: 'Segurança', type: 'select', target: 'mail.smtpSecure', options: [['starttls', 'STARTTLS (porta 587)'], ['tls', 'SSL/TLS (porta 465)'], ['none', 'Sem criptografia (não recomendado)']] },
      { name: 'smtp_user', label: 'Usuário', type: 'text', target: 'mail.smtpUser' },
      { name: 'smtp_pass', label: 'Senha', type: 'secret', target: 'mail.smtpPass' },
      { name: 'from', label: 'Remetente', type: 'text', target: 'mail.from', placeholder: 'IaraRun <nao-responda@seudominio.com.br>', hint: 'O domínio do remetente precisa estar autorizado no provedor (SPF/DKIM) para não cair no spam.' },
    ] },
  { id: 'messaging', title: 'SMS e WhatsApp (Twilio)', group: 'Mensagens', help: 'console.twilio.com › Account Info. WhatsApp exige número aprovado pela Meta; mensagens iniciadas pela plataforma fora da janela de 24 h precisam de modelo (template) aprovado. Só recebe quem autorizou nas preferências.',
    fields: [
      { name: 'provider', label: 'Provedor', type: 'select', target: 'messaging.provider', options: [['', 'Desativado'], ['twilio', 'Twilio (SMS e WhatsApp)']] },
      { name: 'account_sid', label: 'Account SID', type: 'text', target: 'messaging.twilioSid' },
      { name: 'auth_token', label: 'Auth token', type: 'secret', target: 'messaging.twilioToken' },
      { name: 'sms_from', label: 'Número de envio de SMS', type: 'text', target: 'messaging.smsFrom', placeholder: '+5511999990000' },
      { name: 'whatsapp_from', label: 'Número do WhatsApp', type: 'text', target: 'messaging.whatsappFrom', placeholder: '+5511999990000' },
    ] },
  { id: 'google', title: 'Entrar com o Google', group: 'Acesso', help: 'Google Cloud Console › APIs e serviços › Credenciais › ID do cliente OAuth (aplicativo da Web). URI de redirecionamento autorizado: {BASE}/entrar/google/retorno.',
    fields: [
      { name: 'client_id', label: 'ID do cliente', type: 'text', token: true, target: 'google.clientId' },
      { name: 'client_secret', label: 'Chave secreta do cliente', type: 'secret', token: true, target: 'google.clientSecret' },
    ] },
  { id: 'cnpj', title: 'Consulta de CNPJ', group: 'Cadastro', help: 'Preenche razão social, nome fantasia, situação cadastral, CNAE e endereço a partir do CNPJ. BrasilAPI é gratuita e não pede token; a ReceitaWS aceita token opcional (plano pago); em "Outro fornecedor" use {cnpj} no endereço, por exemplo https://api.fornecedor.com/v1/cnpj/{cnpj} (somente https://; redirecionamentos não são seguidos). São dados públicos repassados por terceiros: não é validação direta junto à Receita Federal.',
    fields: [
      { name: 'provider', label: 'Consulta automática', type: 'select', target: 'cnpj.provider', options: [['', 'Desativada (preenchimento manual)'], ['brasilapi', 'BrasilAPI (gratuita) — recomendado'], ['receitaws', 'ReceitaWS'], ['http', 'Outro fornecedor por API']] },
      { name: 'url', label: 'Endereço da API (só para "Outro fornecedor")', type: 'text', target: 'cnpj.url' },
      { name: 'token', label: 'Token (ReceitaWS opcional; outro fornecedor)', type: 'secret', target: 'cnpj.token' },
      { name: 'name', label: 'Nome do fornecedor (só para "Outro fornecedor")', type: 'text', target: 'cnpj.name' },
    ] },
  { id: 'cep', title: 'Consulta de CEP', group: 'Cadastro', help: 'Preenche logradouro, bairro, cidade e UF a partir do CEP, usando a ViaCEP e, se ela falhar, a BrasilAPI. Serviços gratuitos, sem token.',
    fields: [
      { name: 'provider', label: 'Consulta automática', type: 'select', target: 'cep.provider', options: [['', 'Desativada (preenchimento manual)'], ['viacep', 'Ativada (ViaCEP, com reserva na BrasilAPI)']] },
    ] },
  { id: 'youtube', title: 'YouTube', group: 'Conteúdo', help: 'Permite que os organizadores mostrem vídeos do YouTube na página do evento (até 5 por evento, com carregamento leve pelo youtube-nocookie.com). A chave da YouTube Data API v3 é opcional: com ela, cada vídeo é conferido ao salvar (se existe e é público) e o título é preenchido; sem ela, o vídeo é aceito pelo endereço sem conferência. Google Cloud Console › APIs e serviços › ative "YouTube Data API v3" › Credenciais › Chave de API (restrinja à YouTube Data API v3).',
    fields: [
      { name: 'enabled', label: 'Vídeos nos eventos', type: 'select', target: 'youtube.enabled', options: [['on', 'Ativados'], ['', 'Desativados (vídeos ocultos e bloco removido do assistente)']] },
      { name: 'api_key', label: 'Chave da YouTube Data API v3 (opcional)', type: 'secret', target: 'youtube.apiKey', hint: 'Começa com AIza. Usada só no servidor, nunca enviada ao navegador.' },
    ] },
  { id: 'analytics', title: 'Medição (Google Analytics e Meta Pixel)', group: 'Marketing', help: 'Só é carregada para visitantes que aceitarem os cookies de medição.',
    fields: [
      { name: 'ga', label: 'ID do Google Analytics', type: 'text', target: 'analytics.ga', placeholder: 'G-XXXXXXXXXX' },
      { name: 'meta_pixel', label: 'ID do Meta Pixel', type: 'text', target: 'analytics.metaPixel' },
    ] },
  // ---------- Central de IA (tela própria: Administração › Integrações › Central de IA) ----------
  { id: 'ai_anthropic', title: 'Claude (Anthropic)', group: 'Inteligência artificial', page: 'ia', provider: 'anthropic',
    help: 'console.anthropic.com › API keys. Aceita PDF e imagens, com saída estruturada em JSON pelo próprio modelo. Com a reserva automática ligada, se o modelo recusar por política a própria Anthropic tenta o modelo substituto padrão (recurso beta "server-side fallback").',
    fields: [
      { name: 'enabled', label: 'Situação', type: 'select', target: 'ai.anthropic.enabled', options: [['on', 'Ativo'], ['', 'Inativo']] },
      { name: 'api_key', label: 'Chave da API da Anthropic', type: 'secret', target: 'ai.anthropic.apiKey', hint: 'Começa com sk-ant-. Fica só no servidor, criptografada; nunca volta para a tela.' },
      { name: 'model', label: 'Modelo', type: 'text', target: 'ai.anthropic.model', placeholder: 'claude-opus-5-5', hint: 'Padrão: claude-opus-5-5. "Listar modelos" mostra os disponíveis na sua conta.', datalist: 'anthropic' },
      { name: 'server_fallback', label: 'Reserva automática da Anthropic (quando o modelo recusa)', type: 'select', target: 'ai.anthropic.serverFallback', options: [['on', 'Ativada (recomendado)'], ['', 'Desativada']] },
    ] },
  { id: 'ai_openai', title: 'OpenAI', group: 'Inteligência artificial', page: 'ia', provider: 'openai',
    help: 'platform.openai.com › API keys. Usa a Responses API com saída estruturada (JSON Schema estrito) e store=false (a resposta não fica guardada na OpenAI para consulta posterior). Aceita PDF e imagens, conforme o modelo escolhido.',
    fields: [
      { name: 'enabled', label: 'Situação', type: 'select', target: 'ai.openai.enabled', options: [['on', 'Ativo'], ['', 'Inativo']] },
      { name: 'api_key', label: 'Chave da API da OpenAI', type: 'secret', target: 'ai.openai.apiKey', hint: 'Começa com sk-. Fica só no servidor, criptografada.' },
      { name: 'model', label: 'Modelo (obrigatório)', type: 'text', target: 'ai.openai.model', placeholder: 'ex.: gpt-4o-mini — use "Listar modelos"', hint: 'Informe o nome exato de um modelo da sua conta. Para documentos, escolha um modelo que leia imagens e PDF.', datalist: 'openai' },
    ] },
  { id: 'ai_gemini', title: 'Google Gemini', group: 'Inteligência artificial', page: 'ia', provider: 'gemini',
    help: 'aistudio.google.com › Get API key (ou Google Cloud com a Generative Language API ativada). Aceita PDF e imagens. Atenção: no nível gratuito da API o Google pode usar o conteúdo enviado para melhorar os produtos dele; para dados pessoais, use um projeto com faturamento ativo.',
    fields: [
      { name: 'enabled', label: 'Situação', type: 'select', target: 'ai.gemini.enabled', options: [['on', 'Ativo'], ['', 'Inativo']] },
      { name: 'api_key', label: 'Chave da API do Gemini', type: 'secret', target: 'ai.gemini.apiKey', hint: 'Começa com AIza. Enviada só no cabeçalho x-goog-api-key, a partir do servidor.' },
      { name: 'model', label: 'Modelo (obrigatório)', type: 'text', target: 'ai.gemini.model', placeholder: 'ex.: gemini-2.5-flash — use "Listar modelos"', datalist: 'gemini' },
    ] },
  { id: 'ai_compat', title: 'Compatível com OpenAI (DeepSeek, Groq, OpenRouter, Ollama...)', group: 'Inteligência artificial', page: 'ia', provider: 'compat',
    help: 'Qualquer serviço com a rota /chat/completions no formato da OpenAI. A URL base precisa ser https:// e pública (endereços locais, IPs privados e redirecionamentos são bloqueados), por exemplo https://api.deepseek.com/v1, https://api.groq.com/openai/v1 ou https://openrouter.ai/api/v1. Ollama só se estiver publicado em https, com acesso restrito. Não lê PDF; imagens só se marcar abaixo que o modelo aceita.',
    validate(next) { if (next.base_url) { try { next.base_url = require('./ai').checkBaseUrl(next.base_url); } catch (e) { throw new (require('./util').UserError)(e.message); } } },
    fields: [
      { name: 'enabled', label: 'Situação', type: 'select', target: 'ai.compat.enabled', options: [['on', 'Ativo'], ['', 'Inativo']] },
      { name: 'name', label: 'Nome do serviço (aparece nas telas)', type: 'text', target: 'ai.compat.name', placeholder: 'DeepSeek' },
      { name: 'base_url', label: 'URL base (https://)', type: 'text', target: 'ai.compat.baseUrl', placeholder: 'https://api.deepseek.com/v1' },
      { name: 'api_key', label: 'Chave da API', type: 'secret', target: 'ai.compat.apiKey', hint: 'Enviada como Bearer só a partir do servidor. Deixe vazio se o serviço não exigir.' },
      { name: 'model', label: 'Modelo (obrigatório)', type: 'text', target: 'ai.compat.model', placeholder: 'ex.: deepseek-chat — use "Listar modelos"', datalist: 'compat' },
      { name: 'vision', label: 'O modelo aceita imagens?', type: 'select', target: 'ai.compat.vision', options: [['', 'Não (somente texto)'], ['on', 'Sim, aceita imagens']] },
      { name: 'json_mode', label: 'Modo JSON', type: 'select', target: 'ai.compat.jsonMode', options: [['on', 'Pedir JSON (response_format json_object)'], ['', 'Não enviar response_format (só instrução no texto)']], hint: 'Desative se o serviço recusar o parâmetro response_format.' },
    ] },
  ...[
    ['doc_analysis', 'Análise de documentos'], ['content', 'Assistente de conteúdo'], ['promo', 'Agente de divulgação'], ['support', 'Atendente virtual'],
  ].map(([fn, title]) => {
    const DEFAULT_LIMITS = Object.fromEntries(['doc_analysis', 'content', 'promo', 'support'].map((k) => [k, Number(config.envBaseline?.ai?.fn?.[k]?.limit ?? config.ai.fn[k].limit) || 0]));
    const prov = [['anthropic', 'Claude (Anthropic)'], ['openai', 'OpenAI'], ['gemini', 'Google Gemini'], ['compat', 'Compatível com OpenAI']];
    return {
      id: `ai_fn_${fn}`, title, group: 'Inteligência artificial', page: 'ia', feature: fn, help: '',
      validate(next) { if (next.fallback && next.fallback === next.primary) next.fallback = ''; },
      fields: [
        { name: 'enabled', label: 'Função', type: 'select', target: `ai.fn.${fn}.enabled`, options: [['', 'Desativada'], ['on', 'Ativada']] },
        { name: 'primary', label: 'Provedor principal', type: 'select', target: `ai.fn.${fn}.primary`, options: prov },
        { name: 'fallback', label: 'Provedor de reserva (se o principal falhar)', type: 'select', target: `ai.fn.${fn}.fallback`, options: [['', 'Sem reserva'], ...prov] },
        { name: 'limit', label: 'Limite mensal de chamadas por organização', type: 'number', target: `ai.fn.${fn}.limit`, placeholder: DEFAULT_LIMITS[fn] ? `padrão: ${DEFAULT_LIMITS[fn]}` : 'sem limite',
          hint: `${DEFAULT_LIMITS[fn] ? `Vazio = padrão da plataforma (${DEFAULT_LIMITS[fn]} por organização por mês).` : 'Vazio = sem limite.'} Conta cada uso no mês (inclusive os que falharam), no horário de Brasília.` },
        { name: 'global_limit', label: 'Teto mensal total da plataforma (todas as organizações somadas)', type: 'number', max: 10_000_000, target: `ai.fn.${fn}.globalLimit`, placeholder: 'sem teto total',
          hint: 'Protege o custo total mesmo com muitas organizações. Ao chegar no teto, a função para até o mês seguinte para todos. Vazio = sem teto total.' },
        ...(fn === 'doc_analysis' ? [{ name: 'auto', label: 'Analisar automaticamente ao receber', type: 'select', target: 'ai.fn.doc_analysis.auto', options: [['', 'Não (só pelo botão "Analisar com IA")'], ['on', 'Sim, logo após o envio do documento']] }] : []),
      ],
    };
  }),
];
const byId = Object.fromEntries(SPEC.map((s) => [s.id, s]));

const getPath = (obj, p) => p.split('.').reduce((o, k) => o?.[k], obj);
function setPath(obj, p, v) { const ks = p.split('.'); const last = ks.pop(); const o = ks.reduce((x, k) => x[k], obj); o[last] = v; }

/** Lê do banco os valores salvos (segredos decifrados). */
async function stored(id) {
  const row = await db.one('SELECT value FROM settings WHERE "key"=?', `integration:${id}`);
  if (!row) return {};
  const raw = JSON.parse(row.value);
  const out = {};
  for (const [k, v] of Object.entries(raw)) out[k] = v && typeof v === 'object' && v.enc ? decrypt(v) : v;
  return out;
}

/**
 * A antiga integração "Análise de documentos com IA" (settings integration:doc_ai: chave da Anthropic,
 * ativada, analisar automaticamente) passa para a Central de IA: a chave vai para o provedor Claude
 * (ai_anthropic, copiada ainda cifrada) e ativada/automática para a função doc_analysis.
 * O registro antigo não é apagado: é renomeado para integration_legacy:doc_ai (nada se perde e a
 * migração não roda de novo). Valores já salvos na estrutura nova não são sobrescritos.
 */
async function migrateLegacyDocAi() {
  if (!await db.one('SELECT 1 FROM settings WHERE "key"=?', 'integration:doc_ai')) return;
  await db.tx(async () => {
    const row = await db.one('SELECT value FROM settings WHERE "key"=? FOR UPDATE', 'integration:doc_ai');
    if (!row) return; // outra instância já migrou
    const legacy = JSON.parse(row.value || '{}') || {};
    const read = async (k) => { const r = await db.one('SELECT value FROM settings WHERE "key"=?', k); return r ? JSON.parse(r.value) : null; };
    const anth = await read('integration:ai_anthropic') || {};
    if (legacy.api_key && !anth.api_key) await db.setSetting('integration:ai_anthropic', { ...anth, api_key: legacy.api_key });
    const fn = await read('integration:ai_fn_doc_analysis') || {};
    const nextFn = { primary: 'anthropic', ...fn };
    if ('enabled' in legacy && !('enabled' in fn)) nextFn.enabled = legacy.enabled;
    if ('auto' in legacy && !('auto' in fn)) nextFn.auto = legacy.auto;
    await db.setSetting('integration:ai_fn_doc_analysis', nextFn);
    await db.run('DELETE FROM settings WHERE "key"=?', 'integration_legacy:doc_ai');
    await db.run('UPDATE settings SET "key"=? WHERE "key"=?', 'integration_legacy:doc_ai', 'integration:doc_ai');
    await db.run('INSERT INTO audit_log(action,entity,entity_id,detail) VALUES(?,?,?,?)', 'integration.migrated', 'integration', 'doc_ai',
      JSON.stringify({ to: ['ai_anthropic', 'ai_fn_doc_analysis'], api_key: legacy.api_key ? 'definido' : 'vazio', enabled: legacy.enabled ?? 'ambiente', auto: legacy.auto ?? 'ambiente' }));
  });
}

/** Aplica em config: começa dos valores do ambiente e sobrepõe o que foi salvo na tela. */
async function load() {
  try { await migrateLegacyDocAi(); } catch (e) { console.error('[integrações] migração da análise de documentos:', e.message); }
  // 1) lê tudo do banco; 2) monta a configuração nova à parte; 3) aplica de uma vez, sem await no meio
  const all = {};
  for (const s of SPEC) { try { all[s.id] = await stored(s.id); } catch (e) { console.error(`[integrações] ${s.id} ilegível:`, e.message); all[s.id] = {}; } }
  const next = JSON.parse(JSON.stringify(config.envBaseline));
  for (const s of SPEC) {
    const vals = all[s.id];
    for (const f of s.fields) {
      if (!(f.name in vals)) continue; // não salvo na tela: vale o ambiente
      const v = vals[f.name];
      if (v === null || v === undefined) continue; // segredo ilegível
      if (v === '' && f.type !== 'select') continue; // texto vazio: vale o ambiente; select vazio = "Desativado" explícito
      setPath(next, f.target, f.type === 'number' ? Number(v) : v);
    }
  }
  for (const sec of config.INTEGRATION_SECTIONS) Object.assign(config[sec], next[sec]);
  config.paymentMethods = next.paymentMethods;
  try { config.pixBankVerified = await db.setting('pixbank:verified', null); } catch { config.pixBankVerified = null; }
  config.recompute();
}

/**
 * Salva uma integração vinda do formulário.
 * Segredo em branco mantém o atual; marcar "remover" apaga o valor salvo.
 */
/**
 * Confere o conteúdo de um certificado/chave enviado; devolve base64 ou lança erro legível.
 * A conexão mTLS do Node só aceita certificado e chave em PEM: arquivos em DER (binário, comum em
 * .cer/.crt e .key exportados por alguns bancos) são convertidos para PEM antes de guardar.
 * Um PEM com a cadeia do certificado (vários blocos) é guardado como veio.
 */
const isPem = (buf) => buf.toString('latin1').includes('-----BEGIN');
function derPrivateKey(buf) {
  for (const type of ['pkcs8', 'pkcs1', 'sec1']) { try { return crypto.createPrivateKey({ key: buf, format: 'der', type }); } catch { /* tenta o próximo */ } }
  throw new Error('chave DER ilegível');
}
function checkCertFile(kind, buf, pass) {
  const err = (m) => new (require('./util').UserError)(m);
  if (!buf?.length || buf.length > 64 * 1024) throw err('Arquivo de certificado vazio ou grande demais (máx. 64 KB).');
  let out = buf;
  try {
    if (kind === 'cert') { const x = new crypto.X509Certificate(buf); if (!isPem(buf)) out = Buffer.from(x.toString()); }
    else if (kind === 'key') {
      if (isPem(buf)) crypto.createPrivateKey(buf);
      else out = Buffer.from(derPrivateKey(buf).export({ type: 'pkcs8', format: 'pem' }));
    } else require('node:tls').createSecureContext({ pfx: buf, passphrase: pass || undefined });
  } catch { throw err({ cert: 'Certificado inválido: envie o .crt/.pem/.cer (formato PEM ou DER).', key: 'Chave privada inválida (ou protegida por senha): envie o .key sem senha.', pfx: 'Não foi possível abrir o .pfx/.p12: confira o arquivo e a senha.' }[kind]); }
  return out.toString('base64');
}
/**
 * Certificado e chave enviados agora precisam formar um par (senão o banco recusa a conexão com um
 * erro difícil de entender). Só confere quando os dois arquivos abrem; valores antigos ilegíveis não bloqueiam.
 */
function checkCertPair(fields, next, files) {
  const certF = fields.find((f) => f.kind === 'cert'); const keyF = fields.find((f) => f.kind === 'key');
  if (!certF || !keyF || !(files[certF.name] || files[keyF.name]) || !next[certF.name] || !next[keyF.name]) return;
  let x, k;
  try { x = new crypto.X509Certificate(Buffer.from(decrypt(next[certF.name]) || '', 'base64')); k = crypto.createPrivateKey(Buffer.from(decrypt(next[keyF.name]) || '', 'base64')); } catch { return; }
  if (!x.checkPrivateKey(k)) throw new (require('./util').UserError)('O certificado e a chave privada não são do mesmo par: envie o .crt e o .key gerados juntos para esta integração.');
}

async function save(id, body, files = {}) {
  const s = byId[id];
  if (!s) throw Object.assign(new Error('Integração desconhecida.'), { status: 404 });
  const row = await db.one('SELECT value FROM settings WHERE "key"=?', `integration:${id}`);
  const current = row ? JSON.parse(row.value) : {};
  const next = mergeFields(s.fields, body, files, current);
  if (s.validate) s.validate(next); // regra própria da integração (pode ajustar ou recusar com UserError)
  await db.setSetting(`integration:${id}`, next);
  await load();
  return summarize(s.fields, next);
}
/** Resumo para a auditoria: nunca inclui valores de segredos nem de arquivos. */
const summarize = (fields, next) => Object.fromEntries(fields.map((f) => [f.name, ['secret', 'file'].includes(f.type) ? (next[f.name] ? 'definido' : 'vazio') : (next[f.name] ?? 'ambiente')]));

/**
 * Junta o formulário com os valores atuais (já no formato guardado: segredos e arquivos cifrados).
 * Segredo/arquivo em branco mantém o atual; "__remover" apaga. Usado também pelas contas próprias dos organizadores.
 */
/** Credencial (client id/secret) é um código só: espaço no meio = texto colado junto. O valor não volta na mensagem. */
function assertToken(f, v) {
  if (f.token && v && /\s/.test(v)) throw new (require('./util').UserError)(`${f.label}: cole só o código, sem espaços nem outros textos. O valor colado tem ${v.length} caracteres e espaços no meio. Nada foi salvo.`);
}
function mergeFields(fields, body, files = {}, current = {}) {
  const next = {};
  for (const f of fields) {
    if (f.type === 'file') {
      const file = files[f.name];
      if (body[`${f.name}__remover`]) continue;
      if (file) {
        const pass = String(body.pfx_pass ?? '').trim() || (current.pfx_pass?.enc ? decrypt(current.pfx_pass) : '');
        next[f.name] = encrypt(checkCertFile(f.kind, file.buffer, pass));
      } else if (current[f.name]) next[f.name] = current[f.name];
    } else if (f.type === 'secret') {
      const typed = String(body[f.name] ?? '').trim();
      if (body[`${f.name}__remover`]) continue;
      assertToken(f, typed);
      if (typed) next[f.name] = encrypt(typed);
      else if (current[f.name]) next[f.name] = current[f.name];
    } else if (f.type === 'checkboxes') {
      const allowed = f.options.map(([v]) => v);
      const picked = [].concat(body[f.name] ?? []).map(String).filter((v) => allowed.includes(v));
      next[f.name] = allowed.filter((v) => picked.includes(v)); // mantém a ordem de exibição
    } else if (f.type === 'select') {
      const v = String(body[f.name] ?? '');
      if (f.options.some(([o]) => o === v)) next[f.name] = v; // inclui '' ("Desativado"), que sobrepõe o .env
    } else if (f.type === 'number') {
      const n = Number(body[f.name]);
      if (body[f.name] !== '' && body[f.name] != null && Number.isFinite(n) && n > 0 && n <= (f.max || 65535)) next[f.name] = Math.floor(n);
    } else {
      const v = String(body[f.name] ?? '').trim().slice(0, 500);
      assertToken(f, v);
      if (v) next[f.name] = v;
    }
  }
  checkCertPair(fields, next, files);
  return next;
}
/** Decifra um conjunto guardado (segredos cifrados viram texto; ilegível = null). */
const openValues = (raw) => Object.fromEntries(Object.entries(raw || {}).map(([k, v]) => [k, v && typeof v === 'object' && v.enc ? decrypt(v) : v]));

/** Situação de cada campo para a tela (segredos aparecem só como configurado/não). */
async function formState(id) {
  const s = byId[id]; const vals = await stored(id);
  return s.fields.map((f) => {
    const saved = vals[f.name];
    const effective = getPath(config, f.target);
    const envVal = getPath(config.envBaseline, f.target);
    if (f.type === 'secret' || f.type === 'file') return { ...f, isSet: !!effective, fromEnv: !saved && !!envVal, savedSet: !!saved, unreadable: saved === null };
    return { ...f, value: saved ?? '', effective, fromEnv: (saved === undefined || saved === '') && envVal !== undefined && envVal !== '' && !(Array.isArray(envVal)) };
  });
}

module.exports = { SPEC, byId, load, migrateLegacyDocAi, save, formState, stored, encrypt, decrypt, seal, unseal, mergeFields, summarize, openValues, getPath, checkCertFile };
