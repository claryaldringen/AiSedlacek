# LLM prompty

Přehled LLM promptů používaných v pipeline. Zpět na hlavní dokumentaci: [CLAUDE.md](../CLAUDE.md)

---

> Tento dokument prompty **neopisuje celé** – opis by zastaral s první úpravou. Zdrojem
> pravdy je kód; aktuální znění vypíše i `ais prompt [--mode …]` (`GET /api/prompts`).

## Kde prompty jsou

| Prompt                         | Soubor                                                                                                                                   | Použití                                                                                  |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `SYSTEM_PROMPT`                | `packages/ocr/src/process.ts`                                                                                                            | OCR + překlad + kontext + glosář (režim `transcribe+translate`)                          |
| `TRANSLATE_ONLY_SYSTEM_PROMPT` | `packages/shared/src/prompts.ts`                                                                                                         | Režim `translate` – čitelný text (např. tištěná edice), bez paleografického přepisu      |
| `BATCH_OCR_INSTRUCTION`        | `packages/shared/src/prompts.ts`                                                                                                         | Připojuje se k systémovému promptu u dávek – výstup JSONL s `imageIndex`                 |
| uživatelský prompt OCR         | `apps/worker/src/handlers/process-pages.ts`                                                                                              | Pokyn k přepisu + jazyk překladu; u svazku s kontextem se před něj vkládá kontext svazku |
| `previousContextPrefix()`      | `packages/ocr/src/process.ts`                                                                                                            | Uvození kontextu z předchozích stránek svazku                                            |
| retranslace                    | `apps/worker/src/handlers/retranslate.ts`                                                                                                | Inkrementální a plný překlad (česká a anglická varianta promptu)                         |
| kontexty svazku                | `apps/worker/src/handlers/generate-context.ts`, `fix-contexts.ts`, `translate-context.ts`                                                | Generování, oprava kontextů stránek, překlad kontextu                                    |
| chat, kontext z URL, metadata  | `apps/web/app/api/documents/[id]/chat/route.ts`, `apps/web/app/api/collections/[id]/fetch-context/route.ts`, `extract-metadata/route.ts` | Textové úlohy volané z webu                                                              |

Modely: OCR používá `OCR_MODEL`, textové úlohy `TEXT_MODEL` – obojí v
`packages/shared/src/models.ts` (aktuálně Opus 5.5 a Sonnet 5.6, oba s `effort: medium`).

## OCR – hlavní pipeline

Jedno multimodální volání provede přepis, překlad, kontext stránky i glosář. Worker posílá
stránky po dávkách (`processWithClaudeBatch`).

**Systémový prompt** (`SYSTEM_PROMPT`) modelu ukládá:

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
`imageIndex` (od 0, v pořadí obrázků).

**Uživatelský prompt** sestavuje worker podle jazyka překladu (`TRANSLATION_LANGUAGES`
v `packages/shared`): česky „Přepiš text z tohoto rukopisu. Překlad, kontext a glosář napiš
česky…“, pro ostatní jazyky anglická varianta se jménem jazyka.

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

---

## Připravené prompty (pro případný ensemble – nepoužívají se)

Tyto prompty jsou definovány v `packages/shared/src/prompts.ts` (stejně jako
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
