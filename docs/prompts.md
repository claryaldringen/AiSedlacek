# LLM prompty

Přehled LLM promptů používaných v pipeline. Zpět na hlavní dokumentaci: [CLAUDE.md](../CLAUDE.md)

---

> Tento dokument prompty **neopisuje celé** – opis by zastaral s první úpravou. Zdrojem
> pravdy je kód; aktuální znění vypíše i `ais prompt [--mode …]` (`GET /api/prompts`).

## Kde prompty jsou

Všechny texty posílané do Claude – systémové prompty i šablony uživatelských zpráv – jsou
v `packages/shared/src/prompts/` (vstup `index.ts`, import přes `@ai-sedlacek/shared`).
Routy, handlery a `packages/ocr` text jen skládají voláním těchto funkcí.

| Soubor              | Export                                                                                     | Použití                                                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `ocr.ts`            | `OCR_SYSTEM_PROMPT`                                                                        | OCR + překlad + kontext + glosář (režim `transcribe+translate`); z `@ai-sedlacek/ocr` jako `SYSTEM_PROMPT`                 |
| `ocr.ts`            | `TRANSLATE_ONLY_SYSTEM_PROMPT`                                                             | Režim `translate` – čitelný text (např. tištěná edice), bez paleografického přepisu                                        |
| `ocr.ts`            | `BATCH_OCR_INSTRUCTION`, `ocrSystemPrompt()`, `ocrBatchSystemPrompt()`                     | Dodatek k systémovému promptu u dávek (výstup JSONL s `imageIndex`) a výběr promptu podle režimu                           |
| `ocr.ts`            | `ocrUserPrompt()`, `buildOcrUserPrompt()`                                                  | Pokyn k přepisu (v režimu `translate` k překladu) + jazyk překladu; u svazku s kontextem se před něj vkládá kontext svazku |
| `ocr.ts`            | `previousContextPrefix()`, `buildPreviousContextBlock()`, `buildPreviousPagesContext()`    | Kontext z předchozích stránek svazku a jeho uvození                                                                        |
| `ocr.ts`            | `ocrImageIndexLabel()`                                                                     | Popisek před každým obrázkem dávky                                                                                         |
| `ocr.ts`            | `buildCliOcrUserPrompt()`, `buildCliImagePrompt()`                                         | Zadání pro vývojový režim `LLM_PROVIDER=claude-cli`                                                                        |
| `translation.ts`    | `buildRetranslatePrompt()`                                                                 | Retranslace – inkrementální a plný překlad (česká a anglická varianta)                                                     |
| `translation.ts`    | `buildTranslateDocumentPrompt()`                                                           | Překlad existujícího dokumentu (překlad, kontext, glosář) do dalšího jazyka                                                |
| `context.ts`        | `buildGenerateContextPrompt()`                                                             | Kontext svazku z přepisů stránek                                                                                           |
| `context.ts`        | `buildMergeContextPrompt()`, `buildContextFromUrlPrompt()`, `buildContextFromTextPrompt()` | Kontext z URL nebo textu (routa `fetch-context`), sloučení s existujícím kontextem                                         |
| `context.ts`        | `buildContextMetadataPrompt()`                                                             | Strukturovaná metadata svazku z kontextu (worker i routy `fetch-context`, `extract-metadata`)                              |
| `context.ts`        | `buildTranslateContextPrompt()`, `buildFixDocumentContextPrompt()`                         | Překlad kontextu svazku, oprava kontextů stránek proti kontextu svazku                                                     |
| `chat.ts`           | `CHAT_SYSTEM_PROMPT`, `buildChatContextText()`                                             | Chat nad dokumentem – systémový prompt a blok s aktuálním stavem dokumentu                                                 |
| `language-names.ts` | `LANGUAGE_NAMES`, `LANGUAGE_NAMES_CS_GENITIVE`                                             | Názvy jazyků vkládané do promptů                                                                                           |
| `ensemble.ts`       | `CLASSIFY_LAYOUT_PROMPT`, `buildConsolidationPrompt()`, …                                  | Připravené prompty pro ensemble OCR – nepoužívají se (viz níže)                                                            |

### Změna promptu

Znění promptu je chování produktu – mění kvalitu i cenu výstupu. Přesný text odeslaný do API
(včetně mezer a konců řádků) hlídají snapshot testy na hranici volání API:

- `packages/ocr/src/__tests__/prompt-snapshots.test.ts` a `prompt-snapshots-cli.test.ts` – OCR,
- `apps/worker/src/__tests__/prompt-snapshots.test.ts` a blok „přesné znění promptů“
  v `process-pages.test.ts` – retranslace, kontexty, oprava kontextů, uživatelský prompt OCR,
  překlad dokumentu,
- `apps/web/app/api/documents/__tests__/prompt-snapshots.test.ts`,
  `apps/web/app/api/collections/__tests__/prompt-snapshots.test.ts` a
  `apps/web/app/api/__tests__/prompts-route.test.ts` – chat, fetch-context, extract-metadata,
  `GET /api/prompts`.

Snapshot se aktualizuje (`vitest -u`) jen při vědomé změně promptu, nikdy kvůli refaktoru.
Nový prompt = nová funkce v `packages/shared/src/prompts/` + případ ve snapshot testu.

**Jazyky v promptech.** Kód jazyka se do promptu vkládá jen ze seznamu `TRANSLATION_LANGUAGES`
(buildery berou typ `TranslationLanguage`, názvy jsou v `LANGUAGE_NAMES`). Routy jiný jazyk odmítnou
(400) nebo nahradí češtinou (jazyk rozhraní u kontextu svazku); handlery workeru jazyk z dat jobu
i z DB (jazyk uloženého překladu, `Collection.contextLanguage`) ověřují přes
`requireTranslationLanguage` ještě před rezervací kreditu – job, případně stránka, skončí
srozumitelnou chybou bez odečtu. Výjimkou je popisek `=== AKTUÁLNÍ PŘEKLAD (<kód>) ===` v chatu,
kam jde kód uloženého překladu z DB.

Modely: OCR používá `OCR_MODEL`, textové úlohy `TEXT_MODEL` – obojí v
`packages/shared/src/models.ts` (aktuálně Opus 5.5 a Sonnet 5.6, oba s `effort: medium`).

## OCR – hlavní pipeline

Jedno multimodální volání provede přepis, překlad, kontext stránky i glosář. Worker posílá
stránky po dávkách (`processWithClaudeBatch`).

**Systémový prompt** (`OCR_SYSTEM_PROMPT`) modelu ukládá:

- přepsat text s využitím znalosti historického pravopisu (dlouhé ſ jako s), spojit slova
  rozdělená na konci řádku, členit do odstavců, ne po řádcích předlohy;
- přeložit **celý** text do moderní podoby jazyka, kterým píše uživatel, zachovat odkazy
  a citace, archaické pojmy vysvětlit v hranatých závorkách;
- do `context` dát jen to, co se týká **této stránky** (biblické citáty, literární odkazy,
  osoby, místa, události) – obecné údaje o díle jsou v kontextu svazku a neopakují se;
- vrátit jediný JSON objekt bez markdown fences:

```json
{
  "transcription": "…",
  "detectedLanguage": "cs-old | de-old | la | …",
  "translation": "…",
  "translationLanguage": "cs | en | de | …",
  "context": "…",
  "glossary": [{ "term": "…", "definition": "…" }]
}
```

U dávky `BATCH_OCR_INSTRUCTION` mění výstup na JSONL – jeden objekt na řádek, navíc pole
`imageIndex` (od 0, v pořadí obrázků). Vývojový režim `LLM_PROVIDER=claude-cli` posílá obrázky po
jednom s JSON schématem jednoho objektu, proto dodatek pro dávky nedostává ani u „dávky“.

**Uživatelský prompt** (`buildOcrUserPrompt`) se skládá podle jazyka překladu (`TRANSLATION_LANGUAGES`
v `packages/shared`): česky „Přepiš text z tohoto rukopisu. Překlad, kontext a glosář napiš
česky…“, pro ostatní jazyky anglická varianta se jménem jazyka. V režimu `translate`
(`ProcessingJob.mode`, z těla `POST /api/pages/process`) žádá překlad, ne přepis – „Přelož text
z tohoto obrázku…“ / „Translate the text in this image…“ –, protože systémový prompt tohoto režimu
přepis zakazuje. `GET /api/prompts?mode=…&language=…` vrací vedle systémového promptu (`prompt`)
i tento pokyn (`userPrompt`, výchozí jazyk `cs`).

**Kontext předchozích stránek** (`buildPreviousPagesContext`, až 3 předchozí přepisy) má uvozovací
větu i popisky stránek ve stejném jazyce: `[Stránka N]` pro český (a neurčený) cílový jazyk,
`[Page N]` pro ostatní. Stejně popisky `--- Stránka N: … ---` / `--- Page N: … ---` v promptu
generování kontextu svazku podle jazyka kontextu.

**Limit výstupu:** `batchMaxTokens(počet stránek)` – rezerva na thinking + 8 000 tokenů na
stránku, nejvýš `BATCH_MAX_OUTPUT_TOKENS`.

## Retranslace

Worker (`apps/worker/src/handlers/retranslate.ts`), model `TEXT_MODEL`, limit
`LLM_MAX_TOKENS.retranslate` (`packages/shared/src/llm-limits.ts`). API routa
`/api/documents/[id]/retranslate` jen zakládá job.

- **Inkrementální režim** (existuje předchozí překlad): model dostane upravenou transkripci
  a stávající překlad s pokynem měnit **jen** místa, která se změnila, a vrátit pouze překlad
  v markdownu.
- **Plný režim** (bez překladu): přeložit přepis do moderního cílového jazyka, zachovat
  strukturu, odkazy a citace, archaické pojmy vysvětlit v hranatých závorkách.

Oba prompty mají českou (cílový jazyk `cs`) a anglickou variantu.

## Kontext svazku

Kontext svazku se píše v **jazyce rozhraní uživatele** a pod tímtéž jazykem se ukládá
(`Collection.contextLanguage`):

- routa `fetch-context` (z URL, z vloženého textu, sloučení s existujícím kontextem) bere jazyk
  z požadavku – hlavička `X-Locale`, a když chybí nebo není v seznamu, první jazyk
  z `Accept-Language` (primární subtag bez váhy `;q=`, malými písmeny –
  `contextLanguageFromRequest` v `apps/web/lib/infrastructure/api-locale.ts`); jazyk vrací
  v odpovědi (`contextLanguage`), aby klient věděl, v jakém jazyce kontext je;
- routa `generate-context` ho stejně zjistí při zakládání jobu a předá workeru v `jobData.language`
  (job bez něj – založený před zavedením – píše česky). Běžící job se stejnými stránkami, ale
  jiným jazykem, se nesleduje (409 `job_running_other`).

Jazyk musí být z `TRANSLATION_LANGUAGES`, cokoli jiného znamená češtinu. Prompty jsou česky;
pro češtinu je jejich znění beze změny, pro ostatní jazyky přibývá výslovný pokyn
„Write the entire output in <Language> …“ (a z promptu generování vypadne „v českém jazyce“).
Při sloučení je výstup celý v cílovém jazyce i tehdy, když je existující kontext v jiném – pro
češtinu se pokyn „Celý výstup napiš česky…“ přidá jen tehdy, je-li uložený jazyk existujícího
kontextu jiný než `cs`. Prompt metadat (`buildContextMetadataPrompt`) má českou a anglickou
variantu: po generování i importu se volí podle jazyka kontextu (čeština → česká, ostatní →
anglická), v routě `extract-metadata` podle jazyka rozhraní.

Překlad kontextu (`translate-context`) do jazyka, ve kterém kontext už je (neurčený
`contextLanguage` = čeština), routa odmítne (400) bez jobu a bez odečtu; stejnou pojistku má
worker před rezervací.

## Oprava kontextů stránek

Worker `fix-contexts` opraví proti kontextu svazku (`buildFixDocumentContextPrompt`) kontexty,
které se u zpracovaných stránek svazku zobrazují: `Document.context` a vlastní
`Translation.context` jednotlivých překladů (UI u překladu ukazuje vlastní kontext, jinak kontext
dokumentu). Každý kontext je samostatné volání s vlastní rezervací, odečtem a verzí
(`fixTargets` v `apps/worker/src/handlers/fix-contexts.ts`). Přesně shodný text uložený
v jednom dokumentu na víc místech (agentní OCR ukládá tentýž kontext do dokumentu i do překladu)
je jedno volání: výsledek se zapíše do všech míst v jedné transakci, každé s vlastním podmíněným
zápisem a verzí.

- **Jazyk výstupu** zůstává jazykem opravovaného kontextu. U vlastního kontextu překladu je to
  jazyk překladu. `Document.context` patří k překladu, který nemá vlastní `Translation.context`
  (ten vzniká až překladem dokumentu do dalšího jazyka): je-li takový překlad právě jeden
  a v jazyce z `TRANSLATION_LANGUAGES`, je to jazyk kontextu (`documentContextLanguage`). Pro jiný
  než český jazyk přibude v promptu pokyn „Write it in <Language> …“. Pro češtinu a tam, kde jazyk
  určit nejde (dokument bez překladu, dva překlady bez vlastního kontextu po regeneraci do jiného
  jazyka, kód mimo seznam), je znění beze změny.
- **Prázdný kontext** (i jen z mezer) se přeskočí bez volání modelu, bez rezervace a bez odečtu
  a do průběhu jobu se nepočítá. Průběh (`totalPages`) je počet kontextů k opravě – routa ho
  počítá úzkým dotazem bez přenosu textů (`countContextsToFix`). Svazek bez jediného kontextu
  routa odmítne (422); job nad takovým svazkem skončí jako hotový.
- **Jazyk sloučeného volání:** rozhoduje nejstarší překlad (s jazykem ze seznamu), který text má
  jako vlastní kontext; odvozený jazyk kontextu dokumentu platí, jen když takový překlad není.
- **Odečty:** kontext dokumentu `fix-context:<jobId>:<docId>`, kontext překladu
  `fix-context:<jobId>:<docId>:<jazyk>`; sloučené volání má ID prvního místa (s kontextem dokumentu
  tedy `fix-context:<jobId>:<docId>`). Zápis je podmíněný (kontext se od začátku jobu
  nezměnil); předchozí text jde do verze pole `context`, resp. `context:<jazyk>`.

## Chat nad dokumentem

`CHAT_SYSTEM_PROMPT` + blok s aktuálním stavem dokumentu (`buildChatContextText`) před první
zprávou. Do bloku jde **překlad, který má uživatel zobrazený**: klient posílá
`translationLanguage`, routa ho použije, jen když dokument překlad v tom jazyce má; jinak vezme
překlad v jazyce rozhraní z požadavku a nakonec nejstarší překlad dokumentu
(`apps/web/lib/chat-translation.ts`). Do téhož jazyka klient zapíše návrh
`<update field="translation">`. **Kontext a glosář** jdou do bloku tak, jak je uživatel u toho
překladu vidí: vlastní kontext a glosář překladu (`Translation.context`, `glossaryJson`), jinak
kontext a glosář dokumentu – stejné pravidlo jako panel stránky (`visibleContext`,
`visibleGlossary` v `apps/web/lib/visible-translation.ts`). Návrh `<update field="context">`
klient pošle s `contextLanguage` a PATCH dokumentu ho zapíše tam, odkud se kontext zobrazuje
(vlastní kontext překladu s verzí `context:<jazyk>`, jinak `Document.context`). Obnova verze
`context:<jazyk>` z historie posílá navíc `contextTarget: 'translation'` – zapíše vždy do kontextu
toho překladu (409, když už neexistuje). Regenerace OCR a reparse vlastní kontext přepisovaného
překladu nulují; neprázdný předtím uloží jako verzi `context:<jazyk>`. Odhad vstupu pro
rezervaci kreditu se počítá z téhož textu, který se posílá.

---

## Připravené prompty (pro případný ensemble – nepoužívají se)

Tyto prompty jsou definovány v `packages/shared/src/prompts/ensemble.ts` (stejně jako
`OCR_TRANSCRIPTION_PROMPT`), ale žádný kód je nevolá. Vznikly pro ensemble OCR, který
není implementován (viz [ocr-engines.md](ocr-engines.md)).

### Klasifikace dokumentu

```typescript
CLASSIFY_LAYOUT_PROMPT;
```

Analyzuje obrázek a vrací JSON s tier, scriptType, layoutComplexity, detectedFeatures.
Pro automatický výběr OCR strategie (tier1 vs tier2).

### Multimodální konsolidace OCR

```typescript
buildConsolidationPrompt(ocrSection, targetLanguage, engineCount, engineNames);
```

Konsolidační krok je **multimodální** – Claude dostává obrázek + všechny OCR výstupy.
Výstup: konsolidovaný text + doslovný překlad + poznámky.

### Učesaný překlad

```typescript
buildPolishPrompt(targetLanguage);
```

Přepisuje doslovný překlad do plynulé moderní verze.
