# Čtečka starých textů – CLAUDE.md

## Účel projektu

Webová aplikace (https://aisedlacek.com) pro čtení a překlad historických rukopisů. Uživatel
nahraje sken/fotografii dokumentu (nebo ho importuje z URL / IIIF) a aplikace provede:

1. **OCR + překlad** – Claude Vision přečte text z obrázku a přeloží ho do moderního jazyka
2. **Kontext** – historický kontext ke stránce i k celému svazku
3. **Glosář** – vysvětlení archaických a odborných termínů
4. **Verzování** – každá úprava se ukládá, lze obnovit předchozí verze
5. **Chat nad dokumentem**, veřejné sdílení (`/view/<slug>`), workspaces, kreditový billing

Primární jazyky zdrojových textů: **stará horní němčina**, **staročeština**, **latina**.
Jazyky překladu: `cs`, `en`, `de`, `fr`, `la` (`TRANSLATION_LANGUAGES` v `packages/shared`).

---

## Technologický stack

- **Monorepo:** Turborepo – `apps/web`, `apps/worker`, `apps/cli`, `packages/db`, `packages/ocr`, `packages/shared`
- **Web:** Next.js 15 (App Router, standalone), React 19, Tailwind CSS v4, next-intl (`en` výchozí, `cs`)
- **Auth:** NextAuth v5 (JWT session) – Google, GitHub, e-mail + heslo s ověřením e-mailu; API tokeny pro CLI (Bearer).
  OAuth poskytovatel se registruje a nabízí na přihlašovací stránce, jen když má oba klíče (`apps/web/lib/oauth-providers.ts`).
  Ověření e-mailu se dokončuje až přihlášením heslem (odkaz z e-mailu vede na `/login?verifyToken=…`, samotné otevření nic nemění);
  reset hesla a propojení OAuth s neověřeným účtem ruší staré session (`User.passwordChangedAt`) i API tokeny
- **Worker:** Node + `tsx`, polling DB fronty `ProcessingJob` á 3 s, max. 5 souběžných jobů; na SIGTERM nechá doběhnout
  rozpracovanou dávku a zbytek jobu vrátí do fronty (`apps/worker/src/lib/shutdown.ts`, PM2 `kill_timeout` 300 s)
- **Databáze:** PostgreSQL 16 + Prisma 6 (jediné schéma `packages/db/prisma/schema.prisma`)
- **LLM:** Claude API – modely v `packages/shared/src/models.ts` (`OCR_MODEL` = Opus 5.5 s `effort: medium` a serverovým fallbackem při odmítnutí,
  `TEXT_MODEL` = Sonnet 5.6 s `effort: medium` pro retranslaci, chat, kontexty, metadata – thinking je vždy zapnutý,
  počítá se do `max_tokens`; limity v `packages/shared/src/llm-limits.ts`)
- **Obrázky:** Sharp (validace formátu z obsahu, náhledy, příprava pro API), soubory na lokálním disku (`UPLOAD_DIR`)
- **Billing:** append-only ledger `TokenTransaction`. Dobíjení jde celé přes **Účtárnu** (platební jádro vlastníka – jediné čte účet v bance a drží napojení na Stripe): AiSedlacek si u ní pro každé dobití založí platební požadavek, uživatel ho zaplatí převodem / QR platbou (QR se kreslí v prohlížeči ze `spayd`) nebo kartou (odkaz `cardUrl` na Účtárnu, ověřený proti její veřejné adrese). Klient `apps/web/lib/infrastructure/uctarna.ts`, připsání `uctarna-payments.ts` (webhook + dotaz na stav, `referenceId` `uctarna-<id>`). Bez konfigurace Účtárny nejde dobíjet ničím. Vlastní Stripe Checkout je zrušený; starý Stripe webhook zůstává dočasně jednu verzi kvůli rozpracovaným platbám. Ceník v `packages/shared/src/pricing.ts` – účtuje se skutečný náklad API podle modelu (vstup/výstup zvlášť) × marže; UI počítá stejnou funkcí. Zůstatek nikdy nejde do minusu: před každým voláním LLM se atomicky rezervuje maximální cena (`CreditHold`), po volání se odečte skutečná spotřeba a zbytek se vrátí
- **E-maily:** Resend (bez `RESEND_API_KEY` jen konzolový výpis při vývoji – v produkci odeslání e-mailu selže)
- **Deployment:** Hetzner VPS (sdílený s dalšími aplikacemi), PM2 + Caddy – viz [docs/deployment.md](docs/deployment.md)

---

## Architektura

### Zpracování dokumentu

```
Upload (POST /api/pages/upload, /import-url, CLI /upload-url)
  → validace formátu z obsahu (magic bytes + sharp), max 20 MB, limit 100 Mpx
  → uložení <uuid>.<přípona> do UPLOAD_DIR + náhled 400 px, detekce prázdné stránky
  → Page (status: pending | blank)
        │
        ▼
POST /api/pages/process
  → ověří vlastnictví stránek i svazku, zůstatek kreditu, souběžné joby (409)
  → založí ProcessingJob (status: queued), vrátí jobId; UI polluje /api/pages/process/status
        │
        ▼
Worker (apps/worker) – handler podle ProcessingJob.type
  ocr              → process-pages.ts: příprava (dedup jen v rámci uživatele, přeskočení
                     prázdných/přeložených), dávky ~6 stránek → processWithClaudeBatch
                     (packages/ocr), obrázky se načítají až pro konkrétní dávku,
                     rezervace kreditu před dávkou (při nízkém zůstatku menší
                     dávky), vyúčtování hned po volání (deterministické referenceId),
                     uložení Document + Translation + GlossaryEntry + DocumentVersion.
                     jobData {"regenerate": true} = přepsat existující dokument na místě
                     (předchozí obsah jako verze ai_regenerate, nic se nemaže).
  retranslate      → inkrementální překlad po editaci transkripce (Sonnet)
  generate-context, fix-contexts, translate-context → kontexty svazku/stránek
                     (fix-contexts opravuje kontext dokumentu i vlastní kontexty překladů –
                     jedno účtované volání na kontext)
        │
        ▼
UI: DocumentPanel / ResultViewer – obrázek + editovatelná transkripce, překlad,
    kontext, glosář, historie verzí, chat (SSE)
```

Lokální OCR bez placeného API: `LLM_PROVIDER=claude-cli` (jen worker, jen vývoj – v produkci
worker odmítne start) a agentní tok CLI `ais prompt` → `ais submit` (`POST /api/pages/[id]/result`).

### Klíčové vlastnosti UI

- **Workspaces** – domácí, sdílené (invite kód) a veřejný; kolekce (svazky) se do nich zařazují. Vlastník sdíleného workspace vidí a mění pozvánkový kód a odebírá členy (s rotací kódu), člen může workspace opustit; svazky a stránky odebraného člena z workspace zmizí (data zůstanou jemu)
- **Správa svazků** – drag & drop, grid/list, klávesové zkratky, hromadné OCR s průběhem
- **Kontext svazku** – generování AI, import z URL, oprava kontextů stránek, překlad; generovaný a importovaný kontext se píše v jazyce rozhraní uživatele (`contextLanguage`)
- **Inline editace** – markdown editor; chyby uložení se zobrazí a editor zůstane otevřený
- **Verzování** – každá změna ukládá předchozí stav (pole `transcription`, `context`, `translation:<lang>`, `context:<lang>` = vlastní kontext překladu); stejně tak kontext svazku (ruční úprava, generování, import, překlad) – „Historie“ v dialogu kontextu, obnovení verze uloží současný stav
- **Veřejné sdílení** – `/view/<slug>` pro svazek i stránku; archivované stránky se nezobrazují
- **Billing** – `/workspace/billing`, zůstatek kreditů, dobití jednou platbou přes Účtárnu – kartou nebo převodem / QR platbou

---

## Datový model (Prisma / PostgreSQL)

```
User 1──N Collection 1──N Page 1──1 Document 1──N Translation
  │            │                       ├──N GlossaryEntry
  │            ├──N WorkspaceItem      └──N DocumentVersion
  │            └──N CollectionVersion  (historie kontextu svazku)
  ├──N WorkspaceMember N──1 Workspace
  ├──N ProcessingJob
  ├──N TokenTransaction        (ledger – zůstatek = součet)
  ├──N CreditHold              (rezervace kreditu před voláním LLM)
  ├──N PaymentRequest          (dobití – platební požadavek v Účtárně)
  ├──N ApiToken                (CLI, ukládá se jen SHA-256)
  └──  Account / Session / VerificationToken / PasswordResetToken (NextAuth)
PublicSlug (slug → collection | page)
```

| Model                 | Poznámka                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Page**              | `status`: pending, processing, done, error, blank, archived („smazaná" zpracovaná stránka). Klient smí nastavit jen pending/blank/archived. `hash` (SHA-256 obrázku), `thumbnailUrl`, `isPublic`, `slug`, `order`                                                                                                                                                                                                                                                                                                                                 |
| **Document**          | unikátní je `pageId` (1:1 se stránkou), `hash` je jen index. `rawResponse` (u dávek výstup celé dávky – nevracet v API), `batchId`, tokeny, model, `chargedCredits` (skutečný odečet za aktuální výsledek; null = starší dokument, UI cenu odhadne)                                                                                                                                                                                                                                                                                               |
| **Translation**       | unikátní `[documentId, language]`, volitelně vlastní `context` a `glossaryJson`                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **DocumentVersion**   | `version` auto-increment per dokument (retry na kolizi), `source`: ai_initial, ai_retranslate, ai_regenerate, manual_edit                                                                                                                                                                                                                                                                                                                                                                                                                         |
| **CollectionVersion** | historie `Collection.context`: stav před změnou (`content`, `contextLanguage`, `contextUrls`), `version` per svazek, `source` = změna, která ho nahradila: manual_edit, ai_generate, ai_import, ai_translate, restore. Zápis jen přes `writeCollectionContext` (`packages/db/src/collection-versioning.ts`) ve stejné transakci jako přepis kontextu; metadata svazku se neverzují. Staré verze se nepromazávají (ruční kontext má strop 100 000 znaků)                                                                                           |
| **ProcessingJob**     | `type`: ocr, retranslate, generate-context, fix-contexts, translate-context; `jobData` (JSON)                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **TokenTransaction**  | idempotence přes `@@unique([userId, referenceId])`; u spotřeby `model`, tokeny a `collectionId` – cena svazku = součet odečtů (+ odhad u dokumentů bez `chargedCredits`)                                                                                                                                                                                                                                                                                                                                                                          |
| **CreditHold**        | `status`: active, settled, released. Volný kredit = zůstatek − aktivní rezervace. Osiřelé rezervace uvolňuje úklid přerušených jobů (`jobId`) a TTL (`expiresAt`)                                                                                                                                                                                                                                                                                                                                                                                 |
| **PaymentRequest**    | dobití (převod / QR / karta): `uctarnaId` (id požadavku v Účtárně), `reference`, `amountCzk` a `paidAmountCzk` v haléřích, `variableSymbol` (přiděluje Účtárna), `spayd`, `cardUrl` (ověřený odkaz na platbu kartou, null = bez karty), `status`: pending, paid, expired, cancelled + lokální `manual` (zaplaceno, ale připsání se řeší ručně – testovací platba, vratka, nesoulad). Kredit se připisuje podle `paidAmountCzk` pod `referenceId` `uctarna-<uctarnaId>`. `User.variableSymbol` (stálý VS z doby přímého čtení Fio) se už nepoužívá |

---

## API (přehled)

Všechny routy v `apps/web/app/api/`. Autentizace přes session cookie; routy se `resolveUserId`
přijímají i Bearer token z CLI. Vlastnictví se ověřuje v každé routě (`getOwnedCollection`
v `lib/infrastructure/authz.ts`, u stránek/dokumentů přes `page.userId`).

| Oblast      | Routy                                                                                                                                                                                                                                                                                                                                                                         |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| auth        | `[...nextauth]`, `register`, `verify-email` (jen přesměruje starší odkazy na login), `send-verification`, `forgot-password`, `reset-password`, `cli/code` + `cli/exchange` (`ais login` – jednorázový kód s PKCE, token není v URL; CLI ≤ 0.2.0 se už nepřihlásí), `cli/token` (jen DELETE – `ais logout`), `cli/tokens` (DELETE ze session – odhlásit všechna CLI), `cli/me` |
| pages       | `GET/upload`, `upload-url` (CLI), `import-url`, `prefetch`, `discover-urls`, `detect-blank`, `search`, `[id]` (GET/PATCH/DELETE), `[id]/result` (agentní OCR), `process` (POST/GET), `process/status` (stav i zrušení jobu)                                                                                                                                                   |
| documents   | `[id]` (GET/PATCH – dokument se nikdy nemaže), `[id]/retranslate`, `[id]/reparse`, `[id]/versions`, `[id]/chat` (SSE)                                                                                                                                                                                                                                                         |
| collections | `GET` (`?workspaceId=` povinné)/`POST`, `[id]`, `[id]/generate-context`, `[id]/fetch-context`, `[id]/translate-context`, `[id]/fix-document-contexts`, `[id]/extract-metadata`, `[id]/versions` (přehled verzí kontextu bez textů), `[id]/versions/[versionId]` (text verze), `[id]/versions/[versionId]/restore` (POST) – historie kontextu jen pro vlastníka svazku         |
| billing     | `balance`, `payments` (GET přehled / POST založení dobití v Účtárně), `payments/check` (ověření stavu v Účtárně), `payments/[id]/cancel`, `uctarna-webhook` (HMAC podpis; stav se před připsáním čte z Účtárny), `webhook` (Stripe – dočasně, jen doběh plateb ze zrušeného vlastního Checkoutu; v následující verzi odstranit)                                               |
| ostatní     | `workspaces`, `workspaces/[id]`, `workspaces/[id]/items`, `workspaces/[id]/members/[userId]` (DELETE – odebrání člena / opuštění), `workspaces/[id]/invite-code` (POST – nový kód), `workspaces/join`, `user/locale`, `prompts`, `images/[...path]` (legacy URL)                                                                                                              |

Uploady servíruje v produkci přímo Caddy na `/uploads/*` (viz [docs/caddy-uploads.md](docs/caddy-uploads.md)).
Server-side fetch uživatelských URL vždy přes `safeFetch` (`lib/infrastructure/safe-fetch.ts` – SSRF ochrana, spojení jen na
ověřenou IP). Nahrání stránky ze souboru, URL i CLI jde přes společný `ingestPage` (`lib/infrastructure/page-ingest.ts`).

---

## Struktura projektu

```
├── apps/
│   ├── web/                    # Next.js
│   │   ├── app/[locale]/       # stránky: (public), login, workspace, workspace/billing, view/[slug], …
│   │   ├── app/auth/cli/       # autorizace `ais login` (mimo [locale])
│   │   ├── app/api/            # API routes (viz výše)
│   │   ├── components/         # DocumentPanel, ResultViewer, FileGrid, DocumentChat, ImportDialog, …
│   │   ├── hooks/              # useProcessingJob, useJobPolling, useDesktopSelection, …
│   │   ├── lib/auth.ts         # NextAuth konfigurace
│   │   ├── lib/pricing.ts      # zobrazení ceny v UI (výpočet ze shared/pricing.ts)
│   │   ├── lib/adapters/       # storage (getStorage nad sdíleným LocalStorageProvider), email (resend, console)
│   │   ├── lib/infrastructure/ # authz, billing, safe-fetch, image-validation, rate-limit, versioning, …
│   │   ├── i18n/, messages/    # next-intl (en, cs)
│   │   └── middleware.ts       # locale + přesměrování nepřihlášených (API je mimo middleware)
│   ├── worker/                 # zpracování ProcessingJob (handlers/, lib/)
│   └── cli/                    # `ais` – login, upload, list, pull, push, diff, prompt, submit, …
├── packages/
│   ├── db/                     # Prisma schéma + migrace, billing, versioning, ocr-result, client
│   ├── ocr/                    # volání Claude (process.ts), parsování (parse.ts), příprava obrázků, limity sharp (image-limits.ts)
│   └── shared/                 # typy, prompty, modely (models.ts), jazyky, rozhraní storage/email,
│                               # LocalStorageProvider (local-storage.ts), detekce formátu obrázku (image-format.ts)
├── ops/backup/                 # skript a systemd timer pro zálohy DB a uploadů
├── docs/                       # deployment, caddy-uploads, prompty, OCR enginy, plány
├── deploy.sh                   # deploy na VPS (build → pg_dump → migrate deploy → pm2 restart)
└── ecosystem.config.cjs        # PM2 procesy
```

---

## Proměnné prostředí

Kompletní tabulka v [docs/deployment.md](docs/deployment.md#proměnné-prostředí-optaisedlacekenv).
Lokálně: `apps/web/.env.local` a `apps/worker/.env`. Minimum pro vývoj: `DATABASE_URL`,
`ANTHROPIC_API_KEY`, `AUTH_SECRET`, `NEXTAUTH_URL`, `UPLOAD_DIR` (absolutní cesta, sdílená
webem i workerem).

---

## Spuštění

```bash
# === Lokální vývoj ===
npm install
npx prisma generate --schema=packages/db/prisma/schema.prisma
npm run db:migrate:dev -w @ai-sedlacek/db      # nová migrace / aplikace migrací lokálně
npx turbo dev                                  # web na :3003
npm run dev -w @ai-sedlacek/worker             # worker (zvlášť)

# === Validace (musí být zelená – běží i v CI, .github/workflows/ci.yml) ===
npx turbo typecheck lint format:check test

# === Deployment ===
ssh root@204.168.176.128 /opt/AiSedlacek/deploy.sh
```

---

## Claude Code – workflow

### Pravidla pro Claude Code

- **Vždy čti celý CLAUDE.md** před začátkem práce na jakémkoliv úkolu.
- **Ptej se před implementací**, pokud úkol vyžaduje architektonické rozhodnutí.
- **Commity v češtině**, konvenční formát: `feat:`, `fix:`, `refactor:`, `test:`, `docs:`.
- **Žádné hardcoded API klíče.** Vše přes proměnné prostředí.
- **Loguj každý krok pipeline** – model, čas zpracování, tokeny.
- **Migrace musí být bezstrátové.** Nikdy nepoužívej `prisma migrate reset` ani `prisma db push`
  proti produkci. Každé zpracování stojí peníze za API volání – data se nesmí ztratit. Vždy
  používej inkrementální migrace (`prisma migrate dev` lokálně, `prisma migrate deploy`
  v produkci přes `deploy.sh`), které zachovají existující data.
- **Model ID jen v `packages/shared/src/models.ts`** – nikde jinde natvrdo. Výjimka: ceník
  `packages/shared/src/pricing.ts` (sazby po modelech). Nový model = nový řádek v ceníku,
  jinak se účtuje nejdražší sazbou.
- **Nikdy nemazat `Document`** kvůli regeneraci – přepisuje se na místě s verzemi (`regenerate`).

### Code review před PR (povinné)

Před každým `gh pr create` spusť projektový skill **`/ais-review`** (`.claude/skills/ais-review/`)
nad diffem větve a vyřeš všechny potvrzené Critical/High nálezy. Checklisty v
`.claude/skills/ais-review/references/checklists.md` pokrývají to, co je tu kritické: přístup
k cizím datům (workspacy, archivace, dedup), účtování každého LLM volání podle modelu,
bezstrátovost dat a migrací, provoz na sdíleném VPS a kontrakt CLI ↔ API.

Vynucuje to PreToolUse hook (`.claude/settings.json` → `.claude/hooks/require-review.sh`):
`gh pr create` projde, jen když `.claude/hooks/mark-reviewed.sh` zapsal marker pro aktuální
HEAD. Každý další commit vyžaduje nové (stačí inkrementální) review. Bookbot review
(`/bookbot:code-review`) se v tomhle projektu nepoužívá – AiSedlacek není projekt Bookbotu.

### Architektura vrstev

Cílový stav (nový kód ho dodržuje; známé výjimky níže jsou dluh, ne vzor k napodobení):

- Doménová rozhraní a sdílené typy v `packages/shared` (`IStorageProvider`, `IEmailProvider`, prompty, modely).
- Volání Claude a parsování výstupu v `packages/ocr`; DB přístup, billing a verzování v `packages/db`.
- API routes a worker handlery volají Prismu napřímo; sdílená logika patří do `packages/*`,
  ne do kopie ve webu i workeru.

Známé výjimky: žádné (poslední odstraněna 2026-12).

Sdílený kód, který se nesmí znovu kopírovat (dřív výjimky):

- **Zápis výsledku OCR do existujícího dokumentu** – `applyOcrResultToDocument`
  (`packages/db/src/ocr-result.ts`, `@ai-sedlacek/db/ocr-result`; klient Prismy dostává parametrem):
  v jedné transakci uloží předchozí `transcription`, `context`, `translation:<jazyk>` a vlastní kontext
  překladu `context:<jazyk>` jako verze `ai_regenerate`, přepíše dokument, překlad a glosář a při kolizi
  čísla verze transakci zopakuje. Volá ho regenerace ve workeru (`regenerateDocumentResult` – s `processing`,
  tj. s metadaty a cenou nového zpracování) i reparse (bez `processing` – metadata ani účtování se nemění).
  Jazyk překladu a ověření vlastníka zůstávají u volajícího. Oba volající se chovají stejně: verze nese model,
  který přepisovaný obsah vytvořil (čte se v transakci), prázdný předchozí kontext se neverzuje, nejvýš 5 pokusů.
  Reparse u překladu, jehož text skutečně přepíše, nastaví model dokumentu a vynuluje tokeny a `chargedCredits`.
  Výsledný stav hlídají `reparse-state.test.ts` (web), `regenerate-document-result.test.ts` (worker)
  a `ocr-result*.test.ts` (db, integrační proti PostgreSQL).

- **Klient Claude a textová volání** – `packages/ocr/src/claude.ts` (`@ai-sedlacek/ocr/claude`, bez sharp,
  Prismy a billingu): jediné místo, které vytváří klienta SDK (`createClaudeClient`, ve workeru
  `sharedClaudeClient`), staví textový požadavek (`createTextMessage` nestreamovaně, `openTextStream` /
  `streamTextMessage` streamem), čte text jen z bloků `text`, hlídá limit ticha streamu (`watchStream`)
  a přerušený stream převádí na spotřebu k vyúčtování (`LlmStreamInterruptedError`). OCR požadavek staví
  `packages/ocr/src/process.ts` nad stejným klientem a hlídačem. Routy a handlery SDK nevolají – předají
  model a `effort` z `models.ts`, limit z `llm-limits.ts` a zprávy; rezervace, vyúčtování a vyhodnocení
  `stopReason` zůstávají u nich. `@anthropic-ai/sdk` se mimo `packages/ocr` importuje jen kvůli třídě
  chyby `APIError` (`apps/web/lib/infrastructure/llm-errors.ts`, `apps/worker/src/lib/job-error.ts`).
  Celý objekt požadavku pro každé místo volání hlídají `llm-request-params.test.ts` (web),
  `llm-request.test.ts` (worker) a `request-params.test.ts` (OCR).
- **Texty promptů** – všechny (systémové i šablony zpráv pro OCR, retranslaci, kontexty, metadata a chat)
  jsou v `packages/shared/src/prompts/` (vstup `index.ts`, export přes `@ai-sedlacek/shared`); routy
  a handlery jen volají `build…Prompt()`. Znění promptu je chování produktu: přesný text odeslaný do API
  hlídají snapshot testy (`prompt-snapshots*.test.ts`, `process-pages.test.ts`, `prompts-route.test.ts` – seznam v `docs/prompts.md`) – snapshot se
  mění jen při vědomé změně promptu, nikdy kvůli refaktoru. Mimo zůstává jen JSON schéma výstupu pro
  vývojový režim `claude-cli` (`packages/ocr/src/process-cli.ts`).
- **`LocalStorageProvider`** – `packages/shared/src/local-storage.ts`, import jen přes
  `@ai-sedlacek/shared/local-storage` ze serverového kódu (používá `fs`; do `index.ts` balíčku
  nepatří, ten berou i klientské komponenty).
- **`MAX_INPUT_PIXELS` a volby sharp pro nedůvěryhodný vstup** – `packages/ocr/src/image-limits.ts`
  (`@ai-sedlacek/ocr/image-limits`); každé volání sharp nad daty uživatele přes `sharpForUntrustedInput`.
- **Detekce formátu obrázku z magic bytes** – `packages/shared/src/image-format.ts`
  (`@ai-sedlacek/shared/image-format`), používá ji web i CLI. CLI se vydává samostatně: tsup soubor
  přibalí do `dist/bin.js`, proto musí zůstat bez závislostí a `@ai-sedlacek/shared` smí být v
  `apps/cli/package.json` jen v `devDependencies` (hlídá `apps/cli/src/__tests__/packaging.test.ts`).

---

## Plánovaný vývoj

- **Modely** – textové úlohy běží na Sonnet 5.6 (přepnuto 2026-12 bez měření kvality – po nasazení
  porovnat překlady a skutečnou cenu). OCR je na Opus 5.5; aktuální je Opus 5.6 za stejnou cenu. Dále
  structured outputs, Batch API a prompt caching (ceník zatím nezná cache tokeny). Předpoklad pro
  další změny: zlatý vzorek stránek pro měření kvality.
- **Ensemble OCR / Transkribus / Kraken** – zatím neimplementováno, viz [docs/ocr-engines.md](docs/ocr-engines.md).
- **Export** – PDF/DOCX s paralelním zobrazením originálu a překladu.

> Prompty: [docs/prompts.md](docs/prompts.md) (zdroj pravdy je kód – `packages/shared/src/prompts/`) ·
> Testovací data: [docs/test-data.md](docs/test-data.md)
