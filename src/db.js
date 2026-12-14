'use strict';
/**
 * Acesso ao PostgreSQL (driver pg).
 * - Consultas escritas com "?"; convertidas para $1, $2... antes de enviar.
 * - db.tx(fn): transação com trava consultiva (pg_advisory_xact_lock) que serializa as escritas
 *   críticas (vagas, estoque, pagamentos) entre requisições e entre instâncias do app.
 *   Consultas dentro de fn usam automaticamente a conexão da transação (AsyncLocalStorage).
 * - Datas gravadas como texto ISO 8601 em UTC (mesmo formato do JavaScript), comparáveis como texto.
 */
const { AsyncLocalStorage } = require('node:async_hooks');
const pg = require('pg');
const config = require('./config');

// BIGINT e NUMERIC chegam como texto no pg; aqui viram number (os valores do app cabem com folga)
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));

const NOW = `to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const TX_LOCK = 724100; // chave da trava consultiva das transações do app
const migrations = [
// 001 núcleo
[
  `CREATE EXTENSION IF NOT EXISTS citext`,
  `CREATE TABLE users (
  id BIGSERIAL PRIMARY KEY,
  email CITEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  email_verified_at TEXT,
  is_admin BIGINT NOT NULL DEFAULT 0,
  cpf TEXT,
  birth_date TEXT,
  gender TEXT,
  phone TEXT,
  city TEXT,
  state TEXT,
  emergency_name TEXT,
  emergency_phone TEXT,
  shirt_size TEXT,
  marketing_opt_in BIGINT NOT NULL DEFAULT 0,
  notify_prefs TEXT NOT NULL DEFAULT '{}',
  public_results BIGINT NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active',
  is_demo BIGINT NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (${NOW})
)`,
  `CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  context TEXT NOT NULL DEFAULT 'athlete',
  csrf TEXT NOT NULL,
  expires_at TEXT NOT NULL
)`,
  `CREATE TABLE tokens (
  token_hash TEXT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  type TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
)`,
  `CREATE TABLE outbox (
  id BIGSERIAL PRIMARY KEY,
  to_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'transactional',
  created_at TEXT NOT NULL DEFAULT (${NOW})
)`,
  `CREATE TABLE settings (
  "key" TEXT PRIMARY KEY,
  value TEXT NOT NULL
)`,
  `CREATE TABLE audit_log (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT,
  org_id BIGINT,
  action TEXT NOT NULL,
  entity TEXT,
  entity_id TEXT,
  detail TEXT,
  ip TEXT,
  created_at TEXT NOT NULL DEFAULT (${NOW})
)`,
  `CREATE INDEX audit_org ON audit_log(org_id, created_at)`,
  `CREATE TABLE consents (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL,
  doc_key TEXT NOT NULL,
  version TEXT NOT NULL,
  context TEXT,
  accepted_at TEXT NOT NULL DEFAULT (${NOW}),
  ip TEXT
)`,
  `CREATE TABLE organizations (
  id BIGSERIAL PRIMARY KEY,
  cnpj TEXT NOT NULL UNIQUE,
  legal_name TEXT,
  trade_name TEXT,
  cnpj_status TEXT,
  address TEXT NOT NULL DEFAULT '{}',
  cnpj_source TEXT NOT NULL DEFAULT 'manual',
  cnpj_checked_at TEXT,
  logo_path TEXT,
  website TEXT,
  support_phone TEXT,
  support_email TEXT,
  bio TEXT,
  status TEXT NOT NULL DEFAULT 'onboarding',
  status_note TEXT,
  mp_status TEXT NOT NULL DEFAULT 'none',
  mp_user_id TEXT,
  mp_configured_at TEXT,
  api_key_hash TEXT,
  is_demo BIGINT NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (${NOW})
)`,
  `CREATE TABLE org_members (
  org_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  role TEXT NOT NULL,
  permissions TEXT NOT NULL DEFAULT '[]',
  event_ids TEXT,
  created_at TEXT NOT NULL DEFAULT (${NOW}),
  PRIMARY KEY (org_id, user_id)
)`,
  `CREATE TABLE org_access_requests (
  id BIGSERIAL PRIMARY KEY,
  org_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  message TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  decided_by BIGINT,
  decided_at TEXT,
  created_at TEXT NOT NULL DEFAULT (${NOW})
)`,
  `CREATE TABLE onboarding_drafts (
  user_id BIGINT PRIMARY KEY,
  step BIGINT NOT NULL DEFAULT 1,
  data TEXT NOT NULL DEFAULT '{}',
  org_id BIGINT,
  updated_at TEXT NOT NULL DEFAULT (${NOW})
)`,
  `CREATE TABLE documents (
  id BIGSERIAL PRIMARY KEY,
  org_id BIGINT,
  user_id BIGINT NOT NULL,
  kind TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  original_name TEXT,
  mime TEXT NOT NULL,
  size BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'submitted',
  reviewed_by BIGINT,
  reviewed_at TEXT,
  review_note TEXT,
  created_at TEXT NOT NULL DEFAULT (${NOW})
)`,
  `CREATE TABLE events (
  id BIGSERIAL PRIMARY KEY,
  org_id BIGINT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT,
  sport TEXT NOT NULL DEFAULT 'Corrida de rua',
  start_local TEXT,
  timezone TEXT NOT NULL DEFAULT 'America/Sao_Paulo',
  start_utc TEXT,
  venue TEXT,
  address TEXT,
  city TEXT,
  state TEXT,
  route_info TEXT,
  route_url TEXT,
  cover_path TEXT,
  regulation TEXT,
  regulation_version BIGINT NOT NULL DEFAULT 0,
  change_policy TEXT,
  cancel_policy TEXT,
  change_deadline_utc TEXT,
  allow_transfer BIGINT NOT NULL DEFAULT 0,
  allow_modality_change BIGINT NOT NULL DEFAULT 1,
  allow_shirt_change BIGINT NOT NULL DEFAULT 1,
  change_fee_cents BIGINT NOT NULL DEFAULT 0,
  kit_pickup_info TEXT,
  support_phone TEXT,
  support_email TEXT,
  fee_percent DOUBLE PRECISION NOT NULL DEFAULT 0,
  fee_payer TEXT NOT NULL DEFAULT 'athlete',
  reservation_minutes BIGINT NOT NULL DEFAULT 15,
  allow_duplicate BIGINT NOT NULL DEFAULT 0,
  capacity BIGINT,
  ranking_basis TEXT NOT NULL DEFAULT 'net',
  review_days BIGINT NOT NULL DEFAULT 3,
  allow_third_party_pickup BIGINT NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'draft',
  wizard_step BIGINT NOT NULL DEFAULT 1,
  published_at TEXT,
  is_demo BIGINT NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (${NOW}),
  updated_at TEXT
)`,
  `CREATE INDEX events_org ON events(org_id)`,
  `CREATE TABLE modalities (
  id BIGSERIAL PRIMARY KEY,
  event_id BIGINT NOT NULL,
  name TEXT NOT NULL,
  distance_km DOUBLE PRECISION,
  capacity BIGINT,
  start_time TEXT,
  sort BIGINT NOT NULL DEFAULT 0
)`,
  `CREATE TABLE categories (
  id BIGSERIAL PRIMARY KEY,
  event_id BIGINT NOT NULL,
  modality_id BIGINT,
  name TEXT NOT NULL,
  gender TEXT NOT NULL DEFAULT 'any',
  min_age BIGINT,
  max_age BIGINT
)`,
  `CREATE TABLE lots (
  id BIGSERIAL PRIMARY KEY,
  event_id BIGINT NOT NULL,
  modality_id BIGINT,
  name TEXT NOT NULL,
  price_cents BIGINT NOT NULL DEFAULT 0,
  starts_utc TEXT,
  ends_utc TEXT,
  quantity BIGINT,
  sort BIGINT NOT NULL DEFAULT 0
)`,
  `CREATE TABLE kits (
  id BIGSERIAL PRIMARY KEY,
  event_id BIGINT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  extra_price_cents BIGINT NOT NULL DEFAULT 0,
  has_shirt BIGINT NOT NULL DEFAULT 1
)`,
  `CREATE TABLE kit_sizes (
  id BIGSERIAL PRIMARY KEY,
  kit_id BIGINT NOT NULL,
  size TEXT NOT NULL,
  stock BIGINT NOT NULL DEFAULT 0,
  UNIQUE(kit_id, size)
)`,
  `CREATE TABLE products (
  id BIGSERIAL PRIMARY KEY,
  event_id BIGINT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  price_cents BIGINT NOT NULL,
  active BIGINT NOT NULL DEFAULT 1
)`,
  `CREATE TABLE product_variants (
  id BIGSERIAL PRIMARY KEY,
  product_id BIGINT NOT NULL,
  label TEXT NOT NULL,
  stock BIGINT NOT NULL DEFAULT 0
)`,
  `CREATE TABLE questions (
  id BIGSERIAL PRIMARY KEY,
  event_id BIGINT NOT NULL,
  modality_id BIGINT,
  label TEXT NOT NULL,
  purpose TEXT,
  type TEXT NOT NULL DEFAULT 'text',
  options TEXT NOT NULL DEFAULT '[]',
  required BIGINT NOT NULL DEFAULT 0,
  active BIGINT NOT NULL DEFAULT 1,
  version BIGINT NOT NULL DEFAULT 1,
  sort BIGINT NOT NULL DEFAULT 0
)`,
  `CREATE TABLE coupons (
  id BIGSERIAL PRIMARY KEY,
  event_id BIGINT NOT NULL,
  code CITEXT NOT NULL,
  percent_off DOUBLE PRECISION,
  amount_off_cents BIGINT,
  max_uses BIGINT,
  min_group BIGINT NOT NULL DEFAULT 1,
  active BIGINT NOT NULL DEFAULT 1,
  UNIQUE(event_id, code)
)`,
  `CREATE TABLE teams (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'equipe',
  owner_user_id BIGINT,
  created_at TEXT NOT NULL DEFAULT (${NOW})
)`,
  `CREATE TABLE team_members (
  team_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  PRIMARY KEY(team_id, user_id)
)`,
  `CREATE TABLE favorites (
  user_id BIGINT NOT NULL,
  event_id BIGINT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (${NOW}),
  PRIMARY KEY(user_id, event_id)
)`,
  `CREATE TABLE orders (
  id BIGSERIAL PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  user_id BIGINT NOT NULL,
  event_id BIGINT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'registration',
  status TEXT NOT NULL DEFAULT 'pending',
  subtotal_cents BIGINT NOT NULL DEFAULT 0,
  discount_cents BIGINT NOT NULL DEFAULT 0,
  fee_cents BIGINT NOT NULL DEFAULT 0,
  total_cents BIGINT NOT NULL DEFAULT 0,
  organizer_fee_cents BIGINT NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'BRL',
  coupon_id BIGINT,
  expires_at TEXT,
  provider TEXT,
  provider_ref TEXT,
  checkout_url TEXT,
  paid_at TEXT,
  exception_note TEXT,
  related_registration_id BIGINT,
  change_payload TEXT,
  created_at TEXT NOT NULL DEFAULT (${NOW}),
  updated_at TEXT
)`,
  `CREATE INDEX orders_event ON orders(event_id, status)`,
  `CREATE TABLE registrations (
  id BIGSERIAL PRIMARY KEY,
  order_id BIGINT NOT NULL,
  event_id BIGINT NOT NULL,
  modality_id BIGINT NOT NULL,
  lot_id BIGINT,
  category_id BIGINT,
  kit_id BIGINT,
  kit_size TEXT,
  user_id BIGINT,
  buyer_user_id BIGINT NOT NULL,
  name TEXT NOT NULL,
  email CITEXT,
  cpf TEXT,
  birth_date TEXT,
  gender TEXT,
  guardian_name TEXT,
  guardian_cpf TEXT,
  team_name TEXT,
  price_cents BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'reserved',
  bib TEXT,
  qr_token TEXT NOT NULL UNIQUE,
  regulation_version BIGINT,
  regulation_accepted_at TEXT,
  answers TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (${NOW}),
  confirmed_at TEXT,
  cancelled_at TEXT
)`,
  `CREATE INDEX reg_event ON registrations(event_id, status)`,
  `CREATE TABLE order_items (
  id BIGSERIAL PRIMARY KEY,
  order_id BIGINT NOT NULL,
  registration_id BIGINT,
  variant_id BIGINT NOT NULL,
  qty BIGINT NOT NULL,
  unit_price_cents BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'reserved',
  picked_up_at TEXT,
  picked_up_by BIGINT
)`,
  `CREATE TABLE payments (
  id BIGSERIAL PRIMARY KEY,
  order_id BIGINT NOT NULL,
  provider TEXT NOT NULL,
  provider_payment_id TEXT NOT NULL,
  status TEXT NOT NULL,
  status_detail TEXT,
  method TEXT,
  amount_cents BIGINT,
  currency TEXT,
  refunded_cents BIGINT NOT NULL DEFAULT 0,
  provider_updated_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (${NOW}),
  UNIQUE(provider, provider_payment_id)
)`,
  `CREATE TABLE webhook_events (
  id BIGSERIAL PRIMARY KEY,
  provider TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  topic TEXT,
  resource_id TEXT,
  signature_ok BIGINT NOT NULL,
  result TEXT,
  received_at TEXT NOT NULL DEFAULT (${NOW})
)`,
  `CREATE TABLE sim_payments (
  id TEXT PRIMARY KEY,
  order_code TEXT NOT NULL,
  status TEXT NOT NULL,
  amount_cents BIGINT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'BRL',
  method TEXT,
  refunded_cents BIGINT NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
)`,
  `CREATE TABLE requests (
  id BIGSERIAL PRIMARY KEY,
  registration_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  response TEXT,
  decided_by BIGINT,
  decided_at TEXT,
  refund_cents BIGINT,
  created_at TEXT NOT NULL DEFAULT (${NOW})
)`,
  `CREATE TABLE payment_exceptions (
  id BIGSERIAL PRIMARY KEY,
  order_id BIGINT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  resolution TEXT,
  created_at TEXT NOT NULL DEFAULT (${NOW})
)`,
  `CREATE TABLE pickup_points (
  id BIGSERIAL PRIMARY KEY,
  event_id BIGINT NOT NULL,
  name TEXT NOT NULL
)`,
  `CREATE TABLE kit_pickups (
  id BIGSERIAL PRIMARY KEY,
  registration_id BIGINT NOT NULL UNIQUE,
  operator_id BIGINT NOT NULL,
  point_id BIGINT,
  third_party_name TEXT,
  third_party_doc TEXT,
  picked_at TEXT NOT NULL DEFAULT (${NOW})
)`,
  `CREATE TABLE checkins (
  id BIGSERIAL PRIMARY KEY,
  registration_id BIGINT NOT NULL UNIQUE,
  operator_id BIGINT NOT NULL,
  point_id BIGINT,
  at TEXT NOT NULL DEFAULT (${NOW})
)`,
  `CREATE TABLE result_versions (
  id BIGSERIAL PRIMARY KEY,
  event_id BIGINT NOT NULL,
  version BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  note TEXT,
  created_by BIGINT,
  published_at TEXT,
  created_at TEXT NOT NULL DEFAULT (${NOW}),
  UNIQUE(event_id, version)
)`,
  `CREATE TABLE results (
  id BIGSERIAL PRIMARY KEY,
  version_id BIGINT NOT NULL,
  event_id BIGINT NOT NULL,
  registration_id BIGINT,
  bib TEXT,
  name TEXT,
  modality_id BIGINT,
  category_id BIGINT,
  gender TEXT,
  gun_s BIGINT,
  net_s BIGINT,
  status TEXT NOT NULL,
  pace_s_km BIGINT,
  rank_overall BIGINT,
  rank_gender BIGINT,
  rank_category BIGINT
)`,
  `CREATE INDEX results_version ON results(version_id)`,
  `CREATE TABLE result_reviews (
  id BIGSERIAL PRIMARY KEY,
  event_id BIGINT NOT NULL,
  registration_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  response TEXT,
  responded_by BIGINT,
  responded_at TEXT,
  created_at TEXT NOT NULL DEFAULT (${NOW})
)`,
  `CREATE TABLE athlete_records (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL,
  event_name TEXT NOT NULL,
  date TEXT,
  distance_km DOUBLE PRECISION NOT NULL,
  time_s BIGINT NOT NULL,
  source TEXT NOT NULL DEFAULT 'athlete',
  created_at TEXT NOT NULL DEFAULT (${NOW})
)`,
  `CREATE TABLE support_tickets (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL,
  org_id BIGINT,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  response TEXT,
  created_at TEXT NOT NULL DEFAULT (${NOW})
)`,
  `CREATE INDEX sessions_user ON sessions(user_id)`,
  `CREATE INDEX modalities_event ON modalities(event_id)`,
  `CREATE INDEX categories_event ON categories(event_id)`,
  `CREATE INDEX lots_event ON lots(event_id)`,
  `CREATE INDEX kits_event ON kits(event_id)`,
  `CREATE INDEX products_event ON products(event_id)`,
  `CREATE INDEX variants_product ON product_variants(product_id)`,
  `CREATE INDEX questions_event ON questions(event_id)`,
  `CREATE INDEX reg_order ON registrations(order_id)`,
  `CREATE INDEX reg_user ON registrations(user_id)`,
  `CREATE INDEX items_order ON order_items(order_id)`,
  `CREATE INDEX payments_order ON payments(order_id)`,
  `CREATE INDEX orders_user ON orders(user_id)`,
  `CREATE INDEX results_event ON results(event_id)`,
  `CREATE INDEX docs_org ON documents(org_id)`,
  `CREATE INDEX outbox_to ON outbox(to_email)`,
  `CREATE INDEX sim_order ON sim_payments(order_code)`,
],
// 002 login com provedores externos (Google)
[
  `CREATE TABLE user_identities (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL,
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  email TEXT,
  created_at TEXT NOT NULL DEFAULT (${NOW}),
  last_login_at TEXT,
  UNIQUE(provider, subject)
)`,
  `CREATE INDEX user_identities_user ON user_identities(user_id)`,
],
// 003 organizador pessoa física, foto de perfil, envio real de e-mail, SMS e WhatsApp
[
  `ALTER TABLE organizations ALTER COLUMN cnpj DROP NOT NULL`,
  `ALTER TABLE organizations ADD COLUMN person_type TEXT NOT NULL DEFAULT 'pj'`,
  `ALTER TABLE organizations ADD COLUMN cpf TEXT`,
  `CREATE UNIQUE INDEX organizations_cpf_unique ON organizations(cpf) WHERE cpf IS NOT NULL`,
  `ALTER TABLE users ADD COLUMN avatar_path TEXT`,
  `ALTER TABLE outbox ADD COLUMN status TEXT NOT NULL DEFAULT 'local'`,
  `ALTER TABLE outbox ADD COLUMN attempts BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE outbox ADD COLUMN sent_at TEXT`,
  `ALTER TABLE outbox ADD COLUMN error TEXT`,
  `CREATE INDEX outbox_status ON outbox(status)`,
  `CREATE TABLE message_log (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT,
  channel TEXT NOT NULL,
  to_phone TEXT NOT NULL,
  body TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'transactional',
  status TEXT NOT NULL DEFAULT 'queued',
  provider_id TEXT,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (${NOW}),
  sent_at TEXT
)`,
  `CREATE INDEX message_log_user ON message_log(user_id)`,
],
// 004 fila de envio: reserva com horário (várias instâncias) e tentativas de SMS/WhatsApp
[
  `ALTER TABLE outbox ADD COLUMN claimed_at TEXT`,
  `ALTER TABLE message_log ADD COLUMN claimed_at TEXT`,
  `ALTER TABLE message_log ADD COLUMN attempts BIGINT NOT NULL DEFAULT 0`,
],
// 005 estoque dos itens do kit (camiseta continua em kit_sizes) e histórico de movimentações
[
  `CREATE TABLE kit_items (
  id BIGSERIAL PRIMARY KEY,
  kit_id BIGINT NOT NULL,
  name TEXT NOT NULL,
  stock BIGINT,
  limits_sales BIGINT NOT NULL DEFAULT 1,
  sort BIGINT NOT NULL DEFAULT 0,
  UNIQUE(kit_id, name)
)`,
  `CREATE TABLE kit_stock_moves (
  id BIGSERIAL PRIMARY KEY,
  event_id BIGINT NOT NULL,
  kit_id BIGINT NOT NULL,
  item_id BIGINT,
  size TEXT,
  label TEXT,
  kind TEXT NOT NULL,
  delta BIGINT NOT NULL,
  new_stock BIGINT,
  reason TEXT NOT NULL,
  user_id BIGINT,
  created_at TEXT NOT NULL DEFAULT (${NOW})
)`,
  `CREATE INDEX kit_stock_moves_event ON kit_stock_moves(event_id, id)`,
],
// 006 divulgação: banner e texto de compartilhamento, banners do evento e da página inicial, links rápidos
[
  `ALTER TABLE events ADD COLUMN share_banner_path TEXT`,
  `ALTER TABLE events ADD COLUMN share_text TEXT`,
  `CREATE TABLE event_banners (
  id BIGSERIAL PRIMARY KEY,
  event_id BIGINT NOT NULL,
  image_path TEXT NOT NULL,
  title TEXT,
  sort BIGINT NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (${NOW})
)`,
  `CREATE INDEX event_banners_event ON event_banners(event_id, sort, id)`,
  `CREATE TABLE home_banners (
  id BIGSERIAL PRIMARY KEY,
  image_path TEXT NOT NULL,
  title TEXT NOT NULL,
  subtitle TEXT,
  link TEXT,
  button_text TEXT,
  starts_utc TEXT,
  ends_utc TEXT,
  active BIGINT NOT NULL DEFAULT 1,
  sort BIGINT NOT NULL DEFAULT 0,
  created_by BIGINT,
  created_at TEXT NOT NULL DEFAULT (${NOW}),
  updated_at TEXT
)`,
  `CREATE TABLE share_links (
  id BIGSERIAL PRIMARY KEY,
  event_id BIGINT NOT NULL,
  code TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  destination TEXT NOT NULL DEFAULT 'event',
  coupon_code TEXT,
  utm_source TEXT,
  utm_medium TEXT,
  utm_campaign TEXT,
  clicks BIGINT NOT NULL DEFAULT 0,
  active BIGINT NOT NULL DEFAULT 1,
  is_default BIGINT NOT NULL DEFAULT 0,
  created_by BIGINT,
  created_at TEXT NOT NULL DEFAULT (${NOW})
)`,
  `CREATE INDEX share_links_event ON share_links(event_id, id)`,
  `ALTER TABLE orders ADD COLUMN share_link_id BIGINT`,
  `CREATE INDEX orders_share_link ON orders(share_link_id) WHERE share_link_id IS NOT NULL`,
],
// 007 análise de documentos com IA (sugestão para quem analisa; nunca decide sozinha)
[
  `CREATE TABLE document_analyses (
  id BIGSERIAL PRIMARY KEY,
  document_id BIGINT NOT NULL,
  status TEXT NOT NULL,
  result TEXT,
  model TEXT,
  created_by BIGINT,
  created_at TEXT NOT NULL DEFAULT (${NOW})
)`,
  `CREATE INDEX document_analyses_doc ON document_analyses(document_id, id)`,
],
// 008 vídeos do YouTube no evento e pedidos de destaque na página inicial feitos por organizadores
[
  `CREATE TABLE event_videos (
  id BIGSERIAL PRIMARY KEY,
  event_id BIGINT NOT NULL,
  youtube_id TEXT NOT NULL,
  title TEXT,
  verified BIGINT NOT NULL DEFAULT 0,
  sort BIGINT NOT NULL DEFAULT 0,
  created_by BIGINT,
  created_at TEXT NOT NULL DEFAULT (${NOW})
)`,
  `CREATE INDEX event_videos_event ON event_videos(event_id, sort, id)`,
  `CREATE TABLE home_banner_requests (
  id BIGSERIAL PRIMARY KEY,
  event_id BIGINT NOT NULL,
  org_id BIGINT NOT NULL,
  image_path TEXT NOT NULL,
  title TEXT NOT NULL,
  subtitle TEXT,
  starts_utc TEXT,
  ends_utc TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  reason TEXT,
  banner_id BIGINT,
  requested_by BIGINT,
  decided_by BIGINT,
  decided_at TEXT,
  created_at TEXT NOT NULL DEFAULT (${NOW})
)`,
  `CREATE INDEX home_banner_requests_status ON home_banner_requests(status, id)`,
  `CREATE INDEX home_banner_requests_event ON home_banner_requests(event_id, id)`,
],
// 009 cobranças Pix direto no banco (API Pix padrão BACEN): txid ↔ pedido; cobrança de teste sem pedido
[
  `CREATE TABLE pix_charges (
  id BIGSERIAL PRIMARY KEY,
  txid TEXT NOT NULL UNIQUE,
  order_id BIGINT,
  is_test BIGINT NOT NULL DEFAULT 0,
  bank TEXT NOT NULL,
  env TEXT NOT NULL,
  pix_key TEXT NOT NULL,
  amount_cents BIGINT NOT NULL,
  copia_cola TEXT,
  expires_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  e2eid TEXT,
  paid_at TEXT,
  last_checked_at TEXT,
  created_by BIGINT,
  created_at TEXT NOT NULL DEFAULT (${NOW}),
  updated_at TEXT NOT NULL DEFAULT (${NOW})
)`,
  `CREATE INDEX pix_charges_order ON pix_charges(order_id, id)`,
  `CREATE INDEX pix_charges_active ON pix_charges(status, expires_at) WHERE status='active'`,
],
// 010 recebimento por organização: modelo (conta do organizador × conta da plataforma), comissão,
// dados de repasse e contas próprias (Mercado Pago por OAuth, Pix no banco) criptografados;
// termos congelados em cada pedido; repasses com comprovante
[
  `ALTER TABLE organizations ADD COLUMN receiver_model TEXT`, // NULL = ainda não escolheu (cobrança real bloqueada)
  `ALTER TABLE organizations ADD COLUMN receiver_changed_at TEXT`,
  `ALTER TABLE organizations ADD COLUMN platform_fee_percent DOUBLE PRECISION`, // NULL = percentual padrão
  `ALTER TABLE organizations ADD COLUMN mp_fee_mode TEXT`, // NULL = padrão | 'retain' | 'inform'
  `ALTER TABLE organizations ADD COLUMN payout_account TEXT`, // criptografado
  `ALTER TABLE organizations ADD COLUMN payout_account_at TEXT`,
  `ALTER TABLE organizations ADD COLUMN mp_oauth TEXT`, // criptografado: access/refresh token
  `ALTER TABLE organizations ADD COLUMN mp_oauth_status TEXT NOT NULL DEFAULT 'none'`, // none | connected | expired
  `ALTER TABLE organizations ADD COLUMN mp_oauth_at TEXT`,
  `ALTER TABLE organizations ADD COLUMN pix_bank TEXT`, // criptografado: credenciais e certificado do banco do organizador
  `ALTER TABLE organizations ADD COLUMN pix_bank_verified TEXT`,
  `ALTER TABLE orders ADD COLUMN receiver_model TEXT`,
  `ALTER TABLE orders ADD COLUMN receiver_account TEXT`, // platform | org_mp | org_pix
  `ALTER TABLE orders ADD COLUMN platform_fee_percent DOUBLE PRECISION`,
  `ALTER TABLE orders ADD COLUMN platform_fee_cents BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE orders ADD COLUMN payout_id BIGINT`,
  `CREATE INDEX orders_payout ON orders(payout_id) WHERE payout_id IS NOT NULL`,
  `ALTER TABLE payments ADD COLUMN account TEXT NOT NULL DEFAULT 'platform'`, // platform | org:<id>
  `ALTER TABLE payments ADD COLUMN fee_cents BIGINT`, // taxa do meio de pagamento informada pelo provedor
  `ALTER TABLE payments ADD COLUMN marketplace_fee_cents BIGINT`, // comissão retida automaticamente (Mercado Pago)
  `ALTER TABLE pix_charges ADD COLUMN org_id BIGINT`, // NULL = conta da plataforma
  `CREATE TABLE payouts (
  id BIGSERIAL PRIMARY KEY,
  org_id BIGINT NOT NULL,
  orders_count BIGINT NOT NULL,
  gross_cents BIGINT NOT NULL,
  refunded_cents BIGINT NOT NULL DEFAULT 0,
  gateway_fee_cents BIGINT NOT NULL DEFAULT 0,
  platform_cents BIGINT NOT NULL DEFAULT 0,
  net_cents BIGINT NOT NULL,
  paid_on TEXT NOT NULL,
  receipt_key TEXT,
  receipt_name TEXT,
  receipt_mime TEXT,
  note TEXT,
  created_by BIGINT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (${NOW})
)`,
  `CREATE INDEX payouts_org ON payouts(org_id, id)`,
],
// 011 recebimentos: pagamento real × teste/demonstração (só o real entra em repasse), líquido congelado
// no repasse (reembolso depois dele vira acerto), devoluções Pix em processamento no banco e espera
// depois de falha na renovação do Mercado Pago do organizador
[
  `ALTER TABLE payments ADD COLUMN live BIGINT`, // 1 = dinheiro real · 0 = teste/demonstração · NULL = anterior (não classificado)
  `UPDATE payments SET live=0 WHERE provider='simulator'`,
  `ALTER TABLE orders ADD COLUMN payout_net_cents BIGINT`, // líquido do pedido no momento do repasse
  `ALTER TABLE organizations ADD COLUMN mp_oauth_refresh_failed_at TEXT`,
  `CREATE TABLE pix_refunds (
  id BIGSERIAL PRIMARY KEY,
  order_id BIGINT NOT NULL,
  payment_id BIGINT NOT NULL,
  txid TEXT NOT NULL,
  e2eid TEXT NOT NULL,
  refund_id TEXT NOT NULL,
  amount_cents BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'processing',
  reason TEXT,
  last_checked_at TEXT,
  created_by BIGINT,
  created_at TEXT NOT NULL DEFAULT (${NOW}),
  updated_at TEXT NOT NULL DEFAULT (${NOW})
)`,
  `CREATE INDEX pix_refunds_open ON pix_refunds(status, id) WHERE status='processing'`,
  `CREATE INDEX pix_refunds_payment ON pix_refunds(payment_id)`,
],
// 012 Central de IA: uso de cada chamada a provedor de IA (sem conteúdo), base do limite mensal por organização
[
  `CREATE TABLE ai_usage (
  id BIGSERIAL PRIMARY KEY,
  feature TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT,
  org_id BIGINT,
  attempt BIGINT NOT NULL DEFAULT 1,
  ok BIGINT,
  outcome TEXT NOT NULL DEFAULT 'pending',
  input_tokens BIGINT,
  output_tokens BIGINT,
  ms BIGINT,
  created_at TEXT NOT NULL DEFAULT (${NOW})
)`, // attempt: 1 = provedor principal (ou o primeiro disponível), 2 = reserva · ok: 1 sucesso, 0 falha, NULL em andamento
  `CREATE INDEX ai_usage_org_month ON ai_usage(org_id, feature, created_at) WHERE org_id IS NOT NULL`,
  `CREATE INDEX ai_usage_created ON ai_usage(created_at)`,
],
// 013 agentes de IA: perguntas frequentes do evento, rascunhos do agente de divulgação, atendente virtual
// por evento (desligado por padrão) com histórico de perguntas sem dados pessoais (retenção de 90 dias) e
// chamados de atletas/visitantes para o organizador do evento (com e-mail informado por quem não tem conta)
[
  `ALTER TABLE events ADD COLUMN faq TEXT`, // JSON [{ q, a }] aprovado pelo organizador
  `ALTER TABLE events ADD COLUMN ai_chat_enabled BIGINT NOT NULL DEFAULT 0`,
  `CREATE TABLE ai_drafts (
  id BIGSERIAL PRIMARY KEY,
  org_id BIGINT NOT NULL,
  event_id BIGINT NOT NULL,
  kind TEXT NOT NULL,
  tone TEXT,
  subject TEXT,
  text TEXT NOT NULL,
  provider TEXT,
  model TEXT,
  edited_at TEXT,
  created_by BIGINT,
  created_at TEXT NOT NULL DEFAULT (${NOW})
)`, // kind: instagram | whatsapp | email | x · sempre texto gerado por IA, revisado antes de usar
  `CREATE INDEX ai_drafts_event ON ai_drafts(event_id, id)`,
  `CREATE TABLE ai_chat_log (
  id BIGSERIAL PRIMARY KEY,
  event_id BIGINT NOT NULL,
  question TEXT NOT NULL,
  answer TEXT,
  provider TEXT,
  outcome TEXT NOT NULL DEFAULT 'answered',
  created_at TEXT NOT NULL DEFAULT (${NOW})
)`, // sem dados de quem perguntou · outcome: answered | unknown | limit | error
  `CREATE INDEX ai_chat_log_event ON ai_chat_log(event_id, id)`,
  `CREATE INDEX ai_chat_log_created ON ai_chat_log(created_at)`,
  `ALTER TABLE support_tickets ALTER COLUMN user_id DROP NOT NULL`,
  `ALTER TABLE support_tickets ADD COLUMN kind TEXT NOT NULL DEFAULT 'platform'`, // platform: organizador → plataforma · event: atleta/visitante → organizador do evento
  `ALTER TABLE support_tickets ADD COLUMN event_id BIGINT`,
  `ALTER TABLE support_tickets ADD COLUMN contact_email TEXT`,
  `ALTER TABLE support_tickets ADD COLUMN answered_by BIGINT`,
  `ALTER TABLE support_tickets ADD COLUMN answered_at TEXT`,
  `CREATE INDEX support_tickets_event ON support_tickets(event_id, id) WHERE event_id IS NOT NULL`,
],
// 014 campanhas do organizador (e-mail, WhatsApp, SMS) por evento: público por segmentos só com quem autorizou
// divulgação (e o canal), moderação da plataforma, agendamento, limite diário por organização, link curto
// próprio (cliques e inscrições), descadastro de um clique e cabeçalhos do e-mail (List-Unsubscribe)
[
  `CREATE TABLE campaigns (
  id BIGSERIAL PRIMARY KEY,
  org_id BIGINT NOT NULL,
  event_id BIGINT NOT NULL,
  name TEXT NOT NULL,
  channel TEXT NOT NULL,
  subject TEXT,
  body TEXT NOT NULL DEFAULT '',
  audience TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'draft',
  ai_generated BIGINT NOT NULL DEFAULT 0,
  scheduled_at TEXT,
  submitted_by BIGINT,
  submitted_at TEXT,
  approved_by BIGINT,
  approved_at TEXT,
  reject_reason TEXT,
  decided_by BIGINT,
  decided_at TEXT,
  share_link_id BIGINT,
  estimate BIGINT,
  live BIGINT,
  note TEXT,
  started_at TEXT,
  finished_at TEXT,
  cancelled_by BIGINT,
  cancelled_at TEXT,
  created_by BIGINT,
  created_at TEXT NOT NULL DEFAULT (${NOW}),
  updated_at TEXT
)`, // channel: email | whatsapp | sms · status: draft | pending_approval | approved | scheduled | sending | sent | rejected | cancelled · live: 1 envio real, 0 só registrado (fora de produção)
  `CREATE INDEX campaigns_event ON campaigns(event_id, id)`,
  `CREATE INDEX campaigns_org ON campaigns(org_id, id)`,
  `CREATE INDEX campaigns_status ON campaigns(status, scheduled_at)`,
  `CREATE TABLE campaign_recipients (
  id BIGSERIAL PRIMARY KEY,
  campaign_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  channel TEXT NOT NULL,
  destination TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  error TEXT,
  outbox_id BIGINT,
  message_id BIGINT,
  queued_at TEXT,
  sent_at TEXT,
  unsubscribed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (${NOW}),
  UNIQUE(campaign_id, user_id, channel)
)`, // destination mascarado · status: pending | queued | local | sent | failed | cancelled
  `CREATE INDEX campaign_recipients_status ON campaign_recipients(campaign_id, status)`,
  `CREATE INDEX campaign_recipients_user ON campaign_recipients(user_id, status)`,
  `CREATE INDEX campaign_recipients_queued ON campaign_recipients(queued_at) WHERE queued_at IS NOT NULL`,
  `ALTER TABLE outbox ADD COLUMN headers TEXT`, // JSON de cabeçalhos extras (List-Unsubscribe, Reply-To)
  `ALTER TABLE outbox ADD COLUMN campaign_id BIGINT`,
  `ALTER TABLE message_log ADD COLUMN campaign_id BIGINT`,
  `CREATE INDEX outbox_campaign ON outbox(campaign_id) WHERE campaign_id IS NOT NULL`,
  `CREATE INDEX message_log_campaign ON message_log(campaign_id) WHERE campaign_id IS NOT NULL`,
],
// 015 revisão de segurança de campanhas e IA: telefone confirmado por código (o teste de campanha por
// WhatsApp/SMS só vai para número confirmado), tentativas por código, nome e data do evento congelados na
// campanha enviada para análise (o que foi aprovado é o que sai) e chamadas atendidas pela reserva no uso de IA
[
  `ALTER TABLE users ADD COLUMN phone_verified TEXT`, // telefone (E.164) confirmado por código; vale enquanto for o telefone do perfil
  `ALTER TABLE users ADD COLUMN phone_verified_at TEXT`,
  `ALTER TABLE tokens ADD COLUMN attempts BIGINT NOT NULL DEFAULT 0`, // códigos curtos (confirmação de telefone): tentativas erradas
  `ALTER TABLE campaigns ADD COLUMN vars_snapshot TEXT`, // JSON { evento, data } congelado ao enviar para análise ou confirmar o envio
  `ALTER TABLE ai_usage ADD COLUMN used_fallback BIGINT NOT NULL DEFAULT 0`, // 1 = atendida por um provedor que não é o principal da função
],
// 016 inscrição por doação de alimento (tipo do lote; cópia do item em cada inscrição) e envios do ingresso
// do comprador para o participante (base do limite diário)
[
  `ALTER TABLE lots ADD COLUMN kind TEXT`, // paid | free | donation · NULL (lotes antigos) = definido pelo preço
  `ALTER TABLE lots ADD COLUMN donation_item TEXT`, // ex.: "1 kg de alimento não perecível" (obrigatório na doação)
  `ALTER TABLE lots ADD CONSTRAINT lots_kind_valid CHECK (kind IS NULL OR kind IN ('paid','free','donation'))`,
  `ALTER TABLE lots ADD CONSTRAINT lots_donation_free CHECK (kind IS DISTINCT FROM 'donation' OR (price_cents = 0 AND COALESCE(donation_item, '') <> ''))`,
  `ALTER TABLE registrations ADD COLUMN donation_item TEXT`, // cópia do item no momento da inscrição (não muda se o lote for editado)
  `CREATE TABLE ticket_sends (
  id BIGSERIAL PRIMARY KEY,
  registration_id BIGINT NOT NULL,
  sent_by BIGINT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (${NOW})
)`, // sem o e-mail de destino (já está na inscrição)
  `CREATE INDEX ticket_sends_reg ON ticket_sends(registration_id, created_at)`,
  `CREATE INDEX ticket_sends_by ON ticket_sends(sent_by, created_at)`,
],
// 017 retirada do kit: modo de confirmação por evento, assinatura na hora (evidência imutável, arquivo em área
// privada), aceite do atleta no app, doação recebida e histórico somente de acréscimo (correções, lembretes)
[
  `ALTER TABLE events ADD COLUMN kit_confirm_mode TEXT NOT NULL DEFAULT 'staff'`, // staff | signature | app | both
  `ALTER TABLE events ADD CONSTRAINT events_kit_confirm_mode CHECK (kit_confirm_mode IN ('staff','signature','app','both'))`,
  `ALTER TABLE kit_pickups ADD COLUMN method TEXT NOT NULL DEFAULT 'staff'`, // staff | signature | unable (atleta não pôde assinar)
  `ALTER TABLE kit_pickups ADD COLUMN items_json TEXT`, // cópia do que foi entregue: { kit, size, extras[], donation }
  `ALTER TABLE kit_pickups ADD COLUMN donation_item TEXT`,
  `ALTER TABLE kit_pickups ADD COLUMN donation_received BIGINT`, // NULL = sem doação · 1 recebida · 0 não recebida
  `ALTER TABLE kit_pickups ADD COLUMN ip TEXT`,
  `ALTER TABLE kit_pickups ADD COLUMN user_agent TEXT`,
  `CREATE TABLE kit_signatures (
  id BIGSERIAL PRIMARY KEY,
  pickup_id BIGINT NOT NULL UNIQUE,
  registration_id BIGINT NOT NULL UNIQUE,
  event_id BIGINT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('drawn','unable')),
  file_key TEXT,
  file_sha256 TEXT,
  file_size BIGINT,
  signer_name TEXT NOT NULL,
  signer_is_third BIGINT NOT NULL DEFAULT 0,
  signer_doc TEXT,
  unable_reason TEXT,
  term_text TEXT NOT NULL,
  items_json TEXT NOT NULL,
  operator_id BIGINT NOT NULL,
  point_id BIGINT,
  ip TEXT,
  user_agent TEXT,
  evidence_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK ((kind = 'drawn' AND file_key IS NOT NULL AND file_sha256 IS NOT NULL) OR (kind = 'unable' AND COALESCE(unable_reason, '') <> ''))
)`, // drawn: assinatura com o dedo (PNG em privateDir/assinaturas-kit) · unable: atleta não pôde assinar (motivo)
  `CREATE INDEX kit_signatures_event ON kit_signatures(event_id)`,
  `CREATE TABLE kit_acks (
  id BIGSERIAL PRIMARY KEY,
  pickup_id BIGINT NOT NULL UNIQUE,
  registration_id BIGINT NOT NULL UNIQUE,
  event_id BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','contested')),
  answered_at TEXT,
  answered_by BIGINT,
  ip TEXT,
  user_agent TEXT,
  contest_text TEXT,
  ticket_id BIGINT,
  sends BIGINT NOT NULL DEFAULT 0,
  last_sent_at TEXT,
  created_at TEXT NOT NULL DEFAULT (${NOW})
)`, // aceite do atleta no app; contestação abre chamado (support_tickets kind=event) para o organizador
  `CREATE INDEX kit_acks_event ON kit_acks(event_id, status)`,
  `CREATE TABLE kit_pickup_events (
  id BIGSERIAL PRIMARY KEY,
  pickup_id BIGINT NOT NULL,
  registration_id BIGINT NOT NULL,
  event_id BIGINT NOT NULL,
  kind TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}',
  author_id BIGINT,
  created_at TEXT NOT NULL DEFAULT (${NOW})
)`, // histórico da retirada: delivered, ack_requested, ack_reminder, ack_confirmed, ack_contested, correction, donation
  `CREATE INDEX kit_pickup_events_pickup ON kit_pickup_events(pickup_id, id)`,
  `CREATE INDEX kit_pickup_events_event ON kit_pickup_events(event_id, id)`,
  // Evidência imutável: assinatura e histórico não podem ser alterados nem apagados. Só a limpeza do prazo de
  // guarda (src/lib/kitPickup.js purgeExpired) apaga, marcando a transação com app.kit_purge = 'on'.
  `CREATE OR REPLACE FUNCTION kit_evidence_guard() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('app.kit_purge', true) = 'on' THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Registro da retirada do kit (%) não pode ser alterado nem apagado: registre uma correção no histórico.', TG_TABLE_NAME;
END
$f$`,
  `CREATE TRIGGER kit_signatures_guard BEFORE UPDATE OR DELETE ON kit_signatures FOR EACH ROW EXECUTE FUNCTION kit_evidence_guard()`,
  `CREATE TRIGGER kit_pickup_events_guard BEFORE UPDATE OR DELETE ON kit_pickup_events FOR EACH ROW EXECUTE FUNCTION kit_evidence_guard()`,
],
// 018 contagem anônima de visitas (src/lib/analytics.js). A tabela já existia em produção, criada na hora pelo
// próprio módulo: por isso tudo aqui é "IF NOT EXISTS" e idêntico ao que ele criava (migra sem erro nos dois casos).
[
  `CREATE TABLE IF NOT EXISTS page_views (
        id BIGSERIAL PRIMARY KEY,
        day DATE NOT NULL,
        ts TIMESTAMPTZ NOT NULL DEFAULT now(),
        path TEXT NOT NULL,
        area TEXT NOT NULL,
        event_slug TEXT,
        visitor TEXT NOT NULL,
        ref_host TEXT,
        device TEXT NOT NULL
      )`,
  'CREATE INDEX IF NOT EXISTS page_views_day ON page_views(day)',
  'CREATE INDEX IF NOT EXISTS page_views_day_visitor ON page_views(day, visitor)',
],
// 019 mapas: ponto do local do evento e percurso por modalidade (link https e traçado do GPX já limpo:
// só latitude, longitude e altitude; o arquivo enviado não é guardado)
[
  `ALTER TABLE events ADD COLUMN venue_lat DOUBLE PRECISION`,
  `ALTER TABLE events ADD COLUMN venue_lng DOUBLE PRECISION`,
  `ALTER TABLE events ADD CONSTRAINT events_venue_coords CHECK ((venue_lat IS NULL AND venue_lng IS NULL) OR (venue_lat BETWEEN -90 AND 90 AND venue_lng BETWEEN -180 AND 180))`,
  `ALTER TABLE modalities ADD COLUMN route_url TEXT`, // https: Google My Maps, Strava, Komoot, Wikiloc, Garmin…
  `CREATE TABLE modality_routes (
  modality_id BIGINT PRIMARY KEY,
  event_id BIGINT NOT NULL,
  points TEXT NOT NULL,
  point_count BIGINT NOT NULL CHECK (point_count BETWEEN 2 AND 1500),
  distance_m DOUBLE PRECISION NOT NULL,
  ascent_m DOUBLE PRECISION,
  descent_m DOUBLE PRECISION,
  updated_by BIGINT,
  updated_at TEXT NOT NULL
)`, // points: JSON [[lat, lng(, altitude)]…] simplificado; sem horário, frequência cardíaca, aparelho ou nome do arquivo
  `CREATE INDEX modality_routes_event ON modality_routes(event_id)`,
],
// 020 revisão de ingressos e retirada do kit: e-mail do participante sempre em minúsculas (acesso pelo e-mail
// confirmado), destinatário do envio do ingresso (limite por destinatário, guardado como hash), marca da
// transferência de titularidade (quem fez a inscrição deixa de ver o ingresso), valor do lote pago (troca de
// modalidade compara lote com lote, sem contar o kit) e papel de quem respondeu o aceite do kit
[
  `UPDATE registrations SET email=lower(email) WHERE email IS NOT NULL AND email <> lower(email)`,
  `CREATE INDEX registrations_email_lower ON registrations(lower(email))`,
  `ALTER TABLE ticket_sends ADD COLUMN to_hash TEXT`, // HMAC do e-mail de destino em minúsculas (não guarda o e-mail)
  `CREATE INDEX ticket_sends_to ON ticket_sends(to_hash, created_at)`,
  `ALTER TABLE registrations ADD COLUMN transferred_at TEXT`,
  `ALTER TABLE registrations ADD COLUMN lot_price_cents BIGINT`, // valor do lote já pago (sem o adicional do kit e sem taxas)
  `UPDATE registrations g SET lot_price_cents = GREATEST(0, g.price_cents - COALESCE((SELECT k.extra_price_cents FROM kits k WHERE k.id=g.kit_id), 0))`,
  `ALTER TABLE kit_acks ADD COLUMN answered_role TEXT`, // participant (o próprio atleta) | buyer (quem fez a inscrição)
  `ALTER TABLE kit_acks ADD CONSTRAINT kit_acks_answered_role CHECK (answered_role IS NULL OR answered_role IN ('participant','buyer'))`,
  // visitas já contadas: o endereço guardado passa a ter marcadores no lugar de números e códigos (como o
  // src/lib/analytics.js cleanPath grava daqui em diante), sem ligar a visita a um pedido, ingresso ou inscrição
  String.raw`UPDATE page_views SET path = regexp_replace(path, '^/(k|pedido)/[^/]+', '/\1/:codigo') WHERE path ~ '^/(k|pedido)/[^/]+'`,
  String.raw`UPDATE page_views SET path = regexp_replace(path, '/[0-9]+(?=/|$)', '/:id', 'g') WHERE path ~ '/[0-9]+(/|$)'`,
  String.raw`UPDATE page_views SET path = regexp_replace(path, '/(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{16,}(?=/|$)', '/:codigo', 'g') WHERE path ~ '^/(minha-conta|organizador|contexto)/'`,
],
// 021 saúde do servidor (src/lib/health.js): um resumo por minuto de processador, memória, disco e tempo de
// resposta, guardado por 30 dias. Só números da máquina: nenhum dado de pessoas.
[
  `CREATE TABLE IF NOT EXISTS server_health (
  ts TIMESTAMPTZ NOT NULL DEFAULT now(),
  cpu_avg REAL, cpu_max REAL, proc_cpu REAL,
  mem_pct REAL, mem_avail_mb INT, swap_used_mb INT, rss_mb INT,
  loop_p99_ms REAL, req_count INT NOT NULL DEFAULT 0, resp_p95_ms REAL, resp_max_ms REAL,
  disk_pct REAL, disk_free_mb BIGINT
)`,
  'CREATE INDEX IF NOT EXISTS server_health_ts ON server_health(ts)',
],
];

let pool = null;
let opening = null;
const als = new AsyncLocalStorage();

/** Converte "?" em $n, ignorando "?" dentro de textos entre aspas. */
const cache = new Map();
function toPg(sql) {
  let out = cache.get(sql);
  if (out) return out;
  let n = 0; let q = null; out = '';
  for (const ch of sql) {
    if (q) { if (ch === q) q = null; out += ch; continue; }
    if (ch === "'" || ch === '"') { q = ch; out += ch; continue; }
    out += ch === '?' ? `$${++n}` : ch;
  }
  if (cache.size < 2000) cache.set(sql, out);
  return out;
}

function adminUrl() {
  const u = new URL(config.db.url);
  const name = decodeURIComponent(u.pathname.slice(1));
  u.pathname = '/postgres';
  return { url: u.toString(), name: name.replace(/"/g, '') };
}

/** Abre o pool, cria o banco se não existir e aplica as migrações pendentes. */
async function open() {
  if (pool) return pool;
  if (opening) return opening;
  opening = (async () => {
    if (config.db.createDatabase) {
      const { url, name } = adminUrl();
      const admin = new pg.Client({ connectionString: url });
      await admin.connect();
      const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [name]);
      if (!exists.rowCount) await admin.query(`CREATE DATABASE "${name}" ENCODING 'UTF8'`);
      await admin.end();
    }
    const p = new pg.Pool({ connectionString: config.db.url, max: config.db.poolSize, ssl: config.db.ssl ? { rejectUnauthorized: false } : undefined });
    p.on('error', (e) => console.error('[db] conexão ociosa com erro', e.message));
    pool = p;
    await migrate();
    return p;
  })();
  try { return await opening; } catch (e) { pool = null; throw e; } finally { opening = null; }
}

async function migrate() {
  const c = await pool.connect();
  try {
    await c.query('SELECT pg_advisory_lock($1)', [TX_LOCK + 1]); // evita duas instâncias migrando juntas
    await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (version INT PRIMARY KEY, applied_at TEXT NOT NULL)');
    const { rows: [row] } = await c.query('SELECT COALESCE(MAX(version),0) v FROM schema_migrations');
    for (const [i, stmts] of migrations.entries()) {
      const v = i + 1;
      if (v <= row.v) continue;
      await c.query('BEGIN'); // DDL é transacional no PostgreSQL: a migração entra inteira ou não entra
      try {
        for (const sql of stmts) await c.query(sql);
        await c.query('INSERT INTO schema_migrations VALUES ($1, $2)', [v, new Date().toISOString()]);
        await c.query('COMMIT');
      } catch (e) { await c.query('ROLLBACK'); throw e; }
    }
  } finally {
    await c.query('SELECT pg_advisory_unlock($1)', [TX_LOCK + 1]).catch(() => {});
    c.release();
  }
}

const norm = (params) => params.map((p) => (p === undefined ? null : typeof p === 'boolean' ? (p ? 1 : 0) : p));
async function exec(sql, params) {
  if (!pool) await open();
  const conn = als.getStore()?.conn || pool;
  return conn.query(toPg(sql), norm(params));
}
const one = async (sql, ...p) => (await exec(sql, p)).rows[0];
const all = async (sql, ...p) => (await exec(sql, p)).rows;
/** Escrita: devolve { lastInsertRowid, changes }. Em INSERT, o id vem por RETURNING. */
async function run(sql, ...p) {
  const s = /^\s*INSERT\b/i.test(sql) && !/\bRETURNING\b/i.test(sql) ? `${sql} RETURNING *` : sql;
  const r = await exec(s, p);
  return { lastInsertRowid: r.rows?.[0]?.id, changes: r.rowCount };
}

/** Transação serializada: base do controle de capacidade e estoque. Aninhada, reaproveita a externa. */
async function tx(fn) {
  if (als.getStore()) return fn();
  if (!pool) await open();
  const conn = await pool.connect();
  try {
    await conn.query('BEGIN');
    try {
      await conn.query('SELECT pg_advisory_xact_lock($1)', [TX_LOCK]); // liberada no COMMIT/ROLLBACK
      const r = await als.run({ conn }, fn);
      await conn.query('COMMIT');
      return r;
    } catch (e) { await conn.query('ROLLBACK').catch(() => {}); throw e; }
  } finally { conn.release(); }
}

/** Executa fn fora de qualquer transação em andamento (para tarefas em segundo plano). */
const detached = (fn) => als.exit(fn);

async function setting(key, fallback) { const r = await one('SELECT value FROM settings WHERE "key"=?', key); return r ? JSON.parse(r.value) : fallback; }
async function setSetting(key, value) { await run('INSERT INTO settings("key",value) VALUES(?,?) ON CONFLICT ("key") DO UPDATE SET value=EXCLUDED.value', key, JSON.stringify(value)); }
async function close() { const p = pool; pool = null; if (p) await p.end(); }
/** Remove o banco de testes inteiro ao fim de cada arquivo de teste. Bloqueado fora do ambiente de testes. */
async function dropTestDatabase() {
  if (!config.isTest) throw new Error('Permitido somente no ambiente de testes');
  await close();
  const { url, name } = adminUrl();
  if (!name.startsWith('plataforma_test_')) throw new Error('Banco de testes com nome inesperado');
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.end();
}
/** Comandos de uma migração (para conferir nos testes que ela pode rodar de novo sem erro). */
const migrationStatements = (version) => (migrations[version - 1] ? [...migrations[version - 1]] : null);
/** Conexões do pool da plataforma (Administração › Saúde do servidor). */
const poolStats = () => (pool ? { size: config.db.poolSize, open: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount } : null);
module.exports = { open, one, all, run, tx, detached, setting, setSetting, close, dropTestDatabase, migrationsCount: migrations.length, migrationStatements, poolStats };
