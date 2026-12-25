#!/usr/bin/env python3
"""MONTLINO – swatch photographs → digital fabric library.

    python pipeline/process_swatches.py                 process every new photo in inbox/
    python pipeline/process_swatches.py --rebuild       re-process every archived photo in source/
    python pipeline/process_swatches.py photo.jpg ...   process specific files

For every photograph it
  1. finds the paper label, reads it (OCR) and validates it against catalog/labels.csv,
  2. finds the swatch, straightens it to the grain, removes uneven lighting and the label,
  3. measures the pattern repeat and cuts a seamless tile for the suit builder,
  4. files the fabric under its collection (code prefix) and updates site/data/fabrics.json,
  5. moves the photograph to source/<collection>/ as the permanent archive.

A label that was read automatically, or anything else the pipeline is unsure about (duplicate code,
borderline pattern detection), is written with qa.status = "needs_review" and listed at the end of
the run.  Confirm it by correcting the row in catalog/labels.csv and setting verified to yes.
A verified row whose code already exists replaces the older photograph (kept in source/_superseded/).
"""
from __future__ import annotations
import argparse
import csv
import datetime as dt
import json
import multiprocessing
import os
import re
import shutil
import sys
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import cv2
import numpy as np

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))
import core                    # noqa: E402
import label_reader as lr      # noqa: E402

INBOX, SOURCE, CATALOG, SITE = ROOT / "inbox", ROOT / "source", ROOT / "catalog", ROOT / "site"
DATA = SITE / "data" / "fabrics.json"
WORK_W = 768
READER = "auto"          # label reader: local OCR, with Claude vision as a second opinion when credentials exist
ADDED: dict = {}         # code → date first added, kept across --rebuild
PHOTO_EXT = {".jpg", ".jpeg", ".png", ".webp"}


# ----------------------------------------------------------------------------- catalogue helpers
def load_json(p: Path, default):
    return json.loads(p.read_text(encoding="utf-8")) if p.exists() else default


def load_labels():
    rows = {}
    p = CATALOG / "labels.csv"
    if p.exists():
        with p.open(newline="", encoding="utf-8") as f:
            for r in csv.DictReader(f):
                rows[r["photo"].strip()] = {k: (v or "").strip() for k, v in r.items()}
    return rows


def save_labels(rows: dict):
    cols = ["photo", "code", "name", "composition", "width", "finish", "verified"]
    with (CATALOG / "labels.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=cols, lineterminator="\n")
        w.writeheader()
        for r in rows.values():
            w.writerow({c: r.get(c, "") for c in cols})


def composition_parts(comp: str):
    return [{"pct": int(p), "fibre": f.title()} for p, f in re.findall(r"(\d{1,3})\s*%\s*([A-Za-z]+)", comp or "")]


def pattern_category(name: str, patterned: bool) -> str:
    up = (name or "").upper()
    for key, cat in (("WINDOWPANE", "Windowpane"), ("PLAID", "Plaid"), ("CHECK", "Checks"), ("STRIPE", "Stripe"),
                     ("HERRINGBONE", "Herringbone"), ("HOUNDSTOOTH", "Houndstooth"), ("GLEN", "Glen check")):
        if key in up:
            return cat
    return "Checks" if patterned else "Solid"


def weave_of(name: str, collection: dict) -> str:
    up = (name or "").upper()
    for key, w in (("HOPSACK", "Hopsack"), ("TWILL", "Twill"), ("FLANNEL", "Flannel"), ("BIRDSEYE", "Birdseye")):
        if key in up:
            return w
    return collection.get("default_weave", "")


def colour_family(hex_colour: str) -> str:
    """Coarse colour family of the ground colour – used for the colour filter / search."""
    r, g, b = (int(hex_colour[i:i + 2], 16) for i in (1, 3, 5))
    lab = cv2.cvtColor(np.uint8([[[b, g, r]]]), cv2.COLOR_BGR2LAB)[0, 0].astype(float)
    L, a, bb = lab[0] * 100 / 255, lab[1] - 128, lab[2] - 128
    chroma = (a * a + bb * bb) ** 0.5
    hue = (np.degrees(np.arctan2(bb, a)) + 360) % 360
    if chroma < 9:
        return "Grey" if L < 82 else "White"
    if chroma < 26 and 55 <= hue <= 110 and L > 55:
        return "Beige"
    if hue < 25 or hue >= 335:
        return "Pink" if L > 45 or a > 35 else "Red"
    if hue < 75:
        return "Orange" if L > 35 else "Brown"
    if hue < 110:
        return "Yellow"
    if hue < 185:
        return "Green"
    if hue < 250:
        return "Teal"
    if hue < 335:
        return "Blue"
    return "Other"


def next_free_code(prefix: str, taken: set[str]) -> str:
    n = 1
    while f"{prefix}-{n:02d}" in taken:
        n += 1
    return f"{prefix}-{n:02d}"


# ----------------------------------------------------------------------------- one photograph
def load_photo(path: Path):
    full = cv2.imread(str(path), cv2.IMREAD_COLOR)
    if full is None:
        raise RuntimeError(f"cannot read image {path.name}")
    k = full.shape[1] / WORK_W
    work = cv2.resize(full, (WORK_W, int(round(full.shape[0] / k))), interpolation=cv2.INTER_AREA) if abs(k - 1) > 0.02 else full
    return full, work


def identify(path: Path, db: dict, labels: dict, collections: dict, planned: dict) -> dict:
    """Decide which fabric a photograph shows.  A row marked verified in catalog/labels.csv is taken
    as fact; anything read automatically is published but always flagged for a person to confirm."""
    notes: list[str] = []
    row = labels.get(path.name, {})
    fields = ("code", "name", "composition", "width", "finish")
    verified = row.get("verified", "").lower() in ("yes", "y", "true", "1")
    if verified:
        meta, source = {f: row.get(f, "") for f in fields}, "verified"
    else:
        full, work = load_photo(path)
        box, _ = core.sl.find_label(work)
        ocr = {}
        if box is not None:
            f = full.shape[1] / work.shape[1]
            x, y, w, h = (int(v * f) for v in box)
            m = int(4 * f)
            vocab = lr.SEED_VOCAB + [w_ for q in db["fabrics"] for w_ in q["name"].split()]
            ocr = lr.read_label(full[max(0, y - m):y + h + m, max(0, x - m):x + w + m], vocab, READER, tuple(collections))
        meta = {f: row.get(f) or ocr.get(f) or "" for f in fields}
        source = ocr.get("reader", "none")
        if not meta["code"]:
            notes.append("fabric code could not be read from the label")
        elif not row.get("code") and not ocr.get("code_confident"):
            notes.append(f"fabric code {meta['code']} is a weak reading")
        if not meta["name"] or not (row.get("name") or ocr.get("name_confident")):
            notes.append("fabric name could not be read reliably")
        if not meta["composition"]:
            notes.append("composition could not be read (percentages must total 100)")
        notes.append("label was read automatically – check the row in catalog/labels.csv and set verified to yes")

    taken = {f["code"]: f.get("source_photo") for f in db["fabrics"]}
    taken.update({c: ph for ph, c in planned.items()})
    code, replaces = meta["code"], None
    if code and taken.get(code) not in (None, path.name):
        if verified:
            replaces = taken[code]                 # a person confirmed it is the same fabric: newer photo wins
        else:
            notes.insert(0, f"code {code} already belongs to {taken[code]}: possible misreading or a new photo of the same fabric")
            code = None
    if not code:
        code = next_free_code("NEW", set(taken))
        notes.append(f"temporary code {code} assigned")
    prefix = code.split("-")[0]
    if prefix not in collections:
        collections[prefix] = {"name": prefix, "short": f"{prefix} Collection", "tagline": "", "description": "", "default_weave": ""}
        notes.append(f"new collection '{prefix}' created – add its name in catalog/collections.json")
    planned[path.name] = code
    return dict(meta, code=code, collection=prefix, label_source=source, notes=notes, replaces=replaces)


def make_images(path: Path, ident: dict, settings: dict, override: dict | None) -> dict:
    """All image work for one photograph (runs in a worker process; touches only its own folder)."""
    cv2.setNumThreads(1)
    cv2.setRNGSeed(7)                                       # same photograph → same result, every time
    full, work = load_photo(path)
    a = core.analyse(work, ident["name"], override)
    cb = settings.get("card_balance", {})
    gain = None
    if (cb.get("white_balance", 0) or cb.get("exposure", 0)) and a["card"] is not None and settings.get("reference_card"):
        gain = core.colour_gain(a["card"], np.array(settings["reference_card"], np.float32), cb.get("white_balance", 0), cb.get("exposure", 0))
    r = core.render_fullres(a, full, WORK_W, gain)

    prefix, code = ident["collection"], ident["code"]
    px_per_cm = a["label_px"] * r["scale"] / float(settings["label_width_cm"])
    out_dir = SITE / "fabrics" / prefix / code
    out_dir.mkdir(parents=True, exist_ok=True)
    sw_w, sw_h = settings["swatch_image_px"]
    clean = r["clean"]
    ch, cw = clean.shape[:2]
    tgt = sw_w / sw_h                                       # centre-crop to the catalogue aspect ratio
    if cw / ch > tgt:
        nw = int(round(ch * tgt)); x0 = (cw - nw) // 2; view = clean[:, x0:x0 + nw]
    else:
        nh = int(round(cw / tgt)); y0 = (ch - nh) // 2; view = clean[y0:y0 + nh]
    small = view.shape[1] < sw_w
    swatch = cv2.resize(view, (sw_w, sw_h), interpolation=cv2.INTER_LANCZOS4 if small else cv2.INTER_AREA)
    if view.shape[1] < 0.75 * sw_w:                         # mild unsharp after a real enlargement
        blur = cv2.GaussianBlur(swatch, (0, 0), 1.4)
        swatch = cv2.addWeighted(swatch, 1.45, blur, -0.45, 0)
    thumb = cv2.resize(swatch, tuple(settings["thumb_px"]), interpolation=cv2.INTER_AREA)
    # Tile for the builder: at most 1000 px, resized as an endless cloth (3×3 copies, middle kept) and
    # to multiples of 8 px so that JPEG blocks end exactly on the join - otherwise the join shows.
    tile = r["tile"]
    size_cm = (tile.shape[1] / px_per_cm, tile.shape[0] / px_per_cm)
    f = min(1.0, 1000 / max(tile.shape[:2]))
    tw, th = (max(8, int(round(n * f / 8)) * 8) for n in (tile.shape[1], tile.shape[0]))
    tile = cv2.resize(np.tile(tile, (3, 3, 1)), (3 * tw, 3 * th), interpolation=cv2.INTER_AREA)[th:2 * th, tw:2 * tw]
    source = full if full.shape[1] <= 1100 else cv2.resize(full, (1100, int(full.shape[0] * 1100 / full.shape[1])), interpolation=cv2.INTER_AREA)
    label = cv2.resize(a["label_crop"], None, fx=3, fy=3, interpolation=cv2.INTER_CUBIC)
    for name, img, q in (("swatch", swatch, 88), ("thumb", thumb, 82), ("tile", tile, 90), ("source", source, 82), ("label", label, 86)):
        cv2.imwrite(str(out_dir / f"{name}.jpg"), img, [cv2.IMWRITE_JPEG_QUALITY, q])
    return dict(palette=[c for c, _ in r["palette"]], patterned=a["patterned"], notes=a["notes"], lint=r["lint"],
                rotation=round(a["angle"], 2), score=round(a["period_stats"]["score"], 2),
                repeat_cm=[round(a["px"] * r["scale"] / px_per_cm, 1), round(a["py"] * r["scale"] / px_per_cm, 1)] if a["px"] and a["py"] else None,
                tile={"w_cm": round(size_cm[0], 2), "h_cm": round(size_cm[1], 2),
                      "w_px": int(tile.shape[1]), "h_px": int(tile.shape[0]), "repeats": list(r["repeats"])},
                # where on the photograph the cloth was taken from (fractions of width / height), below the label
                photo_area=[round(v, 4) for v in (a["rect"][0] / work.shape[1], (a["label"][1] + 1.15 * a["label"][3]) / work.shape[0],
                                                  a["rect"][2] / work.shape[1], a["rect"][3] / work.shape[0])],
                photo_px=[int(full.shape[1]), int(full.shape[0])])


def register(path: Path, ident: dict, im: dict, db: dict, labels: dict, collections: dict) -> dict:
    prefix, code, name = ident["collection"], ident["code"], ident["name"] or "Unnamed fabric"
    old = next((f for f in db["fabrics"] if f["code"] == code), {})
    notes = ident["notes"] + im["notes"]
    rel = f"fabrics/{prefix}/{code}"
    entry = {
        "code": code, "collection": prefix, "name": name,
        "composition": ident["composition"], "composition_parts": composition_parts(ident["composition"]),
        "width": ident["width"], "finish": ident["finish"],
        "category": pattern_category(name, im["patterned"]), "weave": weave_of(name, collections[prefix]),
        "colour_family": colour_family(im["palette"][0]), "palette": im["palette"],
        "images": {k: f"{rel}/{k}.jpg" for k in ("swatch", "thumb", "tile", "source", "label")},
        "tile": im["tile"], "pattern_repeat_cm": im["repeat_cm"],
        "source_photo": path.name, "photo_px": im["photo_px"],
        "added": old.get("added") or ADDED.get(code) or dt.date.today().isoformat(),
        "qa": {"status": "needs_review" if notes else "ok", "label_source": ident["label_source"], "notes": notes,
               "rotation_deg": im["rotation"], "pattern_score": im["score"], "lint_removed": im["lint"], "photo_area": im["photo_area"]},
    }
    gone = [f for f in db["fabrics"] if f["code"] != code and f.get("source_photo") == path.name]
    for f in gone:                                          # same photo, corrected code: drop the old folder
        shutil.rmtree(SITE / "fabrics" / f["collection"] / f["code"], ignore_errors=True)
    db["fabrics"] = [f for f in db["fabrics"] if f["code"] != code and f not in gone] + [entry]
    if ident["replaces"]:
        labels.pop(ident["replaces"], None)
        for p in list(SOURCE.rglob(ident["replaces"])) + list(INBOX.glob(ident["replaces"])):
            if "_superseded" not in p.parts:
                dest = SOURCE / "_superseded" / prefix
                dest.mkdir(parents=True, exist_ok=True)
                shutil.move(str(p), str(dest / p.name))
    labels[path.name] = {"photo": path.name, "code": code, "name": name, "composition": entry["composition"],
                         "width": entry["width"], "finish": entry["finish"],
                         "verified": "yes" if ident["label_source"] == "verified" else "no"}
    rep = f"repeat {im['repeat_cm'][0]}×{im['repeat_cm'][1]} cm" if im["repeat_cm"] else "plain"
    print(f"  {path.name:>18} → {code:<8} {name:<32} {entry['category']:<11} {rep:<21} [{'REVIEW' if notes else 'ok'}]"
          + (f"  replaces {ident['replaces']}" if ident["replaces"] else ""))
    for n in notes:
        print(f"{'':>24}· {n}")
    return entry


def edited_labels(db: dict, labels: dict) -> list[Path]:
    """Archived photographs whose row in catalog/labels.csv was edited since they were processed."""
    archive = {p.name: p for p in SOURCE.rglob("*") if p.suffix.lower() in PHOTO_EXT and "_superseded" not in p.parts}
    by_photo = {f.get("source_photo"): f for f in db["fabrics"]}
    out = []
    for name, row in labels.items():
        f = by_photo.get(name)
        if name not in archive:
            continue
        verified = row.get("verified", "").lower() in ("yes", "y", "true", "1")
        if f is None or verified != (f["qa"]["label_source"] == "verified") or any(
                row.get(k, "") != f.get(k, "") for k in ("code", "name", "composition", "width", "finish")):
            out.append(archive[name])
    return sorted(out)


def drop_empty_collections(db: dict, collections: dict):
    """Remove auto-created collections (no description yet) that no fabric uses any more."""
    for c in [c for c in collections if not collections[c].get("description") and not any(f["collection"] == c for f in db["fabrics"])]:
        collections.pop(c)
        shutil.rmtree(SITE / "fabrics" / c, ignore_errors=True)


def natural_key(code: str):
    m = re.match(r"([A-Za-z]+)-?(\d+)?", code)
    return (m.group(1), int(m.group(2) or 0)) if m else (code, 0)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("photos", nargs="*", help="specific photographs (default: everything in inbox/)")
    ap.add_argument("--rebuild", action="store_true", help="re-process every archived photograph in source/")
    ap.add_argument("--keep-inbox", action="store_true", help="do not move processed photographs to source/")
    ap.add_argument("--jobs", type=int, default=min(4, os.cpu_count() or 1), help="photographs processed in parallel")
    ap.add_argument("--remove", metavar="CODE", help="remove a fabric (images, data and label row) from the library")
    ap.add_argument("--reader", choices=["auto", "local", "claude"], default="auto",
                    help="how to read labels that are not in catalog/labels.csv (default: auto)")
    args = ap.parse_args()
    global READER
    READER = args.reader

    settings = load_json(CATALOG / "settings.json", {})
    collections = load_json(CATALOG / "collections.json", {})
    labels = load_labels()
    db = load_json(DATA, {"fabrics": []})
    if args.remove:
        gone = [f for f in db["fabrics"] if f["code"].upper() == args.remove.upper()]
        if not gone:
            sys.exit(f"No fabric with code {args.remove}")
        for f in gone:
            shutil.rmtree(SITE / "fabrics" / f["collection"] / f["code"], ignore_errors=True)
            labels.pop(f.get("source_photo", ""), None)
            print(f"Removed {f['code']} – {f['name']} (its photograph stays archived in source/)")
        db["fabrics"] = [f for f in db["fabrics"] if f not in gone]
        args.photos, photos = [], []
    if args.remove:
        pass
    elif args.rebuild:
        ADDED.update({f["code"]: f.get("added") for f in db["fabrics"]})     # keep the original dates
        db["fabrics"] = []
        photos = sorted(p for p in SOURCE.rglob("*") if p.suffix.lower() in PHOTO_EXT and "_superseded" not in p.parts)
    elif args.photos:
        photos = [Path(p).resolve() for p in args.photos]
    else:
        photos = sorted(p for p in INBOX.iterdir() if p.suffix.lower() in PHOTO_EXT) if INBOX.exists() else []
        photos += edited_labels(db, labels)
    if not photos:
        if not args.remove:
            print("No new photographs in inbox/ and no edited labels – nothing to do.")
    else:
        print(f"Processing {len(photos)} photograph(s)")
    failed, planned, jobs = [], {}, []
    overrides = load_json(CATALOG / "overrides.json", {})
    for p in photos:
        try:
            jobs.append((p, identify(p, db, labels, collections, planned)))
        except Exception as ex:                                  # one bad photo must not stop the batch
            failed.append((p.name, str(ex)))
    workers = max(1, min(args.jobs, len(jobs) or 1))
    # fresh interpreters, not forks: the OCR engine's threads do not survive a fork
    with ProcessPoolExecutor(workers, mp_context=multiprocessing.get_context("spawn")) as pool:
        futures = [(p, i, pool.submit(make_images, p, i, settings, overrides.get(p.name))) for p, i in jobs]
        for p, ident, fut in futures:
            try:
                e = register(p, ident, fut.result(), db, labels, collections)
            except Exception as ex:
                failed.append((p.name, str(ex)))
                print(f"  {p.name:>18} → FAILED: {ex}")
                continue
            filed = SOURCE / e["collection"]
            if (INBOX in p.parents and not args.keep_inbox) or (SOURCE in p.parents and p.parent != filed):
                dest = filed
                dest.mkdir(parents=True, exist_ok=True)
                shutil.move(str(p), str(dest / p.name))

    drop_empty_collections(db, collections)
    db["fabrics"].sort(key=lambda f: natural_key(f["code"]))
    used = sorted({f["collection"] for f in db["fabrics"]})
    db_out = {
        "brand": settings.get("brand", "MONTLINO"),
        "updated": dt.date.today().isoformat(),
        "scale": {"label_width_cm": settings.get("label_width_cm"), "note": "Centimetre values are derived from the label width."},
        "contact": {"whatsapp_number": settings.get("contact", {}).get("whatsapp_number", "")},
        "collections": [dict(id=c, **collections[c], count=sum(f["collection"] == c for f in db["fabrics"]),
                             pdf=f"catalogues/MONTLINO-{c}-Collection.pdf") for c in used],
        "fabrics": db["fabrics"],
    }
    # keep the "updated" date stable when nothing changed, so re-runs produce no diff
    old = load_json(DATA, {})
    if {k: v for k, v in old.items() if k != "updated"} == {k: v for k, v in db_out.items() if k != "updated"}:
        db_out["updated"] = old.get("updated", db_out["updated"])
    DATA.parent.mkdir(parents=True, exist_ok=True)
    DATA.write_text(json.dumps(db_out, indent=1, ensure_ascii=False), encoding="utf-8")
    (CATALOG / "collections.json").write_text(json.dumps(collections, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    save_labels(labels)
    review = [f for f in db["fabrics"] if f["qa"]["status"] != "ok"]
    print(f"\nLibrary: {len(db['fabrics'])} fabrics in {len(used)} collection(s) → {DATA.relative_to(ROOT)}")
    if review:
        print(f"Needs review ({len(review)}): " + ", ".join(f["code"] for f in review))
    if failed:
        print(f"Failed ({len(failed)}): " + "; ".join(f"{n}: {m}" for n, m in failed))
        sys.exit(1)


if __name__ == "__main__":
    main()
