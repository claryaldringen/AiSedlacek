/**
 * Prompty kontextu svazku a kontextů stránek: generování z přepisů, import
 * z URL nebo textu, extrakce metadat, překlad a oprava kontextů dokumentů.
 */

import type { TranslationLanguage } from '../languages';
import { LANGUAGE_NAMES } from './language-names';

/**
 * Výslovný pokyn k jazyku výstupu pro kontext svazku v jiném jazyce než česky.
 * Prompty kontextu jsou česky a český výstup berou jako samozřejmost – pro
 * češtinu se proto nepřidává nic (znění zůstává beze změny), pro ostatní
 * jazyky anglická věta se jménem jazyka (stejně jako `ocrUserPrompt`).
 */
function contextOutputLanguageInstruction(language: TranslationLanguage): string {
  if (language === 'cs') return '';
  return ` Write the entire output in ${LANGUAGE_NAMES[language]}, including headings, list labels and table headers, whatever the language of these instructions and of the source material.`;
}

/** Od kolika znaků se spojené přepisy pro generování kontextu zkracují. */
export const GENERATE_CONTEXT_MAX_CHARS = 100_000;

/**
 * Prompt generování kontextu svazku z přepisů stránek (v pořadí stránek).
 * Přepisy se spojí s popisky stránek a nad limit zkrátí. Výstup v jazyce
 * `language` (jazyk rozhraní uživatele); pro češtinu je znění beze změny.
 */
export function buildGenerateContextPrompt(
  pages: { label: string; transcription: string }[],
  language: TranslationLanguage = 'cs',
): string {
  // Popisek stránky v jazyce výstupu (česky jen pro češtinu)
  const pageLabel = language === 'cs' ? 'Stránka' : 'Page';
  let concatenated = pages
    .map((page, idx) => {
      return `--- ${pageLabel} ${idx + 1}: ${page.label} ---\n${page.transcription}`;
    })
    .join('\n\n');

  if (concatenated.length > GENERATE_CONTEXT_MAX_CHARS) {
    concatenated = concatenated.slice(0, GENERATE_CONTEXT_MAX_CHARS) + '\n\n[... text zkrácen ...]';
  }

  return `Jsi expert na historické rukopisy. Z následujících přepisů stránek starého textu vytvoř podrobný kontext díla${language === 'cs' ? ' v českém jazyce' : ''}.

Extrahuj a strukturuj tyto informace (pokud jsou dostupné):
- Název díla
- Autor / původ
- Datace (přibližný rok nebo období vzniku)
- Jazyk textu
- Knihovna / úložiště a signatura
- Fyzický popis (počet listů, rozměry, materiál)
- Obsah a struktura díla
- Historický kontext
- Provenience (dějiny vlastnictví)

Výstup formátuj jako přehledný markdown s nadpisy a tabulkami.${contextOutputLanguageInstruction(language)}

Přepisy stránek:
${concatenated}`;
}

/**
 * Prompt extrakce strukturovaných metadat svazku z jeho kontextu (výstup JSON).
 * Anglická varianta jen pro rozhraní v angličtině (routa extract-metadata).
 */
export function buildContextMetadataPrompt(context: string, locale: 'cs' | 'en' = 'cs'): string {
  return locale === 'cs'
    ? `Z následujícího kontextu historického díla extrahuj strukturovaná metadata. Vrať POUZE platný JSON objekt bez markdown backticks, bez dalšího textu.

Formát:
{
  "title": "název díla nebo null",
  "author": "autor nebo null",
  "yearFrom": číslo nebo null,
  "yearTo": číslo nebo null,
  "librarySignature": "signatura nebo null",
  "abstract": "stručný popis do 200 znaků nebo null"
}

Kontext:
${context}`
    : `Extract structured metadata from the following historical manuscript context. Return ONLY a valid JSON object without markdown backticks, without any other text. Write all values in ${locale === 'en' ? 'English' : locale}.

Format:
{
  "title": "work title or null",
  "author": "author or null",
  "yearFrom": number or null,
  "yearTo": number or null,
  "librarySignature": "library signature or null",
  "abstract": "brief description up to 200 characters or null"
}

Context:
${context}`;
}

/** Prompt překladu kontextu svazku (kódy jazyků; neurčený zdrojový jazyk = čeština). */
export function buildTranslateContextPrompt(params: {
  contextLanguage: string | null | undefined;
  targetLanguage: string;
  context: string;
}): string {
  const { contextLanguage, targetLanguage, context } = params;
  const sourceLang = LANGUAGE_NAMES[contextLanguage ?? 'cs'] ?? contextLanguage ?? 'Czech';
  const targetLang = LANGUAGE_NAMES[targetLanguage] ?? targetLanguage;
  return `Translate the following historical manuscript context from ${sourceLang} to ${targetLang}. Keep the markdown formatting intact. Translate naturally — this is scholarly/academic text about a historical manuscript.

${context}`;
}

/**
 * Prompt opravy kontextu dokumentu (stránky) proti kontextu svazku – odstranit
 * obecné informace o díle, ponechat jen to, co se týká stránky.
 */
export function buildFixDocumentContextPrompt(params: {
  collectionContext: string;
  documentContext: string;
  transcription: string;
  /**
   * Jazyk kontextu dokumentu – výstup v něm má zůstat. Česky a neurčený jazyk:
   * znění beze změny; jinak přibude výslovný pokyn k jazyku výstupu.
   */
  language?: TranslationLanguage;
}): string {
  const { collectionContext, documentContext, transcription, language } = params;
  const languageInstruction =
    language === undefined || language === 'cs'
      ? ''
      : ` Write it in ${LANGUAGE_NAMES[language]}, the language of the current document context, whatever the language of these instructions and of the context of the work.`;
  return `Máš k dispozici kontext celého díla (svazku) a kontext jednoho konkrétního dokumentu (stránky) z tohoto díla. Kontext dokumentu byl vytvořen bez znalosti kontextu díla a může obsahovat obecné informace o díle, které patří spíše do kontextu svazku.

Tvým úkolem je přepsat kontext dokumentu tak, aby:
1. Neobsahoval informace, které už jsou v kontextu díla (neopakuj je)
2. Obsahoval pouze informace specifické pro tuto konkrétní stránku/folium
3. Pokud je to relevantní, zmínil co je na této stránce (typ obsahu, zajímavosti)
4. Byl stručný a konkrétní

Pokud dokument nemá žádné specifické informace navíc oproti kontextu díla, vrať krátkou větu popisující obsah stránky na základě transkripce.

=== KONTEXT DÍLA (svazku) ===
${collectionContext}

=== AKTUÁLNÍ KONTEXT DOKUMENTU ===
${documentContext}

=== TRANSKRIPCE DOKUMENTU (pro orientaci) ===
${transcription.slice(0, 2000)}

Vrať POUZE nový kontext dokumentu v markdown, bez komentáře.${languageInstruction}`;
}

/** Označení zdroje nových informací v promptu sloučení kontextu (a v popisu odečtu). */
export function fetchContextSourceLabel(url?: string): string {
  return url !== undefined ? `z URL ${url}` : 'zadané uživatelem';
}

/**
 * Prompt sloučení existujícího kontextu svazku s novými informacemi. Výstup
 * v jazyce `language` (jazyk rozhraní uživatele). Pro češtinu je znění beze
 * změny; jen když je existující kontext podle `existingLanguage` v jiném
 * jazyce, přibude pokyn napsat vše česky.
 */
export function buildMergeContextPrompt(params: {
  existingContext: string;
  sourceLabel: string;
  newContent: string;
  language?: TranslationLanguage;
  existingLanguage?: string | null;
}): string {
  const { existingContext, sourceLabel, newContent, language = 'cs', existingLanguage } = params;
  const languageInstruction =
    language === 'cs'
      ? existingLanguage != null && existingLanguage !== 'cs'
        ? ' Celý výstup napiš česky – i informace z existujícího kontextu, který je v jiném jazyce.'
        : ''
      : contextOutputLanguageInstruction(language);
  return `Máš existující kontext historického rukopisu/díla a nové informace ${sourceLabel}. Slouč je do jednoho koherentního textu v markdown formátu. Neduplikuj informace — pokud se nové informace překrývají s existujícími, ponech přesnější nebo úplnější verzi. Nové informace doplň na vhodná místa.${languageInstruction}

Existující kontext:
${existingContext}

---

Nové informace ${sourceLabel}:
${newContent}`;
}

/** Prompt extrakce kontextu svazku z textu webové stránky (výstup v jazyce `language`). */
export function buildContextFromUrlPrompt(
  url: string,
  newContent: string,
  language: TranslationLanguage = 'cs',
): string {
  return `Z následujícího textu webové stránky extrahuj informace relevantní pro popis historického rukopisu nebo díla. Zaměř se na:

- Název díla
- Autor / původ
- Datace
- Jazyk
- Knihovna / úložiště
- Signatura
- Fyzický popis (materiál, rozměry, počet folií)
- Obsah / popis díla
- Historický kontext
- Provenience (dějiny vlastnictví)

Výstup formátuj jako přehledný markdown. Ignoruj navigaci, reklamy a nepodstatné části stránky. Pokud některé informace nejsou dostupné, nevymýšlej je.${contextOutputLanguageInstruction(language)}

URL: ${url}

Text stránky:
${newContent}`;
}

/** Prompt extrakce kontextu svazku z textu zadaného uživatelem (výstup v jazyce `language`). */
export function buildContextFromTextPrompt(
  newContent: string,
  language: TranslationLanguage = 'cs',
): string {
  return `Z následujícího textu extrahuj a uspořádej informace relevantní pro popis historického rukopisu nebo díla. Zaměř se na:

- Název díla
- Autor / původ
- Datace
- Jazyk
- Knihovna / úložiště
- Signatura
- Fyzický popis (materiál, rozměry, počet folií)
- Obsah / popis díla
- Historický kontext
- Provenience (dějiny vlastnictví)

Výstup formátuj jako přehledný markdown. Pokud některé informace nejsou dostupné, nevymýšlej je.${contextOutputLanguageInstruction(language)}

Text:
${newContent}`;
}
