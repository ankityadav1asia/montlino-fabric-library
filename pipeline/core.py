"""One photo in → clean digital fabric assets out.  Used by process_swatches.py."""
from __future__ import annotations
import cv2
import numpy as np
import swatchlib as sl

PATTERN_WORDS = ("WINDOWPANE", "PLAID", "CHECK", "STRIPE", "TARTAN", "GLEN", "HOUNDSTOOTH", "HERRINGBONE",
                 "GINGHAM", "TATTERSALL", "PINSTRIPE", "CHALK")


def name_expects_pattern(name: str | None):
    if not name:
        return None
    up = name.upper()
    return any(k in up for k in PATTERN_WORDS)


def analyse(img: np.ndarray, name: str | None = None, override: dict | None = None) -> dict:
    """Locate label + swatch, rectify, correct lighting, measure the repeat.

    name      fabric name read from the label (used as a prior: "…WINDOWPANE" must have a repeat)
    override  optional manual pins: rect [x0,y0,x1,y1], angle, period_px [px,py] (0 → none)
    """
    override = override or {}
    notes = []
    H, W = img.shape[:2]
    s = W / 768.0
    label, lmask = sl.find_label(img)
    if label is None:
        raise RuntimeError("label not found – photograph the swatch with its label visible")
    x, y, w, h = label
    cmask = sl.swatch_mask(img, label, lmask)
    fold = sl.find_fold(img, cmask, label)
    if "rect" in override:
        xl, yt, xr, yb = override["rect"]
    else:
        if fold is None:
            ys = np.where(cmask.any(axis=1))[0]
            fold = int(ys.max())
            notes.append("fold line not found – bottom edge taken from colour mask")
        yt = int(max(fold - 3.32 * w, y - 0.36 * w))
        yb = fold
        xl, xr = sl.find_sides(img, label, yt + int(25 * s), yb - int(25 * s))
    # inset: pinked edges left/right/top, fold curvature at the bottom
    ix, it, ib = int(17 * s), int(15 * s), int(26 * s)
    rect = (max(xl + ix, 2), max(yt + it, 2), min(xr - ix, W - 3), min(yb - ib, H - 3))
    region = np.zeros((H, W), np.uint8)
    region[rect[1]:rect[3], rect[0]:rect[2]] = 255
    usable = cv2.bitwise_and(region, cv2.bitwise_not(sl.foreign_mask(img, label, lmask, rect)))
    fabric_only = cv2.bitwise_and(usable, cv2.bitwise_not(lmask))

    angle, conf = sl.grain_angle(img, fabric_only)
    if "angle" in override:
        angle, conf = float(override["angle"]), 9.9
    elif conf < 1.25:
        angle = 0.0
    cx, cy = (rect[0] + rect[2]) / 2, (rect[1] + rect[3]) / 2
    M = cv2.getRotationMatrix2D((cx, cy), angle, 1.0)
    rot = cv2.warpAffine(img, M, (W, H), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REFLECT)
    rot_usable = cv2.warpAffine(usable, M, (W, H), flags=cv2.INTER_NEAREST)
    rot_label = cv2.warpAffine(lmask, M, (W, H), flags=cv2.INTER_NEAREST)
    rx, ry, rw, rh = sl.largest_rect(rot_usable)
    crop = rot[ry:ry + rh, rx:rx + rw]
    lab_m = rot_label[ry:ry + rh, rx:rx + rw]
    valid = cv2.bitwise_not(lab_m)
    if rw < 3.0 * w or rh < 2.2 * w:
        notes.append("usable swatch area is small – check framing")

    lin = sl.srgb_to_linear(crop)
    # pass 1: gradient only, then measure the repeat on the levelled image
    f0 = sl.illumination_field(lin, valid, deg=2)
    lvl_lin = sl.apply_field(lin, f0, valid)
    per = sl.find_period(sl.linear_to_srgb(lvl_lin), valid, min_px=int(0.55 * w))
    hint = name_expects_pattern(name)
    if hint is None:
        patterned = per["score"] > 0.42
        if 0.33 < per["score"] < 0.50:
            notes.append("pattern/plain decision is borderline (score %.2f)" % per["score"])
    else:
        patterned = hint
        if hint and per["score"] < 0.25:
            notes.append("label says patterned but no clear repeat was measured")
        if not hint and per["score"] > 0.60:
            notes.append("label says plain but a repeat was measured")
    px = per["px"] if patterned else None
    py = per["py"] if patterned else None
    if patterned and (px is None or py is None):
        notes.append("repeat could not be measured on one axis – fewer than 1.5 repeats visible")
    if patterned and "period_px" not in override:
        flat = sl.linear_to_srgb(lvl_lin)
        for axis, per_, word in ((0, px, "across"), (1, py, "down")):
            if per_ and not sl.line_has_partner(flat, valid, axis, per_):
                notes.append(f"only one line of the check is in view {word} the swatch – measure the repeat and set period_px in catalog/overrides.json")
    if "period_px" in override:
        px, py = [(float(v) if v else None) for v in override["period_px"]]
        patterned = bool(px or py)
    # pass 2: full lighting model.  Plain cloth: everything broader than ~1 cm is lighting.
    # Patterned cloth: the periodic pattern is divided out first so checks are never "corrected".
    if patterned:
        tmpl = sl.periodic_template(lvl_lin, valid, px, py)
        field = sl.illumination_field(lin, valid, deg=3, residual_sigma=0.20 * w, template=tmpl)
    else:
        field = sl.illumination_field(lin, valid, deg=3, residual_sigma=0.14 * w)
    flat_lin = sl.apply_field(lin, field, valid)
    # level the colour balance too (window light on one side, phone shadow on the other)
    flat_lin = flat_lin * sl.cast_gain(flat_lin, valid, px, py, sigma=0.30 * w if patterned else 0.16 * w)
    gain_map = flat_lin / np.maximum(lin, 1e-5)
    gain_map = np.where(lin > 1e-4, gain_map, 1.0).astype(np.float32)

    # label card colour (lighting-normalised) → exposure / white-balance reference between photos
    lab_core = cv2.erode(lab_m, np.ones((int(15 * s) | 1, int(15 * s) | 1), np.uint8))
    card = None
    if lab_core.sum() > 0:
        card = np.percentile(flat_lin[lab_core > 0], 80, axis=0)          # paper, not ink
    return dict(label=label, label_px=w, rect=rect, angle=angle, angle_conf=conf, fold=fold,
                crop_origin=(rx, ry), size=(rw, rh), flat_lin=flat_lin, gain_map=gain_map, label_mask=lab_m, valid=valid,
                px=px, py=py, period_stats=per, patterned=patterned, card=card, notes=notes,
                label_crop=img[max(0, y - 4):y + h + 4, max(0, x - 4):x + w + 4].copy())


def colour_gain(card: np.ndarray | None, ref: np.ndarray | None, wb: float = 0.6, exposure: float = 0.3):
    """Per-photo linear RGB gain that pulls the label card towards the reference card colour.
    Phone auto white balance / exposure drifts with the cloth colour; the paper label does not."""
    if card is None or ref is None:
        return None
    ratio = np.asarray(ref, np.float32) / np.maximum(np.asarray(card, np.float32), 1e-4)
    lum = float(np.exp(np.mean(np.log(ratio))))
    chroma = ratio / lum
    g = np.power(chroma, wb) * (lum ** exposure)
    return np.clip(g, 0.72, 1.38).astype(np.float32)


def _finish(a: dict, lin: np.ndarray, lab_m: np.ndarray, px, py, k: float) -> dict:
    """Linear, evenly lit cloth → lint removed, label rebuilt, seamless tile cut."""
    unit = a["label_px"] * k
    bgr = sl.linear_to_srgb(lin)
    clean_mask = cv2.bitwise_not(lab_m)
    spots = sl.lint_mask(bgr, clean_mask, unit)
    bgr, n_lint = sl.heal(bgr, spots, lab_m, px, py, unit)
    filled = sl.fill_label(bgr, lab_m, px, py)
    # plain cloth: the whole swatch, rebuilt label area included, gives a tile about twice as tall, so
    # single slubs do not recur as often on the suit
    tile_from = clean_mask if px or py else np.full_like(clean_mask, 255)
    tile, (tw, th), reps = sl.make_tile(filled, tile_from, px, py, overlap=int((28 if px or py else 60) * k))
    return dict(clean=filled, tile=tile, tile_px=(tw, th), repeats=reps, palette=sl.palette(filled), scale=k, lint=n_lint)


def render(a: dict, gain: np.ndarray | None = None) -> dict:
    """Produce the final images from an analysis (optionally with a per-photo colour gain)."""
    lin = a["flat_lin"] if gain is None else a["flat_lin"] * gain[None, None, :]
    return _finish(a, lin, a["label_mask"], a["px"], a["py"], 1.0)


def render_fullres(a: dict, full_img: np.ndarray, work_w: int, gain: np.ndarray | None = None) -> dict:
    """Same as render(), but applies the geometry / lighting solved at working resolution to the
    original camera file, so the swatch is as sharp as the photograph."""
    k = full_img.shape[1] / float(work_w)
    if k < 1.15:
        return render(a, gain)
    H, W = full_img.shape[:2]
    rect = a["rect"]
    cx, cy = (rect[0] + rect[2]) / 2 * k, (rect[1] + rect[3]) / 2 * k
    M = cv2.getRotationMatrix2D((cx, cy), a["angle"], 1.0)
    rot = cv2.warpAffine(full_img, M, (W, H), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REFLECT)
    (rx, ry), (rw, rh) = a["crop_origin"], a["size"]
    X0, Y0 = int(round(rx * k)), int(round(ry * k))
    crop = rot[Y0:Y0 + int(round(rh * k)), X0:X0 + int(round(rw * k))]
    CH, CW = crop.shape[:2]
    # the lighting gain is smooth, so the low-resolution solution can simply be enlarged
    g_hi = cv2.resize(cv2.GaussianBlur(a["gain_map"], (0, 0), 3.0), (CW, CH), interpolation=cv2.INTER_CUBIC)
    lin = sl.srgb_to_linear(crop) * g_hi
    if gain is not None:
        lin = lin * gain[None, None, :]
    lab_m = cv2.resize(a["label_mask"], (CW, CH), interpolation=cv2.INTER_NEAREST)
    lab_m = cv2.dilate(lab_m, np.ones((int(2 * k) | 1, int(2 * k) | 1), np.uint8))
    return _finish(a, lin, lab_m, a["px"] * k if a["px"] else None, a["py"] * k if a["py"] else None, k)
