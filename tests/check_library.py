#!/usr/bin/env python3
"""Library checks: data integrity, image files, colour fidelity and tile seams.

    python tests/check_library.py          exit code 1 if anything fails

Colour: the median Lab colour of each digital fabric is compared with the same area of its photograph.
Seams:  the step across the wrap edge of every tile is ranked among all column / row steps inside the
        tile; a visible join would be larger than anything the cloth itself does.
"""
import json
import sys
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
import cv2
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
SITE = ROOT / "site"
sys.path.insert(0, str(ROOT / "pipeline"))
MAX_DE, MAX_SEAM = 3.0, 1.0


def lab_median(px):
    lab = cv2.cvtColor(px.reshape(1, -1, 3).astype(np.uint8), cv2.COLOR_BGR2LAB).reshape(-1, 3).astype(float)
    return np.median(lab * [100 / 255, 1, 1] - [0, 128, 128], 0)


def check(f):
    cv2.setNumThreads(1)
    bad = []
    img = {k: cv2.imread(str(SITE / v)) for k, v in f["images"].items()}
    bad += [f"missing image {k}" for k, v in img.items() if v is None]
    if bad:
        return f["code"], None, None, bad
    photo = next((p for p in (ROOT / "source").rglob(f["source_photo"]) if "_superseded" not in p.parts), None)
    de = None
    if photo is None:
        bad.append("original photograph missing from source/")
    else:
        im = cv2.imread(str(photo))
        im = cv2.GaussianBlur(cv2.resize(im, (768, int(im.shape[0] * 768 / im.shape[1])), interpolation=cv2.INTER_AREA), (0, 0), 2)
        x0, y0, x1, y1 = f["qa"]["photo_area"]
        H, W = im.shape[:2]
        area = im[int(y0 * H):int(y1 * H), int(x0 * W):int(x1 * W)]
        sw = cv2.GaussianBlur(cv2.resize(img["swatch"], (560, 420), interpolation=cv2.INTER_AREA), (0, 0), 2)
        de = float(np.linalg.norm(lab_median(area[::2, ::2]) - lab_median(sw[::2, ::2])))
        if de > MAX_DE:
            bad.append(f"colour differs from the photograph (dE {de:.1f})")
    th, tw = img["tile"].shape[:2]                      # blur as endless cloth: ignores JPEG block noise, keeps real joins
    raw = cv2.GaussianBlur(np.tile(cv2.cvtColor(img["tile"], cv2.COLOR_BGR2GRAY), (3, 3)).astype(np.float32), (0, 0), 1.0)[th:2 * th, tw:2 * tw]
    cols, rows = np.abs(np.diff(raw, axis=1)).mean(0), np.abs(np.diff(raw, axis=0)).mean(1)
    seam = max(np.abs(raw[:, 0] - raw[:, -1]).mean() / cols.max(), np.abs(raw[0] - raw[-1]).mean() / rows.max())
    if seam > MAX_SEAM:
        bad.append(f"visible tile seam ({seam:.2f}x the strongest step in the cloth)")
    if img["tile"].shape[:2] != (f["tile"]["h_px"], f["tile"]["w_px"]):
        bad.append("tile size does not match the data")
    if f["composition"] and sum(p["pct"] for p in f["composition_parts"]) != 100:
        bad.append("composition does not total 100 %")
    for k in ("name", "category", "weave", "collection"):
        if not f.get(k):
            bad.append(f"no {k}")
    if f["category"] != "Solid" and not f["pattern_repeat_cm"]:
        bad.append("patterned fabric without a measured repeat")
    return f["code"], de, float(seam), bad


def main():
    db = json.loads((SITE / "data" / "fabrics.json").read_text())
    fabs, fail = db["fabrics"], []
    codes = [f["code"] for f in fabs]
    if len(set(codes)) != len(codes):
        fail.append("duplicate fabric codes")
    if {f["collection"] for f in fabs} != {c["id"] for c in db["collections"]}:
        fail.append("collections and fabrics disagree")
    for c in db["collections"]:
        if c["count"] != sum(f["collection"] == c["id"] for f in fabs):
            fail.append(f"wrong count for {c['id']}")
        if not (SITE / c["pdf"]).exists():
            fail.append(f"PDF missing for {c['id']}")
    with ProcessPoolExecutor(2) as ex:
        res = list(ex.map(check, fabs))
    for code, de, seam, bad in res:
        print(f"{code}  colour dE {de if de is None else round(de, 1)}  seam {seam and round(seam, 2)}  {'; '.join(bad) or 'ok'}")
        fail += [f"{code}: {b}" for b in bad]
    des = [r[1] for r in res if r[1] is not None]
    print(f"\n{len(fabs)} fabrics" + (f", colour dE median {np.median(des):.1f}, worst {max(des):.1f}" if des else ", colour not checked: no original photographs in source/"))
    print("FAILED:\n  " + "\n  ".join(fail) if fail else "All library checks passed.")
    sys.exit(bool(fail))


if __name__ == "__main__":
    main()
