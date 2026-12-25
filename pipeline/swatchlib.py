"""MONTLINO swatch-photo → digital fabric image toolkit.

Pure classical computer vision (OpenCV + NumPy) so it runs anywhere – a laptop,
a GitHub Actions runner or a small cloud function – with no GPU and no API key.

Stages (see process_swatches.py for the orchestration):
  1. find_label        locate the paper label (used for OCR, scale and exposure reference)
  2. find_swatch       segment the top swatch of the bunch and estimate grain rotation
  3. flat_field        remove uneven lighting / phone shadows without touching the pattern
  4. find_period       measure the pattern repeat of checks, plaids and windowpanes
  5. fill_label        rebuild the fabric hidden under the label from the same swatch
  6. make_tile         produce a seamless, exactly-periodic tile for the suit builder
"""
from __future__ import annotations
import cv2
import numpy as np
from scipy.ndimage import median_filter

# ----------------------------------------------------------------------------
# colour helpers
# ----------------------------------------------------------------------------

def srgb_to_linear(img_u8: np.ndarray) -> np.ndarray:
    x = img_u8.astype(np.float32) / 255.0
    return np.where(x <= 0.04045, x / 12.92, ((x + 0.055) / 1.055) ** 2.4).astype(np.float32)


def linear_to_srgb(lin: np.ndarray) -> np.ndarray:
    lin = np.clip(lin, 0, 1)
    x = np.where(lin <= 0.0031308, lin * 12.92, 1.055 * np.power(lin, 1 / 2.4) - 0.055)
    return np.clip(x * 255.0 + 0.5, 0, 255).astype(np.uint8)


def luminance(lin_bgr: np.ndarray) -> np.ndarray:
    return 0.0722 * lin_bgr[..., 0] + 0.7152 * lin_bgr[..., 1] + 0.2126 * lin_bgr[..., 2]


# ----------------------------------------------------------------------------
# 1. label
# ----------------------------------------------------------------------------

def find_label(img: np.ndarray):
    """Return (x, y, w, h) of the cream paper label and its mask, or (None, None).

    A thumb or fingernail holding the swatch is as bright as the paper and can fuse with it, so if
    nothing label-shaped is found the search is repeated with stronger opening, which cuts the
    thumb off at its narrow contact with the label."""
    H, W = img.shape[:2]
    s = W / 768.0
    hsv = cv2.cvtColor(img, cv2.COLOR_BGR2HSV)
    odd = lambda v: max(3, int(v * s)) | 1
    for cut in (0, 21, 35, 49, 63):
        for vt, st_ in ((185, 70), (170, 80), (160, 90), (150, 100)):
            m = ((hsv[..., 2] > vt) & (hsv[..., 1] < st_)).astype(np.uint8) * 255
            m = cv2.morphologyEx(m, cv2.MORPH_OPEN, np.ones((odd(5), odd(5)), np.uint8))
            m = cv2.morphologyEx(m, cv2.MORPH_CLOSE, np.ones((odd(25), odd(25)), np.uint8))
            if cut:
                m = cv2.morphologyEx(m, cv2.MORPH_OPEN, np.ones((odd(cut), odd(cut)), np.uint8))
            n, lab, st, _ = cv2.connectedComponentsWithStats(m)
            best = None
            for i in range(1, n):
                x, y, w, h, a = st[i]
                if (90 * s < w < 240 * s and 55 * s < h < 170 * s and a > 0.72 * w * h
                        and y > 0.1 * H and 1.1 < w / h < 2.2):
                    if best is None or a > best[4]:
                        best = (int(x), int(y), int(w), int(h), int(a), i)
            if best:
                comp = (lab == best[5]).astype(np.uint8)
                pts = cv2.findNonZero(comp)
                mask = np.zeros((H, W), np.uint8)
                cv2.fillConvexPoly(mask, cv2.convexHull(pts), 255)      # hull: print near the edge cannot punch holes
                k = odd(15)
                mask = cv2.dilate(mask, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k)))
                return best[:4], mask
    return None, None


# ----------------------------------------------------------------------------
# 2. swatch segmentation + rotation
# ----------------------------------------------------------------------------

def _kmeans(samples: np.ndarray, k: int) -> np.ndarray:
    crit = (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 30, 0.5)
    _, _, centers = cv2.kmeans(samples.astype(np.float32), k, None, crit, 3, cv2.KMEANS_PP_CENTERS)
    return centers


def swatch_mask(img: np.ndarray, label, label_mask: np.ndarray) -> np.ndarray:
    """Segment the top swatch by colour-model region growing seeded under the label.
    Tolerant to shadows (lightness is down-weighted); the dark table is rejected explicitly."""
    H, W = img.shape[:2]
    s = W / 768.0
    x, y, w, h = label
    blur = cv2.GaussianBlur(img, (0, 0), 3.0 * s)
    lab_full = cv2.cvtColor(blur, cv2.COLOR_BGR2LAB).astype(np.float32)
    lab = lab_full.copy()
    lab[..., 0] *= 0.35                      # tolerant to lighting, strict on hue
    sx0, sx1 = max(0, x - int(40 * s)), min(W, x + w + int(40 * s))
    sy0 = min(H - 2, y + h + int(14 * s))
    sy1 = min(H, sy0 + int(1.3 * h))
    sample = lab[sy0:sy1, sx0:sx1].reshape(-1, 3)
    centers = _kmeans(sample, 3)
    d_s = np.min(np.linalg.norm(sample[:, None, :] - centers[None], axis=2), axis=1)
    thr = max(8.0, float(np.percentile(d_s, 99.5)) * 2.0)
    d = np.min(np.linalg.norm(lab[:, :, None, :] - centers[None, None], axis=3), axis=2)
    m = (d < thr)
    fab_L5 = float(np.percentile(lab_full[sy0:sy1, sx0:sx1, 0], 3))
    m &= lab_full[..., 0] > min(64.0, fab_L5 - 14.0)      # the table is near-black
    m = m.astype(np.uint8) * 255
    m[label_mask > 0] = 255
    kc, ko = max(3, int(13 * s)) | 1, max(3, int(11 * s)) | 1
    m = cv2.morphologyEx(m, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (kc, kc)))
    m = cv2.morphologyEx(m, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (ko, ko)))
    n, cc, st, _ = cv2.connectedComponentsWithStats(m)
    seed = cc[sy0:sy1, sx0:sx1]
    ids, cnt = np.unique(seed[seed > 0], return_counts=True)
    if len(ids) == 0:
        return np.zeros((H, W), np.uint8)
    keep = ids[np.argmax(cnt)]
    m = (cc == keep).astype(np.uint8) * 255
    ff = m.copy()
    cv2.floodFill(ff, np.zeros((H + 2, W + 2), np.uint8), (0, 0), 255)
    m = m | cv2.bitwise_not(ff)
    return m


def swatch_rect(mask: np.ndarray, label, fold: int | None):
    """Robust axis-aligned bounds of the top swatch from mask occupancy profiles.
    Leaks and shadow holes only affect a few rows/columns, so they are voted out."""
    H, W = mask.shape
    s = W / 768.0
    x, y, w, h = label
    mk = (mask > 0).astype(np.float32)
    ys = np.where(mk.any(axis=1))[0]
    ybot = fold if fold else int(ys.max())
    r0, r1 = y + h + int(10 * s), max(y + h + int(40 * s), ybot - int(30 * s))
    colfrac = cv2.blur(mk[r0:r1].mean(axis=0).reshape(1, -1), (max(3, int(9 * s)) | 1, 1)).ravel()
    good = colfrac > 0.8
    cx = x + w // 2
    xl = cx
    while xl > 0 and good[xl - 1]:
        xl -= 1
    xr = cx
    while xr < W - 1 and good[xr + 1]:
        xr += 1
    rowfrac = mk[:, xl:xr + 1].mean(axis=1)
    goodr = rowfrac > 0.8
    yt = y + h // 2
    while yt > 0 and goodr[yt - 1]:
        yt -= 1
    yt = max(yt, int(y - 0.36 * w))          # labels sit ~0.3 label-widths below the top edge
    if fold:
        yb = fold
    else:
        yb = y + h
        while yb < H - 1 and goodr[yb + 1]:
            yb += 1
    return int(xl), int(yt), int(xr), int(yb)


def find_fold(img: np.ndarray, mask: np.ndarray, label) -> int | None:
    """Find the fold (bottom edge of the top swatch) when the swatch underneath has a
    similar colour and the colour model leaks into it.  The fold shows up as the strongest
    full-width horizontal edge in the expected band below the label."""
    H, W = img.shape[:2]
    s = W / 768.0
    x, y, w, h = label
    ys, xs = np.where(mask > 0)
    if len(xs) == 0:
        return None
    x0, x1 = np.percentile(xs, 4), np.percentile(xs, 96)
    top = int(np.percentile(ys, 1))
    lo = int(top + 2.55 * w)                 # swatches in a bunch share one size ≈ 3.4 label-widths tall
    hi = int(min(H - 8, top + 4.1 * w))
    if hi - lo < 10:
        return None
    g = cv2.cvtColor(cv2.GaussianBlur(img, (0, 0), 1.6 * s), cv2.COLOR_BGR2LAB).astype(np.float32)
    strips = np.linspace(x0 + 12 * s, x1 - 12 * s, 9).astype(int)
    score = np.zeros(hi - lo, np.float32)
    d = max(3, int(7 * s))
    for a, b in zip(strips[:-1], strips[1:]):
        col = g[:, a:b].mean(axis=1)                      # (H,3)
        up = np.stack([col[lo - d - k: hi - d - k] for k in range(0, d)], 0).mean(0)
        dn = np.stack([col[lo + d + k: hi + d + k] for k in range(0, d)], 0).mean(0)
        diff = np.linalg.norm(up - dn, axis=1)
        # dark crease right at the fold
        crease = np.minimum(col[lo - d:hi - d, 0], col[lo + d:hi + d, 0]) - col[lo:hi, 0]
        score += diff + 1.5 * np.clip(crease, 0, None)
    score /= (len(strips) - 1)
    k = int(np.argmax(score))
    med = float(np.median(score))
    if score[k] < max(6.0, 2.2 * med):
        return None
    return lo + k


def foreign_mask(img: np.ndarray, label, label_mask: np.ndarray, rect) -> np.ndarray:
    """Pixels inside the swatch rectangle that are clearly *not* this cloth: the table, the cover,
    another swatch poking in, a curled corner.  The colour model is learnt from the middle of the
    rectangle (so every colour of a check is known) and judged on hue/chroma only, so shadows on
    the cloth are kept – those are fixed later by flat-fielding."""
    H, W = img.shape[:2]
    s = W / 768.0
    x0, y0, x1, y1 = rect
    blur = cv2.GaussianBlur(img, (0, 0), 3.5 * s)
    lab = cv2.cvtColor(blur, cv2.COLOR_BGR2LAB).astype(np.float32)
    mx, my = int(0.2 * (x1 - x0)), int(0.2 * (y1 - y0))
    core = np.zeros((H, W), bool)
    core[y0 + my:y1 - my, x0 + mx:x1 - mx] = True
    core &= label_mask == 0
    sample = lab[core]
    ab = sample[::3, 1:]
    centers = _kmeans(ab, 4)
    d_s = np.min(np.linalg.norm(ab[:, None, :] - centers[None], axis=2), axis=1)
    thr = max(10.0, float(np.percentile(d_s, 99.7)) * 2.2)
    d = np.min(np.linalg.norm(lab[:, :, None, 1:] - centers[None, None], axis=3), axis=2)
    L5, L95 = np.percentile(sample[:, 0], 2), np.percentile(sample[:, 0], 98)
    far = d > thr
    dark = lab[..., 0] < min(62.0, L5 - 18.0)              # table
    bright = lab[..., 0] > max(L95 + 45.0, 210.0)          # cover / paper
    m = (far | dark | bright).astype(np.uint8) * 255
    m[label_mask > 0] = 0
    k = max(3, int(9 * s)) | 1
    m = cv2.morphologyEx(m, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k)))
    # slivers of the pale cover / the next swatch's pinked edge at the border are too thin for the
    # opening above, so the outer band is judged on a sharper image
    fine = cv2.cvtColor(cv2.GaussianBlur(img, (0, 0), 1.5 * s), cv2.COLOR_BGR2LAB).astype(np.float32)
    band = np.zeros((H, W), bool)
    band[y0:y1, x0:x1] = True
    e = int(34 * s)
    band[y0 + e:y1 - e, x0 + e:x1 - e] = False
    k5 = max(3, int(5 * s)) | 1
    pale = ((fine[..., 0] > L95 + 38) & band & (label_mask == 0)).astype(np.uint8) * 255
    pale = cv2.morphologyEx(pale, cv2.MORPH_OPEN, np.ones((k5, k5), np.uint8))
    m |= pale
    m = cv2.dilate(m, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * k + 1, 2 * k + 1)))
    return m


def find_sides(img: np.ndarray, label, y0: int, y1: int, width_lw=(3.7, 4.3)):
    """Left / right edges of the top swatch.

    Every swatch in a bunch is die-cut to one size, and the label gives us the scale
    (swatch ≈ 4.0 label-widths wide), so we look for the *pair* of full-height vertical
    edges that are the right distance apart.  This is immune to colour leaks into
    neighbouring swatches or the table.  Returns (xl, xr); an edge can sit outside the frame.
    """
    H, W = img.shape[:2]
    s = W / 768.0
    x, y, w, h = label
    g = cv2.cvtColor(cv2.GaussianBlur(img, (0, 0), 2.0 * s), cv2.COLOR_BGR2LAB).astype(np.float32)
    rows = np.linspace(y0, y1, 10).astype(int)
    d, bw = max(3, int(8 * s)), max(3, int(8 * s))
    scores = []
    for a, b in zip(rows[:-1], rows[1:]):
        rowc = g[a:b].mean(axis=0)                                   # (W,3)
        c = np.cumsum(np.vstack([np.zeros((1, 3), np.float32), rowc]), axis=0)
        xs = np.arange(W)
        l0, l1 = np.clip(xs - d - bw, 0, W), np.clip(xs - d, 0, W)
        r0, r1 = np.clip(xs + d, 0, W), np.clip(xs + d + bw, 0, W)
        left = (c[l1] - c[l0]) / np.maximum(l1 - l0, 1)[:, None]
        right = (c[r1] - c[r0]) / np.maximum(r1 - r0, 1)[:, None]
        sc = np.linalg.norm(left - right, axis=1)
        sc[: d + bw] = 0
        sc[W - d - bw:] = 0
        scores.append(sc)
    S = np.median(np.stack(scores), axis=0)
    lo_w, hi_w = int(width_lw[0] * w), int(width_lw[1] * w)
    best, best_pair = -1.0, (0, W - 1)
    border = 4.0                                                      # score of "edge is outside the frame"
    for xl in range(-hi_w, x - int(6 * s)):
        sl_ = S[xl] if xl >= 0 else border
        if xl >= 0 and sl_ < border:
            continue
        a0, a1 = max(xl + lo_w, x + w + int(6 * s)), xl + hi_w
        if a0 >= a1:
            continue
        cand = np.full(a1 - a0, border, np.float32)
        inside = np.arange(a0, a1) < W
        cand[inside] = np.maximum(S[np.arange(a0, a1)[inside]], 0)
        k = int(np.argmax(cand))
        tot = sl_ + float(cand[k])
        if tot > best:
            best, best_pair = tot, (xl, a0 + k)
    return best_pair


def grain_angle(img: np.ndarray, region_mask: np.ndarray, search: float = 12.0):
    """Rotation (degrees, CCW positive) that makes warp/weft axis-aligned.

    Projection-profile sharpness: when the cloth is square to the frame, check lines, slub
    streaks and weave rows collapse into sharp row/column profiles.  Returns (angle, confidence).
    """
    ys, xs = np.where(region_mask > 0)
    x0, x1, y0, y1 = xs.min(), xs.max() + 1, ys.min(), ys.max() + 1
    lab = cv2.cvtColor(img[y0:y1, x0:x1], cv2.COLOR_BGR2LAB).astype(np.float32)
    mk = (region_mask[y0:y1, x0:x1] > 0).astype(np.float32)
    mk = cv2.erode(mk, np.ones((9, 9), np.uint8))
    chans = []
    for c in range(3):
        g = lab[..., c]
        mean = cv2.GaussianBlur(g * mk, (0, 0), 30) / np.maximum(cv2.GaussianBlur(mk, (0, 0), 30), 1e-3)
        chans.append(cv2.GaussianBlur(g - mean, (0, 0), 1.5) * mk)
    h, w = mk.shape
    c0 = (w / 2, h / 2)
    angles = np.arange(-search, search + 1e-6, 0.25)
    scores = []
    for a in angles:
        M = cv2.getRotationMatrix2D(c0, float(a), 1.0)
        rm = cv2.warpAffine(mk, M, (w, h), flags=cv2.INTER_LINEAR)
        rs, cs = np.maximum(rm.sum(1), 0.35 * w), np.maximum(rm.sum(0), 0.35 * h)
        sc = 0.0
        for g in chans:
            r = cv2.warpAffine(g, M, (w, h), flags=cv2.INTER_LINEAR)
            sc += float(np.var(r.sum(1) / rs) + np.var(r.sum(0) / cs))
        scores.append(sc)
    scores = np.array(scores)
    k = int(np.argmax(scores))
    conf = float(scores[k] / (np.median(scores) + 1e-6))
    if k in (0, len(angles) - 1):           # ran into the search limit → not trustworthy
        return 0.0, 0.0
    return float(angles[k]), conf


def largest_rect(mask: np.ndarray):
    """Largest axis-aligned rectangle of non-zero pixels → (x, y, w, h)."""
    H, W = mask.shape
    heights = np.zeros(W, np.int32)
    best = (0, 0, 0, 0)
    best_area = 0
    m = mask > 0
    for r in range(H):
        heights = np.where(m[r], heights + 1, 0)
        stack = []
        for i in range(W + 1):
            cur = heights[i] if i < W else 0
            start = i
            while stack and stack[-1][1] >= cur:
                start, hh = stack.pop()
                area = hh * (i - start)
                if area > best_area:
                    best_area = area
                    best = (start, r - hh + 1, i - start, hh)
            stack.append((start, cur))
    return best


# ----------------------------------------------------------------------------
# 3. lighting
# ----------------------------------------------------------------------------

def _poly_terms(h: int, w: int, deg: int):
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    xx = xx / max(w - 1, 1) * 2 - 1
    yy = yy / max(h - 1, 1) * 2 - 1
    terms = [xx ** i * yy ** j for i in range(deg + 1) for j in range(deg + 1 - i)]
    return np.stack(terms, axis=-1)


def illumination_field(lin_bgr: np.ndarray, valid: np.ndarray, deg: int = 2, residual_sigma: float = 0.0,
                       template: np.ndarray | None = None):
    """Estimate the smooth lighting field (log domain) over a rectified swatch.

    * a robust low-order polynomial captures gradients / vignetting,
    * for plain fabrics an extra masked low-pass of the residual captures soft shadows,
    * for patterned fabrics `template` (the periodic mean pattern) is divided out first so the
      checks themselves are never mistaken for lighting.
    """
    Y = np.log(np.maximum(luminance(lin_bgr), 1e-4))
    if template is not None:
        Y = Y - template
    h, w = Y.shape
    T = _poly_terms(h, w, deg)
    A = T.reshape(-1, T.shape[-1])
    y = Y.ravel()
    wgt = (valid.ravel() > 0).astype(np.float32)
    coef = None
    for _ in range(4):
        Aw = A * wgt[:, None]
        coef, *_ = np.linalg.lstsq(Aw[::7], (y * wgt)[::7], rcond=None)
        res = y - A @ coef
        sig = 1.4826 * np.median(np.abs(res[wgt > 0])) + 1e-4
        wgt = (valid.ravel() > 0) * (np.abs(res) < 2.2 * sig)
        wgt = wgt.astype(np.float32)
    field = (A @ coef).reshape(h, w)
    if residual_sigma > 0:
        res = Y - field
        v = (valid > 0).astype(np.float32)
        sig = 1.4826 * np.median(np.abs(res[v > 0])) + 1e-4
        resc = np.clip(res, -2.0 * sig, 2.0 * sig) * v
        low = cv2.GaussianBlur(resc, (0, 0), residual_sigma) / np.maximum(cv2.GaussianBlur(v, (0, 0), residual_sigma), 1e-3)
        field = field + low
    return field.astype(np.float32)


def apply_field(lin_bgr: np.ndarray, field: np.ndarray, valid: np.ndarray) -> np.ndarray:
    ref = float(np.median(field[valid > 0]))
    gain = np.exp(ref - field)
    return lin_bgr * gain[..., None]


def _masked_lowpass(x: np.ndarray, w: np.ndarray, sigma: float) -> np.ndarray:
    """Normalised convolution, with a wider fall-back where the mask leaves no data nearby."""
    num, den = cv2.GaussianBlur(x * w, (0, 0), sigma), cv2.GaussianBlur(w, (0, 0), sigma)
    wide = cv2.GaussianBlur(x * w, (0, 0), 3 * sigma) / np.maximum(cv2.GaussianBlur(w, (0, 0), 3 * sigma), 1e-3)
    t = np.clip(den / 0.08, 0, 1)
    return t * num / np.maximum(den, 1e-3) + (1 - t) * wide


def cast_gain(lin_bgr: np.ndarray, valid: np.ndarray, px: float | None, py: float | None, sigma: float):
    """Per-pixel, per-channel gain that removes *colour* casts.

    The swatches were lit by a window plus a lamp, with the phone's shadow falling across them, so
    one half of a cloth is often warmer than the other.  Brightness is already level at this point;
    here the remaining smooth drift of the red/green/blue balance is measured and divided out.
    On checks only ground pixels (the most common yarn colour of the repeat) are used, so the
    colours of the check itself never enter the estimate.  The overall colour is unchanged: the
    gain is normalised to the median of the whole swatch."""
    h, w = valid.shape
    logc = np.log(np.maximum(cv2.GaussianBlur(lin_bgr, (0, 0), 2.0), 1e-4))
    bal = logc - logc.mean(axis=2, keepdims=True)                 # colour balance only, no brightness
    ok = (valid > 0).astype(np.float32)
    wgt = ok.copy()
    if px or py:
        dev = np.zeros((h, w), np.float32)
        for c in range(3):
            f = bal[..., c]
            tmpl = np.zeros((h, w), np.float32)
            for axis, per in ((0, px), (1, py)):
                if not per:
                    continue
                P = int(round(per)); n = w if axis == 0 else h
                prof = (f * ok).sum(axis=axis) / np.maximum(ok.sum(axis=axis), 1)
                prof = prof - cv2.GaussianBlur(prof.reshape(1, -1), (0, 0), 0.45 * per).ravel()
                fold = np.array([np.median(prof[k::P]) for k in range(P)])[np.arange(n) % P]
                tmpl += fold[None, :] if axis == 0 else fold[:, None]
            dev += tmpl ** 2
        dev = np.sqrt(dev)
        wgt = ok * (dev < np.percentile(dev[valid > 0], 45)).astype(np.float32)
    out = np.zeros_like(lin_bgr)
    for c in range(3):
        f = bal[..., c]
        med = float(np.median(f[wgt > 0]))
        mad = 1.4826 * float(np.median(np.abs(f[wgt > 0] - med))) + 1e-4
        low = _masked_lowpass(np.clip(f - med, -3 * mad, 3 * mad), wgt, sigma)
        out[..., c] = np.exp(-low)
    return np.clip(out, 0.75, 1.33).astype(np.float32)


# ----------------------------------------------------------------------------
# 4. pattern repeat
# ----------------------------------------------------------------------------

def _profile(lab: np.ndarray, valid: np.ndarray, axis: int):
    v = (valid > 0).astype(np.float32)
    num = (lab * v[..., None]).sum(axis=axis)
    den = np.maximum(v.sum(axis=axis), 1.0)[:, None]
    ok = v.sum(axis=axis) > 0.25 * valid.shape[axis]
    return num / den, ok


def _band_profile(lab: np.ndarray, valid: np.ndarray, axis: int, win: int) -> np.ndarray:
    """Colour profile along one axis with smooth (lighting-scale) variation removed."""
    p, ok = _profile(lab, valid, axis)
    idx = np.arange(len(p))
    p = p.copy()
    k = np.ones(win, np.float32) / win
    for c in range(p.shape[1]):
        if ok.any():
            p[~ok, c] = np.interp(idx[~ok], idx[ok], p[ok, c])
        pad = np.pad(p[:, c], (win, win), mode="reflect")
        p[:, c] -= np.convolve(pad, k, mode="same")[win:-win]
    return p


def _corr(a: np.ndarray, b: np.ndarray) -> float:
    a = a - a.mean(0)
    b = b - b.mean(0)
    return float((a * b).sum() / np.sqrt((a * a).sum() * (b * b).sum() + 1e-9))


def _cross_band_period(lab: np.ndarray, valid: np.ndarray, axis: int, lo: int, nb: int = 3, win: int = 61):
    """Repeat along `axis` (0 = x, 1 = y).

    The swatch is cut into `nb` parallel bands and each band's profile is correlated with the
    *other* bands at every lag.  A real yarn-dyed line is both coherent (it crosses every band)
    and periodic, so it scores high; slubs and lighting residue are neither and average out.
    Returns (period_px | None, strength, coherence)."""
    other = lab.shape[0] if axis == 0 else lab.shape[1]
    bands = []
    for i in range(nb):
        s = slice(i * other // nb, (i + 1) * other // nb)
        bands.append(_band_profile(lab[s], valid[s], 0, win) if axis == 0
                     else _band_profile(lab[:, s], valid[:, s], 1, win))
    n = len(bands[0])
    hi = int(0.70 * n)
    if hi <= lo + 6:
        return None, 0.0, 0.0
    C = np.zeros(hi, np.float32)
    for l in range(hi):
        vals = [_corr(bands[i][:n - l], bands[j][l:]) for i in range(nb) for j in range(nb) if i != j]
        C[l] = np.mean(vals)
    k = lo + int(np.argmax(C[lo:hi - 1]))
    # prefer the first strong peak: with ~2 repeats in view, noise near the long-lag end can
    # edge past the true repeat
    for l in range(lo + 1, k):
        if C[l] >= 0.8 * C[k] and C[l] > C[l - 1] and C[l] >= C[l + 1]:
            k = l
            break
    if k <= lo or k >= hi - 2:
        return None, float(C[k]), float(C[0])
    d = C[k - 1] - 2 * C[k] + C[k + 1]
    sub = 0.5 * (C[k - 1] - C[k + 1]) / d if abs(d) > 1e-9 else 0.0
    return float(k + np.clip(sub, -1, 1)), float(C[k]), float(C[0])


def find_period(bgr: np.ndarray, valid: np.ndarray, min_px: int = 80):
    """Measure the pattern repeat of a rectified swatch.
    Returns dict(px, py, sx, sy, cohx, cohy, score).  `score` ≳ 0.42 means a clear check/plaid."""
    lab = cv2.cvtColor(cv2.GaussianBlur(bgr, (0, 0), 2.0), cv2.COLOR_BGR2LAB).astype(np.float32)
    px, sx, cx = _cross_band_period(lab, valid, 0, min_px)
    py, sy, cy = _cross_band_period(lab, valid, 1, min_px)
    score = max(sx, sy) + 0.5 * min(sx, sy)
    return dict(px=px, py=py, sx=sx, sy=sy, cohx=cx, cohy=cy, score=float(score))


def line_has_partner(bgr: np.ndarray, valid: np.ndarray, axis: int, period: float) -> bool:
    """Is the strongest check line seen again one repeat away?  If only one line of the check is in
    the picture along `axis` (0 = x, 1 = y) no method can measure the repeat: it must be confirmed."""
    lab = cv2.cvtColor(cv2.GaussianBlur(bgr, (0, 0), 2.0), cv2.COLOR_BGR2LAB).astype(np.float32)
    dev = np.linalg.norm(_band_profile(lab, valid, axis, 61), axis=1)
    dev = np.convolve(dev, np.ones(7) / 7, mode="same")
    n, edge = len(dev), 8
    k = edge + int(np.argmax(dev[edge:n - edge]))
    return any(edge <= k + d < n - edge for d in (period, -period))


def periodic_template(lin_bgr: np.ndarray, valid: np.ndarray, px: float | None, py: float | None):
    """Mean log-luminance pattern obtained by folding the swatch onto one repeat."""
    Y = np.log(np.maximum(luminance(lin_bgr), 1e-4))
    Yb = cv2.GaussianBlur(Y, (0, 0), 2.0)
    h, w = Y.shape
    v = (valid > 0)
    out = np.zeros_like(Y)
    if px:
        P = int(round(px))
        cols = np.array([np.median(Yb[:, x][v[:, x]]) if v[:, x].sum() > 8 else np.nan for x in range(w)])
        fold = np.array([np.nanmean(cols[k::P]) for k in range(P)])
        fold = np.where(np.isnan(fold), np.nanmedian(cols), fold)
        out += (fold - np.nanmedian(cols))[np.arange(w) % P][None, :]
    if py:
        Q = int(round(py))
        rows = np.array([np.median(Yb[y][v[y]]) if v[y].sum() > 8 else np.nan for y in range(h)])
        fold = np.array([np.nanmean(rows[k::Q]) for k in range(Q)])
        fold = np.where(np.isnan(fold), np.nanmedian(rows), fold)
        out += (fold - np.nanmedian(rows))[np.arange(h) % Q][:, None]
    return out.astype(np.float32)


# ----------------------------------------------------------------------------
# 5. label removal
# ----------------------------------------------------------------------------

def fill_label(bgr: np.ndarray, label_mask: np.ndarray, px: float | None, py: float | None) -> np.ndarray:
    """Rebuild the cloth under the paper label using real fabric from the same swatch.

    Patterned cloth: copy from exactly one repeat away so checks line up.
    Plain cloth: copy the strip directly beside / below the label.  Edges are feathered."""
    h, w = label_mask.shape
    ys, xs = np.where(label_mask > 0)
    if len(xs) == 0:
        return bgr
    x0, x1, y0, y1 = xs.min(), xs.max() + 1, ys.min(), ys.max() + 1
    lw, lh = x1 - x0, y1 - y0
    stepx = px if px else lw + 14
    stepy = py if py else lh + 14
    cands = []
    for kx in (-2, -1, 0, 1, 2):
        for ky in (-2, -1, 0, 1, 2):
            if kx == 0 and ky == 0:
                continue
            dx, dy = int(round(kx * stepx)), int(round(ky * stepy))
            if x0 + dx < 0 or x1 + dx > w or y0 + dy < 0 or y1 + dy > h:
                continue
            if label_mask[y0 + dy:y1 + dy, x0 + dx:x1 + dx].any():
                continue
            cands.append((abs(kx) + abs(ky), abs(dx) + abs(dy), dx, dy))
    if not cands:
        return cv2.inpaint(bgr, label_mask, 7, cv2.INPAINT_TELEA)
    _, _, dx, dy = sorted(cands)[0]
    M = np.float32([[1, 0, -dx], [0, 1, -dy]])
    shifted = cv2.warpAffine(bgr, M, (w, h), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT)
    soft = cv2.GaussianBlur(cv2.dilate(label_mask, np.ones((9, 9), np.uint8)).astype(np.float32) / 255.0, (0, 0), 4.0)
    soft = np.clip(soft * 1.6, 0, 1)[..., None]
    return (bgr.astype(np.float32) * (1 - soft) + shifted.astype(np.float32) * soft).astype(np.uint8)


def lint_mask(bgr: np.ndarray, valid: np.ndarray, unit: float) -> np.ndarray:
    """Loose threads and lint lying on the cloth (not part of it).  `unit` = label width in px.

    1. work at ~160 px per label, where single yarns have averaged out,
    2. subtract what the cloth itself explains: the local median, then everything that continues
       along the row or along the column (check lines and their crossings are exactly that),
    3. what is left and is compact, and darker than or a different hue from the cloth, is lint;
       each find is grown to its faint ends.
    Pale marks are never touched: those are the linen / silk slubs that characterise the fabric."""
    H, W = valid.shape
    f = min(1.0, 160.0 / unit)
    small = cv2.resize(bgr, None, fx=f, fy=f, interpolation=cv2.INTER_AREA) if f < 1 else bgr
    u = unit * f
    h, w = small.shape[:2]
    v = cv2.resize(valid, (w, h), interpolation=cv2.INTER_NEAREST) > 0
    v = cv2.erode(v.astype(np.uint8), np.ones((5, 5), np.uint8)) > 0
    lab = cv2.cvtColor(cv2.GaussianBlur(small, (0, 0), 0.009 * u), cv2.COLOR_BGR2LAB)
    k = max(5, int(0.20 * u)) | 1
    run = max(9, int(0.60 * u)) | 1
    d = np.zeros((h, w, 3), np.float32)
    for c in range(3):
        base = cv2.medianBlur(lab[..., c], k).astype(np.float32)
        x = np.where(v, lab[..., c].astype(np.float32) - base, 0)
        x = x - median_filter(x, size=(1, run), mode="nearest")
        d[..., c] = x - median_filter(x, size=(run, 1), mode="nearest")
    dl, dc = -d[..., 0], np.hypot(d[..., 1], d[..., 2])
    mad = lambda q: 1.4826 * float(np.median(np.abs(q[v] - np.median(q[v])))) + 0.5
    score = np.maximum(dl / max(22.0, 5.5 * mad(dl)), np.where(d[..., 0] < 10, dc / max(15.0, 7.5 * mad(dc)), 0))
    score[~v] = 0
    n, cc, st, _ = cv2.connectedComponentsWithStats((score > 0.42).astype(np.uint8))
    peak = np.zeros(n, np.float32)
    np.maximum.at(peak, cc.ravel(), score.ravel())
    out = np.zeros((h, w), np.uint8)
    for i in range(1, n):
        x, y, bw, bh, a = st[i]
        if peak[i] > 1.0 and (0.025 * u) ** 2 < a < (0.18 * u) ** 2 and max(bw, bh) < 0.30 * u:
            out[cc == i] = 255
    r = max(3, int(0.035 * u)) | 1
    out = cv2.dilate(out, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (r, r)))
    return cv2.resize(out, (W, H), interpolation=cv2.INTER_NEAREST)


def heal(bgr: np.ndarray, spots: np.ndarray, avoid: np.ndarray, px: float | None, py: float | None, unit: float):
    """Cover each spot with cloth photographed elsewhere on the same swatch (one repeat away on
    checks, a small step away on plains), feathered.  Returns (image, number of spots)."""
    n, cc, st, _ = cv2.connectedComponentsWithStats(spots)
    h, w = spots.shape
    img = bgr.astype(np.float32)
    bad = (spots > 0) | (avoid > 0)
    lab = cv2.cvtColor(cv2.GaussianBlur(bgr, (0, 0), 2), cv2.COLOR_BGR2LAB).astype(np.float32)
    done = 0
    for i in range(1, n):
        x, y, bw, bh, _ = st[i]
        pad = max(3, int(0.03 * unit))
        x0, y0, x1, y1 = max(0, x - pad), max(0, y - pad), min(w, x + bw + pad), min(h, y + bh + pad)
        sx = [px * k for k in (-1, 1)] if px else [unit * k for k in (-.6, -.35, .35, .6)]
        sy = [py * k for k in (-1, 1)] if py else [unit * k for k in (-.6, -.35, .35, .6)]
        cands = [(dx, 0) for dx in sx] + [(0, dy) for dy in sy] + [(dx, dy) for dx in sx for dy in sy]
        ring = ~bad[y0:y1, x0:x1]
        best = None
        for dx, dy in cands:
            X0, Y0 = int(round(x0 + dx)), int(round(y0 + dy))
            X1, Y1 = X0 + (x1 - x0), Y0 + (y1 - y0)
            if X0 < 0 or Y0 < 0 or X1 > w or Y1 > h or bad[Y0:Y1, X0:X1].any() or not ring.any():
                continue
            err = float(np.abs(lab[Y0:Y1, X0:X1][ring] - lab[y0:y1, x0:x1][ring]).mean())
            if best is None or err < best[0]:
                best = (err, X0, Y0)
        if best is None:
            continue
        _, X0, Y0 = best
        a = cv2.GaussianBlur((cc[y0:y1, x0:x1] == i).astype(np.float32), (0, 0), max(0.8, 0.008 * unit))
        a = np.clip(a * 1.8, 0, 1)[..., None]
        img[y0:y1, x0:x1] = img[y0:y1, x0:x1] * (1 - a) + bgr[Y0:Y0 + (y1 - y0), X0:X0 + (x1 - x0)].astype(np.float32) * a
        done += 1
    return np.clip(img, 0, 255).astype(np.uint8), done


# ----------------------------------------------------------------------------
# 6. seamless tile
# ----------------------------------------------------------------------------

def _best_shift(strip_a: np.ndarray, src: np.ndarray, base: int, axis: int, span: int = 10) -> int:
    """Fine-tune the wrap period so the weave is in phase across the seam."""
    o = strip_a.shape[axis]
    a = strip_a.astype(np.float32)
    a = a - a.mean()
    best, bd = -2.0, 0
    for d in range(-span, 1):
        s0 = base + d
        if s0 < 0:
            continue
        b = (src[:, s0:s0 + o] if axis == 1 else src[s0:s0 + o]).astype(np.float32)
        if b.shape != a.shape:
            continue
        b = b - b.mean()
        c = float((a * b).sum() / (np.sqrt((a * a).sum() * (b * b).sum()) + 1e-6))
        if c > best:
            best, bd = c, d
    return bd


def make_tile(bgr: np.ndarray, clean: np.ndarray, px: float | None, py: float | None, overlap: int = 28):
    """Cut an exactly-repeating tile.

    bgr    rectified, lighting-corrected swatch (label already rebuilt)
    clean  mask of pixels that are original cloth (label area = 0) – the tile avoids the
           rebuilt area whenever the swatch is large enough.
    px/py  measured pattern repeat in px (None → plain cloth, any size will do)
    Returns (tile, (repeat_w_px, repeat_h_px), n_repeats(x, y)).
    """
    h, w = bgr.shape[:2]
    o = overlap
    img = bgr
    # make the repeat an integer number of pixels (sub-pixel periods would drift)
    fx = round(px) / px if px else 1.0
    fy = round(py) / py if py else 1.0
    if px or py:
        img = cv2.resize(bgr, None, fx=fx, fy=fy, interpolation=cv2.INTER_CUBIC)
        clean = cv2.resize(clean, (img.shape[1], img.shape[0]), interpolation=cv2.INTER_NEAREST)
        h, w = img.shape[:2]
    P = int(round(px)) if px else None
    Q = int(round(py)) if py else None

    def choose(n, period, clean_1d):
        """size & start along one axis: as many whole repeats as fit, inside clean cloth if possible"""
        if period:
            reps = max(1, (n - o) // period)
            size = reps * period
        else:
            reps, size = 1, n - o
        best, bs = -1, 0
        for s0 in range(0, n - size - o + 1):
            sc = clean_1d[s0:s0 + size + o].sum() - 0.02 * abs(s0 - (n - size - o) / 2)
            if sc > best:
                best, bs = sc, s0
        return size, bs, reps

    if P is None and Q is None:
        # plain cloth: use the biggest clean rectangle
        x0, y0, cw, ch = largest_rect(clean)
        sub = img[y0:y0 + ch, x0:x0 + cw]
        tw, th = cw - o, ch - o
        gray = cv2.cvtColor(sub, cv2.COLOR_BGR2GRAY)
        tw += _best_shift(gray[:, :o], gray, tw, 1)
        th += _best_shift(gray[:o, :], gray, th, 0)
        rx = ry = 1
    else:
        col_clean = (clean > 0).mean(axis=0)
        row_clean = (clean > 0).mean(axis=1)
        tw, x0, rx = choose(w, P, col_clean)
        th, y0, ry = choose(h, Q, row_clean)
        if P is None:
            gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
            tw += _best_shift(gray[y0:y0 + th, x0:x0 + o], gray[y0:y0 + th], x0 + tw, 1)
        if Q is None:
            gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
            th += _best_shift(gray[y0:y0 + o, x0:x0 + tw], gray[:, x0:x0 + tw], y0 + th, 0)
        sub = img[y0:y0 + th + o, x0:x0 + tw + o]
    sub = sub.astype(np.float32)
    ramp = np.linspace(0, 1, o, dtype=np.float32)
    ramp = ramp * ramp * (3 - 2 * ramp)
    t = sub[:, :tw].copy()
    t[:, :o] = sub[:, :o] * ramp[None, :, None] + sub[:, tw:tw + o] * (1 - ramp)[None, :, None]
    bottom = sub[th:th + o, :tw].copy()
    bottom[:, :o] = sub[th:th + o, :o] * ramp[None, :, None] + sub[th:th + o, tw:tw + o] * (1 - ramp)[None, :, None]
    t2 = t[:th].copy()
    t2[:o] = t[:o] * ramp[:, None, None] + bottom * (1 - ramp)[:, None, None]
    return np.clip(t2, 0, 255).astype(np.uint8), (tw, th), (rx, ry)


def palette(bgr: np.ndarray, k: int = 3):
    """Dominant colours (hex, share) – ground colour first."""
    small = cv2.resize(cv2.GaussianBlur(bgr, (0, 0), 2), (96, 72), interpolation=cv2.INTER_AREA)
    lab = cv2.cvtColor(small, cv2.COLOR_BGR2LAB).reshape(-1, 3).astype(np.float32)
    crit = (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 40, 0.3)
    _, labels, centers = cv2.kmeans(lab, k, None, crit, 4, cv2.KMEANS_PP_CENTERS)
    counts = np.bincount(labels.ravel(), minlength=k).astype(np.float32)
    order = np.argsort(-counts)
    out = []
    for i in order:
        c = cv2.cvtColor(centers[i].reshape(1, 1, 3).astype(np.uint8), cv2.COLOR_LAB2BGR)[0, 0]
        out.append(("#%02x%02x%02x" % (int(c[2]), int(c[1]), int(c[0])), float(counts[i] / counts.sum())))
    return out

