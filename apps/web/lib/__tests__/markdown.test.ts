import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { SAFE_MARKDOWN_COMPONENTS } from '../markdown';

// Bez JSX – testy běží v prostředí node s klasickým JSX runtime.
function render(markdown: string): string {
  return renderToStaticMarkup(
    createElement(
      ReactMarkdown,
      { remarkPlugins: [remarkGfm], components: SAFE_MARKDOWN_COMPONENTS },
      markdown,
    ),
  );
}

describe('SAFE_MARKDOWN_COMPONENTS', () => {
  it('nevykreslí externí obrázek (sledování čtenářů veřejných stránek)', () => {
    const html = render('Text ![alt](https://utocnik.example/x.png) dál');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('utocnik.example');
    expect(html).toContain('Text');
  });

  it('nevykreslí ani obrázek zadaný referencí', () => {
    const html = render('![alt][r]\n\n[r]: https://utocnik.example/x.png');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('utocnik.example');
  });

  it('běžný markdown včetně odkazů a tabulek zůstává', () => {
    const html = render('**tučně** [odkaz](https://example.com)\n\n| a |\n| - |\n| b |');
    expect(html).toContain('<strong>tučně</strong>');
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('<table>');
  });

  it('surové HTML se nevykresluje jako značky', () => {
    expect(render('<img src="https://utocnik.example/x.png">')).not.toContain('<img');
  });
});
