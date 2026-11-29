# WhatsApp / Evolution API — estado em produção

Este é o runbook da integração automática de avisos. Ele complementa
`supabase/RECEBIMENTO.md` e o capítulo 9 de `MANUAL-SINDICO.md`.

## 1. Diagnóstico feito em 27/11/2026

| Verificação | Resultado |
| --- | --- |
| `GET /instance/fetchInstances` com a chave configurada | 200 — API e credencial OK |
| Instância recente do condomínio | criada, mas em estado `close` |
| `GET /instance/connect/{instancia}` (várias tentativas) | sempre `{"count":0}` — sem `base64`/`code` |
| `POST /instance/create` | ~31 s até responder 201 |
| `POST /instance/connect/{instancia}` | 404 — nesta versão o endpoint é GET |

Conclusão: a falha principal é **no servidor Evolution**, que não consegue
iniciar a sessão Baileys e, portanto, nunca gera o QR. O app agravava o
problema porque não configurava webhook, não validava as respostas e voltava
para "Desconectado" antes do QR chegar.

## 2. O que mudou no sistema

- `supabase/functions/manage-condominium-whatsapp/index.ts`
  - exige `EVOLUTION_API_URL`, `EVOLUTION_API_KEY` e `WHATSAPP_WEBHOOK_SECRET`
    (sem chave embutida);
  - consulta o estado antes de criar e tolera "instância já existe";
  - configura o webhook `QRCODE_UPDATED`/`CONNECTION_UPDATE` com o cabeçalho
    `x-webhook-secret` em cada conexão;
  - aceita QR no topo, em `qrcode`, em `data.qrcode` e código de pareamento;
  - **aceita o número do chip e usa `?number=` para pedir código de pareamento**;
  - mantém o estado `connecting` por até 5 min enquanto a Evolution ainda
    reporta `close`;
  - devolve a mensagem real da Evolution em caso de erro HTTP.
- `supabase/functions/whatsapp-webhook/index.ts` (nova)
  - recebe os eventos, valida o segredo e grava `qr_code`/`status` no banco.
- `src/components/WhatsAppSettings.tsx`
  - mostra o QR/código de pareamento vindos do webhook, mantém o polling e
    exibe avisos e erros reais.
- `supabase/functions/send-package-notification/index.ts`
  - removeu o fallback de chave; sem segredo, responde erro com `fallback: true`;
  - **deriva a instância exclusivamente de `notification.condominium_id`** e
    aborta o envio se a notificação não tiver condomínio, para impedir que um
    aviso use o chip de outro condomínio.

## 3. Deploy

Execute de dentro de `controle-encomendas/`:

```powershell
supabase link --project-ref ygtmyjrivavasjfwvioz

supabase secrets set EVOLUTION_API_URL="https://evolution.henriquedejesus.dev"
supabase secrets set EVOLUTION_API_KEY="CHAVE_GLOBAL_REAL_DA_EVOLUTION"
supabase secrets set WHATSAPP_WEBHOOK_SECRET="GERE_UMA_SENHA_LONGA_AQUI"

supabase functions deploy manage-condominium-whatsapp
supabase functions deploy whatsapp-webhook
supabase functions deploy send-package-notification
```

`supabase/config.toml` já declara `verify_jwt = false` para `whatsapp-webhook`.
Se o projeto estiver com `verify_jwt = true` no painel, reaplique o config ou
ajuste no dashboard.

Depois, faça deploy do frontend (`npm run build` e publique as três páginas de
`dist/` no mesmo domínio) para levar a alteração da tela.

**Estado publicado em 27/11/2026:** as três functions acima foram redeployadas
via `--use-api`, e o frontend foi publicado manualmente como
`manual-20261127-165300-chip-pairing` (health check das três páginas OK). O
deploy manual foi usado porque a árvore Git do checkout local ainda tem a
correção de câmera pré-existente não comitada; o script
`scripts/deploy-pvserver.sh` exige árvore limpa e build a partir de `main`.

### Vínculo pelo número do chip

Cada condomínio tem sua própria instância (`condo_<uuid>`) e deve vincular seu
próprio chip. A tela do síndico agora aceita o número do chip ao conectar: a
Edge Function normaliza o número (DDI 55) e chama
`GET /instance/connect/{instancia}?number=...`, o que pede **código de
pareamento** em vez de QR. O número fica salvo em
`condominium_whatsapp_instances.phone_number`. Sem número, o fluxo continua
pedindo QR.

Esse caminho foi implementado e validado por testes locais, mas **ainda não foi
testado em produção** com um chip real. É a próxima tentativa para destravar o
vínculo, já que o QR não está sendo gerado no servidor atual.

## 4. Correção no servidor Evolution (estado em 27/11/2026)

Enquanto `instance/connect` devolver `{"count":0}`, nenhuma mudança no app cria
o QR. A Evolution roda no `pvserver` em
`/opt/evolution-api/docker-compose.yml`, com a imagem
`evoapicloud/evolution-api:v2.3.7` (já a recomendada), Redis desligado e cache
local ligado.

Foi aplicado o workaround publicado na issue
[#2437](https://github.com/evolution-foundation/evolution-api/issues/2437):

- `DATABASE_SAVE_DATA_CHATS=false` e `DATABASE_SAVE_DATA_CONTACTS=false`;
- `DATABASE_SAVE_DATA_HISTORIC=false` e `DATABASE_SAVE_DATA_LABELS=false`;
- `CONFIG_SESSION_PHONE_VERSION=2.3000.1033773198`;
- `NODE_OPTIONS=--network-family-autoselection-attempt-timeout=1000`.

Backup: `/opt/evolution-api/docker-compose.yml.bak-20261127-115929`. Para
reverter, copie o backup sobre o compose e rode
`docker compose up -d --force-recreate evolution-api` em `/opt/evolution-api`.

**Resultado medido após reiniciar:** a instância antiga voltou a iniciar
automaticamente, mas a instância do condomínio continuou em `close`; seis
chamadas a `/instance/connect` devolveram `{"count":0}` e depois começaram a
expirar. Os logs mostram ~30 reinícios de `ChannelStartupService` em poucos
minutos, sem nenhum `QRCODE_UPDATED` e sem linhas de ERROR/WARN. CPU e memória
estavam livres (0% / 208 MiB de 3,2 GiB).

Conclusão: a configuração não era a causa. O sintoma combina com o bug do
Baileys `2.3000.1027934701` (rc.9) relatado na mesma issue.

### Tentativa de imagem corrigida (27/11/2026)

Foi construída localmente no pvserver a imagem
`evoapicloud/evolution-api:v2.3.7-qrfix`, derivada da oficial, com o guard do
[PR #2365](https://github.com/evolution-foundation/evolution-api/pull/2365)
aplicado ao handler `connection.update` do arquivo
`dist/api/integrations/channel/whatsapp/whatsapp.baileys.service.js`: não
reconectar quando `!instance.wuid && (instance.qrcode?.count ?? 0) === 0`. O
build usou `docker build --network=none` e `COPY` do arquivo patcheado, sem
`npm install` na rede do servidor.

**Resultado medido:** a API subiu normalmente, mas `/instance/connect` continuou
devolvendo `{"count":0}`, os logs seguiram com ciclos de
`ChannelStartupService`/`Baileys version` a cada ~15 s e a mensagem do guard
não apareceu. Ou seja, o loop não vinha apenas daquele caminho de reconexão; o
patch não resolveu o travamento. A imagem do compose foi revertida para
`evoapicloud/evolution-api:v2.3.7` (backup
`/opt/evolution-api/docker-compose.yml.bak-20261127-162934`) e a API voltou a
responder 200.

### Bloqueio adicional encontrado

Os logs também mostram `getaddrinfo EAI_AGAIN
ygtmyjrivavasjfwvioz.supabase.co` nas tentativas de webhook. O pvserver não
resolve nomes externos de forma confiável, então o canal `whatsapp-webhook`
pode não receber eventos mesmo após o QR ser gerado. O frontend continua
tolerando isso porque lê o QR da resposta REST de `/instance/connect`; o estado
via webhook, porém, fica dependente desse DNS.

Até que a Evolution gere QR de forma estável, o sistema segue funcional no
canal manual `wa.me`.

## 5. Validação em produção

1. Abra `https://porteiro.henriquedejesus.dev/manager.html`, entre como síndico
   e vá em **WhatsApp**.
2. Informe o número do chip da portaria e clique em **Conectar WhatsApp**. O
   status deve ficar **Aguardando conexão**.
3. O esperado é o código de pareamento (ou o QR) aparecer em até ~30 s, com a
   tela atualizando sozinha a cada 5 s. **Isso ainda não foi obtido em
   produção:** a Evolution permanece em "Aguardando conexão" porque não entrega
   o QR; o caminho pelo número do chip foi publicado, mas ainda não foi testado
   com um chip real.
4. No WhatsApp do chip, use **Aparelhos conectados → Conectar dispositivo →
   Conectar com número de telefone** e informe o código. O status muda para
   **Conectado**.
5. Envie uma **mensagem de teste** para um número conhecido.
6. Repita para cada condomínio com o chip correspondente. Depois, registre uma
   encomenda no condomínio A e confirme que a mensagem chegou pelo chip A; faça
   o mesmo no B. Um aviso do A nunca deve sair pelo chip do B.

Enquanto o item 3 não acontecer, o bloqueio é no servidor Evolution (item 4),
não no app. O aviso manual `wa.me` continua disponível para os porteiros.

Checagem via API (substitua `CONDOMINIO_ID` pelo UUID do condomínio):

```powershell
$instance = "condo_" + ("CONDOMINIO_ID" -replace '-','')
curl.exe -H "apikey: CHAVE_GLOBAL_REAL_DA_EVOLUTION" `
  "https://evolution.henriquedejesus.dev/instance/connectionState/$instance"
curl.exe -H "apikey: CHAVE_GLOBAL_REAL_DA_EVOLUTION" `
  "https://evolution.henriquedejesus.dev/instance/connect/$instance"
```

O `connectionState` deve virar `open`. O `connect` pode continuar devolvendo
`{"count":0}` em versões novas — nesse caso o QR válido é o que chegou pelo
webhook e está na tela.

## 6. Se ainda falhar

| Sintoma | Causa provável | Ação |
| --- | --- | --- |
| Erro "Configure EVOLUTION..." | Segredo ausente | Rodar `supabase secrets set` e redeploy |
| `{"count":0}` e estado `close` | Baileys não inicia na Evolution | Item 4 deste documento; tente também o pareamento por número (item 3), ainda não validado em produção |
| QR não aparece na tela | Webhook não configurado ou DNS do pvserver falhando | Ver logs da função e do Evolution; repetir **Conectar**; conferir `getaddrinfo` |
| Erro 401 no webhook | `WHATSAPP_WEBHOOK_SECRET` diferente | Redeploy da função e nova conexão |
| Status volta para "Desconectado" em ~5 min | QR expirou | Clique em **Gerar novo QR Code** |
| Envio automático falha | Instância desconectada | Sistema cai no `wa.me`; reconectar |

O modo manual via `wa.me` continua disponível e não depende da Evolution.
