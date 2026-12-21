# Gmail Unsubscriber — Assinaturas no Gmail e IMAP

Classifica mensagens, identifica listas recorrentes e solicita cancelamentos. Para Outlook, Yahoo e outros provedores, veja [Configuração IMAP](IMAP.md). O passo a passo do Google abaixo só se aplica à API Gmail.

Comece com `npm run dev -- --dry-run --limit 50`. Revise o relatório antes de autorizar ações reais.

### Como as decisões são tomadas

- Regras multilíngues separam marketing, mensagens essenciais, suspeitas de spam e outras mensagens. Sinais bancários, fiscais, de compra ou de segurança têm prioridade sobre promoções. A classificação pode errar. Inclua endereços importantes na allowlist.
- O primeiro Authentication-Results deve vir do servidor confiável e indicar DMARC aprovado para o domínio do remetente. Isso não garante que a empresa seja legítima. Links e redirecionamentos exigem HTTPS no mesmo domínio registrável, DNS público e porta padrão.
- O resultado `success` exige texto de confirmação na página. Um HTTP 200 sozinho vai para revisão. Pedidos por e-mail ficam `pending`. A ferramenta não executa JavaScript e deixa login, CAPTCHA e formulários complexos para revisão.
- O histórico privado em `.subscriptions/` separa contas e identifica cada assinatura pelo endereço e List-ID, quando presente. Um pedido enviado ou confirmado não é repetido. Se outra campanha chegar depois, a próxima varredura sinaliza a recorrência.
- Com `--block-unresolved`, marketing autenticado sem solução automática ou recorrente após o pedido vai para a lixeira. O bloqueio local persiste nas próximas execuções reais, mesmo sem a opção. Ele só age durante a varredura. Para impedir novas ações, adicione o endereço à allowlist. Para restaurar mensagens, use a lixeira do provedor. Proteja o histórico e os relatórios, que podem conter dados pessoais.


Mecanismos suportados, em ordem de prioridade:

| # | Método | Como funciona |
|---|--------|---------------|
| 1 | **One-Click** (`List-Unsubscribe` + `List-Unsubscribe-Post: List-Unsubscribe=One-Click`) | `POST` com `List-Unsubscribe=One-Click` |
| 2 | **HTTP GET** (`List-Unsubscribe` com URL `https://...`) | `GET` na URL (segue redirects) |
| 3 | **mailto** (`List-Unsubscribe` com `mailto:`) | Envia email de `Unsubscribe` via `gmail.users.messages.send` |
| 4 | **Link no HTML** | Extrai `<a>` do corpo HTML que contenha `unsubscribe`/`descadastre`/`remover inscrição`/similar e faz `GET` |
| 5 | **Manual** | Sem método automático — listado em `manual-review.txt` para ação manual |

> **Detecção:** cada mensagem recebe um *score* (`List-Unsubscribe` +3, `CATEGORY_PROMOTIONS` +2, keywords como `newsletter`/`noreply`/`promo`/`oferta` +1, etc.). Só mensagens com `score >= 2` são consideradas marketing. Domínios na allowlist nunca são tocados.

---

## Índice

- [Pré-requisitos](#pré-requisitos)
- [Setup Google Cloud (uma vez)](#setup-google-cloud-uma-vez)
- [Instalação](#instalação)
- [Configuração](#configuração)
  - [credentials.json](#1-credentialsjson-obrigatório)
  - [.env (opcional)](#2-env-opcional)
  - [allowlist.json](#3-allowlistjson)
  - [accounts.json — multi-conta](#4-accountsjson--multi-conta-opcional)
- [Como funciona a autorização](#como-funciona-a-autorização)
- [Guia de uso](#guia-de-uso)
  - [Uso básico](#uso-básico)
  - [Todas as flags](#todas-as-flags)
  - [Exemplos por cenário](#exemplos-por-cenário)
  - [Multi-conta](#multi-conta)
- [Arquivos gerados](#arquivos-gerados)
- [Como funciona por dentro](#como-funciona-por-dentro)
- [Limitações](#limitações)
- [FAQ / Troubleshooting](#faq--troubleshooting)
- [Scripts npm](#scripts-npm)

---

## Pré-requisitos

- **Node.js >= 20.18.1**
- **Conta Google com Gmail**
- Acesso ao [Google Cloud Console](https://console.cloud.google.com) para criar o OAuth Client (apenas na primeira vez)

---

## Setup Google Cloud (uma vez)

1. Acesse [console.cloud.google.com](https://console.cloud.google.com) → **Novo Projeto** (ou use um existente).
2. Ative a **Gmail API**: *APIs & Services → Library* → busque `Gmail API` → **Enable**.
3. Configure o **OAuth consent screen**:
   - *APIs & Services → OAuth consent screen* → tipo **External**
   - Preencha nome/app e email de suporte
   - Em **Test users**, adicione seu(s) email(s) Gmail que usarão a ferramenta
   - Scopes necessários: `gmail.readonly`, `gmail.modify`, `gmail.send`
4. Crie as credenciais:
   - *APIs & Services → Credentials → Create Credentials → OAuth client ID*
   - Tipo: **Desktop app** (ou *Web* se preferir, mas use Desktop para simplificar)
   - Baixe o JSON gerado
5. Salve o arquivo baixado como `credentials.json` na raiz do projeto (veja [`credentials.json.example`](./credentials.json.example)).

> **Scopes usados:**
> - `gmail.readonly` — ler mensagens e headers
> - `gmail.modify` — mover para lixeira
> - `gmail.send` — enviar `mailto:` de unsubscribe

---

## Instalação

```bash
git clone <repo>
cd gmail-unsubscriber

npm install

# verifica tipos (opcional mas recomendado)
npm run typecheck

# compila para dist/
npm run build
```

---

## Configuração

### 1. `credentials.json` (obrigatório)

Arquivo OAuth baixado do Google Cloud. Deve ficar na raiz:

```json
{
  "installed": {
    "client_id": "SEU_CLIENT_ID.apps.googleusercontent.com",
    "project_id": "seu-projeto-id",
    "auth_uri": "https://accounts.google.com/o/oauth2/auth",
    "token_uri": "https://oauth2.googleapis.com/token",
    "auth_provider_x509_cert_url": "https://www.googleapis.com/oauth2/v1/certs",
    "client_secret": "SEU_CLIENT_SECRET",
    "redirect_uris": ["http://localhost:3000/oauth2callback"]
  }
}
```

Veja [`credentials.json.example`](./credentials.json.example) como modelo.

> Este arquivo está no `.gitignore` — nunca faça commit dele.

### 2. `.env` (opcional)

Alternativa a `credentials.json` via variáveis de ambiente. Útil para CI ou deploy:

```bash
cp .env.example .env
# edite .env com seus valores
```

```env
GOOGLE_CLIENT_ID=seu_client_id
GOOGLE_CLIENT_SECRET=seu_client_secret
GOOGLE_REFRESH_TOKEN=seu_refresh_token
```

Se `GOOGLE_CLIENT_ID` e `GOOGLE_CLIENT_SECRET` estiverem no `.env`, eles têm prioridade sobre `credentials.json`.

### 3. `allowlist.json`

Lista de domínios/emails que **nunca** devem ser desassinados. Edite [`src/allowlist.json`](./src/allowlist.json):

```json
{
  "allowlist": [
    "seu-banco@banco.com",
    "importante@empresa.com",
    "meubanco.com.br"
  ]
}
```

- Entrada com `@` → compara email exato sem distinguir maiúsculas
- Entrada sem `@` → compara o domínio exato, sem incluir subdomínios
- Entradas começando com `_` são ignoradas (útil para comentários)

Você pode apontar outro arquivo com `--allowlist <caminho>`.

### 4. `accounts.json` — multi-conta (opcional)

Para gerenciar várias contas Gmail com um único `credentials.json` (mesmo projeto GCP) ou projetos distintos:

```bash
cp accounts.json.example accounts.json
# edite com seus emails
```

```json
{
  "accounts": [
    { "id": "pessoal", "email": "voce.pessoal@gmail.com" },
    {
      "id": "trabalho",
      "email": "voce.trabalho@gmail.com",
      "credentialsPath": "credentials.trabalho.json",
      "tokenPath": "tokens/trabalho.json"
    }
  ]
}
```

| Campo | Obrigatório | Descrição |
|-------|-------------|-----------|
| `id` | sim | Apelido curto usado em `--account <id>` e nos nomes de arquivos (`state.<id>.json`, `report.<id>.csv`) |
| `email` | sim | Email da conta Gmail |
| `credentialsPath` | não | Caminho alternativo para `credentials.json` (se cada conta usa projeto GCP diferente) |
| `tokenPath` | não | Caminho alternativo para o token OAuth. Default: `tokens/<id>.json` |

> **Importante:** adicione **cada email** em *OAuth consent screen → Test users* no Google Cloud.

Se `accounts.json` não existir, o projeto roda em modo **conta única** (`token.json` na raiz).

---

## Como funciona a autorização

Na **primeira execução** para cada conta:

1. O terminal exibe uma URL de autorização do Google.
2. Abra a URL no navegador e autorize o acesso.
3. O navegador é redirecionado para `http://localhost:3000/oauth2callback` — um servidor temporário que captura o `code`.
4. O token é salvo automaticamente:
   - Conta única → `token.json` na raiz
   - Multi-conta → `tokens/<id>.json`
5. Nas próximas execuções o token é reutilizado e renovado automaticamente. Se expirar, o fluxo de autorização recomeça.

> Se a porta `3000` estiver ocupada, libere-a antes de autorizar (`lsof -i :3000` / `kill`).

Tokens e credenciais estão no `.gitignore`.

---

## Guia de uso

### Uso básico

```bash
# 1. Dry-run cobrindo TUDO (recomendado na primeira vez — não desassina nada)
npx tsx src/main.ts --all --dry-run

# 2. Executar de fato, com confirmação interativa
npx tsx src/main.ts --all --trash-after

# 3. Executar sem perguntar (para scripts/automação)
npx tsx src/main.ts --all --yes --trash-after
```

> **Fluxo recomendado:** sempre rode `--dry-run` primeiro, revise `report.csv` e `manual-review.txt`, ajuste a allowlist se necessário, e só então rode sem `--dry-run`.

### Todas as flags

| Flag | Tipo | Default | Descrição |
|------|------|---------|-----------|
| `--all` | boolean | `false` | Varre **toda** a conta paginando até acabar (até 500 msgs/página). Sem `--all`, busca só `--limit` mensagens. |
| `--limit <n>` | int | `50` | Limita o número de mensagens (ignorado quando `--all` está ativo). |
| `--query "<q>"` | string | `""` | Filtro de busca Gmail. Ex: `"from:noreply"`, `"newer_than:1y"`, `"label:promotions"`. Ver [sintaxe Gmail](https://support.google.com/mail/answer/7190). |
| `--dry-run` | boolean | `false` | Só lista e classifica — **não** faz unsubscribe, não move para lixeira, não cria filtros. |
| `--yes` | boolean | `false` | Pula a confirmação interativa `Continuar? [y/N]`. |
| `--trash-after` | boolean | `false` | Move apenas a mensagem cujo cancelamento foi confirmado. |
| `--block-unresolved` | boolean | `false` | Registra bloqueios locais persistentes para casos não resolvidos. |
| `--confirm-forms` | boolean | `false` | Envia um formulário POST simples de cancelamento na mesma origem. |
| `--trusted-authserv <host>` | string | vazio | Identificador do servidor de autenticação confiável para IMAP. |
| `--allowlist <path>` | string | `src/allowlist.json` | Caminho alternativo para o arquivo de allowlist. |
| `--concurrency <n>` | int | `5` | Concorrência ao buscar mensagens em lote (`getMessagesBatch`). Aumente com cautela (rate-limit 429). |
| `--resume` | boolean | `false` | Retoma de onde parou usando `state.json` (útil se a execução foi interrompida). |
| `--account <id>` | string | — | Roda apenas para uma conta de `accounts.json` (aceita `id` ou `email`). |
| `--all-accounts` | boolean | `false` | Varre todas as contas de `accounts.json` em sequência, com resumo agregado ao final. |

> `--account` e `--all-accounts` não podem ser usados juntos.

#### Ajuda no terminal

```bash
npx tsx src/main.ts --help
```

### Exemplos por cenário

#### Só ver o que seria desassinado (sem risco)

```bash
npx tsx src/main.ts --all --dry-run
npx tsx src/main.ts --limit 20 --dry-run
npx tsx src/main.ts --query "newer_than:30d" --all --dry-run
```

#### Filtrar por remetente ou período

```bash
# só newsletters de um domínio
npx tsx src/main.ts --query "from:noreply@exemplo.com" --all --dry-run

# só último ano
npx tsx src/main.ts --query "newer_than:1y" --all --dry-run

# só aba Promoções
npx tsx src/main.ts --query "category:promotions" --all --dry-run

# últimos 20 emails (sem --all)
npx tsx src/main.ts --limit 20 --dry-run
```

#### Executar de fato

```bash
# com confirmação (pergunta y/N antes)
npx tsx src/main.ts --all --dry-run   # revise primeiro
npx tsx src/main.ts --all --trash-after

# sem confirmação (automação)
npx tsx src/main.ts --all --yes --trash-after

# só um subconjunto real
npx tsx src/main.ts --query "from:loja@exemplo.com" --yes --trash-after
```

#### Retomar após interrupção

Se a execução caiu (Ctrl+C, queda de rede), retome sem reprocessar tudo:

```bash
npx tsx src/main.ts --all --resume --dry-run
npx tsx src/main.ts --all --resume --yes --trash-after
```

Durante `--all`, o programa salva os IDs uma vez e acrescenta o progresso e os resultados de cada lote em JSON Lines no arquivo de estado. Proteja esse arquivo, pois pode conter links pessoais. Use `--all --resume` com as mesmas opções para continuar da lista original. O último lote incompleto pode repetir ações. Estados antigos exigem reinício sem `--resume`. Ao concluir, o arquivo é removido.

#### Allowlist customizada

```bash
npx tsx src/main.ts --all --dry-run --allowlist ./minha-allowlist.json
```

#### Ajustar concorrência

```bash
# mais rápido (cuidado com 429)
npx tsx src/main.ts --all --dry-run --concurrency 10

# mais conservador
npx tsx src/main.ts --all --dry-run --concurrency 2
```

### Multi-conta

```bash
# varrer todas as contas de accounts.json
npx tsx src/main.ts --all --all-accounts --dry-run
npx tsx src/main.ts --all --all-accounts --yes --trash-after

# varrer só uma conta específica (por id ou email)
npx tsx src/main.ts --all --account pessoal --dry-run
npx tsx src/main.ts --all --account "voce.trabalho@gmail.com" --dry-run

# multi-conta com query e resume
npx tsx src/main.ts --query "newer_than:6m" --all --all-accounts --resume --dry-run
```

Cada conta gera seus próprios `report.<id>.csv`, `manual-review.<id>.txt` e `state.<id>.json`.

---

## Arquivos gerados

| Arquivo | Quando | Conteúdo |
|---------|--------|----------|
| `report.csv` / `report.<id>.csv` | Sempre que houver resultados | CSV com `messageId,from,subject,method,status,url,error` — todos os itens processados |
| `manual-review.txt` / `manual-review.<id>.txt` | Se houver `manual-review` | Lista `from \| subject \| url \| id` dos itens que exigem ação manual (login/captcha/página de preferências) |
| `state.json` / `state.<id>.json` | Durante `--all` | Progresso da paginação para `--resume` (removido ao concluir) |
| `token.json` / `tokens/<id>.json` | Após primeira autorização | Token OAuth (não commitar) |

> Todos esses arquivos estão no `.gitignore`.

### Lendo o `report.csv`

```bash
# ver no terminal
column -s, -t < report.csv | head -20

# filtrar só sucessos
grep ",success," report.csv

# contar por status
cut -d, -f5 report.csv | sort | uniq -c
```

---

## Como funciona por dentro

```
src/main.ts          CLI (commander) — orquestra listagem, detecção, unsubscribe e relatórios
src/auth.ts          OAuth2 (google-auth-library) — credenciais, token, servidor callback :3000
src/config.ts        Multi-conta — load/resolve de accounts.json, credentials e tokens por conta
src/gmailClient.ts   Gmail API — listAllMessages (paginação), getMessagesBatch (concorrência + retry 429)
src/detector.ts      Heurística de marketing — score, keywords, List-Unsubscribe, labels, allowlist
src/unsubscriber.ts  Unsubscribe — one-click/mailto/http-get/body-link
src/allowlist.json   Domínios/emails protegidos
```

**Fluxo de execução:**

1. Resolve contas (`accounts.json` ou modo single)
2. Confirmação interativa (se não `--dry-run`/`--yes`)
3. Para cada conta:
   - Autentica (`auth.ts`)
   - Lista IDs (`listAllMessages` paginado ou `messages.list` com `--limit`)
   - Em lotes de 20, busca mensagens (`getMessagesBatch` com `--concurrency`, retry em 429/500/503)
   - Classifica cada mensagem (`detectMarketing` — score >= 2 = marketing)
   - Se `--dry-run` → só loga; senão chama `unsubscribe` e aplica as opções de lixeira
   - Salva `state.json` a cada lote (se `--all`)
4. Gera `report.csv` e `manual-review.txt`, imprime resumo

---

## Limitações

- **Login/captcha/página de preferências:** unsubscribe que exige autenticação no site do remetente não é automatizável com segurança — esses casos vão para `manual-review.txt`.
- **Bloqueio local:** a ferramenta não cria mais filtros por domínio. Filtros de versões anteriores continuam ativos até serem removidos no Gmail.
- **Rate limits:** a Gmail API pode retornar `429`. O `getMessagesBatch` faz retry com backoff (até 3 tentativas). Se ainda assim houver muitos `429`, reduza `--concurrency`.
- **Porta 3000:** o callback OAuth usa `http://localhost:3000/oauth2callback`. Se a porta estiver ocupada, a autorização falha.
- **Projeto em modo teste:** enquanto o OAuth consent screen estiver em *Testing*, o token expira em 7 dias e só emails em *Test users* podem autorizar. Para uso contínuo, publique o app ou reautorize.

---

## FAQ / Troubleshooting

**`credentials.json não encontrado`**
→ Baixe o JSON do OAuth Client no Google Cloud e salve como `credentials.json` na raiz. Veja `credentials.json.example`.

**`redirect_uri_mismatch` ao autorizar**
→ No Google Cloud → Credentials → seu OAuth Client, adicione `http://localhost:3000/oauth2callback` em *Authorized redirect URIs*.

**`Access blocked: This app's request is invalid` / `App not verified`**
→ É normal em modo *Testing*. Clique em *Continue* / adicione seu email em *Test users*.

**`Token expirado/inválido` em loop**
→ Apague `token.json` (ou `tokens/<id>.json`) e rode novamente para reautorizar.

**`Nenhuma mensagem encontrada`**
→ Verifique `--query` (sintaxe Gmail) e se `--all` está presente quando quer varrer tudo. Sem `--all`, o default é só 50 mensagens.

**Quero desfazer o `--trash-after`**
→ Mensagens na lixeira ficam 30 dias — restaure em Gmail → Lixeira. Filtros criados podem ser removidos em Gmail → Configurações → Filtros.

**Como rodar via `npm start` / `dist/`?**

```bash
npm run build
node dist/main.js --all --dry-run
# ou
npm start -- --all --dry-run
```

---

## Scripts npm

| Comando | O que faz |
|---------|-----------|
| `npm run dev` | `tsx src/main.ts` — roda direto em TypeScript |
| `npm run build` | `tsc` → compila para `dist/` |
| `npm start` | `node dist/main.js` — roda o build compilado |
| `npm run typecheck` | `tsc --noEmit` — só checa tipos |

---

## Licença

MIT
