import type { Components } from 'react-markdown';

/**
 * Společná konfigurace `components` pro každé použití ReactMarkdown.
 *
 * Markdown píšou uživatelé (transkripce, překlad, kontext svazku) a model; na
 * veřejných stránkách `/view/<slug>` ho čtou cizí lidé. Obrázek `![](https://…)`
 * by prohlížeč čtenáře stáhl z cizího serveru – vlastník svazku by tak mohl
 * sledovat IP adresy a časy čtení. Obrázky se proto v markdownu nevykreslují
 * vůbec (druhou vrstvou je `img-src` v CSP, viz next.config.ts).
 *
 * Vlastní komponenty přidávej rozšířením: `{ ...SAFE_MARKDOWN_COMPONENTS, p: … }`.
 */
export const SAFE_MARKDOWN_COMPONENTS: Components = {
  img: () => null,
};
