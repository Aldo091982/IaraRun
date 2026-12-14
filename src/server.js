'use strict';
const config = require('./config');
const db = require('./db');
const { createApp } = require('./app');
const { expireStale } = require('./lib/events');

(async () => {
// Desenvolvimento sem DATABASE_URL: sobe o PostgreSQL local automaticamente
await require('../scripts/pg-local').ensureLocal();
const app = await createApp();
// Libera reservas vencidas periodicamente (também ocorre sob demanda em cada reserva)
setInterval(async () => { try { await db.tx(async () => await expireStale()); } catch (e) { console.error('expiração', e.message); } }, 60000).unref();
const delivery = require('./lib/delivery');
setInterval(() => { delivery.processQueue().catch(() => {}); }, 20000).unref();
// Campanhas dos organizadores: inicia as agendadas que chegaram na hora e envia os lotes (limite diário por organização)
setInterval(() => { require('./lib/campaigns').processDue().catch((e) => console.error('campanhas', e.message)); }, 60000).unref();
// Pix direto no banco: consulta as cobranças pendentes (reforço caso o webhook não chegue)
setInterval(() => { require('./lib/payments').pollPixCharges().catch((e) => console.error('pix banco', e.message)); }, 30000).unref();
// Mercado Pago dos organizadores: renova as autorizações (OAuth) que vencem nos próximos 15 dias
const refreshMp = () => require('./lib/mpOauth').refreshDue().catch((e) => console.error('mercado pago oauth', e.message));
setTimeout(refreshMp, 60000).unref();
setInterval(refreshMp, 6 * 3600 * 1000).unref();
// Atendente virtual: apaga perguntas e respostas com mais de 90 dias (retenção informada na Política de Privacidade)
const purgeChat = () => require('./lib/attendant').purgeOld().catch((e) => console.error('atendente virtual', e.message));
setTimeout(purgeChat, 90000).unref();
setInterval(purgeChat, 12 * 3600 * 1000).unref();
// Retirada do kit: apaga assinaturas, histórico e aceites 2 anos após o evento (prazo informado na Política de Privacidade)
const purgeKit = () => require('./lib/kitPickup').purgeExpired().catch((e) => console.error('retirada do kit', e.message));
setTimeout(purgeKit, 120000).unref();
setInterval(purgeKit, 12 * 3600 * 1000).unref();
// Saúde do servidor: mede processador, memória e disco a cada 10 s e guarda um resumo por minuto (30 dias)
require('./lib/health').start();
// Recarrega as integrações salvas (útil com mais de uma instância do app)
setInterval(() => { require('./lib/integrations').load().catch((e) => console.error('integrações', e.message)); }, 60000).unref();
app.listen(config.port, config.host, () => console.log(`Plataforma em ${config.baseUrl} (escutando em ${config.host}:${config.port}) (ambiente: ${config.env}, pagamentos: ${config.mp.mode})`));
})().catch((e) => { console.error(e); process.exit(1); });
