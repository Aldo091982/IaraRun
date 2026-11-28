'use strict';
/**
 * Ingresso de cada participante ("Meus ingressos").
 *
 * Quem vê um ingresso:
 * - o participante: a conta da inscrição (registrations.user_id) ou, quando a inscrição foi feita por outra
 *   pessoa (user_id vazio), a conta cujo e-mail confirmado é o e-mail informado para o participante (sem diferença
 *   entre maiúsculas e minúsculas: o e-mail é gravado sempre em minúsculas);
 * - o comprador (registrations.buyer_user_id), que vê os ingressos de todos que inscreveu, até uma transferência de
 *   titularidade aprovada (registrations.transferred_at): a partir daí só o novo titular vê, e o QR Code é outro;
 * - a equipe do evento vê as inscrições pelas telas do organizador (Inscritos, Kits e check-in), não por aqui.
 * Qualquer outra conta recebe 404 (não revela que o ingresso existe).
 *
 * O QR Code leva a /k/<qr_token>: um código aleatório, sem dados pessoais, que a equipe autorizada lê na retirada.
 */
const crypto = require('node:crypto');
const QRCode = require('qrcode');
const db = require('../db');
const config = require('../config');
const { nowIso, fmtDateTime, tzLabel, UserError } = require('./util');
const { sendMail, audit } = require('./core');

// "Enviar ingresso ao participante" por 24 horas: por ingresso, por comprador e por destinatário (somando todos os
// remetentes: ninguém recebe mais que 3 por dia, mesmo que várias contas enviem para o mesmo e-mail)
const SEND_LIMIT = { perTicket: 3, perBuyer: 20, perRecipient: 3 };
const PAST_AFTER_MS = 864e5; // a prova continua em "Próximos" até um dia depois da largada

const SELECT = `SELECT g.*, e.name event_name, e.slug, e.start_utc, e.timezone, e.venue, e.address, e.city, e.state, e.kit_pickup_info, e.status event_status,
  m.name modality, m.distance_km, c.name category, k.name kit, o.code, o.status order_status
  FROM registrations g JOIN events e ON e.id=g.event_id JOIN modalities m ON m.id=g.modality_id LEFT JOIN categories c ON c.id=g.category_id
  LEFT JOIN kits k ON k.id=g.kit_id JOIN orders o ON o.id=g.order_id`;
const ACCESS = '(g.user_id=? OR (g.buyer_user_id=? AND g.transferred_at IS NULL) OR (g.user_id IS NULL AND lower(g.email)=lower(?)))';
const verifiedEmail = (user) => (user.email_verified_at ? user.email : null);
const accessArgs = (user) => [user.id, user.id, verifiedEmail(user)];
const sameEmail = (a, b) => !!a && !!b && String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
/** A conta é a do próprio participante (e não só de quem fez a inscrição)? */
const isParticipant = (user, g) => g.user_id === user.id || (g.user_id == null && !!user.email_verified_at && sameEmail(user.email, g.email));
/** Texto de outra pessoa que entra num e-mail: uma linha só, sem endereços de site e com tamanho limitado. */
const mailText = (v, max = 80) => String(v ?? '').replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim()
  .replace(/(https?:\/\/|www\.)\S*/gi, '[link removido]').slice(0, max);
const recipientHash = (email) => crypto.createHmac('sha256', String(config.sessionSecret || '')).update(`ticket-send:${String(email).trim().toLowerCase()}`).digest('hex');

/** Ingressos das inscrições confirmadas da conta, separados em próximos e anteriores. */
async function listFor(user) {
  const rows = await db.all(`${SELECT} WHERE ${ACCESS} AND g.status='confirmed' ORDER BY e.start_utc, g.id`, ...accessArgs(user));
  const limit = new Date(Date.now() - PAST_AFTER_MS).toISOString();
  return { upcoming: rows.filter((g) => !g.start_utc || g.start_utc >= limit), past: rows.filter((g) => g.start_utc && g.start_utc < limit).reverse() };
}
/** Uma inscrição que a conta pode ver (qualquer situação), ou null. */
async function loadFor(user, id) {
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return await db.one(`${SELECT} WHERE g.id=? AND ${ACCESS}`, id, ...accessArgs(user)) || null;
}
const roleOf = (user, g) => (g.buyer_user_id === user.id ? 'buyer' : 'participant');
/**
 * O comprador pode enviar o ingresso de quem ele inscreveu (participante com e-mail e que não é ele mesmo), desde que
 * o e-mail da própria conta esteja confirmado e a inscrição não tenha sido transferida.
 */
const canSend = (user, g) => g.status === 'confirmed' && g.buyer_user_id === user.id && !g.transferred_at && !!user.email_verified_at && g.user_id !== user.id && !!g.email && !sameEmail(g.email, user.email);

const qrUrl = (g) => `${config.baseUrl}/k/${g.qr_token}`;
/** QR Code em SVG, preto sobre branco e com zona de silêncio de 4 módulos (padrão para leitura confiável). */
const qrSvg = (g) => QRCode.toString(qrUrl(g), { type: 'svg', margin: 4, errorCorrectionLevel: 'M', color: { dark: '#000000', light: '#ffffff' } });
const qrPng = (g) => QRCode.toBuffer(qrUrl(g), { type: 'png', margin: 4, width: 720, errorCorrectionLevel: 'M', color: { dark: '#000000', light: '#ffffff' } });

/** Produtos extras pagos da inscrição (e do pedido, quando não ligados a uma inscrição específica). */
async function extrasOf(g) {
  return await db.all(`SELECT i.qty, i.picked_up_at, i.registration_id, v.label, p.name FROM order_items i JOIN product_variants v ON v.id=i.variant_id JOIN products p ON p.id=v.product_id
    WHERE i.status='paid' AND (i.registration_id=? OR (i.registration_id IS NULL AND i.order_id=?)) ORDER BY i.id`, g.id, g.order_id);
}
const pickupPoints = (eventId) => db.all('SELECT name FROM pickup_points WHERE event_id=? ORDER BY id', eventId);

/**
 * Situação da retirada do kit mostrada no ingresso (null = ainda não retirado), com o método de confirmação e a
 * situação do aceite do atleta (kit_acks: pending | confirmed | contested). O comprovante completo fica em
 * /minha-conta/ingressos/<id>/retirada (lib/kitPickup.js receiptFor), que não vai para a cópia sem internet.
 */
async function pickupOf(g) {
  return await db.one('SELECT k.id, k.picked_at, k.third_party_name, k.method, p.name point, a.status ack_status FROM kit_pickups k LEFT JOIN pickup_points p ON p.id=k.point_id LEFT JOIN kit_acks a ON a.pickup_id=k.id WHERE k.registration_id=?', g.id) || null;
}

/** Envia ao participante (e-mail informado na inscrição) o resumo e o link do ingresso. Limite por 24 horas. */
async function sendToParticipant(req, g) {
  const user = req.user;
  if (!user.email_verified_at) throw new UserError('Confirme o e-mail da sua conta para enviar ingressos (o link de confirmação está em Minha conta).', 403);
  if (!canSend(user, g)) throw new UserError('Este ingresso não pode ser enviado por você (é preciso ser quem fez a inscrição e o participante ter e-mail).');
  const toHash = recipientHash(g.email);
  return await db.tx(async () => {
    const since = new Date(Date.now() - 864e5).toISOString();
    const n = await db.one('SELECT COUNT(*) FILTER (WHERE registration_id=? AND sent_by=?) t, COUNT(*) FILTER (WHERE sent_by=?) b, COUNT(*) FILTER (WHERE to_hash=?) d FROM ticket_sends WHERE created_at>=? AND (sent_by=? OR to_hash=?)',
      g.id, user.id, user.id, toHash, since, user.id, toHash);
    if (Number(n.t) >= SEND_LIMIT.perTicket) throw new UserError(`Este ingresso já foi enviado ${SEND_LIMIT.perTicket} vezes nas últimas 24 horas. Tente de novo amanhã.`, 429);
    if (Number(n.b) >= SEND_LIMIT.perBuyer) throw new UserError(`Limite de ${SEND_LIMIT.perBuyer} envios de ingresso por dia atingido. Tente de novo amanhã.`, 429);
    if (Number(n.d) >= SEND_LIMIT.perRecipient) throw new UserError('Este e-mail já recebeu ingressos várias vezes nas últimas 24 horas. Tente de novo amanhã.', 429);
    await db.run('INSERT INTO ticket_sends(registration_id,sent_by,to_hash,created_at) VALUES(?,?,?,?)', g.id, user.id, toHash, nowIso());
    const pts = await pickupPoints(g.event_id);
    const where = [g.venue, g.address, g.city && g.state ? `${g.city}/${g.state}` : g.city].filter(Boolean).join(' — ');
    // nomes digitados por quem fez a inscrição: uma linha, sem links e curtos (o e-mail sai com o remetente da plataforma)
    const lines = [
      `Olá, ${mailText(g.name)}!`, '', `${mailText(user.name)} fez a sua inscrição em ${g.event_name}. Este é o seu ingresso:`, '',
      `Evento: ${g.event_name}`, `Data e horário: ${fmtDateTime(g.start_utc, g.timezone)} (horário de ${tzLabel(g.timezone)})`, where ? `Local: ${where}` : null,
      `Modalidade: ${g.modality}${g.category ? ` · categoria ${g.category}` : ''}`, `Número de peito: ${g.bib || 'a definir'}`,
      g.kit ? `Kit: ${g.kit}${g.kit_size ? ` · camiseta ${g.kit_size}` : ''}` : null,
      g.donation_item ? `Inscrição por doação: leve ${g.donation_item} no dia da retirada do kit.` : null,
      g.kit_pickup_info ? `Retirada do kit: ${String(g.kit_pickup_info).replace(/\s+/g, ' ').trim()}` : null,
      pts.length ? `Pontos de retirada: ${pts.map((p) => p.name).join('; ')}` : null,
      `Código do pedido: ${g.code}`, '',
      `Para ver o ingresso com o QR Code de retirada do kit no celular, entre no site com este e-mail (${g.email}) — se ainda não tem conta, crie uma gratuitamente e confirme o e-mail — e abra:`,
      `${config.baseUrl}/minha-conta/ingressos/${g.id}`, '', 'Apresente o QR Code na retirada do kit. Ele não contém seus dados pessoais.',
    ].filter((l) => l !== null);
    await sendMail(g.email, `Seu ingresso — ${g.event_name}`, lines.join('\n'));
    await audit(req, 'ticket.sent', { entity: 'registration', entityId: g.id, detail: { event: g.event_id } });
    return true;
  });
}

module.exports = { listFor, loadFor, roleOf, isParticipant, sameEmail, mailText, canSend, qrUrl, qrSvg, qrPng, extrasOf, pickupPoints, pickupOf, sendToParticipant, SEND_LIMIT };
