#!/usr/bin/env python3
"""Carto Plaine — synchronisation des images satellite de toutes les parcelles du Carnet de Champs.

Lancé chaque nuit par GitHub Actions (.github/workflows/carto-sync.yml).
1. Lit les parcelles du Carnet (dépôt GitHub privé des données).
2. Cherche les images Sentinel-2 L2A (Earth Search) et Landsat 4 à 9 Collection 2 L2 (Planetary Computer)
   sur l'emprise de l'exploitation, année par année, de la plus récente à la plus ancienne.
3. Pour chaque image : lit une seule fenêtre couvrant l'exploitation, masque les nuages, calcule le NDVI
   et le découpe sur la grille de 10 m de chaque parcelle.
4. Calcule pour chaque parcelle et chaque année le NDVI « au pic » (moyenne des images claires
   à ± 20 jours de la date où la parcelle est la plus verte).
5. Enregistre tout dans Cloudflare R2 (ou dans un dossier local pour les essais).
Reprend là où il s'était arrêté : une image déjà traitée n'est jamais relue.
"""
import base64, datetime as dt, json, math, os, sys, time, warnings, zlib
import numpy as np
import requests

warnings.filterwarnings("ignore", category=RuntimeWarning)
T_START = time.time()
MAX_MIN = float(os.environ.get("MAX_MINUTES", "300"))
NOW = dt.datetime.now(dt.timezone.utc)
CELL = 10.0
NODATA = -32768


def log(*a):
    print(f"[{(time.time() - T_START) / 60:5.1f} min]", *a, flush=True)


def time_left():
    return MAX_MIN - (time.time() - T_START) / 60


# ---------------------------------------------------------------- stockage
class Store:
    """Cloudflare R2 (API S3) si les identifiants sont fournis, sinon un dossier local."""

    def __init__(self):
        self.prefix = os.environ.get("DATA_PREFIX", "test").strip("/")
        if os.environ.get("R2_ACCESS_KEY_ID"):
            import boto3, re
            # l'identifiant de compte (32 caractères hexadécimaux) est extrait même si le secret contient l'adresse complète
            raw = os.environ.get("R2_ACCOUNT_ID", "")
            m = re.search(r"[0-9a-f]{32}", raw.lower())
            os.environ["R2_ACCOUNT_ID"] = m.group(0) if m else raw.strip()
            if not os.environ.get("R2_JURISDICTION") and re.search(r"\.eu\.r2\.cloudflarestorage", raw):
                os.environ["R2_JURISDICTION"] = "eu"
            self.s3 = boto3.client(
                "s3", region_name="auto",
                endpoint_url=os.environ.get("R2_ENDPOINT") or "https://{}.{}r2.cloudflarestorage.com".format(
                    os.environ["R2_ACCOUNT_ID"], (os.environ.get("R2_JURISDICTION", "").strip().lower() + ".") if os.environ.get("R2_JURISDICTION", "").strip() else ""),
                aws_access_key_id=os.environ["R2_ACCESS_KEY_ID"].strip(),
                aws_secret_access_key=os.environ["R2_SECRET_ACCESS_KEY"].strip())
            self.bucket = os.environ["R2_BUCKET"].strip()
            self.dir = None
        else:
            self.s3 = None
            self.dir = os.environ.get("OUT_DIR", "carto_out")

    def key(self, k):
        return f"{self.prefix}/{k}"

    def get_json(self, k):
        try:
            if self.s3:
                o = self.s3.get_object(Bucket=self.bucket, Key=self.key(k))
                return json.loads(o["Body"].read())
            with open(os.path.join(self.dir, self.key(k))) as f:
                return json.load(f)
        except Exception:
            return None

    def put_json(self, k, obj):
        body = json.dumps(obj, separators=(",", ":")).encode()
        if self.s3:
            self.s3.put_object(Bucket=self.bucket, Key=self.key(k), Body=body, ContentType="application/json", CacheControl="no-cache")
        else:
            p = os.path.join(self.dir, self.key(k))
            os.makedirs(os.path.dirname(p), exist_ok=True)
            with open(p, "wb") as f:
                f.write(body)

    def set_cors(self, origins):
        if not self.s3:
            return
        try:
            self.s3.put_bucket_cors(Bucket=self.bucket, CORSConfiguration={"CORSRules": [
                {"AllowedOrigins": origins, "AllowedMethods": ["GET", "HEAD"], "AllowedHeaders": ["*"], "MaxAgeSeconds": 3600}]})
        except Exception as e:  # la règle peut aussi être posée à la main dans le tableau de bord
            log("CORS non appliqué :", e)


def pack(arr):
    return base64.b64encode(zlib.compress(np.asarray(arr, dtype="<i2").tobytes(), 6)).decode()


def unpack(s, n):
    return np.frombuffer(zlib.decompress(base64.b64decode(s)), dtype="<i2").reshape(-1, n)


# ---------------------------------------------------------------- parcelles (même grille que core.js)
def m_per_deg_lat(lat):
    r = math.radians(lat)
    return 111132.92 - 559.82 * math.cos(2 * r) + 1.175 * math.cos(4 * r) - 0.0023 * math.cos(6 * r)


def m_per_deg_lon(lat):
    r = math.radians(lat)
    return 111412.84 * math.cos(r) - 93.5 * math.cos(3 * r) + 0.118 * math.cos(5 * r)


def points_in_rings(x, y, rings):
    """Masque des points dans le polygone (anneau extérieur moins les trous), vectorisé."""
    def in_ring(ring):
        inside = np.zeros(x.shape, bool)
        r = np.asarray(ring)
        xi, yi = r[:, 0], r[:, 1]
        xj, yj = np.roll(xi, 1), np.roll(yi, 1)
        for a, b, c, d in zip(xi, yi, xj, yj):
            if b == d:
                continue
            cross = ((b > y) != (d > y)) & (x < (c - a) * (y - b) / (d - b) + a)
            inside ^= cross
        return inside
    m = in_ring(rings[0])
    for h in rings[1:]:
        m &= ~in_ring(h)
    return m


class Field:
    def __init__(self, fid, name, rings):
        self.id, self.name, self.rings = fid, name, rings
        xs = [p[0] for r in rings for p in r]
        ys = [p[1] for r in rings for p in r]
        w, e, s, n = min(xs), max(xs), min(ys), max(ys)
        lat0 = (s + n) / 2
        self.dLon, self.dLat = CELL / m_per_deg_lon(lat0), CELL / m_per_deg_lat(lat0)
        self.nx, self.ny = max(1, math.ceil((e - w) / self.dLon)), max(1, math.ceil((n - s) / self.dLat))
        self.west, self.north = w, n
        self.bbox = (w, s, e, n)
        ii, jj = np.meshgrid(np.arange(self.nx), np.arange(self.ny))
        cx = self.west + (ii.ravel() + 0.5) * self.dLon
        cy = self.north - (jj.ravel() + 0.5) * self.dLat
        self.mask = points_in_rings(cx, cy, rings)
        self.cx, self.cy = cx[self.mask], cy[self.mask]  # centres des cellules dans la parcelle
        self.ncell = self.nx * self.ny

    def grid(self):
        return {"west": self.west, "north": self.north, "dLon": self.dLon, "dLat": self.dLat, "nx": self.nx, "ny": self.ny, "cell": CELL}


def load_fields():
    if os.environ.get("CARNET_FILE"):
        data = json.load(open(os.environ["CARNET_FILE"]))
    else:
        r = requests.get(f"https://api.github.com/repos/{os.environ['CARNET_REPO']}/contents/{os.environ['CARNET_PATH']}",
                         headers={"Authorization": "Bearer " + os.environ["CARNET_TOKEN"], "Accept": "application/vnd.github.v3.raw"}, timeout=60)
        r.raise_for_status()
        data = r.json()
    out = []
    for f in (data.get("fields") or {}).values():
        b = f.get("boundary") or []
        if f.get("archived") or not b or len(b[0]) < 3:
            continue
        rings = [[[p[1], p[0]] for p in ring] for ring in b if len(ring) >= 3]
        fl = Field(f["id"], f.get("name", f["id"]), rings)
        if fl.mask.any():
            out.append(fl)
    return out


# ---------------------------------------------------------------- catalogues d'images
S2_SEARCH = os.environ.get("S2_SEARCH", "https://earth-search.aws.element84.com/v1/search")
PC_SEARCH = os.environ.get("PC_SEARCH", "https://planetarycomputer.microsoft.com/api/stac/v1/search")
PC_TOKEN_URL = "https://planetarycomputer.microsoft.com/api/sas/v1/token/landsat-c2-l2"
_pc = {"token": None, "t": 0}


def pc_token():
    if not _pc["token"] or time.time() - _pc["t"] > 1500:
        r = requests.get(PC_TOKEN_URL, timeout=60)
        r.raise_for_status()
        _pc["token"], _pc["t"] = r.json()["token"], time.time()
    return _pc["token"]


def stac_search(url, body):
    if os.environ.get("STAC_MOCK"):
        return json.load(open(os.environ["STAC_MOCK"])).get(body["collections"][0], [])
    items, nxt, payload = [], url, dict(body)
    for _ in range(40):
        r = requests.post(nxt, json=payload, timeout=120)
        r.raise_for_status()
        j = r.json()
        items += j.get("features", [])
        link = next((l for l in j.get("links", []) if l.get("rel") == "next"), None)
        if not link:
            break
        nxt = link["href"]
        payload = dict(body, **(link.get("body") or {}))
    return items


SOURCES = {
    "S2": {"url": S2_SEARCH, "collection": "sentinel-2-l2a", "first": 2015, "red": "red", "nir": "nir", "qa": "scl", "scale": 1e-4, "offset": 0.0},
    "L": {"url": PC_SEARCH, "collection": "landsat-c2-l2", "first": 1984, "red": "red", "nir": "nir08", "qa": "qa_pixel", "scale": 2.75e-5, "offset": -0.2},
}


def list_items(src, year, bbox):
    s = SOURCES[src]
    body = {"collections": [s["collection"]], "bbox": list(bbox), "datetime": f"{year}-01-01T00:00:00Z/{year}-12-31T23:59:59Z",
            "limit": 250, "query": {"eo:cloud_cover": {"lt": 80}}}
    if src == "L":
        body["query"]["platform"] = {"in": ["landsat-4", "landsat-5", "landsat-7", "landsat-8", "landsat-9"]}
    items = stac_search(s["url"], body)
    return sorted(items, key=lambda it: it["properties"]["datetime"], reverse=True)


def sat_code(src, it):
    p = (it["properties"].get("platform") or "").lower()
    if src == "S2":
        return "S2" + (p[-1].upper() if p and p[-1] in "abc" else "")
    return "L" + "".join(c for c in p if c.isdigit())


def epsg_of(it, asset):
    p = dict(it["properties"], **asset)
    if p.get("proj:epsg"):
        return int(p["proj:epsg"])
    if p.get("proj:code"):
        return int(str(p["proj:code"]).split(":")[-1])
    return None


# ---------------------------------------------------------------- lecture et NDVI
_tf = {}


def transformer(epsg):
    from pyproj import Transformer
    if epsg not in _tf:
        _tf[epsg] = Transformer.from_crs(4326, epsg, always_xy=True)
    return _tf[epsg]


def read_window(href, bounds_xy):
    import rasterio
    from rasterio.windows import from_bounds
    with rasterio.open(href) as ds:
        win = from_bounds(*bounds_xy, transform=ds.transform).round_offsets().round_lengths()
        win = win.intersection(rasterio.windows.Window(0, 0, ds.width, ds.height))
        arr = ds.read(1, window=win)
        tr = ds.window_transform(win)
    return arr, tr


def sample(arr, tr, x, y):
    col = np.floor((x - tr.c) / tr.a).astype(int)
    row = np.floor((y - tr.f) / tr.e).astype(int)
    ok = (col >= 0) & (row >= 0) & (col < arr.shape[1]) & (row < arr.shape[0])
    out = np.zeros(x.shape, arr.dtype)
    out[ok] = arr[row[ok], col[ok]]
    return out, ok


def process_item(src, it, fields, farm_bbox):
    s = SOURCES[src]
    A = it["assets"]
    aR, aN, aQ = A.get(s["red"]), A.get(s["nir"]), A.get(s["qa"])
    if not (aR and aN and aQ):
        return {}
    epsg = epsg_of(it, aR)
    if not epsg:
        return {}
    tf = transformer(epsg)
    w, so, e, n = farm_bbox
    xs, ys = tf.transform([w, e, e, w], [so, so, n, n])
    bxy = (min(xs) - 60, min(ys) - 60, max(xs) + 60, max(ys) + 60)
    sign = (lambda h: h + ("&" if "?" in h else "?") + pc_token()) if src == "L" and not os.environ.get("STAC_MOCK") else (lambda h: h)
    gdal_env = {"GDAL_DISABLE_READDIR_ON_OPEN": "EMPTY_DIR", "GDAL_HTTP_MULTIRANGE": "YES", "GDAL_HTTP_MERGE_CONSECUTIVE_RANGES": "YES", "VSI_CACHE": "TRUE"}
    import rasterio
    with rasterio.Env(**gdal_env):
        red, trR = read_window(sign(aR["href"]), bxy)
        nir, trN = read_window(sign(aN["href"]), bxy)
        qa, trQ = read_window(sign(aQ["href"]), bxy)
    if red.size == 0:
        return {}

    def band(a):
        b = (a.get("raster:bands") or [{}])[0]
        sc, of = b.get("scale", s["scale"]), b.get("offset")
        # Earth Search : « boa_offset_applied » = fichiers déjà corrigés, l'offset −0,1 de raster:bands ne doit pas être réappliqué
        if src == "S2" and it["properties"].get("earthsearch:boa_offset_applied") is True:
            return sc, 0.0
        if of is None:
            of = s["offset"]
            if src == "S2" and float(it["properties"].get("s2:processing_baseline") or 0) >= 4 and not it["properties"].get("earthsearch:boa_offset_applied"):
                of = -0.1
        return sc, of
    (sr, orr), (sn, on) = band(aR), band(aN)
    out = {}
    for f in fields:
        x, y = tf.transform(f.cx, f.cy)
        r, okr = sample(red, trR, x, y)
        nn, okn = sample(nir, trN, x, y)
        q, okq = sample(qa, trQ, x, y)
        inside = okr & okn & okq
        if inside.mean() < 0.5:
            continue  # parcelle hors de cette image
        if src == "S2":
            clear = np.isin(q, (4, 5, 6))
        else:
            clear = (q != 0) & ((q.astype(np.int64) & 63) == 0)
        R = r * sr + orr
        N = nn * sn + on
        valid = inside & clear & (r > 0) & (nn > 0) & ((N + R) > 0)
        nd = np.full(f.cx.shape, np.nan, np.float32)
        nd[valid] = ((N - R) / (N + R))[valid]
        nd[(nd < -1) | (nd > 1)] = np.nan
        out[f.id] = nd
    return out


# ---------------------------------------------------------------- fichiers par parcelle et par année
def full_grid(f, vals):
    g = np.full(f.ncell, NODATA, np.int16)
    v = np.where(np.isfinite(vals), np.round(vals * 10000), NODATA).astype(np.int16)
    g[f.mask] = v
    return g


FIX = "s2-offset-1"  # correction du 7/12/2026 : NDVI Sentinel-2 depuis 2022 calculés avec l'offset appliqué deux fois


def wrong_s2(scene):
    return scene.get("sat", "").startswith("S2") and scene["date"][:10] >= "2022-01-25"


class YearFile:
    def __init__(self, store, f, year):
        self.store, self.f, self.year = store, f, year
        self.k = f"fields/{f.id}/{year}.json"
        d = store.get_json(self.k)
        self.scenes, self.stack = [], np.zeros((0, f.ncell), np.int16)
        self.dirty = False
        if d and d.get("grid", {}).get("nx") == f.nx and d["grid"].get("ny") == f.ny and d.get("scenes"):
            self.scenes = d["scenes"]
            self.stack = unpack(d["data"], f.ncell).copy()
            if d.get("fix") != FIX:  # retire les images Sentinel-2 fausses, elles seront retraitées
                keep = [i for i, sc in enumerate(self.scenes) if not wrong_s2(sc)]
                if len(keep) != len(self.scenes):
                    self.scenes = [self.scenes[i] for i in keep]
                    self.stack = self.stack[keep]
                    self.dirty = True

    def add(self, meta, vals):
        g = full_grid(self.f, vals)
        fin = np.isfinite(vals)
        meta = dict(meta, valid=round(float(fin.mean()), 3), mean=round(float(np.nanmean(vals)), 4) if fin.any() else None)
        # une seule image par date et par satellite (tuiles qui se recouvrent) : on garde la plus dégagée
        for i, s in enumerate(self.scenes):
            if s["date"][:10] == meta["date"][:10] and s["sat"] == meta["sat"]:
                if meta["valid"] > s["valid"]:
                    self.scenes[i], self.stack[i] = meta, g
                    self.dirty = True
                return
        self.scenes.append(meta)
        self.stack = np.vstack([self.stack, g[None, :]])
        self.dirty = True

    def save(self):
        if not self.dirty:
            return
        order = np.argsort([s["date"] for s in self.scenes])
        self.scenes = [self.scenes[i] for i in order]
        self.stack = self.stack[order]
        self.store.put_json(self.k, {"v": 1, "fix": FIX, "field": self.f.id, "year": self.year, "grid": self.f.grid(), "scenes": self.scenes, "data": pack(self.stack)})
        self.dirty = False

    def peak(self):
        """NDVI au pic : images à au moins 80 % dégagées de mars à septembre, moyenne à ± 20 jours de la date la plus verte."""
        cand = [(i, s) for i, s in enumerate(self.scenes) if s["valid"] >= 0.8 and s.get("mean") is not None and 3 <= int(s["date"][5:7]) <= 9]
        if not cand:
            return None
        i0, s0 = max(cand, key=lambda c: c[1]["mean"])
        d0 = dt.date.fromisoformat(s0["date"][:10])
        sel = [i for i, s in cand if abs((dt.date.fromisoformat(s["date"][:10]) - d0).days) <= 20]
        st = self.stack[sel].astype(np.float32)
        st[st == NODATA] = np.nan
        with np.errstate(all="ignore"):
            m = np.nanmean(st, axis=0)
        g = np.where(np.isfinite(m), np.round(m), NODATA).astype(np.int16)
        return {"year": self.year, "date": s0["date"][:10], "n": len(sel), "mean": round(float(np.nanmean(m)) / 10000, 4), "data": pack(g)}


def publish(store, fields, touched, years_done, peaked):
    """Met à jour les NDVI au pic des parcelles-années modifiées puis l'index (lu par Carto Plaine)."""
    index = {"v": 1, "updated": dt.datetime.now(dt.timezone.utc).isoformat(timespec="minutes"), "fields": [], "progress": years_done}
    old_index = {x["id"]: x for x in (store.get_json("index.json") or {}).get("fields", [])}
    for f in fields:
        todo = [(y, yf) for (fid, y), yf in touched.items() if fid == f.id and (fid, y) not in peaked]
        peaks = None
        if todo or f.id not in old_index:
            peaks = store.get_json(f"fields/{f.id}/peaks.json") or {"v": 1, "field": f.id, "years": []}
            if peaks.get("grid", {}).get("nx") != f.nx or peaks.get("grid", {}).get("ny") != f.ny:
                peaks = {"v": 1, "field": f.id, "years": []}
            for y, yf in todo:
                p = yf.peak()
                peaks["years"] = [x for x in peaks["years"] if x["year"] != y] + ([p] if p else [])
                peaked.add((f.id, y))
            peaks["grid"] = f.grid()
            peaks["years"].sort(key=lambda x: -x["year"])
            store.put_json(f"fields/{f.id}/peaks.json", peaks)
        old = old_index.get(f.id, {})
        yrs = set(old.get("years", [])) | {y for (fid, y), yf in touched.items() if fid == f.id and yf.scenes}
        pk = [x["year"] for x in peaks["years"]] if peaks else old.get("peaks", [])
        index["fields"].append({"id": f.id, "name": f.name, "years": sorted(yrs, reverse=True), "peaks": pk})
    store.put_json("index.json", index)


# ---------------------------------------------------------------- programme principal
def main():
    store = Store()
    store.set_cors([o.strip() for o in os.environ.get("ALLOWED_ORIGINS", "https://lud86.github.io").split(",")])
    fields = load_fields()
    if not fields:
        log("Aucune parcelle avec contour dans le Carnet.")
        return
    log(f"{len(fields)} parcelles")
    farm = (min(f.bbox[0] for f in fields), min(f.bbox[1] for f in fields), max(f.bbox[2] for f in fields), max(f.bbox[3] for f in fields))
    state = store.get_json("state.json") or {"done": [], "years": {}}
    if state.get("fix") != FIX:
        # les images Sentinel-2 depuis 2022 sont à retraiter (NDVI faux) : on les sort de la liste des images faites
        state["done"] = [i for i in state["done"] if not (i.startswith("S2") and len(i.split("_")) > 2 and i.split("_")[2][:8] >= "20220125")]
        state["years"] = {k: v for k, v in state.get("years", {}).items() if not (k.startswith("S2-") and int(k[3:]) >= 2022)}
        state["fix"] = FIX
        log("Correction de l'offset Sentinel-2 : retraitement des images depuis 2022")
    done = set(state["done"])
    years_done = state.setdefault("years", {})
    first_year = int(os.environ.get("FIRST_YEAR", "1984"))
    touched = {}  # (fid, year) -> YearFile
    peaked = set()  # parcelles-années dont le NDVI au pic est à jour
    n_items = 0
    stop = False
    for year in range(NOW.year, first_year - 1, -1):  # du plus récent au plus ancien
        for src in ("S2", "L"):
            if year < SOURCES[src]["first"]:
                continue
            key = f"{src}-{year}"
            # une année passée entièrement traitée n'est plus interrogée ; l'année en cours l'est à chaque fois
            if years_done.get(key) == "complet" and year < NOW.year - 1:
                continue
            if time_left() < 10:
                stop = True
                break
            try:
                items = [it for it in list_items(src, year, farm) if it["id"] not in done]
            except Exception as e:
                log(f"{key} : recherche impossible ({e})")
                continue
            log(f"{key} : {len(items)} image(s) à traiter")
            complete = True
            for it in items:
                if time_left() < 8:
                    complete, stop = False, True
                    break
                try:
                    res = process_item(src, it, fields, farm)
                except Exception as e:
                    log("  échec", it["id"], e)
                    continue
                meta = {"id": it["id"], "date": it["properties"]["datetime"], "sat": sat_code(src, it), "cloud": it["properties"].get("eo:cloud_cover")}
                for fid, vals in res.items():
                    f = next(x for x in fields if x.id == fid)
                    yf = touched.get((fid, year)) or touched.setdefault((fid, year), YearFile(store, f, year))
                    yf.add(meta, vals)
                done.add(it["id"])
                n_items += 1
                if n_items % 25 == 0:
                    log(f"  {n_items} images traitées")
                if n_items % 60 == 0:  # enregistrement régulier : les cartes apparaissent au fil de l'eau
                    for (fid, y), yf in list(touched.items()):
                        if y == year:
                            yf.save()
                            peaked.discard((fid, y))
                    state["done"] = sorted(done)
                    store.put_json("state.json", state)
                    publish(store, fields, touched, years_done, peaked)
            if complete:
                years_done[key] = "complet"
            # enregistrement au fil de l'eau : rien n'est perdu si le temps imparti est dépassé
            for (fid, y), yf in list(touched.items()):
                if y == year:
                    yf.save()
            state["done"] = sorted(done)
            store.put_json("state.json", state)
            for (fid, y) in list(peaked):
                if y == year:
                    peaked.discard((fid, y))
            publish(store, fields, touched, years_done, peaked)
            if stop:
                break
        if stop:
            break
    publish(store, fields, touched, years_done, peaked)
    log(f"Terminé : {n_items} image(s) traitée(s) cette fois-ci.")


if __name__ == "__main__":
    main()
