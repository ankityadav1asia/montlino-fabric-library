#!/usr/bin/env python3
"""Builds the suit-builder "model pack" (site/model/) from a real 3D figure in a suit.

    python3 -m venv .venv3d && .venv3d/bin/pip install bpy numpy scipy opencv-python-headless pillow
    .venv3d/bin/python pipeline/build_model_3d.py --work /tmp/montlino-model

What it does
  * downloads one avatar of the Microsoft Rocketbox library (Business_Male_03, MIT licence, see
    site/model/LICENSE-Rocketbox.txt) into the work folder.  The avatar's files are never copied into the site;
    only pictures rendered from it are.
  * poses it like a shop-window photograph: arms relaxed, waist and trouser legs slightly tailored, lapels lifted,
    pressed crease, real hair strands.
  * unwraps every panel of the suit (fronts, sleeves, lapels, legs) to true centimetres with an as-rigid-as-possible
    unwrap, so a windowpane check keeps its real size and stays straight, and meets at the front closure.
  * renders with Blender Cycles on the CPU and writes
        base.jpg            finished picture, neutral grey cloth (without buttons, they are an overlay)
        maps.png            R jacket coverage, G trouser coverage, B light (128 = 1.0)
        uv_u.png, uv_v.png  cloth coordinate in cm, 16 bit in R,G: value = (cm + uv_offset_cm) * uv_scale
        overlays/*.png      ties, pocket square, one/two/three buttons (full-size transparent pictures)
        peak/               only with --peak (experimental): the same four pictures with a peak lapel
        model.json          sizes, scale and the style options above
  The browser (site/assets/js/builder.js) and pipeline/render_look.py then only do
        pixel = base * (1 - coverage) + fabric(u, v) * light * coverage,  overlays on top.

About a quarter of an hour on three CPU threads; --draft gives a small preview pack in two minutes.
pipeline/build_model.py (the drawn figure) needs no 3D software and stays as the fallback; both write the same files,
so run only the one you want.
"""

from __future__ import annotations
import argparse
import json
import math
import os
import urllib.request
from pathlib import Path

import bpy
import cv2
import numpy as np
import scipy.sparse as sp
import scipy.sparse.linalg as spl
from mathutils import Matrix, Vector
from PIL import Image
from scipy.interpolate import LinearNDInterpolator
from scipy.ndimage import gaussian_filter

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "site" / "model"
AVATAR = "https://raw.githubusercontent.com/microsoft/Microsoft-Rocketbox/master/Assets/Avatars/Professions/Business_Male_03/"
FILES = {
    "model.fbx": "Export/Business_Male_03.fbx",
    **{
        f"{t}.tga": f"Textures/m020_{t}.tga"
        for t in ("body_color", "body_normal", "head_color", "head_normal", "head_specular", "body_specular", "opacity_color")
    },
}
WORK = SRC = ""  # work folder and avatar folder, set in main()


# ----------------------------------------- 1. textures: remove what the avatar's own suit baked in
def prep(out):
    os.makedirs(out, exist_ok=True)
    im = cv2.imdecode(np.fromfile(SRC + "body_normal.tga", np.uint8), 1)
    if im is None:
        im = np.array(Image.open(SRC + "body_normal.tga").convert("RGB"))[..., ::-1]
    nrm = im[..., ::-1].astype(np.float32) / 127.5 - 1
    s = np.stack([nrm[..., 0], nrm[..., 1]], -1) / np.maximum(nrm[..., 2:3], 0.2)
    H = s.shape[0]
    # inpaint baked-in jacket buttons, buttonholes and cuff buttons
    m = np.zeros((H, H), np.uint8)
    for x, y in ((1039, 1310), (1043, 1462)):
        cv2.circle(m, (x, y), 19, 255, -1)
        cv2.rectangle(m, (x, y - 9), (x + 32, y + 9), 255, -1)
    for x in (262, 1788):
        cv2.rectangle(m, (x - 18, 1524), (x + 18, 1622), 255, -1)
    k = m > 0
    w = (~k).astype(np.float32)
    f = np.stack([cv2.GaussianBlur(s[..., i] * w, (0, 0), 9) / np.maximum(cv2.GaussianBlur(w, (0, 0), 9), 1e-3) for i in (0, 1)], -1)
    a = cv2.GaussianBlur(k.astype(np.float32), (0, 0), 2)[..., None]
    a = np.maximum(a, k[..., None])
    s = s * (1 - a) + f * a
    # jacket/trouser area: remove the woven-in pinstripe ribs (fabric tiles bring their own texture), keep folds and seams
    sm = np.stack([cv2.bilateralFilter(s[..., i], 0, 0.16, 3.2) for i in (0, 1)], -1)
    hands = np.zeros((H, H), np.float32)
    hands[1690:] = 1
    cv2.fillPoly(
        hands, [np.int32([(930, 900), (1120, 900), (1110, 1060), (1060, 1185), (1024, 1262), (985, 1185), (940, 1060)])], 1.0
    )  # hands, shoes, tie, shirt front untouched
    hands = cv2.GaussianBlur(hands, (0, 0), 3)[..., None]
    s = sm * (1 - hands) + s * hands
    np.save(out + "slope.npy", s.astype(np.float32))
    nz = 1 / np.sqrt(1 + (s**2).sum(-1))
    o = np.stack([s[..., 0] * nz, s[..., 1] * nz, nz], -1)
    cv2.imwrite(out + "body_normal.png", ((o * 0.5 + 0.5) * 65535).round().astype(np.uint16)[..., ::-1])
    # seam lines (drawn over the avatar's own seams so they also read on dark cloth)
    g = np.zeros((H * 2, H * 2), np.uint8)

    def L(p, w=3):
        cv2.polylines(g, [np.int32(np.array(p, float) * 2)], False, 255, w, cv2.LINE_AA)

    dart = [(1196, 1185), (1190, 1240), (1184, 1310), (1178, 1400), (1174, 1428)]
    L(dart)
    L([(2048 - x - 2, y) for x, y in dart])
    L([(1120, 1115), (1176, 1108), (1232, 1093), (1234, 1122), (1180, 1133), (1122, 1140)])
    flap = [
        (1164, 1430),
        (1163, 1470),
        (1165, 1490),
        (1174, 1500),
        (1240, 1510),
        (1306, 1517),
        (1314, 1506),
        (1314, 1456),
        (1240, 1442),
        (1164, 1430),
    ]
    L(flap)
    L([(2047 - x, y) for x, y in flap])
    gorge = [(1256, 574), (1280, 577), (1303, 582)]
    L(gorge)
    L([(2047 - x, y) for x, y in gorge])
    L([(1303, 617), (1322, 621)], 2)  # collar seam, lapel buttonhole
    g = cv2.resize(g, (H, H), interpolation=cv2.INTER_AREA)
    cv2.imwrite(out + "seams.png", g)


# -------------------------------------------------------- 2. mesh, panels, cloth coordinates, pose
def load(levels=2):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.fbx(filepath=SRC + "model.fbx")
    arm = [o for o in bpy.data.objects if o.type == "ARMATURE"][0]
    ob = [o for o in bpy.data.objects if o.type == "MESH"][0]
    bpy.context.view_layer.objects.active = ob
    ob.select_set(True)
    me = ob.data
    if me.has_custom_normals:
        bpy.ops.mesh.customdata_custom_splitnormals_clear()
    # island id per face as an attribute (survives subdivision)
    isl = islands(me)
    at = me.attributes.new("isl", "INT", "FACE")
    at.data.foreach_set("value", isl.astype(np.int32))
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.mesh.tris_convert_to_quads(face_threshold=math.radians(50), shape_threshold=math.radians(50), uvs=True, materials=True)
    bpy.ops.object.mode_set(mode="OBJECT")
    me.polygons.foreach_set("use_smooth", [True] * len(me.polygons))
    if "sharp_edge" in me.attributes:
        me.attributes.remove(me.attributes["sharp_edge"])
    # keep the head as modelled (facial features are exact) and keep lapel corners crisp
    ei = np.zeros(len(me.polygons), np.int32)
    me.attributes["isl"].data.foreach_get("value", ei)
    mi = np.zeros(len(me.polygons), np.int32)
    me.polygons.foreach_get("material_index", mi)
    cr = np.zeros(len(me.edges), np.float32)
    le = np.zeros(len(me.loops), np.int32)
    me.loops.foreach_get("edge_index", le)
    for p in me.polygons:
        k = 1.0 if mi[p.index] > 0 else (1.0 if ei[p.index] in (13, 14) else 1.0 if ei[p.index] in (16, 17, 27) else 0)
        if k:
            for l in p.loop_indices:
                cr[le[l]] = max(cr[le[l]], k)
    at = me.attributes.new("crease_edge", "FLOAT", "EDGE")
    at.data.foreach_set("value", cr)
    m = ob.modifiers.new("ss", "SUBSURF")
    m.levels = levels
    m.render_levels = levels
    m.uv_smooth = "PRESERVE_BOUNDARIES"
    m.boundary_smooth = "PRESERVE_CORNERS"
    bpy.ops.object.modifier_move_to_index(modifier="ss", index=0)
    bpy.ops.object.modifier_apply(modifier="ss")
    return arm, ob


def islands(me):
    """number the UV islands, largest first: they are the pattern pieces of the suit"""
    F = [tuple(p.vertices) for p in me.polygons]
    UV = np.array([l.uv for l in me.uv_layers[0].data])
    LS = [(p.loop_start, p.loop_total) for p in me.polygons]
    fp = list(range(len(F)))

    def ff(a):
        while fp[a] != a:
            fp[a] = fp[fp[a]]
            a = fp[a]
        return a

    ed = {}
    for i, f in enumerate(F):
        s, t = LS[i]
        for k in range(t):
            a, b = (f[k], s + k), (f[(k + 1) % t], s + (k + 1) % t)
            if a[0] > b[0]:
                a, b = b, a
            key = (a[0], b[0], tuple(np.round(UV[a[1]], 4)), tuple(np.round(UV[b[1]], 4)))
            if key in ed:
                fp[ff(i)] = ff(ed[key])
            else:
                ed[key] = i
    r = np.array([ff(i) for i in range(len(F))])
    il = {s: k for k, s in enumerate(sorted(set(r), key=lambda s: -np.sum(r == s)))}
    r = np.array([il[s] for s in r])
    return r


def arap(P, T, X0, it=30, lam=0.0):
    """P (n,3) cm, T (m,3) tris, X0 (n,2) initial cm coordinates. Returns X (n,2) minimising stretch with grain near the initial frame"""
    e1 = P[T[:, 1]] - P[T[:, 0]]
    e2 = P[T[:, 2]] - P[T[:, 0]]
    l1 = np.linalg.norm(e1, axis=1)
    nrm = np.cross(e1, e2)
    a2 = np.linalg.norm(nrm, axis=1)
    ok = a2 > 1e-7
    T = T[ok]
    e1 = e1[ok]
    e2 = e2[ok]
    l1 = l1[ok]
    a2 = a2[ok]
    bx = e1 / l1[:, None]
    by = e2 - (e2 * bx).sum(1)[:, None] * bx
    by /= np.maximum(np.linalg.norm(by, axis=1), 1e-9)[:, None]
    q = np.zeros((len(T), 3, 2))
    q[:, 1, 0] = l1
    q[:, 2, 0] = (e2 * bx).sum(1)
    q[:, 2, 1] = (e2 * by).sum(1)
    # gradient operator: grad f = sum_i f_i * g_i ; g_i (2,)
    D = np.stack([q[:, 1] - q[:, 0], q[:, 2] - q[:, 0]], 1)
    Di = np.linalg.inv(D)  # rows: edges
    g = np.zeros((len(T), 3, 2))
    g[:, 1] = Di[:, :, 0]
    g[:, 2] = Di[:, :, 1]
    g[:, 0] = -g[:, 1] - g[:, 2]
    ar = a2 / 2
    m = len(T)
    n = len(P)
    r = np.repeat(np.arange(m), 3)
    c = T.ravel()
    w = np.sqrt(ar)
    Gx = sp.csr_matrix(((g[:, :, 0] * w[:, None]).ravel(), (r, c)), (m, n))
    Gy = sp.csr_matrix(((g[:, :, 1] * w[:, None]).ravel(), (r, c)), (m, n))
    L = (Gx.T @ Gx + Gy.T @ Gy + 1e-9 * sp.eye(n)).tocsc()
    lu = spl.splu(L)
    X = X0.copy()

    def jac(X):
        return np.einsum("tiu,tix->tux", X[T], g)  # d(uv)/d(local xy)

    J0 = jac(X0)
    U, S, Vt = np.linalg.svd(J0)
    R0 = U @ Vt
    for k in range(it):
        J = jac(X) + lam * R0
        U, S, Vt = np.linalg.svd(J)
        R = U @ Vt
        neg = np.linalg.det(R) * np.linalg.det(R0) < 0
        if neg.any():
            U[neg, :, 1] *= -1
            R = U @ Vt
        X = np.stack([lu.solve(Gx.T @ (R[:, d, 0] * w) + Gy.T @ (R[:, d, 1] * w)) for d in range(2)], 1)
    S = np.linalg.svd(jac(X), compute_uv=False)
    return X - X.mean(0) + X0.mean(0), S, ar


def getco(me, mw=None):
    c = np.zeros(len(me.vertices) * 3)
    me.vertices.foreach_get("co", c)
    c = c.reshape(-1, 3)
    if mw is not None:
        c = c @ np.array(mw.to_3x3()).T + np.array(mw.translation)
    return c


def setco(me, c):
    me.vertices.foreach_set("co", c.astype(np.float32).ravel())
    me.update()


PIECES = [
    "none",
    "frontR",
    "frontL",
    "back",
    "sleeveL",
    "sleeveR",
    "lapelL",
    "lapelR",
    "inner",
    "legL",
    "legR",
    "shirt",
    "tie",
    "knot",
    "hand",
    "shoe",
    "head",
    "hair",
]
PID = {n: i for i, n in enumerate(PIECES)}


def assign_pieces(me):
    """face -> piece id, from the avatar's own UV islands"""
    nf = len(me.polygons)
    isl = np.zeros(nf, np.int32)
    me.attributes["isl"].data.foreach_get("value", isl)
    mi = np.zeros(nf, np.int32)
    me.polygons.foreach_get("material_index", mi)
    uv = np.zeros(len(me.loops) * 2)
    me.uv_layers[0].data.foreach_get("uv", uv)
    uv = uv.reshape(-1, 2)
    ls = np.zeros(nf, np.int32)
    me.polygons.foreach_get("loop_start", ls)
    c = uv[ls[:, None] + np.arange(4)].mean(1)
    p = np.full(nf, PID["inner"])
    b = isl == 3
    p[b] = PID["back"]
    p[b & (c[:, 1] < 0.573) & (c[:, 0] < 0.4965)] = PID["frontR"]
    p[b & (c[:, 1] < 0.573) & (c[:, 0] >= 0.4965)] = PID["frontL"]
    for i, n in {
        6: "sleeveL",
        7: "sleeveR",
        13: "lapelL",
        14: "lapelR",
        4: "legL",
        5: "legR",
        16: "shirt",
        17: "shirt",
        19: "shirt",
        20: "shirt",
        27: "shirt",
        22: "tie",
        33: "tie",
        15: "knot",
        1: "hand",
        2: "hand",
        8: "shoe",
        9: "shoe",
        25: "shoe",
        26: "shoe",
    }.items():
        p[isl == i] = PID[n]
    p[mi == 1] = PID["head"]
    p[mi == 2] = PID["hair"]
    at = me.attributes.new("piece", "INT", "FACE")
    at.data.foreach_set("value", p.astype(np.int32))
    return p, uv, ls


def cloth_uv(me, rest_cm, pid, uv, ls):
    """Unwrap every panel to real centimetres (ARAP, started from the avatar's own upright UV island)."""
    lv = np.zeros(len(me.loops), np.int32)
    me.loops.foreach_get("vertex_index", lv)
    out = np.zeros((len(me.loops), 2))
    info = {}
    for n in ("frontR", "frontL", "back", "sleeveL", "sleeveR", "lapelL", "lapelR", "inner", "legL", "legR"):
        f = np.where(pid == PID[n])[0]
        L = ls[f][:, None] + np.arange(4)
        key = np.round(uv[L.ravel()] * 1e5).astype(np.int64)
        k = np.column_stack([lv[L.ravel()], key])
        _, first, inv = np.unique(k, axis=0, return_index=True, return_inverse=True)
        inv = inv.ravel()
        vi = lv[L.ravel()][first]
        P = rest_cm[vi]
        U0 = uv[L.ravel()][first] * [1, -1]
        Q = inv.reshape(-1, 4)
        T = np.vstack([Q[:, [0, 1, 2]], Q[:, [0, 2, 3]]])
        a3 = np.linalg.norm(np.cross(P[T[:, 1]] - P[T[:, 0]], P[T[:, 2]] - P[T[:, 0]]), axis=1).sum()
        d1 = U0[T[:, 1]] - U0[T[:, 0]]
        d2 = U0[T[:, 2]] - U0[T[:, 0]]
        a2 = abs(d1[:, 0] * d2[:, 1] - d1[:, 1] * d2[:, 0]).sum()
        X0 = U0 * math.sqrt(a3 / max(a2, 1e-12))
        if n == "inner":
            X = X0
            S = np.ones((len(T), 2))
            ar = np.ones(len(T))
        else:
            X, S, ar = arap(P, T, X0, it=40, lam=0.35)
        print(
            f"  panel {n:8s} faces {len(f):5d} stretch p5/p50/p95 max {np.percentile(S[:,0],[5,50,95]).round(2)} min {np.percentile(S[:,1],[5,50,95]).round(2)}"
        )
        out[L.ravel()] = X[inv]
        info[n] = (vi, X)
    return out, info


def rot_world(arm, bone, axis, deg):
    pb = arm.pose.bones[bone]
    M = arm.matrix_world @ pb.matrix
    h = M.to_translation()
    R = Matrix.Translation(h) @ Matrix.Rotation(math.radians(deg), 4, Vector(axis)) @ Matrix.Translation(-h)
    pb.matrix = arm.matrix_world.inverted() @ (R @ M)
    bpy.context.view_layer.update()


def bone_pos(arm, b):
    return np.array((arm.matrix_world @ arm.pose.bones[b].matrix).to_translation())


def pose(arm, cfg):
    for s, sg in (("L", 1), ("R", -1)):
        c = {**cfg, **cfg.get(s, {})}
        rot_world(arm, f"Bip01 {s} Clavicle", (0, 1, 0), sg * c.get("clav", 0))

        # aim the upper arm, forearm and hand along wanted directions (x outwards, y front = -, z up)
        def aim(b, child, d):
            a = bone_pos(arm, child) - bone_pos(arm, b)
            a /= np.linalg.norm(a)
            d = np.array(d, float) * [sg, 1, 1]
            d /= np.linalg.norm(d)
            ax = np.cross(a, d)
            an = math.degrees(math.atan2(np.linalg.norm(ax), a @ d))
            if an > 0.01:
                rot_world(arm, b, ax / np.linalg.norm(ax), an)

        U, F, H, K = (f"Bip01 {s} {k}" for k in ("UpperArm", "Forearm", "Hand", "Finger2"))
        aim(U, F, c["upper"])
        aim(F, H, c["fore"])
        rot_world(arm, F, bone_pos(arm, H) - bone_pos(arm, F), sg * c.get("fore_twist", 0))
        aim(H, K, c["hand"])
        d = bone_pos(arm, K) - bone_pos(arm, H)
        rot_world(arm, H, d / np.linalg.norm(d), sg * c.get("hand_twist", 0))
        # curl fingers around the knuckle axis
        for f in range(1, 5):
            k1, k4 = bone_pos(arm, f"Bip01 {s} Finger1"), bone_pos(arm, f"Bip01 {s} Finger4")
            ax = k4 - k1
            ax /= np.linalg.norm(ax)
            for j, suf in enumerate(("", "1", "2")):
                rot_world(arm, f"Bip01 {s} Finger{f}{suf}", ax, sg * c["curl"][j] * (1 + 0.12 * (f - 1)))
        # close the spread
        for f, a in zip(range(1, 5), c.get("spread", (0, 0, 0, 0))):
            h = bone_pos(arm, f"Bip01 {s} Hand")
            k1, k4 = bone_pos(arm, f"Bip01 {s} Finger1"), bone_pos(arm, f"Bip01 {s} Finger4")
            n = np.cross(k1 - h, k4 - h)
            n /= np.linalg.norm(n)
            rot_world(arm, f"Bip01 {s} Finger{f}", n, a)
        for b, ax, a in c.get("extra", []):
            rot_world(arm, f"Bip01 {s} {b}", np.array(ax) * [1, sg, sg], a)
    for b, ax, a in cfg.get("body", []):
        rot_world(arm, "Bip01 " + b, ax, a)


CFG = dict(
    clav=2,
    upper=(0.20, 0.02, -1),
    fore=(0.06, -0.26, -1),
    hand=(0.02, -0.12, -1),
    fore_twist=0,
    hand_twist=0,
    curl=(12, 22, 14),
    spread=(0, 0, 0, 0),
    body=[],
)


def look(sc, world=0.5):
    w = bpy.data.worlds.new("w")
    sc.world = w
    w.use_nodes = True
    bg = [x for x in w.node_tree.nodes if x.type == "BACKGROUND"][0]
    bg.inputs[0].default_value = (1, 1, 1, 1)
    bg.inputs[1].default_value = world


def area(sc, loc, size, power, tgt=(0, 0, 1.1), sy=None):
    l = bpy.data.lights.new("a", "AREA")
    l.size = size
    l.energy = power
    if sy:
        l.shape = "RECTANGLE"
        l.size_y = sy
    o = bpy.data.objects.new("a", l)
    sc.collection.objects.link(o)
    o.location = loc
    o.rotation_euler = (Vector(tgt) - Vector(loc)).to_track_quat("-Z", "Y").to_euler()
    return o


VIEWS = {
    "flapL": (0.16, 1.0, 0.24, 1),
    "flapR": (-0.16, 1.0, 0.24, 1),
    "hair": (0, 1.74, 0.2, 1.2),
    "eyes": (0, 1.67, 0.16, 1.4),
    "full": (0, 0.92, 2.0, 2 / 3),
    "chest": (0, 1.25, 0.62, 1),
    "face": (0, 1.68, 0.34, 1),
    "handL": (0.3, 0.85, 0.36, 1),
    "handR": (-0.3, 0.85, 0.36, 1),
    "legs": (0, 0.45, 1.0, 0.7),
    "shoL": (0.2, 1.38, 0.45, 1),
    "feet": (0, 0.12, 0.6, 1.3),
    "waist": (0, 1.0, 0.7, 1),
}


def camera(sc, view, res, dist=8.5):
    x, z, h, asp = VIEWS[view]
    c = bpy.data.cameras.new("c")
    co = bpy.data.objects.new("c", c)
    sc.collection.objects.link(co)
    sc.camera = co
    c.sensor_fit = "VERTICAL"
    c.sensor_height = 36
    c.lens = 36 * dist / h
    c.clip_end = 100
    co.location = (x, -dist, z)
    co.rotation_euler = (math.pi / 2, 0, 0)
    sc.render.resolution_y = res
    sc.render.resolution_x = int(res * asp)


def cycles(sc, spp, thr=3, denoise=True):
    sc.render.engine = "CYCLES"
    sc.cycles.samples = spp
    sc.cycles.use_denoising = denoise
    sc.render.threads_mode = "FIXED"
    sc.render.threads = thr
    sc.view_settings.view_transform = "Standard"
    sc.cycles.max_bounces = 6


def bsdf(name):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    return m, nt, [x for x in nt.nodes if x.type == "BSDF_PRINCIPLED"][0]


def tex(nt, path, data=False):
    t = nt.nodes.new("ShaderNodeTexImage")
    t.image = bpy.data.images.load(path, check_existing=True)
    if data:
        t.image.colorspace_settings.name = "Non-Color"
    return t


# ------------------------------------------------------------------------------------ 3. tailoring
CFG = dict(
    clav=2,
    upper=(0.17, 0.03, -1),
    fore=(0.045, -0.22, -1),
    hand=(0.0, -0.14, -1),
    fore_twist=8,
    hand_twist=30,
    curl=(6, 14, 9),
    spread=(0, 0, 0, 0),
    extra=[("Finger0", (0, 1, 0), -14)],
    body=[("L Thigh", (0, 1, 0), 1.6), ("R Thigh", (0, 1, 0), -1.6)],
    waist=0.055,
    taper=0.13,
    yaw=7,
    lapel_lift=0.0055,
    flap=0.42,
    hem_fwd=0.013,
)


def sculpt(c, fv, pid, cfg):
    """gentle tailoring of the posed figure: waist suppression and narrower trouser legs"""
    pv = np.zeros(len(c), np.int32)
    pv[fv.ravel()] = np.repeat(pid, 4)
    torso = np.isin(pv, [PID[k] for k in ("frontR", "frontL", "back", "lapelL", "lapelR", "shirt", "tie")]) & (abs(c[:, 0]) < 0.24)
    inn = (pv == PID["inner"]) & (abs(c[:, 0]) < 0.23)
    t = torso | inn
    z = c[:, 2]
    f = 1 - cfg["waist"] * np.exp(-(((z - 1.10) / 0.115) ** 2))
    c[t, 0] *= f[t]
    for n, sg in (("legL", 1), ("legR", -1)):
        L = pv == PID[n]
        zz = np.linspace(0.05, 0.95, 46)
        cx = np.array([np.median(c[L & (abs(z - q) < 0.03), 0]) for q in zz])
        cy = np.array([np.median(c[L & (abs(z - q) < 0.03), 1]) for q in zz])
        cx = np.convolve(np.pad(cx, 3, "edge"), np.ones(7) / 7, "valid")
        cy = np.convolve(np.pad(cy, 3, "edge"), np.ones(7) / 7, "valid")
        k = 1 - cfg["taper"] * np.clip((0.72 - z) / 0.5, 0, 1) ** 1.0
        X = np.interp(z, zz, cx)
        Y = np.interp(z, zz, cy)
        c[L, 0] = (X + (c[:, 0] - X) * k)[L]
        c[L, 1] = (c[:, 1] - cfg["hem_fwd"] * np.clip((0.20 - z) / 0.13, 0, 1) ** 1.5 * np.clip((Y + 0.01 - c[:, 1]) / 0.03, 0, 1))[L]
    return c


def free_cuffs(ob, fv, pid, rest):
    """sleeve ends and shirt cuffs follow the forearm only, so turning the hand does not wring the cloth"""
    vs = np.unique(fv[np.isin(pid, [PID["sleeveL"], PID["sleeveR"], PID["inner"], PID["shirt"]])])
    vs = [int(v) for v in vs if abs(rest[v, 0]) > 45]
    names = {g.index: g.name for g in ob.vertex_groups}
    for s in "LR":
        fa = ob.vertex_groups[f"Bip01 {s} Forearm"]
        hg = {i for i, n in names.items() if n.startswith((f"Bip01 {s} Hand", f"Bip01 {s} Finger"))}
        for v in vs:
            w = 0
            for g in ob.data.vertices[v].groups:
                if g.group in hg:
                    w += g.weight
            if w > 0:
                for i in hg:
                    ob.vertex_groups[i].remove([v])
                fa.add([v], w, "ADD")


def vert_normals(c, fv):
    n = np.cross(c[fv[:, 2]] - c[fv[:, 0]], c[fv[:, 3]] - c[fv[:, 1]])
    o = np.zeros_like(c)
    for k in range(4):
        np.add.at(o, fv[:, k], n)
    return o / np.maximum(np.linalg.norm(o, axis=1), 1e-12)[:, None]


def tailoring(c, fv, pid, uv, ls, cfg):
    """lift the lapels off the chest, sit the pocket flaps flat, drape the hems over the shoes"""
    n = vert_normals(c, fv)
    px = uv * [2048, -2048] + [0, 2048]
    L = ls[:, None] + np.arange(4)

    def vuv(f):
        v = fv[f].ravel()
        q = px[L[f]].reshape(-1, 2)
        return v, q

    d = np.zeros(len(c))
    for pn, mir in (("lapelL", 0), ("lapelR", 1)):
        v, q = vuv(pid == PID[pn])
        x = np.where(mir, 2047 - q[:, 0], q[:, 0])
        w = np.clip((x - 1258) / 26, 0, 1)
        w = np.sqrt(1 - (1 - w) ** 2)
        w *= np.clip((985 - q[:, 1]) / 70, 0, 1) * np.clip((q[:, 1] - 440) / 80, 0, 1)
        d[v] = np.maximum(d[v], w * cfg["lapel_lift"])
    c = c + n * d[:, None]
    # pocket flaps: keep their outline but let them lie close, measured from the smooth jacket surface around them
    from scipy.interpolate import RBFInterpolator as RBF

    for pn, mir in (("frontL", 0), ("frontR", 1)):
        v, q = vuv(pid == PID[pn])
        v, i = np.unique(v, return_index=True)
        q = q[i]
        x = np.where(mir, 2047 - q[:, 0], q[:, 0])
        y = q[:, 1]
        Q = np.column_stack([x, y])
        yt = 1433 + (x - 1163) * 0.133
        ye = 1491 + (x - 1165) * 0.215
        R = (x > 1155) & (x < 1328) & (y > yt - 9) & (y < ye + 16)
        ring = ~R & (x > 1100) & (x < 1392) & (y > 1370) & (y < 1600)
        base = RBF(Q[ring], c[v[ring]], kernel="thin_plate_spline", smoothing=5.0)
        B = base(Q[R])
        e = 1.0
        Bu = base(Q[R] + [e, 0]) - B
        Bv = base(Q[R] + [0, e]) - B
        m = np.cross(Bu, Bv)
        m /= np.linalg.norm(m, axis=1)[:, None]
        m *= np.sign((m * n[v[R]]).sum(1))[:, None]
        d = ((c[v[R]] - B) * m).sum(1)
        t = (c[v[R]] - B) - d[:, None] * m
        print("flap", pn, "offset mm", (np.percentile(d, [5, 50, 95]) * 1000).round(1))
        c[v[R]] = B + t + m * (d * cfg["flap"])[:, None]
    return c


def peak_lapel(c, cu, fv, pid, uv, ls):
    """re-cut the lapel: gorge lowered, corner drawn up and out into a peak (thin-plate warp inside the lapel panel)"""
    from scipy.interpolate import RBFInterpolator as RBF

    src = np.array(
        [
            (1257, 410),
            (1257, 480),
            (1257, 540),
            (1257, 620),
            (1257, 700),
            (1257, 800),
            (1257, 980),
            (1305, 430),
            (1308, 480),
            (1314, 515),
            (1302, 581),
            (1317, 558),
            (1346, 598),
            (1335, 680),
            (1322, 770),
            (1303, 840),
            (1285, 900),
            (1262, 975),
        ],
        float,
    )
    dst = src.copy()
    dst[9] = (1316, 520)
    dst[10] = (1295, 641)
    dst[11] = (1322, 611)
    dst[12] = (1362, 583)
    dst[13] = (1341, 682)
    warp = RBF(src, dst - src, kernel="thin_plate_spline")
    for pn, mir in (("lapelL", 0), ("lapelR", 1)):
        L = (ls[pid == PID[pn]][:, None] + np.arange(4)).ravel()
        v = fv[pid == PID[pn]].ravel()
        q = uv[L] * [2048, -2048] + [0, 2048]
        q[:, 0] = np.where(mir, 2047 - q[:, 0], q[:, 0])
        D = warp(q)
        u, i = np.unique(np.round(q, 2), axis=0, return_index=True)
        near = (u[:, 1] > 440) & (u[:, 1] < 860)
        ring = np.float32(
            [
                (1257, 405),
                (1305, 420),
                (1308, 480),
                (1314, 515),
                (1318, 558),
                (1302, 581),
                (1346, 598),
                (1335, 680),
                (1322, 770),
                (1303, 840),
                (1285, 900),
                (1262, 980),
                (1257, 980),
            ]
        ).reshape(-1, 1, 2)
        near &= (
            np.array([cv2.pointPolygonTest(ring, (float(a), float(b)), True) for a, b in u]) > 7
        )  # the turned-under edge is not part of the surface
        s = i[near]
        s = s[np.linspace(0, len(s) - 1, min(len(s), 420)).astype(int)]
        pos = RBF(q[s], c[v[s]], kernel="thin_plate_spline", smoothing=20.0)
        cl = RBF(q[s], cu[L[s]], kernel="thin_plate_spline", smoothing=20.0)
        mv = np.hypot(D[:, 0], D[:, 1]) > 0.4
        dp = np.zeros((len(L), 3))
        dc = np.zeros((len(L), 2))
        dp[mv] = pos((q + D)[mv]) - pos(q[mv])
        dc[mv] = cl((q + D)[mv]) - cl(q[mv])
        cu[L] += dc
        vi, k = np.unique(v, return_index=True)
        from scipy.spatial import cKDTree

        iv = np.setdiff1d(np.unique(fv[pid == PID["inner"]]), vi)
        iv = iv[(c[iv, 2] > 1.15) & (abs(c[iv, 0]) < 0.2)]
        dd, j = cKDTree(c[vi]).query(c[iv])
        c[iv] += dp[k][j] * np.clip(1 - (dd - 0.008) / 0.012, 0, 1)[:, None]
        c[vi] += dp[k]
    return c, cu


def straight_front(c, fv, pid, uv, ls, z0=0.985, z1=1.172):
    """the closing edge: one straight line from the lapel break down to the cutaway"""
    L = (ls[pid == PID["frontL"]][:, None] + np.arange(4)).ravel()
    v = fv[pid == PID["frontL"]].ravel()
    px = uv[L, 0] * 2048
    py = 2048 - uv[L, 1] * 2048
    v, i = np.unique(v, return_index=True)
    px, py = px[i], py[i]
    z = c[v, 2]
    col = (abs(px - 1024.6) < 0.9) & (py > 1285) & (py < 1640)
    o = np.argsort(z[col])
    zc, xc = z[col][o], c[v[col], 0][o]
    zz = np.linspace(0.94, 1.185, 50)
    ed = np.array([np.average(xc, weights=np.exp(-(((zc - t) / 0.006) ** 2)) + 1e-9) for t in zz])
    tg = np.where((zz > z0) & (zz < z1), np.interp(zz, [z0, z1], [np.interp(z0, zz, ed), np.interp(z1, zz, ed)]), ed)
    tg = np.convolve(np.pad(tg, 3, "edge"), np.ones(7) / 7, "valid")
    m = (py > 1270) & (py < 1660)
    E, Tn = np.interp(z, zz, ed), np.interp(z, zz, tg)
    fade = np.clip((py - 1280) / 20, 0, 1) * np.clip((1650 - py) / 50, 0, 1) * m
    d = (Tn - E) * np.exp(-((np.maximum(c[v, 0] - E - 0.02, 0) / 0.05) ** 2))
    wall = (px < 1024) & m
    x = c[v, 0] + d * fade
    x[wall] = (x * (1 - fade) + (Tn - 0.0006 * (1024.6 - px)) * fade)[wall]
    c[v, 0] = x
    print("front edge moved up to mm", (abs(tg - ed).max() * 1000).round(1))
    return c


def build(cfg=CFG, levels=2, save=True):
    arm, ob = load(levels)
    me = ob.data
    rest = getco(me, ob.matrix_world) * 100
    pid, uv, ls = assign_pieces(me)
    cu, info = cloth_uv(me, rest, pid, uv, ls)
    lv = np.zeros(len(me.loops), np.int32)
    me.loops.foreach_get("vertex_index", lv)
    fv = lv[ls[:, None] + np.arange(4)]
    for m in ob.modifiers:
        if m.type == "ARMATURE":
            m.use_deform_preserve_volume = True
    free_cuffs(ob, fv, pid, rest)
    pose(arm, cfg)
    dg = bpy.context.evaluated_depsgraph_get()
    ev = ob.evaluated_get(dg)
    c = getco(ev.data, ev.matrix_world)
    c = sculpt(c, fv, pid, cfg)
    c = tailoring(c, fv, pid, uv, ls, cfg)
    c[:, 2] -= c[:, 2].min()
    piece_l = np.repeat(pid, 4) if (np.diff(ls) == 4).all() else None
    lz = c[lv] * 100

    # ---- lay the panels on the bolt: checks meet at the front closure, sleeves and legs level with the body
    def shift(n, du, dv):
        s = piece_l == PID[n]
        cu[s] += [du, dv]

    for n, sx in (("frontR", -1), ("frontL", 1)):
        s = (piece_l == PID[n]) & (abs(lz[:, 0]) < 6) & (lz[:, 2] < 112) & (lz[:, 2] > 92)
        du, dv = np.median(lz[s, 0] - cu[s, 0]), np.median(-lz[s, 2] - cu[s, 1])
        shift(n, du, dv)
    for n in ("sleeveL", "sleeveR"):
        s = (piece_l == PID[n]) & (abs(lz[:, 2] - 125) < 4) & (lz[:, 1] < -2)
        dv = np.median(-lz[s, 2] - cu[s, 1])
        du = np.median(lz[s, 0] - cu[s, 0])
        shift(n, du, dv)
    for n in ("lapelL", "lapelR"):
        s = (piece_l == PID[n]) & (lz[:, 2] < 135)
        shift(n, np.median(lz[s, 0] - cu[s, 0]), np.median(-lz[s, 2] - cu[s, 1]))
    s = piece_l == PID["inner"]
    cu[s] -= cu[s].min(0) + [60, 140]
    crease = np.zeros(len(me.loops), np.float32) + 50
    for n in ("legL", "legR"):
        s = piece_l == PID[n]
        fr = s & (lz[:, 2] > 12) & (lz[:, 2] < 70)  # pressed crease = middle of the leg seen from the front
        cen = np.array([[(lz[s & (abs(lz[:, 2] - h) < 3), 0].min() + lz[s & (abs(lz[:, 2] - h) < 3), 0].max()) / 2] for h in range(12, 70, 4)]).mean()
        q = fr & (abs(lz[:, 0] - cen) < 1.2) & (lz[:, 1] < np.median(lz[fr, 1]))
        u0 = np.median(cu[q, 0])
        q2 = s & (abs(lz[:, 2] - 50) < 3)
        dv = np.median(-lz[q2, 2] - cu[q2, 1])
        xc = cen
        crease[s] = cu[s, 0] - u0
        shift(n, round(float(xc - u0), 2), dv)
        print("crease", n, "x", xc)
    # stand very slightly turned, face to the camera
    hv = np.zeros(len(c), bool)
    hd = np.isin(pid, [PID["head"], PID["hair"]])
    hv[fv[hd].ravel()] = True
    w = np.where(hv, np.clip((c[:, 2] - 1.50) / 0.12, 0, 1), 0)
    w = w * w * (3 - 2 * w)
    an = np.radians(cfg.get("yaw", 0) * (1 - cfg.get("face_cam", 0.8) * w))
    ca, sa = np.cos(an), np.sin(an)
    x, y = c[:, 0].copy(), c[:, 1].copy()
    c[:, 0] = ca * x - sa * y
    c[:, 1] = sa * x + ca * y
    c = straight_front(c, fv, pid, uv, ls)
    if cfg.get("lapel") == "peak":
        c, cu = peak_lapel(c, cu, fv, pid, uv, ls)
    mw = ob.matrix_world.copy()
    nm = me.copy()
    nm.transform(mw)
    setco(nm, c)
    for x in list(bpy.data.objects):
        bpy.data.objects.remove(x)
    o = bpy.data.objects.new("man", nm)
    bpy.context.scene.collection.objects.link(o)
    ul = nm.uv_layers.new(name="cloth")
    ul.data.foreach_set("uv", cu.astype(np.float32).ravel())
    a = nm.attributes.new("crease_d", "FLOAT", "CORNER")
    a.data.foreach_set("value", crease)
    if save:
        bpy.ops.wm.save_as_mainfile(filepath=WORK + cfg.get("file", "posed.blend"))
    return o


# ------------------------------------------------------------------------- 4. materials and studio
def L(nt, a, b):
    nt.links.new(a, b)


def math_(nt, op, a, b=None, c=None):
    n = nt.nodes.new("ShaderNodeMath")
    n.operation = op
    for i, x in enumerate((a, b, c)):
        if x is None:
            continue
        if hasattr(x, "is_output"):
            nt.links.new(x, n.inputs[i])
        else:
            n.inputs[i].default_value = x
    return n.outputs[0]


def materials(o, cloth=0.28, nstr=1.5, crease=True, seams=True, tie_img=None, clay=False):
    me = o.data
    me.materials.clear()
    pid = np.zeros(len(me.polygons), np.int32)
    me.attributes["piece"].data.foreach_get("value", pid)
    names = ["cloth", "shirt", "tie", "skin", "shoe", "head", "hair"]
    mats = {}

    def nmap(nt, b, path, k, uvn="UVChannel_1"):
        n = nt.nodes.new("ShaderNodeNormalMap")
        n.inputs["Strength"].default_value = k
        n.uv_map = uvn
        t = tex(nt, path, True)
        L(nt, t.outputs[0], n.inputs["Color"])
        L(nt, n.outputs[0], b.inputs["Normal"])
        return n

    # --- cloth: neutral grey wool
    m, nt, b = bsdf("cloth")
    b.inputs["Base Color"].default_value = (cloth, cloth, cloth, 1)
    b.inputs["Roughness"].default_value = 0.85
    b.inputs["Specular IOR Level"].default_value = 0.25
    n = nmap(nt, b, WORK + "body_normal.png", nstr)
    last = n.outputs[0]
    if crease:
        at = nt.nodes.new("ShaderNodeAttribute")
        at.attribute_name = "crease_d"
        geo = nt.nodes.new("ShaderNodeNewGeometry")
        sx = nt.nodes.new("ShaderNodeSeparateXYZ")
        L(nt, geo.outputs["Position"], sx.inputs[0])
        d = math_(nt, "ABSOLUTE", at.outputs["Fac"])
        h = math_(nt, "EXPONENT", math_(nt, "MULTIPLY", d, -1.1))
        fade = math_(
            nt,
            "MULTIPLY",
            h,
            math_(nt, "SMOOTH_MIN", math_(nt, "MAXIMUM", math_(nt, "MULTIPLY", math_(nt, "SUBTRACT", 0.80, sx.outputs[2]), 5), 0), 1, 0.2),
        )
        bp = nt.nodes.new("ShaderNodeBump")
        bp.inputs["Strength"].default_value = 1
        bp.inputs["Distance"].default_value = 0.0045
        L(nt, fade, bp.inputs["Height"])
        L(nt, last, bp.inputs["Normal"])
        last = bp.outputs[0]
    if seams:
        t = tex(nt, WORK + "seams.png", True)
        bp = nt.nodes.new("ShaderNodeBump")
        bp.invert = True
        bp.inputs["Strength"].default_value = 0.8
        bp.inputs["Distance"].default_value = 0.0015
        L(nt, t.outputs[0], bp.inputs["Height"])
        L(nt, last, bp.inputs["Normal"])
        last = bp.outputs[0]
    L(nt, last, b.inputs["Normal"])
    mats["cloth"] = m
    # --- shirt
    m, nt, b = bsdf("shirt")
    t = tex(nt, SRC + "body_color.tga")
    hs = nt.nodes.new("ShaderNodeHueSaturation")
    hs.inputs["Saturation"].default_value = 0.25
    hs.inputs["Value"].default_value = 1.0
    g = nt.nodes.new("ShaderNodeGamma")
    g.inputs[1].default_value = 0.55
    L(nt, t.outputs[0], g.inputs[0])
    L(nt, g.outputs[0], hs.inputs["Color"])
    L(nt, hs.outputs[0], b.inputs["Base Color"])
    b.inputs["Roughness"].default_value = 0.7
    nmap(nt, b, WORK + "body_normal.png", 1.0)
    mats["shirt"] = m
    # --- tie: woven silk, texture in cm on the 'cloth' uv layer
    m, nt, b = bsdf("tie")
    b.inputs["Roughness"].default_value = 0.42
    b.inputs["Specular IOR Level"].default_value = 0.5
    if tie_img:
        t = tex(nt, tie_img)
        t.name = "tie_tex"
        um = nt.nodes.new("ShaderNodeUVMap")
        um.uv_map = "UVChannel_1"
        mp = nt.nodes.new("ShaderNodeMapping")
        mp.vector_type = "POINT"
        k = 185 / 8.0
        mp.inputs["Scale"].default_value = (k, k, 1)
        L(nt, um.outputs[0], mp.inputs[0])
        L(nt, mp.outputs[0], t.inputs[0])
        L(nt, t.outputs[0], b.inputs["Base Color"])
        bp = nt.nodes.new("ShaderNodeBump")
        bp.inputs["Strength"].default_value = 0.25
        bp.inputs["Distance"].default_value = 0.0004
        L(nt, t.outputs[1], bp.inputs["Height"])
        L(nt, bp.outputs[0], b.inputs["Normal"])
    else:
        b.inputs["Base Color"].default_value = (0.02, 0.03, 0.07, 1)
    mats["tie"] = m
    # --- skin (hands) and head
    for nm, pre in (("skin", "body"), ("head", "head")):
        m, nt, b = bsdf(nm)
        t = tex(nt, SRC + pre + "_color.tga")
        hs = nt.nodes.new("ShaderNodeHueSaturation")
        hs.inputs["Saturation"].default_value = 0.86 if nm == "head" else 0.92
        hs.inputs["Value"].default_value = 1.02 if nm == "head" else 0.92
        L(nt, t.outputs[0], hs.inputs["Color"])
        L(nt, hs.outputs[0], b.inputs["Base Color"])
        b.inputs["Subsurface Weight"].default_value = 0.35
        b.inputs["Subsurface Radius"].default_value = (1, 0.35, 0.18)
        b.inputs["Subsurface Scale"].default_value = 0.006
        s = tex(nt, SRC + pre + "_specular.tga", True)
        rr = nt.nodes.new("ShaderNodeMapRange")
        L(nt, s.outputs[0], rr.inputs[0])
        rr.inputs[1].default_value = 0
        rr.inputs[2].default_value = 0.6
        rr.inputs[3].default_value = 0.62
        rr.inputs[4].default_value = 0.3
        L(nt, rr.outputs[0], b.inputs["Roughness"])
        b.inputs["Specular IOR Level"].default_value = 0.4
        nmap(nt, b, SRC + pre + "_normal.tga", 1.0)
        mats[nm] = m
        if nm == "head":  # painted-on scalp hair: matt and darker, it only backs the strands
            bw = nt.nodes.new("ShaderNodeRGBToBW")
            L(nt, t.outputs[0], bw.inputs[0])
            mr = nt.nodes.new("ShaderNodeMapRange")
            L(nt, bw.outputs[0], mr.inputs[0])
            mr.inputs[1].default_value = 0.03
            mr.inputs[2].default_value = 0.12
            mr.inputs[3].default_value = 0.0
            mr.inputs[4].default_value = 0.4
            L(nt, mr.outputs[0], b.inputs["Specular IOR Level"])
    # --- shoes: polished leather
    m, nt, b = bsdf("shoe")
    t = tex(nt, SRC + "body_color.tga")
    L(nt, t.outputs[0], b.inputs["Base Color"])
    b.inputs["Roughness"].default_value = 0.28
    nmap(nt, b, SRC + "body_normal.tga", 1.0)
    mats["shoe"] = m
    # --- hair cards
    m, nt, b = bsdf("hair")
    t = tex(nt, SRC + "opacity_color.tga")
    L(nt, t.outputs[0], b.inputs["Base Color"])
    L(nt, t.outputs[1], b.inputs["Alpha"])
    b.inputs["Roughness"].default_value = 0.75
    b.inputs["Specular IOR Level"].default_value = 0.08
    mats["hair"] = m
    for k in names:
        me.materials.append(mats[k])
    mp = np.zeros(len(PIECES), np.int32)
    for k, v in dict(shirt="shirt", tie="tie", knot="tie", hand="skin", shoe="shoe", head="head", hair="hair").items():
        mp[PID[k]] = names.index(v)
    me.polygons.foreach_set("material_index", mp[pid].astype(np.int32))
    me.update()
    return mats


def lights(sc, k=1.0):
    look(sc, 0.24 * k)
    area(sc, (-2.7, -3.4, 3.1), 1.1, 255 * k, (0, 0, 1.15))  # key: softbox, high left
    area(sc, (3.4, -3.4, 1.5), 2.4, 36 * k, (0, 0, 1.0))  # fill
    area(sc, (-2.6, 1.6, 2.2), 1.0, 48 * k, (0, 0, 1.1), 2.0)  # edge lights
    area(sc, (2.8, 1.4, 2.2), 1.0, 66 * k, (0, 0, 1.1), 2.0)


def floor(sc, catch=True):
    bpy.ops.mesh.primitive_plane_add(size=30)
    f = bpy.context.object
    f.name = "floor"
    m, nt, b = bsdf("floor")
    b.inputs["Base Color"].default_value = (0.75, 0.74, 0.72, 1)
    b.inputs["Roughness"].default_value = 0.6
    f.data.materials.append(m)
    f.is_shadow_catcher = catch
    return f


# ----------------------------------------------------------------------------------------- 5. hair
def grow(o, n=26000, seed=4, length=1.0):
    """short side-swept hair as real strands, rooted where the avatar's head texture is hair"""
    me = o.data
    rng = np.random.default_rng(seed)
    pid = np.zeros(len(me.polygons), np.int32)
    me.attributes["piece"].data.foreach_get("value", pid)
    f = np.where(pid == PID["head"])[0]
    ls = np.zeros(len(pid), np.int32)
    me.polygons.foreach_get("loop_start", ls)
    lv = np.zeros(len(me.loops), np.int32)
    me.loops.foreach_get("vertex_index", lv)
    uv = np.zeros(len(me.loops) * 2)
    me.uv_layers["UVChannel_1"].data.foreach_get("uv", uv)
    uv = uv.reshape(-1, 2)
    co = getco(me)
    vn = np.zeros(len(me.vertices) * 3)
    me.vertex_normals.foreach_get("vector", vn)
    vn = vn.reshape(-1, 3)
    L = ls[f][:, None] + np.arange(4)
    V = lv[L]
    P = co[V]
    N = vn[V]
    U = uv[L]
    tx = np.array(Image.open(SRC + "head_color.tga").convert("RGB")).astype(np.float32) / 255
    lum = cv2.GaussianBlur(tx.mean(-1), (0, 0), 5)
    H = lum.shape[0]
    T = np.concatenate([np.stack([np.arange(len(f))] * 3, 1) * 0 + [0, 1, 2], np.zeros((len(f), 3), int) + [0, 2, 3]])
    fi = np.tile(np.arange(len(f)), 2)
    tri = lambda X: X[fi[:, None], T]
    tp, tn, tu = tri(P), tri(N), tri(U)
    ar = np.linalg.norm(np.cross(tp[:, 1] - tp[:, 0], tp[:, 2] - tp[:, 0]), axis=1)
    c = tp.mean(1)
    top = co[np.unique(V)][:, 2].max()
    reg = c[:, 2] > top - 0.135
    ar = ar * reg
    m = n * 6
    k = rng.choice(len(ar), m, p=ar / ar.sum())
    r1, r2 = rng.random(m), rng.random(m)
    s = np.sqrt(r1)
    w = np.stack([1 - s, s * (1 - r2), s * r2], 1)
    p = (tp[k] * w[:, :, None]).sum(1)
    nn = (tn[k] * w[:, :, None]).sum(1)
    u = (tu[k] * w[:, :, None]).sum(1)
    q = lum[np.clip(((1 - u[:, 1]) * H).astype(int), 0, H - 1), np.clip((u[:, 0] * H).astype(int), 0, H - 1)]
    h = top - p[:, 2]
    prob = np.clip((0.34 - q) / 0.12, 0, 1)
    face = (p[:, 1] < -0.055) & (h > 0.055) & (abs(p[:, 0]) < 0.062)  # eyebrows, lashes
    ear = (abs(p[:, 0]) > 0.078) & (h > 0.115)
    prob[face | ear] = 0
    keep = np.where(rng.random(m) < prob)[0][:n]
    p, nn, h = p[keep], nn[keep], h[keep]
    n = len(p)
    nn /= np.linalg.norm(nn, axis=1)[:, None]
    side = np.clip((h - 0.022) / 0.045, 0, 1)  # 0 on the crown, 1 at the temples
    Lh = (0.032 * (1 - side) + 0.0065 * side) * (0.75 + 0.5 * rng.random(n)) * length
    Lh *= 1 - 0.35 * np.clip((0.012 - h) / 0.012, 0, 1)
    front = np.clip((-p[:, 1] - 0.02) / 0.07, 0, 1) * (1 - side)
    comb = np.stack([0.55 * np.ones(n) * (1 - side), 0.75 * (1 - side) + 0.55 * side, -0.95 * side + 0.1 * front], 1)
    # coherent locks: low-frequency noise shared by neighbouring roots
    g = rng.normal(size=(9, 3)) * 70
    ph = rng.random((9, 3)) * 6.28
    nz = np.stack([sum(np.sin(p @ np.roll(g[i], j) + ph[i, j]) for i in range(9)) / 3 for j in range(3)], 1)
    comb += (0.20 * nz + 0.10 * rng.normal(size=(n, 3))) * (1 - 0.55 * front)[:, None]
    comb -= (comb * nn).sum(1)[:, None] * nn
    comb /= np.linalg.norm(comb, axis=1)[:, None]
    lift = 0.40 * (1 - side) + 0.10 * side + 0.42 * front
    K = 7
    t = np.linspace(0, 1, K)
    pts = np.zeros((n, K, 3))
    for j, tt in enumerate(t):
        up = lift * (tt - 0.42 * tt * tt) * 1.0
        pts[:, j] = (
            p
            - nn * 0.001
            + Lh[:, None] * (nn * up[:, None] + comb * (tt**1.25)[..., None] * np.sqrt(np.clip(1 - (lift * 0.6) ** 2, 0.2, 1))[:, None])
        )
    pts[:, :, 2] -= (0.04 * Lh)[:, None] * t**2
    pts[:, 1:] += rng.normal(size=(n, 1, 3)) * 0.0012 * t[None, 1:, None]
    hc = bpy.data.hair_curves.new("hair")
    hc.add_curves([K] * n)
    hc.position_data.foreach_set("vector", pts.astype(np.float32).ravel())
    rad = (0.00011 * (1 - 0.55 * t))[None] * (0.8 + 0.5 * rng.random((n, 1)))
    a = hc.attributes.get("radius") or hc.attributes.new("radius", "FLOAT", "POINT")
    a.data.foreach_set("value", rad.astype(np.float32).ravel())
    m = bpy.data.materials.new("strand")
    m.use_nodes = True
    nt = m.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    b = nt.nodes.new("ShaderNodeBsdfHairPrincipled")
    b.parametrization = "MELANIN"
    b.inputs["Melanin"].default_value = 0.88
    b.inputs["Melanin Redness"].default_value = 0.45
    b.inputs["Roughness"].default_value = 0.38
    b.inputs["Radial Roughness"].default_value = 0.45
    b.inputs["Random Color"].default_value = 0.25
    b.inputs["Random Roughness"].default_value = 0.2
    nt.links.new(b.outputs[0], out.inputs[0])
    hc.materials.append(m)
    ho = bpy.data.objects.new("hair", hc)
    bpy.context.scene.collection.objects.link(ho)
    print("strands", n)
    return ho


def drop_cards(o):
    import bmesh

    bm = bmesh.new()
    bm.from_mesh(o.data)
    ly = bm.faces.layers.int["piece"]
    bmesh.ops.delete(bm, geom=[f for f in bm.faces if f[ly] == PID["hair"]], context="FACES")
    bm.to_mesh(o.data)
    bm.free()


# -------------------------------------------------------------------------------- 6. render passes
def view_full(sc, res=(1200, 1800), scale=1.0):
    camera(sc, "full", res[1])
    sc.render.resolution_x = res[0]
    sc.render.resolution_y = res[1]
    sc.render.resolution_percentage = int(100 * scale)


def exr(sc, mode="RGBA"):
    sc.render.image_settings.file_format = "OPEN_EXR"
    sc.render.image_settings.color_mode = mode
    sc.render.image_settings.color_depth = "32"


def data_material(uvn, ty):
    m = bpy.data.materials.new("data")
    m.use_nodes = True
    nt = m.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    e = nt.nodes.new("ShaderNodeEmission")
    nt.links.new(e.outputs[0], out.inputs[0])
    c = nt.nodes.new("ShaderNodeCombineXYZ")
    nt.links.new(c.outputs[0], e.inputs[0])
    a = nt.nodes.new("ShaderNodeAttribute")
    a.attribute_name = "piece"
    um = nt.nodes.new("ShaderNodeUVMap")
    um.uv_map = uvn
    sx = nt.nodes.new("ShaderNodeSeparateXYZ")
    nt.links.new(um.outputs[0], sx.inputs[0])
    nt.links.new(a.outputs["Fac"], c.inputs[0])
    nt.links.new(sx.outputs[0], c.inputs[1])
    nt.links.new(sx.outputs[1], c.inputs[2])
    return m


def data_pass(sc, o, uvn, path, ss=3):
    old = list(o.data.materials)
    ids = np.zeros(len(o.data.polygons), np.int32)
    o.data.polygons.foreach_get("material_index", ids)
    m = data_material(uvn, None)
    for i in range(len(old)):
        o.data.materials[i] = m
    hid = [x for x in sc.collection.all_objects if x.type in ("LIGHT", "CURVES") or x.name.startswith(("floor", "btn"))]
    for x in hid:
        x.hide_render = True
    s = sc.cycles
    keep = (s.samples, s.use_denoising, s.pixel_filter_type, s.filter_width, sc.render.resolution_percentage, s.max_bounces, sc.world)
    s.samples = 1
    s.use_denoising = False
    s.pixel_filter_type = "BOX"
    s.filter_width = 0.01
    sc.render.resolution_percentage *= ss
    s.max_bounces = 0
    s.use_adaptive_sampling = False
    w = bpy.data.worlds.new("blk")
    w.use_nodes = True
    [x for x in w.node_tree.nodes if x.type == "BACKGROUND"][0].inputs[1].default_value = 0
    sc.world = w
    exr(sc, "RGB")
    sc.render.filepath = path
    bpy.ops.render.render(write_still=True)
    s.samples, s.use_denoising, s.pixel_filter_type, s.filter_width, sc.render.resolution_percentage, s.max_bounces, sc.world = keep
    s.use_adaptive_sampling = True
    for i, x in enumerate(old):
        o.data.materials[i] = x
    for x in hid:
        x.hide_render = False


def readexr(p):
    im = bpy.data.images.load(p)
    im.colorspace_settings.name = "Non-Color"
    w, h = im.size
    a = np.zeros(w * h * im.channels, np.float32)
    im.pixels.foreach_get(a)
    a = a.reshape(h, w, -1)[::-1].copy()
    bpy.data.images.remove(im)
    return a


def setup(mat_kw={}, blend="posed.blend"):
    bpy.ops.wm.open_mainfile(filepath=WORK + blend)
    o = bpy.data.objects["man"]
    sc = bpy.context.scene
    materials(o, **mat_kw)
    drop_cards(o)
    grow(o)
    lights(sc)
    floor(sc, True)
    sc.render.film_transparent = True
    sc.cycles.pixel_filter_type = "BOX"
    sc.cycles.filter_width = 1.0
    return sc, o


# ----------------------------------------------------------------- 7. buttons, pocket square, ties
def surface(o, piece="frontL"):
    me = o.data
    pid = np.zeros(len(me.polygons), np.int32)
    me.attributes["piece"].data.foreach_get("value", pid)
    ls = np.zeros(len(pid), np.int32)
    me.polygons.foreach_get("loop_start", ls)
    lv = np.zeros(len(me.loops), np.int32)
    me.loops.foreach_get("vertex_index", lv)
    uv = np.zeros(len(me.loops) * 2)
    me.uv_layers["UVChannel_1"].data.foreach_get("uv", uv)
    uv = uv.reshape(-1, 2)
    co = getco(me)
    vn = np.zeros(len(me.vertices) * 3)
    me.vertex_normals.foreach_get("vector", vn)
    vn = vn.reshape(-1, 3)
    L = (ls[pid == PID[piece]][:, None] + np.arange(4)).ravel()
    u, i = np.unique(np.round(uv[L], 5), axis=0, return_index=True)
    V = lv[L[i]]
    f = LinearNDInterpolator(u, np.hstack([co[V], vn[V]]))

    def at(px, py):
        r = f(np.stack([np.asarray(px) / 2048, 1 - np.asarray(py) / 2048], -1))
        r = r[0] if np.ndim(px) == 0 else r
        n = r[..., 3:]
        return r[..., :3], n / np.linalg.norm(n, axis=-1, keepdims=True)

    return at


def button_mesh(name, R=0.0102, col=(0.030, 0.019, 0.013)):
    prof = [
        (0, 0.0016),
        (0.45 * R, 0.0016),
        (0.62 * R, 0.0018),
        (0.74 * R, 0.0029),
        (0.90 * R, 0.0030),
        (0.985 * R, 0.0022),
        (R, 0.0010),
        (0.96 * R, 0),
        (0.5 * R, 0),
    ]
    N = 48
    v = []
    f = []
    v.append((0, 0, prof[0][1]))
    for r, h in prof[1:]:
        v += [(r * math.cos(2 * math.pi * i / N), r * math.sin(2 * math.pi * i / N), h) for i in range(N)]
    f += [(0, 1 + i, 1 + (i + 1) % N) for i in range(N)]
    for k in range(len(prof) - 2):
        f += [(1 + k * N + i, 1 + (k + 1) * N + i, 1 + (k + 1) * N + (i + 1) % N, 1 + k * N + (i + 1) % N) for i in range(N)]
    nb = len(f)
    for sx, sy in ((1, 1), (1, -1), (-1, 1), (-1, -1)):
        b = len(v)
        cx, cy = sx * 0.20 * R, sy * 0.20 * R
        v.append((cx, cy, 0.00168))
        v += [(cx + 0.105 * R * math.cos(2 * math.pi * i / 12), cy + 0.105 * R * math.sin(2 * math.pi * i / 12), 0.00168) for i in range(12)]
        f += [(b, b + 1 + i, b + 1 + (i + 1) % 12) for i in range(12)]
    me = bpy.data.meshes.new(name)
    me.from_pydata(v, [], f)
    m, nt, b = bsdf(name)
    b.inputs["Base Color"].default_value = (*col, 1)
    b.inputs["Roughness"].default_value = 0.24
    me.materials.append(m)
    m2, nt, b = bsdf(name + "h")
    b.inputs["Base Color"].default_value = (0.004, 0.003, 0.003, 1)
    b.inputs["Roughness"].default_value = 0.9
    me.materials.append(m2)
    for p in me.polygons:
        p.use_smooth = True
        p.material_index = int(p.index >= nb)
    return me


def add_buttons(sc, at, pos, name="btn"):
    me = button_mesh(name)
    out = []
    for x, y in pos:
        p, n = at(x, y)
        n = Vector(n)
        ob = bpy.data.objects.new(name, me)
        sc.collection.objects.link(ob)
        ob.rotation_euler = n.to_track_quat("Z", "Y").to_euler()
        ob.location = Vector(p) + n * 0.0022
        out.append(ob)
    return out


def on_line(at, xw, y):
    """texture x where the front panel passes world x (keeps the buttons on one vertical line)"""
    xs = np.arange(1026, 1075, 0.5)
    p = at(xs, np.full(len(xs), y))[0][:, 0]
    return float(xs[np.nanargmin(abs(p - xw))])


def project(sc, p):
    from bpy_extras.object_utils import world_to_camera_view as w

    r = w(sc, sc.camera, Vector(p))
    return r.x * 1200, (1 - r.y) * 1800


# -------------------------------------------------------------------------------------------- ties
N = 1024
CM = 8.0
TIES = [
    ("navy", "Navy", (30, 40, 74), None),
    ("burgundy", "Burgundy", (98, 24, 38), "dots"),
    ("silver", "Silver", (176, 180, 188), None),
    ("green", "Forest green", (34, 66, 50), None),
    ("stripe", "Navy stripe", (28, 37, 68), "stripe"),
    ("black", "Black", (22, 22, 24), None),
]


def make_ties():
    y, x = np.mgrid[0:N, 0:N] / N * CM
    rng = np.random.default_rng(1)
    k = 2 * np.pi * 40 / CM
    weave = 0.5 + 0.25 * np.sin(k * (x + y)) + 0.25 * np.sin(k * (x - y))  # 2 mm woven grain on the bias
    n = gaussian_filter(rng.normal(size=(N, N)).astype(np.float32), 1.2, mode="wrap")
    n /= n.std()
    for i, _, c, pat in TIES:
        im = np.ones((N, N, 3), np.float32) * np.array(c) / 255
        im *= (1 + 0.30 * (weave - 0.5) + 0.02 * n)[..., None]
        if pat == "dots":
            g = 1.0
            gx = x % (2 * g)
            gy = y % (2 * g)
            d = np.minimum(np.hypot(gx - g / 2, gy - g / 2), np.hypot(gx - 1.5 * g, gy - 1.5 * g))
            a = np.clip((0.11 - d) / 0.02 + 0.5, 0, 1)[..., None]
            im = im * (1 - a) + np.array((0.86, 0.80, 0.74)) * a
        if pat == "stripe":
            s = (x + y) % (CM / 2)
            a = np.clip((0.22 - abs(s - 1.0)) / 0.02 + 0.5, 0, 1)[..., None]
            im = im * (1 - a) + np.array((0.74, 0.75, 0.78)) * a
            a = np.clip((0.09 - abs(s - 1.62)) / 0.02 + 0.5, 0, 1)[..., None]
            im = im * (1 - a) + np.array((0.52, 0.14, 0.18)) * a
        rgba = np.dstack([np.clip(im, 0, 1), weave])
        cv2.imwrite(WORK + f"tie_{i}.png", (rgba[..., [2, 1, 0, 3]] * 255).astype(np.uint8))


# ------------------------------------------------------------------------------ 8. overlay renders
BTN = {"1": [1330], "2": [1312, 1436], "3": [1308, 1404, 1500]}


def crop(sc, x0, y0, x1, y1):
    r = sc.render
    r.use_border = True
    r.use_crop_to_border = False
    r.border_min_x = x0 / 1200
    r.border_max_x = x1 / 1200
    r.border_min_y = 1 - y1 / 1800
    r.border_max_y = 1 - y0 / 1800


def shot(sc, name):
    exr(sc)
    sc.render.filepath = WORK + name + ".exr"
    bpy.ops.render.render(write_still=True)
    a = readexr(WORK + name + ".exr")
    np.save(WORK + name + ".npy", a[sc["c"][1] : sc["c"][3], sc["c"][0] : sc["c"][2]])
    os.remove(WORK + name + ".exr")


def region(sc, *b):
    sc["c"] = list(b)
    crop(sc, *b)


def mask(sc, name, objs):
    """coverage of the given objects, anti-aliased"""

    def flat(k):
        m = bpy.data.materials.new("f")
        m.use_nodes = True
        nt = m.node_tree
        nt.nodes.clear()
        o = nt.nodes.new("ShaderNodeOutputMaterial")
        e = nt.nodes.new("ShaderNodeEmission")
        e.inputs[0].default_value = (k, k, k, 1)
        nt.links.new(e.outputs[0], o.inputs[0])
        return m

    on, off = flat(1), flat(0)
    keep = []
    for x in sc.collection.all_objects:
        if x.type == "MESH" and x.name != "floor":
            for i in range(len(x.data.materials)):
                if x.data.materials[i] in (on, off):
                    continue
                keep.append((x.data, i, x.data.materials[i]))
                x.data.materials[i] = on if x in objs else off
    hid = [x for x in sc.collection.all_objects if x.type in ("LIGHT", "CURVES")]
    for x in hid:
        x.hide_render = True
    w = sc.world
    b = bpy.data.worlds.new("k")
    b.use_nodes = True
    [n for n in b.node_tree.nodes if n.type == "BACKGROUND"][0].inputs[1].default_value = 0
    sc.world = b
    s = sc.cycles.samples
    sc.cycles.samples = 32
    sc.cycles.use_denoising = False
    shot(sc, name)
    sc.cycles.samples = s
    sc.cycles.use_denoising = True
    sc.world = w
    for d, i, m in keep:
        d.materials[i] = m
    for x in hid:
        x.hide_render = False


def pocket_square(sc, at):
    ex, ey = [1118, 1176, 1232], [1115, 1108, 1093]
    vs = []
    fs = []
    nx = 40
    for lay, (xa, xb, h, off) in enumerate(((1140, 1223, 11.5, 0.0012), (1140, 1217, 8.0, 0.0026))):
        ny = 6
        b = len(vs)
        for j in range(ny + 1):
            for i in range(nx + 1):
                t = i / nx
                x = xa + (xb - xa) * t
                wob = 0.8 * math.sin(5 * t + lay * 2)
                y = np.interp(x, ex, ey) + 3 - (h + 3 + wob) * j / ny
                p, n = at(x, y)
                rr = 0.0009 * math.sin(math.pi * j / ny) + off * (0.55 + 0.45 * j / ny)
                q = p + n * rr
                vs.append(tuple(q))
        for j in range(ny):
            for i in range(nx):
                a = b + j * (nx + 1) + i
                fs.append((a, a + 1, a + nx + 2, a + nx + 1))
    me = bpy.data.meshes.new("sq")
    me.from_pydata(vs, [], fs)
    [setattr(p, "use_smooth", True) for p in me.polygons]
    m, nt, b = bsdf("linen")
    b.inputs["Base Color"].default_value = (0.80, 0.80, 0.79, 1)
    b.inputs["Roughness"].default_value = 0.9
    me.materials.append(m)
    o = bpy.data.objects.new("btn_square", me)
    sc.collection.objects.link(o)
    s = o.modifiers.new("s", "SOLIDIFY")
    s.thickness = 0.0008
    return o


def render_layers(spp, what=("btn", "sq", "tie")):
    make_ties()
    sc, o = setup(dict(tie_img=WORK + "tie_navy.png"))
    cycles(sc, spp)
    view_full(sc)
    at = surface(o)
    sc.cycles.pixel_filter_type = "BOX"
    sc.cycles.filter_width = 1.0
    bpy.context.view_layer.update()
    x0 = float(at(1024.5, 1400)[0][0])
    print("edge x", x0)
    if "btn" in what:
        region(sc, 570, 610, 690, 900)
        shot(sc, "b_none")
        for k, ys in BTN.items():
            pos = [(on_line(at, x0 + 0.019, y), y) for y in ys]
            obs = add_buttons(sc, at, pos)
            shot(sc, "b_" + k)
            mask(sc, "bm_" + k, obs)
            print("button px", k, [[round(v, 1) for v in project(sc, at(x, y)[0])] for x, y in pos])
            for b in obs:
                bpy.data.objects.remove(b)
    if "sq" in what:
        region(sc, 640, 440, 790, 560)
        shot(sc, "s_none")
        q = pocket_square(sc, at)
        shot(sc, "s_white")
        mask(sc, "sm_white", [q])
        bpy.data.objects.remove(q)
    if "tie" in what:
        region(sc, 560, 340, 680, 660)
        t = [n for n in bpy.data.materials["tie"].node_tree.nodes if n.name == "tie_tex"][0]
        for i, *_ in TIES:
            t.image = bpy.data.images.load(WORK + f"tie_{i}.png")
            shot(sc, "t_" + i)


# ------------------------------------------------------------------------- 9. compositing the pack
JK = [PID[k] for k in ("frontR", "frontL", "back", "sleeveL", "sleeveR", "lapelL", "lapelR", "inner")]
TR = [PID["legL"], PID["legR"]]
PPC, OFF, SC = 9.0, 160.0, 100.0
enc = lambda x: np.where(x <= 0.0031308, 12.92 * x, 1.055 * np.clip(x, 1e-9, None) ** (1 / 2.4) - 0.055)
dec = lambda x: np.where(x <= 0.04045, x / 12.92, ((x + 0.055) / 1.055) ** 2.4)
lum = lambda x: x @ np.array([0.2126, 0.7152, 0.0722], np.float32)


def shoulder(x, k=0.72):
    return np.where(x > k, k + (1 - k) * (1 - np.exp(-(x - k) / (1 - k))), x)


def fill(img, ok, sig=2.0, it=4):
    """extrapolate img from the trusted pixels"""
    m = ok.astype(np.float32)
    for i in range(it):
        s = sig * 2**i
        w = cv2.GaussianBlur(m, (0, 0), s)
        f = cv2.GaussianBlur(img * (m[..., None] if img.ndim == 3 else m), (0, 0), s)
        if img.ndim == 3:
            v = f / np.maximum(w, 1e-6)[..., None]
        else:
            v = f / np.maximum(w, 1e-6)
        if i == 0:
            res = v
            have = w > 1e-3
        else:
            res = np.where(have[..., None] if img.ndim == 3 else have, res, v)
            have |= w > 1e-3
    return np.where((ok[..., None] if img.ndim == 3 else ok), img, res)


def coverage(data, ss=3):
    h, w = data.shape[0] // ss, data.shape[1] // ss
    d = data[: h * ss, : w * ss, :3].reshape(h, ss, w, ss, 3).transpose(0, 2, 1, 3, 4).reshape(h, w, ss * ss, 3)
    p = np.rint(d[..., 0]).astype(np.int32)
    best = np.zeros((h, w), np.int32)
    bp = np.zeros((h, w), np.int32)
    uv = np.zeros((h, w, 2), np.float32)
    cov = {}
    for q in JK + TR:
        m = p == q
        n = m.sum(-1)
        cov[q] = n / (ss * ss)
        s = n > best
        if s.any():
            mm = m[s][..., None]
            uv[s] = (d[s][..., 1:] * mm).sum(1) / n[s][:, None]
            best[s] = n[s]
            bp[s] = q
    J = sum(cov[q] for q in JK).astype(np.float32)
    T = sum(cov[q] for q in TR).astype(np.float32)
    return J, T, uv, bp, p


def contact(p, H, Wd):
    """thin occlusion where one layer of cloth lies on another (lapel on chest, left front over right)"""
    k = H / 1800
    q = p.reshape(H, Wd, -1)
    out = np.ones((H, Wd), np.float32)
    lap = np.isin(q, [PID["lapelL"], PID["lapelR"]]).mean(-1).astype(np.float32)
    fl = (q == PID["frontL"]).mean(-1).astype(np.float32)
    fr = (q == PID["frontR"]).mean(-1).astype(np.float32)
    slv = np.isin(q, [PID["sleeveL"], PID["sleeveR"]]).mean(-1)

    def sh(m, dx, dy, s, a, on):
        b = cv2.GaussianBlur(cv2.warpAffine(m, np.float32([[1, 0, dx * k], [0, 1, dy * k]]), (m.shape[1], m.shape[0])), (0, 0), s * k)
        return 1 - a * np.clip(b, 0, 1) * on

    on = np.clip(fl + fr + slv, 0, 1)
    out *= sh(lap, 1.5, 2, 1.3, 0.30, on) * sh(lap, 3, 5, 5, 0.26, on)
    out *= sh(fl, -1.5, 0, 1.3, 0.34, fr) * sh(fl, -3, 1, 4.5, 0.22, fr)
    return out


def pack(out, beauty, data, ref=None, q=91, cloth=0.28, exposure=1.0, save_base=True):
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    J, T, uv, bp, p = coverage(data)
    H, Wd = J.shape
    c = np.clip(J + T, 0, 1)
    # ---- backdrop
    yy, xx = np.mgrid[0:H, 0:Wd].astype(np.float32)
    yy *= 1800 / H
    xx *= 1200 / Wd
    r = np.sqrt(((xx - 600) / 820) ** 2 + ((yy - 820) / 1250) ** 2)
    g = np.clip(0.945 - 0.085 * r**2.0, 0, 1)
    g = g - 0.035 * np.clip((yy - 1560) / 240, 0, 1)
    bg = dec(np.stack([g * 0.995, g * 0.985, g * 0.968], -1)).astype(np.float32)
    rgb, a = beauty[..., :3], np.clip(beauty[..., 3:4], 0, 1)
    keep = np.exp(-((np.maximum(abs(xx - 600) - 230, 0) / 150) ** 2))[..., None]  # floor shadow dies out towards the picture edge
    fig = (p.reshape(H, Wd, -1) > 0).any(-1)
    shadow = (yy > 1560) & ~cv2.dilate(fig.astype(np.uint8), np.ones((5, 5), np.uint8)).astype(bool)
    sa = cv2.GaussianBlur(shadow.astype(np.float32), (0, 0), 2)[..., None] * shadow[..., None]
    a = np.where(shadow[..., None], a * (1 - sa * (1 - keep * 0.85)), a)
    P = rgb * exposure + bg * (1 - a)
    # ---- light: display-space multiplier relative to evenly lit, camera facing cloth
    full = c > 0.995
    l = enc(lum(rgb) * exposure)
    if ref is None:
        s = full & (np.isin(bp, [PID["frontL"], PID["frontR"], PID["legL"], PID["legR"]]))
        ref = float(np.percentile(l[s], 62))
    light = fill(l, full, 1.0, 6) / ref * contact(p, H, Wd)
    P = np.where(c[..., None] > 0, dec(np.clip(enc(P) * (1 - c[..., None] + c[..., None] * contact(p, H, Wd)[..., None]), 0, None)), P)
    light = np.where(light > 1.08, 1.08 + (light - 1.08) * 0.6, light)
    disp = enc(shoulder(P))
    # ---- edge pixels of the picture hold only what is *behind* the cloth, so no grey fringe shows on coloured fabric
    G = np.repeat((light * ref)[..., None], 3, -1)
    part = (c > 0.02) & (c < 0.92)
    nc = np.clip((disp - c[..., None] * G) / np.maximum(1 - c, 0.05)[..., None], 0, 1)
    nb = fill(disp, c < 0.01, 1.0, 3)
    base = np.where(part[..., None], np.clip(nc, np.minimum(nb - 0.18, 1), nb + 0.18), disp)
    aT = np.where(J > 0.999, 0, T / np.maximum(1 - J, 1e-3))
    aT = np.clip(aT, 0, 1)
    aT = np.where((J > 0) & (J < 0.999) & (T > 0), 1, aT)
    maps = np.stack([J, aT, np.clip(light / 2, 0, 1)], -1)
    # keep light smooth outside the cloth for better compression
    maps[..., 2] = np.where(c > 0, maps[..., 2], 0.5)
    bgr = lambda x: (np.clip(x, 0, 1) * 255 + 0.5).astype(np.uint8)[..., ::-1]
    if save_base:
        cv2.imwrite(
            str(out / "base.jpg"), bgr(base), [cv2.IMWRITE_JPEG_QUALITY, q, cv2.IMWRITE_JPEG_SAMPLING_FACTOR, cv2.IMWRITE_JPEG_SAMPLING_FACTOR_444]
        )
    cv2.imwrite(str(out / "maps.png"), bgr(maps), [cv2.IMWRITE_PNG_COMPRESSION, 9])
    for i, nm in enumerate(("uv_u.png", "uv_v.png")):
        z = np.clip(np.rint((uv[..., i] + OFF) * SC), 0, 65535).astype(np.uint16)
        z[c <= 0] = 0
        cv2.imwrite(
            str(out / nm),
            np.stack([np.zeros_like(z, np.uint8), (z & 255).astype(np.uint8), (z >> 8).astype(np.uint8)], -1),
            [cv2.IMWRITE_PNG_COMPRESSION, 9],
        )
    meta = dict(width=Wd, height=H, px_per_cm=PPC * H / 1800, uv_offset_cm=OFF, uv_scale=SC, light_neutral=128, garments=["jacket", "trousers"])
    (out / "model.json").write_text(json.dumps(meta, indent=2))
    print("ref", ref, "uv range", uv[c > 0].min(0), uv[c > 0].max(0), {f.name: f.stat().st_size // 1024 for f in out.iterdir() if f.is_file()})
    return dict(J=J, T=T, uv=uv, bp=bp, p=p, light=light, ref=ref, disp=disp, base=base)


def show(a):
    return enc(shoulder(a[..., :3]))


def put(out, name, rgb, alpha, x0, y0, H=1800, Wd=1200):
    im = np.zeros((H, Wd, 4), np.uint8)
    h, w = alpha.shape
    al = np.where(alpha < 0.012, 0, alpha)
    q = np.dstack([np.clip(rgb, 0, 1), np.clip(al, 0, 1)])
    q = (q * 255 + 0.5).astype(np.uint8)
    q[q[..., 3] == 0] = 0
    im[y0 : y0 + h, x0 : x0 + w] = q[..., [2, 1, 0, 3]]
    p = Path(out) / "overlays"
    p.mkdir(exist_ok=True)
    cv2.imwrite(str(p / name), im, [cv2.IMWRITE_PNG_COMPRESSION, 9])
    return f"model/overlays/{name}"


def overlay_object(a, b, m, reach=16):
    """object rendered on the grey cloth -> its own pixels + its shadow as transparent black"""
    A, B = show(a), show(b)
    cov = np.clip(m[..., 0], 0, 1)
    C = fill(A, cov > 0.97, 1.0, 5)
    r = (A.mean(-1) + 0.004) / (B.mean(-1) + 0.004)
    near = cv2.GaussianBlur(cv2.dilate((cov > 0.02).astype(np.float32), np.ones((reach, reach))), (0, 0), 4)
    sh = np.clip(cv2.GaussianBlur(np.clip(1 - r, 0, 1), (0, 0), 0.7) - 0.02, 0, 0.8) * near
    al = cov + (1 - cov) * sh
    return C * (cov / np.maximum(al, 1e-4))[..., None], al


def overlays(out, p):
    N = lambda n: np.load(WORK + n + ".npy")
    o = {}
    q = np.isin(p, [PID["tie"], PID["knot"]]).mean(-1).astype(np.float32)
    x0, y0, x1, y1 = 560, 340, 680, 660
    cov = q[y0:y1, x0:x1]
    o["tie"] = dict(
        label="Tie",
        default="navy",
        options=[
            dict(id=i, label=l, src=put(out, f"tie-{i}.png", fill(show(N("t_" + i)), cov > 0.97, 1.0, 5), cov, x0, y0), colour="#%02x%02x%02x" % c)
            for i, l, c, _ in TIES
        ],
    )
    o["pocket"] = dict(
        label="Pocket square",
        default="white",
        options=[
            dict(
                id="white",
                label="White",
                src=put(out, "pocket-white.png", *overlay_object(N("s_white"), N("s_none"), N("sm_white")), 640, 440),
                colour="#f4f3ef",
            ),
            dict(id="none", label="None"),
        ],
    )
    o["buttons"] = dict(
        label="Buttons",
        default="2",
        options=[
            dict(
                id=k,
                label=k + (" button" if k == "1" else " buttons"),
                src=put(out, f"buttons-{k}.png", *overlay_object(N("b_" + k), N("b_none"), N("bm_" + k)), 570, 610),
            )
            for k in "123"
        ],
    )
    return o


def patched(whole, part, window, feather=12):
    """a render of one window laid into the full render with soft borders"""
    x0, y0, x1, y1 = window
    w = np.zeros(whole.shape[:2], np.float32)
    w[y0 + feather : y1 - feather, x0 + feather : x1 - feather] = 1
    w = cv2.blur(w, (2 * feather - 1, 2 * feather - 1))[..., None]
    return whole * (1 - w) + part * w


# ------------------------------------------------------------------------------------ command line
def download():
    os.makedirs(SRC, exist_ok=True)
    for name, path in FILES.items():
        if not os.path.exists(SRC + name):
            print("download", path)
            urllib.request.urlretrieve(AVATAR + path, SRC + name + ".part")
            os.replace(SRC + name + ".part", SRC + name)


PEAK_WINDOW = (420, 280, 800, 680)  # the only part of the picture a different lapel changes


def render_figure(blend, pre, scale, spp, window=None):
    sc, o = setup(dict(tie_img=WORK + "tie_navy.png"), blend)
    cycles(sc, spp, THREADS)
    view_full(sc, scale=scale)
    data_pass(sc, o, "cloth", WORK + pre + "data.exr")
    np.save(WORK + pre + "data.npy", readexr(WORK + pre + "data.exr"))
    os.remove(WORK + pre + "data.exr")
    if window:
        crop(sc, *window)
    exr(sc)
    sc.render.filepath = WORK + pre + "beauty.exr"
    bpy.ops.render.render(write_still=True)
    np.save(WORK + pre + "beauty.npy", readexr(WORK + pre + "beauty.exr"))
    os.remove(WORK + pre + "beauty.exr")


def write_pack(out, full=True, peak=False):
    N = lambda n: np.load(WORK + n + ".npy")
    main_ = pack(out, N("beauty"), N("data"))
    if not full:
        return
    if peak:
        pack(Path(out) / "peak", patched(N("beauty"), N("pk_beauty"), PEAK_WINDOW), N("pk_data"), ref=main_["ref"])
        (Path(out) / "peak" / "model.json").unlink()
    f = Path(out) / "model.json"
    meta = json.loads(f.read_text())
    meta["note"] = (
        "Rendered from Microsoft Rocketbox avatar Business_Male_03 (MIT, see LICENSE-Rocketbox.txt) by "
        "pipeline/build_model_3d.py. Replace the pack with a photographed model to upgrade further."
    )
    meta["overlays"] = overlays(out, main_["p"])
    if peak:
        meta["variants"] = {
            "lapel": {
                "label": "Lapel",
                "default": "notch",
                "options": [{"id": "notch", "label": "Notch", "dir": "model"}, {"id": "peak", "label": "Peak", "dir": "model/peak"}],
            }
        }
    f.write_text(json.dumps(meta, indent=2, ensure_ascii=False) + "\n")


def main():
    global WORK, SRC, THREADS
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--work", default=str(Path.home() / ".cache" / "montlino-model"), help="folder for downloads and intermediate renders")
    ap.add_argument("--out", default=str(OUT), help="where the pack is written (default: site/model)")
    ap.add_argument("--samples", type=int, default=56)
    ap.add_argument("--threads", type=int, default=3)
    ap.add_argument("--draft", action="store_true", help="small preview without overlays, written to WORK/draft")
    ap.add_argument("--peak", action="store_true", help="also render the experimental peak-lapel variant into peak/")
    ap.add_argument("--compose-only", action="store_true", help="reuse the renders in the work folder")
    a = ap.parse_args()
    WORK = str(Path(a.work).resolve()) + "/"
    SRC = WORK + "avatar/"
    THREADS = a.threads
    os.makedirs(WORK, exist_ok=True)
    if not a.compose_only:
        download()
        prep(WORK)
        make_ties()
        build(CFG)
        render_figure("posed.blend", "", 1 / 3 if a.draft else 1.0, 24 if a.draft else a.samples)
        if not a.draft:
            render_layers(int(a.samples * 1.4))
        if a.peak and not a.draft:
            build({**CFG, "lapel": "peak", "file": "posed_peak.blend"})
            render_figure("posed_peak.blend", "pk_", 1.0, a.samples, PEAK_WINDOW)
    write_pack(WORK + "draft" if a.draft else a.out, not a.draft, a.peak)


THREADS = 3
if __name__ == "__main__":
    main()
