/* Carto Plaine — lecteur ADAPT ADM (.jddm / .zip avec adm/Catalog.adm), exécuté dans un Web Worker.
   Format : sérialisation protobuf du modèle ADAPT (AgGateway), sans schéma ; les champs utiles ont été
   identifiés sur un export Onsite d'une console Case/New Holland (CaseVY2 = Pro 700 / IntelliView IV). */
'use strict';
importScripts('lib/jszip.min.js');

const td = new TextDecoder();
let B = null, DV = null;
function setBuf(u8) { B = u8; DV = new DataView(u8.buffer, u8.byteOffset, u8.byteLength); }
// varint → nombre (les identifiants négatifs ADAPT sont codés sur 64 bits en complément à deux)
function varint(p) {
  let lo = 0, hi = 0, s = 0, c;
  do { c = B[p++]; if (s < 28) lo |= (c & 0x7f) << s; else if (s === 28) { lo |= (c & 0x0f) << 28; hi |= (c & 0x7f) >> 4; } else hi |= (c & 0x7f) << (s - 32); s += 7; } while (c & 0x80);
  lo >>>= 0; hi >>>= 0;
  const v = hi >= 0x80000000 ? -((~hi >>> 0) * 4294967296 + (~lo >>> 0) + 1) : hi * 4294967296 + lo;
  VP = p; return v;
}
let VP = 0;
// parcourt les champs d'un message [start,end) ; cb(numéro, type, valeur|début, fin)
function each(start, end, cb) {
  let p = start;
  while (p < end) {
    const key = varint(p); p = VP;
    const f = Math.floor(key / 8), t = key & 7;
    if (t === 0) { const v = varint(p); p = VP; if (cb(f, 0, v) === false) return; }
    else if (t === 1) { const v = DV.getFloat64(p, true); p += 8; if (cb(f, 1, v) === false) return; }
    else if (t === 5) { const v = DV.getFloat32(p, true); p += 4; if (cb(f, 5, v) === false) return; }
    else if (t === 2) { const n = varint(p); p = VP; if (cb(f, 2, p, p + n) === false) return; p += n; }
    else throw new Error('protobuf : type ' + t);
  }
}
function sub(start, end, num) { let r = null; each(start, end, (f, t, a, b) => { if (f === num && t === 2) { r = [a, b]; return false; } }); return r; }
function str(start, end, num) { const r = sub(start, end, num); return r ? td.decode(B.subarray(r[0], r[1])) : null; }
function int(start, end, num) { let r = null; each(start, end, (f, t, v) => { if (f === num && t === 0) { r = v; return false; } }); return r; }
function idOf(start, end) { const r = sub(start, end, 1); return r ? int(r[0], r[1], 1) : null; }

const UNIT = { mass: { lb: 0.45359237, kg: 1, g: 0.001, t: 1000, Mg: 1000 }, area: { m2: 1, '[m2]': 1, ha: 10000, ac: 4046.8564224, ft2: 0.09290304 }, speed: { 'mi1hr-1': 1.609344, 'km1hr-1': 1, 'm1sec-1': 3.6, 'm1s-1': 3.6 } };
const SCALE = [86400, 3600, 60, 1, 0.001, 1e-7];

onmessage = async e => {
  try {
    const zip = await JSZip.loadAsync(e.data.file);
    const find = re => Object.keys(zip.files).filter(n => re.test(n));
    const catName = find(/(^|\/)adm\/Catalog\.adm$/i)[0];
    if (!catName) throw new Error('pas de dossier adm/Catalog.adm : ce n\'est pas un export ADAPT');
    const root = catName.replace(/Catalog\.adm$/i, '');
    // Catalogue : parcelles (14), exploitations (13), produits/cultures (25 et 5)
    setBuf(await zip.file(catName).async('uint8array'));
    const names = {}, kind = {};
    each(0, B.length, (f, t, a, b) => {
      if (t !== 2 || ![5, 13, 14, 16, 25].includes(f)) return;
      const id = idOf(a, b); if (id == null) return;
      names[id] = f === 25 ? (str(a, b, 18) || str(a, b, 2)) : str(a, b, 2); kind[id] = f;
    });
    // Saisies : LoggedData → parcelle (18), exploitation (17), opération (8 : id, produit 5)
    const ld = find(new RegExp('^' + root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + 'documents/LoggedData-\\d+\\.adm$', 'i'));
    const ops = [];
    for (const n of ld) {
      setBuf(await zip.file(n).async('uint8array'));
      let fieldId = null, farmId = null;
      each(0, B.length, (f, t, a, b) => {
        if (f === 18 && t === 0) fieldId = a;
        else if (f === 17 && t === 0) farmId = a;
        else if (f === 8 && t === 2) ops.push({ od: -idOf(a, b), product: int(a, b, 5), fieldId: null, farmId: null, _ld: n });
      });
      ops.filter(o => o._ld === n).forEach(o => { o.fieldId = fieldId; o.farmId = farmId; });
    }
    postMessage({ type: 'progress', done: 0, total: ops.length });
    let done = 0;
    for (const o of ops) {
      const fn = root + 'documents/OperationData-' + o.od + '.adm';
      const zf = zip.file(fn);
      const out = { type: 'op', field: names[o.fieldId] || '?', farm: names[o.farmId] || '', crop: names[o.product] || '', od: o.od };
      if (zf) Object.assign(out, readOp(await zf.async('uint8array')));
      else out.n = 0;
      done++;
      const tr = out.n ? [out.lon.buffer, out.lat.buffer, out.wet.buffer, out.moist.buffer, out.speed.buffer, out.heading.buffer] : [];
      postMessage(out, tr);
      postMessage({ type: 'progress', done, total: ops.length });
    }
    postMessage({ type: 'end' });
  } catch (err) { postMessage({ type: 'error', message: err.message }); }
};

// Lecture rapide d'un champ protobuf à la position p : renseigne F (numéro), T (type), V (valeur) ou [S,E) (sous-message), et renvoie la position suivante
let F = 0, T = 0, V = 0, S = 0, E = 0;
function next(p) {
  const key = varint(p); p = VP; F = Math.floor(key / 8); T = key & 7;
  if (T === 0) { V = varint(p); return VP; }
  if (T === 1) { V = DV.getFloat64(p, true); return p + 8; }
  if (T === 5) { V = DV.getFloat32(p, true); return p + 4; }
  if (T === 2) { const n = varint(p); S = VP; E = S + n; return E; }
  throw new Error('protobuf : type ' + T);
}
function find(p, end, num) { while (p < end) { p = next(p); if (F === num && T === 2) return true; } return false; }
function hashRange(a, b) { let h = 2166136261; for (let i = a; i < b; i++) h = Math.imul(h ^ B[i], 16777619); return h; }
// clé d'une représentation : son numéro interne (champ 2), sinon une empreinte de ses octets
function keyOf(a, b) { let r = a; while (r < b) { r = next(r); if (F === 2 && T === 0) return V; } return 1e9 + hashRange(a, b); }

// Lit les points d'une opération : position, heure, masse récoltée, surface, humidité, vitesse, cap
function readOp(u8) {
  setBuf(u8);
  const cap = Math.max(16, Math.ceil(u8.length / 600));
  let lon = new Float64Array(cap), lat = new Float64Array(cap), wet = new Float32Array(cap), moist = new Float32Array(cap), speed = new Float32Array(cap), heading = new Float32Array(cap);
  let n = 0, t0 = Infinity, t1 = -Infinity, massKg = 0, areaM2 = 0, mSum = 0, mW = 0, off = 0;
  const codes = new Map(); // empreinte de la représentation → [code, facteur d'unité] ; énumérations : empreinte → enregistrement actif ?
  let p = 0;
  const end = B.length;
  while (p < end) {
    p = next(p);
    if (F !== 1 || T !== 2) continue;
    const rEnd = E;
    let q = S, x = NaN, y = NaN, ts = NaN, mass = NaN, area = NaN, H = NaN, sp = NaN, hd = NaN, rec = true;
    while (q < rEnd) {
      q = next(q);
      if (T !== 2) continue;
      const a = S, b = E;
      if (F === 1) { // géométrie → 106 → point
        if (find(a, b, 106)) { let r = S; const re = E; while (r < re) { r = next(r); if (F === 1 && T === 1) x = V; else if (F === 2 && T === 1) y = V; } }
      } else if (F === 2) { // horodatage protobuf-net : valeur zigzag + échelle
        let r = a, z = 0, sc = 3; while (r < b) { r = next(r); if (F === 1 && T === 0) z = V; else if (F === 2 && T === 0) sc = V; }
        ts = (z % 2 ? -(z + 1) / 2 : z / 2) * (SCALE[sc] || 1);
      } else if (F === 3) { // valeur d'une grandeur
        if (!find(a, b, 2)) continue;
        const wa = S, wb = E;
        let r = wa, kindNum = 0, ka = 0, kb = 0;
        while (r < wb) { r = next(r); if (T === 2 && (F === 102 || F === 101)) { kindNum = F; ka = S; kb = E; break; } }
        if (!kindNum) continue;
        // représentation (1) et valeur (2)
        let ra = 0, rb = 0, va = 0, vb = 0; r = ka;
        while (r < kb) { r = next(r); if (T === 2 && F === 1) { ra = S; rb = E; } else if (T === 2 && F === 2) { va = S; vb = E; } }
        if (!ra || !va) continue;
        if (kindNum === 102) {
          let val = 0, ua = 0, ub = 0; r = va;
          while (r < vb) { r = next(r); if (F === 1 && T === 1) val = V; else if (F === 2 && T === 2) { ua = S; ub = E; } }
          const h = keyOf(ra, rb) * 4096 + (ua ? keyOf(ua, ub) % 4096 : 0);
          let info = codes.get(h);
          if (info === undefined) {
            let code = '', unit = '';
            if (find(ra, rb, 10)) { let t = S; const te = E; while (t < te) { t = next(t); if (F === 3 && T === 2) code = td.decode(B.subarray(S, E)); } }
            if (ua && find(ua, ub, 10)) { let t = S; const te = E; while (t < te) { t = next(t); if (F === 2 && T === 2) unit = td.decode(B.subarray(S, E)); } }
            const k = code === 'vrYieldWetMass' ? 1 : code === 'vrDeltaArea' ? 2 : code === 'vrHarvestMoisture' ? 3 : code === 'vrVehicleSpeed' ? 4 : code === 'vrHeading' ? 5 : 0;
            const fac = k === 1 ? (UNIT.mass[unit] ?? 1) : k === 2 ? (UNIT.area[unit] ?? 1) : k === 4 ? (UNIT.speed[unit] ?? 1) : 1;
            info = [k, fac]; codes.set(h, info);
          }
          const v = val * info[1];
          switch (info[0]) { case 1: mass = v; break; case 2: area = v; break; case 3: H = v; break; case 4: sp = v; break; case 5: hd = v; break; }
        } else {
          const h = -(keyOf(ra, rb) * 65536 + hashRange(va, vb) % 65536) - 1;
          let on = codes.get(h);
          if (on === undefined) {
            let code = '', name = '';
            if (find(ra, rb, 10)) { let t = S; const te = E; while (t < te) { t = next(t); if (F === 3 && T === 2) code = td.decode(B.subarray(S, E)); } }
            let t = va; while (t < vb) { t = next(t); if (F === 2 && T === 2) name = td.decode(B.subarray(S, E)); }
            on = !(code === 'dtRecordingStatus' && name && name !== 'On');
            codes.set(h, on);
          }
          if (!on) rec = false;
        }
      }
    }
    if (!rec) { off++; continue; }
    if (!(area > 0) || !(mass >= 0) || !Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (n === lon.length) { const grow = A => { const z = new A.constructor(A.length * 2); z.set(A); return z; }; lon = grow(lon); lat = grow(lat); wet = grow(wet); moist = grow(moist); speed = grow(speed); heading = grow(heading); }
    lon[n] = x; lat[n] = y; wet[n] = mass / area * 10000; moist[n] = H; speed[n] = sp; heading[n] = hd; n++;
    massKg += mass; areaM2 += area; if (Number.isFinite(H)) { mSum += H * mass; mW += mass; }
    if (Number.isFinite(ts) && ts > 946684800) { if (ts < t0) t0 = ts; if (ts > t1) t1 = ts; }
  }
  return { n, off, lon: lon.slice(0, n), lat: lat.slice(0, n), wet: wet.slice(0, n), moist: moist.slice(0, n), speed: speed.slice(0, n), heading: heading.slice(0, n), t0: Number.isFinite(t0) ? t0 : null, t1: Number.isFinite(t1) ? t1 : null, massKg, areaM2, moistMean: mW ? mSum / mW : NaN };
}
