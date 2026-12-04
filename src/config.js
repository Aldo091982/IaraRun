'use strict';
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const envFile = process.env.ENV_FILE || path.join(root, '.env');
if (fs.existsSync(envFile) && !process.env.SKIP_ENV_FILE) process.loadEnvFile(envFile);

const env = process.env.APP_ENV || 'development'; // development | test | production
const config = {
  root,
  env,
  isProd: env === 'production',
  isTest: env === 'test',
  port: Number(process.env.PORT || 3000),
  // Interface de rede: 127.0.0.1 quando há proxy ou túnel na frente (padrão: todas)
  host: process.env.HOST || '0.0.0.0',
  baseUrl: (process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, ''),
  // Convite "Quer ser um patrocinador?" no rodapé: WhatsApp da plataforma (só dígitos, com 55 e DDD) e mensagem já escrita.
  // SPONSOR_WHATSAPP=off esconde o convite.
  sponsor: {
    whatsapp: process.env.SPONSOR_WHATSAPP === 'off' ? '' : (process.env.SPONSOR_WHATSAPP || '559186405964').replace(/\D/g, ''),
    message: process.env.SPONSOR_WHATSAPP_TEXT || '',
  },
  db: {
    // postgres://usuario:senha@host:5432/banco — padrão: PostgreSQL local de desenvolvimento (npm run db:start)
    url: process.env.DATABASE_URL || `postgres://postgres:postgres@127.0.0.1:54329/plataforma_${env}`,
    ssl: process.env.DATABASE_SSL === '1',
    // Cria o banco se não existir (padrão fora de produção; em produção o banco é criado antes)
    createDatabase: process.env.DB_CREATE ? process.env.DB_CREATE === '1' : env !== 'production',
    poolSize: Number(process.env.DB_POOL_SIZE || 10),
  },
  privateDir: process.env.PRIVATE_STORAGE_DIR || path.join(root, 'storage', 'private', env),
  publicUploadDir: process.env.PUBLIC_UPLOAD_DIR || path.join(root, 'storage', 'public', env),
  sessionSecret: process.env.SESSION_SECRET || (env === 'production' ? null : 'dev-only-secret-change-me'),
  cnpj: {
    // '' (manual) | 'brasilapi' (gratuita, padrão) | 'receitaws' | 'http' (outro fornecedor).
    // CNPJ_PROVIDER=manual desativa. Nos testes o padrão é manual (sem internet).
    provider: (process.env.CNPJ_PROVIDER || (env === 'test' ? '' : 'brasilapi')).replace(/^(manual|off|none)$/, ''),
    url: process.env.CNPJ_PROVIDER_URL || '', // ex.: https://fornecedor/v1/cnpj/{cnpj}
    token: process.env.CNPJ_PROVIDER_TOKEN || '',
    name: process.env.CNPJ_PROVIDER_NAME || 'Fornecedor configurado',
  },
  // Consulta de CEP: 'viacep' (ViaCEP com reserva na BrasilAPI) | '' (desativada). CEP_PROVIDER=off desativa.
  // Central de IA (src/lib/ai.js): provedores e funções. Chaves só aqui no servidor (ou criptografadas
  // pela tela). Provedor: enabled 'on' (padrão) | '' (inativo). Função: enabled 'on' | '' (padrão: desativada),
  // primary/fallback = anthropic | openai | gemini | compat, limit = chamadas por organização por mês (padrão finito em
  // assistente de conteúdo, agente de divulgação e atendente virtual), globalLimit = chamadas no mês somando todas as
  // organizações (vazio = sem teto total).
  ai: {
    anthropic: { enabled: process.env.ANTHROPIC_ENABLED === 'off' ? '' : 'on', apiKey: process.env.ANTHROPIC_API_KEY || '', model: process.env.ANTHROPIC_MODEL || 'claude-opus-5-5', serverFallback: process.env.ANTHROPIC_SERVER_FALLBACK === 'off' ? '' : 'on' },
    openai: { enabled: process.env.OPENAI_ENABLED === 'off' ? '' : 'on', apiKey: process.env.OPENAI_API_KEY || '', model: process.env.OPENAI_MODEL || '' },
    gemini: { enabled: process.env.GEMINI_ENABLED === 'off' ? '' : 'on', apiKey: process.env.GEMINI_API_KEY || '', model: process.env.GEMINI_MODEL || '' },
    compat: {
      enabled: process.env.AI_COMPAT_ENABLED === 'off' ? '' : 'on', name: process.env.AI_COMPAT_NAME || '', baseUrl: process.env.AI_COMPAT_BASE_URL || '',
      apiKey: process.env.AI_COMPAT_API_KEY || '', model: process.env.AI_COMPAT_MODEL || '', vision: process.env.AI_COMPAT_VISION === 'on' ? 'on' : '', jsonMode: process.env.AI_COMPAT_JSON_MODE === 'off' ? '' : 'on',
    },
    fn: {
      // Análise de documentos: DOC_AI_ENABLED/DOC_AI_AUTO mantidos da integração antiga
      doc_analysis: { enabled: process.env.DOC_AI_ENABLED === 'on' ? 'on' : '', auto: process.env.DOC_AI_AUTO === 'on' ? 'on' : '', primary: process.env.AI_DOC_PRIMARY || 'anthropic', fallback: process.env.AI_DOC_FALLBACK || '', limit: Number(process.env.AI_DOC_MONTHLY_LIMIT) || '', globalLimit: Number(process.env.AI_DOC_GLOBAL_LIMIT) || '' },
      content: { enabled: '', primary: 'anthropic', fallback: '', limit: Number(process.env.AI_CONTENT_MONTHLY_LIMIT) || 30, globalLimit: Number(process.env.AI_CONTENT_GLOBAL_LIMIT) || '' },
      promo: { enabled: '', primary: 'anthropic', fallback: '', limit: Number(process.env.AI_PROMO_MONTHLY_LIMIT) || 100, globalLimit: Number(process.env.AI_PROMO_GLOBAL_LIMIT) || '' },
      support: { enabled: '', primary: 'anthropic', fallback: '', limit: Number(process.env.AI_SUPPORT_MONTHLY_LIMIT) || 2000, globalLimit: Number(process.env.AI_SUPPORT_GLOBAL_LIMIT) || '' },
    },
  },
  cep: { provider: (process.env.CEP_PROVIDER || (env === 'test' ? '' : 'viacep')).replace(/^(manual|off|none)$/, '') },
  mp: {
    accessToken: process.env.MP_ACCESS_TOKEN || '',
    webhookSecret: process.env.MP_WEBHOOK_SECRET || '',
    clientId: process.env.MP_CLIENT_ID || '',
    clientSecret: process.env.MP_CLIENT_SECRET || '',
    // Legado: antes era global. Hoje cada organização escolhe (src/lib/receiving.js); 'platform' aqui
    // só serve para migrar uma vez as organizações existentes que ainda não escolheram.
    receiverModel: process.env.PAYMENT_RECEIVER_MODEL || 'undecided',
    collectorId: process.env.MP_COLLECTOR_ID || '',
  },
  paypal: {
    clientId: process.env.PAYPAL_CLIENT_ID || '',
    clientSecret: process.env.PAYPAL_CLIENT_SECRET || '',
    webhookId: process.env.PAYPAL_WEBHOOK_ID || '',
    env: process.env.PAYPAL_ENV === 'live' ? 'live' : 'sandbox',
    merchantId: process.env.PAYPAL_MERCHANT_ID || '',
  },
  picpay: {
    token: process.env.PICPAY_TOKEN || '',
    sellerToken: process.env.PICPAY_SELLER_TOKEN || '',
  },
  // Pix direto no banco (API Pix padrão BACEN, mTLS). Certificados só pela tela de integrações (criptografados)
  // ou por variável de ambiente com o conteúdo em base64 — nunca por arquivo em pasta pública.
  pixBank: {
    bank: process.env.PIX_BANK || '', // inter | sicoob | bb | itau | santander | efi
    env: process.env.PIX_BANK_ENV === 'production' ? 'production' : 'sandbox',
    baseUrl: process.env.PIX_BANK_BASE_URL || '',
    tokenUrl: process.env.PIX_BANK_TOKEN_URL || '',
    scopes: process.env.PIX_BANK_SCOPES || '',
    clientId: process.env.PIX_BANK_CLIENT_ID || '',
    clientSecret: process.env.PIX_BANK_CLIENT_SECRET || '',
    certType: process.env.PIX_BANK_CERT_TYPE === 'pfx' ? 'pfx' : 'pem',
    cert: process.env.PIX_BANK_CERT_B64 || '', // base64 do .crt/.pem
    key: process.env.PIX_BANK_KEY_B64 || '', // base64 do .key
    pfx: process.env.PIX_BANK_PFX_B64 || '', // base64 do .pfx/.p12
    pfxPass: process.env.PIX_BANK_PFX_PASSWORD || '',
    pixKey: process.env.PIX_BANK_PIX_KEY || '',
    account: process.env.PIX_BANK_ACCOUNT || '', // Inter: x-conta-corrente
    appKey: process.env.PIX_BANK_APP_KEY || '', // Banco do Brasil: gw-dev-app-key
  },
  // Meios oferecidos ao atleta, na ordem de exibição
  paymentMethods: (process.env.PAYMENT_METHODS || 'mercadopago,pix_bank,paypal,picpay').split(',').map((s) => s.trim()).filter(Boolean),
  google: {
    clientId: process.env.GOOGLE_CLIENT_ID || '',
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
  },
  mail: {
    from: process.env.MAIL_FROM || 'Plataforma <nao-responda@exemplo.com>',
    // Servidor SMTP (vazio = mensagens ficam só na caixa de saída)
    smtpHost: process.env.SMTP_HOST || '',
    smtpPort: Number(process.env.SMTP_PORT || 587),
    smtpSecure: process.env.SMTP_SECURE || 'starttls', // starttls | tls | none
    smtpUser: process.env.SMTP_USER || '',
    smtpPass: process.env.SMTP_PASS || '',
  },
  // SMS e WhatsApp (Twilio)
  messaging: {
    provider: process.env.MESSAGING_PROVIDER || '', // '' | 'twilio'
    twilioSid: process.env.TWILIO_ACCOUNT_SID || '',
    twilioToken: process.env.TWILIO_AUTH_TOKEN || '',
    smsFrom: process.env.TWILIO_SMS_FROM || '',
    whatsappFrom: process.env.TWILIO_WHATSAPP_FROM || '',
  },
  // Vídeos do YouTube nos eventos: 'on' (padrão) | '' (desativados). Chave da YouTube Data API v3 opcional.
  youtube: { enabled: process.env.YOUTUBE_ENABLED === 'off' ? '' : 'on', apiKey: process.env.YOUTUBE_API_KEY || '' },
  analytics: { ga: process.env.GA_MEASUREMENT_ID || '', metaPixel: process.env.META_PIXEL_ID || '' },
};
if (!config.sessionSecret) throw new Error('SESSION_SECRET é obrigatório em produção');
if (config.isProd && !process.env.DATABASE_URL) throw new Error('DATABASE_URL é obrigatório em produção');

// Valores vindos do ambiente (.env). As integrações salvas pela administração têm prioridade
// sobre eles; um campo deixado vazio na tela volta a usar o valor do ambiente.
const INTEGRATION_SECTIONS = ['mp', 'paypal', 'picpay', 'google', 'cnpj', 'cep', 'ai', 'mail', 'messaging', 'analytics', 'youtube', 'pixBank'];
config.envBaseline = JSON.parse(JSON.stringify(Object.fromEntries(INTEGRATION_SECTIONS.map((k) => [k, config[k]]).concat([['paymentMethods', config.paymentMethods]]))));

// Compatibilidade com a antiga integração "Análise de documentos com IA": config.docAi lê e escreve
// na nova estrutura (função doc_analysis da Central de IA e chave do provedor Anthropic).
config.docAi = Object.defineProperties({}, {
  enabled: { enumerable: true, get: () => config.ai.fn.doc_analysis.enabled, set: (v) => { config.ai.fn.doc_analysis.enabled = v; } },
  auto: { enumerable: true, get: () => config.ai.fn.doc_analysis.auto, set: (v) => { config.ai.fn.doc_analysis.auto = v; } },
  apiKey: { enumerable: true, get: () => config.ai.anthropic.apiKey, set: (v) => { config.ai.anthropic.apiKey = v; } },
});

/**
 * Calcula os modos efetivos a partir das credenciais atuais. Chamado na inicialização
 * e sempre que a administração salva uma integração.
 *
 * Mercado Pago:
 *  simulator          -> sem credenciais, fora de produção (DEMONSTRAÇÃO)
 *  mp_test            -> credencial TEST- do Mercado Pago (sandbox)
 *  mp_live            -> credencial de produção
 *  disabled           -> produção sem credencial: eventos pagos não vendem
 * Quem recebe o dinheiro é escolhido por organização (src/lib/receiving.js): organização que ainda
 * não escolheu só tem cobranças de teste/demonstração; as reais ficam bloqueadas até a escolha.
 */
/** Identifica a configuração do Pix no banco: trocar banco, ambiente, credencial, certificado ou chave exige novo teste. */
function pixBankFingerprint(pb) {
  return require('node:crypto').createHash('sha256').update(JSON.stringify([pb.bank, pb.env, pb.baseUrl, pb.clientId, pb.clientSecret, pb.certType, pb.cert, pb.key, pb.pfx, pb.pixKey, pb.account])).digest('hex');
}
/** Pix no banco com o mínimo para cobrar: banco, client id, chave Pix e certificado. */
const pixBankConfigured = (pb) => !!(pb && pb.bank && pb.clientId && pb.pixKey && (pb.certType === 'pfx' ? pb.pfx : pb.cert && pb.key));
config.pixBankFingerprint = pixBankFingerprint;
config.pixBankConfigured = pixBankConfigured;
config.pixBankVerified = null; // { fp, at, bank, env } — lido do banco de dados em integrations.load()
function recompute() {
  config.mp.mode = config.mp.accessToken
    ? (config.mp.accessToken.startsWith('TEST-') ? 'mp_test' : 'mp_live')
    : 'simulator';
  if (config.isProd && config.mp.mode === 'simulator') config.mp.mode = 'disabled';
  // Conexão das contas Mercado Pago dos organizadores (OAuth/marketplace): exige client id e secret do aplicativo
  config.mp.oauthReady = !!(config.mp.clientId && config.mp.clientSecret);
  // Modo de cada meio adicional: simulator | test | live | disabled
  const extraMode = (hasCreds, isTest) => {
    if (!hasCreds) return config.isProd ? 'disabled' : 'simulator';
    return isTest ? 'test' : 'live';
  };
  config.paypal.mode = extraMode(!!(config.paypal.clientId && config.paypal.clientSecret), config.paypal.env !== 'live');
  // PicPay não tem ambiente de testes público: credencial configurada é sempre produção
  config.picpay.mode = extraMode(!!config.picpay.token, false);
  // Login com Google: real com credenciais; simulador local fora de produção; desativado em produção sem credenciais
  config.google.mode = config.google.clientId && config.google.clientSecret ? 'live' : (config.isProd ? 'disabled' : 'simulator');
  config.mail.mode = config.mail.smtpHost ? 'smtp' : 'local';
  config.messaging.mode = config.messaging.provider === 'twilio' && config.messaging.twilioSid && config.messaging.twilioToken ? 'twilio' : 'off';
  // Pix direto no banco: sem simulador. 'unverified' = configurado, aguardando a cobrança de teste
  // confirmada pelo banco (só então aparece para o atleta). Fingerprint/verificação: src/lib/pixBank.js
  const pb = config.pixBank;
  if (!pixBankConfigured(pb)) pb.mode = 'disabled';
  else if (!config.pixBankVerified || config.pixBankVerified.fp !== pixBankFingerprint(pb)) pb.mode = 'unverified';
  else pb.mode = pb.env !== 'production' ? 'test' : 'live';
  config.mp.canCharge = ['simulator', 'mp_test', 'mp_live'].includes(config.mp.mode)
    || ['paypal', 'picpay', 'pixBank'].some((k) => config.paymentMethods.includes(k === 'pixBank' ? 'pix_bank' : k) && ['simulator', 'test', 'live'].includes(config[k].mode));
}
config.recompute = recompute;
config.INTEGRATION_SECTIONS = INTEGRATION_SECTIONS;
recompute();

module.exports = config;
