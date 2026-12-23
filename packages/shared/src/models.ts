/**
 * Modely Claude používané aplikací – jediné místo, kde se mění.
 *
 * Při změně modelu pozor: novější generace (Opus 4.7+) odmítají `temperature`,
 * thinking je u Opus 5.5 vždy zapnutý (řídí se `effort`) a liší se ceny
 * i tokenizer. Ceník pro účtování je v `pricing.ts` – nový model tam musí mít
 * řádek, jinak se účtuje nejdražší sazbou.
 */

/** OCR + překlad + kontext + glosář z obrázku (multimodální). */
export const OCR_MODEL = 'claude-opus-5-5';

/**
 * Úroveň uvažování OCR modelu. Opus 5.5 má thinking vždy zapnutý a `effort`
 * je jediná páka na kvalitu, latenci a cenu; výchozí API hodnota je `medium`,
 * nastavujeme ji explicitně.
 */
export const OCR_EFFORT = 'medium' as const;

/**
 * Textové úlohy: retranslace, chat, kontexty svazků, metadata.
 *
 * Sonnet 5.6 má thinking vždy zapnutý (účtuje se jako výstup a počítá se do
 * `max_tokens` – limity v `llm-limits.ts` s tím počítají), odmítá `temperature`
 * a odpověď může začínat blokem `thinking` – text se čte z bloků typu `text`.
 */
export const TEXT_MODEL = 'claude-sonnet-5-6';

/**
 * Úroveň uvažování textového modelu. Výchozí hodnota API je u Sonnet 5.6
 * `medium`; nastavujeme ji explicitně, ať se chování nezmění s modelem.
 */
export const TEXT_EFFORT = 'medium' as const;

/**
 * Pseudo-modely výsledků, které nevznikly placeným API voláním workeru: CLI režim
 * (`LLM_PROVIDER=claude-cli`) a výsledky odeslané přes `POST /api/pages/[id]/result`
 * (`ais submit`), kde si model i obsah volí klient. Takový výsledek se nikdy
 * nededuplikuje (worker i předběžná kontrola kreditu v API).
 */
export const NON_DEDUP_MODELS: readonly string[] = ['claude-cli', 'claude-agent-cli'];
