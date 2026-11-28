# Plano e situação dos requisitos

Legenda: ✅ entregue na v1 · 🟡 parcial (o que falta está descrito) · ⏭ próxima etapa · ⛔ depende de contrato ou decisão externa

## Ordem executada (item 18)

| # | Etapa da primeira versão | Situação |
|---|---|---|
| 1 | Autenticação, perfis, isolamento e permissões | ✅ |
| 2 | Página de organizadores e cadastro autônomo com retomada | ✅ |
| 3 | Painel inicial, checklist e criação guiada de eventos | ✅ |
| 4 | Catálogo e páginas públicas | ✅ |
| 5 | Inscrições com lotes, vagas, estoque e kits | ✅ |
| 6 | Mercado Pago em ambiente de testes | 🟡 Código da integração real pronto (Checkout Pro, webhooks assinados, consulta e reembolso). Foi validado ponta a ponta apenas com o simulador local, pois não havia credenciais `TEST-` disponíveis. Falta rodar no sandbox real. |
| 6b | PayPal e PicPay como meios adicionais | 🟡 Código pronto (PayPal Orders v2 com captura, webhook verificado pelo PayPal e reembolso parcial; PicPay e-commerce com callback autenticado e reembolso só total). Validado com simulador local e respostas simuladas das APIs. Falta rodar com credenciais reais. |
| 7 | Painéis do atleta e do organizador e financeiro básico | ✅ |
| 8 | Entrega de kits por QR Code | ✅ |
| 9 | Importação, revisão e publicação de resultados | ✅ |

## Decisões de negócio pendentes (bloqueiam transações reais)

1. **Modelo de recebimento**: agora é escolhido por organização ("Na minha conta" — Mercado Pago por OAuth ou Pix no banco do organizador — ou "Na conta da plataforma", com repasse), entre as formas liberadas em Administração › Recebimentos e repasses. Organização sem escolha só tem cobranças de teste. Falta decidir a comissão (padrão 0%), se a comissão é retida automaticamente no Mercado Pago e o prazo do repasse.
2. **Condições comerciais**: taxa de serviço, taxa para eventos gratuitos e planos para múltiplos eventos. A plataforma vem sem valores (taxa padrão 0%), que a administração configura em Parâmetros.
3. **Textos legais**: Termos de Uso, Política de Privacidade e Termos do Organizador são modelos e precisam de revisão jurídica. As versões estão em `src/lib/core.js` (`LEGAL`). A Política de Privacidade ganhou a seção "Retirada do kit e assinatura eletrônica" (dados, finalidade, quem acessa, registro de acesso e prazo de guarda de 2 anos após o evento) sem mudar o número da versão; ao revisar juridicamente, atualizar a versão. Também ganhou "Contagem de visitas ao site" (sem cookies, código diário anônimo, robôs fora, 400 dias, só estatística agregada) e "Mapas do local e do percurso" (blocos do OpenStreetMap só depois do toque, geocodificação só com o endereço do evento, GPX limpo de dados pessoais), igualmente sem mudar a versão.

## Configurações externas pendentes

- Credenciais Mercado Pago (teste e produção), `MP_WEBHOOK_SECRET`, `MP_COLLECTOR_ID`.
- Google: ID do cliente OAuth (`GOOGLE_CLIENT_ID`/`SECRET`) e tela de consentimento publicada no Google Cloud.
- PayPal: conta empresarial, app REST (`PAYPAL_CLIENT_ID`/`SECRET`, sandbox e produção) e webhook cadastrado (`PAYPAL_WEBHOOK_ID`).
- PicPay: contrato de lojista e-commerce (`PICPAY_TOKEN`, `PICPAY_SELLER_TOKEN`). Confirmar com o PicPay se a conta usa esta API ou a versão mais nova do checkout. Para o modelo "organizador": app OAuth (`MP_CLIENT_ID`/`SECRET`) e implementação da troca de código.
- Fornecedor autorizado de consulta de CNPJ (`CNPJ_PROVIDER_*`). Adapte o mapeamento em `cnpjProvider.normalize()`.
- Provedor de e-mail transacional (SMTP/API). Hoje as mensagens vão para a tabela `outbox`. O envio real exige um *worker* lendo a `outbox`.
- Mapas: usam os serviços públicos e gratuitos do OpenStreetMap (blocos `tile.openstreetmap.org` e busca de endereços Nominatim), sem chave. As políticas de uso deles proíbem uso pesado: se o volume de acessos crescer muito, contratar um provedor de blocos/geocodificação (ex.: MapTiler, Stadia, servidor próprio) e trocar o endereço dos blocos em `public/js/mapa.js` e o do Nominatim em `src/lib/maps.js`.
- Domínio com HTTPS (também obrigatório para a câmera do leitor de QR Code da equipe), backups e armazenamento privado com criptografia (as assinaturas da retirada do kit ficam em `PRIVATE_STORAGE_DIR/assinaturas-kit` e precisam entrar no backup).

## Situação por seção

### 2. Perfis e permissões
- ✅ Atleta, organizador (responsável), colaborador com funções (eventos, inscritos/atendimento, financeiro, kits/check-in, cronometragem, comunicação) restritas por evento, e administrador.
- ✅ Isolamento nas rotas, consultas (`eventForOrg`), exportações, arquivos (documentos fora da pasta pública, servidos só à administração) e API (chave por organização).
- ✅ Uma conta com vários perfis. A troca de perfil fica no menu.
- ✅ Auditoria (`audit_log`) de login, cadastro, decisões, exportações, consulta de documentos, publicação, reembolsos, kits, resultados e API.

### 3. Portal público
- ✅ Busca e filtros: data, cidade, estado, modalidade, distância e eventos passados.
- ✅ Página do evento: capa, descrição, organizador, data/hora/fuso, endereço, percurso, regulamento, lotes, kits, retirada e contatos.
- ✅ **Mapa do local e do percurso** (`src/lib/maps.js`, `public/js/mapa.js`, migração 019): na seção "Modalidades e percurso", cartão do local (nome, endereço) com "Mostrar mapa" e "Como chegar" — Google Maps (`/maps/dir/?api=1&destination=lat,lng`), Waze (`/ul?ll=lat,lng&navigate=yes`) e Apple Mapas (`?daddr=lat,lng`); sem coordenadas, os três links usam o endereço codificado. O endereço no topo da página leva ao cartão ("Ver no mapa e como chegar"). Por modalidade: distância e subida acumulada calculadas do traçado, "Ver percurso" (traçado no mapa, marcadores L = largada e C = chegada, ou L/C quando é o mesmo ponto), "Baixar GPX" (gerado dos pontos limpos, `/e/<evento>/modalidades/<id>/percurso.gpx`) e o link do percurso ("Abrir no Strava/Komoot/Wikiloc/Garmin Connect/Google Maps"). O link geral antigo do evento (`route_url`) continua. **Privacidade**: o HTML da página não tem nenhum endereço de terceiros de mapa; o Leaflet (servido do próprio site, `/static/vendor/leaflet/`, pacote npm `leaflet` 1.9.4) e os blocos do OpenStreetMap só são baixados depois do toque, com a atribuição "© OpenStreetMap". No celular, um dedo continua rolando a página (o mapa não "prende" a rolagem). Sem JavaScript, os botões do mapa ficam escondidos e os links "Como chegar", "Baixar GPX" e do percurso funcionam.
- ✅ Celular: a coluna principal da página do evento não passa mais da largura da tela (a tabela de lotes rola dentro do quadro).
- ✅ Situações: rascunho privado, abertas, em breve, encerradas, esgotado, cancelado e concluído.
- ✅ Compartilhar (Web Share, cópia do link, WhatsApp), favoritar, `.ics` por evento e agenda pessoal `.ics` com alarme de 1 dia.
- 🟡 Alertas de abertura de inscrições e de mudança de lote: as preferências existem, mas falta o agendador que dispara os avisos (⏭).

### 4–5. Página de organizadores e cadastro autônomo
- ✅ Benefícios, funcionalidades, etapas, requisitos, diferença entre conta, verificação e recebimento, e condições configuráveis.
- ✅ Assistente em 4 etapas: progresso, etapa atual, Voltar/Avançar/Salvar e continuar depois, rascunho salvo no servidor e bloqueio de pulo de etapas.
- ✅ CNPJ com validação dos dígitos verificadores e botão Buscar. Trata inválido, não encontrado, indisponível e já cadastrado. Sem fornecedor, o cadastro é manual e identificado como pendente.
- ✅ Empresa já cadastrada: em vez de vincular, gera solicitação de acesso, com aviso ao responsável e decisão do responsável ou da administração.
- ✅ Logomarca com prévia e orientação. Documento do responsável e comprovante de vínculo, com tipo validado pela assinatura do arquivo e tamanho limitado. Ficam em armazenamento privado e cada consulta é registrada. A interface distingue "Enviado" de "Verificado".
- ✅ Contatos, dados públicos e internos, aceites versionados (usuário, versão e data) e marketing separado e opcional.
- ✅ Situações: cadastro em andamento, e-mail pendente, verificação pendente, ativo, correção solicitada e suspenso.

### 6. Primeiro acesso e evento guiado
- ✅ Checklist de 8 tarefas com progresso e links.
- ✅ Assistente de 9 etapas com rascunho retomável e lista de pendências com links de correção.
- ✅ Etapa 2 — **Local no mapa** (`events.venue_lat`/`venue_lng`, com restrição de faixa no banco): "Localizar o endereço no mapa" consulta o Nominatim **no servidor**, enviando só endereço, cidade e UF (User-Agent `<APP_NAME>/1.0 (+<BASE_URL>)`, fila de no máximo 1 pedido por segundo para o servidor todo, cache de 30 dias — 1 hora quando não encontra —, no máximo 20 consultas por pessoa a cada 10 minutos, auditoria `event.geocoded`). Com JavaScript, a consulta não recarrega a página e abre o mapa com marcador arrastável (tocar no mapa também move o ponto). Sem JavaScript, o botão salva o endereço e localiza; e há os campos Latitude/Longitude (aceitam vírgula decimal) e "Ou cole o link do Google Maps (ou as coordenadas)", que entende `@lat,lng`, `q=`, `ll=`, `query=`, `destination=`, `!3d…!4d…` (o ponto marcado tem prioridade sobre o centro da tela) e links do OpenStreetMap; links curtos `maps.app.goo.gl` recebem uma explicação (não são abertos pelo servidor). Faixas validadas (0,0 recusado); campos vazios apagam o ponto. O "Enter" do formulário salva (não dispara a localização).
- ✅ Etapa 2 — **Percurso de cada modalidade** (`modalities.route_url`, tabela `modality_routes`): link do percurso (só `https://`, sem usuário/senha) e/ou arquivo GPX de até 5 MB, lido por um analisador próprio e seguro (recusa `<!DOCTYPE>`/`<!ENTITY>`, então não há entidades externas nem expansão; confere tags e faixas de latitude/longitude). Guarda só latitude, longitude e altitude de `trkpt` (ou `rtept`), simplificados para no máximo 1500 pontos (Douglas-Peucker); horário, frequência cardíaca, cadência, nome do aparelho, metadados e o próprio arquivo/nome do arquivo são descartados. Distância (haversine com todos os pontos) e subida/descida acumuladas (limiar de 3 m) calculadas. Remover o traçado, remover a modalidade (apaga o traçado) e duplicar o evento (copia ponto, links e traçados) tratados. O link geral do percurso passa a aceitar só `http(s)://` (antes aceitava qualquer texto, inclusive `javascript:`).
- ✅ Evento pago exige recebimento configurado. Evento gratuito dispensa. Os requisitos de ativação são configuráveis.

### 7. Atleta
- ✅ Cadastro, login, recuperação de acesso, perfil, menor com responsável, painel, comprovante, QR, solicitações, histórico, certificados e preferências.
- ✅ **Meus ingressos** (`/minha-conta/ingressos`, atalho do app instalado e item do menu da conta): um ingresso por participante das inscrições confirmadas, separado em próximos e anteriores. Cada ingresso tem QR Code grande (SVG preto no branco com zona de silêncio), nome, CPF mascarado, nº de peito (ou "a definir"), modalidade, categoria, kit e tamanho, produtos extras, doação, evento (data/hora no fuso do evento e local), retirada do kit (texto e pontos) com a situação "Kit ainda não retirado" / "Kit retirado em dd/mm às hh:mm", código do pedido; "Salvar imagem do ingresso" (PNG gerado no navegador), "Imprimir / salvar PDF" (folha de impressão só com o ingresso) e "Baixar só o QR Code" (PNG). Acesso: participante (conta da inscrição ou, se outra pessoa inscreveu, a conta com o mesmo e-mail **confirmado**), comprador (vê todos os que inscreveu e pode "Enviar ingresso ao participante" por e-mail, até 3 por ingresso e 20 por dia) — qualquer outro recebe 404; a equipe do evento usa as telas do organizador.
- ✅ Ingressos sem internet: só as páginas de ingresso (cabeçalhos `X-Ticket-Offline` e `X-Ticket-Owner`) vão para o cache `ingressos-v1` do service worker (rede primeiro; cópia só sem conexão, com o aviso "Sem internet — mostrando a versão salva em dd/mm às hh:mm"). Abrir "Meus ingressos" com internet salva os ingressos das próximas provas e descarta os que saíram da lista. A cópia é apagada ao sair (página seguinte sem conta + `Clear-Site-Data: "cache"`) e ao entrar com outra conta (dona gravada no próprio cache). A página /offline leva a "Meus ingressos".
- ✅ Só validação local de CPF. Não há verificação documental externa.

### 8. Inscrições e vagas
- ✅ Modalidade, kit, camiseta, participantes (até 10 por pedido), revisão e aceite do regulamento com versão e data.
- ✅ Limites por evento, modalidade e lote. Virada de lote por período ou quantidade. Reserva temporária com expiração configurável, em transação serializada.
- ✅ Cupons (percentual ou valor, limite de usos, mínimo de inscrições para grupo).
- ✅ Duplicidade por CPF configurável. Troca de modalidade e camiseta (grátis ou paga), transferência e cancelamento sob aprovação, todos respeitando o prazo.
- ✅ Confirmação só após validação no servidor. Fluxo próprio para eventos gratuitos.
- ✅ Tipo de inscrição por lote: **paga, gratuita ou doação de alimento** (`lots.kind`, `lots.donation_item`, migração 016). Na doação, o item é obrigatório e o preço é sempre 0 (no servidor e por restrição no banco); a página do evento mostra "Doação: <item>", os cartões de evento (início, lista e busca) ganham o selo "Inscrição por doação de alimento" quando o lote vigente de alguma modalidade é doação, e o checkout exige marcar "Vou levar a doação na retirada do kit". A inscrição guarda uma cópia do item (`registrations.donation_item`), que aparece no e-mail de confirmação, no comprovante, no ingresso, na lista/CSV de inscritos e no cartão do check-in. Sem comissão e sem exigir recebimento configurado (como o gratuito). Troca de modalidade atualiza o item conforme o novo lote.
- 🟡 Inscrição em equipe: nome de equipe por participante e cupom de grupo. O cadastro estruturado de equipes e assessorias fica para depois (⏭).
- ⏭ Fila virtual. Ela não promete vaga.

### 9. Mercado Pago
- ✅ Checkout Pro com `external_reference` = código do pedido, `X-Idempotency-Key`, expiração igual à da reserva e boleto excluído.
- ✅ Webhook com validação HMAC do `x-signature` (manifesto `id;request-id;ts`), deduplicação, consulta do pagamento no provedor, verificação de valor, moeda e beneficiário, tolerância a ordem invertida e tratamento de recusado, pendente, aprovado e reembolsado.
- ✅ Pagamento tardio: confirma se houver vaga, senão abre exceção para o organizador reembolsar ou confirmar acima do limite.
- ✅ Reembolso total ou parcial com permissão financeira. Conciliação. Registros de webhook sem dados pessoais. Credenciais só em variáveis de ambiente.
- ✅ Conexão OAuth (marketplace) da conta Mercado Pago do organizador: state de uso único, tokens criptografados por organização, renovação com refresh_token e comissão retida por `marketplace_fee` (opcional). Pix no banco do próprio organizador com cobrança de teste. Parcelamento não é prometido.

### 10–11. Painel do organizador e financeiro
- ✅ Criar, editar, publicar, encerrar, reabrir, concluir, cancelar (com aviso aos inscritos) e duplicar sem dados de venda.
- ✅ Inscritos com filtros e CSV (inclui respostas do questionário; CPF mascarado na tela; exportação auditada). Solicitações. Indicadores com horário de cálculo.
- ✅ Equipe, comunicação, kits, resultados, suporte e orientações curtas nas telas.
- ✅ Por evento: bruto, descontos, taxas, reembolsos e líquido, com previsto e confirmado separados. Conciliação e CSV. Taxa configurável e escolha de quem paga.
- ✅ Extrato de recebimentos por período (vendas, taxa do meio, taxa de serviço, comissão, líquido, repasse previsto e situação) com CSV, e repasses registrados pela administração com comprovante privado. Valor "disponível no provedor" continua no painel do provedor.
- ⏭ Planos para múltiplos eventos.

### 12. Kits
- ✅ Estoque por tamanho ligado às reservas. QR com token aleatório, sem dados pessoais. Busca por QR, nº, nome ou CPF. Registro de operador, ponto e horário. Duplicidade bloqueada por restrição única. Retirada por terceiro. Tela pensada para celular. Check-in de presença separado da entrega.
- ✅ Para o atleta: ingresso com QR Code salvo no aparelho para abrir sem internet (ver item 7). A tela de entrega de kits da equipe continua exigindo conexão.
- ✅ **Leitor de QR Code com a câmera** na aba "Kits e check-in" (`public/js/scanner.js`, só nessa página): botão "Ler QR Code com a câmera" abre o leitor em tela cheia (câmera traseira; `BarcodeDetector` com `qr_code` quando o navegador tem, senão `jsQR` servido do próprio site em `/static/vendor/jsqr/jsQR.js`, ~8 leituras por segundo; lanterna quando a câmera permite; trocar câmera; mensagens para permissão negada — no iPhone, Ajustes › Safari › Câmera —, para falta de câmera e para endereço sem https). Nenhuma imagem sai do aparelho: só o texto lido vai para `GET /organizador/eventos/:id/checkin/consulta?q=` (função `kits`, escopo do evento e da organização; aceita o endereço `/k/<código>` ou só o código; devolve só nome, CPF mascarado, nº, modalidade, categoria, kit, tamanho, produtos, doação, situação, retirada e presença). Cartões: verde "Pode entregar" (botão "Entregar kit" de 56 px; a entrega vai em JSON e a câmera continua aberta), âmbar "Kit já entregue em dd/mm às hh:mm por <operador> (<ponto>)", vermelho "Inscrição não confirmada/cancelada", "QR Code de outro evento" (sem nenhum dado da outra inscrição) e "QR Code não reconhecido". Sinal sonoro (tons diferentes), vibração e anúncio para leitor de tela; a mesma leitura é ignorada por 3 s. Limite por operador: 40 consultas/minuto e 900/hora; 20 códigos inválidos ou de outro evento em 10 minutos bloqueiam (varredura). A busca manual continua funcionando sem JavaScript.
- ✅ **Confirmação da entrega por evento** (`events.kit_confirm_mode`, migração 017), escolhida na etapa 7 do assistente ("Retirada de kits e atendimento"), com explicação simples de cada opção: "Só registro da equipe" (padrão, como antes), "Assinatura do atleta na hora", "Aceite do atleta no app" e "Assinatura na hora e aceite no app". Vale para as próximas entregas; a aba "Kits e check-in" mostra o modo e o link para alterar.
- ✅ **Assinatura na hora** (`public/js/assinatura.js`): o passo "Entregar kit (com assinatura)" mostra o resumo (kit, tamanho, produtos extras, doação a receber), o quadro para assinar com o dedo (pointer events, `touch-action: none`, "Limpar", recusa assinatura vazia ou curta), "Confirmo que recebi os itens acima" (obrigatório) e "Retirado por outra pessoa" (quando o evento permite: nome e documento obrigatórios; quem assina é essa pessoa). Alternativa "Atleta não pode assinar" com motivo obrigatório. O servidor confere o PNG (assinatura de arquivo, CRC dos blocos, tamanho em pixels, descompressão limitada, até 300 KB e quantidade mínima de traço) e grava o arquivo em `privateDir/assinaturas-kit` (nome aleatório, SHA-256 guardado). Entrega e evidência entram na mesma transação (`kit_pickups` continua único por inscrição; sem assinatura não há entrega nesse modo). Evidência em `kit_signatures` (assinatura eletrônica simples, Lei 14.063/2020): método, hash do arquivo, nome de quem assinou, terceiro e documento, texto do termo, cópia dos itens (JSON), operador, ponto, data/hora, IP, navegador e um código de verificação do registro (SHA-256 dos campos).
- ✅ **Aceite do atleta no app** (`kit_acks`): ao registrar a entrega, o atleta e quem fez a inscrição recebem o e-mail "Confirme o recebimento do seu kit" com o resumo e os links; o ingresso e "Minhas inscrições" mostram o pedido com os botões "Confirmo que recebi meu kit" (grava data/hora, IP e navegador; repetir não muda nada) e "Não recebi / veio errado" (descrição obrigatória; grava a contestação e abre um chamado `support_tickets` do tipo `event` para o organizador, com aviso por e-mail ao atendimento do evento; uma vez só). O organizador vê os pendentes em "Retiradas e comprovantes" e pode reenviar o lembrete (no máximo 1 envio a cada 24 horas por inscrição, contando o da entrega).
- ✅ **Comprovante de retirada** para o atleta (`/minha-conta/ingressos/<id>/retirada`, ligado no ingresso: "Kit retirado em … — ver comprovante"; participante e comprador; 404 para as demais contas) e para a equipe (`/organizador/eventos/<id>/retiradas/<inscrição>`, ligado no check-in, na lista de inscritos e na lista de retiradas; funções `kits` ou `registrations`): itens, data/hora no fuso do evento, operador, ponto, método, imagem da assinatura (rota autenticada; cada visualização vai para a auditoria como `kit_signature.viewed`), terceiro com documento mascarado, situação do aceite, hashes com conferência ("arquivo confere", "registro confere") e histórico. Lista "Retiradas e comprovantes" com filtro do aceite e exportação CSV (nome, número, modalidade, kit, tamanho, data/hora, operador, ponto, método, assinou, terceiro, documento mascarado, aceite, doação e doação recebida), protegida contra fórmulas de planilha e registrada na auditoria.
- ✅ **Imutável, com histórico**: `kit_signatures` e `kit_pickup_events` têm gatilho no banco que recusa alteração e exclusão (só a limpeza do prazo de guarda apaga). Correções ("Registrar correção"), doação recebida depois, pedidos e respostas do aceite e lembretes viram registros novos em `kit_pickup_events`; a assinatura e o arquivo não mudam. Não existe "desfazer entrega" (não existia antes; erros viram correções no histórico).
- ✅ **Doação de alimento na entrega**: "Doação: <item> — recebida?" na lista, no leitor e no passo da assinatura; o painel mostra "Doações recebidas: X de Y" e a equipe pode registrar depois "Doação recebida agora".
- ✅ **Prazo de guarda**: 2 anos após a data do evento, a limpeza periódica (`purgeExpired`, a cada 12 horas em `src/server.js`) apaga arquivo e registro da assinatura, histórico e aceites, e tira IP, navegador, nome e documento do terceiro da entrega (a contagem de kits entregues continua). Informado na Política de Privacidade ("Retirada do kit e assinatura eletrônica").
- 🟡 Falta testar o leitor e o quadro de assinatura em aparelhos reais (Android e iPhone, Safari e Chrome, app instalado); os testes automáticos cobrem servidor, regras e a fumaça dos scripts.

### 13. Resultados
- ✅ CSV com modelo e prévia com relatório de erros antes de salvar. Vínculo com inscrição, número, modalidade e categoria. Tempos bruto e líquido, ritmo. DNS, DNF e DSQ. Classificação geral, por sexo e por categoria com critério e desempate configuráveis. Versões preliminar e oficial com histórico e correção que gera nova versão. Revisão pelo atleta com prazo e resposta.
- 🟡 Elegibilidade por regulamento: categorias por idade e sexo. Regras mais específicas ficam para depois (⏭).
- ⏭ Integração de cronometragem por API (o caminho está descrito em `/api/docs`).

### 14. Histórico e certificados (adiantado da etapa seguinte)
- ✅ Histórico oficial, recordes por distância, gráfico de evolução do ritmo, certificado de conclusão ou participação, registros pessoais identificados como não oficiais e controle de exibição pública.
- ⏭ Medalhas e conquistas.

### 15–16. Equipes e comunicação
- 🟡 Ver item 8. ⏭ Cadastro de assessorias, vínculo de atletas e acompanhamento.
- ✅ E-mail (caixa de saída) para confirmação, pendência, kit, alteração, cancelamento e resultados. Preferências por categoria. Marketing só com consentimento.
- ✅ Google Analytics carregado só com consentimento. ⏭ Meta Pixel.
- ✅ Campanhas do organizador por evento (aba Campanhas): e-mail, WhatsApp e SMS para inscritos confirmados (filtros por modalidade, sexo e kit), atletas de eventos anteriores da organização e quem favoritou, só com quem autorizou divulgação (e o canal), deduplicadas; variáveis {nome}, {evento}, {data} e {link} (link curto próprio que mede cliques e inscrições); "Escrever com IA" pelo agente de divulgação; prévia e teste para si; rodapé com identificação do organizador e descadastro de um clique (List-Unsubscribe); moderação pela administração (padrão: obrigatória); limite diário por organização; agendamento e cancelamento; métricas. Fora de produção nada sai de verdade. 🟡 WhatsApp de divulgação depende de modelo aprovado pela Meta na conta usada pela Twilio.

### 17. Administração e qualidade
- ✅ Usuários, organizadores (análise de documentos e decisão registrada), eventos, exceções, suporte, parâmetros, integrações e auditoria.
- ✅ pt-BR, R$, datas brasileiras, fuso por evento, navegação por teclado, foco visível, rótulos e erros junto aos campos, tema claro e escuro, layout responsivo e estados de vazio, pendência e erro.
- ✅ Proteção contra CSRF, senhas com scrypt, limite de tentativas de login, cabeçalhos de segurança, mitigação de injeção de fórmulas em CSV e dados demo identificados.
- 🟡 Ainda não houve auditoria de acessibilidade com ferramentas (axe ou leitor de tela).
- ✅ Visitas: a tabela `page_views` (contagem anônima, sem cookies) passou para a migração numerada 018, com `CREATE TABLE/INDEX IF NOT EXISTS` idênticos ao que o módulo criava sozinho — a produção, que já tem a tabela, migra sem erro. `src/lib/analytics.js` não cria mais tabela (o `ensureTable` só garante o banco aberto e migrado).

### 21. Complementos
| Item | Situação |
|---|---|
| 21.1 Questionário | ✅ Texto, seleção e confirmação. Obrigatoriedade por modalidade, finalidade exibida, versão preservada e exportação restrita. |
| 21.2 Produtos extras | ✅ No carrinho e depois da inscrição, com estoque concorrente, retirada registrada e reembolso. Não geram inscrição. |
| 21.3 Menu de serviços | ✅ Alterações com prazo e taxa. As pagas só valem após confirmação, e a inscrição original é preservada. |
| 21.4 Conversão | 🟡 Funil básico por evento (iniciados, concluídos, pendentes e abandonados, com definições). ⏭ Recuperação de carrinho e projeções. |
| 21.5 Análise de público | ⏭ |
| 21.6 API | 🟡 v1 somente leitura, com escopo por organização, paginação, limite e auditoria. ⏭ Webhooks de saída assinados. |
| 21.7 Check-in ampliado | ✅ Interface web móvel, pontos de retirada e busca ampliada com mascaramento. Duplicidade bloqueada entre pontos. Leitor de QR Code pela câmera, assinatura na hora, aceite no app e comprovante de retirada (ver item 12). |
| 21.8 Assistente de IA | ✅ Agentes de IA (Central de IA, provedor escolhido pela administração; desligados por padrão): **assistente de conteúdo** lê só o regulamento salvo e sugere descrição, perguntas frequentes, retirada de kits e percurso, listando o que não encontrou e apontando números que não estão no regulamento (sem IA, continua a versão extrativa); **agente de divulgação** gera rascunhos para Instagram, WhatsApp, e-mail e X com os dados públicos e o link curto padrão, sem publicar nem enviar nada; **atendente virtual** na página do evento (ligado por evento) responde só com os dados publicados, com proteção contra injeção de instruções, limites por IP/sessão e mensal, histórico sem dados pessoais por 90 dias e "Falar com o organizador". Tudo marcado como gerado por IA e revisado por uma pessoa. |
| 21.9 Seguro | ⛔ Depende de parceiro contratado. Nada é exibido. |
| 21.10 Boleto | Decisão tomada: excluído do checkout, pela compensação incompatível com a reserva temporária. |

### Revisão de ingressos, retirada do kit e mapas (migração 020)
- ✅ **Acesso ao ingresso**: o e-mail do participante é gravado em minúsculas e comparado sem diferença de maiúsculas (migração 020 converte os antigos). O `user_id` do participante nunca vem do formulário (só o participante 1 é a própria conta).
- ✅ **Transferência de titularidade**: ao aprovar, o QR Code muda (o antigo, as impressões e as cópias sem internet deixam de valer), quem fez a inscrição deixa de ver o ingresso (`registrations.transferred_at`) e o novo titular recebe um e-mail com o link. O service worker apaga a cópia salva quando a conta recebe 403/404/410.
- ✅ **Enviar ingresso ao participante**: exige e-mail confirmado de quem envia; além de 3 por ingresso e 20 por comprador, no máximo 3 por destinatário a cada 24 horas somando todas as contas (`ticket_sends.to_hash`, HMAC do e-mail, sem guardar o e-mail); nomes no e-mail numa linha, curtos e sem links; nome do participante até 120 caracteres.
- ✅ **Aceite do kit**: quem responde é o próprio participante; quem fez a inscrição só responde quando o participante não tem conta própria (nem a da inscrição, nem uma conta ativa com o e-mail dele confirmado). O papel fica em `kit_acks.answered_role` e o comprovante, a lista, o histórico e o CSV ("Aceite respondido por") mostram "Confirmado pelo atleta" ou "Confirmado por quem fez a inscrição (Nome)". O pedido de confirmação por e-mail vai a quem pode responder.
- ✅ **Troca de modalidade**: compara lote com lote (`registrations.lot_price_cents`; o adicional do kit não entra). Depois de pagar a diferença, o valor da inscrição é atualizado.
- ✅ **CSRF**: envio `multipart/form-data` só passa nas rotas com upload (lista em `src/lib/guards.js` MULTIPART_ROUTES, conferida por teste); nas demais é recusado antes da rota.
- ✅ **Leitor de QR Code**: QR Code que não tem formato de ingresso não consulta o servidor nem conta para o limite contra varredura; Esc e Tab funcionam mesmo com o foco fora do leitor; com um resultado, a câmera fica menor e o foco vai para "Entregar kit"; a volta do passo da assinatura reabre o leitor com o aviso "Kit de … entregue" e o link do comprovante; câmera negada esconde a mira e traz o caminho atualizado (Android e iOS 18). Assinatura: imagem até 1200 × 1000 px (o que o quadro gera) e no máximo 30 envios de assinatura por minuto por operador.
- ✅ **Termo da assinatura**: a tela mostra exatamente o texto que fica guardado (muda na hora com "doação recebida" e "retirado por outra pessoa", com nome e documento mascarado).
- ✅ **Retiradas**: o CSV traz todas as retiradas (a lista mostra as 5.000 mais recentes e avisa quando corta); o nome leva ao comprovante; o histórico do comprovante é uma lista que cabe no celular; para o atleta, os códigos SHA-256 ficam em "Dados técnicos de verificação".
- ✅ **Ingresso sem internet**: com cópia salva, a rede tem até 3,5 s (sinal fraco) e erro 5xx mostra a cópia; a lista "Meus ingressos" também fica salva; a cópia marca o que precisa de internet (confirmar o kit, enviar, baixar o QR separado) e mostra "abra com internet". Impressão do ingresso numa folha (A4 e Carta).
- ✅ **Mapas**: o GPX é simplificado com fila de prioridade e trabalho limitado (pior caso medido: ~0,1 s para 5.000 pontos; arquivo de 5 MB ~0,5 s), no máximo 10 envios de GPX a cada 10 minutos por pessoa; botões + e − do mapa com 44 px; "Esconder percurso" no percurso.
- ✅ **Visitas**: o endereço gravado troca números e códigos por marcadores (`/minha-conta/ingressos/:id`, `/k/:codigo`, `/pedido/:codigo`) e só navegações contam (o service worker avisa com `X-Ticket-Prefetch`); a migração 020 limpa os já gravados.
- ✅ **Central de IA**: os fatos do evento trazem o tipo do lote e o item da doação.
- ✅ **Política de Privacidade**: versão 2026-11-28, com "O que mudou" no topo. Organizadores ainda em cadastro precisam aceitar a nova versão; quem já é ativo não é bloqueado.

## Limitações conhecidas
- Banco PostgreSQL. O controle de vagas usa uma trava única para todas as transações de escrita: é simples e seguro, mas em eventos com picos muito altos de inscrição pode ser trocado por travas por evento.
- O limite de tentativas de login e da API fica em memória e zera ao reiniciar. O mesmo vale para o limite de leituras do leitor de QR Code (por operador, em cada instância).
- Sem worker de e-mail e sem agendador de lembretes.
- Imagens enviadas não são redimensionadas.
- Os limites de envio de GPX (por pessoa) e de assinaturas (por operador) também ficam na memória de cada instância.
- A fila de 1 pedido por segundo ao Nominatim e o cache dos endereços ficam na memória de cada instância do app (com mais de uma instância, cada uma respeita o limite sozinha).
