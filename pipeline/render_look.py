#!/usr/bin/env python3
"""Server-side twin of the browser suit builder.

    python pipeline/render_look.py --jacket WLS-12 --trousers WLS-03 --out look.jpg
    python pipeline/render_look.py --jacket WLS-12 --trousers WLS-03 --style tie=burgundy --style buttons=1
    python pipeline/render_look.py --lookbook WLS        # styled combinations for the PDF catalogue

Reads the same model pack and fabric tiles as the web page, so a look rendered here (for the PDF
lookbook, a WhatsApp reply or an e-mail) is pixel-identical to what the customer saw on screen.
"""
from __future__ import annotations
import argparse
import json
from pathlib import Path
import cv2
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
SITE = ROOT / "site"


class Model:
    """One model pack, dressed on demand.  `style` picks options from the pack's own "overlays" and "variants"
    (for example {"tie": "burgundy", "lapel": "peak"}); anything not named uses the pack's default."""

    def __init__(self, style: dict | None = None):
        self.meta = json.loads((SITE / "model" / "model.json").read_text())
        style = dict(style or {})
        m = SITE / "model"
        self.overlays = []
        for kind in ("overlays", "variants"):
            for key, group in (self.meta.get(kind) or {}).items():
                want = str(style.pop(key, group["default"]))
                opt = next((o for o in group["options"] if str(o["id"]) == want), None)
                if opt is None:
                    raise SystemExit(f"{key}: no option {want!r}, choose from {', '.join(str(o['id']) for o in group['options'])}")
                if kind == "variants":
                    m = SITE / opt["dir"]
                elif opt.get("src"):                      # an option without a picture means "none"
                    self.overlays.append(cv2.imread(str(SITE / opt["src"]), cv2.IMREAD_UNCHANGED).astype(np.float32))
        if style:
            raise SystemExit(f"this model pack has no style option called {', '.join(style)}")
        self.base = cv2.imread(str(m / "base.jpg")).astype(np.float32)
        maps = cv2.imread(str(m / "maps.png")).astype(np.float32)           # BGR
        self.cov = {"jacket": maps[..., 2:3] / 255.0, "trousers": maps[..., 1:2] / 255.0}
        self.light = maps[..., 0:1] / float(self.meta["light_neutral"])
        self.uv = []
        for n in ("uv_u.png", "uv_v.png"):
            im = cv2.imread(str(m / n)).astype(np.float32)
            cm = (im[..., 2] * 256 + im[..., 1]) / self.meta["uv_scale"] - self.meta["uv_offset_cm"]
            self.uv.append(cm * self.meta["px_per_cm"] + 4096 * 8)

    def render(self, db: dict, jacket: str, trousers: str) -> np.ndarray:
        out = self.base.copy()
        ppc = self.meta["px_per_cm"]
        for part, code in (("trousers", trousers), ("jacket", jacket)):
            f = next(x for x in db["fabrics"] if x["code"] == code)
            tile = cv2.imread(str(SITE / f["images"]["tile"]))
            tw, th = max(8, round(f["tile"]["w_cm"] * ppc)), max(8, round(f["tile"]["h_cm"] * ppc))
            big = np.tile(tile, (3, 3, 1))
            small = cv2.resize(big, (tw * 3, th * 3), interpolation=cv2.INTER_AREA)[th:2 * th, tw:2 * tw].astype(np.float32)
            x, y = self.uv[0] % tw, self.uv[1] % th
            x0, y0 = np.floor(x).astype(int), np.floor(y).astype(int)
            fx, fy = (x - x0)[..., None], (y - y0)[..., None]
            x1, y1 = (x0 + 1) % tw, (y0 + 1) % th
            cloth = (small[y0, x0] * (1 - fx) * (1 - fy) + small[y0, x1] * fx * (1 - fy)
                     + small[y1, x0] * (1 - fx) * fy + small[y1, x1] * fx * fy)
            a = self.cov[part]
            out = out * (1 - a) + cloth * self.light * a
        out = np.clip(out, 0, 255)
        for o in self.overlays:                           # tie, pocket square, buttons … lie on top of the cloth
            a = o[..., 3:4] / 255.0
            out = out * (1 - a) + o[..., :3] * a
        return np.clip(out, 0, 255).astype(np.uint8)


def pick_looks(db: dict, collection: str, n: int = 4):
    """Rule-based pairings a tailor would suggest: patterned jacket + plain trousers, tonal or neutral."""
    fabs = [f for f in db["fabrics"] if f["collection"] == collection]
    plains = [f for f in fabs if f["category"] == "Solid"]
    jackets = [f for f in fabs if f["category"] != "Solid"] or fabs
    neutral = [f for f in plains if f["colour_family"] in ("Grey", "Beige")] or plains or fabs
    looks, used_t = [], set()
    step = max(1, len(jackets) // n)
    for j in jackets[::step][:n]:
        tonal = [p for p in plains if p["colour_family"] == j["colour_family"] and p["code"] not in used_t]
        pool = [p for p in neutral if p["code"] not in used_t] or neutral
        t = (pool if len(looks) % 2 == 0 else (tonal or pool))[0]
        used_t.add(t["code"])
        looks.append((j["code"], t["code"]))
    return looks


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--jacket"); ap.add_argument("--trousers"); ap.add_argument("--out", default="look.jpg")
    ap.add_argument("--lookbook", help="collection id – render styled looks for its PDF")
    ap.add_argument("--style", action="append", default=[], metavar="KEY=OPTION", help="style option of the model pack, e.g. tie=burgundy (repeatable)")
    a = ap.parse_args()
    db = json.loads((SITE / "data" / "fabrics.json").read_text())
    model = Model(dict(s.split("=", 1) for s in a.style))
    if a.lookbook:
        d = SITE / "catalogues" / "looks"
        d.mkdir(parents=True, exist_ok=True)
        looks = pick_looks(db, a.lookbook)
        for i, (j, t) in enumerate(looks, 1):
            img = model.render(db, j, t)
            cv2.imwrite(str(d / f"{a.lookbook}-look-{i}.jpg"), cv2.resize(img, (800, 1200), interpolation=cv2.INTER_AREA), [cv2.IMWRITE_JPEG_QUALITY, 88])
        (d / f"{a.lookbook}-looks.json").write_text(json.dumps([{"jacket": j, "trousers": t, "image": f"looks/{a.lookbook}-look-{i}.jpg"} for i, (j, t) in enumerate(looks, 1)], indent=1))
        print("lookbook:", looks)
    else:
        cv2.imwrite(a.out, model.render(db, a.jacket, a.trousers), [cv2.IMWRITE_JPEG_QUALITY, 92])
        print("wrote", a.out)


if __name__ == "__main__":
    main()
