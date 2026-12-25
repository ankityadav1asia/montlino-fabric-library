#!/usr/bin/env python3
"""Builds the suit-builder "model pack" – a front-view male model whose jacket and trousers can be
re-clothed in any fabric tile, instantly, in the browser.

The pack is what commercial configurators call a render-pass set:

    site/model/base.jpg     the finished picture with neutral grey cloth (first paint / fallback)
    site/model/maps.png     R = jacket coverage, G = trouser coverage, B = light (128 = neutral)
    site/model/uv_u.png     where on the bolt of cloth each pixel looks (cm, 16-bit in R,G) – across
    site/model/uv_v.png     … and along the grain.  Every panel (sleeve, lapel, leg …) has its own
                            grain direction, limbs are wrapped as cylinders, folds displace the cloth.
    site/model/model.json   sizes and scale (pixels per cm)

The browser then only has to do:  pixel = base·(1-coverage) + cloth(u, v)·light·coverage.
Swap this pack for a photographed model (same five files) and the builder keeps working.
"""
from __future__ import annotations
import json
import re
from pathlib import Path
import cv2
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "site" / "model"
W, H, CX = 1200, 1800, 600
PX_PER_CM = 9.0            # 185 cm model ≈ 1665 px tall
SS = 3                     # supersampling for anti-aliased masks


# ----------------------------------------------------------------------------- tiny path toolkit
def path(d: str, n: int = 24) -> np.ndarray:
    """SVG-like absolute path (M L C Q Z) → polygon points."""
    toks = re.findall(r"[MLCQZ]|-?\d+\.?\d*", d)
    pts, i, cur = [], 0, None
    while i < len(toks):
        c = toks[i]; i += 1
        if c in "ML":
            cur = np.array([float(toks[i]), float(toks[i + 1])]); i += 2
            pts.append(cur)
        elif c == "C":
            p1, p2, p3 = (np.array([float(toks[i + k]), float(toks[i + k + 1])]) for k in (0, 2, 4)); i += 6
            for t in np.linspace(0, 1, n + 1)[1:]:
                pts.append((1 - t) ** 3 * cur + 3 * (1 - t) ** 2 * t * p1 + 3 * (1 - t) * t * t * p2 + t ** 3 * p3)
            cur = p3
        elif c == "Q":
            p1, p2 = (np.array([float(toks[i + k]), float(toks[i + k + 1])]) for k in (0, 2)); i += 4
            for t in np.linspace(0, 1, n + 1)[1:]:
                pts.append((1 - t) ** 2 * cur + 2 * (1 - t) * t * p1 + t * t * p2)
            cur = p2
    return np.array(pts, np.float32)


def mirror(p: np.ndarray) -> np.ndarray:
    q = p.copy(); q[:, 0] = 2 * CX - q[:, 0]
    return q[::-1].copy()


def raster(poly: np.ndarray) -> np.ndarray:
    big = np.zeros((H * SS, W * SS), np.uint8)
    cv2.fillPoly(big, [np.round(poly * SS).astype(np.int32)], 255)
    return cv2.resize(big, (W, H), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0


def stroke(polys, width: float, blur: float = 0.0, closed=False) -> np.ndarray:
    big = np.zeros((H * SS, W * SS), np.uint8)
    for p in polys:
        cv2.polylines(big, [np.round(p * SS).astype(np.int32)], closed, 255, max(1, int(round(width * SS))), cv2.LINE_AA)
    img = cv2.resize(big, (W, H), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
    return cv2.GaussianBlur(img, (0, 0), blur) if blur > 0 else img


def inflate(mask: np.ndarray, radius: float) -> np.ndarray:
    """Pillow-like height from a mask: circular profile over `radius` px from the edge."""
    d = cv2.distanceTransform((mask > 0.5).astype(np.uint8), cv2.DIST_L2, 5)
    t = np.clip(d / radius, 0, 1)
    return radius * np.sqrt(np.clip(1 - (1 - t) ** 2, 0, 1))


# ----------------------------------------------------------------------------- the drawing
# All shapes are drawn for the viewer-right half and mirrored.  Units: pixels.
P = {}
P["head"] = path("M600,68 C652,68 682,108 682,162 C682,204 670,238 642,260 C627,271 613,276 600,276 "
                 "C587,276 573,271 558,260 C530,238 518,204 518,162 C518,108 548,68 600,68 Z")
P["ear"] = path("M680,150 C694,146 700,160 697,178 C695,194 688,204 679,202 Z")
P["hair"] = path("M510,196 C492,100 540,36 602,36 C666,36 708,100 690,196 C692,166 686,140 668,126 "
                 "C644,110 614,122 584,114 C558,108 536,120 524,144 C516,160 512,178 510,196 Z")
P["neck"] = path("M556,236 L644,236 L650,330 L550,330 Z")
P["shirt"] = path("M548,300 L652,300 L668,330 L612,720 L588,720 L532,330 Z")
P["collar"] = path("M600,330 L644,292 C650,300 654,312 650,326 L630,378 L604,346 Z")
P["tie_knot"] = path("M582,334 L618,334 L611,366 L589,366 Z")
P["tie"] = path("M589,366 L611,366 L626,690 L600,722 L574,690 Z")
# jacket ----------------------------------------------------------------------------------------
P["body"] = path("M646,306 L806,348 C806,420 796,470 782,520 C764,600 750,650 748,700 C748,780 764,860 768,930 "
                 "L764,992 C738,1004 712,1008 690,1004 C664,996 646,960 632,900 C622,850 612,810 609,790 L607,700 Z")
P["sleeve"] = path("M792,344 C820,346 840,366 846,404 C856,480 862,560 866,640 C872,740 872,860 866,968 "
                   "L804,980 C804,880 798,790 792,720 C788,650 782,570 776,508 C774,460 780,400 792,344 Z")
P["lapel"] = path("M607,700 C628,620 656,540 700,468 L728,424 L686,410 L654,338 C640,440 620,580 607,700 Z")
P["jcollar"] = path("M632,296 C640,290 650,292 656,300 L712,388 L686,410 L654,338 L644,318 Z")
P["body_under"] = path("M646,306 L806,348 C806,420 796,470 782,520 C764,600 750,650 748,700 C748,780 764,860 768,930 "
                       "L764,992 C738,1004 712,1008 690,1004 C664,996 646,960 632,900 C622,850 600,810 594,790 L594,700 Z")
P["body_top"] = path("M646,306 L806,348 C806,420 796,470 782,520 C764,600 750,650 748,700 C748,780 764,860 768,930 "
                     "L764,992 C738,1004 712,1008 690,1004 C662,996 640,960 624,900 C612,850 602,810 598,790 L598,700 Z")
P["flap"] = path("M668,806 L764,796 L768,830 C736,838 700,842 670,842 Z")
P["welt"] = path("M672,516 L752,506 L754,522 L674,532 Z")
P["cuff_shirt"] = path("M804,978 L866,966 L866,980 L804,992 Z")
P["hand"] = path("M808,988 L864,978 C872,1004 874,1034 869,1058 C865,1078 855,1090 842,1090 C831,1090 824,1082 820,1070 "
                 "C814,1052 810,1024 808,988 Z")
P["thumb"] = path("M810,996 C801,1012 799,1034 806,1052 C812,1060 819,1056 819,1044 L817,1000 Z")
# trousers ----------------------------------------------------------------------------------------
P["leg"] = path("M600,760 L748,760 C758,820 768,900 768,990 C766,1100 758,1200 750,1290 C744,1400 742,1540 742,1668 "
                "C712,1676 670,1676 638,1668 C636,1540 630,1400 622,1290 C616,1180 606,1080 600,1010 Z")
P["shoe"] = path("M636,1658 C668,1668 712,1668 744,1658 C756,1688 764,1716 760,1738 C754,1752 736,1757 710,1757 "
                 "C678,1757 652,1752 644,1740 C636,1722 633,1690 636,1658 Z")

BUTTONS = [(608, 706), (608, 792)]

# name, polygon, layer, garment, grain rotation (deg), volume radius
ORDER = [
    ("shoe_r", P["shoe"], "shoe", None, 0, 26), ("shoe_l", mirror(P["shoe"]), "shoe", None, 0, 26),
    ("leg_r", P["leg"], "cloth", "trousers", -1.2, 70), ("leg_l", mirror(P["leg"]), "cloth", "trousers", 1.2, 70),
    ("neck", P["neck"], "skin", None, 0, 40),
    ("ear_r", P["ear"], "skin", None, 0, 8), ("ear_l", mirror(P["ear"]), "skin", None, 0, 8),
    ("head", P["head"], "skin", None, 0, 82),
    ("hair", P["hair"], "hair", None, 0, 30),
    ("shirt", np.vstack([P["shirt"]]), "shirt", None, 0, 60),
    ("tie", P["tie"], "tie", None, 0, 14), ("tie_knot", P["tie_knot"], "tie", None, 0, 12),
    ("collar_r", P["collar"], "shirt", None, 0, 8), ("collar_l", mirror(P["collar"]), "shirt", None, 0, 8),
    ("thumb_r", P["thumb"], "skin", None, 0, 8), ("thumb_l", mirror(P["thumb"]), "skin", None, 0, 8),
    ("hand_r", P["hand"], "skin", None, 0, 22), ("hand_l", mirror(P["hand"]), "skin", None, 0, 22),
    ("cuff_r", P["cuff_shirt"], "shirt", None, 0, 4), ("cuff_l", mirror(P["cuff_shirt"]), "shirt", None, 0, 4),
    ("body_l", mirror(P["body_under"]), "cloth", "jacket", 0, 0), ("body_r", P["body_top"], "cloth", "jacket", 0, 0),
    ("sleeve_r", P["sleeve"], "cloth", "jacket", -4.5, 42), ("sleeve_l", mirror(P["sleeve"]), "cloth", "jacket", 4.5, 42),
    ("flap_r", P["flap"], "cloth", "jacket", 0, 0), ("flap_l", mirror(P["flap"]), "cloth", "jacket", 0, 0),
    ("welt", P["welt"], "cloth", "jacket", 0, 0),
    ("jcollar_r", P["jcollar"], "cloth", "jacket", -58, 0), ("jcollar_l", mirror(P["jcollar"]), "cloth", "jacket", 58, 0),
    ("lapel_r", P["lapel"], "cloth", "jacket", 21, 0), ("lapel_l", mirror(P["lapel"]), "cloth", "jacket", -21, 0),
]
COLOURS = {"skin": (0.74, 0.56, 0.44), "hair": (0.13, 0.10, 0.09), "shirt": (0.95, 0.95, 0.94), "tie": (0.16, 0.17, 0.22),
           "shoe": (0.20, 0.12, 0.08), "cloth": (0.56, 0.56, 0.57)}
# how strongly a panel throws a contact shadow on what lies beneath it
SHADOW = {"lapel": 0.34, "jcollar": 0.30, "sleeve": 0.30, "body": 0.36, "flap": 0.26, "welt": 0.16, "collar": 0.22,
          "tie": 0.22, "hand": 0.0, "cuff": 0.2, "hair": 0.25, "head": 0.30, "leg": 0.0, "shoe": 0.0, "shirt": 0.0,
          "neck": 0.0, "ear": 0.0, "thumb": 0.0}


def fold_field() -> np.ndarray:
    """Creases as a signed height field (positive = ridge, negative = valley)."""
    f = np.zeros((H, W), np.float32)
    def add(pts, width, amp, blur):
        nonlocal f
        both = [np.array(pts, np.float32), mirror(np.array(pts, np.float32))]
        f += amp * stroke(both, width, blur)
    # trouser front crease (pressed ridge) and soft breaks at knee / shoe
    add([(688, 1010), (690, 1290), (690, 1662)], 3, 5.0, 2.2)
    add([(634, 1262), (690, 1278), (744, 1256)], 9, -3.2, 9)
    add([(640, 1310), (700, 1330), (748, 1316)], 7, -2.0, 8)
    add([(642, 1596), (690, 1616), (742, 1600)], 8, -3.6, 7)
    add([(644, 1636), (692, 1650), (742, 1640)], 6, -2.6, 6)
    add([(612, 1016), (660, 1050), (700, 1110)], 10, -2.6, 11)     # crotch whiskers
    add([(606, 1060), (640, 1100), (664, 1170)], 9, -1.8, 10)
    # sleeve: elbow gathers
    add([(784, 640), (826, 666), (864, 650)], 8, -3.0, 8)
    add([(788, 690), (830, 710), (868, 700)], 7, -2.4, 7)
    add([(802, 930), (836, 940), (866, 930)], 6, -1.6, 6)
    # jacket: pull lines radiating from the fastened button, waist suppression
    add([(612, 706), (676, 690), (740, 662)], 10, -2.2, 12)
    add([(614, 716), (676, 740), (744, 770)], 10, -1.8, 12)
    add([(704, 548), (708, 660), (706, 790)], 3, -1.4, 3)           # front dart
    return f


def finger_lines():
    one = [np.array(pts, np.float32) for pts in ([(832, 1046), (834, 1086)], [(845, 1044), (846, 1089)], [(857, 1042), (857, 1084)])]
    return stroke(one + [mirror(q) for q in one], 1.6, 0.8)


def build():
    OUT.mkdir(parents=True, exist_ok=True)
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
    # ---- backdrop -----------------------------------------------------------------------
    r = np.sqrt(((xx - CX) / 760) ** 2 + ((yy - 760) / 1150) ** 2)
    bg = np.clip(0.925 - 0.10 * r ** 2.2, 0, 1)
    base = np.stack([bg * 0.985, bg * 0.975, bg * 0.955], -1)          # warm studio grey (RGB)
    floor = np.exp(-(((xx - CX) / 330) ** 2 + ((yy - 1752) / 26) ** 2))
    base *= (1 - 0.42 * floor)[..., None]

    height = np.zeros((H, W), np.float32)            # for lighting + fold displacement
    light = np.ones((H, W), np.float32)              # multiplicative light
    cov = {"jacket": np.zeros((H, W), np.float32), "trousers": np.zeros((H, W), np.float32)}
    uv = np.zeros((H, W, 2), np.float32)
    colour = base.copy()
    folds = fold_field()
    seam = np.zeros((H, W), np.float32)
    figure = np.zeros((H, W), np.float32)

    torso = 46 * np.sqrt(np.clip(1 - ((xx - CX) / 236) ** 2, 0, 1))    # the chest is a wide cylinder
    torso *= np.clip((1010 - yy) / 120, 0, 1) ** 0.5

    for name, poly, layer, garment, rot, vol in ORDER:
        m = raster(poly)
        kind = name.rsplit("_", 1)[0] if name[-2:] in ("_l", "_r") else name
        figure = np.maximum(figure, m)
        # contact shadow on everything already drawn
        k = SHADOW.get(kind, 0.2)
        if k > 0:
            sh = cv2.GaussianBlur(cv2.warpAffine(m, np.float32([[1, 0, 5], [0, 1, 9]]), (W, H)), (0, 0), 9)
            light *= 1 - k * sh * (1 - m)
        # volume
        if kind in ("body", "lapel", "jcollar", "flap", "welt"):
            hgt = torso + inflate(m, 7) * 0.9 + (6 if kind != "body" else 0)
        else:
            hgt = inflate(m, vol) if vol else np.zeros_like(m)
        height = height * (1 - m) + hgt * m
        colour = colour * (1 - m[..., None]) + np.array(COLOURS[layer], np.float32) * m[..., None]
        light = light * (1 - m) + 1.0 * m
        for g in cov:
            cov[g] *= (1 - m)
        if garment:
            cov[garment] = np.maximum(cov[garment], m)
            # cloth coordinates for this panel: rotate to its grain, wrap limbs as cylinders
            c, s = np.cos(np.radians(rot)), np.sin(np.radians(rot))
            ox, oy = float(poly[:, 0].mean()), float(poly[:, 1].min())
            dx, dy = xx - ox, yy - oy
            u = c * dx + s * dy
            v = -s * dx + c * dy
            if vol >= 40:                                 # sleeve / leg: cylinder unwrap across the limb
                d = cv2.distanceTransform((m > 0.5).astype(np.uint8), cv2.DIST_L2, 5)
                half = np.maximum(cv2.GaussianBlur(cv2.dilate(d, np.ones((61, 61))), (0, 0), 14), 8)   # local half-width
                # signed position across the limb from the panel's own centre line
                cu = cv2.GaussianBlur(u * m, (0, 0), 30) / np.maximum(cv2.GaussianBlur(m, (0, 0), 30), 1e-3)
                rel = np.clip((u - cu) / np.maximum(half, 1), -1, 1)
                u = cu + half * (np.arcsin(rel * 0.94) / 0.94) * 1.0
            elif kind in ("body", "flap", "welt"):       # chest: gentle wrap round the torso
                rel = np.clip((xx - CX) / 262, -1, 1)
                u = 262 * np.arcsin(rel) - (ox - CX)
            sel = m > 0.5
            off = (hash(name) % 7) * 1.7                  # de-synchronise panels (cut from different parts of the bolt)
            uv[sel, 0] = (u[sel] + ox) / PX_PER_CM + off
            uv[sel, 1] = (v[sel] + oy) / PX_PER_CM + off * 0.6
        seam = np.maximum(seam * (1 - m), stroke([poly], 1.4, 0.6, closed=True) * m * (0.5 if layer == "cloth" else 0.28))

    # buttons: not cloth – they keep their own colour
    for bx, by in BUTTONS:
        b = np.zeros((H * SS, W * SS), np.uint8)
        cv2.circle(b, (bx * SS, by * SS), 11 * SS, 255, -1, cv2.LINE_AA)
        b = cv2.resize(b, (W, H), interpolation=cv2.INTER_AREA).astype(np.float32) / 255
        sh = cv2.GaussianBlur(cv2.warpAffine(b, np.float32([[1, 0, 2], [0, 1, 4]]), (W, H)), (0, 0), 4)
        light *= 1 - 0.4 * sh * (1 - b)
        colour = colour * (1 - b[..., None]) + np.array((0.17, 0.13, 0.11), np.float32) * b[..., None]
        figure = np.maximum(figure, b)
        height = height * (1 - b) + (height + inflate(b, 9)) * b
        light = light * (1 - b) + b
        for g in cov:
            cov[g] *= (1 - b)

    # ---- lighting from the height field ------------------------------------------------------
    cloth = np.clip(cov["jacket"] + cov["trousers"], 0, 1)
    hfull = cv2.GaussianBlur(height, (0, 0), 2.2) + folds * cloth
    gx = cv2.Sobel(hfull, cv2.CV_32F, 1, 0, ksize=3) / 8
    gy = cv2.Sobel(hfull, cv2.CV_32F, 0, 1, ksize=3) / 8
    nz = 1.0 / np.sqrt(gx * gx + gy * gy + 1)
    L = np.array([-0.42, -0.50, 0.76]); L /= np.linalg.norm(L)
    lam = np.clip((-gx * L[0] - gy * L[1] + L[2]) * nz, 0, 1)
    shade = 0.50 + 0.66 * lam                                    # flat, camera-facing cloth ≈ 1.0
    shade *= light
    shade *= 1 - 0.55 * np.clip(seam, 0, 1)
    shade *= 1 - 0.30 * finger_lines()
    # gentle overall fall-off towards the floor (studio key light from above)
    shade *= 1.03 - 0.10 * np.clip((yy - 300) / 1400, 0, 1)
    figure = np.clip(cv2.GaussianBlur(figure, (0, 0), 0.8) * 1.6 - 0.3, 0, 1)
    shade = 1 + (shade - 1) * figure                             # never light the backdrop
    shade = np.clip(shade, 0.05, 1.95)

    # ---- fold displacement of the cloth coordinates ---------------------------------------
    disp = 0.085
    uv[..., 0] += gx * disp * 10 / PX_PER_CM
    uv[..., 1] += gy * disp * 10 / PX_PER_CM

    base_rgb = np.clip(colour * shade[..., None], 0, 1)
    # ---- write the pack ----------------------------------------------------------------------
    def save_rgb(name, rgb, quality=None):
        bgr = cv2.cvtColor((np.clip(rgb, 0, 1) * 255 + 0.5).astype(np.uint8), cv2.COLOR_RGB2BGR)
        if quality:
            cv2.imwrite(str(OUT / name), bgr, [cv2.IMWRITE_JPEG_QUALITY, quality])
        else:
            cv2.imwrite(str(OUT / name), bgr, [cv2.IMWRITE_PNG_COMPRESSION, 9])
    save_rgb("base.jpg", base_rgb, 90)
    maps = np.stack([cov["jacket"], cov["trousers"], np.clip(shade / 2.0, 0, 1)], -1)
    save_rgb("maps.png", maps)
    UV_OFFSET, UV_SCALE = 100.0, 100.0                           # cm → uint16: (value + 100) * 100
    for i, nm in enumerate(("uv_u.png", "uv_v.png")):
        q = np.clip((uv[..., i] + UV_OFFSET) * UV_SCALE, 0, 65535).astype(np.uint16)
        q[cloth < 0.02] = 0
        img = np.stack([(q >> 8).astype(np.uint8), (q & 255).astype(np.uint8), np.zeros_like(q, np.uint8)], -1)
        cv2.imwrite(str(OUT / nm), cv2.cvtColor(img, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_PNG_COMPRESSION, 9])
    meta = {"width": W, "height": H, "px_per_cm": PX_PER_CM, "uv_offset_cm": UV_OFFSET, "uv_scale": UV_SCALE,
            "light_neutral": 128, "garments": ["jacket", "trousers"],
            "note": "Illustrated front-view model. Replace these five files with a photographed model pack to upgrade."}
    (OUT / "model.json").write_text(json.dumps(meta, indent=2))
    return base_rgb, maps, uv


def preview(base_rgb, maps, uv, jacket: Path, trousers: Path, out: Path, db: dict):
    """Python twin of the browser compositor – used for tests and the PDF lookbook."""
    res = base_rgb.copy()
    for g, ch, tile_path in (("jacket", 0, jacket), ("trousers", 1, trousers)):
        code = tile_path.parent.name
        f = next(x for x in db["fabrics"] if x["code"] == code)
        tile = cv2.cvtColor(cv2.imread(str(tile_path)), cv2.COLOR_BGR2RGB)
        tw = max(4, int(round(f["tile"]["w_cm"] * PX_PER_CM))); th = max(4, int(round(f["tile"]["h_cm"] * PX_PER_CM)))
        small = cv2.resize(tile, (tw, th), interpolation=cv2.INTER_AREA).astype(np.float32) / 255
        ui = np.floor(uv[..., 0] * PX_PER_CM).astype(np.int64) % tw
        vi = np.floor(uv[..., 1] * PX_PER_CM).astype(np.int64) % th
        cloth = small[vi, ui] * (maps[..., 2:3] * 2.0)
        a = maps[..., ch:ch + 1]
        res = res * (1 - a) + cloth * a
    cv2.imwrite(str(out), cv2.cvtColor((np.clip(res, 0, 1) * 255).astype(np.uint8), cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 92])


if __name__ == "__main__":
    import sys
    b, m, u = build()
    print("model pack written to", OUT)
    for f in sorted(OUT.iterdir()):
        print(f"  {f.name:<12} {f.stat().st_size / 1024:8.0f} KB")
    if len(sys.argv) >= 4:
        db = json.loads((ROOT / "site/data/fabrics.json").read_text())
        fab = ROOT / "site" / "fabrics"
        j, t = sys.argv[1], sys.argv[2]
        preview(b, m, u, fab / j.split("-")[0] / j / "tile.jpg", fab / t.split("-")[0] / t / "tile.jpg", Path(sys.argv[3]), db)
