# API integrace – aktuální implementace a plány

Zpět na hlavní dokumentaci: [CLAUDE.md](../CLAUDE.md)

---

## Claude – OCR, překlad, kontext a glosář

### Kde to je

| Co                                                                                        | Soubor                                      |
| ----------------------------------------------------------------------------------------- | ------------------------------------------- |
| Volání Claude pro OCR (jedna stránka i dávka), rezervace `max_tokens`, serverový fallback | `packages/ocr/src/process.ts`               |
| Příprava obrázku pro API (limity, převod na JPEG)                                         | `packages/ocr/src/prepare-image.ts`         |
| Parsování výstupu (JSON / JSONL, detekce formátu obrázku)                                 | `packages/ocr/src/parse.ts`                 |
| Lokální režim bez placeného API (`LLM_PROVIDER=claude-cli`, jen vývoj)                    | `packages/ocr/src/process-cli.ts`           |
| Modely                                                                                    | `packages/shared/src/models.ts`             |
| Orchestrace OCR jobu (dávky, kredit, ukládání)                                            | `apps/worker/src/handlers/process-pages.ts` |

OCR běží **jen ve workeru** – web zakládá `ProcessingJob` (`POST /api/pages/process`)
a worker ho zpracuje. Web sám Claude volá jen pro chat a kontexty (viz níže).

### Klíčové rysy

- **Model:** `OCR_MODEL` z `packages/shared/src/models.ts` (aktuálně Opus 5.5) s
  `effort` = `OCR_EFFORT` (aktuálně `medium`). Thinking má tento model vždy zapnutý
  a `temperature` nepřijímá. Model ID se nikde jinde natvrdo neuvádí (výjimka: ceník
  `packages/shared/src/pricing.ts`).
- **Serverový fallback:** když požadavek odmítne bezpečnostní klasifikátor (středověké
  herbáře a receptáře), API ho samo zopakuje na doporučeném záložním modelu. Účtuje se
  podle modelu, který skutečně odpověděl, plus spotřeba odmítnutých pokusů
  (`declinedAttempts`). Odmítne-li i záložní model, vznikne `OcrRefusalError`.
- **Streaming:** odpověď se streamuje (dlouhé výstupy, průběh pro UI přes `onProgress`).
  Stream, který 10 minut nepošle žádnou událost, se ukončí (`OCR_STREAM_IDLE_TIMEOUT_MS`);
  přerušený stream nese dosavadní spotřebu (`OcrStreamInterruptedError`), aby šla vyúčtovat.
- **Dávky:** worker posílá stránky po dávkách (~6 stránek, při nízkém kreditu méně) –
  `processWithClaudeBatch`. Výstup dávky je JSONL, jeden objekt na stránku s `imageIndex`.
  `max_tokens` = rezerva na thinking + 8 000 tokenů na stránku (`batchMaxTokens`).
- **Obrázky** (`prepareImage`): vstup nejvýš 100 Mpx (`MAX_INPUT_PIXELS`, ochrana proti
  dekompresní bombě). Obrázek větší než ~3,75 MB (limit API 5 MB po base64) nebo s hranou
  nad 8 000 px, případně ve formátu, který API nepřijímá (TIFF), se zmenší a převede na
  JPEG. Formát se určuje z obsahu, ne z přípony.
- **Parsování:** `parseOcrJson` / `parseOcrJsonBatchChecked` – zvládá markdown fences
  a text kolem JSON, u dávky kontroluje počet a indexy stránek.
- **Výstup:** `{ transcription, detectedLanguage, translation, translationLanguage, context, glossary[] }`
  (`StructuredOcrResult`).

### Tok dat (dávka)

```
process-pages.ts (worker)
  → příprava: přeskočení prázdných a hotových stránek, dedup v rámci uživatele
  → createBatches() – dávky ~6 stránek
  → rezervace kreditu na maximální cenu dávky (CreditHold)
  → processWithClaudeBatch(images, userPrompt, { previousContext, mode, language })
       → prepareImage() pro každý obrázek dávky
       → client.beta.messages.stream() – OCR_MODEL, effort, serverový fallback
         (klient a hlídač streamu z packages/ocr/src/claude.ts)
       → parseOcrJsonBatchChecked() – JSONL → výsledky podle imageIndex
  → vyúčtování skutečné spotřeby (TokenTransaction), uvolnění zbytku rezervace
  → uložení Document + Translation + GlossaryEntry + DocumentVersion
```

---

## Claude – textové úlohy

Model `TEXT_MODEL` z `packages/shared/src/models.ts` (aktuálně Sonnet 5.6 s `effort: medium`, bez `temperature`;
thinking je vždy zapnutý a počítá se do výstupu). Limity výstupu
jsou na jednom místě v `packages/shared/src/llm-limits.ts` (`LLM_MAX_TOKENS`) – podle nich
se počítá i rezervace kreditu.

SDK volá jediné místo – `packages/ocr/src/claude.ts` (`@ai-sedlacek/ocr/claude`); routy
a handlery mu předají model, limit, `effort` a zprávy a samy řeší účtování:

| Místo volání                        | Funkce                         | Volání SDK             | Klient                               | Limit ticha streamu            | Výstup přerušeného streamu                  |
| ----------------------------------- | ------------------------------ | ---------------------- | ------------------------------------ | ------------------------------ | ------------------------------------------- |
| worker (`lib/llm.ts`)               | `streamTextMessage`            | `messages.stream`      | sdílený pro proces                   | 10 min                         | text ze snapshotu, 3 znaky/token            |
| chat                                | `openTextStream`               | `messages.stream`      | nový na request                      | žádný (stream ukončuje klient) | text odeslaný klientovi, 3 znaky/token      |
| `fetch-context`, `extract-metadata` | `createTextMessage`            | `messages.create`      | nový na request (kontext i metadata) | – (nestreamované, timeout SDK) | –                                           |
| OCR (`packages/ocr/src/process.ts`) | `processWithClaude` / `…Batch` | `beta.messages.stream` | nový na volání                       | 10 min                         | text i thinking ze snapshotu, 4 znaky/token |

Klient je vždy výchozí `new Anthropic()` (klíč z prostředí, timeout 10 min, 2 opakování).
Text odpovědi se čte jen z bloků `text`; `stopReason` (`max_tokens`, `refusal`) vyhodnocuje
volající. Přerušení streamu po `message_start` vyhodí `LlmStreamInterruptedError` se spotřebou
(výstup nejvýš `max_tokens` volání), chyba před ním projde beze změny.

| Úloha                                                     | Kde běží                   | Soubor                                                                                    |
| --------------------------------------------------------- | -------------------------- | ----------------------------------------------------------------------------------------- |
| Retranslace po editaci transkripce                        | worker (job `retranslate`) | `apps/worker/src/handlers/retranslate.ts`                                                 |
| Kontext svazku, oprava kontextů stránek, překlad kontextu | worker                     | `apps/worker/src/handlers/generate-context.ts`, `fix-contexts.ts`, `translate-context.ts` |
| Chat nad dokumentem (SSE)                                 | web                        | `apps/web/app/api/documents/[id]/chat/route.ts`                                           |
| Kontext svazku z URL / textu, metadata svazku             | web                        | `apps/web/app/api/collections/[id]/fetch-context/route.ts`, `extract-metadata/route.ts`   |

### Retranslace

API routa `POST /api/documents/[id]/retranslate` model **nevolá** – ověří vlastnictví,
kredit a souběžné joby a založí `ProcessingJob` typu `retranslate`. Překlad udělá worker
(`handleRetranslate`):

- **Dva režimy:**
  1. **Inkrementální** – existuje-li překlad, model upraví jen místa dotčená změnou transkripce.
  2. **Plný** – bez předchozího překladu přeloží celou transkripci.
- **Kredit:** před voláním se rezervuje maximální cena, po něm se odečte skutečná spotřeba
  (deterministické `referenceId` – opakování jobu po restartu neúčtuje dvakrát).
- **Konflikt s ruční editací:** pokud uživatel překlad během jobu ručně změnil, výsledek
  se neuloží přes jeho úpravu.
- **Verzování:** předchozí překlad se ukládá jako `DocumentVersion` (`ai_retranslate`).
- Useknutý (`max_tokens`) nebo odmítnutý výstup se neuloží.

---

## Sharp

Samostatný adaptér pro preprocessing neexistuje. Sharp se používá jen tady:

- `packages/ocr/src/prepare-image.ts` – příprava obrázku pro Claude API (viz výše).
- `apps/web/lib/infrastructure/image-validation.ts` – validace nahraného souboru z obsahu
  (formát, rozměry, limit 100 Mpx).
- `apps/web/lib/infrastructure/thumbnails.ts` – náhledy.
- `apps/worker/src/lib/sharp-config.ts` – nastavení sharp ve workeru (cache a vlákna libvips).

Binarizace, zaostření ani jiné úpravy obrazu před OCR se nedělají – model dostává
(případně zmenšený) originál.

---

## Plánované integrace

> Nic z této sekce není implementováno – jde o podklady pro případný ensemble OCR
> (viz [ocr-engines.md](ocr-engines.md)). V repozitáři pro ně není kód ani závislosti.

### Transkribus API

Autentizace:

```
POST https://account.readcoop.eu/auth/realms/readcoop/protocol/openid-connect/token
grant_type=password&username={email}&password={heslo}&client_id=processing-api-client
```

Zpracování:

```
POST https://transkribus.eu/processing/v1/processes
Authorization: Bearer {token}
{ "config": { "textRecognition": { "htrId": {model_id} } }, "image": { "base64": "..." } }
```

Doporučené modely:

- **Stará čeština:** "Old Czech Handwriting (without spaces)" – bastarda, 14.–15. stol.
- **Historická němčina:** Text Titan I nebo specializované frakturové modely
- **Latina:** modely z CATMuS Medieval kolekce

### Tesseract.js (klient-side)

```typescript
const worker = await createWorker('deu_frak+ces+lat', 1);
await worker.setParameters({
  tessedit_pageseg_mode: '3', // Plně automatická segmentace
  preserve_interword_spaces: '1',
});
const {
  data: { text, confidence },
} = await worker.recognize(imageBuffer);
```

Nápad: Tesseract.js poběží v prohlížeči jako Web Worker, výsledek se pošle na
server přes API. Modely (~30 MB) se cacheují v IndexedDB.

### Ollama (dev mode)

Plánované modely:

- `llama3.2-vision:11b` – vision úlohy (OCR)
- `qwen2.5:14b` – textové úlohy (překlad)

Pro lokální vývoj bez Claude API klíče.
