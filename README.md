# CardStudio

A small, local flashcard studio for turning word lists into beautifully typeset,
printable study cards. Definitions come from real dictionary sources — never a
language model — with near and opposite words for context.

CardStudio runs as a tiny Python web app and keeps your decks in the browser. It
has **no pip dependencies** and does not need Node.

---

## Run it

**Easiest:** double-click **Start CardStudio.command** in Finder. A Terminal
window will open and the app will launch in your browser.

Or from Terminal:

```bash
cd path/to/CardStudio
python3 app.py
```

The app opens at <http://127.0.0.1:8765/>. If that port is busy it picks the next
free one.

Requirements:

- Python 3.9 or newer
- A modern browser
- An internet connection for new dictionary lookups (already-cached words work
  without a connection)

Useful flags:

```bash
python3 app.py --port 9000       # choose a starting port
python3 app.py --no-open         # don't open a browser automatically
python3 app.py --host 0.0.0.0    # only if you intentionally want LAN access
```

---

## The workflow

1. **Paste a word list** into Quick make — one word per line, or comma-separated.
   Numbered and bulleted lists are okay.
2. **Make flashcards.** Every word is looked up in parallel and becomes a card
   with a definition, part of speech, pronunciation, near words, and
   opposites.
3. **Review and refine.** Open any card to edit the definition, choose a different
   dictionary sense, fix a word, or make the card your own.
4. **Print.** Cards are two-sided by default: the front carries the large
   headword, and the back carries the definition, near words, and opposites. The
   Print studio formats 4-up, 6-up, or 8-up sheets (plus an optional single-sided
   fold-over mode). Use the browser’s print dialog to save a PDF.

### Quantity helpers

- Add many words at once; duplicate words are skipped.
- **To define** filter + **Retry missing** for lookups that need another try.
- Import a CSV or a CardStudio JSON file.
- Export a deck as CSV or JSON for backup or further processing, or back up all
  decks at once with **Export → Back up all decks**.
- Download a standalone printable HTML file that opens and prints without the
  app running.
- Lookups are cached locally on the server, so repeated batches are fast.

---

## Dictionary sources

**Free / no account (default)**

- Definitions: [Wiktionary](https://en.wiktionary.org/) via
  [FreeDictionaryAPI.com](https://freedictionaryapi.com/), with
  [dictionaryapi.dev](https://dictionaryapi.dev/) as a fallback.
- Near and opposite words use [Datamuse](https://www.datamuse.com/api/). The
  optional Merriam-Webster Collegiate Thesaurus key adds Merriam-Webster near
  and opposite words.
- Wiktionary content is licensed under
  [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). Source credits
  appear in the app, on the printed cards (optional), and in the page footer of
  every printed sheet.

**Merriam-Webster (optional)**

Merriam-Webster uses two separate free API keys:

| Key | What it powers | Required? |
| --- | --- | --- |
| **Collegiate Dictionary** | Definitions, parts of speech, pronunciation | Required for Merriam-Webster mode |
| **Collegiate Thesaurus** | Near and opposite words | Optional; Datamuse fills these otherwise |

1. Create free keys at <https://dictionaryapi.com/register/index>. Choose the
   **Collegiate Dictionary** and **Collegiate Thesaurus** references.
2. Open **Dictionary** in the app. Paste each key into its matching field.
3. Click **Test keys** to check the connections without saving, then **Save
   settings**.
4. Choose **Merriam-Webster** as the source, or leave the source on **Auto** to
   prefer Merriam-Webster whenever a Dictionary key is connected.

You can also supply keys through the environment without saving them in the app:

```bash
MW_API_KEY="dictionary-key" \
MW_THESAURUS_API_KEY="thesaurus-key" \
python3 app.py
```

The environment variables take precedence over keys saved in the app. Saved keys
live in `data/settings.json` with owner-only permissions (`chmod 600`) and are
sent only to Merriam-Webster. Changing keys through Settings clears the lookup
cache automatically so the new sources take effect on new lookups. Existing
cards keep their current text; reopen a card and click **Fetch** to refresh it.

> **Auto** means: use Merriam-Webster if a Dictionary key is connected, otherwise
> use the free Wiktionary source. A Thesaurus-only setup cannot supply
> definitions, so the Dictionary key is required for Merriam-Webster mode.

> **No API keys are included in this repository.** The `data/` folder is ignored
> by Git, and keys are never written into source files, decks, exports, or
> printed cards.

### Privacy

Only the individual words you look up are sent to the selected dictionary API
and to Datamuse. Your decks, edits, and card content stay in this browser; the
server keeps only a local 30-day lookup cache. If you connect Merriam-Webster,
both keys are stored on this computer and sent only to Merriam-Webster. The
settings API returns only masked last-four hints, never the full keys.

---

## Printing

### Two-sided cards (default)

- **Front:** the headword, pronunciation, and part of speech.
- **Back:** the definition, near words, opposites, optional example, and an
  optional source credit.
- Each physical sheet prints a front page and a matching back page. Pages
  alternate **front, back, front, back**.
- In the print dialog:
  - Margins: **None**
  - Scale: **100%**
  - Headers and footers: **Off**
  - Two-sided: **Flip on long edge** (unless you change *Duplex alignment* in
    the app to short edge)
- No duplex printer? Print with **odd pages only**, put the sheets back in, then
  print **even pages only**. The app mirrors the backs so they line up.
- Choose 4 cards per page for roomy definitions, 6 for a balance, or 8 for
  compact cards. Long definitions are automatically shrunk to fit; the print
  panel warns you if a card is still too dense.
- Use **Text size** in the Print studio to scale the lettering on card fronts
  and backs from 85% to 130%.

### Fold-over cards (single-sided)

- Each card is printed as a front panel and a back panel side by side.
- Print single-sided, cut around the outer dashed border, then fold along the
  dotted center line with the printed side facing out.
- Two or four cards per page. No duplex alignment needed.
- A little glue along the open edge is optional but makes sturdier cards.

### Save as PDF

Use **Print / Save PDF** in the Print studio, then choose **Save as PDF** in the
browser’s print dialog. The print stylesheet sets the exact paper dimensions and
zero page margins.

You can also use **Export → Download printable HTML** to get a self-contained
printable file. That file includes its own fitting and print CSS and can be
opened later without CardStudio.

---

## Import / export format

CSV imports accept these column names, in any order and with flexible spelling
(`word`, `term`, `front`, etc.):

```csv
term,pronunciation,part_of_speech,definition,example,synonyms,antonyms,source
serendipity,/ˌserənˈdɪpəti/,noun,"A fortunate discovery made by chance.",,chance; luck,,Wiktionary
```

Synonyms and antonyms can be separated with semicolons, pipes, or commas. If
there is no header row, the first column is treated as the term.

JSON exports contain the full card model — including alternate senses, source
attribution, and card order — and can be imported again.

---

## Files and local data

```
CardStudio/
├── Start CardStudio.command # double-click launcher (macOS)
├── app.py                  # dependency-free Python server + dictionary proxy
├── static/
│   ├── index.html
│   ├── styles.css          # app UI + print stylesheet
│   ├── app.js              # deck UI, import/export, print engine
│   └── favicon.svg
├── tests/
│   └── test_mw_integration.py  # offline Merriam-Webster contract tests
├── data/                   # created automatically; ignored by Git
│   ├── lookups.sqlite3     # 30-day dictionary cache
│   └── settings.json       # optional saved Merriam-Webster keys
├── .gitignore
├── LICENSE
└── README.md
```

Your decks live in the browser’s `localStorage`. Existing decks from the earlier
“Cardstock” build are migrated automatically to the CardStudio storage key. If
you clear site data or change browsers, decks will not follow you — export a JSON
backup for anything important. The server cache is safe to clear from **Dictionary → Local lookup
cache**.

`data/`, Python bytecode, virtual environments, `.env` files, and macOS metadata
are ignored by Git. No API key is present in any tracked source file.

> If you upload through GitHub’s web interface instead of `git`, do **not** select
> the local `data/` folder. It contains the server cache and, once you use the
> app, your saved API keys. The `.gitignore` file only protects you when changes
> are committed through Git.

### Tests

```bash
python3 -m unittest discover -s tests -v
```

The tests use documented Merriam-Webster Dictionary and Thesaurus response
shapes, so they run offline. Live key checks are provided by **Dictionary → Test
keys** in the running app.

---

## Troubleshooting

- **A word has no definition.** Some words (or misspellings) are genuinely absent
  from the dictionary. The card is still created in the *To define* state; open
  it and either fix the spelling and fetch again, choose a suggested word, or
  write your own definition.
- **“The dictionary service could not be reached.”** Check the internet
  connection and whether the Python process is still running.
- **Merriam-Webster key rejected.** Click **Test keys** in **Dictionary** to see
  which key failed, replace it, and save again. Dictionary definitions require a
  Collegiate Dictionary key; the Thesaurus key is optional. Environment keys are
  managed outside the app.
- **Rate limit.** The free dictionary allows 1,000 lookups per hour per IP. Cached
  words do not count. Wait, use a smaller batch, or connect a Merriam-Webster
  key.
- **Print layout is shifted.** Set margins to *None*, scale to *100%*, and make
  sure the duplex alignment option matches the printer’s “flip on long/short
  edge” setting.
- **Port already in use.** CardStudio tries the next 20 ports automatically, or
  pass `--port`.

---

## Credits

- Dictionary content: Wiktionary via FreeDictionaryAPI.com (CC BY-SA 4.0), with
  dictionaryapi.dev as a fallback.
- Near/opposite word enrichment: Datamuse and the optional Merriam-Webster
  Collegiate Thesaurus.
- Optional definitions: Merriam-Webster Collegiate Dictionary API.
- UI and print design: CardStudio.
