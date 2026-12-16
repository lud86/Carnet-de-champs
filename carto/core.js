/* Carto Plaine — cœur de calcul (sans dépendance au navigateur, testable sous Node) */
(function (root) {
  'use strict';
  const RAD = Math.PI / 180;

  // ---------- Repère local AgOpenGPS (identique à CNMEA d'AOG) ----------
  function mPerDegLat(lat) {
    return 111132.92 - 559.82 * Math.cos(2 * lat * RAD) + 1.175 * Math.cos(4 * lat * RAD) - 0.0023 * Math.cos(6 * lat * RAD);
  }
  function mPerDegLon(lat) {
    return 111412.84 * Math.cos(lat * RAD) - 93.5 * Math.cos(3 * lat * RAD) + 0.118 * Math.cos(5 * lat * RAD);
  }
  function LocalPlane(latStart, lonStart) {
    const mLat = mPerDegLat(latStart);
    return {
      latStart, lonStart,
      toLocal(lat, lon) { return { n: (lat - latStart) * mLat, e: (lon - lonStart) * mPerDegLon(lat) }; },
      toWGS(n, e) { const lat = n / mLat + latStart; return { lat, lon: e / mPerDegLon(lat) + lonStart }; }
    };
  }

  const lines = t => String(t).replace(/\r/g, '').split('\n').map(s => s.trim());
  const num = s => parseFloat(String(s).replace(',', '.'));

  function parseFieldTxt(text) {
    const L = lines(text);
    const k = L.findIndex(s => /^StartFix/i.test(s));
    if (k < 0 || !L[k + 1]) return null;
    const [lat, lon] = L[k + 1].split(',').map(Number);
    return isFinite(lat) && isFinite(lon) ? { lat, lon } : null;
  }

  // Boundary.txt → anneaux [[lon,lat],...] (le premier est le contour extérieur)
  function parseBoundaryTxt(text, plane) {
    const L = lines(text).filter(s => s.length);
    const rings = [];
    let i = L[0] && L[0].startsWith('$') ? 1 : 0;
    while (i < L.length) {
      if (/^(true|false)$/i.test(L[i])) i++;
      const count = parseInt(L[i], 10);
      if (!isFinite(count) || count <= 0) break;
      i++;
      const ring = [];
      for (let k = 0; k < count && i < L.length; k++, i++) {
        const p = L[i].split(',').map(Number);
        if (p.length >= 2 && isFinite(p[0]) && isFinite(p[1])) {
          const w = plane.toWGS(p[1], p[0]);
          ring.push([w.lon, w.lat]);
        }
      }
      if (ring.length >= 3) rings.push(closeRing(ring));
    }
    return rings;
  }

  // Lignes de guidage AgOpenGPS → [{ name, kind: 'ab' | 'curve', pts: [[lon,lat],...] }]
  // TrackLines.txt (AOG 5.7+ : nom, cap, A « e,n », B « e,n », décalage, mode, visible, nombre de points, points « e,n,cap »),
  // ABLines.txt (anciennes versions : « nom,cap en degrés,e,n » par ligne), CurveLines.txt (nom, cap, nombre, points)
  function parseGuidance(t, plane) {
    const out = [], P = (e, n) => { const w = plane.toWGS(n, e); return [w.lon, w.lat]; };
    const xy = s => { const v = String(s || '').split(',').map(num); return v.length >= 2 && isFinite(v[0]) && isFinite(v[1]) ? v : null; };
    if (t.tracks) {
      const L = lines(t.tracks).filter(s => s.length); let i = L[0] && L[0].startsWith('$') ? 1 : 0;
      while (i + 7 < L.length) {
        const name = L[i], A = xy(L[i + 2]), B = xy(L[i + 3]), mode = parseInt(L[i + 5], 10), cnt = parseInt(L[i + 7], 10), nudge = num(L[i + 4]) || 0;
        if (!A || !B || !isFinite(cnt) || cnt < 0) break;
        const pts = []; for (let k = 0; k < cnt; k++) { const q = xy(L[i + 8 + k]); if (q) pts.push(P(q[0], q[1])); }
        const vis = !/^false$/i.test(L[i + 6]);
        if (mode === 2 || pts.length < 2) { if (Math.hypot(B[0] - A[0], B[1] - A[1]) > 0.5) out.push({ name, kind: 'ab', mode: 2, nudge, pts: [P(A[0], A[1]), P(B[0], B[1])], vis }); }
        else if (mode === 4 || mode === 32 || mode === 8 || mode === 16) out.push({ name, kind: mode === 4 ? 'curve' : 'bnd', mode, nudge, pts, vis });
        i += 8 + cnt;
      }
    }
    if (t.ab) for (const l of lines(t.ab)) {
      const v = l.split(','); if (v.length < 4) continue;
      const h = num(v[1]) * Math.PI / 180, e = num(v[2]), n = num(v[3]); if (![h, e, n].every(isFinite)) continue;
      out.push({ name: v[0], kind: 'ab', pts: [P(e, n), P(e + 100 * Math.sin(h), n + 100 * Math.cos(h))], vis: true });
    }
    if (t.curves) {
      const L = lines(t.curves).filter(s => s.length); let i = L[0] && L[0].startsWith('$') ? 1 : 0;
      while (i + 2 < L.length) {
        const name = L[i], cnt = parseInt(L[i + 2], 10); if (!isFinite(cnt) || cnt < 0) break;
        const pts = []; for (let k = 0; k < cnt; k++) { const q = xy(L[i + 3 + k]); if (q) pts.push(P(q[0], q[1])); }
        if (pts.length >= 2) out.push({ name, kind: 'curve', pts, vis: true });
        i += 3 + cnt;
      }
    }
    return out;
  }

  // Elevation.txt d'AgOpenGPS → [[lon, lat, altitude], ...]. En-tête comme Field.txt, puis une ligne par point :
  // « latitude,longitude,altitude,qualité,easting,northing,cap,roulis ». Si les deux premières valeurs ne sont pas des
  // coordonnées géographiques, on prend easting/northing dans le repère du champ.
  function parseElevationTxt(text, plane) {
    const out = [], L = String(text).split(/\r?\n/);
    let k = L.findIndex(s => /^StartFix/i.test(s.trim())); k = k < 0 ? 0 : k + 2;
    for (let i = k; i < L.length; i++) {
      const v = L[i].split(','); if (v.length < 3) continue;
      const a = +v[0], b = +v[1], z = +v[2]; if (!isFinite(a) || !isFinite(b) || !isFinite(z) || z === 0) continue;
      if (Math.abs(a - plane.latStart) < 1 && Math.abs(b - plane.lonStart) < 1) out.push([b, a, z]);
      else if (v.length >= 6 && isFinite(+v[4]) && isFinite(+v[5])) { const w = plane.toWGS(+v[5], +v[4]); out.push([w.lon, w.lat, z]); }
    }
    return out;
  }
  // points d'altitude → grille de la parcelle : moyenne par case, trous comblés de proche en proche, léger lissage
  function elevGrid(pts, g, mask) {
    const n = g.nx * g.ny, sum = new Float64Array(n), cnt = new Uint32Array(n);
    for (const p of pts) { const c = cellOf(g, p[0], p[1]); if (c >= 0) { sum[c] += p[2]; cnt[c]++; } }
    let grid = new Float32Array(n).fill(NaN), have = 0;
    for (let k = 0; k < n; k++) if (cnt[k]) { grid[k] = sum[k] / cnt[k]; if (mask[k]) have++; }
    if (!have) return null;
    for (let it = 0; it < 40; it++) {
      let miss = 0; const nx = Float32Array.from(grid);
      for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) { const k = j * g.nx + i; if (Number.isFinite(grid[k]) || !mask[k]) continue;
        let s = 0, c = 0; for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) { const ii = i + di, jj = j + dj; if (ii < 0 || jj < 0 || ii >= g.nx || jj >= g.ny) continue; const v = grid[jj * g.nx + ii]; if (Number.isFinite(v)) { s += v; c++; } }
        if (c) nx[k] = s / c; else miss++; }
      grid = nx; if (!miss) break;
    }
    const sm = new Float32Array(n).fill(NaN);
    for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) { const k = j * g.nx + i; if (!mask[k]) continue; let s = 0, c = 0;
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) { const ii = i + di, jj = j + dj; if (ii < 0 || jj < 0 || ii >= g.nx || jj >= g.ny) continue; const v = grid[jj * g.nx + ii]; if (Number.isFinite(v)) { s += v; c++; } }
      if (c) sm[k] = s / c; }
    return { grid: sm, cover: have / mask.reduce((a, b) => a + b, 0) };
  }
  // pente (%) d'une grille d'altitude, cases de g.cell m
  function slopeGrid(z, g) {
    const out = new Float32Array(z.length).fill(NaN), at = (i, j) => i >= 0 && j >= 0 && i < g.nx && j < g.ny ? z[j * g.nx + i] : NaN;
    for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) { const k = j * g.nx + i; if (!Number.isFinite(z[k])) continue;
      const l = at(i - 1, j), r = at(i + 1, j), u = at(i, j - 1), d = at(i, j + 1);
      const dx = Number.isFinite(l) && Number.isFinite(r) ? (r - l) / (2 * g.cell) : Number.isFinite(r) ? (r - z[k]) / g.cell : Number.isFinite(l) ? (z[k] - l) / g.cell : 0;
      const dy = Number.isFinite(u) && Number.isFinite(d) ? (d - u) / (2 * g.cell) : Number.isFinite(d) ? (d - z[k]) / g.cell : Number.isFinite(u) ? (z[k] - u) / g.cell : 0;
      out[k] = Math.hypot(dx, dy) * 100; }
    return out;
  }

  // KML → liste de polygones (chacun = liste d'anneaux)
  function parseKml(text) {
    const polys = [];
    const polyRe = /<Polygon[\s\S]*?<\/Polygon>/gi;
    const coordsOf = block => {
      const m = /<coordinates>([\s\S]*?)<\/coordinates>/i.exec(block);
      if (!m) return null;
      const ring = m[1].trim().split(/\s+/).map(t => t.split(',').map(Number)).filter(p => isFinite(p[0]) && isFinite(p[1])).map(p => [p[0], p[1]]);
      return ring.length >= 3 ? closeRing(ring) : null;
    };
    let m;
    while ((m = polyRe.exec(text))) {
      const outer = /<outerBoundaryIs>([\s\S]*?)<\/outerBoundaryIs>/i.exec(m[0]);
      const r0 = coordsOf(outer ? outer[1] : m[0]);
      if (!r0) continue;
      const rings = [r0];
      const innerRe = /<innerBoundaryIs>([\s\S]*?)<\/innerBoundaryIs>/gi;
      let n;
      while ((n = innerRe.exec(m[0]))) { const r = coordsOf(n[1]); if (r) rings.push(r); }
      polys.push(rings);
    }
    if (!polys.length) { // contour en LineString
      const r = coordsOf(text);
      if (r) polys.push([r]);
    }
    return polys;
  }

  // Field.kml d'AgOpenGPS : seulement le dossier « Boundaries » (le fichier contient aussi lignes AB, drapeaux,
  // chemins, surfaces travaillées… qu'il ne faut pas prendre pour le contour). Rien si le champ n'a pas de contour.
  function parseAogKml(text) {
    const re = /<Folder>[\s\S]*?<\/Folder>/gi; let m;
    while ((m = re.exec(text))) {
      const nm = /<name>\s*([^<]*?)\s*<\/name>/i.exec(m[0]);
      if (nm && /^boundar/i.test(nm[1])) { const p = parseKml(m[0]); return p.filter(r => r[0].length >= 4); }
    }
    return [];
  }

  // Sections.txt (couverture AOG) → polygones par bande de section
  function parseSectionsTxt(text, plane, maxStrips) {
    const L = lines(text).filter(s => s.length);
    const out = [];
    let i = 0;
    maxStrips = maxStrips || 20000;
    while (i < L.length && out.length < maxStrips) {
      const count = parseInt(L[i], 10);
      if (!isFinite(count) || count <= 0 || L[i].includes(',')) { i++; continue; }
      i++;
      const pts = [];
      for (let k = 0; k < count && i < L.length; k++, i++) {
        if (k === 0) continue; // 1er sommet = couleur
        const p = L[i].split(',').map(Number);
        const w = plane.toWGS(p[1], p[0]);
        pts.push([+w.lon.toFixed(7), +w.lat.toFixed(7)]);
      }
      if (pts.length >= 4) {
        const left = [], right = [];
        pts.forEach((p, k) => (k % 2 ? right : left).push(p));
        out.push(closeRing(left.concat(right.reverse())));
      }
    }
    return out;
  }

  function closeRing(r) {
    const a = r[0], b = r[r.length - 1];
    if (a[0] !== b[0] || a[1] !== b[1]) r.push([a[0], a[1]]);
    return r;
  }

  // ---------- Géométrie ----------
  function pointInRing(x, y, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
      if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  function pointInPolygon(x, y, rings) {
    if (!rings.length || !pointInRing(x, y, rings[0])) return false;
    for (let k = 1; k < rings.length; k++) if (pointInRing(x, y, rings[k])) return false;
    return true;
  }
  function bboxOf(rings) {
    let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
    for (const r of rings) for (const p of r) { if (p[0] < w) w = p[0]; if (p[0] > e) e = p[0]; if (p[1] < s) s = p[1]; if (p[1] > n) n = p[1]; }
    return [w, s, e, n];
  }
  function ringAreaM2(ring, lat0) {
    const mx = mPerDegLon(lat0), my = mPerDegLat(lat0);
    let a = 0;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += (ring[j][0] * mx) * (ring[i][1] * my) - (ring[i][0] * mx) * (ring[j][1] * my);
    return Math.abs(a / 2);
  }
  function polygonAreaHa(rings) {
    if (!rings.length) return 0;
    const lat0 = (bboxOf(rings)[1] + bboxOf(rings)[3]) / 2;
    let a = ringAreaM2(rings[0], lat0);
    for (let k = 1; k < rings.length; k++) a -= ringAreaM2(rings[k], lat0);
    return a / 10000;
  }

  // ---------- Grille commune d'une parcelle ----------
  function makeGrid(rings, cell) {
    cell = cell || 10;
    const [w, s, e, n] = bboxOf(rings);
    const lat0 = (s + n) / 2;
    const mLon = mPerDegLon(lat0), mLat = mPerDegLat(lat0);
    const dLon = cell / mLon, dLat = cell / mLat;
    const nx = Math.max(1, Math.ceil((e - w) / dLon)), ny = Math.max(1, Math.ceil((n - s) / dLat));
    return { west: w, north: n, east: w + nx * dLon, south: n - ny * dLat, dLon, dLat, nx, ny, cell, lat0, mLon, mLat };
  }
  function cellCenter(g, i, j) { return [g.west + (i + 0.5) * g.dLon, g.north - (j + 0.5) * g.dLat]; }
  function gridMask(g, rings) {
    const m = new Uint8Array(g.nx * g.ny);
    for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) {
      const c = cellCenter(g, i, j);
      if (pointInPolygon(c[0], c[1], rings)) m[j * g.nx + i] = 1;
    }
    return m;
  }
  function cellOf(g, lon, lat) {
    const i = Math.floor((lon - g.west) / g.dLon), j = Math.floor((g.north - lat) / g.dLat);
    return i >= 0 && j >= 0 && i < g.nx && j < g.ny ? j * g.nx + i : -1;
  }

  // Échantillonne un raster (UTM ou autre) sur la grille. info: {ox, oy, rx, ry, w, h}, toXY(lon,lat)->[x,y]
  function sampleToGrid(raster, info, g, mask, toXY, nodata) {
    const out = new Float32Array(g.nx * g.ny).fill(NaN);
    for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) {
      const k = j * g.nx + i;
      if (mask && !mask[k]) continue;
      const c = cellCenter(g, i, j);
      const xy = toXY(c[0], c[1]);
      const px = Math.floor((xy[0] - info.ox) / info.rx), py = Math.floor((xy[1] - info.oy) / info.ry);
      if (px < 0 || py < 0 || px >= info.w || py >= info.h) continue;
      const v = raster[py * info.w + px];
      if (nodata !== undefined && v === nodata) continue;
      out[k] = v;
    }
    return out;
  }

  // ---------- Statistiques ----------
  function finite(arr) { const o = []; for (const v of arr) if (Number.isFinite(v)) o.push(v); return o; }
  function quantile(sorted, q) {
    if (!sorted.length) return NaN;
    const p = (sorted.length - 1) * q, b = Math.floor(p), r = p - b;
    return sorted[b + 1] !== undefined ? sorted[b] + r * (sorted[b + 1] - sorted[b]) : sorted[b];
  }
  function describe(arr) {
    const v = finite(arr).sort((a, b) => a - b);
    const n = v.length;
    if (!n) return { n: 0, mean: NaN, sd: NaN, cv: NaN, min: NaN, max: NaN, p5: NaN, p95: NaN };
    const mean = v.reduce((a, b) => a + b, 0) / n;
    const sd = Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1));
    return { n, mean, sd, cv: mean ? sd / Math.abs(mean) : NaN, min: v[0], max: v[n - 1], p5: quantile(v, 0.05), p95: quantile(v, 0.95), median: quantile(v, 0.5) };
  }

  // ---------- Zonage automatique ----------
  function kmeans1d(values, k) {
    let v = finite(values);
    if (v.length > 30000) { const step = v.length / 30000; v = Array.from({ length: 30000 }, (_, i) => v[Math.floor(i * step)]); }
    v.sort((a, b) => a - b);
    if (!v.length) return [];
    let c = Array.from({ length: k }, (_, i) => quantile(v, (i + 0.5) / k));
    for (let it = 0; it < 50; it++) {
      const sum = new Array(k).fill(0), cnt = new Array(k).fill(0);
      for (const x of v) { let b = 0; for (let q = 1; q < k; q++) if (Math.abs(x - c[q]) < Math.abs(x - c[b])) b = q; sum[b] += x; cnt[b]++; }
      const nc = c.map((x, q) => cnt[q] ? sum[q] / cnt[q] : x);
      const moved = nc.some((x, q) => Math.abs(x - c[q]) > 1e-9);
      c = nc;
      if (!moved) break;
    }
    return c.sort((a, b) => a - b);
  }
  function classify(values, mask, centers) {
    const out = new Int16Array(values.length);
    for (let k = 0; k < values.length; k++) {
      if (mask && !mask[k]) continue;
      const x = values[k];
      if (!Number.isFinite(x)) continue;
      let b = 0; for (let q = 1; q < centers.length; q++) if (Math.abs(x - centers[q]) < Math.abs(x - centers[b])) b = q;
      out[k] = b + 1;
    }
    return out;
  }
  function majorityFilter(cls, g, passes) {
    let cur = cls;
    for (let p = 0; p < (passes || 1); p++) {
      const nxt = new Int16Array(cur);
      for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) {
        const k = j * g.nx + i;
        if (!cur[k]) continue;
        const cnt = {};
        for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
          const ii = i + di, jj = j + dj;
          if (ii < 0 || jj < 0 || ii >= g.nx || jj >= g.ny) continue;
          const c = cur[jj * g.nx + ii];
          if (c) cnt[c] = (cnt[c] || 0) + 1;
        }
        let best = cur[k], bc = cnt[best] || 0;
        for (const c in cnt) if (cnt[c] > bc) { best = +c; bc = cnt[c]; }
        nxt[k] = best;
      }
      cur = nxt;
    }
    return cur;
  }
  // Remplit les cellules sans valeur (nuage, bord) par la classe voisine la plus fréquente
  function fillGaps(cls, mask, g) {
    let cur = new Int16Array(cls);
    for (let it = 0; it < 50; it++) {
      let missing = 0; const nxt = new Int16Array(cur);
      for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) {
        const k = j * g.nx + i;
        if (!mask[k] || cur[k]) continue;
        const cnt = {};
        for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
          const ii = i + di, jj = j + dj;
          if (ii < 0 || jj < 0 || ii >= g.nx || jj >= g.ny) continue;
          const c = cur[jj * g.nx + ii]; if (c) cnt[c] = (cnt[c] || 0) + 1;
        }
        let best = 0, bc = 0; for (const c in cnt) if (cnt[c] > bc) { best = +c; bc = cnt[c]; }
        if (best) nxt[k] = best; else missing++;
      }
      cur = nxt;
      if (!missing) break;
    }
    return cur;
  }
  function burnPolygon(zoneGrid, g, mask, rings, id) {
    for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) {
      const k = j * g.nx + i;
      if (!mask[k]) continue;
      const c = cellCenter(g, i, j);
      if (pointInPolygon(c[0], c[1], rings)) zoneGrid[k] = id;
    }
  }
  function zoneStats(zoneGrid, layer, g, mask) {
    const acc = {};
    for (let k = 0; k < zoneGrid.length; k++) {
      if (mask && !mask[k]) continue;
      const z = zoneGrid[k];
      if (!acc[z]) acc[z] = { cells: 0, vals: [] };
      acc[z].cells++;
      if (layer && Number.isFinite(layer[k])) acc[z].vals.push(layer[k]);
    }
    const out = {};
    for (const z in acc) out[z] = Object.assign({ areaHa: acc[z].cells * g.cell * g.cell / 10000 }, describe(acc[z].vals));
    return out;
  }

  // ---------- Rendement ----------
  function guessYieldAttr(keys) {
    const pri = [/vryieldvol/i, /dry.?yield/i, /yld.?vol.?dr/i, /yld.?mass.?dr/i, /yield.?kgha/i, /rendement/i, /^rdt/i, /yield/i, /yld/i];
    for (const re of pri) { const k = keys.find(x => re.test(x) && !/moist|humid|width|speed|vites/i.test(x)); if (k) return k; }
    return keys[0];
  }
  function guessUnitFactor(values) {
    const d = describe(values);
    if (d.median > 500) return { unit: 'kg/ha', f: 0.001 };
    if (d.median > 25) return { unit: 'q/ha', f: 0.1 };
    return { unit: 't/ha', f: 1 };
  }
  function parseCsv(text) {
    const L = String(text).replace(/\r/g, '').split('\n').filter(s => s.trim());
    if (!L.length) return { head: [], rows: [] };
    const sep = [';', '\t', ','].sort((a, b) => L[0].split(b).length - L[0].split(a).length)[0];
    const head = L[0].split(sep).map(s => s.trim().replace(/^"|"$/g, ''));
    const rows = L.slice(1).map(l => {
      const c = l.split(sep), o = {};
      head.forEach((h, i) => { const s = (c[i] || '').trim().replace(/^"|"$/g, ''); const v = num(s); o[h] = s !== '' && isFinite(v) && /^[-+\d.,eE]+$/.test(s) ? v : s; });
      return o;
    });
    return { head, rows };
  }
  // points: [{lon,lat,v,speed?,heading?}] dans l'ordre d'enregistrement
  function cleanYield(points, opt) {
    opt = Object.assign({ minSpeed: 2, maxTurn: 30, localRadius: 15, localTol: 0.4, iqrK: 2 }, opt || {});
    const reasons = { nul: 0, vitesse: 0, virage: 0, aberrant: 0, local: 0 };
    let p = points.filter(q => { if (!(q.v > 0) || !isFinite(q.lon) || !isFinite(q.lat)) { reasons.nul++; return false; } return true; });
    if (p.some(q => isFinite(q.speed))) p = p.filter(q => { if (isFinite(q.speed) && q.speed < opt.minSpeed) { reasons.vitesse++; return false; } return true; });
    if (p.some(q => isFinite(q.heading))) {
      p = p.filter((q, k) => {
        const a = p[k - 1];
        if (!a || !isFinite(a.heading) || !isFinite(q.heading)) return true;
        let d = Math.abs(q.heading - a.heading) % 360; if (d > 180) d = 360 - d;
        if (d > opt.maxTurn) { reasons.virage++; return false; } return true;
      });
    }
    const s = p.map(q => q.v).sort((a, b) => a - b);
    const q1 = quantile(s, 0.25), q3 = quantile(s, 0.75), iqr = q3 - q1;
    const lo = q1 - opt.iqrK * iqr, hi = q3 + opt.iqrK * iqr;
    p = p.filter(q => { if (q.v < lo || q.v > hi) { reasons.aberrant++; return false; } return true; });
    // filtre local : écart à la médiane des voisins
    if (p.length) {
      const lat0 = p[0].lat, mx = mPerDegLon(lat0), my = mPerDegLat(lat0), R = opt.localRadius;
      const xy = p.map(q => [q.lon * mx, q.lat * my]);
      const hash = new Map();
      xy.forEach((c, k) => { const key = Math.floor(c[0] / R) + ',' + Math.floor(c[1] / R); (hash.get(key) || hash.set(key, []).get(key)).push(k); });
      const keep = p.map((q, k) => {
        const cx = Math.floor(xy[k][0] / R), cy = Math.floor(xy[k][1] / R), nb = [];
        for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
          const L2 = hash.get((cx + a) + ',' + (cy + b)); if (!L2) continue;
          for (const m of L2) { if (m === k) continue; const dx = xy[m][0] - xy[k][0], dy = xy[m][1] - xy[k][1]; if (dx * dx + dy * dy <= R * R) nb.push(p[m].v); if (nb.length >= 80) break; }
        }
        if (nb.length < 4) return true;
        nb.sort((a, b) => a - b);
        const med = quantile(nb, 0.5);
        if (Math.abs(q.v - med) > opt.localTol * med) { reasons.local++; return false; }
        return true;
      });
      p = p.filter((q, k) => keep[k]);
    }
    return { points: p, removed: points.length - p.length, reasons };
  }
  function idwToGrid(points, g, mask, radius) {
    radius = radius || Math.max(15, g.cell * 1.5);
    const out = new Float32Array(g.nx * g.ny).fill(NaN);
    const R = radius, hash = new Map();
    const xy = points.map(q => [(q.lon - g.west) * g.mLon, (g.north - q.lat) * g.mLat]);
    xy.forEach((c, k) => { const key = Math.floor(c[0] / R) + ',' + Math.floor(c[1] / R); (hash.get(key) || hash.set(key, []).get(key)).push(k); });
    for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) {
      const k = j * g.nx + i;
      if (mask && !mask[k]) continue;
      const x = (i + 0.5) * g.cell, y = (j + 0.5) * g.cell;
      const cx = Math.floor(x / R), cy = Math.floor(y / R);
      let sw = 0, sv = 0;
      for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
        const L2 = hash.get((cx + a) + ',' + (cy + b)); if (!L2) continue;
        for (const m of L2) {
          const dx = xy[m][0] - x, dy = xy[m][1] - y, d2 = dx * dx + dy * dy;
          if (d2 > R * R) continue;
          const w = 1 / Math.max(1, d2); sw += w; sv += w * points[m].v;
        }
      }
      if (sw) out[k] = sv / sw;
    }
    return out;
  }

  // ---------- Modulation ----------
  // Rectangles fusionnés (lignes puis colonnes) d'une grille de valeurs entières
  function gridToRects(codes, g, mask) {
    const done = [], active = new Map();
    for (let j = 0; j <= g.ny; j++) {
      const runs = new Map();
      if (j < g.ny) {
        let i = 0;
        while (i < g.nx) {
          const k = j * g.nx + i;
          if (mask && !mask[k]) { i++; continue; }
          const c = codes[k]; let i1 = i;
          while (i1 + 1 < g.nx && (!mask || mask[j * g.nx + i1 + 1]) && codes[j * g.nx + i1 + 1] === c) i1++;
          runs.set(i + ',' + i1 + ',' + c, { i0: i, i1, c });
          i = i1 + 1;
        }
      }
      for (const [key, r] of active) { if (runs.has(key)) { r.j1 = j; runs.delete(key); } else { done.push(r); active.delete(key); } }
      for (const [key, r] of runs) active.set(key, { i0: r.i0, i1: r.i1, c: r.c, j0: j, j1: j });
    }
    return done.map(r => {
      const w = g.west + r.i0 * g.dLon, e = g.west + (r.i1 + 1) * g.dLon, n = g.north - r.j0 * g.dLat, s = g.north - (r.j1 + 1) * g.dLat;
      return { code: r.c, ring: [[w, n], [e, n], [e, s], [w, s], [w, n]], areaHa: (r.i1 - r.i0 + 1) * (r.j1 - r.j0 + 1) * g.cell * g.cell / 10000 };
    });
  }

  // Shapefile polygones WGS84. records: [{ring, props}], fields: [{name, type:'N'|'C', len, dec}]
  function writeShapefile(records, fields) {
    const n = records.length;
    const contentLen = r => 44 + 4 + 16 * r.ring.length;
    let shpLen = 100; records.forEach(r => shpLen += 8 + contentLen(r));
    const shp = new DataView(new ArrayBuffer(shpLen)), shx = new DataView(new ArrayBuffer(100 + 8 * n));
    let bb = [Infinity, Infinity, -Infinity, -Infinity];
    records.forEach(r => r.ring.forEach(p => { bb = [Math.min(bb[0], p[0]), Math.min(bb[1], p[1]), Math.max(bb[2], p[0]), Math.max(bb[3], p[1])]; }));
    if (!n) bb = [0, 0, 0, 0];
    const header = (dv, len) => {
      dv.setInt32(0, 9994, false); dv.setInt32(24, len / 2, false); dv.setInt32(28, 1000, true); dv.setInt32(32, 5, true);
      bb.forEach((v, i) => dv.setFloat64(36 + 8 * i, v, true));
    };
    header(shp, shpLen); header(shx, 100 + 8 * n);
    let off = 100;
    records.forEach((r, idx) => {
      const ring = isClockwise(r.ring) ? r.ring : r.ring.slice().reverse();
      const cl = contentLen(r);
      shx.setInt32(100 + idx * 8, off / 2, false); shx.setInt32(104 + idx * 8, cl / 2, false);
      shp.setInt32(off, idx + 1, false); shp.setInt32(off + 4, cl / 2, false);
      let o = off + 8;
      shp.setInt32(o, 5, true);
      const b = bboxOf([ring]);
      [b[0], b[1], b[2], b[3]].forEach((v, i) => shp.setFloat64(o + 4 + 8 * i, v, true));
      shp.setInt32(o + 36, 1, true); shp.setInt32(o + 40, ring.length, true); shp.setInt32(o + 44, 0, true);
      ring.forEach((p, i) => { shp.setFloat64(o + 48 + 16 * i, p[0], true); shp.setFloat64(o + 56 + 16 * i, p[1], true); });
      off += 8 + cl;
    });
    // DBF
    const recLen = 1 + fields.reduce((a, f) => a + f.len, 0), hLen = 32 + 32 * fields.length + 1;
    const dbf = new Uint8Array(hLen + recLen * n + 1);
    const dv = new DataView(dbf.buffer), d = new Date();
    dbf[0] = 3; dbf[1] = d.getFullYear() - 1900; dbf[2] = d.getMonth() + 1; dbf[3] = d.getDate();
    dv.setUint32(4, n, true); dv.setUint16(8, hLen, true); dv.setUint16(10, recLen, true);
    fields.forEach((f, i) => {
      const b = 32 + 32 * i;
      for (let c = 0; c < Math.min(10, f.name.length); c++) dbf[b + c] = f.name.charCodeAt(c);
      dbf[b + 11] = f.type.charCodeAt(0); dbf[b + 16] = f.len; dbf[b + 17] = f.dec || 0;
    });
    dbf[hLen - 1] = 0x0d;
    records.forEach((r, idx) => {
      let o = hLen + idx * recLen; dbf[o++] = 0x20;
      fields.forEach(f => {
        let s = r.props[f.name];
        if (f.type === 'N') { s = Number.isFinite(+s) ? (+s).toFixed(f.dec || 0) : ''; s = s.padStart(f.len).slice(-f.len); }
        else s = String(s == null ? '' : s).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[\u00b7\u2022\u2013\u2014]/g, '-').replace(/[^\x20-\x7e]/g, '?').padEnd(f.len).slice(0, f.len);
        for (let c = 0; c < f.len; c++) dbf[o + c] = s.charCodeAt(c);
        o += f.len;
      });
    });
    dbf[dbf.length - 1] = 0x1a;
    const prj = 'GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]';
    return { shp: shp.buffer, shx: shx.buffer, dbf: dbf.buffer, prj, cpg: 'UTF-8' };
  }
  function isClockwise(ring) {
    let s = 0; for (let i = 0; i < ring.length - 1; i++) s += (ring[i + 1][0] - ring[i][0]) * (ring[i + 1][1] + ring[i][1]);
    return s > 0;
  }

  // ---------- Biophysique Sentinel-2 ----------
  // LAI par le réseau de neurones du processeur biophysique S2 de l'ESA (SNAP S2ToolBox, version publiée par Sentinel Hub).
  // Entrées : réflectances 0–1 de B03, B04, B05, B06, B07, B8A, B11, B12 et angles en degrés.
  const LAI_W = [
    [4.96238030555279, -0.023406878966470, 0.921655164636366, 0.135576544080099, -1.938331472397950, -3.342495816122680, 0.902277648009576, 0.205363538258614, -0.040607844721716, -0.083196409727092, 0.260029270773809, 0.284761567218845],
    [1.416008443981500, -0.132555480856684, -0.139574837333540, -1.014606016898920, -1.330890038649270, 0.031730624503341, -1.433583541317050, -0.959637898574699, 1.133115706551000, 0.216603876541632, 0.410652303762839, 0.064760155543506],
    [1.075897047213310, 0.086015977724868, 0.616648776881434, 0.678003876446556, 0.141102398644968, -0.096682206883546, -1.128832638862200, 0.302189102741375, 0.434494937299725, -0.021903699490589, -0.228492476802263, -0.039460537589826],
    [1.533988264655420, -0.109366593670404, -0.071046262972729, 0.064582411478320, 2.906325236823160, -0.673873108979163, -3.838051868280840, 1.695979344531530, 0.046950296081713, -0.049709652688365, 0.021829545430994, 0.057483827104091],
    [3.024115930757230, -0.089939416159969, 0.175395483106147, -0.081847329172620, 2.219895367487790, 1.713873975136850, 0.713069186099534, 0.138970813499201, -0.060771761518025, 0.124263341255473, 0.210086140404351, -0.183878138700341]
  ];
  const LAI_L2 = [1.096963107077220, -1.500135489728730, -0.096283269121503, -0.194935930577094, -0.352305895755591, 0.075107415847473];
  const LAI_NORM = [[0, 0.253061520471542], [0, 0.290393577911328], [0, 0.305398915248555], [0.006637972542253, 0.608900395797889], [0.013972727018939, 0.753827384322927], [0.026690138082061, 0.782011770669178], [0.016388074192258, 0.493761397883092], [0, 0.493025984460231]];
  const nrm = (v, a, b) => 2 * (v - a) / (b - a) - 1;
  const tansig = x => 2 / (1 + Math.exp(-2 * x)) - 1;
  // b = [B03, B04, B05, B06, B07, B8A, B11, B12] ; angles : zénith vue, zénith soleil, azimut soleil, azimut vue
  function laiS2(b, viewZen, sunZen, sunAz, viewAz) {
    const x = b.map((v, i) => nrm(v, LAI_NORM[i][0], LAI_NORM[i][1]));
    x.push(nrm(Math.cos(viewZen * RAD), 0.918595400582046, 1), nrm(Math.cos(sunZen * RAD), 0.342022871159208, 0.936206429175402), Math.cos((sunAz - viewAz) * RAD));
    let out = LAI_L2[0];
    for (let n = 0; n < 5; n++) { const w = LAI_W[n]; let s = w[0]; for (let i = 0; i < 11; i++) s += w[i + 1] * x[i]; out += LAI_L2[n + 1] * tansig(s); }
    return 0.5 * (out + 1) * (14.4675094548151 - 0.000319182538301) + 0.000319182538301;
  }
  // contenu en chlorophylle du couvert (CCC, µg/cm² de sol, soit g/m² × 100) : réseau LAI_Cab du processeur
  // biophysique de l'ESA (SNAP / S2ToolBox, Weiss & Baret), mêmes entrées normalisées que le LAI
  const CAB_W = [[4.24229967015519, 0.40039655525658, 0.607936279259404, 0.137468650780226, -2.95586657346164, -3.18674668772957, 2.20680075124643, -0.313784336139636, 0.256063547510639, -0.071613219805105, 0.510113504210111, 0.142813982138661], [-0.259569088225796, -0.250781102414872, 0.439086302920381, -1.1605909375223, -1.86193525026961, 0.981359868451638, 1.63423083425484, -0.872527934645577, 0.448240475035072, 0.037078083501217, 0.030044189670404, 0.005956686619403], [3.13039262733836, 0.552080132568747, -0.502919673166901, 6.10504192496623, -1.2943861191408, -1.0599563883528, -1.39409290241882, 0.324752732710706, -1.75887182282768, -0.036663679860328, -0.183105291400739, -0.038145312117381], [0.77442357718162, 0.211591184882422, -0.248788896074327, 0.887151598039092, 1.14367589557141, -0.753968830338323, -1.18545695307676, 0.541897860471577, -0.252685834607768, -0.023414901078143, -0.046022503549557, -0.006570284080657], [2.58427664853461, 0.254790234231378, -0.724968611431065, 0.731872806026834, 2.30345382102127, -0.849907966921912, -6.42531550053727, 2.23884455845903, -0.19993757429799, 0.097303331714567, 0.334528254938326, 0.113075306591838]];
  const CAB_L2 = [0.463426463933822, -0.35276004059919, -0.603407399151276, 0.135099379384275, -1.73567312385193, -0.147546813318256];
  function cccS2(b, viewZen, sunZen, sunAz, viewAz) {
    const x = b.map((v, i) => nrm(v, LAI_NORM[i][0], LAI_NORM[i][1]));
    x.push(nrm(Math.cos(viewZen * RAD), 0.918595400582046, 1), nrm(Math.cos(sunZen * RAD), 0.342022871159208, 0.936206429175402), Math.cos((sunAz - viewAz) * RAD));
    let out = CAB_L2[0];
    for (let n = 0; n < 5; n++) { const w = CAB_W[n]; let s = w[0]; for (let i = 0; i < 11; i++) s += w[i + 1] * x[i]; out += CAB_L2[n + 1] * tansig(s); }
    return 0.5 * (out + 1) * (873.908222110306 - 0.007426692959872) + 0.007426692959872;
  }
  // Régression linéaire y = a + b·x, avec R² et erreur quadratique moyenne
  function linfit(xs, ys) {
    const n = xs.length; if (n < 2) return null;
    const mx = xs.reduce((s, v) => s + v, 0) / n, my = ys.reduce((s, v) => s + v, 0) / n;
    let sxy = 0, sxx = 0, syy = 0;
    for (let i = 0; i < n; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) ** 2; syy += (ys[i] - my) ** 2; }
    if (!sxx) return null;
    const b = sxy / sxx, a = my - b * mx;
    let se = 0; for (let i = 0; i < n; i++) se += (ys[i] - (a + b * xs[i])) ** 2;
    return { a, b, n, r2: syy ? 1 - se / syy : 0, rmse: Math.sqrt(se / n) };
  }
  // Teneur critique en azote des parties aériennes (% MS) selon la biomasse W (t MS/ha) :
  // blé d'hiver Justes et al. 1994 (Nc = 5,35·W^-0,442, plafond 4,4 % sous 1,55 t), colza Colnenne et al. 1998
  // (4,48·W^-0,25, 4,63 % sous 0,88 t), maïs Plénet et Lemaire 2000 (3,40·W^-0,37, 3,4 % sous 1 t).
  const NCRIT = {
    ble: { a: 5.35, b: 0.442, w0: 1.55, max: 4.4 },
    colza: { a: 4.48, b: 0.25, w0: 0.88, max: 4.63 },
    mais: { a: 3.40, b: 0.37, w0: 1, max: 3.40 }
  };
  function nCritPct(curve, W) { const c = NCRIT[curve] || NCRIT.ble; return W <= c.w0 ? c.max : c.a * Math.pow(W, -c.b); }
  // azote absorbé (kg N/ha) à partir de la matière sèche en kg/m², à nutrition non limitante
  function nFromDM(curve, kgm2) { if (!(kgm2 >= 0)) return NaN; const W = kgm2 * 10; return W * 10 * nCritPct(curve, W); }

  // valeur moyenne d'une grille autour d'un point (3 × 3 cellules)
  function gridAt(grid, g, lon, lat) {
    const i0 = Math.floor((lon - g.west) / g.dLon), j0 = Math.floor((g.north - lat) / g.dLat);
    let s = 0, n = 0;
    for (let j = j0 - 1; j <= j0 + 1; j++) for (let i = i0 - 1; i <= i0 + 1; i++) {
      if (i < 0 || j < 0 || i >= g.nx || j >= g.ny) continue;
      const v = grid[j * g.nx + i]; if (Number.isFinite(v)) { s += v; n++; }
    }
    return n ? s / n : NaN;
  }

  // ---------- Couleurs ----------
  function ramp(stops) {
    return t => {
      if (!Number.isFinite(t)) return null;
      if (t <= stops[0][0]) return stops[0][1];
      for (let i = 1; i < stops.length; i++) if (t <= stops[i][0]) {
        const [a, ca] = stops[i - 1], [b, cb] = stops[i], f = (t - a) / (b - a);
        return ca.map((c, k) => Math.round(c + f * (cb[k] - c)));
      }
      return stops[stops.length - 1][1];
    };
  }
  const ndviColor = ramp([[0, [140, 81, 10]], [0.2, [216, 179, 101]], [0.4, [246, 232, 160]], [0.55, [166, 217, 106]], [0.7, [102, 189, 99]], [0.85, [26, 152, 80]], [1, [0, 90, 50]]]);
  const relColor = ramp([[0, [215, 48, 39]], [0.25, [252, 141, 89]], [0.5, [254, 224, 139]], [0.75, [145, 207, 96]], [1, [26, 152, 80]]]);
  const seqColor = ramp([[0, [255, 247, 188]], [0.25, [161, 218, 180]], [0.5, [65, 182, 196]], [0.75, [44, 127, 184]], [1, [37, 52, 148]]]);
  const terrainColor = ramp([[0, [26, 120, 80]], [0.3, [120, 180, 90]], [0.55, [235, 225, 150]], [0.8, [190, 140, 90]], [1, [130, 80, 55]]]);
  function classColor(c, k) { if (k <= 1) return [26, 152, 80]; return relColor((c - 1) / (k - 1)); }
  const DRAWN = [[43, 108, 176], [142, 68, 173], [211, 84, 0], [22, 160, 133], [192, 57, 43], [44, 62, 80], [241, 196, 15]];

  const Core = {
    mPerDegLat, mPerDegLon, LocalPlane, parseFieldTxt, parseBoundaryTxt, parseAogKml, parseGuidance, parseElevationTxt, elevGrid, slopeGrid, parseKml, parseSectionsTxt, closeRing,
    pointInRing, pointInPolygon, bboxOf, polygonAreaHa, makeGrid, cellCenter, gridMask, cellOf, sampleToGrid,
    finite, quantile, describe, cccS2, kmeans1d, classify, majorityFilter, fillGaps, burnPolygon, zoneStats,
    guessYieldAttr, guessUnitFactor, parseCsv, cleanYield, idwToGrid, gridToRects, writeShapefile, isClockwise,
    ndviColor, relColor, seqColor, terrainColor, classColor, DRAWN, laiS2, linfit, gridAt, nCritPct, nFromDM
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = Core; else root.Core = Core;
})(typeof self !== 'undefined' ? self : this);
