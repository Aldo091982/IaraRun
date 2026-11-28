'use strict';
/** Tradução das situações gravadas em inglês no banco para rótulos em pt-BR com cor do selo. */
const { badge } = require('../views/layout');

const STATUS = {
  document: { submitted: ['Enviado — aguardando análise', 'warn'], pending: ['Pendente', 'warn'], verified: ['Verificado', 'ok'], rejected: ['Recusado', 'danger'] },
  user: { active: ['Ativo', 'ok'], suspended: ['Suspenso', 'danger'], blocked: ['Bloqueado', 'danger'], pending: ['Pendente', 'warn'], deleted: ['Excluído', 'muted'] },
  event: { draft: ['Rascunho', 'muted'], published: ['Publicado', 'ok'], closed: ['Inscrições encerradas', 'warn'], cancelled: ['Cancelado', 'danger'], completed: ['Realizado', 'info'] },
  registration: { reserved: ['Reservada', 'warn'], confirmed: ['Confirmada', 'ok'], cancelled: ['Cancelada', 'muted'], refunded: ['Reembolsada', 'muted'], expired: ['Reserva expirada', 'muted'] },
  analysis: { done: ['Analisado', 'info'], not_analyzed: ['Não analisado', 'warn'], error: ['Falha na análise', 'danger'], pending: ['Em andamento', 'muted'] },
};
const GENERIC = { pending: ['Pendente', 'warn'], verified: ['Verificado', 'ok'], rejected: ['Recusado', 'danger'], active: ['Ativo', 'ok'], approved: ['Aprovado', 'ok'], denied: ['Recusado', 'danger'], open: ['Aberto', 'warn'], closed: ['Fechado', 'muted'], cancelled: ['Cancelado', 'danger'], submitted: ['Enviado', 'warn'] };

function statusLabel(kind, value) { return (STATUS[kind] || {})[value] || GENERIC[value] || [value ? String(value) : '—', 'muted']; }
const statusBadge = (kind, value) => { const [l, t] = statusLabel(kind, value); return badge(l, t); };
module.exports = { STATUS, statusLabel, statusBadge };
