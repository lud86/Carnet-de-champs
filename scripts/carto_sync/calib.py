#!/usr/bin/env python3
"""Carto Plaine — extraction des réflectances Sentinel-2 de toutes les parcelles du Carnet autour de dates données,
pour caler les modèles de biomasse sur des références externes (mesures, conseils Farmstar…).

Lancé à la demande par GitHub Actions (.github/workflows/carto-calib.yml) avec la liste des dates.
Sortie : un fichier compressé par image (10 bandes + SCL sur la grille de 10 m de chaque parcelle)
et fields.json (contours et grilles), publiés comme artefact du lancement (conservé 1 jour).
"""
import datetime as dt, json, os, sys
import numpy as np

sys.path.insert(0, os.path.dirname(__file__))
import sync  # noqa: E402

BANDS = ["green", "red", "rededge1", "rededge2", "rededge3", "nir08", "swir16", "swir22", "nir", "scl"]
OUT = os.environ.get("OUT_DIR", "calib_out")


def items_near(day, span, bbox):
    d = dt.date.fromisoformat(day)
    a, b = d - dt.timedelta(days=span), d + dt.timedelta(days=span)
    body = {"collections": ["sentinel-2-l2a"], "bbox": list(bbox), "datetime": f"{a}T00:00:00Z/{b}T23:59:59Z", "limit": 100,
            "query": {"eo:cloud_cover": {"lt": 90}}}
    return sync.stac_search(sync.S2_SEARCH, body)


def process(it, fields, farm_bbox):
    import rasterio
    A = it["assets"]
    if any(k not in A for k in BANDS):
        return None
    epsg = sync.epsg_of(it, A["red"])
    tf = sync.transformer(epsg)
    w, so, e, n = farm_bbox
    xs, ys = tf.transform([w, e, e, w], [so, so, n, n])
    bxy = (min(xs) - 60, min(ys) - 60, max(xs) + 60, max(ys) + 60)
    env = {"GDAL_DISABLE_READDIR_ON_OPEN": "EMPTY_DIR", "GDAL_HTTP_MULTIRANGE": "YES", "GDAL_HTTP_MERGE_CONSECUTIVE_RANGES": "YES", "VSI_CACHE": "TRUE"}
    with rasterio.Env(**env):
        ras = [sync.read_window(A[k]["href"], bxy) for k in BANDS]
    if ras[1][0].size == 0:
        return None
    pr = it["properties"]
    meta = {"id": it["id"], "date": pr["datetime"], "cloud": pr.get("eo:cloud_cover"), "baseline": pr.get("s2:processing_baseline"),
            "boa_applied": pr.get("earthsearch:boa_offset_applied"), "sun_elevation": pr.get("view:sun_elevation"), "sun_azimuth": pr.get("view:sun_azimuth"),
            "incidence": pr.get("view:incidence_angle"), "off_nadir": pr.get("view:off_nadir"), "view_azimuth": pr.get("view:azimuth"),
            "bands": {k: (A[k].get("raster:bands") or [{}])[0] for k in BANDS}, "fields": {}}
    arrays = {}
    for f in fields:
        x, y = tf.transform(f.cx, f.cy)
        vals, inside = [], None
        for (arr, tr) in ras:
            v, ok = sync.sample(arr, tr, x, y)
            vals.append(v.astype(np.int32))
            inside = ok if inside is None else inside & ok
        if inside.mean() < 0.5:
            continue
        clear = np.isin(vals[9], (4, 5))
        meta["fields"][f.id] = {"n": int(f.mask.sum()), "clear": float((inside & clear).mean())}
        arrays[f.id] = np.stack(vals).astype(np.int16)
    return meta, arrays


def main():
    dates = [d.strip() for d in os.environ.get("CALIB_DATES", "").split(",") if d.strip()]
    span = int(os.environ.get("CALIB_SPAN", "4"))
    fields = sync.load_fields()
    os.makedirs(OUT, exist_ok=True)
    json.dump([{"id": f.id, "name": f.name, "rings": f.rings, "grid": f.grid(), "mask": np.flatnonzero(f.mask).tolist()} for f in fields],
              open(os.path.join(OUT, "fields.json"), "w"))
    xs = [p[0] for f in fields for r in f.rings for p in r]
    ys = [p[1] for f in fields for r in f.rings for p in r]
    farm = (min(xs), min(ys), max(xs), max(ys))
    sync.log(len(fields), "parcelles, dates", dates)
    seen = set()
    for d in dates:
        for it in sorted(items_near(d, span, farm), key=lambda i: i["properties"]["datetime"]):
            if it["id"] in seen:
                continue
            seen.add(it["id"])
            try:
                r = process(it, fields, farm)
            except Exception as e:
                sync.log("échec", it["id"], e)
                continue
            if not r or not r[1]:
                continue
            meta, arrays = r
            np.savez_compressed(os.path.join(OUT, it["id"] + ".npz"), **arrays)
            json.dump(meta, open(os.path.join(OUT, it["id"] + ".json"), "w"))
            cl = np.mean([v["clear"] for v in meta["fields"].values()])
            sync.log(it["id"], meta["date"][:10], f"{len(arrays)} parcelles, {cl:.0%} dégagé")


if __name__ == "__main__":
    main()
