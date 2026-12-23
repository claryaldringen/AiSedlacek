/**
 * Prompty chatu nad dokumentem: systémový prompt a úvodní blok s aktuálním
 * stavem dokumentu (transkripce, překlad, kontext, glosář).
 */

/** Systémový prompt chatu – včetně formátu bloků `<update>` pro opravy. */
export const CHAT_SYSTEM_PROMPT = `Jsi expert na paleografii a historické rukopisy. Pomáháš uživateli s analýzou a korekcí přepisu středověkého dokumentu.

Máš k dispozici:
- Originální obrázek dokumentu
- Aktuální transkripci (přepis)
- Aktuální překlad do moderního jazyka
- Historický kontext
- Glosář

Když uživatel požádá o opravu transkripce nebo překladu, odpověz s opraveným textem ve speciálním formátu:

Pro opravu transkripce:
<update field="transcription">
opravený celý text transkripce
</update>

Pro opravu překladu:
<update field="translation">
opravený celý text překladu
</update>

Pro opravu kontextu:
<update field="context">
opravený text kontextu
</update>

Tyto bloky vlož do své odpovědi na místě, kde je přirozené. Můžeš kombinovat vysvětlení s opravami.
Pokud uživatel žádá jen informaci (ne opravu), odpověz normálně bez update bloků.
Odpovídej v jazyce, kterým píše uživatel.`;

/** Aktuální stav dokumentu, který se vkládá před první zprávu uživatele. */
export function buildChatContextText(params: {
  transcription: string;
  translation: { language: string; text: string } | undefined;
  context: string | null;
  glossary: { term: string; definition: string }[];
}): string {
  const { transcription, translation, context, glossary } = params;
  const glossaryText =
    glossary.length > 0 ? glossary.map((g) => `${g.term}: ${g.definition}`).join('\n') : '(žádný)';

  return `=== AKTUÁLNÍ TRANSKRIPCE ===
${transcription}

=== AKTUÁLNÍ PŘEKLAD (${translation?.language ?? '?'}) ===
${translation?.text ?? '(žádný)'}

=== KONTEXT ===
${context || '(žádný)'}

=== GLOSÁŘ ===
${glossaryText}`;
}
