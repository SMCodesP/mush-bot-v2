# Segurança — rotação de credenciais e limpeza de histórico

> Segredos que já passaram por este repositório (working tree e/ou histórico do git).
> **Rotacione primeiro; limpe o histórico depois.** Reescrever histórico não "desvaza"
> nada: enquanto a credencial antiga for válida, quem já a viu continua com acesso.

## 1. O que foi exposto

| Segredo | Onde apareceu | Impacto |
|---------|---------------|---------|
| URI do MongoDB Atlas (usuário + senha, host do cluster) | `index.ts`, `bot-create.ts`, `controller.ts` e commits antigos | acesso direto ao banco `accounts` / coleção `created` (contas dos bots) |
| Senha padrão das contas de jogo | `controller.ts`, `.env.example`, docs de planejamento | takeover das contas, login indevido, ban por uso cruzado |
| Credenciais de ~52 proxies SOCKS5 (`host:port:user:pass`) | `proxies.txt` (histórico do git) | consumo da banda/credencial, IPs queimados, rastreio do operador |
| Possíveis tokens de operação (`CONTROL_TOKEN`, CI/deploy) | `.env` local / histórico a confirmar | controle do control plane, push/deploy indevido |

O código já lê segredos de ambiente (`src/core/config.ts`: `MONGO_URI`, `MONGO_DB`,
`MONGO_COLLECTION`, `MC_*`, `PROXY_FILE`), mas isso **não invalida** o que vazou.
O scanner `tools/secret-scan.ts` aponta o que ainda está no working tree.

## 2. Rotação (fazer antes da limpeza de histórico)

Ordem sugerida: Mongo → contas de jogo → proxies → tokens. Faça em uma janela combinada
com o time/agentes para não derrubar a frota no meio.

### 2.1 MongoDB Atlas

1. Crie um **usuário novo** com escopo mínimo (`readWrite` só no banco `accounts`) e senha
   aleatória de 32+ caracteres gerada por gerenciador de senhas.
2. Atualize `MONGO_URI` no secret manager/host dos workers e no CI. Nunca no repo.
3. Valide uma conexão e uma leitura/escrita de teste.
4. **Delete o usuário antigo** (não apenas troque a senha: garanta que o antigo não autentica).
5. Revise *Network Access*: remova `0.0.0.0/0`, mantenha só os IPs dos workers/VPS.
6. Habilite alertas de acesso incomum e 2FA na organização do Atlas.
7. Se o host do cluster ficou exposto, avalie criar cluster novo e migrar — o hostname
   vazado continua sendo alvo de varredura.

### 2.2 Senhas das contas de jogo

1. Gere uma senha **única por conta** (nada de senha compartilhada/sufixo previsível).
2. Troque via painel do Mush/registro e confirme o login de pelo menos uma conta.
3. Ative 2FA no e-mail associado e revogue sessões antigas.
4. Atualize o secret manager e remova a senha legada do `.env.example` (use placeholder).
5. Verifique histórico de login/skin nessas contas por atividade estranha.

### 2.3 Proxies SOCKS5

1. Revogue/rotacione as credenciais no provedor; considere os IPs antigos **queimados**.
2. Contrate/emita novos endpoints sticky (1 IP por bot) e grave `proxies.txt` **fora do
   git** (o `.gitignore` já cobre) ou no secret manager.
3. Valide TCP/SOCKS5 e o handshake antes de escalar a frota; suba com aquecimento.
4. Apague a cópia antiga do disco/CI depois de migrar.

### 2.4 Tokens e CI

1. Revogue tokens de deploy/CI existentes e emita novos com escopo mínimo e validade curta.
2. Rotacione `CONTROL_TOKEN` e qualquer webhook/segredo de integração.
3. Ative *secret scanning* no GitHub (push protection) e um job de `gitleaks`/`trufflehog`.
4. Confira PRs/issues/artefatos antigos: se o segredo foi colado lá, rotacione de novo.

## 3. Limpeza de histórico do git

> ⚠️ Reescrever histórico muda todos os hashes. Congele pushes, avise o time/agentes,
> faça um **backup mirror** antes e combine a janela de force-push. Clones e forks
> existentes continuam com o histórico antigo — trate-os como comprometidos.

### Opção A — `git filter-repo` (recomendado)

```bash
git clone --mirror git@github.com:<org>/<repo>.git repo.git
cd repo.git

# remove o arquivo de proxies de todo o histórico
git filter-repo --path proxies.txt --invert-paths

# substitui literais (URI, senhas, tokens). Monte o arquivo localmente com os valores
# reais; ele NÃO deve ser commitado. Formato: valor==>***REMOVED***
# printf '%s==>***REMOVED***\n' '<valor-real>' > /tmp/replacements.txt
git filter-repo --replace-text /tmp/replacements.txt

git push --force --all
git push --force --tags
```

### Opção B — BFG Repo-Cleaner

```bash
java -jar bfg.jar --delete-files proxies.txt repo.git
java -jar bfg.jar --replace-text /tmp/replacements.txt repo.git
cd repo.git
git reflog expire --expire=now --all
git gc --prune=now --aggressive
git push --force --all && git push --force --tags
```

### Depois do rewrite

```bash
git reflog expire --expire=now --all
git gc --prune=now --aggressive
```

- Peça ao suporte do GitHub para expurgar caches/forks quando aplicável.
- Reclone o repo em todas as máquinas/agentes (não reaproveite clones antigos).
- Rode o scanner no clone novo e confirme o histórico:

```bash
bun tools/secret-scan.ts
git log --all -S 'mongodb+srv://' --oneline   # deve voltar vazio
```

## 4. Checklist pós-rotação

- [ ] `bun tools/secret-scan.ts` sai com **exit 0** (nenhum achado). Em CI use
      `bun tools/secret-scan.ts --ci` (só arquivos rastreados; `proxies.txt` local é ignorado).
- [ ] `.env.example` sem valores reais (só placeholders).
- [ ] `rg -n 'mongodb\+srv://'` não encontra URI/credencial (rode localmente, sem colar
      o valor em issue/chat).
- [ ] `git log --all -S` não encontra mais os segredos no histórico.
- [ ] Atlas: usuário antigo deletado, rede restrita, alertas e 2FA ativos.
- [ ] Contas de jogo: senhas únicas trocadas, 2FA no e-mail, sessões revogadas.
- [ ] Proxies: credenciais antigas revogadas, novos endpoints validados.
- [ ] Tokens de CI/deploy rotacionados e com escopo mínimo.
- [ ] `bunx tsc --noEmit` e `bun test` verdes.
- [ ] Um login de bot de teste com as novas credenciais (fora deste repo, sem frota).
- [ ] Data, responsável e hashes da rotação registrados no canal do time.

## 5. Prevenção

- `.gitignore` já cobre `.env`, `proxies.txt` e logs; mantenha assim.
- Rode `bun tools/secret-scan.ts` antes de commitar (hook local) e
  `bun tools/secret-scan.ts --ci` no CI (escaneia só arquivos rastreados).
- Segredos só em variável de ambiente/secret manager; `.env.example` só com placeholders.
- Nunca cole credencial em issue, PR, chat ou doc — inclusive "para exemplo".

## 6. Achados do scan

### Wave 4 — 2026-12-12 (pós-limpeza)

`bun tools/secret-scan.ts` → **exit 1**, **52 achados em 1 arquivo** (180 lidos, 4 ignorados):

| Arquivo | Achados | Detalhe |
|---------|---------|---------|
| `proxies.txt` | 52 | credenciais reais `host:port:user:pass`; não rastreado (gitignored), mas presente no disco e no histórico |

O que foi resolvido nesta wave:

- `.env.example` agora só tem placeholders (`mongodb+srv://USUARIO:SENHA@SEU_CLUSTER...`,
  `MC_ACCOUNT_PASSWORD=` vazio) — não há valor real.
- `docs/ROADMAP.md` e `docs/PLANO-MESTRE.md` não citam mais a senha legada.
- Scanner passou a reconhecer placeholders de URI do Mongo e de proxy (ex.:
  `USUARIO:SENHA@SEU_CLUSTER`, `USUARIO:SENHA` em linha de proxy) sem perder o flag de
  `proxies.txt`.
- Fixtures de `test/**` (`password: "..."` sintético) são filtradas como placeholder.

O `exit 1` que resta é intencional: enquanto `proxies.txt` existir com credenciais reais,
o scan falha. O arquivo deve ser apagado do disco/CI depois de migrar para o secret manager
e as credenciais precisam ser rotacionadas no provedor (seção 2.3).

Em CI (`--ci`, só arquivos rastreados) o scan **passa** (exit 0), porque `proxies.txt` é
local/não versionado. O modo padrão continua rígido para pegar o vazamento no disco.

### Primeira execução (histórico da auditoria)

Em 2026-12-12, antes da limpeza: **56 achados em 4 arquivos** — `.env.example` (URI real do
Atlas + senha legada), `docs/PLANO-MESTRE.md`, `docs/ROADMAP.md` e `proxies.txt`.
Os valores nunca foram reproduzidos no output (sempre `<redacted>`).

Referência de uso do scanner:

```bash
bun tools/secret-scan.ts            # working tree (flagra proxies.txt local)
bun tools/secret-scan.ts --ci       # CI: só arquivos rastreados -> exit 0
bun tools/secret-scan.ts --json     # saída para CI
```
