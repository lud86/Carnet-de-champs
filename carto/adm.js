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
    if (!catName) {
      if (find(/(^|\/)index\.vy1$/i).length || find(/\.tlo$/i).length) { await readCn1(zip, e.data.centroids || []); return; }
      throw new Error('ni export ADAPT (adm/Catalog.adm) ni dossier CN1 (index.vy1)');
    }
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
      const tr = out.n ? [out.lon.buffer, out.lat.buffer, out.wet.buffer, out.moist.buffer, out.speed.buffer, out.heading.buffer, out.alt.buffer, out.width.buffer].concat(out.fuel ? [out.fuel.buffer] : []) : [];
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
  let lon = new Float64Array(cap), lat = new Float64Array(cap), wet = new Float32Array(cap), moist = new Float32Array(cap), speed = new Float32Array(cap), heading = new Float32Array(cap), alt = new Float32Array(cap), width = new Float32Array(cap), fuel = new Float32Array(cap);
  let n = 0, t0 = Infinity, t1 = -Infinity, massKg = 0, areaM2 = 0, mSum = 0, mW = 0, off = 0, fuelAny = false;
  const codes = new Map(); // empreinte de la représentation → [code, facteur d'unité] ; énumérations : empreinte → enregistrement actif ?
  let p = 0;
  const end = B.length;
  while (p < end) {
    p = next(p);
    if (F !== 1 || T !== 2) continue;
    const rEnd = E;
    let q = S, x = NaN, y = NaN, z = NaN, ts = NaN, mass = NaN, area = NaN, H = NaN, sp = NaN, hd = NaN, sw = NaN, fu = NaN, rec = true;
    while (q < rEnd) {
      q = next(q);
      if (T !== 2) continue;
      const a = S, b = E;
      if (F === 1) { // géométrie → 106 → point
        if (find(a, b, 106)) { let r = S; const re = E; while (r < re) { r = next(r); if (F === 1 && T === 1) x = V; else if (F === 2 && T === 1) y = V; else if (F === 3 && T === 1) z = V; } }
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
            const k = code === 'vrYieldWetMass' ? 1 : code === 'vrDeltaArea' ? 2 : code === 'vrHarvestMoisture' ? 3 : code === 'vrVehicleSpeed' ? 4 : code === 'vrHeading' ? 5 : code === 'vrSwathWidth' ? 6 : code === 'vrFuelRatePerHour' ? 7 : 0;
            const fac = k === 1 ? (UNIT.mass[unit] ?? 1) : k === 2 ? (UNIT.area[unit] ?? 1) : k === 4 ? (UNIT.speed[unit] ?? 1) : k === 6 ? ({ m: 1, ft: 0.3048, cm: 0.01, mm: 0.001 }[unit] ?? 1) : k === 7 ? ({ 'l1hr-1': 1, 'gal1hr-1': 3.785411784 }[unit] ?? 1) : 1;
            info = [k, fac]; codes.set(h, info);
          }
          const v = val * info[1];
          switch (info[0]) { case 1: mass = v; break; case 2: area = v; break; case 3: H = v; break; case 4: sp = v; break; case 5: hd = v; break; case 6: sw = v; break; case 7: fu = v; break; }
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
    if (n === lon.length) { const grow = A => { const z2 = new A.constructor(A.length * 2); z2.set(A); return z2; }; lon = grow(lon); lat = grow(lat); wet = grow(wet); moist = grow(moist); speed = grow(speed); heading = grow(heading); alt = grow(alt); width = grow(width); fuel = grow(fuel); }
    lon[n] = x; lat[n] = y; wet[n] = mass / area * 10000; moist[n] = H; speed[n] = sp; heading[n] = hd; alt[n] = z; width[n] = sw; fuel[n] = fu; if (fu > 0) fuelAny = true; n++;
    massKg += mass; areaM2 += area; if (Number.isFinite(H)) { mSum += H * mass; mW += mass; }
    if (Number.isFinite(ts) && ts > 946684800) { if (ts < t0) t0 = ts; if (ts > t1) t1 = ts; }
  }
  return { n, off, lon: lon.slice(0, n), lat: lat.slice(0, n), wet: wet.slice(0, n), moist: moist.slice(0, n), speed: speed.slice(0, n), heading: heading.slice(0, n), alt: alt.slice(0, n), width: width.slice(0, n), fuel: fuelAny ? fuel.slice(0, n) : null, t0: Number.isFinite(t0) ? t0 : null, t1: Number.isFinite(t1) ? t1 : null, massKg, areaM2, moistMean: mW ? mSum / mW : NaN };
}


// ---------- Dossier CN1 brut (Case IH Pro 700 / New Holland IntelliView IV) ----------
// Format décodé en le comparant, point par point, à l'export ADAPT de la même carte. Enregistrements « CNH1 » :
// magic(4) longueur(4) contrôle(2) type(1) séquence(4) réservé(5) id tâche(8) date(6 : année−1970, mois, jour, h, min, s) charge utile(longueur).
// .tlo (position, 1/s) : @2 distance mm, @4 largeur mm, @6 latitude (fraction ×1e-8), @10 longitude (fraction ×1e-8), @14 altitude mm, @23 cap ×0,1°.
// .tlh (récolte, 1/s) : @0 barre de coupe engagée (1), @1 débit de grain (1/64 lb environ par unité), @5 humidité ×0,1 %.
// .tso (résumé) : octet 85 = code culture ; .fls = nom de la parcelle ; .fms = nom de l'exploitation.
const CN1_CROP = { 2: 'Wheat', 5: 'Barley', 12: 'Sunflowers', 34: 'Lupins', 40: 'Peas Field', 41: 'Rapeseed', 46: 'Triticale' };
const CN1_KG = { 2: 0.006884, 41: 0.007204 }; // kg par unité mesurés sur les récoltes connues ; sinon 1/64 lb
const CN1_LAG = 19; // délai de transport du grain jusqu'au capteur (s)
function* cn1Records(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let i = 0;
  while (i + 33 <= u8.length) {
    if (u8[i] !== 0x43 || u8[i + 1] !== 0x4e || u8[i + 2] !== 0x48 || u8[i + 3] !== 0x31) { i++; continue; }
    const n = dv.getUint32(i + 4, true); if (i + 33 + n > u8.length) return;
    yield [i, n]; i += 33 + n;
  }
}
function cn1Time(u8, i) {
  const y = 1970 + u8[i + 27], mo = u8[i + 28], d = u8[i + 29], h = u8[i + 30], mi = u8[i + 31], s = u8[i + 32];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 60) return null;
  return Date.UTC(y, mo - 1, d, h, mi, Math.min(s, 59)) / 1000;
}
function cn1Name(u8) { const m = td.decode(u8).match(/[\x20-\x7eÀ-ÿ]{3,}/g) || []; return (m[m.length - 1] || '').trim(); }
async function readCn1(zip, centroids) {
  const names = Object.keys(zip.files);
  const tlo = names.filter(n => /\.tlo$/i.test(n));
  postMessage({ type: 'progress', done: 0, total: tlo.length });
  const fileText = async n => zip.file(n) ? await zip.file(n).async('uint8array') : null;
  let base = null, done = 0;
  for (const n of tlo) {
    const stem = n.slice(0, -4), dir = n.slice(0, n.lastIndexOf('/')), fldStem = dir.replace(/\.fld$/i, ''), fmdDir = dir.slice(0, dir.lastIndexOf('/'));
    const [uo, uh, us, uf, um] = await Promise.all([fileText(n), fileText(stem + '.tlh'), fileText(stem + '.tso'), fileText(fldStem + '.fls'), fileText(fmdDir.replace(/\.fmd$/i, '') + '.fms')]);
    const out = { type: 'op', od: stem.split('/').pop(), field: uf ? cn1Name(uf) : '?', farm: um ? cn1Name(um) : '', crop: '', n: 0 };
    const code = us && us.length > 85 ? us[85] : null;
    out.crop = CN1_CROP[code] || (code != null ? 'Code ' + code : '');
    const kgu = CN1_KG[code] || 0.45359237 / 64;
    if (uo && uh) {
      // positions indexées par seconde
      const dvo = new DataView(uo.buffer, uo.byteOffset, uo.byteLength), pos = new Map();
      for (const [i, len] of cn1Records(uo)) {
        if (len < 25) continue; const t = cn1Time(uo, i); if (t == null) continue; const p = i + 33;
        pos.set(t, [dvo.getUint16(p + 2, true), dvo.getUint16(p + 4, true), dvo.getInt32(p + 6, true), dvo.getInt32(p + 10, true), dvo.getUint16(p + 23, true), dvo.getInt32(p + 14, true)]);
      }
      // degrés entiers : non stockés dans les points, déduits des parcelles connues (la plus proche)
      if (!base && pos.size) {
        const f = pos.values().next().value, la = f[2] * 1e-8, lo = f[3] * 1e-8;
        let bd = Infinity; base = [46, 0];
        for (const c of centroids) { const bl = Math.trunc(c[1]), bo = Math.trunc(c[0]), d = (c[1] - (bl + la)) ** 2 + (c[0] - (bo + lo)) ** 2; if (d < bd) { bd = d; base = [bl, bo]; } }
      }
      const dvh = new DataView(uh.buffer, uh.byteOffset, uh.byteLength);
      const L = [], A = [], W = [], H = [], SP = [], HD = [], AL = [], WD = [];
      let t0 = Infinity, t1 = -Infinity, massKg = 0, areaM2 = 0, mSum = 0, mW = 0, off = 0;
      for (const [i, len] of cn1Records(uh)) {
        if (len < 7) continue; const t = cn1Time(uh, i); if (t == null) continue; const p = i + 33;
        if (uh[p] !== 1) { off++; continue; }
        const q = pos.get(t - CN1_LAG); if (!q) continue;
        const area = q[0] * q[1] / 1e6; if (!(area > 0)) continue;
        const mass = dvh.getUint16(p + 1, true) * kgu, moist = dvh.getUint16(p + 5, true) / 10;
        L.push(base[0] + q[2] * 1e-8); A.push(base[1] + q[3] * 1e-8);
        W.push(mass / area * 10000); H.push(moist > 0 && moist < 60 ? moist : NaN); SP.push(q[0] / 1000 * 3.6); HD.push(q[4] / 10); AL.push(q[5] / 1000); WD.push(q[1] / 1000);
        massKg += mass; areaM2 += area; if (moist > 0 && moist < 60) { mSum += moist * mass; mW += mass; }
        if (t < t0) t0 = t; if (t > t1) t1 = t;
      }
      Object.assign(out, { n: L.length, off, lat: Float64Array.from(L), lon: Float64Array.from(A), wet: Float32Array.from(W), moist: Float32Array.from(H), speed: Float32Array.from(SP), heading: Float32Array.from(HD), alt: Float32Array.from(AL), width: Float32Array.from(WD), fuel: null, t0: Number.isFinite(t0) ? t0 : null, t1: Number.isFinite(t1) ? t1 : null, massKg, areaM2, moistMean: mW ? mSum / mW : NaN });
    }
    done++;
    postMessage(out, out.n ? [out.lon.buffer, out.lat.buffer, out.wet.buffer, out.moist.buffer, out.speed.buffer, out.heading.buffer, out.alt.buffer, out.width.buffer] : []);
    postMessage({ type: 'progress', done, total: tlo.length });
  }
  postMessage({ type: 'end' });
}
