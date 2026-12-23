# ai-sedlacek-cli

CLI klient pro [čtečku starých textů](https://aisedlacek.com) – webovou aplikaci pro OCR a překlad
historických rukopisů (stará horní němčina, staročeština, latina).

## Instalace

```bash
npm install -g ai-sedlacek-cli
```

Nebo bez instalace přes `npx`:

```bash
npx ai-sedlacek-cli --help
```

## Rychlý start

```bash
ais login                       # přihlášení přes prohlížeč
ais upload obrazek.jpg          # nahrát stránku ke zpracování
ais list                        # stránky mimo kolekce (kolekce: ais list -c <collectionId>)
ais show <pageId>               # zobrazit transkripci, překlad, kontext, glosář
```

## Příkazy

| Příkaz                    | Popis                                                                                                            |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `ais login`               | Přihlášení přes prohlížeč; autorizační adresa se vždy vypíše i do terminálu                                      |
| `ais logout`              | Odhlášení a revokace API tokenu                                                                                  |
| `ais whoami`              | Zobrazit přihlášeného uživatele                                                                                  |
| `ais upload <sources...>` | Nahrát obrázky (URL, lokální cesty nebo `.txt` se seznamem URL), volitelně do kolekce `-c <id>`                  |
| `ais list [-c <id>]`      | Seznam stránek kolekce; bez `-c` jen stránky nezařazené do žádné kolekce                                         |
| `ais show <pageId>`       | Detail stránky (ID kolekce, adresa skenu, transkripce, překlady, kontext, glosář)                                |
| `ais pull [pageIds...]`   | Stáhnout dokumenty do lokálního workspace pro editaci                                                            |
| `ais push [pageIds...]`   | Nahrát lokální změny zpět na server                                                                              |
| `ais diff [pageIds...]`   | Zobrazit soubory změněné lokálně od posledního `pull`/`push` (server se nekontaktuje)                            |
| `ais collections`         | Seznam kolekcí; `create <name>` kolekci založí, `delete <id>` smaže (po potvrzení, `--yes` ho přeskočí)          |
| `ais prompt [--mode]`     | Zobrazit system prompt používaný pro OCR (transcribe+translate, translate, batch)                                |
| `ais submit <pageId>`     | Uložit hotový výsledek rozpoznání (JSON ze souboru `-f` nebo ze stdin) k čekající stránce – nevolá žádné LLM API |

Detailní nápovědu k libovolnému příkazu zobrazíš přes `ais <command> --help`.

## Konfigurace

Konfigurační soubor: `~/.config/ai-sedlacek/config.json`

```json
{
  "server": "https://aisedlacek.com"
}
```

Po `ais login` se do stejného adresáře uloží i API token (`auth.json`, práva jen pro vlastníka).

`ais login` vypíše autorizační adresu do terminálu a zkusí otevřít prohlížeč. Prohlížeč musí
běžet na stejném počítači jako CLI – po přihlášení přesměruje na `http://127.0.0.1:<port>/callback`.
Na vzdáleném stroji bez prohlížeče si port předej tunelem (`ssh -L <port>:127.0.0.1:<port> …`)
a vypsanou adresu otevři u sebe.

Od verze 0.3.0 se token při `ais login` nepředává přes adresu v prohlížeči: prohlížeč
předá na lokální callback jen jednorázový, krátce platný kód a CLI ho vymění za token
přímo u serveru (PKCE, metoda S256). Token se tak neobjeví v historii prohlížeče
a CLI token předaný přes adresu nepřijme.

## Lokální workspace

`ais pull` stahuje dokumenty do `.ais-workspace/` v aktuální složce. V něm můžeš transkripci nebo
překlad upravit ve svém oblíbeném editoru a změny pak vrátit přes `ais push`. `ais diff` ukáže,
které soubory jsi lokálně změnil od posledního `ais pull` (resp. `ais push`) – se serverem se
neporovnává; změnu na serveru odhalí až `ais push` (konflikt).

- Dokument může mít překlady ve více jazycích. `ais pull` uloží do `translation.md` původní
  (nejstarší) překlad, jiný jazyk zvolíš přes `ais pull <pageId> --lang en`. Zvolený jazyk si
  workspace pamatuje a `ais push` ho posílá serveru.
- `ais pull` nepřepíše soubory s neodeslanými lokálními změnami; přepsání vynutíš přes `--force`.
- `ais push` označí změnu jako odeslanou, až když ji server potvrdí. Při chybě skončí nenulovým
  exit kódem a změněné soubory zůstanou k dalšímu pokusu.
- Workspace stažené starší verzí CLI jazyk překladu neznají – pokud má dokument víc překladů,
  zadej ho při odeslání: `ais push <pageId> --lang cs`.

## Rozpoznání bez placeného API (agentní tok)

AI agent může stránku přečíst sám a do aplikace jen uložit hotový výsledek:

```bash
ais prompt                        # system prompt, podle kterého pracovat
ais list -c <collectionId>        # stránky se statusem pending
ais show <pageId>                 # řádek „Obrázek:“ = adresa skenu (<server><imageUrl>)
ais submit <pageId> -f out.json   # uloží výsledek, stránka přejde do stavu done
```

Formát JSON popisuje `ais submit --help` (`transcription` a `translation` jsou povinné).

## Požadavky

- Node.js 22+
- Účet na [aisedlacek.com](https://aisedlacek.com)

## Licence

MIT
