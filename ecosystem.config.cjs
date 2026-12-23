module.exports = {
  apps: [
    {
      name: 'ai-sedlacek-web',
      cwd: '/opt/AiSedlacek',
      script: 'apps/web/.next/standalone/apps/web/server.js',
      env: {
        PORT: 3003,
        HOSTNAME: '0.0.0.0',
      },
      node_args: '--env-file=/opt/AiSedlacek/.env',
      max_memory_restart: '500M',
    },
    // TODO(CR): v produkci spouštět zkompilovaný JS místo tsx (devDependency)
    {
      name: 'ai-sedlacek-worker',
      cwd: '/opt/AiSedlacek',
      script: 'apps/worker/src/index.ts',
      interpreter: 'node',
      interpreter_args: '--import tsx/esm --env-file=/opt/AiSedlacek/.env',
      // NODE_ENV nastavujeme tady – .env ho neobsahuje a worker podle něj odmítne
      // start s LLM_PROVIDER=claude-cli (SEC-12). Jediný další vliv: Prisma vrací
      // stručnější chybové hlášky (errorFormat "minimal", bez výpisu zdrojáku).
      env: {
        NODE_ENV: 'production',
      },
      // Řízené ukončení: worker po SIGINT/SIGTERM nechá doběhnout rozpracovanou
      // (zaplacenou) OCR dávku a textová volání, nejdéle 4 minuty, a skončí sám.
      // Výchozích 1,6 s PM2 by ho zabilo SIGKILLem uprostřed dávky.
      kill_timeout: 300000,
      // 500M nestačilo: 5 souběžných jobů × dávka až 6 obrázků (buffer + base64
      // + tělo požadavku) a dekódování až 100Mpx skenu. Restart pro paměť shodil
      // i nevinné joby. VPS je sdílený (8 GB RAM) – 1G je strop, ne běžná spotřeba.
      max_memory_restart: '1G',
    },
  ],
};
