# Contas IMAP

O programa pode usar servidores IMAP com TLS, incluindo Outlook, Yahoo e servidores compatíveis. Crie uma conta no `accounts.json` com `provider: "imap"`, host e o nome da variável de ambiente que contém a credencial.

```json
{
  "accounts": [{
    "id": "outlook",
    "email": "voce@example.com",
    "provider": "imap",
    "imapHost": "outlook.office365.com",
    "imapPort": 993,
    "imapUser": "voce@example.com",
    "imapAccessTokenEnv": "OUTLOOK_IMAP_TOKEN"
  }]
}
```

Para senha de aplicativo, use `imapPasswordEnv` em vez de `imapAccessTokenEnv`. As senhas e tokens ficam no ambiente, nunca no arquivo de contas. O acesso OAuth IMAP exige um token de acesso já emitido com o escopo IMAP apropriado. O programa não emite nem renova tokens IMAP.

Os IDs guardados em checkpoints incluem UIDVALIDITY para detectar quando o servidor recriou a caixa. O suporte de busca traduz `from:`, `to:`, `subject:`, `is:read`, `is:unread`, `before:`, `after:`, `newer_than:` e `older_than:` para critérios IMAP. Outros operadores Gmail são recusados.

O conteúdo usa os mesmos métodos de cancelamento por cabeçalho e link que Gmail. Configure `--trusted-authserv <host>` para aceitar `Authentication-Results` apenas quando DMARC passar e o host do resultado coincidir.

| Servidor | Host IMAP usual | Observação |
|---|---|---|
| Outlook / Microsoft 365 | `outlook.office365.com` | Pode exigir OAuth ou IMAP habilitado pela organização |
| Yahoo | `imap.mail.yahoo.com` | Normalmente exige senha de aplicativo |
| Gmail | `imap.gmail.com` | IMAP habilitado e OAuth ou senha de aplicativo |

As exigências de login variam por conta e organização. Não desative a validação TLS.

Teste com `npm run dev -- --account outlook --dry-run`. Só configure `--trusted-authserv` se o provedor remover cabeçalhos forjados e inserir seu próprio resultado de autenticação. Sem essa opção, os candidatos IMAP ficam para revisão manual.

O programa lê INBOX em lotes de 20 mensagens, até 1 MiB por mensagem. Links depois desse limite podem não aparecer. A lixeira depende de uma pasta identificada pelo servidor como Trash. Pedidos por mailto ficam para revisão manual no IMAP.
