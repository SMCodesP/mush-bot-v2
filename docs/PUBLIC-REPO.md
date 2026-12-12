# Repositório público — `SMCodesP/mush-bot-v2`

- URL: **https://github.com/SMCodesP/mush-bot-v2**
- Visibilidade: **pública**
- Conteúdo: mirror do tree atual do projeto, com **um único commit inicial**.

## Por que histórico novo

O repositório antigo `SMCodesP/mush-bot` (2024) é público e contém um `proxies.txt`
com credenciais antigas. Em vez de publicar o histórico deste projeto (que também
teve credenciais em commits antigos), o `mush-bot-v2` foi criado a partir do tree
atual, sem histórico, `.env` ou `proxies.txt`.

**Ação necessária:** rotacione as credenciais de proxy do repo antigo e arquive-o.
Remover do histórico não invalida uma credencial já exposta.

## Para que serve

- Rodar **burst load tests** via GitHub Actions contra um servidor **seu**:
  10 jobs × 10 bots, 5–30 min, imagem no GHCR.
- **Não** é host 24/7: job máximo de 6h, runner efêmero, sem estado persistente.
- **Não** é para o Mush: o script recusa `mush.com.br`, `mushmc.com.br` e
  `131.196.198.49`; host público exige `ALLOW_PUBLIC_TARGET=true`.

## Como rodar

1. Actions → **Loadtest** → Run workflow.
2. Preencha `host` (seu servidor), `port`, `version`, `jobs=5`, `bots_per_job=10`,
   `duration_seconds=300`.
3. Se o servidor tiver login, configure o secret `MC_ACCOUNT_PASSWORD`.
4. Leia o JSON de cada job (online/peak/fases/tentativas).

Local, sem nuvem:

```bash
bun scripts/e2e-local.ts
BOTS_PER_JOB=50 DURATION_SECONDS=45 bun scripts/e2e-local.ts
```

## Segurança

- `.env`, `proxies.txt`, `logs/` e `node_modules/` não são versionados.
- Nunca commite senha/token; use GitHub Secrets.
- O `tools/secret-scan.ts --tracked-only` deve passar antes de publicar.
- O repo antigo `SMCodesP/mush-bot` permanece público e legado; não reutilize as
  credenciais dele.
