# Deployment

> Architektura a server ověřeny na serveru 2026-10-14; zálohy, e-maily a Caddy doplněny při
> nasazení 2026-11-14. Naposledy revidováno proti repozitáři 2026-12-23 (bez nové kontroly
> serveru). Dřívější verze tohoto dokumentu popisovala architekturu z jara 2026 (Vercel +
> Neon + Cloudflare R2 + systemd), která už neplatí.

## Architektura

```
                 Internet (80/443)
                        │
                     Caddy  ── /uploads/*  → file_server /opt/AiSedlacek/uploads
                        │
                        └── ostatní → reverse_proxy 127.0.0.1:3003
                                          │
                          PM2: ai-sedlacek-web (Next.js standalone)
                                          │
                     PostgreSQL 16 (localhost:5432, DB `aisedlacek`)
                                          │
                          PM2: ai-sedlacek-worker (polling DB fronty ProcessingJob)
```

Vše běží na jednom Hetzner VPS, který je **sdílený s dalšími aplikacemi**
(sfingee, sweptmind, hospodaracice, mstores, …) – změny Caddy, PM2 a Postgresu
mají dopad i na ně.

## Server

- **IP:** 204.168.176.128, Ubuntu 24.04, 8 GB RAM, 2 GB swap, disk 38 GB
- **Firewall:** `ufw` – povoleno jen 22, 80, 443 (porty aplikací zvenku nedostupné)
- **SSH:** `ssh root@204.168.176.128`
- **Node.js:** 24 (stejná major verze jako `.nvmrc` a CI; `engines` v `package.json`
  vyžadují ≥ 22). Na serveru je Node sdílený s ostatními aplikacemi – upgrade major verze
  má dopad i na ně.
- **Aplikace:** `/opt/AiSedlacek` (git checkout větve `main`)
- **Uploady:** `/opt/AiSedlacek/uploads` (`UPLOAD_DIR`), servíruje je přímo Caddy
- **Env:** `/opt/AiSedlacek/.env` – sdílí web i worker (načítá se přes `--env-file` v `ecosystem.config.cjs`)

## Procesy (PM2)

Definice v `ecosystem.config.cjs`:

| Proces               | Co běží                                        | Poznámka                                 |
| -------------------- | ---------------------------------------------- | ---------------------------------------- |
| `ai-sedlacek-web`    | `apps/web/.next/standalone/apps/web/server.js` | port 3003                                |
| `ai-sedlacek-worker` | `apps/worker/src/index.ts` přes `tsx`          | polling DB á 3 s, max. 5 souběžných jobů |

```bash
pm2 status
pm2 logs ai-sedlacek-web --lines 200
pm2 logs ai-sedlacek-worker --lines 200
pm2 restart ai-sedlacek-worker
```

### Přežití restartu serveru a rotace logů

PM2 po rebootu spustí jen procesy z uloženého seznamu. Po každé změně seznamu procesů
(nový proces, přejmenování v `ecosystem.config.cjs`) proto:

```bash
pm2 save                       # uloží aktuální seznam do ~/.pm2/dump.pm2
pm2 startup systemd            # jednorázově – vypíše příkaz, který zaregistruje službu pm2-root
systemctl is-enabled pm2-root  # kontrola
```

PM2 je na serveru sdílené s ostatními aplikacemi – `pm2 save` ukládá seznam **všech**
procesů; spouštět jen ve chvíli, kdy běží vše, co běžet má (zastavený cizí proces by se
uložil jako zastavený).

Logy (`~/.pm2/logs/ai-sedlacek-*.log`) PM2 samo nerotuje a disk je sdílený (plný disk
shodí Postgres). Rotaci dělá modul `pm2-logrotate` (platí pro všechny procesy PM2):

```bash
pm2 install pm2-logrotate
pm2 set pm2-logrotate:max_size 20M
pm2 set pm2-logrotate:retain 14
pm2 set pm2-logrotate:compress true
pm2 conf pm2-logrotate         # kontrola nastavení
```

Stav na serveru (zda je `pm2 startup` a `pm2-logrotate` nastavené) z repozitáře ověřit
nejde – zkontrolovat při nejbližším deployi (`systemctl is-enabled pm2-root`, `pm2 ls`
ukáže modul `pm2-logrotate`).

## Deploy nové verze

```bash
ssh root@204.168.176.128 /opt/AiSedlacek/deploy.sh
```

`deploy.sh` udělá: zámek proti souběžnému běhu (`flock` na
`/var/lock/aisedlacek-deploy.lock` – druhý současně spuštěný deploy skončí s hláškou) →
`git pull` (při změně sebe sama pokračuje novou verzí) → kontrola
historie migrací → **pg_dump do `/var/backups/aisedlacek/pre-deploy-*.dump`** →
`npm ci` → `prisma generate` → build webu → `prisma migrate deploy` → `pm2 restart`.
Kontrola i záloha běží před `npm ci`, takže když selžou, běžící aplikace zůstane
netknutá. Build běží před migrací, takže neprošlý build nechá databázi netknutou
– běžící aplikace ale může být rozbitá (`npm ci` a build už přepsaly soubory). Rollback:
`DEPLOY_REF=<předchozí commit> /opt/AiSedlacek/deploy.sh`; pokud už proběhla migrace,
je potřeba obnovit pre-deploy dump ([Obnova DB ze zálohy](#obnova-db-ze-zálohy)) – dump vzniká před buildem, takže
zápisy z doby buildu v něm nejsou: po obnově dosrovnat platby (Stripe dashboard, Fio
výpis) a zkontrolovat OCR joby dokončené během deploye. Ponechává se 10 posledních
pre-deploy dumpů; dump se zapisuje jako `*.dump.partial` a na `*.dump` se přejmenuje až
po úspěšném `pg_dump` a plném přečtení (`pg_restore --file=/dev/null`), takže useknutý dump
deploy zastaví a nezůstane po něm nic.

`deploy.sh` předává `psql` a `pg_dump` heslo DB přes dočasný `.pgpass`, ne v argumentech
(na sdíleném VPS by ho jinak viděl v `ps` každý uživatel). **Rollback na commit starší než
tato oprava** (2026-11) ale spustí `deploy.sh` toho commitu, který heslo v argumentech
předává – po dobu takového rollbacku je heslo v `ps` vidět.

Před restartem `deploy.sh` vypíše varování, pokud v DB běží joby
(`ProcessingJob.status = 'running'`) – jen informativně, deploy nezastaví.

### Ukončení workeru při deployi

`pm2 restart` pošle workeru signál k ukončení. Worker na něj reaguje řízeně: přestane
z fronty brát nové joby a rozpracované nechá doběhnout na bezpečnou hranici (dokončená
dávka = uložený výsledek a vyúčtovaný kredit); zbytek práce vrátí do fronty a zpracuje
ho po startu. Teprve potom skončí. PM2 mu na to dává čas `kill_timeout`
z `ecosystem.config.cjs` – po jeho uplynutí proces ukončí natvrdo (`SIGKILL`); joby
přerušené takto worker po startu uklidí a uvolní jejich rezervace kreditu.

Důsledky pro deploy:

- Krok „Restarting PM2 processes“ může trvat až `kill_timeout` – deploy čeká na doběhnutí
  rozpracované dávky. Neukončovat ho ručně (`Ctrl+C`, `pm2 kill`).
- Volání modelu, které se nestihne, je zaplacené u API, ale výsledek se neuloží – proto
  deployovat ideálně ve chvíli, kdy neběží velké OCR dávky (varování výše).

Konkrétní hodnoty: worker čeká na doběhnutí nejdéle 4 minuty, `kill_timeout` je 300 s,
`max_memory_restart` workeru 1G (při překročení jde stejnou řízenou cestou). Job, který
se do limitu nestihne, vrátí po startu úklid přerušených jobů se značkou obnovy (nejvýš
`MAX_RECLAIMS`×). OCR stream bez jakékoli události 10 minut se ukončí a zpracuje jako
přerušená dávka. Po prvním deployi této verze ověřit `pm2 show ai-sedlacek-worker`
(kill timeout 300000) a `pm2 save` – první restart ještě ukončí starý worker po 1,6 s.

V logu workeru hledat:

- `UNBILLED_LLM_CALL` – volání modelu proběhlo, ale odečet kreditu selhal (userId,
  referenceId, model, tokeny) – doúčtovat ručně.
- `context changed during job` – výstup generování/překladu kontextu svazku se neuložil,
  protože uživatel kontext mezitím ručně upravil (ruční úprava má přednost).
- `kill_timeout` musí být delší než doba, po kterou worker na joby čeká (konstanta
  v `apps/worker/src/index.ts`), jinak PM2 zabije worker dřív, než stihne uklidit.

### Verze po auditu 2026-12

Ruční kroky a změny chování při nasazení této verze:

- Migrace `20261223100000_add_password_changed_at_and_job_index` – jen přidává nullable
  sloupec `User.passwordChangedAt` a index `ProcessingJob(status, createdAt)`.
- Migrace `20261223120000_add_collection_version` – jen přidává tabulku `CollectionVersion`
  (historie verzí kontextu svazku), existující data se nemění. Dosavadní kontexty historii
  nemají; první verze vznikne při nejbližší změně kontextu. Web a worker nasazovat spolu
  (oba zapisují kontext přes stejnou funkci, deploy restartuje oba).
  Známé omezení: staré verze kontextu se nepromazávají – tabulka roste s každou změnou
  kontextu (ručně uložený kontext má strop 100 000 znaků, seznam v UI ukazuje 100 nejnovějších verzí).
- **Ověření e-mailu**: odkaz z e-mailu vede na `/login?verifyToken=…` a ověření se dokončí
  až přihlášením heslem. Starší odkazy (`/api/auth/verify-email?token=…`) se jen přesměrují
  tamtéž a fungují dál. Samotné otevření odkazu nic nemění.
- **Reset hesla** ruší všechny dosavadní session uživatele (do minuty) i jeho API tokeny CLI
  – po resetu je potřeba nové `ais login`. API token nepoužitý 180 dní přestává platit,
  na uživatele se drží nejvýš 20 tokenů.
- Minimální délka nového hesla je 8 znaků (stávající hesla platí dál).
- **`RESEND_API_KEY` je v produkci povinný** – bez něj odeslání e-mailu skončí chybou
  (dřív se odkazy tiše vypisovaly do logu).
- **Textový model je Sonnet 5.6** (dřív 4.6): sazba $2 / $10 za 1M tokenů místo $3 / $15, ale
  stejný text má asi o 30 % víc tokenů a model vždy „uvažuje“ (účtuje se jako výstup). Limity
  výstupu a tím i rezervace kreditu jsou zhruba dvojnásobné. Po nasazení zkontrolovat kvalitu
  retranslace a kontextů a skutečnou cenu v `TokenTransaction`; návrat = `TEXT_MODEL` v
  `packages/shared/src/models.ts` (Sonnet 4.6 přijme i volání bez `temperature`).
- **CLI ≤ 0.2.0 se už nepřihlásí** (`ais login` skončí výzvou k aktualizaci na stránce
  `/auth/cli`); `POST /api/auth/cli/token` je odstraněný, `DELETE` (`ais logout`) zůstává.
- Odebrané routy: `/api/auth/check-verification`, `/api/pages/process/cancel`,
  `/api/pages/process/interrupted`, `/api/public/[slug]` a `DELETE /api/documents/[id]`.
  Web ani CLI je nevolaly.
- `ais upload <url>` nově může vrátit stránku se stavem `blank` (detekce prázdné stránky
  jako u nahrání souboru).
- Po deployi přeinstalovat systemd unit zálohy (viz „Když záloha selže“) a vydat CLI
  0.3.1 tagem `cli-v0.3.1` (změny v `apps/cli`).

### Verze s rezervací kreditu (2026-11)

Ruční kroky při nasazení této verze (ponecháno kvůli měření spotřeby níže):

- Migrace (všechny jen přidávají tabulky nebo nullable sloupce, data se nemění):
  `20261114120000_add_credit_hold`, `20261114130000_add_charge_records`,
  `20261114140000_add_job_error_code`, `20261114150000_add_cli_auth_code`.
- Web a worker nasazovat spolu (deploy restartuje oba) – worker po startu uvolní
  rezervace kreditu jobů přerušených deployem.
- Po deployi znovu nainstalovat zálohovací skript (viz [Zálohy](#zálohy)).
- CLI 0.3.0 se vydává hned po deployi serveru (viz
  [CLI 0.3.0](#cli-030--přihlášení-bez-tokenu-v-url)) – hotovo, tag `cli-v0.3.0`.

Změna chování pro uživatele: před každým voláním modelu se rezervuje **maximální** možná
cena (celý `max_tokens` sazbou primárního modelu), nevyužitá část se po dokončení vrací.
OCR potřebuje volných zhruba 24 Kč kreditu na jednu stránku, 43 Kč na 3 a 70 Kč na dávku
6 stránek (skutečná cena ~3,60 Kč za stránku); při nižším zůstatku se dávky zmenší,
případně zpracování nezačne s hláškou, kolik kreditu chybí.

**Po nasazení změřit skutečnou spotřebu a stropy zmenšit.** Rezervace = `max_tokens`
(`THINKING_TOKENS_RESERVE` + `BATCH_OUTPUT_TOKENS_PER_PAGE` × stránky v `packages/ocr`),
takže menší rezervace znamená menší `max_tokens` – ten nesmí odpověď oříznout. K 2026-11-14
neexistují data pro Opus 5.5 s adaptivním thinkingem (od 2026-10 neproběhl žádný job);
Opus 4.6 měl výstup na stránku p99 ≈ 3 000, max 3 415 tokenů. Po prvních desítkách dávek:

```sql
WITH b AS (
  SELECT "batchId", min(model) AS model, count(*) AS pages, sum("outputTokens") AS out
  FROM "Document" WHERE "batchId" IS NOT NULL AND "outputTokens" > 0 GROUP BY "batchId")
SELECT model, pages, count(*) AS batches,
  percentile_cont(0.99) WITHIN GROUP (ORDER BY out) AS p99_out, max(out) AS max_out
FROM b GROUP BY model, pages ORDER BY model, pages;
```

`out` dávky zahrnuje i thinking. Strop `max_tokens` nastavit s rezervou nad maximum.

## Vydání CLI

CLI (`ai-sedlacek-cli`, příkaz `ais`) vydává na npm workflow
`.github/workflows/publish-cli.yml` po pushi tagu `cli-vX.Y.Z`. Publikuje se přes npm
**Trusted Publishing** (OIDC): v GitHubu není žádný `NPM_TOKEN` a npm k balíčku připojí
provenance (odkaz na konkrétní běh workflow).

Postup vydání:

1. Zvýšit verzi v `apps/cli/package.json` a `apps/cli/src/version.ts` (test hlídá shodu),
   PR přes `/ais-review`, merge do `main`.
2. `git fetch origin && git tag cli-vX.Y.Z origin/main && git push origin cli-vX.Y.Z` –
   workflow ověří, že tag je na `main` a odpovídá verzi, spustí typecheck/lint/testy CLI,
   sestaví tarball (`npm ci --ignore-scripts`) a v odděleném jobu (jediném s
   `id-token: write`, bez instalace závislostí) ho publikuje.
3. Když workflow selže **před** publikací (např. ještě nenastavený trusted publisher):
   opravit, smazat tag na GitHubu i lokálně (`git push origin :refs/tags/cli-vX.Y.Z &&
git tag -d cli-vX.Y.Z`) a otagovat znovu podle bodu 2 (včetně `git fetch`). Publikovanou
   verzi už znovu vydat nejde – další oprava = nová verze.

Jednorázové nastavení (vlastník balíčku na npmjs.com):

- `ai-sedlacek-cli` → **Settings → Trusted Publisher → GitHub Actions**:
  Organization or user `claryaldringen`, Repository `AiSedlacek`,
  Workflow filename `publish-cli.yml`, Environment `npm`.
- Po prvním úspěšném vydání: **Settings → Publishing access → Require two-factor
  authentication and disallow tokens** (trusted publishing funguje dál, klasické tokeny ne).
- GitHub prostředí `npm` je omezené jen na tagy `cli-v*` (Settings → Environments → `npm`
  → Deployment branches and tags); volitelně tam lze přidat povinné schválení před publikací.

### CLI 0.3.0 – přihlášení bez tokenu v URL

Verze 0.3.0 (vydaná, tag `cli-v0.3.0`) předává při `ais login` místo tokenu jen
jednorázový kód s PKCE; token si vyzvedne `POST /api/auth/cli/exchange`. Vydávala se až
po nasazení serveru s migrací `…_add_cli_auth_code` (tabulka `CliAuthCode`) – stránka
`/auth/cli` od té doby uživatelům 0.2.0 radí aktualizovat.

Starší CLI (≤ 0.2.0) se od verze po auditu 2026-12 už nepřihlásí: token v adrese
callbacku se nevydává (zůstával v historii prohlížeče), stránka `/auth/cli` vyzve
k aktualizaci a `POST /api/auth/cli/token` je odstraněný. Už přihlášené staré CLI
pracuje dál, dokud jeho token platí. CLI 0.3.0 token v callbacku **nepřijme** (podvržený
callback s cizím tokenem by uživatele přihlásil k cizímu účtu – login CSRF), funguje
proto jen proti serveru s výměnou kódu. Obecné pravidlo pro další verze: změna, která
potřebuje nové API, se vydává až po deployi serveru.

## Databáze a migrace

- Jediné schéma: `packages/db/prisma/schema.prisma`, migrace v `packages/db/prisma/migrations`.
- Produkce: **pouze** `npx prisma migrate deploy --schema=packages/db/prisma/schema.prisma`
  (dělá `deploy.sh`).
- **Nikdy** proti produkci nespouštět `prisma migrate dev`, `prisma migrate reset`
  ani `prisma db push` – mohou navrhnout reset nebo obejít historii migrací.
- Stav migrací: `npx prisma migrate status --schema=packages/db/prisma/schema.prisma`
  (s produkčním `DATABASE_URL`, jen čtení).
- Nová migrace vzniká lokálně: `npm run db:migrate:dev -w @ai-sedlacek/db`.

### Kontrola historie migrací a jednorázový baseline

`deploy.sh` před `npm ci` ověří, že historie v `_prisma_migrations` navazuje na
`packages/db/prisma/migrations`, a jinak skončí chybou dřív, než sáhne na běžící aplikaci:
tabulka chybí nebo je prázdná, některá migrace je nedokončená (failed), nebo v historii
chybí migrace starší než poslední aplikovaná, která byla v repu už v naposledy úspěšně
nasazeném commitu (`.git/ais-deployed-head`, zapisuje `deploy.sh` po restartu) – schéma se
měnilo mimo migrace. Nové migrace přinesené tímto deployem (i se starším timestampem
z jiné větve) aplikuje `prisma migrate deploy`.

Když skript hlásí chybějící migraci, **nejdřív ověřit, jestli její objekty v DB existují**:
existují → `prisma migrate resolve --applied <název>`; neexistují (migrace se nikdy
neaplikovala) → neoznačovat, nechat ji aplikovat: `PREV_HEAD=<commit bez této migrace> ./deploy.sh`.

**Před prvním deployem verze z 2026-10 je tahle kontrola povinná ručně** – do té doby
deploy migrace z repa vůbec nenacházel (ležely v `apps/web/prisma/migrations`), takže
stav produkční historie není ověřený:

```bash
cd /opt/AiSedlacek
sudo -u postgres psql -X -d aisedlacek -c 'SELECT migration_name, finished_at, rolled_back_at FROM _prisma_migrations ORDER BY 1'
git pull --ff-only origin main && ls packages/db/prisma/migrations
```

- Migrace, jejichž objekty v DB už existují, ale chybí v historii, jen označit:
  `npx prisma migrate resolve --applied <název> --schema=packages/db/prisma/schema.prisma`.
- **Datovou migraci `20260325120000_backfill_email_verified` nespouštět znovu** – pokud
  v historii chybí, jen ji označit (`resolve --applied`); jinak by označila všechny
  dosud neověřené e-mailové registrace jako ověřené.
- Kontrola driftu (jen čtení): `DATABASE_URL="$(grep -E '^DATABASE_URL=' .env | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//')" npx prisma migrate diff --from-schema-datasource packages/db/prisma/schema.prisma
--to-schema-datamodel packages/db/prisma/schema.prisma --script` (URL jde Prismě
  v prostředí, ne v argumentech) – po baseline má být prázdný výstup (verze z 2026-10
  nepřidává žádnou novou migraci).
- Teprve pak `./deploy.sh`.

## Zálohy

Do 2026-10-14 AiSedlacek **neměl žádné zálohy**. Připravené jsou v `ops/backup/`:

```bash
# jednorázová instalace na serveru (root)
install -m 700 ops/backup/aisedlacek-backup.sh /usr/local/bin/aisedlacek-backup
cp ops/backup/aisedlacek-backup.{service,timer} /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now aisedlacek-backup.timer

# off-site kopie – produkce (od 2026-11-14): šifrovaný Cloudflare R2, viz níže
install -m 600 /dev/null /etc/default/aisedlacek-backup
cat > /etc/default/aisedlacek-backup <<'EOF'
BACKUP_REMOTE=rclone:r2crypt:
RCLONE_CONFIG=/etc/aisedlacek-backup/rclone.conf
EOF
# (alternativa: rsync přes SSH, např. BACKUP_REMOTE=uXXXXXX@uXXXXXX.your-storagebox.de:aisedlacek)
```

### Když záloha selže

Časovač běží v noci a nikdo se na něj nedívá – selhání je vidět jen takto:

- **Journal:** služba při neúspěchu (nenulový kód, timeout) zapíše řádek
  `ZALOHA AISEDLACEK SELHALA …` s prioritou `err`:
  `journalctl -u aisedlacek-backup.service -p err --since -7d`; jednotka je zároveň ve
  `systemctl --failed`. Poslední běh: `systemctl status aisedlacek-backup.service`,
  příští: `systemctl list-timers aisedlacek-backup.timer`.
- **Heartbeat (doporučeno – jediná cesta, která upozorní sama):** skript po **úspěšném**
  běhu zavolá `BACKUP_HEARTBEAT_URL`; monitor, kterému ping nepřijde, pošle upozornění.
  Nastavení:
  1. V monitoringu založit „push“ monitor (na serveru běží Uptime Kuma: typ _Push_,
     interval heartbeatu ~25 h – časovač má náhodné zpoždění a běh trvá) a zapnout u něj
     notifikaci (e-mail apod.). Monitor vydá adresu s tokenem.
  2. Adresu přidat do `/etc/default/aisedlacek-backup` (práva 600 – adresa nese token):
     `BACKUP_HEARTBEAT_URL=https://…/api/push/<token>?status=up&msg=OK`
  3. Ověřit ručním během: `systemctl start aisedlacek-backup.service` → monitor zezelená.
     Selhání vyzkoušet nejde bez rozbití zálohy; stačí ověřit, že monitor po vypršení
     intervalu bez pingu upozorní (dočasně zkrátit interval).

Po změně `ops/backup/aisedlacek-backup.service` nebo skriptu v repu je potřeba je na
serveru znovu nainstalovat (příkazy výše + `systemctl daemon-reload`) – `deploy.sh` to
nedělá.

### Off-site záloha v Cloudflare R2

- Bucket **`aisedlacek-backup`** v Cloudflare účtu provozovatele (jurisdikce **EU**,
  soukromý, třída Standard – vejde se do bezplatných 10 GB). Ne `ai-sedlacek`: ten má
  zapnutý veřejný přístup a leží v něm staré uploady z doby před VPS.
- Přístup: R2 Account API token `aisedlacek-backup (VPS)` – jen Object Read & Write, jen
  tento bucket, jen z IP serveru (IPv4 i IPv6 rozsah – do Cloudflare jde server výchozí
  cestou přes IPv6).
- `/etc/aisedlacek-backup/rclone.conf` (700/600): remote `r2` (S3, provider Cloudflare,
  endpoint `https://<ID účtu>.eu.r2.cloudflarestorage.com`, `no_check_bucket = true`)
  a nad ním **šifrovaný** `r2crypt` (`rclone crypt` nad `r2:aisedlacek-backup`,
  `filename_encryption = standard`, `directory_name_encryption = false` – adresáře `db/`
  a `uploads/` zůstávají čitelné kvůli pravidlům bucketu). Dumpy obsahují hashe hesel
  a OAuth tokeny – v R2 jsou jen zašifrované.
- **Hesla šifrování jsou uložená mimo server** (u provozovatele ve správci hesel). Bez nich
  zálohy z R2 obnovit nejde. Na serveru jsou v `rclone.conf` taky (jen „obscured", tedy
  vratně) – šifrování chrání zálohy na straně úložiště, ne před tím, kdo ovládne server.
- **Pravidla bucketu** (nastavená 2026-11-14): životnost maže `db/` po 90 dnech (uploady
  se nemažou); **Bucket Lock** drží `db/` 30 dní a `uploads/` 365 dní – token ze serveru
  (ani útočník s rootem na sdíleném VPS) nesmaže ani nepřepíše dumpy mladší 30 dnů
  a uploady mladší roku. Zámek uploadů bez omezení by šel nastavit, ale pak by nešlo
  zálohu skenů smazat ani na žádost uživatele (GDPR).
- Upozornění na selhání: `BACKUP_HEARTBEAT_URL` – viz [Když záloha selže](#když-záloha-selže).

#### Stažení zálohy z R2

```bash
export RCLONE_CONFIG=/etc/aisedlacek-backup/rclone.conf
install -d -m 700 /var/backups/aisedlacek-restore      # dump je dešifrovaný – jen pro roota
rclone lsf r2crypt:db/
rclone copy r2crypt:db/<soubor.dump> /var/backups/aisedlacek-restore/
# … obnova (Obnova DB ze zálohy), pak dešifrovaný dump smazat:
rm -r /var/backups/aisedlacek-restore
```

#### Obnova po ztrátě serveru

1. Nový stroj: Postgres 16, aplikace podle [Deploy](#deploy-nové-verze) a rclone
   (`curl -fsSL https://rclone.org/install.sh | bash`, ověřeno s v1.73).
2. V Cloudflare (R2 → Manage API tokens) nový Account API token – Object Read & Write,
   jen `aisedlacek-backup`, IP filtr na adresy **nového** serveru; starý token smazat.
3. Konfigurace (hesla crypt ze správce hesel, klíče z kroku 2 – vše přes `rclone config`
   interaktivně, ne v argumentech):
   ```bash
   install -d -m 700 /etc/aisedlacek-backup
   export RCLONE_CONFIG=/etc/aisedlacek-backup/rclone.conf
   rclone config    # n → r2: s3, Cloudflare, klíče, endpoint .eu., acl private, no_check_bucket true
                    # n → r2crypt: crypt, remote r2:aisedlacek-backup, standard, directory_name_encryption false, hesla
   chmod 600 "$RCLONE_CONFIG"
   ```
4. Uploady: `rclone copy r2crypt:uploads /opt/AiSedlacek/uploads` (originály skenů –
   mimo server jsou jen v R2; cesta = `UPLOAD_DIR` z `.env`).
5. DB: stáhnout nejnovější dump (výše) a [obnovit](#obnova-db-ze-zálohy).
6. Zálohy znovu zapnout (instalace výše, `/etc/default/aisedlacek-backup`) a ověřit:
   `systemctl start aisedlacek-backup && journalctl -u aisedlacek-backup -n 20`.

- Denně v 03:30 `pg_dump` do `/var/backups/aisedlacek`, rotace 14 dní. Dump se píše do
  `*.dump.partial` a na `*.dump` se přejmenuje až po ověření plným přečtením
  (`pg_restore --file=/dev/null` – `--list` čte jen obsah a useknutý dump propustí);
  nepovedený dump se smaže. Vlastní `.partial` po přerušeném běhu se smažou na začátku
  dalšího běhu, staré pre-deploy `.partial` uklidí rotace.
- Přihlašovací údaje k DB jdou do `pg_dump` přes `PGHOST`/`PGPORT`/`PGUSER`/`PGDATABASE`
  a dočasný `.pgpass` (práva 600, po skončení se smaže) – heslo není v argumentech
  procesu, takže ho ostatní uživatelé sdíleného VPS nevidí v `ps`. Zděděná `PGPASSWORD`
  se pro `pg_dump` ruší (`env -u PGPASSWORD`), jinak by měla přednost před `.pgpass`.
- S `BACKUP_REMOTE` se dumpy i uploady kopírují mimo VPS **jen přírůstkově**
  (`rclone copy`/`rsync` s `--ignore-existing`, bez mazání): na cíli se nic nemaže ani
  nepřepisuje, takže smazání nebo poškození lokálních souborů se na off-site kopii
  nepropíše. Off-site jdou jen `*.dump`, které projdou plným přečtením (i pre-deploy
  dumpy). Ověřují se a posílají jen dumpy, které cíl ještě nemá – u rclone podle výpisu
  cíle, u rsync podle lokálního seznamu vázaného na cíl (`.offsite-sent.<hash cíle>`).
  Rozepsané uploady (`*.partial`) se vynechávají. Starých dumpů na cíli přibývá – retenci řeší cílové úložiště
  (R2: pravidlo životnosti). Bez `BACKUP_REMOTE` je záloha jen na stejném disku a uploady
  se nezálohují.
- **Po změně skriptu nebo unit je na serveru znovu nainstalovat** (deploy je nekopíruje):
  `install -m 700 ops/backup/aisedlacek-backup.sh /usr/local/bin/aisedlacek-backup`
  a `cp ops/backup/aisedlacek-backup.{service,timer} /etc/systemd/system/ && systemctl daemon-reload`.
- Obnova – viz [Obnova DB ze zálohy](#obnova-db-ze-zálohy).

### Obnova DB ze zálohy

Vždy do **čisté** DB, nikdy `--clean` přes běžící zmigrovanou DB: `--clean` maže jen
objekty z dumpu, tabulky z novějších migrací (s FK na `User`) by zůstaly, `_prisma_migrations`
by se vrátila a další deploy by spadl na „relation already exists". Původní DB se jen
přejmenuje – nic se neztratí.

```bash
cd /opt/AiSedlacek
pm2 stop ai-sedlacek-web ai-sedlacek-worker        # během obnovy nic nezapisuje
sudo -u postgres psql -X -tAc "SELECT pid, usename, application_name FROM pg_stat_activity WHERE datname = 'aisedlacek'"  # musí být prázdné
sudo -u postgres psql -X -c 'ALTER DATABASE aisedlacek RENAME TO aisedlacek_pred_obnovou_RRRRMMDD'
# --create: DB vznikne z template0 s původním vlastníkem, encodingem, locale, ACL i nastavením
sudo -u postgres pg_restore --create --exit-on-error -d postgres < <soubor.dump>
# kód odpovídající dumpu: DEPLOY_REF=<commit z doby dumpu> ./deploy.sh  (jinak jen:)
pm2 start ecosystem.config.cjs --update-env
```

Dumpy patří rootovi s právy 600, proto přes stdin. Obnovu je dobré si jednou vyzkoušet na
kopii DB. **Výjimka:** pre-deploy dumpy z 2026-11-14 (deploy `f39a9b9`, soubory
`pre-deploy-20261114-1646*.dump`) jsou ve formátu Postgresu 17 – výchozí `pg_restore` 16 je
nepřečte; `/usr/lib/postgresql/17/bin/pg_restore` je obnoví, ale skončí jednou chybou
`unrecognized configuration parameter "transaction_timeout"` (neškodná) a nejde s ním
`--single-transaction`/`--exit-on-error`.

### Ruční přístup k DB

Na serveru vždy přes peer autentizaci lokálního socketu – `sudo -u postgres psql -X -d
aisedlacek`, `sudo -u postgres pg_dump …`. Nikdy nepředávat `DATABASE_URL` (s heslem)
jako argument `psql`/`pg_dump`/`pg_restore`: server je sdílený a argumenty procesů vidí
v `ps` každý uživatel.

### Verze nástrojů Postgresu

Na serveru je cluster Postgres 16 a klientské nástroje 16 i 17. `/usr/bin/pg_*` je
`pg_wrapper`, který verzi vybírá podle cíle a volání – `pg_dump` s připojením přes
proměnné `PGHOST` bere nejnovějšího klienta (17), `pg_restore` ze souboru verzi clusteru
(16). Dump z `pg_dump` 17 ale `pg_restore` 16 nepřečte (`unsupported version (1.16) in file
header`) a `pg_restore` 17 do serveru 16 obnovuje s chybou (`transaction_timeout`).
`deploy.sh` i zálohovací skript proto berou nástroje **ve verzi serveru**
(`SHOW server_version_num` → `/usr/lib/postgresql/<major>/bin`, záložně nejnovější
nainstalovanou): dumpy jsou ve formátu verze serveru a přečte je i výchozí
`sudo -u postgres pg_restore`. Po upgradu clusteru se verze posune sama.

**Rollback na commity od `505db6a` (PR #6) až před touto opravou** (2026-11-14): jejich `deploy.sh`
spadne na ověření dumpu (`pg_dump` 17 / `pg_restore` 16). Spustit s nástroji verze serveru:
`PATH=/usr/lib/postgresql/16/bin:$PATH DEPLOY_REF=<commit> /opt/AiSedlacek/deploy.sh`.

## Caddy

Konfigurace `/etc/caddy/Caddyfile` (sdílená všemi aplikacemi na serveru). Blok
`aisedlacek.com` – doporučené hlavičky pro `/uploads/*` viz
[docs/caddy-uploads.md](caddy-uploads.md).

```bash
caddy validate --config /etc/caddy/Caddyfile
systemctl reload caddy
```

## Proměnné prostředí (`/opt/AiSedlacek/.env`)

| Proměnná                                          | Povinná | Popis                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                    | ano     | `postgresql://…@localhost:5432/aisedlacek`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `ANTHROPIC_API_KEY`                               | ano     | Claude API                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `AUTH_SECRET`, `AUTH_TRUST_HOST`, `NEXTAUTH_URL`  | ano     | NextAuth v5 (`https://aisedlacek.com`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`        | ano     | Google OAuth                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`        | ne      | GitHub OAuth (v produkci zatím nenastaveno)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `RESEND_API_KEY`, `EMAIL_FROM`                    | **ano** | Odesílání e-mailů přes Resend. **Bez nich nefunguje registrace e-mailem ani reset hesla** (v produkci odeslání skončí chybou, při vývoji se odkaz vypíše do konzole). V produkci od 2026-11-14: `EMAIL_FROM="AI Sedláček <noreply@aisedlacek.com>"`, doména `aisedlacek.com` ověřená v Resendu (region EU, DNS v Cloudflare: CNAME `send` a `rsend`, TXT `resend._domainkey` a `_dmarc`), klíč jen pro odesílání z této domény.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`      | ne      | Platby kartou. Bez klíčů vrací `POST /api/billing/checkout` 503 (platba kartou není nastavená) – dobíjet pak lze jen převodem (`FIO_API_TOKEN`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `FIO_API_TOKEN`                                   | ne      | Dobíjení převodem na účet 2803462929/2010 (číslo účtu je v `apps/web/lib/bank-transfer.ts`). Bez tokenu se sekce Bankovní převod v UI skryje. **Účet je sdílený – neslouží jen k dobíjení kreditu** (vlastník toto riziko přijal 2026-12-01). Platby se párují jen podle variabilního symbolu, takže cizí příchozí platba se shodným šestimístným VS by se připsala uživateli; takový případ se řeší ručně podle logu `[fio]`. Token si vytvoří majitel účtu ve Fio internetbankingu (Nastavení → API) **jen s právem sledování účtu** a **samostatný** – Fio povolí jeden dotaz za 30 s na token, takže sdílený token by se s jinou aplikací blokoval (aplikace drží výpis 32 s v paměti pro všechny uživatele). Platba se v ledgeru eviduje pod `fio-pokyn-<ID pokynu>` (pohyb bez pokynu pod `fio-<ID pohybu>`) – storno bankou má stejné ID pokynu a sečte se s platbou. Token čte všechny pohyby na účtu – patří jen do `.env` (600). Ověřuje se tlačítkem i při otevření stránky Dobíjení tokenů (`/workspace/billing`), v okně posledních 85 dní (starší data Fio bez silné autorizace nevydá – HTTP 422). Automaticky se nepřipíše: platba starší než účet uživatele, jiná měna než CZK, kredit nad rozsah ledgeru (převod nad ~107 000 Kč); pokyn s pohyby s různými VS; storno nebo další pohyb už připsané platby se jen nahlásí. Každý případ se hlásí jednou za běh procesu – po restartu webu znovu, proto před ručním řešením zkontrolovat ledger podle `referenceId` z logu a ruční připsání zapsat se stejným `referenceId` (unikátní `[userId, referenceId]` pak druhé připsání odmítne a automatika platbu bere jako připsanou). Vše takové je v logu webu s prefixem `[fio]` (`pm2 logs ai-sedlacek-web | grep '\[fio\]'`) a řeší se ručně. Neplatný token se projeví jako `[fio] Fio API vrátilo HTTP 500`. |
| ~~`TOKEN_MULTIPLIER`, `TOKEN_PRICE_PER_MILLION`~~ | –       | Od 2026-10 se nepoužívají. Ceník je v kódu (`packages/shared/src/pricing.ts`): uživatel platí skutečný náklad API daného modelu × marže 2 (kurz 23 Kč/USD), 1M kreditů = 50 Kč.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `UPLOAD_DIR`                                      | ano     | `/opt/AiSedlacek/uploads` (absolutní cesta)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `LLM_PROVIDER`                                    | ne      | `claude` (výchozí). `claude-cli` jen pro lokální vývoj – v produkci worker odmítne start.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `MAX_FILE_SIZE_MB`                                | ne      | Limit uploadu (výchozí 20)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

## Archiv

### První deploy verze z 2026-10 (hotovo 2026-10-15)

Historický záznam jednorázového postupu – **už neplatí**, ponechán kvůli souvislostem
(proč `deploy.sh` kontroluje historii migrací, odkud je baseline). Stav před ním:
na serveru běžel commit `fcf24c2`. Starý `deploy.sh` neumí zálohu ani kontrolu
migrací a bash by ho dočetl i po `git pull` – proto nejdřív ručně připravit
server a teprve pak spustit nový skript:

1. `cd /opt/AiSedlacek && git status` – lokálně upravený `package-lock.json`
   vrátit (`git checkout -- package-lock.json`), jinak `git pull --ff-only` spadne.
2. Ruční záloha mimo rotovaný adresář (denní zálohy mažou `*.dump` starší 14 dní):
   `install -d -m 700 /var/backups/aisedlacek-manual && (umask 077; sudo -u postgres pg_dump --format=custom aisedlacek > /var/backups/aisedlacek-manual/pre-2026-10.dump)`
   (peer autentizace přes lokální socket – heslo DB není v argumentech, viz [Ruční přístup k DB](#ruční-přístup-k-db))
   (dump obsahuje hashe hesel a OAuth tokeny – jen pro roota).
3. `pm2 stop ai-sedlacek-worker` (joby počkají ve frontě – worker běží přes tsx přímo
   ze zdrojáků a s novým kódem nad starými `node_modules` by padal; `deploy.sh` ho
   na konci znovu spustí), pak `git pull --ff-only origin main` – od teď poběží nový `deploy.sh`.
4. Kontrola historie migrací a případný baseline – viz
   [Kontrola historie migrací](#kontrola-historie-migrací-a-jednorázový-baseline).
5. Caddy: hlavičky pro `/uploads/*` a limity `request_body` z
   [caddy-uploads.md](caddy-uploads.md) (**povinné**), `caddy validate`, reload.
6. `.env`: doplnit `RESEND_API_KEY` a `EMAIL_FROM` (bez nich nefunguje registrace e-mailem).
7. `./deploy.sh`, pak `pm2 env <id workeru> | grep NODE_ENV` → `production`.
8. Zálohy: instalace `ops/backup/` (viz [Zálohy](#zálohy)).
9. CLI: vydat `ai-sedlacek-cli@0.2.0` na npm – tagem `cli-v0.2.0`, viz [Vydání CLI](#vydání-cli).
   Starší CLI dál funguje, jen `ais push` u dokumentu s víc překlady a nahrání víc než
   200 URL najednou vyžadují novou verzi (server to v chybě řekne).

**Přerušení před krokem 7** (např. baseline ukáže nečekaný stav):
`git checkout --detach fcf24c2 && pm2 start ai-sedlacek-worker` – zpět na starý kód nad
starými `node_modules`.

**Rollback prvního deploye:** po checkoutu `fcf24c2` leží na disku starý `deploy.sh`, který
`DEPLOY_REF` nezná a stáhl by zpět `main` bez kontroly a zálohy. Rollback (i jeho opakování)
proto vždy z kopie aktuálního skriptu mimo repo:

```bash
git show origin/main:deploy.sh > /root/deploy-current.sh
DEPLOY_REF=fcf24c2 bash /root/deploy-current.sh
```

Verze z 2026-10 nepřidává žádnou migraci, takže obnova DB není potřeba (jen pokud se při
baseline něco pokazilo – pak ruční dump z kroku 2). **Další deploy po rollbacku** znovu
podle tohoto postupu od kroku 3 (stop workeru, `git checkout main && git pull --ff-only
origin main`, kontrola historie migrací, `./deploy.sh`), případně
`bash /root/deploy-current.sh`.
