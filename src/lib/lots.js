'use strict';
/**
 * Tipos de lote: inscrição paga, gratuita ou por doação de alimento.
 * - Doação: o preço é sempre 0 (forçado aqui e por uma restrição no banco) e o item é obrigatório.
 *   O item é copiado para cada inscrição (registrations.donation_item), então editar o lote depois
 *   não muda o que já foi combinado com quem se inscreveu.
 * - Lotes antigos (kind NULL) seguem o preço: 0 = gratuito, acima de 0 = pago.
 * - Doação não cobra comissão nem exige recebimento configurado: o valor da inscrição é 0, como no gratuito.
 */
const { brl, toCents, UserError } = require('./util');

const KINDS = { paid: 'Paga', free: 'Gratuita', donation: 'Doação de alimento' };
const DONATION_EXAMPLE = '1 kg de alimento não perecível';
const DONATION_MAX = 120;

const kindOf = (l) => (l?.kind === 'donation' ? 'donation' : Number(l?.price_cents || 0) > 0 ? 'paid' : 'free');
const isDonation = (l) => kindOf(l) === 'donation';
/** Texto do preço na página do evento e no assistente: "R$ 50,00", "Gratuito" ou "Doação: 1 kg de…". */
const priceLabel = (l) => (isDonation(l) ? `Doação: ${l.donation_item}` : Number(l?.price_cents || 0) > 0 ? brl(l.price_cents) : 'Gratuito');
/** Texto curto na escolha da modalidade (inscrição). */
const optionLabel = (l) => (isDonation(l) ? `doação de ${l.donation_item}` : Number(l?.price_cents || 0) > 0 ? brl(l.price_cents) : 'gratuito');

/**
 * Lê o formulário do lote (assistente do evento) e devolve { kind, price_cents, donation_item }.
 * Sem o campo "tipo" (formulários antigos), o tipo vem do preço.
 */
function parseLotForm(b) {
  const raw = String(b.kind || '').trim();
  if (raw && !KINDS[raw]) throw new UserError('Tipo de inscrição inválido.');
  const price = toCents(b.price);
  const kind = raw || (price > 0 ? 'paid' : 'free');
  if (kind === 'donation') {
    const item = String(b.donation_item || '').replace(/\s+/g, ' ').trim();
    if (item.length < 3) throw new UserError(`Inscrição por doação: informe o item a doar (ex.: ${DONATION_EXAMPLE}).`);
    if (item.length > DONATION_MAX) throw new UserError(`O item da doação deve ter até ${DONATION_MAX} caracteres.`);
    return { kind, price_cents: 0, donation_item: item }; // preço sempre 0, mesmo que o formulário mande outro valor
  }
  if (kind === 'paid' && price <= 0) throw new UserError('Lote pago: informe o preço (ou escolha "Gratuita").');
  return { kind, price_cents: kind === 'free' ? 0 : price, donation_item: null };
}

module.exports = { KINDS, DONATION_EXAMPLE, kindOf, isDonation, priceLabel, optionLabel, parseLotForm };
