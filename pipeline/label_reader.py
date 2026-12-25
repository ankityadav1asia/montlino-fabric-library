"""Read the paper label on a swatch photo.

Two readers, same output:
  * local  – RapidOCR (PP-OCR ONNX models, CPU, free).  Reliable for the big lines (code and
             name); the small composition line needs a sharp photo.
  * claude – Claude vision via the Anthropic API (set ANTHROPIC_API_KEY).  Reads everything on
             the label, including small print.  See read_label_claude().

Whatever the reader returns is validated (code pattern, fibre percentages must total 100) and
anything that fails validation is marked for human review instead of being published silently.
"""
from __future__ import annotations
import re
import difflib

FIBRES = ["WOOL", "LINEN", "SILK", "LYCRA", "COTTON", "CASHMERE", "MOHAIR", "POLYESTER", "VISCOSE",
          "ELASTANE", "NYLON", "BAMBOO", "TERRY", "RAYON", "ALPACA", "MERINO", "POLY"]

SEED_VOCAB = """
OPULENT TANGERINE SAND DUNE MONSOON GREY GRAY LUSH TURQUOISE MARINE CORAL BLUE MOROCCAN CHERRY BLOSSOM
STEEL LIGHT DARK HOPSACK WINDOWPANE PLAID CHECK CHECKS STRIPE STRIPES PINSTRIPE HERRINGBONE HOUNDSTOOTH TWILL
NAVY BLACK WHITE IVORY CREAM CHARCOAL BROWN OLIVE GREEN RED BURGUNDY MAROON WINE PINK ROSE LILAC PURPLE
MUSTARD YELLOW ORANGE RUST BEIGE KHAKI CAMEL TAUPE SILVER TEAL AQUA SKY ROYAL MIDNIGHT ICE STONE PEARL
GLEN TARTAN BIRDSEYE SHARKSKIN FLANNEL TWEED SOLID PLAIN MELANGE MICRO BOLD CLASSIC AND
""".split()

_DIGIT_FIX = str.maketrans({"O": "0", "Q": "0", "D": "0", "I": "1", "L": "1", "T": "1", "Z": "2", "S": "5", "B": "8", "G": "6"})


def _edit(a: str, b: str) -> int:
    if abs(len(a) - len(b)) > 2:
        return 9
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def segment_name(raw: str, vocab: list[str]):
    """'MOROCCANBLUEWINOOWPANE' → ('Moroccan Blue Windowpane', confident?).
    Dynamic-programming word segmentation against the fabric vocabulary, tolerating one OCR
    error per word."""
    s = re.sub(r"[^A-Z]", "", raw.upper())
    if not s:
        return None, False
    vocab = sorted(set(w.upper() for w in vocab if len(w) >= 3), key=len, reverse=True)
    n = len(s)
    INF = 10 ** 6
    best = [(INF, None)] * (n + 1)
    best[0] = (0, None)
    for i in range(n):
        if best[i][0] >= INF:
            continue
        for w in vocab:
            for L in (len(w), len(w) - 1, len(w) + 1):
                if L < 3 or i + L > n:
                    continue
                d = _edit(s[i:i + L], w)
                tol = 0 if len(w) <= 3 else (1 if len(w) <= 7 else 2)
                if d <= tol:
                    c = best[i][0] + d * 3 + 1
                    if c < best[i + L][0]:
                        best[i + L] = (c, (i, w))
    if best[n][0] >= INF:
        return raw.title().strip(), False
    words, k = [], n
    while k > 0:
        i, w = best[k][1]
        words.append(w)
        k = i
    return " ".join(w.title() for w in reversed(words)), True


def parse_code(text: str, prefixes=()):
    """'WLS - 02', 'WLS-O8', 'WLSO4', 'WLS.-.O6' → 'WLS-02' …  `prefixes` = collections already known;
    only for those is a missing or misread dash accepted."""
    up = text.upper().strip()
    m = re.search(r"\b([A-Z]{2,4})\s*[-–—_. ]+\s*([0-9OQDILTZSBG]{1,3})\b", up)
    if not m:
        for pre in prefixes:
            t = re.sub(r"[^A-Z0-9]", "", up)
            if t.startswith(pre) and 1 <= len(t) - len(pre) <= 3:
                rest = t[len(pre):]
                if len(rest) == 3 and rest[0] in "LI1T":       # the dash itself was read as a letter
                    rest = rest[1:]
                if re.fullmatch(r"[0-9OQDILTZSBG]{1,3}", rest):
                    m = (pre, rest)
                    break
        if not m:
            return None
        pre, num = m
    else:
        pre, num = m.group(1), m.group(2)
    num = num.translate(_DIGIT_FIX)
    return f"{pre}-{int(num):02d}" if num.isdigit() else None


def parse_composition(text: str):
    """'7B%WOOL T1%LINEN 8%SILK 3%LYCRA' → '78% Wool 11% Linen 8% Silk 3% Lycra'.
    Look-alike characters are repaired, but the result is only accepted if every fibre is known and
    the percentages total exactly 100 – otherwise None (a person fills it in)."""
    num_ = r"([0-9OQDILTZSBG]{1,3})\s*%\s*"
    exact = num_ + "(" + "|".join(sorted(FIBRES, key=len, reverse=True)) + ")"
    loose = num_ + r"([A-Z]{3,10}?)(?=[^A-Z]|[0-9OQDILTZSBG]{1,2}\s*%|$)"      # fibre name itself misread
    for pattern in (exact, loose):
        out = []
        for num, fib in re.findall(pattern, text.upper()):
            match = difflib.get_close_matches(fib, FIBRES, n=1, cutoff=0.7)
            num = num.translate(_DIGIT_FIX)
            if not match or not num.isdigit():
                out = []
                break
            out.append((int(num), match[0].title()))
        if len(out) > 1 and sum(q for q, _ in out) == 100 or out == [(100, out[0][1] if out else "")]:
            return " ".join(f"{q}% {f}" for q, f in out)
    return None


def parse_width_finish(text: str):
    up = text.upper()
    width = finish = None
    m = re.search(r"\b([4-6][0-9])\s*(?:INCH|IN\b|\")", up)
    if m:
        width = f"{m.group(1)} inch"
    m = re.search(r"/\s*([A-Z ]+FINISH)", up)
    if m:
        finish = m.group(1).strip().capitalize()
    return width, finish


_engine = None


def read_label_local(label_bgr, vocab: list[str], prefixes=()) -> dict:
    """RapidOCR reader.  The label is read at several enlargements and the readings are compared:
    a field counts as confident only when at least two readings agree and none is more popular.
    Returns dict(code, code_confident, name, name_confident, composition, width, finish, raw, reader)."""
    from collections import Counter
    global _engine
    empty = dict(code=None, code_confident=False, name=None, name_confident=False, composition=None, width=None,
                 finish=None, raw=[], reader="none")
    try:
        from rapidocr_onnxruntime import RapidOCR
    except Exception:                                    # OCR is optional
        return empty
    import cv2
    if _engine is None:
        _engine = RapidOCR()
    w = label_bgr.shape[1]
    votes = {k: Counter() for k in ("code", "name", "composition", "width", "finish")}
    raw, fallback = [], None
    for target in (700, 950, 1250):
        f = max(1.0, target / w)
        res, _ = _engine(cv2.resize(label_bgr, None, fx=f, fy=f, interpolation=cv2.INTER_CUBIC))
        lines = [r[1] for r in (res or [])]
        raw.append(lines)
        idx = next((i for i, ln in enumerate(lines) if parse_code(ln, prefixes)), None)
        if idx is not None:
            votes["code"][parse_code(lines[idx], prefixes)] += 1
            if idx + 1 < len(lines):
                nm, ok = segment_name(lines[idx + 1], vocab)
                if ok:
                    votes["name"][nm] += 1
                else:
                    fallback = fallback or nm
        for i, ln in enumerate(lines):
            for cand in (ln, " ".join(lines[i:i + 2])):
                c = parse_composition(cand)
                if c:
                    votes["composition"][c] += 1
                    break
            wd, fn = parse_width_finish(ln)
            if wd:
                votes["width"][wd] += 1
            if fn:
                votes["finish"][fn] += 1

    def pick(key):
        top = votes[key].most_common(2)
        if not top:
            return None, False
        return top[0][0], top[0][1] >= 2 and (len(top) == 1 or top[0][1] > top[1][1])
    code, code_ok = pick("code")
    name, name_ok = pick("name")
    return dict(code=code, code_confident=code_ok, name=name or fallback, name_confident=name_ok,
                composition=pick("composition")[0], width=pick("width")[0], finish=pick("finish")[0],
                raw=raw, reader="rapidocr")


# ----------------------------------------------------------------------------- Claude vision reader
LABEL_SCHEMA = {
    "type": "object",
    "properties": {
        "code": {"type": "string", "description": "Fabric code exactly as printed, e.g. WLS-02. Empty string if unreadable."},
        "name": {"type": "string", "description": "Fabric name in Title Case, e.g. Opulent Tangerine Windowpane."},
        "composition": {"type": "string", "description": "Fibre percentages, e.g. 78% Wool 11% Linen 8% Silk 3% Lycra."},
        "width": {"type": "string", "description": "Cloth width, e.g. 58 inch."},
        "finish": {"type": "string", "description": "Finish, e.g. Biella finish."},
        "legible": {"type": "boolean", "description": "False if any field had to be guessed."},
    },
    "required": ["code", "name", "composition", "width", "finish", "legible"],
    "additionalProperties": False,
}

LABEL_PROMPT = (
    "This is a close-up of the paper label stuck on a suiting-fabric swatch. Transcribe what is printed on it. "
    "The label normally has four lines: fabric code (letters, dash, number), fabric name, fibre composition "
    "(percentages that total 100) and width / finish. Copy the text as printed; do not correct or complete it. "
    "If a field cannot be read, return an empty string for it and set legible to false."
)


def read_label_claude(label_bgr, model: str | None = None) -> dict:
    """Read the label with Claude vision (optional; needs `pip install anthropic` and credentials:
    `ant auth login` or ANTHROPIC_API_KEY).  Returns the same dict shape as read_label_local.

    NOTE: this path was written against the documented Messages API but has not been exercised
    in the prototype build (no API credentials were available) – run one photo through it first.
    """
    import base64
    import json
    import os
    import cv2
    import anthropic

    h, w = label_bgr.shape[:2]
    scale = max(1.0, 900.0 / w)                       # small print reads better upscaled
    big = cv2.resize(label_bgr, None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)
    ok, buf = cv2.imencode(".png", big)
    if not ok:
        raise RuntimeError("could not encode label image")
    data = base64.standard_b64encode(buf.tobytes()).decode("utf-8")
    client = anthropic.Anthropic()
    empty = dict(code=None, name=None, name_confident=False, composition=None, width=None, finish=None, raw=[], reader="claude")
    try:
        response = client.beta.messages.create(
            model=model or os.environ.get("MONTLINO_LABEL_MODEL", "claude-opus-5-6"),
            max_tokens=16000,
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",
            output_config={"effort": "low", "format": {"type": "json_schema", "schema": LABEL_SCHEMA}},
            messages=[{"role": "user", "content": [
                {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": data}},
                {"type": "text", "text": LABEL_PROMPT},
            ]}],
        )
    except anthropic.RateLimitError:
        return dict(empty, error="rate limited")
    except anthropic.APIStatusError as e:
        return dict(empty, error=f"API error {e.status_code}")
    except anthropic.APIConnectionError:
        return dict(empty, error="network error")
    if response.stop_reason != "end_turn":            # refusal, max_tokens, schema_enforcement_failed …
        return dict(empty, error=f"no usable output ({response.stop_reason})")
    try:
        out = json.loads(next(b.text for b in reversed(response.content) if b.type == "text"))
    except (StopIteration, json.JSONDecodeError):
        return dict(empty, error="unparseable reply")
    # the model's answer is still validated like any other reader's
    code = parse_code(out.get("code", ""))
    comp = parse_composition(out.get("composition", ""))
    width, finish = parse_width_finish(f"{out.get('width', '')} / {out.get('finish', '')}")
    name = " ".join(out.get("name", "").split()).title() or None
    return dict(code=code, code_confident=bool(code) and bool(out.get("legible")), name=name,
                name_confident=bool(name) and bool(out.get("legible")), composition=comp,
                width=width or (out.get("width") or None), finish=finish or (out.get("finish") or None),
                raw=[json.dumps(out)], reader="claude")


def read_label(label_bgr, vocab: list[str], reader: str = "auto", prefixes=()) -> dict:
    """reader: 'local' | 'claude' | 'auto' (Claude when credentials exist, else local OCR).
    In 'auto' mode Claude is only consulted when the free local OCR cannot validate every field."""
    import os
    local = read_label_local(label_bgr, vocab, prefixes) if reader in ("local", "auto") else {}
    complete = bool(local.get("code_confident") and local.get("name_confident") and local.get("composition"))
    want_claude = reader == "claude" or (reader == "auto" and not complete and bool(
        os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_AUTH_TOKEN")))
    if not want_claude:
        return local
    try:
        res = read_label_claude(label_bgr)
    except Exception as e:                               # missing package, credentials …
        res = {"error": str(e)}
    if res.get("code") or res.get("name"):
        return res
    return local or res
