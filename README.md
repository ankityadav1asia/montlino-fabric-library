# MONTLINO – digital fabric library & virtual suit builder

Swatch photographs in, digital product library out: clean fabric images, a searchable catalogue,
collection PDFs and a suit builder that dresses a model in any jacket + trouser combination.
Assessment prototype – not an official MONTLINO website.

| Part | Where |
|---|---|
| Fabric library | `site/index.html` |
| Virtual suit builder | `site/builder.html` |
| AI & automation, tools, running costs | `site/automation.html` |
| Order desk: WhatsApp order to final invoice | `site/orders/index.html`, rules in `site/orders/how.html` |
| Order desk video | `site/orders/demo.mp4`, recorded with `node orders/tests/record_demo.cjs` |
| Collection PDF | `site/catalogues/MONTLINO-WLS-Collection.pdf` |
| Screen recording | `site/demo.mp4` |
| Library data (one file, used by everything) | `site/data/fabrics.json` |

## View it

Double-click `start-windows.bat` (Windows) or `start-mac.command` (Mac), or run:

```bash
python3 -m http.server 8080 --directory site      # then open http://localhost:8080
```

The site is static: any web host works. Opening the files directly (file://) does not, because browsers block data loading there.

## Add fabrics

1. Photograph the swatch flat, whole, with its label visible.
2. Put the photo in `inbox/` and run `bash pipeline/build_all.sh` (or push to `main`: `.github/workflows/publish.yml` runs the same script).
3. Check the new row in `catalog/labels.csv`, correct it if needed, set `verified` to `yes`, run again.

A photo of a fabric that already exists replaces the old one once its row is verified; the old photo moves to `source/_superseded/`.
Remove a fabric: `python3 pipeline/process_swatches.py --remove WLS-12`. Re-process everything: `--rebuild`.

## Order desk

WhatsApp order → stock check in a Google Sheet → proforma invoice → payment reference to Accounts and Cutting → final invoice.
Open `orders/` on the site: it runs in the browser with invented customers, rates and stock, and sends nothing.

| Part | Where |
|---|---|
| Rules: reading orders, stock, PI, payment, retries | `site/orders/engine/` (the same files run in the browser and on the server) |
| Server for live use (Node 20.12 or newer, no packages) | `orders/server.mjs`, `orders/connect.mjs` |
| Google Sheet: test workbook and script | `orders/google-sheet/montlino-stock-sheet.xlsx`, `Code.gs` |
| Settings to copy and fill in | `orders/.env.example` → `.env`, `orders/config.example.json` → `config.json` |

Run the server version on this computer: `start-order-desk-windows.bat`, `start-order-desk-mac.command`, or `npm run orders`.
Going live step by step: `site/orders/how.html`. Never upload `.env`, `config.json` or `orders/data/`; `.gitignore` leaves them out of git, but not out of an upload by hand.

## Settings to complete (`catalog/`)

* `settings.json` → `label_width_cm`: **estimated at 4.0 cm** from the photographs (a finger next to the label), not measured. Measure one label, correct it and run `--rebuild`; all pattern repeats and the scale on the model follow from it.
* `settings.json` → `contact.whatsapp_number`: empty. Until it is set, WhatsApp buttons open the contact picker.
* `collections.json`: the collection name and text for WLS are a working title written from the labels.
* `overrides.json`: optional manual crop for a difficult photo.

## Set-up and checks

```bash
pip install -r pipeline/requirements.txt && npm install && npx playwright install chromium
python3 tests/check_library.py        # data, colour against the photographs, tile seams
node tests/e2e.cjs                    # library and builder in a real browser, desktop and phone
npm run test:orders                   # order desk: rules, server, Google Sheet script
node orders/tests/browser.cjs         # order desk in a real browser, every situation
```
