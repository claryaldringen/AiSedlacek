/**
 * Kolik kontextů opraví job `fix-contexts` nad svazkem – bez přenosu textů
 * z databáze (kontexty stránek jsou dlouhé a routa z nich potřebuje jen počet).
 *
 * Výsledek musí odpovídat filtru workeru (`handleFixContexts`): počítají se jen
 * zpracované stránky (`status = 'done'`) a kontext, který po `trim()` není
 * prázdný (NULL – překlad bez vlastního kontextu – se nepočítá). Prisma neumí `trim` ve filtru, proto úzký raw dotaz; `btrim` dostává
 * výslovně tutéž množinu znaků, kterou ořezává `String.prototype.trim`
 * (`\s` v Postgresu závisí na locale a např. pevnou mezeru nezná).
 */
import { prisma } from './db';

/**
 * Bílé znaky a konce řádků, které ořezává `String.prototype.trim` (ECMAScript
 * WhiteSpace + LineTerminator). Test hlídá shodu s `trim()` přes celé BMP.
 */
export const JS_TRIM_CHARACTERS =
  '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a' +
  '\u2028\u2029\u202f\u205f\u3000\ufeff';

/**
 * Počet kontextů, které job opraví = počet volání modelu: různé neprázdné texty
 * kontextu na dokument – kontext dokumentu a vlastní kontexty překladů (UI
 * u překladu ukazuje vlastní kontext, jinak kontext dokumentu). Tentýž text na
 * víc místech jednoho dokumentu (agentní OCR ho ukládá do dokumentu i překladu)
 * je jedno volání – `UNION` slučuje přesně shodné dvojice (dokument, text),
 * stejně jako `fixTargets` ve workeru.
 */
export async function countContextsToFix(collectionId: string): Promise<number> {
  const rows = await prisma.$queryRaw<{ count: number }[]>`
    SELECT COUNT(*)::int AS count
    FROM (
      SELECT d."id", d."context"
      FROM "Document" d
      JOIN "Page" p ON p."id" = d."pageId"
      WHERE p."collectionId" = ${collectionId}
        AND p."status" = 'done'
        AND btrim(d."context", ${JS_TRIM_CHARACTERS}) <> ''
      UNION
      SELECT d."id", t."context"
      FROM "Translation" t
      JOIN "Document" d ON d."id" = t."documentId"
      JOIN "Page" p ON p."id" = d."pageId"
      WHERE p."collectionId" = ${collectionId}
        AND p."status" = 'done'
        AND btrim(t."context", ${JS_TRIM_CHARACTERS}) <> ''
    ) contexts
  `;
  return Number(rows[0]?.count ?? 0);
}
