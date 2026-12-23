import type { NextConfig } from 'next';
import { execSync } from 'child_process';
import createNextIntlPlugin from 'next-intl/plugin';

const withNextIntl = createNextIntlPlugin('./i18n/request.ts');

const gitHash = (() => {
  try {
    return execSync('git rev-parse --short HEAD').toString().trim();
  } catch {
    return 'unknown';
  }
})();

const nextConfig: NextConfig = {
  output: 'standalone',
  transpilePackages: ['@ai-sedlacek/shared', '@ai-sedlacek/ocr'],
  serverExternalPackages: ['sharp'],
  env: {
    NEXT_PUBLIC_BUILD_TIME: new Date().toISOString(),
    NEXT_PUBLIC_BUILD_HASH: gitHash,
  },
  // Bezpečnostní HTTP hlavičky pro všechny cesty.
  // App renderuje markdown přes dangerouslySetInnerHTML a je clickjackovatelná,
  // proto explicitně zakazujeme vkládání do <iframe> a vynucujeme HTTPS.
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=63072000; includeSubDomains; preload',
          },
          // Pouze frame-ancestors — záměrně NEnastavujeme script-src/style-src,
          // protože Next.js používá inline skripty a Tailwind inline styly;
          // přísné CSP by aplikaci rozbilo.
          { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
        ],
      },
      {
        // Veřejné stránky /view/<slug> čtou cizí lidé: obrázky jen z vlastního
        // originu (uploady, náhledy), aby obsah vložený vlastníkem svazku nemohl
        // sledovat čtenáře přes externí obrázek. Druhá vrstva k
        // SAFE_MARKDOWN_COMPONENTS (lib/markdown.ts), která obrázky v markdownu
        // nevykresluje vůbec. Pro stejnou cestu přebíjí hlavičku výše, proto
        // opakuje frame-ancestors. Avatary (Google, GitHub) jsou povolené pro
        // případ, že se z dokumentu přejde do aplikace bez nového načtení.
        //
        // Záměrně NE pro celou aplikaci: ImportDialog ukazuje náhledy stránek
        // z libovolného cizího serveru (URL zadaná uživatelem, IIIF), které by
        // globální img-src zablokovalo. Jazyky musí odpovídat i18n/routing.ts.
        source: '/:locale(en|cs)/view/:path*',
        headers: [
          {
            key: 'Content-Security-Policy',
            value:
              "frame-ancestors 'none'; img-src 'self' data: blob: https://lh3.googleusercontent.com https://avatars.githubusercontent.com",
          },
        ],
      },
    ];
  },
};

export default withNextIntl(nextConfig);
