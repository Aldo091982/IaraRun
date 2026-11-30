'use strict';
/** Página "Instalar o app": passo a passo para Android e iPhone, e QR Code para abrir no celular a partir do computador. */
const express = require('express');
const QRCode = require('qrcode');
const config = require('../config');
const { html, raw } = require('../lib/util');
const { APP_NAME } = require('../views/layout');

const r = express.Router();
let qrCache = null;
const SHARE_ICON = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-4px"><path d="M12 3v12M8 7l4-4 4 4"/><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"/></svg>';

r.get('/instalar', async (req, res) => {
  const url = `${config.baseUrl}/instalar`;
  if (!qrCache || qrCache.url !== url) qrCache = { url, svg: await QRCode.toString(url, { type: 'svg', margin: 1, color: { dark: '#2a0f33', light: '#ffffff' } }) };
  res.page({ title: 'Instalar o app', description: `Instale o ${APP_NAME} no celular (Android ou iPhone) e acesse inscrições, kit e resultados direto da tela inicial.`, body: html`
  <section class="install-page">
    <div class="install-head"><img src="/static/img/icon-192.png?v=3" alt="" width="72" height="72"><div><h1>Instale o ${APP_NAME} no celular</h1>
    <p class="muted">Gratuito e sem loja de aplicativos: o ícone fica na tela inicial e abre direto nas suas inscrições, no QR Code do kit e nos resultados.</p></div></div>
    <p data-install-now hidden><button type="button" class="btn btn-lg" data-install>Instalar agora</button></p>
    <p class="alert alert-ok" data-install-done hidden>O app já está instalado neste aparelho ✓</p>
    <div class="install-grid">
      <section class="card install-os" data-os="android"><h2>Android</h2>
        <p class="muted">Use o <strong>Chrome</strong> (ou o navegador Samsung).</p>
        <ol><li>Abra <strong>${config.baseUrl.replace(/^https?:\/\//, '')}</strong> no Chrome.</li><li>Toque nos <strong>três pontinhos ⋮</strong> no canto de cima.</li><li>Toque em <strong>Instalar aplicativo</strong> ou <strong>Adicionar à tela inicial</strong>.</li><li>Confirme em <strong>Instalar</strong>.</li></ol>
        <p class="muted">Se a opção não aparecer, abra o endereço direto no Chrome, não dentro do WhatsApp ou do Instagram.</p></section>
      <section class="card install-os" data-os="ios"><h2>iPhone / iPad</h2>
        <p class="muted">Precisa ser no <strong>Safari</strong> (no iPhone, só ele instala sites na tela de início).</p>
        <ol><li>Abra <strong>${config.baseUrl.replace(/^https?:\/\//, '')}</strong> no Safari.</li><li>Toque em <strong>Compartilhar</strong> ${raw(SHARE_ICON)} (na barra de baixo; nas versões mais novas, toque antes em <strong>⋯</strong>).</li><li>Role e toque em <strong>Adicionar à Tela de Início</strong>.</li><li>Toque em <strong>Adicionar</strong>.</li></ol>
        <p><button type="button" class="btn btn-ghost btn-sm" data-ios-guide>Mostrar o passo a passo na tela</button></p></section>
      <section class="card install-os" data-os="desktop"><h2>Está no computador?</h2>
        <p>Aponte a câmera do celular para o código e siga o passo a passo do seu aparelho.</p>
        <div class="install-qr" role="img" aria-label="QR Code para abrir ${url} no celular">${raw(qrCache.svg)}</div>
        <p class="muted">No computador também dá para instalar pelo Chrome ou Edge: ícone de instalar na barra de endereço.</p></section>
    </div>
  </section>` });
});

module.exports = r;
