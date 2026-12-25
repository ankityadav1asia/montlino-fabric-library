# MONTLINO – digital fabric library & virtual suit builder

Swatch photographs in, digital product library out: clean fabric images, a searchable catalogue,
collection PDFs and a suit builder that dresses a model in any jacket + trouser combination.
Assessment prototype – not an official MONTLINO website.

| Part | Where |
|---|---|
| Fabric library | `site/index.html` |
| Virtual suit builder | `site/builder.html` |
| AI & automation, tools, running costs | `site/automation.html` |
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
```
