'use strict';
/**
 * Dados PÚBLICOS de um evento para os agentes de IA (divulgação e atendente virtual): só o que já aparece
 * na página pública do evento. Nunca inclui inscrições, atletas, pedidos, documentos nem dado pessoal
 * de ninguém (os contatos são os de atendimento do evento/organização, já publicados).
 */
const db = require('../db');
const config = require('../config');
const { brl, fmtDate, fmtTime, fmtDateTime, tzLabel, json, nowIso } = require('./util');
const { publicStatus, PUBLIC_STATUS, currentLot } = require('./events');
const { currentPublished } = require('./results');
const lotsLib = require('./lots');

const cut = (s, n) => { const t = String(s ?? '').replace(/\r\n/g, '\n').trim(); return t.length > n ? `${t.slice(0, n)}… (texto cortado)` : t; };
const orNull = (s) => (String(s ?? '').trim() ? String(s).trim() : null);

/** Perguntas frequentes publicadas do evento ([{ q, a }]). */
function faqOf(ev) {
  const list = json(ev.faq, []);
  return Array.isArray(list) ? list.filter((x) => x && typeof x.q === 'string' && typeof x.a === 'string' && x.q.trim() && x.a.trim()) : [];
}

/**
 * full=false: resumo para divulgação (nome, data, local, modalidades, lotes vigentes/futuros, kits, descrição).
 * full=true: tudo o que a página pública mostra (inclui regulamento, políticas, retirada, FAQ e contatos).
 */
async function publicFacts(ev, { full = false } = {}) {
  const now = nowIso();
  const tz = ev.timezone || 'America/Sao_Paulo';
  const org = await db.one('SELECT trade_name, legal_name, website, support_email, support_phone FROM organizations WHERE id=?', ev.org_id) || {};
  const mods = await db.all('SELECT * FROM modalities WHERE event_id=? ORDER BY sort, id', ev.id);
  const lots = await db.all('SELECT l.*, m.name modality_name FROM lots l LEFT JOIN modalities m ON m.id=l.modality_id WHERE l.event_id=? ORDER BY l.sort, l.id', ev.id);
  const kits = await db.all('SELECT * FROM kits WHERE event_id=? ORDER BY id', ev.id);
  const st = await publicStatus(ev);
  const current = new Set();
  for (const m of mods) { const l = await currentLot(ev.id, m.id, now); if (l) current.add(l.id); }
  const lotState = (l) => (current.has(l.id) ? 'vigente' : l.ends_utc && l.ends_utc <= now ? 'encerrado' : l.starts_utc && l.starts_utc > now ? 'futuro' : 'encerrado ou esgotado');
  const facts = {
    nome: ev.name,
    esporte: ev.sport,
    situacao_das_inscricoes: PUBLIC_STATUS[st]?.label || st,
    data: ev.start_utc ? fmtDate(ev.start_utc, tz) : 'a divulgar',
    horario_da_largada: ev.start_utc ? `${fmtTime(ev.start_utc, tz)} (horário de ${tzLabel(tz)})` : 'a divulgar',
    local: [ev.venue, [ev.city, ev.state].filter(Boolean).join('/')].filter(Boolean).join(' — ') || 'a divulgar',
    organizacao: org.trade_name || org.legal_name || null,
    texto_curto: orNull(ev.share_text),
    descricao: cut(ev.description, full ? 6000 : 2500),
    modalidades: mods.map((m) => ({ nome: m.name, distancia_km: m.distance_km ?? null, horario_largada: m.start_time || null })),
    lotes: lots.filter((l) => full || lotState(l) === 'vigente' || lotState(l) === 'futuro').map((l) => ({
      // tipo e preço como na página do evento: "R$ 50,00", "Gratuito" ou "Doação: 1 kg de alimento não perecível"
      nome: l.name, modalidade: l.modality_name || 'todas', tipo: lotsLib.KINDS[lotsLib.kindOf(l)], preco: lotsLib.priceLabel(l),
      ...(lotsLib.isDonation(l) ? { doacao_a_levar_na_retirada_do_kit: l.donation_item } : {}),
      inicio: l.starts_utc ? fmtDateTime(l.starts_utc, tz) : 'imediato', fim: l.ends_utc ? fmtDateTime(l.ends_utc, tz) : 'até esgotar', situacao: lotState(l),
    })),
    taxa_de_servico: ev.fee_percent > 0 && ev.fee_payer === 'athlete' ? `${String(ev.fee_percent).replace('.', ',')}% acrescida no pagamento` : 'nenhuma acrescida ao atleta',
    kits: [],
  };
  for (const k of kits) {
    const items = await db.all('SELECT name FROM kit_items WHERE kit_id=? ORDER BY sort, id', k.id);
    const sizes = k.has_shirt ? await db.all('SELECT size FROM kit_sizes WHERE kit_id=? ORDER BY id', k.id) : [];
    facts.kits.push({ nome: k.name, descricao: orNull(k.description), valor_adicional: k.extra_price_cents ? brl(k.extra_price_cents) : 'incluso', itens: items.map((x) => x.name), ...(full ? { tamanhos_camiseta: sizes.map((s) => s.size) } : {}) });
  }
  if (!full) return facts;

  const cats = await db.all('SELECT name FROM categories WHERE event_id=? ORDER BY id', ev.id);
  const products = await db.all('SELECT name, price_cents FROM products WHERE event_id=? AND active=1 ORDER BY id', ev.id);
  const points = await db.all('SELECT name FROM pickup_points WHERE event_id=? ORDER BY id', ev.id);
  const results = await currentPublished(ev.id);
  const yes = (v) => (v ? 'permitida' : 'não permitida');
  return Object.assign(facts, {
    endereco: [ev.address, ev.city, ev.state].filter(Boolean).join(', ') || null,
    percurso: orNull(cut(ev.route_info, 4000)),
    mapa_do_percurso: orNull(ev.route_url),
    categorias: cats.map((c) => c.name),
    produtos_extras: products.map((p) => `${p.name} (${brl(p.price_cents)})`),
    retirada_do_kit: orNull(cut(ev.kit_pickup_info, 4000)),
    pontos_de_retirada: points.map((p) => p.name),
    retirada_por_terceiros: yes(ev.allow_third_party_pickup),
    regulamento: orNull(cut(ev.regulation, 40000)),
    versao_do_regulamento: ev.regulation_version || null,
    regras_de_alteracao: orNull(cut(ev.change_policy, 4000)),
    politica_de_cancelamento_e_reembolso: orNull(cut(ev.cancel_policy, 4000)),
    prazo_para_alteracoes_e_cancelamentos: ev.change_deadline_utc ? fmtDateTime(ev.change_deadline_utc, tz) : null,
    taxa_por_alteracao: ev.change_fee_cents ? brl(ev.change_fee_cents) : 'gratuita',
    troca_de_modalidade: yes(ev.allow_modality_change),
    troca_de_camiseta: yes(ev.allow_shirt_change),
    transferencia_de_titularidade: yes(ev.allow_transfer),
    perguntas_frequentes: faqOf(ev).map((x) => ({ pergunta: x.q, resposta: x.a })),
    atendimento: { email: ev.support_email || org.support_email || null, telefone: ev.support_phone || org.support_phone || null, site: orNull(org.website) },
    pagina_do_evento: `${config.baseUrl}/e/${ev.slug}`,
    resultados: results ? `${config.baseUrl}/e/${ev.slug}/resultados` : 'ainda não publicados',
    area_do_atleta: 'Inscrições, alterações e cancelamentos são feitos em "Minhas inscrições", na conta do atleta.',
  });
}

/** Endereços (URLs) e e-mails presentes nos dados: os únicos que uma resposta pode citar. */
function allowedRefs(facts) {
  const s = JSON.stringify(facts);
  const urls = new Set((s.match(/https?:\/\/[^\s"<>\\]+/gi) || []).map((u) => u.replace(/[.,;:)]+$/, '').toLowerCase()));
  const emails = new Set((s.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g) || []).map((e) => e.toLowerCase()));
  return { urls, emails };
}

/** JSON dos dados para ir entre delimitadores: "<" e ">" escapados para que nada feche o bloco. */
const delimitedJson = (facts) => JSON.stringify(facts, null, 1).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');

module.exports = { publicFacts, allowedRefs, delimitedJson, faqOf, cut };
