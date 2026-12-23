/**
 * Prompty překladů: retranslace po úpravě transkripce a překlad existujícího
 * dokumentu do dalšího jazyka.
 */

import type { TranslationLanguage } from '../languages';
import { LANGUAGE_NAMES, LANGUAGE_NAMES_CS_GENITIVE } from './language-names';

/**
 * Prompt retranslace. S existujícím překladem inkrementální (měnit jen místa,
 * která se změnila), bez něj plný překlad. Česká varianta pro `cs`, jinak anglická.
 */
export function buildRetranslatePrompt(params: {
  targetLang: TranslationLanguage;
  transcription: string;
  existingTranslation?: string;
}): string {
  const { targetLang, transcription, existingTranslation } = params;
  if (existingTranslation) {
    return targetLang === 'cs'
      ? `Transkripce historického textu byla upravena. Aktualizuj existující překlad tak, aby odpovídal změnám v transkripci. Měň JEN ta místa, která se změnila – zbytek překladu ponech beze změny.

UPRAVENÁ TRANSKRIPCE:
${transcription}

STÁVAJÍCÍ PŘEKLAD (uprav jen změněná místa):
${existingTranslation}

Vrať POUZE aktualizovaný překlad v markdown, nic dalšího.`
      : `The transcription of a historical text has been edited. Update the existing translation to match the changes in the transcription. Change ONLY the parts that were modified — keep the rest of the translation unchanged.

UPDATED TRANSCRIPTION:
${transcription}

EXISTING TRANSLATION (update only changed parts):
${existingTranslation}

Return ONLY the updated translation in markdown, nothing else.`;
  }
  const langName = LANGUAGE_NAMES[targetLang];
  const langNameCs = LANGUAGE_NAMES_CS_GENITIVE[targetLang];
  return targetLang === 'cs'
    ? `Přelož tento historický přepis do moderní ${langNameCs}. Zachovej strukturu, všechny reference a citace. Hranaté závorky použij pro vysvětlení archaických pojmů. Formátuj jako markdown.\n\n${transcription}`
    : `Translate this historical transcription into modern ${langName}. Preserve structure, all references and citations. Use square brackets to explain archaic terms. Format as markdown.\n\n${transcription}`;
}

/**
 * Prompt překladu existujícího dokumentu (překlad, kontext a glosář) z jednoho
 * jazyka do druhého – jedno volání, výstup JSON.
 */
export function buildTranslateDocumentPrompt(params: {
  sourceLanguage: TranslationLanguage;
  targetLanguage: TranslationLanguage;
  translation: string;
  context: string;
  glossary: { term: string; definition: string }[];
}): string {
  const { sourceLanguage, targetLanguage, translation, context, glossary } = params;
  const sourceLang = LANGUAGE_NAMES[sourceLanguage];
  const targetLang = LANGUAGE_NAMES[targetLanguage];
  const glossaryText =
    glossary.length > 0 ? glossary.map((g) => `- **${g.term}**: ${g.definition}`).join('\n') : '';

  return `Translate the following historical manuscript data from ${sourceLang} to ${targetLang}. Keep all markdown formatting intact. Translate naturally — this is scholarly/academic text.

Return your response as valid JSON with this exact structure:
{
  "translation": "the translated text in markdown",
  "context": "the translated context in markdown",
  "glossary": [{"term": "translated term", "definition": "translated definition"}]
}

=== TRANSLATION ===
${translation}

=== CONTEXT ===
${context || '(empty)'}

=== GLOSSARY ===
${glossaryText || '(empty)'}

Return ONLY the JSON object, no markdown fences, no extra text.`;
}
