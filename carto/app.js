/* Carto Plaine — interface, carte, stockage local, satellites */
{
'use strict';
const C = window.Core;
const $ = id => document.getElementById(id);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (v, d = 1) => Number.isFinite(v) ? v.toLocaleString('fr-FR', { minimumFractionDigits: d, maximumFractionDigits: d }) : '–';
const slug = s => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'parcelle';
const MOIS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const frDate = iso => { const d = new Date(iso); return d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' }); };

// ---------- Stockage local (IndexedDB) ----------
const DB = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('cartoplaine', 3);
      r.onupgradeneeded = e => {
        const d = r.result;
        if (e.oldVersion < 1) {
          d.createObjectStore('fields', { keyPath: 'id' });
          d.createObjectStore('scenes', { keyPath: 'key' }).createIndex('fieldId', 'fieldId');
          d.createObjectStore('yields', { keyPath: 'id' }).createIndex('fieldId', 'fieldId');
          d.createObjectStore('zones', { keyPath: 'fieldId' });
          d.createObjectStore('rx', { keyPath: 'fieldId' });
        }
        if (e.oldVersion < 2) d.createObjectStore('meta', { keyPath: 'k' });
        if (e.oldVersion < 3) d.createObjectStore('bio', { keyPath: 'key' }).createIndex('fieldId', 'fieldId');
      };
      r.onsuccess = () => { DB.db = r.result; res(); };
      r.onerror = () => rej(r.error);
    });
  },
  req(store, mode, fn) {
    return new Promise((res, rej) => {
      const t = DB.db.transaction(store, mode), s = t.objectStore(store), q = fn(s);
      t.oncomplete = () => res(q && q.result); t.onerror = () => rej(t.error);
    });
  },
  get: (s, k) => DB.req(s, 'readonly', st => st.get(k)),
  // chaque enregistrement synchronisé porte l'heure de sa dernière modification (_t) ; chaque suppression laisse une trace
  // (journal 'del-log') : entre le téléphone et le PC, la version la plus récente gagne
  put: async (s, v) => {
    if (syncable(s, v && v.k) && v && typeof v === 'object') {
      // contenu inchangé (parcelles et récoltes relues du Carnet à chaque ouverture) : ni nouvelle date, ni envoi
      const old = await DB.get(s, v[GHB_KEY[s]]);
      if (old && recSig(old) === recSig(v)) { v._t = old._t; return DB.req(s, 'readwrite', st => st.put(v)); }
      v._t = Date.now();
    }
    ghDirty(s, v && v.k); return DB.req(s, 'readwrite', st => st.put(v));
  },
  del: (s, k) => { if (syncable(s, k)) delLogAdd(s + '|' + k); ghDirty(s, k); return DB.req(s, 'readwrite', st => st.delete(k)); },
  all: s => DB.req(s, 'readonly', st => st.getAll()),
  byField: (s, id) => DB.req(s, 'readonly', st => st.index('fieldId').getAll(id)),
  clear: s => DB.req(s, 'readwrite', st => st.clear())
};

// ---------- État ----------
const S = { fields: [], field: null, g: null, mask: null, scenes: [], yields: [], zones: null, rx: null, shown: null, drawing: null, base: 'ortho' };

// ---------- Statut / progression ----------
function status(txt, frac) {
  $('status').classList.toggle('on', !!txt);
  $('statusTxt').textContent = txt || '';
  $('statusBar').style.width = (frac == null ? 0 : Math.round(frac * 100)) + '%';
}
function flash(txt, ms) { status(txt); clearTimeout(flash.t); flash.t = setTimeout(() => status(''), ms || 4000); }

// ---------- Carte ----------
const map = new maplibregl.Map({
  container: 'map',
  style: {
    version: 8,
    sources: {
      ortho: { type: 'raster', tileSize: 256, maxzoom: 19, attribution: '© IGN Géoplateforme',
        tiles: ['https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=ORTHOIMAGERY.ORTHOPHOTOS&STYLE=normal&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT=image/jpeg'] },
      osm: { type: 'raster', tileSize: 256, maxzoom: 19, attribution: '© OpenStreetMap', tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'] }
    },
    layers: [
      { id: 'bg', type: 'background', paint: { 'background-color': '#dfe6da' } },
      { id: 'ortho', type: 'raster', source: 'ortho' },
      { id: 'osm', type: 'raster', source: 'osm', layout: { visibility: 'none' } }
    ]
  },
  center: [0.633, 46.233], zoom: 12, attributionControl: { compact: true }
});
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right');
const EMPTY = { type: 'FeatureCollection', features: [] };
const PIX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const mapReady = new Promise(r => map.on('load', r));
mapReady.then(() => {
  map.addSource('cov', { type: 'geojson', data: EMPTY });
  map.addLayer({ id: 'cov', type: 'fill', source: 'cov', paint: { 'fill-color': '#e0a526', 'fill-opacity': 0.45 } });
  map.addSource('grid', { type: 'image', url: PIX, coordinates: [[0, 1], [1, 1], [1, 0], [0, 0]] });
  map.addLayer({ id: 'grid', type: 'raster', source: 'grid', paint: { 'raster-opacity': 0.9, 'raster-resampling': 'nearest', 'raster-fade-duration': 0 }, layout: { visibility: 'none' } });
  map.addSource('fields', { type: 'geojson', data: EMPTY });
  map.addLayer({ id: 'fields-fill', type: 'fill', source: 'fields', paint: { 'fill-color': '#ffffff', 'fill-opacity': ['case', ['==', ['get', 'id'], ''], 0.12, 0.04] } });
  map.addLayer({ id: 'fields-line', type: 'line', source: 'fields', paint: { 'line-color': '#ffffff', 'line-width': 1.2, 'line-opacity': 0.8 } });
  map.addLayer({ id: 'field-sel', type: 'line', source: 'fields', filter: ['==', ['get', 'id'], ''], paint: { 'line-color': '#e0a526', 'line-width': 3 } });
  map.addSource('zdrawn', { type: 'geojson', data: EMPTY });
  map.addLayer({ id: 'zdrawn', type: 'line', source: 'zdrawn', paint: { 'line-color': ['get', 'color'], 'line-width': 2.5, 'line-dasharray': [2, 1] } });
  map.addSource('aog', { type: 'geojson', data: EMPTY });
  map.addLayer({ id: 'aog-line', type: 'line', source: 'aog', layout: { visibility: S.aogOn ? 'visible' : 'none', 'line-cap': 'round' }, paint: { 'line-color': ['case', ['==', ['get', 'k'], 'bnd'], '#a78bfa', ['==', ['get', 'k'], 'head'], '#22d3ee', '#ec4899'], 'line-width': ['case', ['==', ['get', 'cur'], 1], 3, 2], 'line-dasharray': ['case', ['==', ['get', 'k'], 'ab'], ['literal', [1]], ['==', ['get', 'k'], 'head'], ['literal', [1, 1]], ['literal', [3, 1.5]]] } });
  map.on('click', 'aog-line', e => { const f = e.features[0]; if (f && !S.drawing) flash(`Ligne AgOpenGPS : ${f.properties.name || 'sans nom'}${f.properties.field ? ' · ' + f.properties.field : ''}`, 3000); });
  aogShow();
  map.addSource('samples', { type: 'geojson', data: EMPTY });
  map.addLayer({ id: 'samples', type: 'circle', source: 'samples', paint: { 'circle-radius': 6, 'circle-color': '#e0a526', 'circle-stroke-color': '#16201a', 'circle-stroke-width': 2 } });
  map.addSource('draw', { type: 'geojson', data: EMPTY });
  map.addLayer({ id: 'draw-fill', type: 'fill', source: 'draw', filter: ['==', ['geometry-type'], 'Polygon'], paint: { 'fill-color': '#2b6cb0', 'fill-opacity': 0.2 } });
  map.addLayer({ id: 'draw-line', type: 'line', source: 'draw', paint: { 'line-color': '#2b6cb0', 'line-width': 2 } });
  map.addLayer({ id: 'draw-pt', type: 'circle', source: 'draw', filter: ['==', ['geometry-type'], 'Point'], paint: { 'circle-radius': 5, 'circle-color': '#fff', 'circle-stroke-color': '#2b6cb0', 'circle-stroke-width': 2 } });
  map.addSource('bedit', { type: 'geojson', data: EMPTY });
  map.addLayer({ id: 'bedit-fill', type: 'fill', source: 'bedit', filter: ['==', ['get', 'k'], 'poly'], paint: { 'fill-color': '#e0a526', 'fill-opacity': 0.15 } });
  map.addLayer({ id: 'bedit-line', type: 'line', source: 'bedit', filter: ['==', ['get', 'k'], 'poly'], paint: { 'line-color': '#e0a526', 'line-width': 2.5 } });
  map.addLayer({ id: 'bedit-m', type: 'circle', source: 'bedit', filter: ['==', ['get', 'k'], 'm'], paint: { 'circle-radius': 5, 'circle-color': '#ffffff', 'circle-opacity': 0.6, 'circle-stroke-color': '#e0a526', 'circle-stroke-width': 1 } });
  map.addLayer({ id: 'bedit-v', type: 'circle', source: 'bedit', filter: ['==', ['get', 'k'], 'v'], paint: { 'circle-radius': 7, 'circle-color': '#ffffff', 'circle-stroke-color': '#c2410c', 'circle-stroke-width': 2.5 } });
  for (const L of ['bedit-v', 'bedit-m']) { map.on('mousedown', L, beditDown); map.on('touchstart', L, beditDown); map.on('mouseenter', L, () => { map.getCanvas().style.cursor = 'move'; }); map.on('mouseleave', L, () => { map.getCanvas().style.cursor = ''; }); }
  map.on('click', onMapClick);
  map.on('mouseenter', 'fields-fill', () => { if (!S.drawing) map.getCanvas().style.cursor = 'pointer'; });
  map.on('mouseleave', 'fields-fill', () => { map.getCanvas().style.cursor = ''; });
});
function initViewOpts() {
  $('optCell').value = String(S.view.cell); $('optSmooth').checked = !!S.view.smooth;
  const save = () => { try { localStorage.setItem('cp-view', JSON.stringify(S.view)); } catch (e) {} };
  $('optCell').onchange = () => { S.view.cell = +$('optCell').value; save(); if (S.shown && S.shown.kind === 'yield') { const y = S.yields.find(x => x.id === S.shown.id); if (y) showYield(y); } };
  $('optSmooth').onchange = () => { S.view.smooth = $('optSmooth').checked; save(); if (S.redraw && map.getLayoutProperty('grid', 'visibility') === 'visible') S.redraw(); };
}
document.querySelectorAll('#basemap button[data-b]').forEach(b => b.onclick = () => {
  S.base = b.dataset.b;
  document.querySelectorAll('#basemap button[data-b]').forEach(x => x.classList.toggle('on', x === b));
  map.setLayoutProperty('ortho', 'visibility', S.base === 'ortho' ? 'visible' : 'none');
  map.setLayoutProperty('osm', 'visibility', S.base === 'osm' ? 'visible' : 'none');
});

function onMapClick(e) {
  if (S.bedit) return;
  if (S.drawing) { S.drawing.pts.push([e.lngLat.lng, e.lngLat.lat]); renderDraw(); return; }
  if (S.sampling) { sampleAt(e.lngLat.lng, e.lngLat.lat); return; }
  const f = map.queryRenderedFeatures(e.point, { layers: ['fields-fill'] })[0];
  if (f && (!S.field || f.properties.id !== S.field.id)) selectField(f.properties.id);
}

// Affiche une grille de valeurs sur la parcelle
// Affiche une grille de valeurs sur la parcelle : rendu suréchantillonné, lissé (bilinéaire) pour les valeurs continues,
// net pour les classes, et découpé exactement sur le contour de la parcelle (bords anticrénelés).
// échelle choisie à la main pour une carte (par titre de légende) : on recale la rampe de couleurs sur [min, max]
S.scaleOv = {}; try { S.scaleOv = JSON.parse(localStorage.getItem('cp-scale') || '{}'); } catch (e) {}
const scaleKey = t => String(t || '').replace(/\d{2}\/\d{2}\/\d{4}/g, '').replace(/\s+/g, ' ').trim();
function rescale(fn, lo, hi, ov) { return v => fn(lo + (v - ov.min) / ((ov.max - ov.min) || 1e-9) * (hi - lo)); }
function showGrid(values, colorFn, legend, opt) {
  opt = opt || {};
  const fn0 = colorFn, lg0 = legend; S.redraw = () => showGrid(values, fn0, lg0, opt);
  const ov = legend && !legend.classes && S.scaleOv[scaleKey(legend.title)];
  if (ov && Number.isFinite(ov.min) && Number.isFinite(ov.max) && ov.max !== ov.min) {
    const fn2 = rescale(legend.fn || colorFn, legend.min, legend.max, ov);
    colorFn = fn2; legend = Object.assign({}, legend, { fn: fn2, min: ov.min, max: ov.max, auto: [legend.min, legend.max] });
  }
  const g = opt.grid || S.g, smooth = (!legend || !legend.classes) && opt.smooth !== false && S.view.smooth;
  const f = Math.max(1, Math.min(8, Math.floor(1600 / Math.max(g.nx, g.ny))));
  const W = g.nx * f, H = g.ny * f;
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d'), img = ctx.createImageData(W, H), D = img.data;
  const at = (i, j) => (i < 0 || j < 0 || i >= g.nx || j >= g.ny) ? NaN : values[j * g.nx + i];
  // couleurs des cellules calculées une fois (valeurs continues : on interpole les valeurs, puis on colore)
  for (let py = 0; py < H; py++) {
    const v = (py + 0.5) / f - 0.5, j0 = Math.floor(v), fy = v - j0;
    for (let px = 0; px < W; px++) {
      let val;
      if (smooth) {
        const u = (px + 0.5) / f - 0.5, i0 = Math.floor(u), fx = u - i0;
        const a00 = at(i0, j0), a10 = at(i0 + 1, j0), a01 = at(i0, j0 + 1), a11 = at(i0 + 1, j0 + 1);
        let s = 0, w = 0;
        if (Number.isFinite(a00)) { const k = (1 - fx) * (1 - fy); s += k * a00; w += k; }
        if (Number.isFinite(a10)) { const k = fx * (1 - fy); s += k * a10; w += k; }
        if (Number.isFinite(a01)) { const k = (1 - fx) * fy; s += k * a01; w += k; }
        if (Number.isFinite(a11)) { const k = fx * fy; s += k * a11; w += k; }
        if (w < 0.25) continue;
        val = s / w;
      } else {
        val = at(Math.floor(px / f), Math.floor(py / f));
      }
      const c = colorFn(val); if (!c) continue;
      const o = (py * W + px) * 4; D[o] = c[0]; D[o + 1] = c[1]; D[o + 2] = c[2]; D[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  // découpe sur le contour (trous compris)
  const rings = opt.rings || (S.field && S.field.rings);
  if (rings) {
    ctx.globalCompositeOperation = 'destination-in';
    ctx.beginPath();
    for (const r of rings) r.forEach((p, k) => { const x = (p[0] - g.west) / g.dLon * f, y = (g.north - p[1]) / g.dLat * f; k ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
    ctx.fill('evenodd');
    ctx.globalCompositeOperation = 'source-over';
  }
  map.getSource('grid').updateImage({ url: cv.toDataURL(), coordinates: [[g.west, g.north], [g.east, g.north], [g.east, g.south], [g.west, g.south]] });
  map.setPaintProperty('grid', 'raster-resampling', 'linear');
  map.setLayoutProperty('grid', 'visibility', 'visible');
  setLegend(legend);
}
// Grille fine (3 m) d'une carte de rendement, recalculée à partir des points nettoyés, gardée en mémoire
// Options d'affichage (résolution des cartes issues de points, lissage), mémorisées dans le navigateur
S.view = { cell: 3, smooth: true };
try { Object.assign(S.view, JSON.parse(localStorage.getItem('cp-view') || '{}')); } catch (e) {}
S.redraw = null;
// Données associées aux points de récolte
const VARS = { yield: { label: 'Rendement', unit: 't/ha', d: 2 }, wet: { label: 'Rendement brut humide', unit: 't/ha', d: 2 }, moist: { label: 'Humidité du grain', unit: '%', d: 1 }, speed: { label: 'Vitesse', unit: 'km/h', d: 1 }, alt: { label: 'Altitude (relief)', unit: 'm', d: 1 }, width: { label: 'Largeur de coupe', unit: 'm', d: 2 }, fuel: { label: 'Consommation', unit: 'L/h', d: 1 } };
const varInfo = k => VARS[k] || { label: k.replace(/^a:/, ''), unit: '', d: 2 };
// Grille fine d'une donnée de récolte, recalculée à la résolution choisie à partir des points, gardée en mémoire
const FINE = new Map();
function fineYieldGrid(y, key) {
  key = key || 'yield';
  if (!y.pts || y.pts.length < 60 || !S.field) return null;
  const vals = key === 'yield' ? null : (y.layers || {})[key]; if (key !== 'yield' && !vals) return null;
  const cell = +S.view.cell || 3, ck = `${y.id}|${key}|${cell}|${S.field.id}`;
  if (FINE.has(ck)) return FINE.get(ck);
  const g = C.makeGrid(S.field.rings, cell), pts = [];
  for (let i = 0, k = 0; i < y.pts.length; i += 3, k++) { const v = vals ? vals[k] : y.pts[i + 2]; if (Number.isFinite(v)) pts.push({ lon: y.pts[i], lat: y.pts[i + 1], v }); }
  const r = { g, grid: C.idwToGrid(pts, g, null, Math.max(5, cell * 2)) };
  if (FINE.size > 12) FINE.delete(FINE.keys().next().value);
  FINE.set(ck, r); return r;
}
// Couches associées aux points gardés (tableaux alignés sur pts) + grilles 10 m pour les zones
function buildLayers(points, fl, getters) {
  const layers = {}, grids = {}, mask = C.gridMask(fl.g, fl.rings);
  for (const [k, get] of Object.entries(getters)) {
    const arr = Float32Array.from(points, q => { const v = +get(q); return Number.isFinite(v) ? v : NaN; });
    const fin = C.finite(arr); if (fin.length < points.length * 0.3) continue;
    const d = C.describe(fin); if (!(d.max > d.min)) continue;
    if (k === 'alt') { const s = fin.slice().sort((p, q) => p - q), q1 = C.quantile(s, 0.25), q3 = C.quantile(s, 0.75), lo = q1 - 4 * (q3 - q1) - 2, hi = q3 + 4 * (q3 - q1) + 2; for (let i = 0; i < arr.length; i++) if (arr[i] < lo || arr[i] > hi) arr[i] = NaN; }
    layers[k] = arr;
    grids[k] = C.idwToGrid(points.map((q, i) => ({ lon: q.lon, lat: q.lat, v: arr[i] })).filter(q => Number.isFinite(q.v)), fl.g, mask);
  }
  return { layers, grids };
}
function hideGrid() { if (map.getLayer('grid')) map.setLayoutProperty('grid', 'visibility', 'none'); setLegend(null); S.shown = null; }
function setLegend(l) {
  const el = $('legend');
  if (!l) { el.classList.remove('on'); el.innerHTML = ''; return; }
  el.classList.add('on');
  if (l.classes) {
    el.innerHTML = `<b>${esc(l.title)}</b>` + l.classes.map(c => `<div class="cls"><span class="sw" style="background:rgb(${c.color})"></span>${esc(c.label)}</div>`).join('');
  } else {
    const stops = Array.from({ length: 11 }, (_, i) => { const c = l.fn(l.min + (l.max - l.min) * i / 10); return `rgb(${c}) ${i * 10}%`; }).join(',');
    const st = (l.d ?? 2) >= 2 ? 0.01 : (l.d ?? 2) === 1 ? 0.1 : 1;
    el.innerHTML = `<b>${esc(l.title)}</b><div class="ramp" style="background:linear-gradient(90deg,${stops})"></div><div class="ends"><span>${fmt(l.min, l.d ?? 2)}</span><span>${fmt(l.max, l.d ?? 2)}</span></div>
      <details class="scl"${S.sclOpen ? ' open' : ''}><summary>Échelle${l.auto ? ' (modifiée)' : ''}</summary>
        <div class="sclrow"><input type="number" id="sclMin" step="${st}" value="${+l.min.toFixed(l.d ?? 2)}" aria-label="Minimum"><span>à</span><input type="number" id="sclMax" step="${st}" value="${+l.max.toFixed(l.d ?? 2)}" aria-label="Maximum"><button class="btn small" id="sclOk">OK</button></div>
        <div class="sclrow"><button class="btn small ghost" data-scl="in" title="Plus de contraste">Resserrer</button><button class="btn small ghost" data-scl="out" title="Moins de contraste">Élargir</button><button class="btn small ghost" data-scl="auto">Auto</button></div>
      </details>`;
    const key = scaleKey(l.title), save = ov => { if (ov) S.scaleOv[key] = ov; else delete S.scaleOv[key]; try { localStorage.setItem('cp-scale', JSON.stringify(S.scaleOv)); } catch (e) {} if (S.redraw) S.redraw(); };
    el.querySelector('details').ontoggle = e => { S.sclOpen = e.target.open; };
    const apply = () => { const a = parseFloat($('sclMin').value), b = parseFloat($('sclMax').value); if (Number.isFinite(a) && Number.isFinite(b) && b > a) save({ min: a, max: b }); };
    ['sclMin', 'sclMax'].forEach(id => $(id).onkeydown = e => { if (e.key === 'Enter') apply(); });
    $('sclOk').onclick = apply;
    el.querySelectorAll('[data-scl]').forEach(b => b.onclick = () => {
      const m = (l.min + l.max) / 2, h = (l.max - l.min) / 2;
      if (b.dataset.scl === 'auto') save(null); else { const k = b.dataset.scl === 'in' ? 0.75 : 1.33; save({ min: m - h * k, max: m + h * k }); }
    });
  }
}

// ---------- Onglets ----------
document.querySelectorAll('nav.tabs button').forEach(b => b.onclick = () => openTab(b.dataset.tab));
function openTab(t) {
  document.querySelectorAll('nav.tabs button').forEach(x => x.classList.toggle('on', x.dataset.tab === t));
  document.querySelectorAll('section.tab').forEach(x => x.classList.toggle('on', x.id === 'tab-' + t));
  if (t === 'zones') { renderZones(); if (S.zones) showZones(); }
  if (t === 'modulation') { renderRx(); }
  if (t === 'biomasse' || t === 'reglages') { renderBio(); showBio(); }
}

// ---------- Parcelles ----------
async function loadFields() {
  S.fields = (await DB.all('fields')).sort((a, b) => a.name.localeCompare(b.name, 'fr'));
  // une fois par appareil : retire les parcelles dont le « contour » venait de Field.kml (lignes, surfaces travaillées
  // prises à tort : les champs AgOpenGPS sans Boundary.txt n'ont pas de contour dans leur KML non plus)
  if (!loadFields.fixed) { loadFields.fixed = true; try {
    if (!await DB.get('meta', 'fix-kml1')) {
      const bad = S.fields.filter(f => f.source === 'AgOpenGPS (KML)');
      for (const f of bad) await DB.del('fields', f.id);
      await DB.put('meta', { k: 'fix-kml1', when: new Date().toISOString(), n: bad.length });
      if (bad.length) { S.fields = S.fields.filter(f => f.source !== 'AgOpenGPS (KML)'); if (S.field && bad.some(b => b.id === S.field.id)) S.field = null; setTimeout(() => flash(`${bad.length} parcelle(s) sans vrai contour retirée(s) (contour pris à tort dans Field.kml) : ${bad.slice(0, 6).map(f => f.name).join(', ')}${bad.length > 6 ? '…' : ''}.`, 10000), 1500); }
    }
  } catch (e) { console.warn('fix-kml1', e); } }
  $('fieldSel').innerHTML = '<option value="">Choisir une parcelle…</option>' + S.fields.map(f => `<option value="${esc(f.id)}">${esc(f.name)} · ${fmt(f.areaHa, 2)} ha</option>`).join('');
  if (S.field) $('fieldSel').value = S.field.id;
  await mapReady;
  map.getSource('fields').setData({ type: 'FeatureCollection', features: S.fields.map(f => ({ type: 'Feature', properties: { id: f.id, name: f.name }, geometry: { type: 'Polygon', coordinates: f.rings } })) });
  renderFieldList(); aogShow(); if (typeof aogAutoSoon === 'function') aogAutoSoon();
  if (S.fields.length && !S.field) {
    const b = S.fields.reduce((a, f) => { const x = C.bboxOf(f.rings); return [Math.min(a[0], x[0]), Math.min(a[1], x[1]), Math.max(a[2], x[2]), Math.max(a[3], x[3])]; }, [180, 90, -180, -90]);
    map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: 30, duration: 0 });
  }
}
async function renderCarnetHidden() {
  const el = $('carnetHidden'); if (!el) return;
  const L = (((await DB.get('meta', 'carnet-hide')) || {}).list || []);
  el.innerHTML = L.length ? `<details><summary class="hint">${L.length} parcelle(s) du Carnet supprimée(s) ici</summary><div class="list">${L.map(x => `<div class="item"><div class="grow"><b>${esc(x.name || x.id)}</b><small>Retirée aussi du Carnet (rétablissable si elle avait un historique)</small></div><button class="btn small ghost" data-unhide="${esc(x.id)}">Rétablir</button></div>`).join('')}</div></details>` : '';
}
$('carnetHidden').addEventListener('click', async e => {
  const b = e.target.closest('[data-unhide]'); if (!b) return;
  const h = (await DB.get('meta', 'carnet-hide')) || { list: [] }, hidName = ((h.list || []).find(x => x.id === b.dataset.unhide) || {}).name || ''; await DB.put('meta', { k: 'carnet-hide', list: (h.list || []).filter(x => x.id !== b.dataset.unhide) });
  if (carnetCfg()) { try { await carnetEdit(data => { const fl = data.fields && data.fields[b.dataset.unhide], nm = String((fl && fl.name) || hidName).trim().toLowerCase(), had = data.removedFields && data.removedFields[nm]; if (had) delete data.removedFields[nm]; if (fl && fl.archived) fl.archived = false; else if (!had) return null; return `Carto Plaine : parcelle ${(fl && fl.name) || hidName} rétablie`; }); await syncCarnet(true); } catch (err) { flash('Rétablie ici, mais pas dans le Carnet : ' + err.message, 8000); } }
  if (CARNET.data) await applyCarnet(CARNET.data, true); else { const m = await DB.get('meta', 'carnet'); if (m && m.data) await applyCarnet(m.data, true); }
  await loadFields(); flash('Parcelle rétablie depuis le Carnet.');
});
function renderFieldList() {
  renderCarnetHidden();
  const q = $('fieldSearch').value.trim() ? slug($('fieldSearch').value) : '';
  const L = S.fields.filter(f => !q || slug(f.name).includes(q) || f.id.includes(q));
  $('fieldList').innerHTML = S.fields.length ? L.slice(0, 300).map(f => `<div class="item ${S.field && S.field.id === f.id ? 'on' : ''}" data-id="${esc(f.id)}"><div class="grow"><b>${esc(f.name)}</b><small>${fmt(f.areaHa, 2)} ha · ${esc(f.source)}${f.coverage ? ' · couverture' : ''}</small></div><button class="btn small ghost" data-act="go">Voir</button><button class="btn small ghost" data-act="ren">Renommer</button><button class="btn small danger" data-act="del" aria-label="Supprimer">✕</button></div>`).join('')
    : '<div class="empty">Aucune parcelle. Importez le dossier Fields d\'AgOpenGPS pour commencer.</div>';
}
$('fieldSearch').oninput = renderFieldList;
$('fieldList').onclick = async e => {
  const it = e.target.closest('.item'); if (!it) return;
  const act = e.target.dataset.act;
  if (act === 'ren') { await renameField(it.dataset.id); return; }
  if (act === 'del') {
    if (e.target.dataset.sure !== '1') { e.target.dataset.sure = '1'; e.target.textContent = 'Confirmer'; return; }
    await deleteField(it.dataset.id); return;
  }
  selectField(it.dataset.id);
};
$('fieldSel').onchange = () => $('fieldSel').value ? selectField($('fieldSel').value) : null;

async function deleteField(id) {
  // parcelle du Carnet : masquée ici, sinon la synchronisation avec le Carnet la recrée (liste partagée entre appareils)
  { const f = S.fields.find(x => x.id === id); if (f && f.carnetId) { const h = (await DB.get('meta', 'carnet-hide')) || { k: 'carnet-hide', list: [] }; if (!h.list.some(x => x.id === f.carnetId)) h.list.push({ id: f.carnetId, name: f.name, t: Date.now() }); await DB.put('meta', { k: 'carnet-hide', list: h.list });
    if (carnetCfg()) { try { const how = await pushCarnetRemove(f.carnetId); if (how && how !== 'absente') flash(`« ${f.name} » ${how} dans le Carnet de Champs.`, 7000); } catch (err) { flash('Parcelle retirée ici, mais pas dans le Carnet : ' + err.message, 9000); } } } }
  // suppression demandée ici : le champ AgOpenGPS correspondant sera retiré aussi (sur l'appareil où le dossier est relié)
  { const f = S.fields.find(x => x.id === id); if (f && (f.aogOrigin || /^AgOpenGPS/.test(f.source || '') || (typeof aogDirHas === 'function' && aogDirHas(f)))) await DB.put('meta', { k: 'aogdel|' + id, fieldId: id, folder: aogFolderName(f), name: f.name, t: Date.now() }); }
  for (const s of await DB.byField('scenes', id)) await DB.del('scenes', s.key);
  for (const y of await DB.byField('yields', id)) await DB.del('yields', y.id);
  for (const b of await DB.byField('bio', id)) await DB.del('bio', b.key);
  await DB.del('zones', id); await DB.del('rx', id); await DB.del('fields', id); try { await DB.del('meta', 'elev|' + id); } catch (e) {}
  if (S.field && S.field.id === id) { S.field = null; hideGrid(); }
  await loadFields(); refreshAll();
}

// ---------- Analyses de sol (zonage eRM Fertilio de Terrena, ou tout shapefile de teneurs) ----------
// polygones avec pH, P2O5, K2O, MgO, CaO, oligo-éléments : reportés sur la grille de chaque parcelle qu'ils recouvrent
// (par la géométrie, pas par le nom), une couche par élément + le type de sol (meta 'soil|parcelle', synchronisé).
const SOIL_VARS = [
  { k: 'ph', re: /^(phe|ph_?eau|ph)$/i, label: 'pH eau', d: 1 },
  { k: 'p', re: /^p2o5/i, label: 'P2O5 (g/kg)', d: 3 },
  { k: 'k', re: /^k2o/i, label: 'K2O (g/kg)', d: 3 },
  { k: 'mg', re: /^mgo/i, label: 'MgO (g/kg)', d: 3 },
  { k: 'ca', re: /^cao/i, label: 'CaO (g/kg)', d: 2 },
  { k: 'mo', re: /^(MO|M_O|MO_PCT|MAT_?ORG|Mat_?org|C_?ORG)$/, label: 'Matière organique', d: 1 },
  { k: 'cec', re: /^cec/i, label: 'CEC', d: 1 },
  { k: 'b', re: /^b$/i, label: 'Bore (mg/kg)', d: 2 },
  { k: 'cu', re: /^cu$/i, label: 'Cuivre (mg/kg)', d: 2 },
  { k: 'mn', re: /^mn$/i, label: 'Manganèse (mg/kg)', d: 0 },
  { k: 'zn', re: /^zn$/i, label: 'Zinc (mg/kg)', d: 2 }];
const SOIL_COLORS = [[166, 97, 26], [223, 194, 125], [128, 205, 193], [1, 133, 113], [118, 42, 131], [194, 165, 207], [90, 174, 97], [240, 120, 80]];
function soilLooks(gj) { const fc = Array.isArray(gj) ? gj[0] : gj, p = fc && fc.features && fc.features[0] && fc.features[0].properties || {}; const ks = Object.keys(p); return ks.some(k => /^(phe?|p2o5\w*|k2o|mgo|cao)$/i.test(k)); }
async function importSoil(gj, fname) {
  const feats = (Array.isArray(gj) ? gj.flatMap(x => x.features) : gj.features || []).filter(f => f.geometry);
  const keys = Object.keys(feats[0].properties || {}), col = {}; for (const v of SOIL_VARS) { const k = keys.find(x => v.re.test(x)); if (k) col[v.k] = k; }
  const profK = keys.find(k => /profil|type_?sol|sol$/i.test(k));
  const num = x => { const v = typeof x === 'string' ? parseFloat(x.replace(',', '.')) : x; return Number.isFinite(v) ? v : NaN; };
  // seuls les polygones qui portent des valeurs (le zonage contient aussi des contours vides)
  const withV = feats.filter(f => Object.keys(col).some(c => Number.isFinite(num(f.properties[col[c]]))));
  if (!withV.length) return flash('Aucune teneur lue dans ce fichier.');
  const nm = fname.replace(/\.zip$/i, '').replace(/^[0-9a-f]{8}-/, ''), date = new Date().toISOString();
  let nf = 0, nv = 0;
  for (const fd of S.fields) {
    const g = fd.g, mask = C.gridMask(g, fd.rings), n = g.nx * g.ny, lab = new Int16Array(n);
    withV.forEach((ft, i) => { const G = ft.geometry, polys = G.type === 'Polygon' ? [G.coordinates] : G.type === 'MultiPolygon' ? G.coordinates : []; for (const rings of polys) C.burnPolygon(lab, g, mask, rings, i + 1); });
    let cnt = 0, tot = 0; for (let k = 0; k < n; k++) if (mask[k]) { tot++; if (lab[k]) cnt++; }
    if (!cnt || cnt / tot < 0.1) continue;
    const vars = {}; for (const c of Object.keys(col)) { const vals = withV.map(f => num(f.properties[col[c]])); if (!vals.some(Number.isFinite)) continue; vars[c] = Float32Array.from(lab, x => x ? vals[x - 1] : NaN); }
    let prof = null, profNames = [];
    if (profK) { const names = withV.map(f => String(f.properties[profK] || '').trim()); profNames = [...new Set(names.filter(Boolean))].sort(); prof = Float32Array.from(lab, x => x && names[x - 1] ? profNames.indexOf(names[x - 1]) + 1 : 0); }
    nv = Math.max(nv, Object.keys(vars).length);
    await DB.put('meta', { k: `soil|${fd.id}|${slug(nm)}`, fieldId: fd.id, name: nm, date, cover: cnt / tot, vars, prof, profNames, n: withV.length });
    nf++;
  }
  await loadTrials();
  if (S.field) { renderMapList(); }
  flash(nf ? `Analyses de sol importées sur ${nf} parcelle(s) (${nv} teneurs${profK ? ' et type de sol' : ''}). Onglet Cartes, groupe « Analyses de sol ».` : 'Le zonage ne recouvre aucune parcelle de Carto Plaine (au moins 10 % de la surface).', 9000);
}
// ---------- Cartes de valeurs importées (résistivité Géocarta, conductivité…) ----------
// shapefile de polygones issus d'une image (colonne DN ou une seule valeur numérique), un fichier par couche (ex. voies
// 1, 2, 3 de la résistivité) : chaque couche reportée sur la grille des parcelles recouvertes (meta 'vmap|parcelle|lot').
const fcList = gj => (Array.isArray(gj) ? gj : [gj]).filter(x => x && x.features);
function numAttr(fc) { const p = (fc && fc.features[0] && fc.features[0].properties) || {}; const ks = Object.keys(p).filter(k => Number.isFinite(+p[k]) && p[k] !== '' && p[k] !== null); return ks.find(k => /^(dn|value|valeur|val|res|resist\w*|ce|ec|cond\w*)$/i.test(k)) || (ks.length === 1 ? ks[0] : null); }
function vmapLooks(gj) { const L = fcList(gj); return L.some(fc => { const p = (fc.features[0] && fc.features[0].properties) || {}; return 'DN' in p || 'dn' in p; }) || L.reduce((s, fc) => s + fc.features.length, 0) > 300; }
function geoAreaHa(G) { // surface vraie (trous déduits) d'un Polygon / MultiPolygon en lon/lat
  const polys = G.type === 'Polygon' ? [G.coordinates] : G.type === 'MultiPolygon' ? G.coordinates : []; let A = 0;
  for (const pg of polys) pg.forEach((r, ri) => { const lat = r[0][1], mx = C.mPerDegLon(lat), my = C.mPerDegLat(lat); let s = 0; for (let i = 0; i < r.length - 1; i++) s += r[i][0] * mx * r[i + 1][1] * my - r[i + 1][0] * mx * r[i][1] * my; A += (ri ? -1 : 1) * Math.abs(s) / 2; });
  return A / 1e4;
}
function burnBox(lab, g, mask, rings, id) { // comme burnPolygon, limité à l'emprise du polygone (milliers de petits polygones)
  let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9; for (const p of rings[0]) { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); }
  const i0 = Math.max(0, Math.floor((x0 - g.west) / g.dLon)), i1 = Math.min(g.nx - 1, Math.floor((x1 - g.west) / g.dLon)), j0 = Math.max(0, Math.floor((g.north - y1) / g.dLat)), j1 = Math.min(g.ny - 1, Math.floor((g.north - y0) / g.dLat));
  for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) { const k = j * g.nx + i; if (!mask[k]) continue; const c = C.cellCenter(g, i, j); if (C.pointInPolygon(c[0], c[1], rings)) lab[k] = id; }
}
function vmapLabel(fileName, set) {
  const v = /voie\s*(\d)/i.exec(fileName), rng = /\((\d+)\s*-\s*(\d+)\)/.exec(fileName), res = /r.?sistivit|resist|arp|geocarta/i.test(set + ' ' + fileName);
  if (res && v) return `Résistivité voie ${v[1]} (indice${rng ? `, ${rng[1]}–${rng[2]} Ω·m` : ''})`;
  return String(fileName || set).replace(/[_]+/g, ' ').trim();
}
async function importVmaps(gj, fname) {
  const L = fcList(gj); if (!L.length) return flash('Aucune forme lue.');
  const set = fname.replace(/\.zip$/i, '').replace(/^[0-9a-f]{8}-/, '').replace(/_/g, ' ').trim(), date = new Date().toISOString();
  const layers = L.map((fc, i) => {
    const a = numAttr(fc), isDn = a && a.toLowerCase() === 'dn';
    // DN 0 : classe la plus basse (paliers 0, 17, 29, 47… ; des pixels isolés à 0 au milieu des mesures), reportée seulement
    // dans le contour des parcelles. void isDn, geoAreaHa : gardés pour un éventuel filtrage du fond.
    const feats = fc.features.filter(f => f.geometry && Number.isFinite(+f.properties[a]));
    return { label: vmapLabel(fc.fileName || `Couche ${i + 1}`, set), attr: a, feats };
  }).filter(x => x.attr && x.feats.length).sort((p, q) => p.label.localeCompare(q.label, 'fr'));
  if (!layers.length) return flash('Pas de valeur numérique reconnue dans ce fichier.');
  let bb = [180, 90, -180, -90]; for (const l of layers) for (const f of l.feats) for (const pg of (f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates)) for (const p of pg[0]) { bb = [Math.min(bb[0], p[0]), Math.min(bb[1], p[1]), Math.max(bb[2], p[0]), Math.max(bb[3], p[1])]; }
  if (Math.abs(bb[0]) > 180 || Math.abs(bb[1]) > 90) return flash('Coordonnées non géographiques : il manque le fichier .prj dans le .zip.', 8000);
  let nf = 0;
  for (const [fi, fd] of S.fields.entries()) {
    status(`Report sur les parcelles… ${fi + 1}/${S.fields.length}`, (fi + 1) / S.fields.length);
    const fb = C.bboxOf(fd.rings); if (fb[0] > bb[2] || fb[2] < bb[0] || fb[1] > bb[3] || fb[3] < bb[1]) continue;
    const g = fd.g, mask = C.gridMask(g, fd.rings), n = g.nx * g.ny, out = [];
    let tot = 0; for (let k = 0; k < n; k++) if (mask[k]) tot++;
    for (const l of layers) {
      const lab = new Int32Array(n), vals = [0];
      for (const f of l.feats) {
        const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.type === 'MultiPolygon' ? f.geometry.coordinates : [];
        for (const rings of polys) { let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9; for (const p of rings[0]) { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); } if (x0 > fb[2] || x1 < fb[0] || y0 > fb[3] || y1 < fb[1]) continue; vals.push(+f.properties[l.attr]); burnBox(lab, g, mask, rings, vals.length - 1); }
      }
      let cnt = 0; const grid = Float32Array.from(lab, x => x ? (cnt++, vals[x]) : NaN);
      if (cnt / tot >= 0.1) out.push({ label: l.label, grid });
    }
    if (!out.length) continue;
    await DB.put('meta', { k: `vmap|${fd.id}|${slug(set)}`, fieldId: fd.id, name: set, date, layers: out }); nf++;
    await new Promise(r => setTimeout(r, 0));
  }
  status(''); await loadTrials(); if (S.field) renderMapList();
  flash(nf ? `« ${set} » importé sur ${nf} parcelle(s) : ${layers.length} couche(s). Onglet Cartes et Comparer.` : 'Cette carte ne recouvre aucune parcelle de Carto Plaine (au moins 10 % de la surface).', 9000);
}
$('inSoil').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try {
    const gj = /\.(geo)?json$/i.test(f.name) ? JSON.parse(await f.text()) : await shp(await f.arrayBuffer());
    if (soilLooks(gj)) await importSoil(gj, f.name);
    else if (vmapLooks(gj) || numAttr(fcList(gj)[0])) await importVmaps(gj, f.name);
    else flash('Pas de valeur numérique reconnue dans ce fichier.', 8000);
  } catch (err) { flash('Analyses de sol : ' + err.message, 8000); }
};
// ---------- Lignes de guidage AgOpenGPS ----------
// importées avec le dossier Fields (TrackLines.txt, ABLines.txt, CurveLines.txt) ; lignes AB prolongées sur toute la parcelle.
// Bouton « Lignes AOG » de la carte : affichées sur la carte principale (parcelle choisie seulement) et dans Comparer / Tracés.
S.aogOn = (() => { try { return localStorage.getItem('cp-aog') !== '0'; } catch (e) { return true; } })();
function aogFeatures(f, cur) {
  if (!f || ((!f.guides || !f.guides.length) && !f.headland)) return [];
  const hd = (f.headland || []).map(r => ({ type: 'Feature', properties: { k: 'head', name: 'Tournière', field: f.name, cur: cur ? 1 : 0 }, geometry: { type: 'LineString', coordinates: r } }));
  if (!f.guides || !f.guides.length) return hd;
  const b = C.bboxOf(f.rings), lat = (b[1] + b[3]) / 2, mx = C.mPerDegLon(lat), my = C.mPerDegLat(lat), ext = Math.hypot((b[2] - b[0]) * mx, (b[3] - b[1]) * my) + 100;
  return f.guides.map((g, gi) => [g, gi]).filter(([g]) => (g.vis !== false || cur === 'edit') && g.pts && g.pts.length >= 2).map(([g, gi]) => {
    let pts = g.pts;
    if (g.kind === 'ab') { const [A, B] = pts, dx = (B[0] - A[0]) * mx, dy = (B[1] - A[1]) * my, L = Math.hypot(dx, dy) || 1, c = [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2], ux = dx / L * ext / mx, uy = dy / L * ext / my;
      pts = [[c[0] - ux, c[1] - uy], [c[0] + ux, c[1] + uy]]; }
    return { type: 'Feature', properties: { k: g.kind, name: g.name || '', field: f.name, cur: cur ? 1 : 0, gi, hid: g.vis === false ? 1 : 0 }, geometry: { type: 'LineString', coordinates: pts } };
  }).concat(hd);
}
function aogShow() {
  const sel = S.field && (S.fields.find(f => f.id === S.field.id) || S.field), fc = { type: 'FeatureCollection', features: sel ? aogFeatures(sel, true) : [] }; // seulement la parcelle choisie
  if (map.getSource && map.getSource('aog')) { map.getSource('aog').setData(fc); map.setLayoutProperty('aog-line', 'visibility', S.aogOn ? 'visible' : 'none'); }
  const cf = S.field && (S.fields.find(f => f.id === S.field.id) || S.field), cur = { type: 'FeatureCollection', features: cf ? aogFeatures(cf, CMP.aogEd ? 'edit' : true) : [] };
  (typeof CMP !== 'undefined' ? CMP.maps : []).forEach(m => { if (m.getSource('aog')) { m.getSource('aog').setData(cur); m.setLayoutProperty('aog-line', 'visibility', S.aogOn ? 'visible' : 'none'); } });
  const n = S.fields.reduce((s, f) => s + ((f.guides || []).length), 0);
  ['btnAog', 'cmpAog'].forEach(id => { const b = $(id); if (b) { b.classList.toggle('on', S.aogOn); b.title = n ? `${n} ligne(s) de guidage AgOpenGPS : afficher ou masquer` : 'Aucune ligne de guidage : importez le dossier Fields d\'AgOpenGPS (TrackLines.txt)'; } });
}
function aogToggle() {
  S.aogOn = !S.aogOn; try { localStorage.setItem('cp-aog', S.aogOn ? '1' : '0'); } catch (e) {}
  aogShow();
  if (S.aogOn && !S.fields.some(f => f.guides && f.guides.length)) flash('Aucune ligne de guidage pour l\'instant : importez le dossier Fields d\'AgOpenGPS (avec TrackLines.txt ou ABLines.txt).', 7000);
}
$('btnAog').onclick = aogToggle; $('cmpAog').onclick = aogToggle;
async function selectField(id, keepView) {
  const f = S.fields.find(x => x.id === id); if (!f) return;
  S.field = f; S.g = f.g; S.mask = C.gridMask(f.g, f.rings);
  $('fieldSel').value = id;
  map.setFilter('field-sel', ['==', ['get', 'id'], id]); aogShow();
  const b = C.bboxOf(f.rings);
  if (!keepView) map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: 40, duration: 600 });
  S.scenes = (await DB.byField('scenes', id)).sort((a, b2) => a.date.localeCompare(b2.date));
  if (srvCfg()) { await srvLoadField(); await srvLoadYear(+$('satYear').value); } else S.peaks = [];
  S.yields = (await DB.byField('yields', id)).sort((a, b2) => String(b2.date || b2.year).localeCompare(String(a.date || a.year)));
  S.zones = await DB.get('zones', id) || null;
  S.rx = await DB.get('rx', id) || null;
  S.bio = await DB.byField('bio', id); ndoseState = null; setBioWindow();
  if (map.getSource('cov')) map.getSource('cov').setData($('optCov').checked && f.coverage ? { type: 'FeatureCollection', features: f.coverage.map(r => ({ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [r] } })) } : EMPTY);
  if (keepView) { refreshAll(); return; }
  hideGrid();
  refreshAll();
  const last = S.scenes.filter(s => s.valid >= 0.8).pop();
  if (last) showScene(last);
}
function refreshAll() {
  renderFieldList(); renderFieldInfo(); renderSat(); renderBio(); renderYields(); renderZones(); renderRx(); renderDrawnOutlines();
}
function renderFieldInfo() {
  const f = S.field;
  let h = f ? `<div class="kpi"><div><b>${fmt(f.areaHa, 2)}</b><span>ha</span></div><div><b>${S.scenes.length}</b><span>images</span></div><div><b>${S.yields.length}</b><span>cartes de rendement</span></div></div>` : '';
  if (f && f.carnetId && CARNET.data) {
    const iv = (CARNET.data.interventions || []).filter(i => i.fieldId === f.carnetId).sort((a, b) => String(b.date).localeCompare(String(a.date)));
    h += `<h2>Carnet de Champs</h2>` + (iv.length ? `<div class="list">${iv.slice(0, 20).map(i => `<div class="item"><div class="grow"><b>${esc(i.type || 'Intervention')}</b> <small style="display:inline">${esc(i.date ? frDate(i.date) : '')}</small><small>${esc([i.detail1, i.detail2, i.details, i.notes].filter(Boolean).join(' · '))}</small></div></div>`).join('')}</div>${iv.length > 20 ? `<p class="hint">${iv.length - 20} intervention(s) plus anciennes dans le Carnet.</p>` : ''}`
      : '<p class="hint">Aucune intervention saisie dans le Carnet pour ce champ.</p>');
  }
  if (f) h += `<div class="row" style="margin-top:10px"><button class="btn ghost" id="btnBedit">Modifier le contour</button><button class="btn ghost" id="btnBexp">Boundary.txt pour AgOpenGPS</button></div><div class="row"><button class="btn ghost" id="btnAogSend">${AOGD.h ? (aogDirHas(f) ? 'Mettre à jour dans AgOpenGPS' : 'Créer dans AgOpenGPS') : 'Télécharger pour AgOpenGPS (.zip)'}</button></div><input type="file" id="inFieldTxt" accept=".txt" hidden>`;
  $('fieldInfo').innerHTML = h;
  if (f) { $('btnBedit').onclick = startBedit; $('btnBexp').onclick = exportBoundary; $('inFieldTxt').onchange = onFieldTxt; $('btnAogSend').onclick = () => aogSend(f); }
}

// Lecture d'un ensemble de fichiers (dossier ou zip) → parcelles
async function importEntries(entries) {
  const byDir = new Map();
  for (const e of entries) {
    const parts = e.path.split('/'), name = parts.pop(), dir = parts.join('/');
    if (!byDir.has(dir)) byDir.set(dir, {});
    byDir.get(dir)[name.toLowerCase()] = e;
  }
  const withCov = $('optCov').checked;
  let n = 0, skipped = 0, k = 0, ng = 0, nh = 0, ne = 0, nbad = 0;
  for (const [dir, files] of byDir) {
    k++; status(`Lecture des parcelles… ${k}/${byDir.size}`, k / byDir.size);
    const name = dir.split('/').pop() || 'Parcelle';
    let rings = null, coverage = null, source = '', aogOrigin = null, guides = null, headland = null, elevPts = null;
    try {
      if (files['field.txt'] && files['boundary.txt']) {
        const sf = C.parseFieldTxt(await files['field.txt'].text());
        if (sf) {
          const plane = C.LocalPlane(sf.lat, sf.lon);
          const r = C.parseBoundaryTxt(await files['boundary.txt'].text(), plane);
          if (r.length) { rings = r; source = 'AgOpenGPS'; aogOrigin = sf; }
          const gt = {}; for (const [k, f] of [['tracks', 'tracklines.txt'], ['ab', 'ablines.txt'], ['curves', 'curvelines.txt']]) if (files[f] && (files[f].size || 0) < 5e6 && (k === 'tracks' || !files['tracklines.txt'])) gt[k] = await files[f].text(); // ABLines/CurveLines : anciennes versions, déjà repris dans TrackLines
          if (Object.keys(gt).length) { try { guides = C.parseGuidance(gt, plane); } catch (e) { console.warn('guidage', dir, e); } }
          if (files['headland.txt']) { try { const hr = C.parseBoundaryTxt(await files['headland.txt'].text(), plane); if (hr.length) headland = hr; } catch (e) { console.warn('tournière', dir, e); } }
          if (files['elevation.txt'] && (files['elevation.txt'].size || 0) < 120e6) { try { const ep = C.parseElevationTxt(await files['elevation.txt'].text(), plane); if (ep.length >= 20) elevPts = ep; } catch (e) { console.warn('altitude', dir, e); } }
          if (withCov && files['sections.txt'] && (files['sections.txt'].size || 0) < 15e6) {
            const cov = C.parseSectionsTxt(await files['sections.txt'].text(), plane, 30000);
            if (cov.length) coverage = cov;
          }
        }
      }
      if (!rings && files['field.kml']) {
        const p = C.parseAogKml(await files['field.kml'].text()); // contour du dossier « Boundaries » seulement
        if (p.length) { rings = p[0]; source = 'AgOpenGPS (KML)'; }
      }
    } catch (err) { console.warn(dir, err); }
    if (!rings) {
      if (files['field.txt']) skipped++;
      // ancien import : un « contour » pris à tort dans Field.kml (ligne, chemin, surface travaillée) → retiré
      const old = await DB.get('fields', slug(name)); if (old && old.source === 'AgOpenGPS (KML)') { await DB.del('fields', old.id); nbad++; }
      continue;
    }
    const fid = await saveField(name, rings, source, coverage, aogOrigin ? Object.assign({ aogOrigin }, guides ? { guides } : {}, headland ? { headland } : {}) : undefined); n++; if (guides) ng += guides.length; if (headland) nh++;
    if (elevPts) { const f = await DB.get('fields', fid), eg = f && C.elevGrid(elevPts, f.g, C.gridMask(f.g, f.rings));
      if (eg && eg.cover > 0.05) { await DB.put('meta', { k: 'elev|' + fid, fieldId: fid, grid: eg.grid, cover: eg.cover, n: elevPts.length, date: new Date().toISOString() }); ne++; } }
  }
  status('');
  await loadFields();
  flash(`${n} parcelle(s) importée(s)${skipped ? `, ${skipped} sans contour ignorée(s)` : ''}${ng ? `, ${ng} ligne(s) de guidage AgOpenGPS` : ''}${nh ? `, ${nh} tournière(s)` : ''}${ne ? `, ${ne} carte(s) d'altitude` : ''}${nbad ? `, ${nbad} faux contour(s) retiré(s)` : ''}.`, 9000); await loadTrials(); aogShow(); if (S.field) await selectField(S.field.id, true);
}
// renommer : le nom change, l'identifiant (et donc toutes les cartes, biomasses, zones…) reste ; la liste se retrie.
// Un nom donné ici n'est plus écrasé par un nouvel import (AgOpenGPS ou Carnet) ; le lien avec le dossier AgOpenGPS
// garde l'ancien nom de dossier (aogName).
async function renameField(id) {
  const f = S.fields.find(x => x.id === id); if (!f) return;
  const nm = prompt('Nouveau nom de la parcelle', f.name); if (!nm || !nm.trim() || nm.trim() === f.name) return;
  const name = nm.trim();
  if (S.fields.some(x => x.id !== id && x.name.toLowerCase() === name.toLowerCase())) return flash('Une autre parcelle porte déjà ce nom.');
  const nf = Object.assign({}, f, { name, renamed: true, updated: Date.now() });
  if (!f.aogName && (f.aogOrigin || (typeof aogDirHas === 'function' && aogDirHas(f)))) nf.aogName = aogFolderName(f);
  await DB.put('fields', nf);
  if (S.field && S.field.id === id) S.field = nf;
  await loadFields(); renderFieldInfo();
  flash(`« ${f.name} » s'appelle maintenant « ${name} ».${nf.aogName ? ` Dans AgOpenGPS, le dossier garde son nom « ${nf.aogName} ».` : ''}`, 7000);
}
async function saveField(name, rings, source, coverage, extra) {
  const id = slug(name);
  const old = await DB.get('fields', id);
  if (old && old.renamed) name = old.name; // nom choisi dans Carto Plaine : gardé
  // un contour importé d'AgOpenGPS (Boundary.txt) prime sur le KML du Carnet
  if (old && extra && extra.carnetId && /^(AgOpenGPS|Contour modifié)$/.test(old.source)) { rings = old.rings; source = old.source; }
  const g = C.makeGrid(rings, 10);
  const sameGeom = old && JSON.stringify(old.rings) === JSON.stringify(rings);
  if (old && !sameGeom) { // contour modifié : la grille change, on purge les couches dérivées
    for (const s of await DB.byField('scenes', id)) await DB.del('scenes', s.key);
    await DB.del('zones', id); await DB.del('rx', id);
  }
  await DB.put('fields', Object.assign({}, old || {}, { id, name, rings, areaHa: C.polygonAreaHa(rings), source, coverage: coverage || (old && old.coverage) || null, g: sameGeom ? old.g : g, updated: Date.now() }, extra || {}));
  return id;
}
const fileEntry = f => ({ path: f.webkitRelativePath || f.name, size: f.size, text: () => f.text() });
$('inDir').onchange = async e => { const fs = [...e.target.files].filter(f => /\.(txt|kml)$/i.test(f.name)); e.target.value = ''; await importEntries(fs.map(fileEntry)); };
$('inFile').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try {
    if (/\.kml$/i.test(f.name)) {
      const polys = C.parseKml(await f.text());
      for (let i = 0; i < polys.length; i++) await saveField(polys.length > 1 ? `${f.name.replace(/\.kml$/i, '')} ${i + 1}` : f.name.replace(/\.kml$/i, ''), polys[i], 'KML');
      await loadFields(); flash(`${polys.length} parcelle(s) importée(s).`); return;
    }
    if (/\.(geo)?json$/i.test(f.name)) { await importPolygonsGeoJSON(JSON.parse(await f.text()), f.name, 'GeoJSON'); return; }
    const zip = await JSZip.loadAsync(await f.arrayBuffer());
    const names = Object.keys(zip.files);
    if (names.some(n => /\.shp$/i.test(n)) && !names.some(n => /boundary\.txt$/i.test(n))) {
      const gj = await shp(await f.arrayBuffer()); if (soilLooks(gj)) { await importSoil(gj, f.name); return; } if (vmapLooks(gj)) { await importVmaps(gj, f.name); return; }
      await importPolygonsGeoJSON(gj, f.name, 'Shapefile'); return;
    }
    const entries = names.filter(n => !zip.files[n].dir && /\.(txt|kml)$/i.test(n)).map(n => ({ path: n, size: zip.files[n]._data ? zip.files[n]._data.uncompressedSize : 0, text: () => zip.files[n].async('string') }));
    await importEntries(entries);
  } catch (err) { console.error(err); flash('Import impossible : ' + err.message, 8000); }
};
async function importPolygonsGeoJSON(gj, fname, source) {
  const fc = Array.isArray(gj) ? { features: gj.flatMap(x => x.features) } : gj;
  let n = 0;
  for (const [i, ft] of (fc.features || []).entries()) {
    const g = ft.geometry; if (!g) continue;
    const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
    const p = ft.properties || {};
    const nm = p.NOM || p.Nom || p.nom || p.NAME || p.Name || p.name || p.LIBELLE || p.ILOT || `${fname.replace(/\.\w+$/, '')} ${i + 1}`;
    for (const [j, rings] of polys.entries()) { await saveField(polys.length > 1 ? `${nm} ${j + 1}` : String(nm), rings.map(r => C.closeRing(r.map(c => [c[0], c[1]]))), source); n++; }
  }
  await loadFields(); flash(`${n} parcelle(s) importée(s).`);
}
$('optCov').onchange = () => { if (S.field) selectField(S.field.id); };

// ---------- Sauvegarde ----------
function download(name, data, type) {
  const blob = data instanceof Blob ? data : new Blob([data], { type: type || 'application/octet-stream' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
}
const TA = { Float32Array, Float64Array, Int16Array, Uint8Array };
$('btnBackup').onclick = async () => {
  const out = {}; for (const s of ['fields', 'scenes', 'yields', 'zones', 'rx', 'bio', 'meta']) out[s] = await DB.all(s);
  const json = JSON.stringify({ app: 'cartoplaine', v: 1, date: new Date().toISOString(), data: out }, (k, v) => ArrayBuffer.isView(v) ? { __ta: v.constructor.name, d: Array.from(v, x => Number.isFinite(x) ? x : null) } : v);
  download(`cartoplaine-${new Date().toISOString().slice(0, 10)}.json`, json, 'application/json');
};
// ---------- Sauvegarde sur GitHub (dépôt de données du Carnet) ----------
// biomasses, références, pesées, zones, modulations, rendements et parcelles, compressés dans un seul fichier ;
// envoi automatique 2 minutes après la dernière modification (les images satellite, recalculables, n'y sont pas)
const GHB_STORES = ['fields', 'yields', 'zones', 'rx', 'bio', 'meta'];
const GHB_KEY = { fields: 'id', yields: 'id', zones: 'fieldId', rx: 'fieldId', bio: 'key', meta: 'k' };
function noSyncMeta(k) { return /^(gh-|fix-|refs-rematch|del-log)/.test(String(k || '')); }
function syncable(store, key) { return GHB_STORES.includes(store) && !(store === 'meta' && noSyncMeta(key)); }
function delLogAdd(key) {
  const t = Date.now();
  return DB.req('meta', 'readwrite', st => { const g = st.get('del-log'); g.onsuccess = () => { const m = (g.result && g.result.map) || {}; m[key] = t; st.put({ k: 'del-log', map: m }); }; return g; }).catch(() => {});
}
// éléments supprimés d'une liste partagée (références, pesées)
async function logListDel(k, list) {
  const prev = await DB.get('meta', k), ids = new Set((list || []).map(x => x.id));
  for (const x of (prev && prev.list) || []) if (!ids.has(x.id)) await delLogAdd(k + '#' + x.id);
}
let ghTimer = null, ghBusy = false;
function ghBackupPath(c) { const i = c.path.lastIndexOf('/'); return (i >= 0 ? c.path.slice(0, i + 1) : '') + 'carto-plaine/sauvegarde.json.gz'; }
function recSig(r) { try { return JSON.stringify(r, (k, v) => k === '_t' || k === 'updated' || k === 'created' ? undefined : taReplacer(k, v)); } catch (e) { return Math.random(); } }
function ghDirty(store, key) {
  if (!GHB_STORES.includes(store)) return;
  if (store === 'meta' && noSyncMeta(key)) return;
  try { localStorage.setItem(store === 'yields' ? 'cp-gh-dirty-y' : 'cp-gh-dirty', '1'); } catch (e) {}
  if (typeof carnetCfg === 'function' && carnetCfg()) { clearTimeout(ghTimer); ghTimer = setTimeout(() => ghSync(false), 30000); }
}
const taReplacer = (k, v) => ArrayBuffer.isView(v) ? { __ta: v.constructor.name, d: Array.from(v, x => Number.isFinite(x) ? x : null) } : v;
const taReviver = (k, v) => v && v.__ta && TA[v.__ta] ? TA[v.__ta].from(v.d, x => x === null ? NaN : x) : v;
async function gzipBytes(str) { return new Uint8Array(await new Response(new Blob([str]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()); }
async function gunzipText(buf) { return await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).text(); }
function b64(u8) { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); }
// synchronisation : on récupère le fichier commun, on fusionne (le plus récent gagne, suppressions comprises),
// puis on renvoie l'ensemble si cet appareil a du nouveau. Le PC et le téléphone voient donc les mêmes données.
const tOf = r => (r && r._t) || 0;
async function ghMerge(obj, replace) {
  let n = 0; const rdel = obj.del || {}, ldr = await DB.get('meta', 'del-log'), del = Object.assign({}, (ldr && ldr.map) || {});
  for (const [k, t] of Object.entries(rdel)) if (!(del[k] >= t)) del[k] = t;
  const put = (st, rec) => DB.req(st, 'readwrite', x => x.put(rec));
  for (const st of GHB_STORES) for (const rec of (obj.data && obj.data[st]) || []) {
    const key = rec[GHB_KEY[st]]; if (!syncable(st, key)) continue;
    const here = await DB.get(st, key);
    if (st === 'meta' && here && (key === 'refs' || key === 'samples' || key === 'cals')) {
      const newer = tOf(rec) > tOf(here);
      if (key === 'cals') {
        const m = newer ? Object.assign({}, here.map, rec.map) : Object.assign({}, rec.map, here.map);
        if (JSON.stringify(m) !== JSON.stringify(here.map || {})) { await put('meta', { k: 'cals', map: m, _t: Math.max(tOf(here), tOf(rec)) }); n++; }
      } else {
        const m = new Map(); for (const x of (newer ? here.list : rec.list) || []) m.set(x.id, x); for (const x of (newer ? rec.list : here.list) || []) m.set(x.id, x);
        const list = [...m.values()].filter(x => !del[key + '#' + x.id]);
        if (JSON.stringify(list) !== JSON.stringify(here.list || [])) { await put('meta', Object.assign({}, here, { list, _t: Math.max(tOf(here), tOf(rec)) })); n++; }
      }
      continue;
    }
    if (!replace && (del[st + '|' + key] || 0) > tOf(rec)) continue;
    if (!here || replace || tOf(rec) > tOf(here)) { await put(st, rec); n++; }
  }
  // suppressions faites sur l'autre appareil
  for (const [k, t] of Object.entries(rdel)) {
    const i = k.indexOf('|'); if (i < 0) continue; const st = k.slice(0, i), key = k.slice(i + 1);
    if (!GHB_STORES.includes(st)) continue;
    const here = await DB.get(st, key); if (here && tOf(here) < t) { await DB.req(st, 'readwrite', x => x.delete(key)); n++; }
  }
  await DB.req('meta', 'readwrite', x => x.put({ k: 'del-log', map: del }));
  return n;
}
// l'appareil a-t-il quelque chose que le fichier commun n'a pas ?
async function ghLocalAhead(obj) {
  if (!obj) return true;
  const idx = new Map(); for (const st of GHB_STORES) for (const r of (obj.data && obj.data[st]) || []) idx.set(st + '|' + r[GHB_KEY[st]], r);
  for (const st of GHB_STORES) for (const r of await DB.all(st)) {
    const key = r[GHB_KEY[st]]; if (!syncable(st, key)) continue;
    const o = idx.get(st + '|' + key); if (!o) return true;
    if (tOf(r) > tOf(o)) return true;
    if (st === 'meta' && (key === 'refs' || key === 'samples' || key === 'cals') && JSON.stringify(r.list || r.map) !== JSON.stringify(o.list || o.map)) return true;
  }
  const ldr = await DB.get('meta', 'del-log'), rd = obj.del || {};
  return Object.entries((ldr && ldr.map) || {}).some(([k, t]) => !(rd[k] >= t));
}
// deux fichiers : sauvegarde.json.gz (biomasses, références, calages, zones…, petit) et rendements.json.gz (cartes
// de rendement, gros, rarement modifié). On ne télécharge un fichier que s'il a changé depuis la dernière fois.
function ghParts(c) {
  const dir = ghBackupPath(c).replace(/sauvegarde\.json\.gz$/, '');
  return [
    { id: 'main', path: dir + 'sauvegarde.json.gz', stores: GHB_STORES.filter(x => x !== 'yields'), del: true, flag: 'cp-gh-dirty' },
    { id: 'y', path: dir + 'rendements.json.gz', stores: ['yields'], del: false, flag: 'cp-gh-dirty-y' }
  ];
}
const lsGet = k => { try { return localStorage.getItem(k); } catch (e) { return null; } };
const lsSet = (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch (e) {} };
async function ghLocalAheadPart(obj, part) {
  if (!obj) { for (const st of part.stores) if ((await DB.all(st)).some(r => syncable(st, r[GHB_KEY[st]]))) return true; return false; }
  const idx = new Map(); for (const st of part.stores) for (const r of (obj.data && obj.data[st]) || []) idx.set(st + '|' + r[GHB_KEY[st]], r);
  for (const st of part.stores) for (const r of await DB.all(st)) {
    const key = r[GHB_KEY[st]]; if (!syncable(st, key)) continue;
    const o = idx.get(st + '|' + key); if (!o) return true;
    if (tOf(r) > tOf(o)) return true;
    if (st === 'meta' && (key === 'refs' || key === 'samples' || key === 'cals') && JSON.stringify(r.list || r.map) !== JSON.stringify(o.list || o.map)) return true;
  }
  if (!part.del) return false;
  const ldr = await DB.get('meta', 'del-log'), rd = obj.del || {};
  return Object.entries((ldr && ldr.map) || {}).some(([k, t]) => !(rd[k] >= t));
}
async function ghSync(manual, replace) {
  const c = carnetCfg(); if (!c) { if (manual) flash('Connectez d\'abord le Carnet à GitHub sur cet appareil (onglet Carnet, bouton GitHub).', 8000); return 0; }
  if (ghBusy) { if (manual) flash('Synchronisation déjà en cours…'); return 0; }
  ghBusy = true; let n = 0;
  try {
    if (manual) status('Synchronisation avec GitHub…');
    const H = { Authorization: 'Bearer ' + c.token, Accept: 'application/vnd.github+json' };
    for (const part of ghParts(c)) {
      const url = `https://api.github.com/repos/${c.repo}/contents/${part.path}`, shaKey = 'cp-gh-sha-' + part.id;
      for (let attempt = 0; attempt < 3; attempt++) {
        const meta = await fetch(url + `?t=${Date.now()}`, { headers: H, cache: 'no-store' });
        if (!meta.ok && meta.status !== 404) throw new Error('GitHub ' + meta.status);
        const sha = meta.ok ? (await meta.json()).sha : undefined;
        const dirty = !!lsGet(part.flag), fresh = !!sha && (sha !== lsGet(shaKey) || !!replace);
        // rien de nouveau ni ici ni là-bas : une seule petite requête
        if (sha && !fresh && !dirty) break;
        let obj = null;
        if (fresh) {
          if (manual) status(part.id === 'y' ? 'Réception des cartes de rendement…' : 'Réception des données de l\'autre appareil…');
          const r = await fetch(url + `?t=${Date.now()}`, { cache: 'no-store', headers: { Authorization: 'Bearer ' + c.token, Accept: 'application/vnd.github.raw' } });
          if (!r.ok) throw new Error('GitHub ' + r.status);
          obj = JSON.parse(await gunzipText(await r.arrayBuffer()), taReviver);
          if (obj.app !== 'cartoplaine') throw new Error('fichier non reconnu');
          n += await ghMerge(obj, replace && attempt === 0);
        }
        const push = !sha ? await ghLocalAheadPart(null, part) : fresh ? await ghLocalAheadPart(obj, part) : dirty;
        if (!push) { lsSet(shaKey, sha || null); lsSet(part.flag, null); break; }
        if (manual) status(part.id === 'y' ? 'Envoi des cartes de rendement…' : 'Envoi des modifications…');
        const out = {}; for (const st of part.stores) out[st] = (await DB.all(st)).filter(r => syncable(st, r[GHB_KEY[st]]));
        const ldr = part.del ? await DB.get('meta', 'del-log') : null;
        const body = await gzipBytes(JSON.stringify(Object.assign({ app: 'cartoplaine', v: 3, part: part.id, date: new Date().toISOString(), data: out }, part.del ? { del: (ldr && ldr.map) || {} } : {}), taReplacer));
        const p = await fetch(url, { method: 'PUT', headers: H, body: JSON.stringify({ message: 'Carto Plaine : synchronisation', content: b64(body), sha }) });
        if (p.status === 409 || p.status === 422) continue; // l'autre appareil vient d'envoyer : on refusionne
        if (!p.ok) throw new Error(`GitHub ${p.status}${p.status === 403 || p.status === 404 ? ' (le jeton doit pouvoir écrire dans le dépôt de données)' : ''}`);
        const pj = await p.json().catch(() => ({}));
        lsSet(shaKey, pj && pj.content && pj.content.sha || null); lsSet(part.flag, null);
        break;
      }
    }
    await DB.req('meta', 'readwrite', st => st.put({ k: 'gh-sync', when: new Date().toISOString() }));
    if (n) {
      const cur = S.field && S.field.id;
      await loadSamples(); await loadRefs(); await loadCals(); await loadDfe(); await loadInnPar(); await loadTrials(); await refreshBioAll(); await loadFields();
      if (cur && S.fields.some(f => f.id === cur)) await selectField(cur, true); else { S.field = null; await loadFields(); }
      refreshAll();
    }
    if (manual) flash(n ? `Synchronisé : ${n} élément(s) reçu(s) de l'autre appareil.` : 'Synchronisé : rien de nouveau sur l\'autre appareil.');
  } catch (err) { if (manual) flash('Synchronisation GitHub impossible : ' + err.message, 9000); else console.warn(err); }
  ghBusy = false; status(''); renderGhSync(); return n;
}
// versions précédentes du fichier commun (chaque envoi est un commit du dépôt de données)
async function ghVersions() {
  const c = carnetCfg(); if (!c) { flash('Connectez d\'abord le Carnet à GitHub sur cet appareil.', 7000); return; }
  const el = $('ghHist'); el.innerHTML = '<p class="hint">Chargement des versions…</p>';
  try {
    const H = { Authorization: 'Bearer ' + c.token, Accept: 'application/vnd.github+json' };
    const r = await fetch(`https://api.github.com/repos/${c.repo}/commits?path=${encodeURIComponent(ghBackupPath(c))}&per_page=40&t=${Date.now()}`, { headers: H, cache: 'no-store' });
    if (!r.ok) throw new Error('GitHub ' + r.status);
    const L = await r.json();
    el.innerHTML = L.length ? `<div class="scroll"><table><tbody>${L.map(x => `<tr><td>${new Date(x.commit.committer.date).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })}</td><td><button class="btn small ghost" data-ghv="${esc(x.sha)}" data-mode="add">Ajouter ce qui manque</button> <button class="btn small ghost" data-ghv="${esc(x.sha)}" data-mode="restore">Revenir à cette version</button></td></tr>`).join('')}</tbody></table></div>`
      : '<p class="hint">Aucune version sur GitHub.</p>';
  } catch (err) { el.innerHTML = ''; flash('Versions GitHub illisibles : ' + err.message, 8000); }
}
async function ghRestore(sha, mode) {
  const c = carnetCfg(); if (!c) return;
  if (mode === 'restore' && !confirm('Revenir à cette version ? Les biomasses, références, pesées, calages, zones et modulations de cette sauvegarde remplacent ceux de cet appareil (ce qui a été créé depuis est gardé), puis l\'autre appareil les reçoit.')) return;
  try {
    status('Récupération de la version…');
    const r = await fetch(`https://api.github.com/repos/${c.repo}/contents/${ghBackupPath(c)}?ref=${sha}`, { cache: 'no-store', headers: { Authorization: 'Bearer ' + c.token, Accept: 'application/vnd.github.raw' } });
    if (!r.ok) throw new Error('GitHub ' + r.status);
    const obj = JSON.parse(await gunzipText(await r.arrayBuffer()), taReviver);
    if (obj.app !== 'cartoplaine') throw new Error('fichier non reconnu');
    const now = Date.now(), ldr = await DB.get('meta', 'del-log'), del = (ldr && ldr.map) || {};
    let n = 0;
    for (const st of GHB_STORES) for (const rec of (obj.data && obj.data[st]) || []) {
      const key = rec[GHB_KEY[st]]; if (!syncable(st, key)) continue;
      const here = await DB.get(st, key);
      if (st === 'meta' && (key === 'refs' || key === 'samples' || key === 'cals')) {
        if (key === 'cals') { const hm = (here && here.map) || {}, m = mode === 'restore' ? Object.assign({}, hm, rec.map) : Object.assign({}, rec.map, hm); await DB.req('meta', 'readwrite', x => x.put({ k: 'cals', map: m, _t: now })); n++; continue; }
        const m = new Map(); for (const x of (here && here.list) || []) m.set(x.id, x);
        for (const x of rec.list || []) { if (mode === 'restore' || !m.has(x.id)) { m.set(x.id, x); n++; } delete del[key + '#' + x.id]; }
        await DB.req('meta', 'readwrite', x => x.put(Object.assign({}, here || { k: key }, { list: [...m.values()], _t: now })));
        continue;
      }
      if (here && mode !== 'restore') continue;
      rec._t = now; delete del[st + '|' + key];
      await DB.req(st, 'readwrite', x => x.put(rec)); n++;
    }
    await DB.req('meta', 'readwrite', x => x.put({ k: 'del-log', map: del }));
    const cur = S.field && S.field.id;
    await loadSamples(); await loadRefs(); await loadCals(); await loadDfe(); await loadInnPar(); await loadTrials(); await refreshBioAll(); await loadFields();
    if (cur && S.fields.some(f => f.id === cur)) await selectField(cur, true);
    refreshAll(); status('');
    flash(`${n} élément(s) récupéré(s) de la sauvegarde du ${new Date(obj.date).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })}. Envoi vers l'autre appareil…`, 7000);
    lsSet('cp-gh-dirty', '1'); lsSet('cp-gh-dirty-y', '1');
    await ghSync(false);
  } catch (err) { status(''); flash('Récupération impossible : ' + err.message, 9000); }
}
document.addEventListener('click', e => { const b = e.target.closest('[data-ghv]'); if (b) ghRestore(b.dataset.ghv, b.dataset.mode); });
async function renderGhSync() {
  const el = $('ghSync'); if (!el) return;
  const c = carnetCfg(); let m = null; try { m = await DB.get('meta', 'gh-sync'); } catch (e) {}
  const dirty = !!(lsGet('cp-gh-dirty') || lsGet('cp-gh-dirty-y'));
  el.innerHTML = !c ? 'Carnet non connecté à GitHub sur cet appareil : la sauvegarde automatique est désactivée.'
    : `Dépôt ${esc(c.repo)}, fichier ${esc(ghBackupPath(c))}. ${m ? `Dernière synchronisation : ${new Date(m.when).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })}.` : 'Pas encore synchronisé.'}${dirty ? ' Modifications en attente d\'envoi.' : ''}`;
}
$('btnGhPush').onclick = () => ghSync(true);
$('btnGhHist').onclick = () => ghVersions();
let ghLast = 0;
window.addEventListener('visibilitychange', () => {
  if (!carnetCfg()) return;
  if (document.visibilityState === 'hidden') { if (lsGet('cp-gh-dirty') || lsGet('cp-gh-dirty-y')) { clearTimeout(ghTimer); ghSync(false); } }
  else if (Date.now() - ghLast > 60000) { ghLast = Date.now(); ghSync(false); }
});
// pendant l'utilisation, on regarde toutes les 3 minutes si l'autre appareil a envoyé du nouveau
setInterval(() => { if (document.visibilityState === 'visible' && carnetCfg()) { ghLast = Date.now(); ghSync(false); } }, 180000);

$('inRestore').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try {
    const obj = JSON.parse(await f.text(), (k, v) => v && v.__ta && TA[v.__ta] ? TA[v.__ta].from(v.d, x => x === null ? NaN : x) : v);
    if (obj.app !== 'cartoplaine') throw new Error('fichier non reconnu');
    for (const s of Object.keys(obj.data)) for (const r of obj.data[s]) await DB.put(s, r);
    S.field = null; await loadFields(); refreshAll(); flash('Sauvegarde restaurée.');
  } catch (err) { flash('Restauration impossible : ' + err.message, 8000); }
};

// ---------- Satellites ----------
const SRC = {
  S2: { label: 'Sentinel-2', search: 'https://earth-search.aws.element84.com/v1/search', collection: 'sentinel-2-l2a', red: 'red', nir: 'nir', qa: 'scl', scale: 1e-4, offset: 0,
    // 4 végétation, 5 sol nu, 6 eau ; 2 (zone sombre) et 7 (non classé), fréquents l'hiver sous soleil bas,
    // ne sont gardés que si la végétation est franche (voir maybe)
    valid: v => v === 4 || v === 5 || v === 6, maybe: v => v === 2 || v === 7, sat: it => (it.properties.platform || '').includes('2b') ? 'S2B' : (it.properties.platform || '').includes('2c') ? 'S2C' : 'S2A' },
  L: { label: 'Landsat', search: 'https://planetarycomputer.microsoft.com/api/stac/v1/search', collection: 'landsat-c2-l2', red: 'red', nir: 'nir08', qa: 'qa_pixel', scale: 2.75e-5, offset: -0.2,
    valid: v => v !== 0 && (v & 63) === 0, sat: it => (it.properties.platform || '').includes('9') ? 'L9' : 'L8', token: 'https://planetarycomputer.microsoft.com/api/sas/v1/token/landsat-c2-l2' }
};
const SAT_COLOR = { S2A: '#1f5f3a', S2B: '#1f5f3a', S2C: '#1f5f3a', L8: '#2b6cb0', L9: '#2b6cb0', MOY: '#e0a526' };
let pool = null; try { pool = new GeoTIFF.Pool(); } catch (e) { pool = null; }
let pcToken = null;

function initSatControls() {
  const y = new Date().getFullYear();
  $('satYear').innerHTML = Array.from({ length: y - 2012 }, (_, i) => y - i).map(v => `<option>${v}</option>`).join('');
  const mo = MOIS.map((m, i) => `<option value="${i + 1}">${m}</option>`).join('');
  $('mFrom').innerHTML = mo; $('mTo').innerHTML = mo; $('mFrom').value = '4'; $('mTo').value = '6';
}
$('satYear').onchange = async () => { await srvLoadYear(+$('satYear').value); renderSat(); };

async function stacSearch(src, bbox, year, maxCloud, range) {
  const body = { collections: [src.collection], bbox, datetime: range || `${year}-01-01T00:00:00Z/${year}-12-31T23:59:59Z`, limit: 200, query: { 'eo:cloud_cover': { lt: +maxCloud } } };
  if (src === SRC.L) body.query.platform = { in: ['landsat-8', 'landsat-9'] };
  let url = src.search, items = [], opts = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  for (let page = 0; page < 6 && url; page++) {
    const r = await fetch(url, opts);
    if (!r.ok) throw new Error(`${src.label} : recherche refusée (${r.status})`);
    const j = await r.json(); items = items.concat(j.features || []);
    const next = (j.links || []).find(l => l.rel === 'next');
    if (!next) break;
    url = next.href;
    opts = next.method === 'POST' || next.body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({}, body, next.body || {})) } : { method: 'GET' };
  }
  return items;
}
function footprintContains(item, bbox) {
  const g = item.geometry; if (!g) return true;
  const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
  const corners = [[bbox[0], bbox[1]], [bbox[2], bbox[1]], [bbox[2], bbox[3]], [bbox[0], bbox[3]]];
  return corners.every(c => polys.some(p => C.pointInPolygon(c[0], c[1], p)));
}
function epsgOf(item, asset) {
  const p = Object.assign({}, item.properties, asset);
  if (p['proj:epsg']) return +p['proj:epsg'];
  if (p['proj:code']) return +String(p['proj:code']).split(':').pop();
  return null;
}
function projDef(epsg) {
  if (epsg >= 32601 && epsg <= 32660) return `+proj=utm +zone=${epsg - 32600} +datum=WGS84 +units=m +no_defs`;
  if (epsg >= 32701 && epsg <= 32760) return `+proj=utm +zone=${epsg - 32700} +south +datum=WGS84 +units=m +no_defs`;
  throw new Error('projection non gérée EPSG:' + epsg);
}
async function readWindow(href, toXY, gArg) {
  const tiff = await GeoTIFF.fromUrl(href, { allowFullFile: false });
  const img = await tiff.getImage();
  const [ox, oy] = img.getOrigin(), [rx, ry] = img.getResolution(), W = img.getWidth(), H = img.getHeight();
  const g = gArg || S.g;
  const pts = [[g.west, g.north], [g.east, g.north], [g.east, g.south], [g.west, g.south]].map(c => toXY(c[0], c[1]));
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  let x0 = Math.floor((Math.min(...xs) - ox) / rx) - 1, x1 = Math.ceil((Math.max(...xs) - ox) / rx) + 1;
  let y0 = Math.floor((Math.max(...ys) - oy) / ry) - 1, y1 = Math.ceil((Math.min(...ys) - oy) / ry) + 1;
  x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(W, x1); y1 = Math.min(H, y1);
  if (x1 <= x0 || y1 <= y0) return null;
  const ras = await img.readRasters({ window: [x0, y0, x1, y1], samples: [0], pool });
  return { data: ras[0], info: { ox: ox + x0 * rx, oy: oy + y0 * ry, rx, ry, w: x1 - x0, h: y1 - y0 } };
}
// Décalage radiométrique Sentinel-2 (BOA_ADD_OFFSET = −1000, soit −0,1 en réflectance) depuis la version 04.00 de traitement.
// Earth Search indique « earthsearch:boa_offset_applied: true » quand ses fichiers sont déjà corrigés : il ne faut alors
// PAS réappliquer l'offset −0,1 encore annoncé dans raster:bands (sinon réflectances négatives et NDVI > 1).
function s2Offset(item, asset) {
  const p = item.properties || {};
  if (p['earthsearch:boa_offset_applied'] === true) return 0;
  const b = ((asset && asset['raster:bands']) || [])[0];
  if (b && b.offset !== undefined) return b.offset;
  return +(p['s2:processing_baseline'] || 0) >= 4 ? -0.1 : 0;
}
async function processItem(item, srcKey) {
  const src = SRC[srcKey];
  const sign = h => srcKey === 'L' && pcToken ? h + (h.includes('?') ? '&' : '?') + pcToken : h;
  const A = item.assets, aR = A[src.red], aN = A[src.nir], aQ = A[src.qa];
  if (!aR || !aN || !aQ) throw new Error('bandes manquantes');
  const epsg = epsgOf(item, aR); if (!epsg) throw new Error('projection inconnue');
  const P = proj4('EPSG:4326', projDef(epsg));
  const toXY = (lon, lat) => P.forward([lon, lat]);
  const [r, n, q] = await Promise.all([aR, aN, aQ].map(a => readWindow(sign(a.href), toXY)));
  if (!r || !n || !q) return null;
  const band = a => { const b = (a['raster:bands'] || [])[0] || {}; return { s: b.scale ?? src.scale, o: b.offset ?? src.offset }; };
  let br = band(aR), bn = band(aN);
  if (srcKey === 'S2') { const o = s2Offset(item, aR); br.o = bn.o = o; }
  const g = S.g, m = S.mask;
  const gr = C.sampleToGrid(r.data, r.info, g, m, toXY, 0), gn = C.sampleToGrid(n.data, n.info, g, m, toXY, 0), gq = C.sampleToGrid(q.data, q.info, g, m, toXY);
  const nd = new Float32Array(gr.length).fill(NaN);
  let inField = 0, ok = 0, sum = 0;
  for (let k = 0; k < nd.length; k++) {
    if (!m[k]) continue; inField++;
    const q = gq[k], sure = src.valid(q), maybe = !sure && src.maybe && src.maybe(q);
    if (!sure && !maybe) continue;
    const R = gr[k] * br.s + br.o, N = gn[k] * bn.s + bn.o;
    if (!(R + N > 0)) continue;
    const v = (N - R) / (N + R);
    if (v < -1 || v > 1) continue;
    if (maybe && !(v > 0.35 && R < 0.1 && N > 0.15)) continue;
    nd[k] = v; ok++; sum += v;
  }
  return { v: 3, key: S.field.id + '|' + item.id, fieldId: S.field.id, id: item.id, sat: src.sat(item), src: srcKey, date: item.properties.datetime, cloud: item.properties['eo:cloud_cover'], valid: inField ? ok / inField : 0, mean: ok ? sum / ok : NaN, grid: nd };
}
$('btnSat').onclick = async () => {
  if (!S.field) return;
  const btn = $('btnSat'); btn.disabled = true;
  const yv = +$('satYear').value, maxCloud = $('satCloud').value, b = C.bboxOf(S.field.rings);
  const srcs = [$('srcS2').checked && 'S2', $('srcL').checked && 'L'].filter(Boolean);
  const errors = [];
  try {
    let todo = [];
    for (const sk of srcs) {
      status(`Recherche des images ${SRC[sk].label} ${yv}…`);
      try {
        if (sk === 'L' && !pcToken) { const t = await fetch(SRC.L.token); if (!t.ok) throw new Error('jeton Planetary Computer refusé'); pcToken = (await t.json()).token; }
        const items = (await stacSearch(SRC[sk], b, yv, maxCloud)).filter(it => footprintContains(it, b));
        const best = new Map();
        for (const it of items) { const k = sk + (it.properties.platform || '') + it.properties.datetime.slice(0, 10); if (!best.has(k) || it.properties['eo:cloud_cover'] < best.get(k).properties['eo:cloud_cover']) best.set(k, it); }
        todo = todo.concat([...best.values()].map(it => ({ it, sk })));
      } catch (err) { errors.push(`${SRC[sk].label} : ${err.message}`); }
    }
    const have = new Set(S.scenes.map(s => s.id));
    todo = todo.filter(t => !have.has(t.it.id)).sort((a, c) => a.it.properties.datetime.localeCompare(c.it.properties.datetime));
    let done = 0, fails = 0;
    const worker = async () => {
      while (todo.length) {
        const t = todo.shift();
        try {
          const sc = await processItem(t.it, t.sk);
          if (sc) { await DB.put('scenes', sc); S.scenes.push(sc); }
        } catch (err) { fails++; console.warn(t.it.id, err); if (fails === 1) errors.push(err.message); }
        done++; status(`Calcul du NDVI… ${done} image(s), ${todo.length} restante(s)`, done / (done + todo.length));
        if (done % 4 === 0) renderSat();
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    S.scenes.sort((a, c) => a.date.localeCompare(c.date));
    status('');
    flash(`${done - fails} image(s) ajoutée(s)${fails ? `, ${fails} en échec` : ''}.${errors.length ? ' ' + errors.join(' · ') : ''}`, errors.length ? 10000 : 4000);
  } catch (err) { status(''); flash('Erreur : ' + err.message, 10000); }
  btn.disabled = false; renderSat(); renderFieldInfo();
};
function sceneLabel(s) { return s.sat === 'MOY' ? `NDVI moyen ${s.label}` : `NDVI ${s.sat} ${frDate(s.date)}`; }
function showScene(s) {
  S.shown = { kind: 'scene', id: s.key };
  showGrid(s.grid, C.ndviColor, { title: sceneLabel(s) + (s.sat === 'MOY' ? '' : ` · ${Math.round(s.valid * 100)} % visible`), fn: C.ndviColor, min: 0, max: 1 });
  renderSat();
}
function renderSat() {
  const has = !!S.field;
  $('satNoField').hidden = has; $('satBody').hidden = !has;
  if (!has) return;
  const y = $('satYear').value;
  const sc = S.scenes.filter(s => s.sat !== 'MOY' && s.date.startsWith(y));
  drawChart(sc, y);
  const means = S.scenes.filter(s => s.sat === 'MOY');
  const clear = sc.filter(s => s.valid >= 0.8).reverse();
  $('sceneList').innerHTML = means.concat(clear).map(s => `<div class="item ${S.shown && S.shown.id === s.key ? 'on' : ''}" data-key="${esc(s.key)}"><span class="sw" style="background:${SAT_COLOR[s.sat] || '#888'}"></span><div class="grow"><b>${esc(sceneLabel(s))}</b><small>NDVI moyen ${fmt(s.mean, 2)}${s.sat === 'MOY' ? ` · ${s.n} images` : ` · ${Math.round(s.valid * 100)} % visible`}</small></div>${s.sat === 'MOY' ? '<button class="btn small danger" data-act="del">✕</button>' : ''}</div>`).join('')
    || '<div class="empty">Aucune image claire pour cette année. Lancez la récupération.</div>';
}
$('sceneList').onclick = async e => {
  const it = e.target.closest('.item'); if (!it) return;
  const s = S.scenes.find(x => x.key === it.dataset.key); if (!s) return;
  if (e.target.dataset.act === 'del') { await DB.del('scenes', s.key); S.scenes = S.scenes.filter(x => x !== s); if (S.shown && S.shown.id === s.key) hideGrid(); renderSat(); return; }
  showScene(s);
};
function drawChart(sc, year) {
  const box = $('ndviChart'), svg = box.querySelector('svg');
  const W = box.clientWidth || 360, H = box.clientHeight || 190, l = 30, r = 8, t = 10, b = 22;
  const t0 = Date.parse(`${year}-01-01`), t1 = Date.parse(`${+year + 1}-01-01`);
  const X = d => l + (Date.parse(d) - t0) / (t1 - t0) * (W - l - r), Y = v => t + (1 - Math.max(0, Math.min(1, v))) * (H - t - b);
  let h = '';
  for (const v of [0, 0.25, 0.5, 0.75, 1]) h += `<line x1="${l}" x2="${W - r}" y1="${Y(v)}" y2="${Y(v)}" stroke="currentColor" opacity=".12"/><text x="${l - 4}" y="${Y(v) + 4}" font-size="10" text-anchor="end" fill="currentColor" opacity=".6">${v}</text>`;
  for (let m = 0; m < 12; m += (W < 420 ? 2 : 1)) { const x = X(`${year}-${String(m + 1).padStart(2, '0')}-01`); h += `<text x="${x + 2}" y="${H - 6}" font-size="10" fill="currentColor" opacity=".6">${MOIS[m].slice(0, 3)}</text>`; }
  const good = sc.filter(s => s.valid >= 0.5 && Number.isFinite(s.mean));
  if (good.length > 1) h += `<polyline fill="none" stroke="#1f5f3a" stroke-width="1.5" opacity=".7" points="${good.map(s => `${X(s.date)},${Y(s.mean)}`).join(' ')}"/>`;
  for (const s of sc) {
    if (!Number.isFinite(s.mean)) continue;
    const okv = s.valid >= 0.5, col = SAT_COLOR[s.sat] || '#888', on = S.shown && S.shown.id === s.key;
    h += `<circle data-key="${esc(s.key)}" cx="${X(s.date)}" cy="${Y(s.mean)}" r="${on ? 6 : 4.5}" fill="${okv ? col : 'none'}" stroke="${okv ? '#fff' : '#999'}" stroke-width="${on ? 2 : 1}" style="cursor:pointer"><title>${esc(sceneLabel(s))} · ${fmt(s.mean, 2)} · ${Math.round(s.valid * 100)} % visible</title></circle>`;
  }
  if (!sc.length) h += `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" font-size="13" fill="currentColor" opacity=".55">Pas encore d'images pour ${esc(year)}</text>`;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.innerHTML = h;
}
$('ndviChart').onclick = e => { const k = e.target.dataset && e.target.dataset.key; const s = k && S.scenes.find(x => x.key === k); if (s) showScene(s); };
new ResizeObserver(() => S.field && renderSat()).observe($('ndviChart'));
$('btnMean').onclick = async () => {
  if (!S.field) return;
  const y = $('satYear').value, a = +$('mFrom').value, b = +$('mTo').value;
  const sel = S.scenes.filter(s => s.sat !== 'MOY' && s.date.startsWith(y) && s.valid >= 0.9).filter(s => { const m = +s.date.slice(5, 7); return a <= b ? m >= a && m <= b : m >= a || m <= b; });
  if (!sel.length) { flash('Aucune image claire sur cette période. Récupérez les images de l\'année ou élargissez la période.', 7000); return; }
  const n = S.g.nx * S.g.ny, sum = new Float64Array(n), cnt = new Uint16Array(n);
  for (const s of sel) for (let k = 0; k < n; k++) if (Number.isFinite(s.grid[k])) { sum[k] += s.grid[k]; cnt[k]++; }
  const grid = new Float32Array(n).fill(NaN); for (let k = 0; k < n; k++) if (cnt[k]) grid[k] = sum[k] / cnt[k];
  const label = `${MOIS[a - 1].slice(0, 4)}.–${MOIS[b - 1].slice(0, 4)}. ${y}`;
  const sc = { key: `${S.field.id}|moy-${y}-${a}-${b}`, fieldId: S.field.id, id: `moy-${y}-${a}-${b}`, sat: 'MOY', label, n: sel.length, date: `${y}-${String(b).padStart(2, '0')}-28T00:00:00Z`, valid: 1, mean: C.describe(grid).mean, grid };
  await DB.put('scenes', sc);
  S.scenes = S.scenes.filter(s => s.key !== sc.key).concat(sc).sort((p, q) => p.date.localeCompare(q.date));
  showScene(sc);
};


// ---------- Biomasse et azote absorbé (entrée et sortie d'hiver) ----------
const STAGE = { EH: "entrée d'hiver", SH: "sortie d'hiver", FM: 'fin montaison', CV: 'couvert' };
// stades proposés selon la culture ; « fin montaison » = conseil d'azote du dernier apport des blés (vers dernière feuille étalée − 10 jours)
const stagesFor = crop => BCROP[crop] && BCROP[crop].cover ? ['CV'] : BCROP[crop] && BCROP[crop].fm ? ['EH', 'SH', 'FM'] : ['EH', 'SH'];
// fin montaison : le LAI suit le mieux les cartes Farmstar 2025 (à la parcelle comme à l'intérieur des parcelles)
const defaultIndex = stage => 'lai';
const idxOf = b => b.stage === 'FM' ? 'lai' : (b[b.index || 'lai'] ? (b.index || 'lai') : 'lai');
// modulation intra-parcellaire fin montaison, calée sur les cartes Farmstar 2025 (15 parcelles bien superposées,
// 13 000 pixels de 10 m) : dose = dose moyenne − 56 × (LAI du pixel / LAI moyen − 1), R² intra-parcelle 0,55 ;
// sol nu ou culture absente (NDVI < 0,35) : 0, comme sur les cartes Farmstar
const FM_BETA = -56, FM_NDVI0 = 0.35;
// Azote absorbé : colza en vert = MV × 50 (EH) ou × 65 (SH), référentiel GREN Nouvelle-Aquitaine annexe 2.4 ;
// matière sèche = MS × teneur critique (Justes 1994 pour les céréales, Colnenne 1998 pour le colza) ;
// céréales sans pesée : Pi selon le nombre de talles (GREN NA annexe 2.1.b, tableau 4, source Arvalis) ;
// cultures de printemps : Pi = 0, le bilan s'ouvre au 1er février (GREN NA annexe 2.2.a).
const BCROP = {
  colza: { label: 'Colza', curve: 'colza', units: ['mv', 'ms', 'n'] },
  ble: { label: 'Blé tendre', curve: 'ble', units: ['ms', 'n'], cereal: true, fm: true },
  bledur: { label: 'Blé dur', curve: 'ble', units: ['ms', 'n'], cereal: true, fm: true },
  orge: { label: "Orge d'hiver", curve: 'ble', units: ['ms', 'n'], cereal: true },
  triticale: { label: 'Triticale', curve: 'ble', units: ['ms', 'n'], cereal: true },
  seigle: { label: 'Seigle', curve: 'ble', units: ['ms', 'n'], cereal: true },
  avoine: { label: "Avoine d'hiver", curve: 'ble', units: ['ms', 'n'], cereal: true },
  couvert: { label: 'Couvert (interculture)', units: ['ms'], cover: true },
  mais: { label: 'Maïs', spring: true }, tournesol: { label: 'Tournesol', spring: true }, printemps: { label: 'Autre culture de printemps', spring: true }
};
const BUNIT = {
  mv: { label: 'Biomasse verte (kg/m²)', short: 'kg/m² vert', max: 20, d: 2, hint: 'Pesées de colza vert au m² (comme pour la réglette azote).' },
  ms: { label: 'Matière sèche (kg MS/m²)', short: 'kg MS/m²', max: 5, d: 3, hint: 'Plantes coupées au ras du sol sur une surface connue, séchées à l\'étuve puis pesées (0,05 kg MS/m² = 0,5 t MS/ha).' },
  n: { label: 'Azote absorbé analysé (kg N/ha)', short: 'kg N/ha', max: 400, d: 0, hint: 'Azote total des parties aériennes mesuré par un laboratoire ou un outil de pilotage.' },
  dose: { label: 'Dose fin montaison conseillée (kg N/ha)', short: 'kg N/ha', max: 200, d: 0, hint: 'Dose du dernier apport conseillée par un outil de pilotage (Farmstar…), avec la variété de chaque parcelle.' }
};
const TALLES_PI = [10, 15, 20, 25, 30, 35, 40];
function nOf(crop, unit, stage, v) {
  if (!Number.isFinite(v) || v < 0 || unit === 'dose') return NaN;
  if (unit === 'n') return v;
  if (unit === 'mv') return v * (stage === 'EH' ? 50 : 65);
  return C.nFromDM((BCROP[crop] || {}).curve || 'ble', v);
}
function nMethod(crop, unit, stage) {
  if (unit === 'n') return 'valeur analysée';
  if (unit === 'mv') return `biomasse verte × ${stage === 'EH' ? 50 : 65} (référentiel GREN, annexe 2.4)`;
  return crop === 'colza' ? 'matière sèche × teneur critique du colza (Colnenne et al. 1998)' : 'matière sèche × teneur critique du blé (Justes et al. 1994), à nutrition non limitante';
}
const sCrop = s => s.crop || 'colza', sUnit = s => s.unit || 'mv';
function bioCrop() { return $('bioCrop').value; }
function bioUnit() { return $('bioUnit').value; }
const S2B = ['green', 'red', 'rededge1', 'rededge2', 'rededge3', 'nir08', 'swir16', 'swir22', 'nir', 'scl'];
const IDX = { lai: { label: 'LAI (ESA)', d: 2 }, cire: { label: 'CI red-edge', d: 2 }, ndre: { label: 'NDRE', d: 3 }, ndvi: { label: 'NDVI', d: 3 } };
S.bio = []; S.samples = []; S.sampling = false;
function bioCamp() { return +$('bioCamp').value; }
// stade affiché ; s'il n'est pas valable pour la culture (couvert…), le premier stade de la culture
function bioStage() { const v = $('bioStage').value, st = stagesFor(bioCrop()); return st.includes(v) ? v : st[0]; }
// fin montaison : Farmstar prend l'image juste avant la dernière feuille étalée ; date DFE par campagne (20 avril par défaut)
// DFE par parcelle : saisie (synchronisée), sinon celle des références Farmstar de la parcelle, sinon le 20 avril.
// Farmstar fait son diagnostic environ 3 semaines avant la DFE (2026 : 14 à 29 jours, médiane 21).
const FM_LEAD = 21;
S.dfe = {};
async function loadDfe() { try { const m = await DB.get('meta', 'dfe'); S.dfe = (m && m.map) || {}; } catch (e) { S.dfe = {}; } }
function dfeSrc(camp, fid) {
  fid = fid || (S.field && S.field.id);
  if (fid && S.dfe[camp + '|' + fid]) return { d: S.dfe[camp + '|' + fid], src: 'saisie' };
  const r = (S.refs || []).find(x => x.fieldId === fid && x.camp === camp && x.stage === 'FM' && x.dfe);
  if (r) return { d: r.dfe, src: 'Farmstar' };
  try { const v = localStorage.getItem('cp-dfe-' + camp); if (/^\d{4}-\d{2}-\d{2}$/.test(v || '')) return { d: v, src: 'défaut' }; } catch (e) {}
  return { d: `${camp}-04-20`, src: 'défaut' };
}
function dfeOf(camp, fid) { return dfeSrc(camp, fid).d; }
const addDays = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
// couvert : n'importe quand pendant l'interculture (mi-juillet → mi-avril), image dégagée la plus récente
function bioWindow(camp, stage) { if (stage === 'CV') { const t = new Date().toISOString().slice(0, 10), e = `${camp}-04-15`; return [`${camp - 1}-07-15`, t < e ? t : e]; } return stage === 'EH' ? [`${camp - 1}-11-10`, `${camp - 1}-12-20`] : stage === 'FM' ? [addDays(dfeOf(camp), -35), addDays(dfeOf(camp), 3)] : [`${camp}-01-15`, `${camp}-03-05`]; }
function initBio() {
  $('bioCrop').innerHTML = Object.entries(BCROP).map(([k, c]) => `<option value="${k}">${c.label}</option>`).join('');
  try { const c = localStorage.getItem('cp-biocrop'); if (BCROP[c]) $('bioCrop').value = c; } catch (e) {}
  setBioUnits();
  const now = new Date(), c0 = now.getMonth() >= 7 ? now.getFullYear() + 1 : now.getFullYear();
  $('bioCamp').innerHTML = Array.from({ length: c0 - 2017 }, (_, i) => c0 - i).map(c => `<option value="${c}">${c - 1}–${c}</option>`).join('');
  const st0 = now.getMonth() >= 7 ? 'EH' : 'SH';
  if (stagesFor(bioCrop()).includes(st0)) $('bioStage').value = st0;
  setBioWindow();
}
function setBioStages() {
  const st = stagesFor(bioCrop()), cur = $('bioStage').value;
  const html = st.map(k => `<option value="${k}">${STAGE[k][0].toUpperCase() + STAGE[k].slice(1)}</option>`).join('');
  if ($('bioStage').innerHTML !== html) { $('bioStage').innerHTML = html; $('bioStage').value = st.includes(cur) ? cur : st[0]; if (!st.includes(cur)) setBioWindow(); }
}
function setBioUnits(pref) {
  setBioStages();
  // unité par défaut de la culture : celle choisie à la main pour cette culture, sinon celle qui a un calage, sinon la première (matière verte pour le colza)
  const crop = bioCrop(), c = BCROP[crop], units = bioStage() === 'FM' ? ['dose'] : (c.units || ['n']);
  let pick = null; try { pick = JSON.parse(localStorage.getItem('cp-unit') || '{}')[crop]; } catch (e) {}
  const calU = units.find(u => { try { return bioCal(bioCamp(), bioStage(), bioStage() === 'FM' ? 'lai' : $('bioIdx').value || defaultIndex(bioStage()), crop, u); } catch (e) { return false; } });
  const cur = [pref, pick, calU, units[0]].find(u => u && units.includes(u));
  $('bioUnit').innerHTML = units.map(u => `<option value="${u}">${BUNIT[u].label}</option>`).join('');
  $('bioUnit').value = cur;
}
$('bioCrop').onchange = async () => {
  try { localStorage.setItem('cp-biocrop', bioCrop()); } catch (e) {}
  setBioUnits();
  const b = curBio(); if (b) { b.crop = bioCrop(); await DB.put('bio', b); await refreshBioAll(); }
  renderBio(); showBio(); renderZones();
};
$('bioUnit').onchange = () => { try { const m = JSON.parse(localStorage.getItem('cp-unit') || '{}'); m[bioCrop()] = $('bioUnit').value; localStorage.setItem('cp-unit', JSON.stringify(m)); } catch (e) {} renderBio(); showBio(); };
$('bioTalles').onchange = async () => {
  if (!S.field) return;
  try { await DB.put('meta', { k: `talles|${S.field.id}|${bioCamp()}|${bioStage()}`, v: $('bioTalles').value }); } catch (e) {}
  renderBio();
};
$('bioDfe').onchange = async () => { if (!S.field) return; const v = $('bioDfe').value, k = bioCamp() + '|' + S.field.id; if (v) S.dfe[k] = v; else delete S.dfe[k]; await DB.put('meta', { k: 'dfe', map: S.dfe }); setBioWindow(); renderBio(); };
function setBioWindow() { const ds = dfeSrc(bioCamp()); $('bioDfe').value = ds.d; if ($('bioDfeSrc')) $('bioDfeSrc').textContent = ds.src === 'Farmstar' ? '(date Arvalis du conseil Farmstar)' : ds.src === 'saisie' ? '(saisie pour cette parcelle)' : '(par défaut : 20 avril)'; const [a, b] = bioWindow(bioCamp(), bioStage()); $('bioFrom').value = a; $('bioTo').value = b; }
$('bioCamp').onchange = () => { ndoseState = null; setBioWindow(); renderBio(); showBio(); };
$('bioStage').onchange = () => { setBioWindow(); setBioUnits(); renderBio(); showBio(); };
// variété de la parcelle (blé fin montaison) : gardée avec la biomasse calculée
$('bioDoseMoy').onchange = async () => {
  const b = curBio(); if (!b) return flash("Calculez d'abord l'image de la parcelle.");
  const v = parseFloat(String($('bioDoseMoy').value).replace(',', '.'));
  b.doseMoy = Number.isFinite(v) ? Math.max(0, Math.min(150, v)) : undefined; await DB.put('bio', b); await refreshBioAll();
  renderBio(); showBio();
};
$('bioVar').onchange = async () => {
  const b = curBio(), v = $('bioVar').value.trim().toUpperCase(); $('bioVar').value = v;
  if (b) { b.variety = v; await DB.put('bio', b); await refreshBioAll(); }
  renderBio(); showBio();
};
$('bioIdx').onchange = async () => { const b = curBio(); if (b) { b.index = $('bioIdx').value; await DB.put('bio', b); } renderBio(); showBio(); };
async function loadRefs() { try { const m = await DB.get('meta', 'refs'); S.refs = m ? m.list : []; } catch (e) { S.refs = []; } }
async function saveRefs() { await logListDel('refs', S.refs); await DB.put('meta', { k: 'refs', list: S.refs }); }
async function loadSamples() { try { const m = await DB.get('meta', 'samples'); S.samples = m ? m.list : []; } catch (e) { S.samples = []; } }
async function saveSamples() { await logListDel('samples', S.samples); await DB.put('meta', { k: 'samples', list: S.samples }); }
const curBio = () => S.field && (S.bio || []).find(b => b.camp === bioCamp() && b.stage === bioStage());

// Lit les 10 bandes d'une image Sentinel-2 et calcule LAI, NDRE et NDVI sur la grille de la parcelle
async function processBio(item, gArg, mArg) {
  const A = item.assets, miss = S2B.filter(k => !A[k]);
  if (miss.length) throw new Error('bandes manquantes : ' + miss.join(', '));
  const epsg = epsgOf(item, A.red); if (!epsg) throw new Error('projection inconnue');
  const P = proj4('EPSG:4326', projDef(epsg)), toXY = (lon, lat) => P.forward([lon, lat]);
  const g = gArg || S.g, m = mArg || S.mask;
  const ras = await Promise.all(S2B.map(k => readWindow(A[k].href, toXY, g)));
  if (ras.some(r => !r)) return null;
  const grids = ras.map((r, i) => C.sampleToGrid(r.data, r.info, g, m, toXY, S2B[i] === 'scl' ? undefined : 0));
  const sc = S2B.map(k => { const b = (A[k]['raster:bands'] || [])[0] || {}; return { s: b.scale ?? 1e-4, o: k === 'scl' ? 0 : s2Offset(item, A[k]) }; });
  const pr = item.properties;
  const sunZen = Number.isFinite(pr['view:sun_elevation']) ? 90 - pr['view:sun_elevation'] : 65;
  const sunAz = Number.isFinite(pr['view:sun_azimuth']) ? pr['view:sun_azimuth'] : 165;
  const viewZen = Number.isFinite(pr['view:incidence_angle']) ? pr['view:incidence_angle'] : Number.isFinite(pr['view:off_nadir']) ? pr['view:off_nadir'] : 5;
  const viewAz = Number.isFinite(pr['view:azimuth']) ? pr['view:azimuth'] : 105;
  const n = g.nx * g.ny, ccc = new Float32Array(n).fill(NaN), lai = new Float32Array(n).fill(NaN), ndre = new Float32Array(n).fill(NaN), ndvi = new Float32Array(n).fill(NaN), cire = new Float32Array(n).fill(NaN);
  let inF = 0, ok = 0;
  for (let k = 0; k < n; k++) {
    if (!m[k]) continue; inF++;
    const q = grids[9][k]; if (!(q === 4 || q === 5 || q === 7 || q === 2)) continue;
    const r = i => grids[i][k] * sc[i].s + sc[i].o;
    const b = [r(0), r(1), r(2), r(3), r(4), r(5), r(6), r(7)];
    if (b.some(v => !Number.isFinite(v))) continue;
    const b08 = r(8);
    // classe 7 (« non classé », fréquente l'hiver) : gardée seulement si la végétation est franche (les nuages ont un NDVI bas)
    if ((q === 7 || q === 2) && !((b08 - b[1]) / (b08 + b[1]) > 0.35 && b[1] < 0.1 && b08 > 0.15 && b[0] < 0.15)) continue;
    ndvi[k] = (b08 - b[1]) / (b08 + b[1]);
    ndre[k] = (b[5] - b[2]) / (b[5] + b[2]);
    // indice de chlorophylle red-edge (Gitelson) : B8A / B5 − 1, suit la teneur en chlorophylle du couvert
    if (b[2] > 0.005) cire[k] = b[5] / b[2] - 1;
    lai[k] = Math.max(0, C.laiS2(b, viewZen, sunZen, sunAz, viewAz));
    ccc[k] = Math.max(0, C.cccS2(b, viewZen, sunZen, sunAz, viewAz));
    ok++;
  }
  return { valid: inF ? ok / inF : 0, lai, ndre, ndvi, cire, ccc };
}
$('btnBio').onclick = async () => {
  if (!S.field) return;
  const btn = $('btnBio'); btn.disabled = true;
  try {
    if (!$('bioFrom').value || !$('bioTo').value || $('bioFrom').value > $('bioTo').value) setBioWindow();
    const b = C.bboxOf(S.field.rings), from = $('bioFrom').value, to = $('bioTo').value;
    status(`Recherche des images Sentinel-2 du ${frDate(from)} au ${frDate(to)}…`);
    const items = (await stacSearch(SRC.S2, b, null, 100, `${from}T00:00:00Z/${to}T23:59:59Z`)).filter(it => footprintContains(it, b));
    const best = new Map();
    for (const it of items) { const k = it.properties.datetime.slice(0, 10); if (!best.has(k) || it.properties['eo:cloud_cover'] < best.get(k).properties['eo:cloud_cover']) best.set(k, it); }
    const cand = [...best.values()].sort((p, q) => p.properties.datetime.localeCompare(q.properties.datetime));
    if (!cand.length) throw new Error('aucune image sur cette période');
    // visibilité de la parcelle sur chaque date (NDVI rapide, gardé dans l'historique)
    let i = 0; const res = [];
    // couvert : on part de l'image la plus récente et on s'arrête à la première bien dégagée (sinon des dizaines de dates)
    if (bioStage() === 'CV') cand.reverse();
    for (const it of cand) {
      if (bioStage() === 'CV' && res.some(r => r.valid >= 0.9)) break;
      i++; status(`Nuages sur la parcelle… ${i}/${cand.length}`, i / cand.length);
      let sc = S.scenes.find(s => s.id === it.id && s.v === 3);
      if (!sc) { try { sc = await processItem(it, 'S2'); if (sc) { await DB.put('scenes', sc); S.scenes = S.scenes.filter(x => x.key !== sc.key).concat(sc); } } catch (e) { console.warn(e); } }
      if (sc) res.push({ it, valid: sc.valid, ndvi: sc.mean });
    }
    S.scenes.sort((p, q) => p.date.localeCompare(q.date));
    S.bioCand = { key: `${bioCamp()}|${bioStage()}`, list: res };
    // meilleure image : la plus récente avec au moins 90 % de la parcelle visible, sinon la plus dégagée ;
    // les images voilées (brume, nuage fin non détecté) se trahissent par un NDVI bien plus bas que celui des autres dates
    const top = Math.max(0, ...res.filter(r => r.valid >= 0.3 && Number.isFinite(r.ndvi)).map(r => r.ndvi));
    const notVeiled = r => !(top > 0.5 && Number.isFinite(r.ndvi) && r.ndvi < 0.7 * top);
    const clear = res.filter(r => r.valid >= 0.9 && notVeiled(r));
    let pick = clear.length ? clear[clear.length - 1] : res.filter(notVeiled).sort((p, q) => q.valid - p.valid)[0];
    if (bioStage() === 'FM') {
      // dernière image dégagée avant la DFE ; à défaut, la première après
      // comme Farmstar : l'image dégagée la plus proche de DFE − 3 semaines (entre DFE − 32 j et DFE − 8 j)
      const dfe = dfeOf(bioCamp()), d = r => r.it.properties.datetime.slice(0, 10), ok = res.filter(r => r.valid >= 0.6 && notVeiled(r));
      const tgt = Date.parse(addDays(dfe, -FM_LEAD)), lo = addDays(dfe, -32), hi = addDays(dfe, -8), near = (p, q) => Math.abs(Date.parse(d(p)) - tgt) - Math.abs(Date.parse(d(q)) - tgt);
      const inW = L => L.filter(r => d(r) >= lo && d(r) <= hi).sort(near)[0];
      const before = ok.filter(r => d(r) <= dfe);
      pick = inW(clear) || inW(ok) || before[before.length - 1] || ok[0] || pick;
    }
    if (bioStage() === 'CV') { res.sort((p, q) => p.it.properties.datetime.localeCompare(q.it.properties.datetime)); const ok = res.filter(r => r.valid >= 0.9); pick = ok.length ? ok[ok.length - 1] : res.filter(r => r.valid >= 0.5).pop() || res.slice().sort((p, q) => q.valid - p.valid)[0]; }
    if (!pick || pick.valid < 0.3) throw new Error(`pas d'image assez dégagée sur la parcelle pendant cette période (${res.length} dates regardées, au mieux ${Math.round(Math.max(0, ...res.map(r => r.valid)) * 100)} % visible)`);
    await computeBio(pick.it);
  } catch (err) { status(''); flash('Biomasse : ' + err.message, 8000); }
  btn.disabled = false; renderBio(); renderSat();
};
async function computeBio(it) {
  status(`Calcul du LAI (10 bandes) — image du ${frDate(it.properties.datetime)}…`);
  const r = await processBio(it);
  if (!r) throw new Error('image hors de la parcelle');
  const rec = { key: `${S.field.id}|${bioCamp()}|${bioStage()}`, fieldId: S.field.id, camp: bioCamp(), stage: bioStage(), v: 3, sceneId: it.id, date: it.properties.datetime, valid: r.valid, index: (curBio() || {}).index || defaultIndex(bioStage()), crop: bioCrop(), variety: (curBio() || {}).variety || $('bioVar').value.trim().toUpperCase() || undefined, doseMoy: (curBio() || {}).doseMoy, fm: (curBio() || {}).fm, lai: r.lai, ndre: r.ndre, ndvi: r.ndvi, cire: r.cire, ccc: r.ccc };
  await DB.put('bio', rec);
  S.bio = (S.bio || []).filter(b => b.key !== rec.key).concat(rec);
  await refreshBioAll();
  status(''); renderBio(); showBio(); renderZones();
}

// ---------- Suivi de la biomasse : un point par image Sentinel-2 lisible de la campagne ----------
// meta `biosuivi|parcelle|campagne` : { pts: [{ d, id, v, lai, ccc, ndvi, l5, l95 }], skip: [id…], chk }
// pts = dates lisibles (≥ 90 % de la parcelle visible), skip = dates regardées mais trop couvertes (pas relues).
// Biomasse = m × LAI (t MS/ha par point de LAI, paramètre INN), azote absorbé = k × chlorophylle du couvert.
const TRK_VIS = 0.9;
const trkKey = (fid, camp) => `biosuivi|${fid}|${camp}`;
const trkWin = camp => { const t = new Date().toISOString().slice(0, 10), e = `${camp}-07-31`; return [`${camp - 1}-08-01`, t < e ? t : e]; };
// image voilée (brume, nuage fin non détecté) : NDVI bien plus bas que les images lisibles des 20 jours autour
function trkVeiled(p, pts) {
  const t = Date.parse(p.d), nb = pts.filter(q => q !== p && Math.abs(Date.parse(q.d) - t) <= 20 * 864e5 && Number.isFinite(q.ndvi));
  const top = Math.max(0, ...nb.map(q => q.ndvi));
  return top > 0.5 && Number.isFinite(p.ndvi) && p.ndvi < 0.7 * top;
}
S.trkBusy = false;
async function trackField(f, camp, quiet) {
  const k = trkKey(f.id, camp), rec = (await DB.get('meta', k)) || { k, pts: [], skip: [] };
  // anciens points sans NDRE / CI red-edge : relus (le calage du colza peut se faire sur ces indices)
  rec.pts = (rec.pts || []).filter(p => 'ndre' in p); rec.skip = rec.skip || [];
  const [from, to] = trkWin(camp); if (from > to) return { rec, added: 0 };
  const bb = C.bboxOf(f.rings);
  const items = (await stacSearch(SRC.S2, bb, null, 60, `${from}T00:00:00Z/${to}T23:59:59Z`)).filter(it => footprintContains(it, bb));
  const best = new Map();
  for (const it of items) { const d = it.properties.datetime.slice(0, 10); if (!best.has(d) || it.properties['eo:cloud_cover'] < best.get(d).properties['eo:cloud_cover']) best.set(d, it); }
  const seen = new Set([...rec.pts.map(p => p.id), ...rec.skip]);
  const todo = [...best.values()].filter(it => !seen.has(it.id)).sort((p, q) => p.properties.datetime.localeCompare(q.properties.datetime));
  const g = f.g, m = C.gridMask(f.g, f.rings);
  let added = 0, i = 0;
  for (const it of todo) {
    i++; if (!quiet) status(`Suivi biomasse ${f.name} : image ${i}/${todo.length}…`, i / todo.length);
    let r = null; try { r = await processBio(it, g, m); } catch (e) { console.warn(e); continue; }
    if (!r || r.valid < TRK_VIS) { rec.skip.push(it.id); continue; }
    const dl = C.describe(r.lai), dc = C.describe(r.ccc), dn = C.describe(r.ndvi), dr = C.describe(r.ndre), dg = C.describe(r.cire);
    rec.pts.push({ d: it.properties.datetime.slice(0, 10), id: it.id, v: Math.round(r.valid * 100) / 100, lai: dl.mean, l5: dl.p5, l95: dl.p95, ccc: dc.n ? dc.mean : null, ndvi: dn.mean, ndre: dr.n ? dr.mean : null, cire: dg.n ? dg.mean : null });
    added++;
    // enregistré au fil de l'eau : une coupure ne fait pas tout relire
    rec.pts.sort((p, q) => p.d.localeCompare(q.d)); rec.chk = new Date().toISOString(); rec._t = Date.now();
    await DB.put('meta', rec);
  }
  rec.chk = new Date().toISOString(); rec._t = Date.now();
  await DB.put('meta', rec);
  return { rec, added };
}
async function trkRun(all) {
  if (S.trkBusy || !S.fields.length) return;
  const camp = bioCamp(), list = all ? S.fields.slice() : S.field ? [S.field] : [];
  if (!list.length) return;
  S.trkBusy = true; $('btnTrk').disabled = $('btnTrkAll').disabled = true;
  let added = 0, err = 0, n = 0;
  try {
    for (const f of list) {
      n++; if (all) status(`Suivi biomasse : parcelle ${n}/${list.length} (${f.name})…`, n / list.length);
      try { added += (await trackField(f, camp, all)).added; } catch (e) { console.warn(e); err++; }
      try { localStorage.setItem('cp-trk-' + f.id + '-' + camp, String(Date.now())); } catch (e) {}
      if (S.field && S.field.id === f.id) await renderTrack();
    }
    flash(added ? `Suivi biomasse : ${added} nouvelle${added > 1 ? 's' : ''} image${added > 1 ? 's' : ''} lisible${added > 1 ? 's' : ''}${err ? ` (${err} parcelle(s) en erreur)` : ''}.` : err ? 'Suivi biomasse : recherche d\'images impossible pour l\'instant.' : 'Suivi biomasse : pas de nouvelle image lisible.', 6000);
  } finally { S.trkBusy = false; $('btnTrk').disabled = $('btnTrkAll').disabled = false; }
  renderTrack();
}
// ouverture de la parcelle dans l'onglet Biomasse : on cherche les nouvelles images au plus toutes les 3 heures
function trkAuto() {
  if (!S.field || S.trkBusy || !document.querySelector('#tab-biomasse.on')) return;
  let last = 0; try { last = +localStorage.getItem('cp-trk-' + S.field.id + '-' + bioCamp()) || 0; } catch (e) {}
  if (Date.now() - last < 3 * 3600e3) return;
  clearTimeout(trkAuto.t); trkAuto.t = setTimeout(() => trkRun(false), 800);
}
$('btnTrk').onclick = () => trkRun(false);
$('btnTrkAll').onclick = () => { if (confirm(`Chercher les images lisibles de la campagne ${bioCamp() - 1}–${bioCamp()} pour les ${S.fields.length} parcelles ? La première fois, ça peut prendre un moment (une dizaine d'images par parcelle).`)) trkRun(true); };
async function renderTrack() {
  const el = $('trkRes'); if (!el || !S.field) return;
  try { await renderTrack0(el); } catch (e) { console.error(e); el.innerHTML = `<div class="empty">Suivi de la biomasse : affichage impossible (${esc(e.message || String(e))}).</div>`; }
}
async function renderTrack0(el) {
  const fid = S.field.id, camp = bioCamp(), rec = await DB.get('meta', trkKey(fid, camp));
  if (!S.field || S.field.id !== fid || bioCamp() !== camp) return;
  const all = ((rec && rec.pts) || []).filter(p => p && p.d && Number.isFinite(p.lai)), pts = all.filter(p => !trkVeiled(p, all));
  if (!pts.length) { el.innerHTML = `<div class="empty">${rec ? `Pas encore d'image lisible sur cette parcelle pour ${camp - 1}–${camp}.` : 'Recherche des images de la campagne…'}</div>`; return; }
  const M = S.innPar.m, K = S.innPar.k, colza = bioCrop() === 'colza';
  // colza : biomasse verte en kg/m² comme la réglette azote ; calage sur vos pesées en kg/m² vert s'il existe (entrée
  // d'hiver jusqu'à fin décembre, sortie d'hiver ensuite), sinon matière sèche estimée par le LAI à 12 % de matière sèche ;
  // azote absorbé = biomasse verte × 50 (entrée d'hiver) ou × 65 (sortie d'hiver), référentiel GREN
  const cals = {}, calOf = st => st in cals ? cals[st] : (cals[st] = ['lai', 'ndvi', 'ndre', 'cire'].map(ix => { try { return bioCal(camp, st, ix, 'colza', 'mv'); } catch (e) { console.warn(e); return null; } }).find(c => c && Number.isFinite(c.a) && Number.isFinite(c.b)) || null);
  const val = p => {
    if (!colza) return { y: M * p.lai, qn: Number.isFinite(p.ccc) && p.ccc !== null ? K * p.ccc : NaN };
    const st = p.d.slice(5, 7) >= '08' ? 'EH' : 'SH', cal = calOf(st), x = cal && p[cal.index];
    const y = cal && Number.isFinite(x) && x !== null ? Math.max(0, cal.a + cal.b * x) : M * p.lai * 0.1 / 0.12;
    return { y, qn: nOf('colza', 'mv', st, y), cal: !!(cal && Number.isFinite(x)) };
  };
  const rows = pts.map((p, i) => { const v = val(p), prev = pts[i - 1], pv = prev && val(prev);
    const days = prev ? (Date.parse(p.d) - Date.parse(prev.d)) / 864e5 : 0, gr = prev && days > 0 ? (v.y - pv.y) / days * 1000 : NaN;
    return { p, ms: v.y, qn: v.qn, gr, cal: v.cal }; });
  const UY = colza ? 'kg/m² vert' : 't MS/ha', UG = colza ? 'g/m²/jour' : 'kg MS/ha/jour', DY = colza ? 2 : 1;
  // graphique : biomasse (trait plein, échelle gauche) et azote absorbé (pointillés, échelle droite)
  const W = 340, H = 170, L = 34, R = 34, T = 10, B = 24, t0 = Date.parse(pts[0].d), t1 = Math.max(t0 + 864e5, Date.parse(pts[pts.length - 1].d));
  const msMax = Math.max(colza ? 0.5 : 1, colza ? Math.ceil(Math.max(...rows.map(r => r.ms)) * 2) / 2 : Math.ceil(Math.max(...rows.map(r => r.ms)))), qnv = rows.map(r => r.qn).filter(Number.isFinite), qnMax = qnv.length ? Math.max(20, Math.ceil(Math.max(...qnv) / 20) * 20) : 0;
  const X = d => L + (Date.parse(d) - t0) / (t1 - t0) * (W - L - R), Y = (v, mx) => T + (1 - v / mx) * (H - T - B);
  const line = (sel, mx) => rows.filter(r => Number.isFinite(sel(r))).map((r, i) => `${i ? 'L' : 'M'}${X(r.p.d).toFixed(1)},${Y(sel(r), mx).toFixed(1)}`).join('');
  const months = []; for (let d = new Date(t0); d <= t1; d.setUTCMonth(d.getUTCMonth() + 1)) { const m1 = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)); if (m1 >= t0) months.push(m1); }
  const svg = `<svg viewBox="0 0 ${W} ${H}" style="width:100%;max-width:520px;height:auto;display:block;margin:6px 0" role="img" aria-label="Évolution de la biomasse">
    ${[0, 0.5, 1].map(f => `<line x1="${L}" x2="${W - R}" y1="${Y(f * msMax, msMax)}" y2="${Y(f * msMax, msMax)}" stroke="var(--line)" stroke-width="0.6"/><text x="${L - 4}" y="${Y(f * msMax, msMax) + 3}" font-size="9" text-anchor="end" fill="var(--mute)">${fmt(f * msMax, colza ? (f * msMax) % 1 ? 2 : 0 : f === 0.5 && msMax % 2 ? 1 : 0)}</text>${qnMax ? `<text x="${W - R + 4}" y="${Y(f * msMax, msMax) + 3}" font-size="9" fill="var(--mute)">${fmt(f * qnMax, 0)}</text>` : ''}`).join('')}
    ${months.map(m1 => `<text x="${X(m1.toISOString().slice(0, 10))}" y="${H - 8}" font-size="9" text-anchor="middle" fill="var(--mute)">${m1.toLocaleDateString('fr-FR', { month: 'short' }).replace('.', '')}</text>`).join('')}
    ${qnMax ? `<path d="${line(r => r.qn, qnMax)}" fill="none" stroke="var(--wheat)" stroke-width="1.6" stroke-dasharray="4 3"/>` : ''}
    <path d="${line(r => r.ms, msMax)}" fill="none" stroke="var(--green)" stroke-width="2"/>
    ${rows.map(r => `<circle cx="${X(r.p.d).toFixed(1)}" cy="${Y(r.ms, msMax).toFixed(1)}" r="3.2" fill="var(--green)"/>`).join('')}
    <text x="${L}" y="${T - 2}" font-size="9" fill="var(--green)">${UY}</text>${qnMax ? `<text x="${W - R}" y="${T - 2}" font-size="9" text-anchor="end" fill="var(--wheat)">kg N/ha</text>` : ''}
  </svg>`;
  const last = rows[rows.length - 1], nVeil = all.length - pts.length;
  el.innerHTML = `<div class="kpi"><div><b>${fmt(last.ms, DY)}</b><span>${UY} au ${frDate(last.p.d)}</span></div>${Number.isFinite(last.qn) ? `<div><b>${fmt(last.qn, 0)}</b><span>kg N/ha absorbés</span></div>` : ''}${Number.isFinite(last.gr) ? `<div><b>${last.gr >= 0 ? '+' : ''}${fmt(last.gr, 0)}</b><span>${UG} depuis l'image d'avant</span></div>` : ''}</div>
    ${svg}
    <div class="scroll"><table><thead><tr><th>Image</th><th>Visible</th><th>LAI</th><th>${UY}</th><th>kg N/ha</th><th>Croissance (${UG.replace('jour', 'j')})</th><th></th></tr></thead><tbody>${rows.slice().reverse().map(r => `<tr><td>${frDate(r.p.d)}</td><td>${Math.round(r.p.v * 100)} %</td><td>${fmt(r.p.lai, 2)}</td><td><b>${fmt(r.ms, DY)}</b></td><td>${fmt(r.qn, 0)}</td><td>${Number.isFinite(r.gr) ? (r.gr >= 0 ? '+' : '') + fmt(r.gr, 0) : '–'}</td><td><button class="linkbtn" data-trkmap="${esc(r.p.id)}">Carte</button></td></tr>`).join('')}</tbody></table></div>
    <p class="hint">${colza ? (rows.some(r => r.cal) ? `Biomasse verte calée sur vos pesées de colza (kg/m² vert)${rows.some(r => !r.cal) ? ', estimée par le LAI pour les dates sans calage' : ''} ; azote absorbé = kg/m² × 50 en entrée d'hiver, × 65 en sortie d'hiver (référentiel GREN).` : `Biomasse verte estimée sans pesée (${fmt(M, 1)} t MS/ha par point de LAI, 12 % de matière sèche) ; azote absorbé = kg/m² × 50 en entrée d'hiver, × 65 en sortie d'hiver (référentiel GREN). Vos pesées de colza en kg/m² vert (onglet Réglages) la rendent juste.`) : `Biomasse estimée à ${fmt(M, 1)} t MS/ha par point de LAI et azote à ${fmt(K, 2)} × chlorophylle du couvert (réglables dans « Paramètres INN » en fin montaison) : utile surtout pour comparer les dates et les parcelles entre elles.`}${nVeil ? ` ${nVeil} image${nVeil > 1 ? 's' : ''} voilée${nVeil > 1 ? 's' : ''} écartée${nVeil > 1 ? 's' : ''}.` : ''}</p>`;
}
// carte de biomasse d'une date du suivi (relue sur Sentinel-2, non gardée)
$('trkRes').addEventListener('click', async e => {
  const id = e.target.dataset && e.target.dataset.trkmap; if (!id || !S.field) return;
  const f = S.field;
  try {
    status('Lecture de l\'image…');
    const r = await fetch(`${SRC.S2.search.replace(/\/search$/, '')}/collections/${SRC.S2.collection}/items/${encodeURIComponent(id)}`);
    if (!r.ok) throw new Error('image introuvable');
    const it = await r.json(), res = await processBio(it, f.g, C.gridMask(f.g, f.rings));
    if (!res || S.field !== f) { status(''); return; }
    const M = S.innPar.m, G = new Float32Array(res.lai.length).fill(NaN), colza = bioCrop() === 'colza';
    const st = it.properties.datetime.slice(5, 7) >= '08' ? 'EH' : 'SH';
    const cal = colza ? ['lai', 'ndvi', 'ndre', 'cire'].map(ix => { try { return bioCal(bioCamp(), st, ix, 'colza', 'mv'); } catch (e) { return null; } }).find(c => c && Number.isFinite(c.a) && Number.isFinite(c.b)) : null;
    for (let k = 0; k < G.length; k++) {
      if (cal) { const x = res[cal.index] && res[cal.index][k]; if (Number.isFinite(x)) G[k] = Math.max(0, cal.a + cal.b * x); }
      else if (Number.isFinite(res.lai[k])) G[k] = colza ? M * res.lai[k] * 0.1 / 0.12 : M * res.lai[k];
    }
    const d = C.describe(G), hi = colza ? Math.max(0.5, Math.ceil(d.p95 * 2) / 2) : Math.max(1, Math.ceil(d.p95)), fn = x => C.relColor(x / hi);
    S.shown = { kind: 'bio' };
    showGrid(G, fn, { title: `Biomasse ${frDate(it.properties.datetime)} (${colza ? `kg/m² vert${cal ? '' : ', estimée'}` : 't MS/ha, estimée'})`, fn, min: 0, max: hi, d: colza ? 2 : 1 });
    status('');
  } catch (err) { flash('Carte du suivi : ' + err.message, 6000); }
});
// suppression de la biomasse affichée (parcelle, campagne, stade)
document.addEventListener('click', async e => {
  if (e.target.id !== 'btnBioDel') return;
  const b = curBio(); if (!b) return;
  if (!confirm(`Supprimer la biomasse ${STAGE[b.stage]} ${b.camp - 1}–${b.camp} de ${S.field.name} (image du ${frDate(b.date)}) ?`)) return;
  await DB.del('bio', b.key);
  S.bio = (S.bio || []).filter(x => x.key !== b.key); await refreshBioAll();
  renderBio(); showBio(); renderZones();
  flash('Biomasse supprimée. Vous pouvez la recalculer avec une autre image.');
});
document.addEventListener('click', e => { const t = e.target.closest('[data-open]'); if (t) { openTab(t.dataset.open); document.querySelector('.panel, main, .wrap')?.scrollTo?.({ top: 0 }); } });
for (const k of ['Crop', 'Camp', 'Stage']) $('rg' + k).onchange = e => { const a = $('bio' + k); a.value = e.target.value; a.dispatchEvent(new Event('change')); };
$('bioCandList').onclick = async e => {
  const it = e.target.closest('[data-item]'); if (!it || !S.bioCand) return;
  const c = S.bioCand.list.find(x => x.it.id === it.dataset.item); if (!c) return;
  try { await computeBio(c.it); } catch (err) { status(''); flash('Biomasse : ' + err.message, 8000); }
};
// pesées : toutes parcelles confondues pour une campagne et un stade → une seule relation de calage
function bioPairs(camp, stage, index, crop, unit) {
  const out = [];
  for (const s of S.samples) {
    if (s.camp !== camp || s.stage !== stage || sCrop(s) !== crop || sUnit(s) !== unit) continue;
    const f = S.fields.find(x => x.id === s.fieldId); if (!f) continue;
    const b = s.fieldId === (S.field && S.field.id) ? (S.bio || []).find(x => x.camp === camp && x.stage === stage) : (S.bioAll || []).find(x => x.fieldId === s.fieldId && x.camp === camp && x.stage === stage);
    if (!b) continue;
    const x = C.gridAt(b[index], f.g, s.lon, s.lat);
    if (Number.isFinite(x)) out.push({ s, x });
  }
  // références à l'échelle de la parcelle (Farmstar, autre outil) : moyenne de l'indice sur la parcelle ;
  // plusieurs références sur une même parcelle (îlot découpé autrement) sont moyennées selon leur surface
  const grp = new Map();
  for (const r of S.refs || []) {
    if (r.camp !== camp || r.stage !== stage || (r.crop || 'colza') !== crop || (r.unit || 'mv') !== unit || !r.fieldId) continue;
    const o = grp.get(r.fieldId) || { sw: 0, sv: 0, refs: [] }, w = r.ha > 0 ? r.ha : 1;
    o.sw += w; o.sv += w * r.value; o.refs.push(r); grp.set(r.fieldId, o);
  }
  for (const [fid, o] of grp) {
    const b = fid === (S.field && S.field.id) ? (S.bio || []).find(x => x.camp === camp && x.stage === stage) : (S.bioAll || []).find(x => x.fieldId === fid && x.camp === camp && x.stage === stage);
    if (!b || !b.date || Math.abs(Date.parse(b.date) - Date.parse(o.refs[0].date)) > 10 * 864e5) continue;
    const d = C.describe(b[index]);
    if (d.n) out.push({ s: { kg: o.sv / o.sw, ref: o.refs[0] }, x: d.mean });
  }
  return out;
}
function bioCalOwn(camp, stage, index, crop, unit) {
  const p = bioPairs(camp, stage, index, crop, unit);
  if (p.length < 3) return storedCal(camp, stage, index, crop, unit);
  let f = C.linfit(p.map(q => q.x), p.map(q => q.s.kg));
  if (unit === 'dose') { f = doseFit(p); if (!f) return null; }
  else if (!(f && f.b > 0)) return null;
  Object.assign(f, { index, crop, unit, stage, camp });
  rememberCal(f);
  return f;
}
// dose fin montaison : droite dose = a + b × indice (pente négative attendue : plus le couvert est vert, moins il faut
// d'azote) plus un écart par variété, estimé sur les parcelles de cette variété et ramené vers 0 quand elles sont peu
// nombreuses (poids n / (n + 2)), car chaque variété n'a que quelques parcelles
function doseFit(p) {
  const vOf = q => (q.s.ref && q.s.ref.variety) || q.s.variety || '';
  let off = {}, f = null;
  for (let it = 0; it < 4; it++) {
    f = C.linfit(p.map(q => q.x), p.map(q => q.s.kg - (off[vOf(q)] || 0))); if (!f) return null;
    const acc = {};
    for (const q of p) { const v = vOf(q); if (!v) continue; const r = q.s.kg - (f.a + f.b * q.x); (acc[v] = acc[v] || []).push(r); }
    off = {}; for (const [v, r] of Object.entries(acc)) off[v] = r.reduce((x, y) => x + y, 0) / (r.length + 2);
  }
  const ys = p.map(q => q.s.kg), pr = p.map(q => f.a + f.b * q.x + (off[vOf(q)] || 0)), my = ys.reduce((x, y) => x + y, 0) / ys.length;
  const ssr = ys.reduce((s0, y, i) => s0 + (y - pr[i]) ** 2, 0), sst = ys.reduce((s0, y) => s0 + (y - my) ** 2, 0);
  const r2line = f.r2;
  return Object.assign(f, { vOff: off, r2: sst ? 1 - ssr / sst : 0, rmse: Math.sqrt(ssr / ys.length), r2line });
}
// les calages sont aussi gardés sous forme de coefficients (sauvegardés sur GitHub) : un autre appareil peut s'en
// servir sans avoir les images ni les pesées des parcelles de référence
const calKey = (camp, stage, index, crop, unit) => [camp, stage, index, crop, unit].join('|');
function storedCal(camp, stage, index, crop, unit) {
  const c = (S.cals || {})[calKey(camp, stage, index, crop, unit)];
  return c ? Object.assign({}, c, { stored: true }) : null;
}
function rememberCal(f) {
  S.cals = S.cals || {};
  const k = calKey(f.camp, f.stage, f.index, f.crop, f.unit), old = S.cals[k];
  const rec = { a: f.a, b: f.b, n: f.n, r2: f.r2, rmse: f.rmse, index: f.index, crop: f.crop, unit: f.unit, stage: f.stage, camp: f.camp, vOff: f.vOff };
  if (old && ['a', 'b', 'n'].every(x => Math.abs(old[x] - rec[x]) < 1e-9)) return;
  S.cals[k] = rec;
  DB.put('meta', { k: 'cals', map: S.cals }).catch(() => {});
}
async function loadCals() { try { const m = await DB.get('meta', 'cals'); S.cals = m ? m.map : {}; } catch (e) { S.cals = {}; } }
// calage de la campagne ; à défaut, celui de la campagne précédente la plus récente (même culture, stade, indice, unité)
function bioCal(camp, stage, index, crop, unit) {
  const own = bioCalOwn(camp, stage, index, crop, unit); if (own) return own;
  for (let c = camp - 1; c >= camp - 6; c--) { const f = bioCalOwn(c, stage, index, crop, unit); if (f) return Object.assign(f, { from: c }); }
  return null;
}
// culture d'un enregistrement de biomasse (anciens enregistrements : colza)
const bCrop = b => b.crop || 'colza';
// calage d'un enregistrement : l'unité choisie si elle a ≥ 3 pesées, sinon la première unité calée de la culture
function bioCalOf(b, unitPref) {
  const c = BCROP[bCrop(b)]; if (!c || !c.units) return null;
  const order = unitPref ? [unitPref, ...c.units.filter(u => u !== unitPref)] : c.units;
  for (const u of order) { const cal = bioCal(b.camp, b.stage, idxOf(b), bCrop(b), u); if (cal) return cal; }
  return manualFm(b);
}
// fin montaison sans calage : si la dose moyenne est saisie, la carte module quand même autour d'elle (pente des cartes Farmstar)
function manualFm(b) { return b && b.stage === 'FM' && Number.isFinite(b.doseMoy) ? { unit: 'dose', index: 'lai', crop: bCrop(b), stage: 'FM', camp: b.camp, a: NaN, b: NaN, n: 0, r2: NaN, rmse: NaN, manual: true } : null; }
// ---------- INN fin montaison (sans calage) ----------
// biomasse W = m × LAI ; azote absorbé QN = k × chlorophylle du couvert (réseau ESA) ; INN = QN / (10 × W × Nc(W)),
// Nc courbe de dilution du blé (Justes 1994). Dose = (INN visé × besoin à floraison − QN − sol) / CAU,
// besoin à floraison pour une biomasse de (objectif × hi) t/ha, plafonnée au reste du bilan.
const INN_DEF = { m: 1.2, k: 0.6, hi: 0.13, soil: 20, cau: 0.8 };
S.innPar = Object.assign({}, INN_DEF);
async function loadInnPar() { try { const m = await DB.get('meta', 'inn-par'); S.innPar = Object.assign({}, INN_DEF, (m && m.p) || {}); } catch (e) { S.innPar = Object.assign({}, INN_DEF); } }
const fmMeth = () => { try { return localStorage.getItem('cp-fm-meth') || 'inn'; } catch (e) { return 'inn'; } };
function fmPar(b) { return Object.assign({ obj: 80, deb: 'proteine', apports: [], doseTot: null }, (b && b.fm) || {}); }
function parseApports(t) {
  const out = [];
  for (const part of String(t || '').split(/[;\n]+/)) {
    const m = part.trim().match(/^(\d{1,2})[\/.-](\d{1,2})(?:[\/.-](\d{2,4}))?\s*[:=]?\s*(\d+(?:[.,]\d+)?)/); if (!m) continue;
    const y = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : bioCamp();
    out.push({ date: `${y}-${String(m[2]).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`, n: +m[4].replace(',', '.') });
  }
  return out.sort((p, q) => p.date.localeCompare(q.date));
}
const fmtApports = L => (L || []).map(a => `${a.date.slice(8, 10)}/${a.date.slice(5, 7)}/${a.date.slice(0, 4)} ${fmt(a.n, 0)}`).join(' ; ');
function innGrids(b) {
  if (!b || !b.ccc || !b.lai) return null;
  const P = S.innPar, F = fmPar(b), n = b.lai.length;
  const W = new Float32Array(n).fill(NaN), QN = new Float32Array(n).fill(NaN), INN = new Float32Array(n).fill(NaN), D = new Float32Array(n).fill(NaN);
  const Wf = F.obj * P.hi, tgt = F.deb === 'ameliorant' ? 1 : 0.9, need = tgt * 10 * Wf * C.nCritPct('ble', Wf);
  const done = F.apports.reduce((s, a) => s + a.n, 0), rest = Number.isFinite(F.doseTot) && F.doseTot > 0 ? Math.max(0, F.doseTot - done) : Infinity;
  for (let k = 0; k < n; k++) {
    const l = b.lai[k], c = b.ccc[k]; if (!Number.isFinite(l) || !Number.isFinite(c)) continue;
    const w = Math.max(0.05, P.m * l), q = P.k * c; W[k] = w; QN[k] = q; INN[k] = q / (10 * w * C.nCritPct('ble', w));
    D[k] = b.ndvi && b.ndvi[k] < FM_NDVI0 ? 0 : Math.min(150, rest, Math.max(0, (need - q - P.soil) / P.cau));
  }
  return { W, QN, INN, D, need, tgt, Wf, rest, done };
}
// ---------- Couvert : biomasse sans stade ni calage obligatoire ----------
// matière sèche = 1 t MS/ha par point de LAI (ou calage par pesées si elles existent) ; azote = chlorophylle du couvert
const COVER_M = 1.0;
// éléments minéraux par tonne de matière sèche : stocké / restitué à la culture suivante (ordres de grandeur, méthode MERCI
// des Chambres d'agriculture : 3,5 t MS/ha → ~20 kg P2O5 et ~117 kg K2O restitués) ; azote : part restituée selon les légumineuses
const COVER_EL = [['P2O5', 8, 6], ['K2O', 38, 34], ['MgO', 4, 3], ['SO3', 6, 4], ['CaO', 20, 15]];
const COVER_TYPE = { sans: { label: 'Sans légumineuse', nr: 0.1 }, melange: { label: 'Mélange avec légumineuses', nr: 0.3 }, leg: { label: 'Légumineuses pures', nr: 0.45 } };
function coverGrids(b, cal) {
  const n = b.lai.length, MS = new Float32Array(n).fill(NaN), QN = new Float32Array(n).fill(NaN);
  const g = cal ? bioGrid(b, cal) : null;
  for (let k = 0; k < n; k++) {
    if (!Number.isFinite(b.lai[k])) continue;
    MS[k] = g ? Math.max(0, g[k] * 10) : COVER_M * b.lai[k];
    if (b.ccc && Number.isFinite(b.ccc[k])) QN[k] = S.innPar.k * b.ccc[k];
  }
  return { MS, QN };
}
function coverMinerals(b, ms, qn) {
  const T = COVER_TYPE[(b.cv && b.cv.type) || 'melange'], r5 = v => Math.round(v / 5) * 5;
  const rows = [['Azote (N)', qn, qn * T.nr]].concat(COVER_EL.map(([el, st, re]) => [el, ms * st, ms * re]));
  return `<label for="cvType">Composition du couvert</label><select id="cvType">${Object.entries(COVER_TYPE).map(([k, t]) => `<option value="${k}">${t.label}</option>`).join('')}</select>
    <div class="scroll"><table><thead><tr><th>Élément</th><th>Stocké dans le couvert (kg/ha)</th><th>Restitué à la culture suivante (kg/ha)</th></tr></thead><tbody>${rows.filter(r => Number.isFinite(r[1])).map(r => `<tr><td>${r[0]}</td><td>${fmt(r5(r[1]), 0)}</td><td><b>${fmt(r5(r[2]), 0)}</b></td></tr>`).join('')}</tbody></table></div>
    <p class="hint">Ordres de grandeur pour ${fmt(ms, 1)} t MS/ha (méthode MERCI des Chambres d'agriculture). L'azote restitué dépend surtout des légumineuses : ${Math.round(T.nr * 100)} % ici ; sans légumineuse, il peut être nul. Phosphore et potasse sont restitués presque entièrement à la destruction. Une analyse du couvert (MERCI) donne les vraies teneurs.</p>`;
}
function renderCover(b, cal) {
  if (!b) { $('bioRes').innerHTML = ''; return; }
  const cg = coverGrids(b, cal), dm = C.describe(cg.MS), dq = C.describe(cg.QN);
  $('bioRes').innerHTML = `<div class="kpi"><div><b>${fmt(dm.mean, 1)}</b><span>t MS/ha en moyenne</span></div><div><b>${fmt(dm.p5, 1)}–${fmt(dm.p95, 1)}</b><span>t MS/ha selon les zones</span></div>${dq.n ? `<div><b>${fmt(dq.mean, 0)}</b><span>kg N/ha absorbés</span></div>` : ''}</div>
    <label for="cvView">Carte affichée</label><select id="cvView"><option value="ms">Biomasse (t MS/ha)</option>${dq.n ? '<option value="n">Azote absorbé (kg N/ha)</option>' : ''}</select>
    ${coverMinerals(b, dm.mean, dq.n ? dq.mean : NaN)}
    <p class="hint">${cal ? `Biomasse calée sur vos pesées (R² ${fmt(cal.r2, 2)}).` : 'Estimation sans pesée : 1 t de matière sèche par hectare pour un point de LAI. Quelques pesées (onglet Réglages, culture Couvert) la rendent plus juste.'}${dq.n ? ` Azote estimé par la chlorophylle du couvert${dm.mean > 0 ? `, soit environ ${fmt(dq.mean / (10 * dm.mean), 1)} % d'azote dans la matière sèche` : ''}.` : ' Recalculez la biomasse pour avoir aussi l\'azote absorbé.'}</p>`;
  $('cvType').value = (b.cv && b.cv.type) || 'melange';
  $('cvType').onchange = async e => { b.cv = Object.assign({}, b.cv, { type: e.target.value }); await DB.put('bio', b); await refreshBioAll(); renderBio(); };
  $('cvView').value = S.cvView === 'n' && dq.n ? 'n' : 'ms'; $('cvView').onchange = e => { S.cvView = e.target.value; showBio(); };
}
const innClass = v => !Number.isFinite(v) ? '–' : v < 0.6 ? 'très faible' : v < 0.75 ? 'faible' : v < 0.9 ? 'moyenne' : v < 1.1 ? 'normale' : 'élevée';
// pluie entre le dernier apport et l'image (Open-Meteo, archive ERA5), mise en cache
S.rain = {};
async function rainBetween(lat, lon, a, b) {
  const k = [lat.toFixed(2), lon.toFixed(2), a, b].join('|'); if (k in S.rain) return S.rain[k];
  try {
    const r = await fetch(`https://archive-api.open-meteo.com/v1/archive?latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}&start_date=${a}&end_date=${b}&daily=precipitation_sum&timezone=Europe%2FParis`);
    const j = await r.json(), v = (j.daily && j.daily.precipitation_sum || []).filter(Number.isFinite);
    S.rain[k] = v.length ? v.reduce((s, x) => s + x, 0) : null;
  } catch (e) { S.rain[k] = null; }
  return S.rain[k];
}
function nGrid(b, cal) { const g = bioGrid(b, cal); for (let k = 0; k < g.length; k++) if (Number.isFinite(g[k])) g[k] = nOf(cal.crop, cal.unit, cal.stage, g[k]); return g; }
function bioGrid(b, cal) {
  const src = b[cal.index]; if (!src) return new Float32Array(0);
  const out = new Float32Array(src.length).fill(NaN);
  if (cal.unit === 'dose') {
    const m = C.describe(src).mean, D = fmDose(b, cal);
    for (let k = 0; k < src.length; k++) if (Number.isFinite(src[k])) {
      out[k] = b.ndvi && b.ndvi[k] < FM_NDVI0 ? 0 : Math.min(150, Math.max(0, D + FM_BETA * (src[k] / m - 1)));
    }
    return out;
  }
  for (let k = 0; k < src.length; k++) if (Number.isFinite(src[k])) out[k] = Math.max(0, cal.a + cal.b * src[k]);
  return out;
}
// dose moyenne de la parcelle en fin montaison : celle que l'utilisateur a fixée, sinon l'estimation du calage
// (droite sur le LAI moyen des parcelles de référence, plus l'écart de la variété)
function fmDose(b, cal) {
  if (Number.isFinite(b.doseMoy)) return b.doseMoy;
  const m = C.describe(b[cal.index] || b.lai).mean, off = cal.vOff && b.variety ? (cal.vOff[b.variety] || 0) : 0;
  return Math.min(150, Math.max(0, cal.a + cal.b * m + off));
}
async function refreshBioAll() { S.bioAll = await DB.all('bio'); }
function showBio() {
  if (!S.field || !document.querySelector('#tab-biomasse.on')) return;
  bioAutoUnit();
  const b = curBio(); if (!b) { hideGrid(); return; }
  if (b.stage === 'CV') {
    const cg = coverGrids(b, bioCal(b.camp, 'CV', idxOf(b), 'couvert', 'ms')), nView = S.cvView === 'n' && b.ccc, G = nView ? cg.QN : cg.MS, d = C.describe(G);
    const lo = nView ? d.p5 : 0, hi = nView ? d.p95 : Math.max(1, Math.ceil(d.p95)), fn = x => C.relColor((x - lo) / (hi - lo || 1));
    S.shown = { kind: 'bio' };
    showGrid(G, fn, { title: `${nView ? 'Azote absorbé' : 'Biomasse'} couvert ${frDate(b.date)} (${nView ? 'kg N/ha' : 't MS/ha'})`, fn, min: lo, max: hi, d: nView ? 0 : 1 });
    return;
  }
  if (b.stage === 'FM' && fmMeth() === 'inn' && b.ccc) {
    const ig = innGrids(b), v = S.fmView || 'dose';
    S.shown = { kind: 'bio' };
    if (v === 'inn') { const fn = x => C.relColor((x - 0.5) / 0.6); showGrid(ig.INN, fn, { title: `INN fin montaison ${frDate(b.date)}`, fn, min: 0.5, max: 1.1, d: 2 }); }
    else if (v === 'qn') { const d = C.describe(ig.QN), fn = x => C.relColor((x - d.p5) / (d.p95 - d.p5 || 1)); showGrid(ig.QN, fn, { title: `Azote absorbé ${frDate(b.date)} (kg N/ha)`, fn, min: d.p5, max: d.p95, d: 0 }); }
    else { const d = C.describe(ig.D), lo = Math.floor(Math.min(d.p5, 30) / 10) * 10, hi = Math.max(lo + 20, Math.ceil(d.p95 / 10) * 10), fn = x => C.relColor(1 - (x - lo) / (hi - lo)); showGrid(ig.D, fn, { title: `Dose INN fin montaison ${frDate(b.date)} (kg N/ha)`, fn, min: lo, max: hi, d: 0 }); }
    return;
  }
  const idx = idxOf(b), cal = bioCal(b.camp, b.stage, idx, bCrop(b), bioUnit()) || manualFm(b);
  if (cal) {
    if (cal.unit === 'dose') {
      const grid = bioGrid(b, cal), d = C.describe(grid), lo = Math.floor(Math.min(d.p5, 30) / 10) * 10, hi = Math.max(lo + 20, Math.ceil(d.p95 / 10) * 10), fn = v => C.relColor(1 - (v - lo) / (hi - lo));
      S.shown = { kind: 'bio' };
      showGrid(grid, fn, { title: `Dose d'azote fin montaison ${frDate(b.date)} (kg N/ha)`, fn, min: lo, max: hi, d: 0 });
      return;
    }
    const asN = S.bioView === 'n' || cal.unit === 'n', grid = asN ? nGrid(b, cal) : bioGrid(b, cal), d = C.describe(grid);
    const u = BUNIT[cal.unit], dd = asN ? 0 : u.d, lo = d.p5, hi = d.p95 > d.p5 ? d.p95 : d.p5 + (asN ? 5 : 0.1), fn = v => C.relColor((v - lo) / (hi - lo));
    S.shown = { kind: 'bio' };
    showGrid(grid, fn, { title: asN ? `Azote absorbé ${BCROP[bCrop(b)].label.toLowerCase()} ${STAGE[b.stage]} (kg N/ha)` : `Biomasse ${BCROP[bCrop(b)].label.toLowerCase()} ${STAGE[b.stage]} (${u.short})`, fn, min: lo, max: hi, d: dd });
  } else {
    const ix = b[idx] ? idx : 'lai', d = C.describe(b[ix]), lo = ix === 'lai' ? 0 : d.p5, hi = ix === 'lai' ? Math.max(1, d.p95) : d.p95, fn = v => C.relColor((v - lo) / (hi - lo || 1));
    S.shown = { kind: 'bio' };
    showGrid(b[ix], fn, { title: `${IDX[ix].label} ${STAGE[b.stage]} ${frDate(b.date)}`, fn, min: lo, max: hi, d: IDX[ix].d });
  }
  renderSampleLayer();
}
function renderSampleLayer() {
  if (!map.getSource('samples')) return;
  const camp = bioCamp(), stage = bioStage();
  map.getSource('samples').setData({ type: 'FeatureCollection', features: S.samples.filter(s => s.camp === camp && s.stage === stage).map(s => ({ type: 'Feature', properties: { id: s.id }, geometry: { type: 'Point', coordinates: [s.lon, s.lat] } })) });
}
function renderInn(b) {
  const el = $('bioRes');
  if (!b) { el.innerHTML = ''; return; }
  if (!b.ccc) { el.innerHTML = `<p class="hint"><b>Recalculez la biomasse de cette parcelle</b> (supprimez-la puis « Calculer la biomasse ») : la chlorophylle du couvert, nécessaire à l'INN, n'était pas encore calculée sur cette image.</p>`; return; }
  const ig = innGrids(b), F = fmPar(b), r10 = v => Math.round(v / 10) * 10;
  const dI = C.describe(ig.INN), dQ = C.describe(ig.QN), dW = C.describe(ig.W), dD = C.describe(ig.D);
  const img = b.date.slice(0, 10), last = F.apports.length ? F.apports[F.apports.length - 1] : null;
  const gap = last ? Math.round((Date.parse(img) - Date.parse(last.date)) / 864e5) : null;
  const warn = [];
  if (last && gap < 20) warn.push(`<b class="neg">Dernier apport ${gap >= 0 ? gap + ' j avant' : -gap + ' j après'} l'image</b> : il faut au moins 20 jours pour qu'il soit vu par le satellite. Prenez une image plus tardive.`);
  el.innerHTML = `<div class="kpi"><div><b>${fmt(dI.mean, 2)}</b><span>INN moyen (${innClass(dI.mean)})</span></div><div><b>${fmt(dQ.mean, 0)}</b><span>kg N/ha absorbés</span></div><div><b>${fmt(dW.mean, 1)}</b><span>t MS/ha</span></div></div>
    <div class="kpi"><div><b>${fmt(r10(dD.mean), 0)}</b><span>kg N/ha conseillés (moyenne)</span></div><div><b>${fmt(r10(dD.p5), 0)}–${fmt(r10(dD.p95), 0)}</b><span>kg N/ha selon les zones</span></div><div><b>${fmt(dI.p5, 2)}–${fmt(dI.p95, 2)}</b><span>INN selon les zones</span></div></div>
    <label for="fmView">Carte affichée</label><select id="fmView"><option value="dose">Dose conseillée (kg N/ha)</option><option value="inn">INN</option><option value="qn">Azote absorbé (kg N/ha)</option></select>
    <p class="hint">Besoin à floraison : ${fmt(ig.Wf, 1)} t MS/ha pour ${fmt(F.obj, 0)} q/ha, soit ${fmt(ig.need, 0)} kg N/ha absorbés pour un INN de ${fmt(ig.tgt, 1)}. Dose = (besoin − azote déjà absorbé − ${fmt(S.innPar.soil, 0)} kg du sol) / ${fmt(S.innPar.cau, 2)}${Number.isFinite(ig.rest) ? `, plafonnée au reste du bilan : <b>${fmt(ig.rest, 0)} kg N/ha</b> (${fmt(F.doseTot, 0)} prévus − ${fmt(ig.done, 0)} apportés)` : ''}.</p>
    ${warn.map(w => `<p class="hint">${w}</p>`).join('')}<p class="hint" id="fmRain"></p>
    <p class="hint">Estimation sans calage, avec les valeurs de la littérature (Paramètres de l'INN) : à vérifier avec vos protéines et quelques prélèvements de plantes.</p>
    <button class="btn" id="btnFmRx">Préparer la modulation</button>`;
  $('fmView').value = S.fmView || 'dose'; $('fmView').onchange = e => { S.fmView = e.target.value; showBio(); };
  $('btnFmRx').onclick = () => rxFromGrid(ig.D, `Azote fin montaison ${b.camp} (INN)`, 10, 0, 150);
  if (last && gap >= 0) {
    const f = S.field, bb = C.bboxOf(f.rings), lat = (bb[1] + bb[3]) / 2, lon = (bb[0] + bb[2]) / 2;
    rainBetween(lat, lon, last.date, img).then(mm => { const e = $('fmRain'); if (!e) return; e.innerHTML = mm == null ? '' : mm >= 15 ? `Pluie depuis le dernier apport : ${fmt(mm, 0)} mm (au moins 15 mm : apport valorisé).` : `<b class="neg">Seulement ${fmt(mm, 0)} mm de pluie depuis le dernier apport</b> : l'azote n'est peut-être pas encore entré, l'INN est sous-estimé.`; });
  }
}
$('fmMeth').onchange = () => { try { localStorage.setItem('cp-fm-meth', $('fmMeth').value); } catch (e) {} renderBio(); showBio(); };
async function saveFm(patch) {
  const b = curBio(); if (!b) return flash("Calculez d'abord l'image de la parcelle.");
  b.fm = Object.assign(fmPar(b), patch); await DB.put('bio', b); await refreshBioAll(); renderBio(); showBio();
}
$('fmObj').onchange = () => { const v = parseFloat($('fmObj').value); saveFm({ obj: Number.isFinite(v) && v > 0 ? v : 80 }); };
$('fmDeb').onchange = () => saveFm({ deb: $('fmDeb').value });
$('fmApp').onchange = () => saveFm({ apports: parseApports($('fmApp').value) });
$('fmTot').onchange = () => { const v = parseFloat($('fmTot').value); saveFm({ doseTot: Number.isFinite(v) && v > 0 ? v : null }); };
for (const x of ['m', 'k', 'hi', 'soil', 'cau']) $('inn' + x[0].toUpperCase() + x.slice(1)).onchange = async e => { const v = parseFloat(String(e.target.value).replace(',', '.')); S.innPar[x] = Number.isFinite(v) ? v : INN_DEF[x]; await DB.put('meta', { k: 'inn-par', p: S.innPar }); renderBio(); showBio(); };
$('innReset').onclick = async () => { S.innPar = Object.assign({}, INN_DEF); await DB.put('meta', { k: 'inn-par', p: S.innPar }); renderBio(); showBio(); };
// dans l'onglet Biomasse, on affiche toujours la valeur qui a un calage (matière verte, sèche ou azote),
// même si Réglages est resté sur une autre unité
function bioAutoUnit() {
  if (!S.field || !document.querySelector('#tab-biomasse.on')) return;
  const b = curBio(), crop = bioCrop(), c = BCROP[crop], cur = bioUnit(); if (!b || !c) return;
  const units = [...$('bioUnit').options].map(o => o.value), idx = idxOf(b);
  if (bioCal(b.camp, b.stage, idx, crop, cur)) return;
  const u = units.find(x => x !== cur && bioCal(b.camp, b.stage, idx, crop, x));
  if (u) $('bioUnit').value = u;
}
function renderBio() {
  if (S.field) renderTrack();
  try { bioAutoUnit(); } catch (e) { console.warn(e); }
  const has = !!S.field;
  $('bioNoField').hidden = has; $('bioBody').hidden = !has;
  $('rgNoField').hidden = has; $('rgBody').hidden = !has;
  if (!has) return;
  trkAuto();
  const b = curBio();
  if (b && b.crop && b.crop !== bioCrop() && BCROP[b.crop]) { $('bioCrop').value = b.crop; setBioUnits(); }
  const camp = bioCamp(), stage = bioStage(), idx = b ? idxOf(b) : (stage === 'FM' ? 'lai' : $('bioIdx').value);
  const crop = bioCrop(), BC = BCROP[crop], unit = bioUnit(), U = BUNIT[unit];
  $('bioIdx').value = idx;
  // l'onglet Réglages reprend la culture, la campagne et le stade de l'onglet Biomasse
  for (const k of ['Crop', 'Camp', 'Stage']) { const a = $('bio' + k), r = $('rg' + k); if (r.innerHTML !== a.innerHTML) r.innerHTML = a.innerHTML; r.value = a.value; }
  $('rgSpring').hidden = !BC.spring; $('bioMain').hidden = !!BC.spring;
  const FM = stage === 'FM';
  $('bioStage').parentElement.hidden = !!BC.cover;
  $('bioVarBox').hidden = !FM;
  if (FM) {
    $('bioVar').value = (b && b.variety) || ($('bioVar').dataset.field === S.field.id ? $('bioVar').value : '');
    $('bioVar').dataset.field = S.field.id;
    $('bioDoseMoy').value = b && Number.isFinite(b.doseMoy) ? b.doseMoy : '';
    const meth = fmMeth(), F = fmPar(b); $('fmMeth').value = meth; $('fmCalBox').hidden = meth !== 'cal'; $('fmInnBox').hidden = meth !== 'inn';
    if (document.activeElement !== $('fmApp')) $('fmApp').value = fmtApports(F.apports);
    $('fmObj').value = b && b.fm && b.fm.obj ? b.fm.obj : ''; $('fmDeb').value = F.deb; $('fmTot').value = Number.isFinite(F.doseTot) ? F.doseTot : '';
    for (const x of ['m', 'k', 'hi', 'soil', 'cau']) $('inn' + x[0].toUpperCase() + x.slice(1)).value = S.innPar[x];
    const vs = new Set([...(S.refs || []).map(r => r.variety), ...(S.bioAll || []).map(x => x.variety)].filter(Boolean));
    $('bioVarList').innerHTML = [...vs].sort().map(v => `<option value="${esc(v)}">`).join('');
  }
  $('bioSpring').hidden = !BC.spring; $('bioSampBox').hidden = !!BC.spring; $('bioTalBox').hidden = !BC.cereal || FM; $('ndBox').hidden = crop !== 'colza';
  if (BC.spring) $('bioSpring').innerHTML = `<b>Azote absorbé à l'ouverture du bilan : 0 kg N/ha.</b><br>${esc(BC.label)} semé au printemps : le bilan s'ouvre au 1er février, avant le semis (référentiel GREN Nouvelle-Aquitaine, annexe 2.2.a). Les images restent utiles pour suivre la levée et l'hétérogénéité.`;
  $('bioUnitHint').textContent = `${U.hint} Faites-les à quelques jours de l'image : elles servent à toutes les parcelles de ${BC.label.toLowerCase()} du même stade et de la même campagne. Visez des zones faibles, moyennes et fortes. Azote absorbé = ${nMethod(crop, unit, stage)}.`;
  if (BC.cereal) renderTalles();
  const cl = S.bioCand && S.bioCand.key === `${camp}|${stage}` ? S.bioCand.list : null;
  $('bioCandList').innerHTML = cl ? cl.map(c => `<button class="btn small ${b && b.sceneId === c.it.id ? '' : 'ghost'}" data-item="${esc(c.it.id)}" ${c.valid < 0.2 ? 'disabled' : ''} title="${Math.round(c.valid * 100)} % de la parcelle visible">${esc(frDate(c.it.properties.datetime))} · ${Math.round(c.valid * 100)} %</button>`).join(' ') : '';
  const dfeGap = b && stage === 'FM' ? Math.round((Date.parse(b.date.slice(0, 10)) - Date.parse(dfeOf(camp))) / 864e5) : null;
  $('bioInfo').innerHTML = b ? `<p class="hint">Image Sentinel-2 du <b>${frDate(b.date)}</b> · ${Math.round(b.valid * 100)} % de la parcelle visible${dfeGap === null ? '' : dfeGap <= -8 ? ` · ${-dfeGap} j avant la DFE` : dfeGap <= 0 ? ` · <b class="neg">${-dfeGap} j avant la DFE</b>` : ` · <b class="neg">${dfeGap} j après la DFE</b>`} · <button class="linkbtn" id="btnBioDel">Supprimer cette biomasse</button></p>${dfeGap > -8 ? '<p class="hint"><b class="neg">Image trop tardive</b> : Farmstar fait son diagnostic environ 3 semaines avant la DFE. Supprimez cette biomasse et recalculez (l\'appli prend l\'image la plus proche de DFE − 3 semaines), ou choisissez une date plus tôt dans « Choisir une autre image ».</p>' : ''}`
    : `<div class="empty">Pas encore d'image ${STAGE[stage]} ${camp - 1}–${camp} sur cette parcelle.</div>`;
  // pesées et calage
  const pairs = bioPairs(camp, stage, idx, crop, unit), cal = bioCal(camp, stage, idx, crop, unit);
  const list = S.samples.filter(s => s.camp === camp && s.stage === stage && sCrop(s) === crop && sUnit(s) === unit);
  $('sampleList').innerHTML = list.length ? `<table><thead><tr><th>Parcelle</th><th>${esc(U.short)}</th><th>${esc(IDX[idx].label)}</th><th>Calé</th><th></th></tr></thead><tbody>${list.map(s => { const p = pairs.find(q => q.s === s); const f = S.fields.find(x => x.id === s.fieldId); return `<tr><td>${esc(f ? f.name : '?')}</td><td>${fmt(s.kg, U.d)}</td><td>${p ? fmt(p.x, IDX[idx].d) : '–'}</td><td>${cal && p ? fmt(cal.a + cal.b * p.x, U.d) : '–'}</td><td><button class="btn small danger" data-del="${esc(s.id)}" aria-label="Supprimer">✕</button></td></tr>`; }).join('')}</tbody></table>` : '<p class="hint">Aucune pesée pour ce stade et cette campagne.</p>';
  $('bioCal').innerHTML = cal
    ? `${cal.stored ? `<p class="hint">Calage récupéré d'un autre appareil (coefficients seulement : les images des parcelles de référence ne sont pas sur celui-ci).</p>` : ''}${cal.from ? `<p class="hint"><b>Calage de la campagne ${cal.from - 1}–${cal.from} réutilisé</b> (pas encore de pesée ni de référence cette année). Ajoutez quelques pesées cette campagne pour le vérifier.</p>` : ''}<div class="kpi"><div><b>${cal.n}</b><span>pesées et références</span></div><div><b>${fmt(cal.r2, 2)}</b><span>R²</span></div><div><b>± ${fmt(cal.rmse, U.d ? 2 : 0)}</b><span>erreur moyenne (${esc(U.short)})</span></div></div>${unit === 'dose'
      ? `<p class="hint">Dose (kg N/ha) = ${fmt(cal.a, 1)} ${cal.b < 0 ? '−' : '+'} ${fmt(Math.abs(cal.b), 1)} × ${esc(IDX[idx].label)}, plus l'écart de la variété${Number.isFinite(cal.r2line) ? ` (R² sans les variétés : ${fmt(cal.r2line, 2)})` : ''}.</p>${cal.vOff && Object.keys(cal.vOff).length ? `<div class="scroll"><table><thead><tr><th>Variété</th><th>Écart (kg N/ha)</th></tr></thead><tbody>${Object.entries(cal.vOff).sort((p, q) => p[1] - q[1]).map(([v, o]) => `<tr><td>${esc(v)}</td><td>${o >= 0 ? '+' : ''}${fmt(o, 0)}</td></tr>`).join('')}</tbody></table></div>` : ''}${cal.r2 < 0.5 ? '<p class="hint"><b class="neg">Relation faible : essayez un autre indice, ou ajoutez des références.</b></p>' : ''}`
      : `<p class="hint">${unit === 'n' ? 'Azote absorbé' : 'Biomasse'} (${esc(U.short)}) = ${fmt(cal.a, 3)} + ${fmt(cal.b, 3)} × ${esc(IDX[idx].label)}.${cal.r2 < 0.5 ? ' <b class="neg">Relation faible : ajoutez des pesées dans des zones contrastées ou essayez un autre indice.</b>' : ''}</p>`}`
    : (() => { const ou = [...$('bioUnit').options].map(o => o.value).find(x => x !== unit && bioCal(camp, stage, idx, crop, x));
        return ou ? `<p class="hint"><b>Un calage existe en ${esc(BUNIT[ou].label.toLowerCase())}</b> : choisissez cette valeur mesurée ci-dessus pour le voir. Ici, aucun calage en ${esc(BUNIT[unit].label.toLowerCase())}.</p>`
          : `<p class="hint">Il faut au moins 3 pesées ou références sur des parcelles qui ont une image pour ce stade (${pairs.length} pour l'instant). En attendant, la carte montre l'indice brut : il donne déjà les zones relatives.</p>`; })();
  const calB = cal || (unit === 'dose' ? manualFm(b) : null);
  if (FM) renderFsInfo();
  if (FM && fmMeth() === 'inn') renderInn(b);
  else if (BC.cover) renderCover(b, cal);
  else if (b && calB && unit === 'dose') {
    const cal = calB, g0 = bioGrid(b, cal), d = C.describe(g0), r10 = v => Math.round(v / 10) * 10;
    const voff = cal.vOff && b.variety ? cal.vOff[b.variety] : undefined;
    $('bioRes').innerHTML = `<div class="kpi"><div><b>${fmt(r10(d.mean), 0)}</b><span>kg N/ha conseillés (moyenne)</span></div><div><b>${fmt(r10(d.p5), 0)}–${fmt(r10(d.p95), 0)}</b><span>kg N/ha selon les zones</span></div><div><b>${fmt(d.cv * 100, 0)} %</b><span>hétérogénéité</span></div></div>
      <p class="hint">Dose moyenne ${Number.isFinite(b.doseMoy) ? `<b>fixée à ${fmt(b.doseMoy, 0)}</b>` : `estimée à ${fmt(fmDose(b, cal), 0)} (± ${fmt(cal.rmse, 0)})`} kg N/ha ; la carte module autour de cette dose selon la biomasse (zones plus fournies : moins d'azote ; sol nu : 0).</p>
      <p class="hint">${cal.manual ? 'Pas encore de calage : la dose saisie est modulée selon la biomasse, sans correction variétale.' : b.variety ? (voff !== undefined ? `Variété ${esc(b.variety)} : ${voff >= 0 ? '+' : ''}${fmt(voff, 0)} kg N/ha par rapport à la moyenne des variétés.` : `Variété ${esc(b.variety)} absente des références : pas de correction variétale.`) : '<b>Indiquez la variété</b> pour corriger la dose.'} Le conseil ne vaut que sans apport d'azote dans les 20 jours avant l'image et après au moins 15 mm de pluie depuis le dernier apport.</p>
      <button class="btn" id="btnFmRx">Préparer la modulation</button>`;
    $('btnFmRx').onclick = () => rxFromGrid(g0, `Azote fin montaison ${camp}`, 10, 0, 150);
  } else if (b && cal && !BC.spring) {
    const d = C.describe(bioGrid(b, cal)), dn = C.describe(nGrid(b, cal));
    $('bioRes').innerHTML = `<div class="kpi">${unit === 'n' ? '' : `<div><b>${fmt(d.mean, U.d)}</b><span>${esc(U.short)} en moyenne</span></div>`}<div><b>${fmt(dn.mean, 0)}</b><span>kg N/ha absorbés</span></div><div><b>${fmt(dn.p5, 0)}–${fmt(dn.p95, 0)}</b><span>kg N/ha selon les zones</span></div></div>
      ${unit === 'n' ? '' : `<label for="bioView">Carte affichée</label><select id="bioView"><option value="bio">Biomasse (${esc(U.short)})</option><option value="n">Azote absorbé (kg N/ha)</option></select>`}`;
    if ($('bioView')) { $('bioView').value = S.bioView === 'n' ? 'n' : 'bio'; $('bioView').onchange = e => { S.bioView = e.target.value; showBio(); }; }
  } else $('bioRes').innerHTML = '';
  // une ligne de calage dans l'onglet Biomasse, le détail est dans Réglages
  const src = cal ? [cal.from ? `campagne ${cal.from - 1}–${cal.from}` : null, (S.refs || []).some(r => r.camp === (cal.from || camp) && r.stage === stage) ? 'références' : null, S.samples.some(x => x.camp === (cal.from || camp) && x.stage === stage) ? 'pesées' : null].filter(Boolean).join(', ') : '';
  $('bioCalLine').innerHTML = BC.spring ? '' : BC.cover && !cal ? 'Couvert : biomasse estimée sans pesée, à n\'importe quelle date (l\'appli prend l\'image dégagée la plus récente ; « Choisir une autre image » pour une autre date). <button class="linkbtn" data-open="reglages">Ajouter des pesées</button>' : stage === 'FM' && fmMeth() === 'inn' ? 'Dose calculée par l\'INN satellite (biomasse et chlorophylle, courbe de Justes), sans calage. Le calage sur les références Farmstar reste disponible dans « Méthode de calcul ».' : cal
    ? `Calage : ${cal.n} points${src ? ` (${esc(src)})` : ''}, R² ${fmt(cal.r2, 2)}, ± ${fmt(cal.rmse, U.d ? 2 : 0)} ${esc(U.short)}. <button class="linkbtn" data-open="reglages">Réglages</button>`
    : stage === 'FM' ? (b && Number.isFinite(b.doseMoy) ? `Pas de calage fin montaison : la carte module autour de la dose saisie. <button class="linkbtn" data-open="reglages">Caler avec les références</button>`
      : `<b>Pas de calage fin montaison</b> : saisissez ci-dessus la dose moyenne de la parcelle (celle de votre bilan) pour obtenir la carte de dose, ou calculez les références Farmstar des années passées. <button class="linkbtn" data-open="reglages">Réglages</button>`)
    : `Pas encore de calage : la carte montre le ${esc(IDX[idx].label)} brut, qui donne déjà les zones relatives. <button class="linkbtn" data-open="reglages">Caler la biomasse</button>`;
  renderRefs();
  renderBioSum();
  renderSampleLayer();
  renderNdose();
}

// ---------- références externes (Farmstar…) : moyenne par parcelle à une date d'image ----------
const normName = t => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
// rapprochement d'un nom externe (Farmstar…) avec une parcelle : mots significatifs (sans la date AgOpenGPS, les articles
// ni les numéros), préfixes acceptés (PETIT/PETITE), puis surface la plus proche pour départager
const STOP = new Set(['LE', 'LA', 'LES', 'L', 'DE', 'DU', 'DES', 'D', 'A', 'AU', 'AUX', 'ET', 'ERM', 'SVO', 'SEMIS']);
const MONTHS = /\b(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\b/;
function nameTokens(t) {
  const n = normName(t).replace(/\b\d{4}\s+(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\b.*$/, '');
  return n.split(' ').filter(w => w.length > 1 && !STOP.has(w) && !/^\d+$/.test(w) && !MONTHS.test(w));
}
function guessField(name, ha) {
  const tk = nameTokens(name); if (!tk.length) return null;
  const same = (a, b) => a === b || (a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a)));
  let best = null, bs = 0;
  for (const x of S.fields) {
    const xt = nameTokens(x.name); if (!xt.length) continue;
    const common = tk.filter(w => xt.some(v => same(w, v))).length;
    let sc = common / Math.max(tk.length, xt.length);
    if (Number.isFinite(ha) && ha > 0) { const ar = C.polygonAreaHa(x.rings); sc += 0.3 * Math.max(0, 1 - Math.abs(ar - ha) / ha); }
    if (common && sc > bs) { bs = sc; best = x.id; }
  }
  return bs >= 0.5 ? best : null;
}
function parseDay(t) {
  t = String(t || '').trim(); let m = t.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  m = t.match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? m[0] : null;
}
$('inRefs').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try {
    const lines = (await f.text()).replace(/^\ufeff/, '').split(/\r?\n/).filter(l => l.trim());
    const sep = (lines[0].match(/;/g) || []).length >= (lines[0].match(/,/g) || []).length ? ';' : ',';
    const head = lines[0].split(sep).map(h => normName(h));
    const col = re => head.findIndex(h => re.test(h));
    const cN = col(/^(PARCELLE|NOM|CHAMP)/), cS = col(/^STADE/), cD = head.findIndex(h => /^DATE/.test(h) && !/DFE/.test(h)), cDfe = col(/DFE/), cV = col(/^(BIOMASSE|VALEUR|KG|DOSE FIN|DOSE)/), cVar = col(/^VARIET/), cC = col(/^CULTURE/), cU = col(/^UNITE/), cK = col(/^(CODE|ID)/), cH = col(/^(SURFACE|HA)/);
    if (cN < 0 || cS < 0 || cD < 0 || cV < 0) throw new Error('colonnes attendues : parcelle, stade, date, biomasse');
    let n = 0;
    for (const l of lines.slice(1)) {
      const c = l.split(sep), day = parseDay(c[cD]), v = parseFloat(String(c[cV]).replace(',', '.'));
      const sn = normName(c[cS]);
      const st = /^(FM|FIN|MONT)/.test(sn) ? 'FM' : /^S|SORT/.test(sn) ? 'SH' : /^E|ENTR/.test(sn) ? 'EH' : null;
      if (!day || !st || !Number.isFinite(v)) continue;
      const y = +day.slice(0, 4), mo = +day.slice(5, 7), camp = mo >= 8 ? y + 1 : y;
      const crop = cC >= 0 && BCROP[String(c[cC]).trim().toLowerCase()] ? String(c[cC]).trim().toLowerCase() : 'colza';
      const unit = st === 'FM' ? 'dose' : cU >= 0 && BUNIT[String(c[cU]).trim().toLowerCase()] ? String(c[cU]).trim().toLowerCase() : 'mv';
      const variety = cVar >= 0 ? String(c[cVar]).trim().toUpperCase() || undefined : undefined;
      const name = c[cN].trim(), code = cK >= 0 ? String(c[cK]).trim() : '', id = `r|${code || normName(name)}|${camp}|${st}`;
      const ha = cH >= 0 ? parseFloat(String(c[cH]).replace(',', '.')) : NaN;
      const prev0 = (S.refs || []).find(r => r.id === id && r.fieldId);
      S.refs = (S.refs || []).filter(r => r.id !== id);
      const prev = prev0 || (S.refs || []).find(r => r.code && r.code === code && r.fieldId);
      const dfe = cDfe >= 0 ? parseDay(c[cDfe]) : null;
      S.refs.push({ id, name, code, ha: Number.isFinite(ha) ? ha : null, fieldId: prev ? prev.fieldId : guessField(name, ha), camp, stage: st, date: day, dfe: dfe || undefined, crop, unit, value: v, variety, src: f.name }); n++;
    }
    await saveRefs(); setBioWindow(); renderBio();
    const nm = S.refs.filter(r => !r.fieldId).length;
    flash(`${n} référence(s) importée(s).${nm ? ` ${nm} à rattacher à une parcelle dans le tableau.` : ''} Lancez ensuite le calcul des images.`, 7000);
  } catch (err) { flash('Références : ' + err.message, 8000); }
};
function renderRefs() {
  const camp = bioCamp(), stage = bioStage(), crop = bioCrop(), unit = bioUnit();
  const list = (S.refs || []).filter(r => r.camp === camp && r.stage === stage && (r.crop || 'colza') === crop && (r.unit || 'mv') === unit);
  $('btnRefRun').disabled = !list.some(r => r.fieldId);
  if (!list.length) { $('refList').innerHTML = (S.refs || []).length ? '<p class="hint">Pas de référence pour cette culture, ce stade et cette campagne.</p>' : ''; return; }
  const opts = id => `<option value="">— à rattacher —</option>` + S.fields.map(f => `<option value="${esc(f.id)}" ${f.id === id ? 'selected' : ''}>${esc(f.name)}</option>`).join('');
  const idx = $('bioIdx').value, U = BUNIT[unit];
  $('refList').innerHTML = `<table><thead><tr><th>Référence</th><th>Parcelle</th><th>Image</th><th>${esc(U.short)}</th><th>${esc(IDX[idx].label)}</th><th></th></tr></thead><tbody>${list.map(r => {
    const b = r.fieldId ? (S.bioAll || []).find(x => x.fieldId === r.fieldId && x.camp === camp && x.stage === stage) : null;
    const ok = b && b.date && Math.abs(Date.parse(b.date) - Date.parse(r.date)) <= 10 * 864e5, d = ok ? C.describe(b[idx]) : null;
    return `<tr><td>${esc(r.name)}${r.ha || r.variety ? `<br><small>${[r.ha ? fmt(r.ha, 2) + ' ha' : '', r.variety ? esc(r.variety) : ''].filter(Boolean).join(' · ')}</small>` : ''}${(() => { const f = r.fieldId && S.fields.find(x => x.id === r.fieldId); return f && r.ha && Math.abs(f.areaHa - r.ha) / r.ha > 0.25 ? `<br><small class="neg">parcelle de ${fmt(f.areaHa, 2)} ha : vérifiez le rattachement</small>` : ''; })()}</td><td><select data-refield="${esc(r.id)}" style="min-height:34px;font-size:13px;min-width:130px;max-width:170px">${opts(r.fieldId)}</select></td><td>${frDate(r.date)}${ok ? `<br><small>${b.date.slice(0, 10) !== r.date ? 'S2 ' + frDate(b.date) + ' · ' : ''}${Math.round(b.valid * 100)} % visible</small>` : ''}</td><td>${fmt(r.value, U.d)}</td><td>${d && d.n ? fmt(d.mean, IDX[idx].d) : '–'}</td><td><button class="btn small danger" data-refdel="${esc(r.id)}" aria-label="Supprimer">✕</button></td></tr>`;
  }).join('')}</tbody></table>`;
}
$('refList').onchange = async e => {
  const id = e.target.dataset.refield; if (!id) return;
  const r = S.refs.find(x => x.id === id); if (r) { r.fieldId = e.target.value || null; r.sceneId = null; await saveRefs(); renderBio(); }
};
$('refList').onclick = async e => {
  const id = e.target.dataset.refdel; if (!id) return;
  S.refs = S.refs.filter(r => r.id !== id); await saveRefs(); renderBio(); showBio();
};
// pour chaque référence : image Sentinel-2 dégagée la plus proche de sa date (± 3 jours) sur sa parcelle
$('btnRefRun').onclick = async () => {
  const camp = bioCamp(), stage = bioStage(), crop = bioCrop(), unit = bioUnit();
  const list = (S.refs || []).filter(r => r.fieldId && r.camp === camp && r.stage === stage && (r.crop || 'colza') === crop && (r.unit || 'mv') === unit);
  const btn = $('btnRefRun'); btn.disabled = true; let ok = 0, i = 0; const miss = [];
  for (const r of list) {
    i++; status(`Images des références… ${i}/${list.length}`, i / list.length);
    const fl = S.fields.find(f => f.id === r.fieldId); if (!fl) continue;
    try {
      const g = fl.g, m = C.gridMask(g, fl.rings), bb = C.bboxOf(fl.rings), t0 = Date.parse(r.date);
      const tol = stage === 'FM' ? 5 : 10, a = new Date(t0 - tol * 864e5).toISOString().slice(0, 10), b2 = new Date(t0 + tol * 864e5).toISOString().slice(0, 10);
      const items = (await stacSearch(SRC.S2, bb, null, 95, `${a}T00:00:00Z/${b2}T23:59:59Z`)).filter(it => footprintContains(it, bb))
        .sort((p, q) => Math.abs(Date.parse(p.properties.datetime) - t0) - Math.abs(Date.parse(q.properties.datetime) - t0) || p.properties['eo:cloud_cover'] - q.properties['eo:cloud_cover']);
      // la date de la référence d'abord ; si la parcelle y est trop nuageuse, la plus dégagée des dates voisines
      let best = null;
      for (const it of items) {
        const res = await processBio(it, g, m); if (!res) continue;
        const dd = Math.abs(Date.parse(it.properties.datetime) - t0) / 864e5;
        // brume ou nuage fin non détecté : NDVI anormalement bas → la plus verte des dates dégagées est préférée
        // fin montaison : le blé change vite en avril, la date la plus proche compte davantage
        const nd = C.describe(res.ndvi).mean || 0, sc = res.valid - (stage === 'FM' ? 0.1 : 0.03) * dd + nd;
        if (res.valid >= 0.3 && (!best || sc > best.score)) best = { it, res, score: sc, nd };
      }
      let done = false;
      if (best) {
        const it = best.it, res = best.res;
        const old = (S.bioAll || []).find(x => x.fieldId === fl.id && x.camp === camp && x.stage === stage);
        const rec = { key: `${fl.id}|${camp}|${stage}`, fieldId: fl.id, camp, stage, v: 3, sceneId: it.id, date: it.properties.datetime, valid: res.valid, index: (old && old.index) || defaultIndex(stage), crop, variety: r.variety || (old && old.variety) || undefined, doseMoy: old && old.doseMoy, fm: old && old.fm, lai: res.lai, ndre: res.ndre, ndvi: res.ndvi, cire: res.cire, ccc: res.ccc };
        await DB.put('bio', rec);
        if (S.field && S.field.id === fl.id) S.bio = (S.bio || []).filter(x => x.key !== rec.key).concat(rec);
        r.sceneId = it.id; r.imgDate = it.properties.datetime; r.valid = res.valid; ok++; done = true;
      }
      if (!done) miss.push(`${r.name}${best ? ` (${Math.round(best.res.valid * 100)} % visible au mieux)` : ' (aucune image)'}`);
    } catch (err) { console.warn(err); miss.push(r.name); }
  }
  await saveRefs(); await refreshBioAll(); status(''); btn.disabled = false;
  renderBio(); showBio(); renderZones();
  flash(`${ok} parcelle(s) de référence calculée(s).${miss.length ? ` Pas d'image assez dégagée (± 10 jours) pour : ${miss.join(', ')}.` : ''}`, 9000);
};

// ---------- Export PDF des biomasses, parcelle par parcelle ----------
function loadScript(src) { return new Promise((res, rej) => { const e = document.createElement('script'); e.src = src; e.onload = res; e.onerror = () => rej(new Error('chargement de ' + src)); document.head.appendChild(e); }); }
// carte d'une parcelle sur un canevas : grille lissée, découpée au contour, échelle et nord
function fieldMapCanvas(f, grid, colorFn, box) {
  const g = f.g, Wm = (g.east - g.west) * g.mLon, Hm = (g.north - g.south) * g.mLat, sc = box / Math.max(Wm, Hm);
  const W = Math.max(10, Math.round(Wm * sc)), H = Math.max(10, Math.round(Hm * sc)), pad = 34;
  const cv = document.createElement('canvas'); cv.width = W + 2 * pad; cv.height = H + 2 * pad;
  const ctx = cv.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
  const small = document.createElement('canvas'); small.width = g.nx; small.height = g.ny;
  const sx = small.getContext('2d'), im = sx.createImageData(g.nx, g.ny);
  // pour le dessin seulement : les cellules vides du bord prennent la moyenne de leurs voisines (pas de liseré blanc)
  let gv = Float64Array.from(grid, v => Number.isFinite(v) ? v : NaN);
  for (let pass = 0; pass < 2; pass++) {
    const nv = gv.slice();
    for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) {
      const k = j * g.nx + i; if (Number.isFinite(gv[k])) continue;
      let s0 = 0, n0 = 0;
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) { const ii = i + di, jj = j + dj; if (ii < 0 || jj < 0 || ii >= g.nx || jj >= g.ny) continue; const v = gv[jj * g.nx + ii]; if (Number.isFinite(v)) { s0 += v; n0++; } }
      if (n0) nv[k] = s0 / n0;
    }
    gv = nv;
  }
  for (let k = 0; k < g.nx * g.ny; k++) { const c = Number.isFinite(gv[k]) ? colorFn(gv[k]) : null; if (!c) continue; im.data.set([c[0], c[1], c[2], 255], k * 4); }
  sx.putImageData(im, 0, 0);
  const P = (lon, lat) => [pad + (lon - g.west) * g.mLon * sc, pad + (g.north - lat) * g.mLat * sc];
  const path = () => { ctx.beginPath(); for (const r of f.rings) r.forEach((q, i) => { const [x, y] = P(q[0], q[1]); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }); ctx.closePath(); };
  ctx.save(); path(); ctx.fillStyle = '#e8e8e8'; ctx.fill('evenodd'); ctx.clip('evenodd');
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high'; ctx.drawImage(small, pad, pad, g.nx * g.cell * sc, g.ny * g.cell * sc); ctx.restore();
  path(); ctx.strokeStyle = '#333'; ctx.lineWidth = 2; ctx.stroke();
  // échelle (100, 200 ou 500 m) et nord
  const L = [50, 100, 200, 500, 1000].find(m => m * sc >= cv.width * 0.18) || 1000, x0 = pad, y0 = cv.height - 12;
  ctx.fillStyle = '#333'; ctx.fillRect(x0, y0 - 4, L * sc, 4); ctx.font = '13px sans-serif'; ctx.fillText(`${L} m`, x0 + L * sc + 6, y0);
  ctx.beginPath(); ctx.moveTo(cv.width - 18, 8); ctx.lineTo(cv.width - 24, 24); ctx.lineTo(cv.width - 12, 24); ctx.closePath(); ctx.fill(); ctx.fillText('N', cv.width - 22, 38);
  return cv;
}
$('btnBioPdf').onclick = async () => {
  const camp = bioCamp(), stage = bioStage(), crop = bioCrop(), BC = BCROP[crop], unitPref = bioUnit();
  if (BC.spring) return flash("Pas de biomasse d'ouverture du bilan pour une culture de printemps.");
  const btn = $('btnBioPdf'); btn.disabled = true;
  try {
    status('Préparation du PDF…');
    if (!window.jspdf) await loadScript('lib/jspdf.umd.min.js');
    await refreshBioAll();
    const items = [];
    for (const b of S.bioAll || []) {
      if (b.camp !== camp || b.stage !== stage || bCrop(b) !== crop) continue;
      const f = S.fields.find(x => x.id === b.fieldId); if (!f || !f.g) continue;
      const cal = bioCalOf(b, unitPref);
      const idx = idxOf(b);
      const bio = cal ? bioGrid(b, cal) : (b[idx] || b.lai), nG = cal && cal.unit !== 'dose' ? nGrid(b, cal) : null;
      const d = C.describe(bio), dn = nG ? C.describe(nG) : null, ha = f.g.cell * f.g.cell / 1e4 * d.n;
      items.push({ f, b, cal, idx, bio, nG, d, dn, ha });
    }
    if (!items.length) { status(''); btn.disabled = false; return flash(`Aucune parcelle de ${BC.label.toLowerCase()} calculée en ${STAGE[stage]} ${camp - 1}–${camp}.`, 7000); }
    items.sort((p, q) => p.f.name.localeCompare(q.f.name, 'fr'));
    const calOk = items.some(it => it.cal), U = BUNIT[(items.find(it => it.cal) || {}).cal?.unit || unitPref], isDose = calOk && U === BUNIT.dose;
    // échelle commune à toutes les parcelles (5–95 %) pour pouvoir les comparer
    const all = []; for (const it of items) if (!calOk || it.cal) for (const v of it.bio) if (Number.isFinite(v)) all.push(v);
    all.sort((p, q) => p - q);
    const lo = all[Math.floor(all.length * 0.05)] ?? 0, hi = Math.max(all[Math.floor(all.length * 0.95)] ?? 1, lo + 0.05);
    const colorFn = v => C.relColor(isDose ? 1 - (v - lo) / (hi - lo) : (v - lo) / (hi - lo));
    const unitTxt = calOk ? U.short : IDX[items[0].idx].label, dd = calOk ? U.d : IDX[items[0].idx].d;

    const { jsPDF } = window.jspdf, doc = new jsPDF({ unit: 'mm', format: 'a4' });
    // police standard du PDF : « ² » n'y est pas, on écrit m2 et R2
    const T0 = doc.text.bind(doc), clean = t => Array.isArray(t) ? t.map(clean) : String(t).replace(/²/g, '2').replace(/\u202f|\u00a0/g, ' ');
    doc.text = (t, ...a) => T0(clean(t), ...a);
    const PW = 210, M = 14, title = `${isDose ? "Dose d'azote fin montaison" : calOk ? 'Biomasse et azote absorbé' : 'Indice de végétation'} – ${BC.label} – ${stage === 'FM' ? 'récolte ' + camp : STAGE[stage] + ' ' + (camp - 1) + '–' + camp}`;
    const footer = () => { const n = doc.getNumberOfPages(); for (let i = 1; i <= n; i++) { doc.setPage(i); doc.setFontSize(8); doc.setTextColor(120); doc.text(`Carto Plaine · images Sentinel-2 (Copernicus) · export du ${new Date().toLocaleDateString('fr-FR')}`, M, 290); doc.text(`${i} / ${n}`, PW - M, 290, { align: 'right' }); } };
    const legend = (x, y, w) => {
      for (let i = 0; i < 50; i++) { const c = colorFn(lo + (hi - lo) * i / 49); doc.setFillColor(c[0], c[1], c[2]); doc.rect(x + w * i / 50, y, w / 50 + 0.2, 4, 'F'); }
      doc.setFontSize(8); doc.setTextColor(60); doc.text(fmt(lo, dd), x, y + 8); doc.text(fmt(hi, dd), x + w, y + 8, { align: 'right' }); doc.text(unitTxt, x + w / 2, y + 8, { align: 'center' });
    };
    // page de synthèse
    doc.setFontSize(15); doc.setTextColor(20); doc.text(title, M, 20, { maxWidth: PW - 2 * M });
    doc.setFontSize(9); doc.setTextColor(70);
    const c0 = (items.find(it => it.cal) || {}).cal;
    const calTxt = c0 && isDose ? `Calage sur ${c0.n} parcelles de référence${c0.from ? ` (récolte ${c0.from})` : ''}, R² ${fmt(c0.r2, 2)}, erreur moyenne ± ${fmt(c0.rmse, 0)} kg N/ha. Dose = ${fmt(c0.a, 1)} ${c0.b < 0 ? '−' : '+'} ${fmt(Math.abs(c0.b), 1)} × ${IDX[c0.index].label}, corrigée selon la variété. Conseil valable sans apport dans les 20 jours avant l'image et après au moins 15 mm de pluie depuis le dernier apport.`
      : c0 ? `Calage : ${c0.n} points${c0.from ? ` (campagne ${c0.from - 1}–${c0.from})` : ''}, R² ${fmt(c0.r2, 2)}, erreur moyenne ± ${fmt(c0.rmse, 2)} ${U.short}. Biomasse = ${fmt(c0.a, 3)} + ${fmt(c0.b, 3)} × ${IDX[c0.index].label}. Azote absorbé : ${nMethod(crop, c0.unit, stage)}.`
      : `Pas de calage : les valeurs sont l'indice ${IDX[items[0].idx].label} brut, utile pour comparer les zones mais pas en kg/m².`;
    doc.text(doc.splitTextToSize(calTxt, PW - 2 * M), M, 28);
    const head = isDose ? ['Parcelle', 'Surface', 'Image', 'Visible', 'Variété', 'Dose', 'Selon zones'] : calOk ? ['Parcelle', 'Surface', 'Image', 'Visible', 'Biomasse', 'N absorbé', 'N selon zones'] : ['Parcelle', 'Surface', 'Image', 'Visible', IDX[items[0].idx].label, 'Plage 5–95 %', ''];
    const head2 = isDose ? ['', 'ha', '', '', '', 'kg N/ha', 'kg N/ha'] : calOk ? ['', 'ha', '', '', U.short, 'kg N/ha', 'kg N/ha'] : ['', 'ha', '', '', 'moyen', '', ''];
    const cx = [M, 78, 96, 120, 138, 162, 182];
    let y = 44; doc.setFontSize(8.5); doc.setTextColor(20); doc.setFont(undefined, 'bold');
    head.forEach((h, i) => doc.text(h, cx[i], y)); doc.setFont(undefined, 'normal'); doc.setTextColor(110); head2.forEach((h, i) => doc.text(h, cx[i], y + 4)); doc.setTextColor(20);
    y += 4; doc.setDrawColor(180); doc.line(M, y + 1.5, PW - M, y + 1.5); y += 6;
    let sw = 0, sb = 0, sn = 0;
    for (const it of items) {
      if (y > 272) { doc.addPage(); y = 20; }
      const r10 = v => fmt(Math.round(v / 10) * 10, 0);
      const row = isDose && it.cal ? [it.f.name, fmt(it.ha, 2), frDate(it.b.date), `${Math.round(it.b.valid * 100)} %`, (it.b.variety || '–').slice(0, 12), r10(it.d.mean), `${r10(it.d.p5)}–${r10(it.d.p95)}`] : calOk && it.cal ? [it.f.name, fmt(it.ha, 2), frDate(it.b.date), `${Math.round(it.b.valid * 100)} %`, fmt(it.d.mean, dd), fmt(it.dn.mean, 0), `${fmt(it.dn.p5, 0)}–${fmt(it.dn.p95, 0)}`]
        : [it.f.name, fmt(it.ha, 2), frDate(it.b.date), `${Math.round(it.b.valid * 100)} %`, fmt(it.d.mean, dd), `${fmt(it.d.p5, dd)}–${fmt(it.d.p95, dd)}`, ''];
      row.forEach((v, i) => doc.text(String(v), cx[i], y, i === 0 ? { maxWidth: 60 } : undefined)); y += 5.5;
      if (it.cal) { sw += it.ha; sb += it.d.mean * it.ha; sn += (it.dn ? it.dn.mean : 0) * it.ha; }
    }
    if (calOk && sw) { doc.line(M, y - 3.5, PW - M, y - 3.5); doc.setFont(undefined, 'bold'); doc.text('Moyenne pondérée', M, y + 1); doc.text(fmt(sw, 2), cx[1], y + 1); if (isDose) doc.text(fmt(Math.round(sb / sw / 10) * 10, 0), cx[5], y + 1); else { doc.text(fmt(sb / sw, dd), cx[4], y + 1); doc.text(fmt(sn / sw, 0), cx[5], y + 1); } doc.setFont(undefined, 'normal'); y += 6; }
    // une demi-page par parcelle
    let slot = 2;
    for (const it of items) {
      if (slot === 2) { doc.addPage(); slot = 0; }
      const top = slot === 0 ? 16 : 150; slot++;
      doc.setFontSize(12); doc.setTextColor(20); doc.setFont(undefined, 'bold'); doc.text(it.f.name, M, top); doc.setFont(undefined, 'normal');
      doc.setFontSize(8.5); doc.setTextColor(80); doc.text(`${fmt(it.ha, 2)} ha · image Sentinel-2 du ${frDate(it.b.date)} · ${Math.round(it.b.valid * 100)} % de la parcelle visible`, M, top + 5);
      const cv = fieldMapCanvas(it.f, it.bio, colorFn, 560), r = cv.height / cv.width, mw = Math.min(110, 112 / r), mh = mw * r;
      doc.addImage(cv.toDataURL('image/png'), 'PNG', M, top + 8, mw, mh);
      const X = M + 118; let yy = top + 14;
      const kpi = (label, val) => { doc.setFontSize(8.5); doc.setTextColor(90); doc.text(label, X, yy); doc.setFontSize(13); doc.setTextColor(20); doc.text(val, X, yy + 6); yy += 14; };
      if (it.cal && isDose) {
        kpi('Dose conseillée (moyenne)', `${fmt(Math.round(it.d.mean / 10) * 10, 0)} kg N/ha`);
        kpi('Selon les zones (5–95 %)', `${fmt(Math.round(it.d.p5 / 10) * 10, 0)} – ${fmt(Math.round(it.d.p95 / 10) * 10, 0)} kg N/ha`);
        kpi('Variété', it.b.variety || 'non indiquée');
        kpi('Hétérogénéité (CV)', `${fmt(it.d.cv * 100, 0)} %`);
      } else if (it.cal) {
        if (it.cal.unit !== 'n') kpi(`Biomasse moyenne (${U.short})`, fmt(it.d.mean, dd));
        kpi('Azote absorbé moyen', `${fmt(it.dn.mean, 0)} kg N/ha`);
        kpi('Azote selon les zones (5–95 %)', `${fmt(it.dn.p5, 0)} – ${fmt(it.dn.p95, 0)} kg N/ha`);
        kpi('Hétérogénéité (CV)', `${fmt(it.d.cv * 100, 0)} %`);
      } else { kpi(`${IDX[it.idx].label} moyen`, fmt(it.d.mean, dd)); kpi('Plage (5–95 %)', `${fmt(it.d.p5, dd)} – ${fmt(it.d.p95, dd)}`); }
      // répartition de la surface en 5 classes de l'échelle commune
      const cls = [0, 0, 0, 0, 0]; let tot = 0;
      for (const v of it.bio) if (Number.isFinite(v)) { cls[Math.max(0, Math.min(4, Math.floor((v - lo) / (hi - lo) * 5)))]++; tot++; }
      doc.setFontSize(8.5); doc.setTextColor(90); doc.text('Répartition de la surface', X, yy); yy += 3;
      cls.forEach((n, i) => { const c = colorFn(lo + (hi - lo) * (i + 0.5) / 5), w = tot ? 50 * n / tot : 0; doc.setFillColor(c[0], c[1], c[2]); doc.rect(X, yy, Math.max(w, 0.3), 3.6, 'F'); doc.setTextColor(60); doc.setFontSize(7.5); doc.text(`${tot ? Math.round(100 * n / tot) : 0} %`, X + w + 2, yy + 3); yy += 5; });
      legend(X, yy + 3, 60);
    }
    footer();
    doc.save(stage === 'FM' ? `azote-fin-montaison-${crop}-${camp}.pdf` : `biomasse-${crop}-${stage === 'EH' ? 'entree' : 'sortie'}-hiver-${camp - 1}-${camp}.pdf`);
    status(''); flash(`PDF exporté : ${items.length} parcelle(s).`);
  } catch (err) { status(''); flash('Export PDF impossible : ' + err.message, 8000); console.error(err); }
  btn.disabled = false;
};

// céréales : valeur de référence sans pesée, selon le nombre de talles primaires
async function renderTalles() {
  let v = ''; try { const m = await DB.get('meta', `talles|${S.field.id}|${bioCamp()}|${bioStage()}`); v = m ? m.v : ''; } catch (e) {}
  $('bioTalles').value = v;
  $('bioTalRes').innerHTML = v === '' ? '<p class="hint">Indiquez le tallage moyen observé : c\'est la valeur par défaut du référentiel quand il n\'y a ni pesée ni analyse.</p>'
    : `<div class="kpi"><div><b>${TALLES_PI[+v]}</b><span>kg N/ha absorbés (référence)</span></div></div><p class="hint">Quantité d'azote absorbée par les céréales d'hiver à l'ouverture du bilan selon le nombre de talles primaires (référentiel GREN Nouvelle-Aquitaine, annexe 2.1.b, tableau 4, source Arvalis). Une seule valeur pour la parcelle : pour une carte, il faut des pesées.</p>`;
}
// synthèse : azote absorbé moyen par culture, sur toutes les parcelles calées de la campagne et du stade
function renderBioSum() {
  const camp = bioCamp(), stage = bioStage(), by = new Map();
  for (const b of S.bioAll || []) {
    if (b.camp !== camp || b.stage !== stage) continue;
    const f = S.fields.find(x => x.id === b.fieldId); if (!f) continue;
    const cal = bioCalOf(b, bCrop(b) === bioCrop() ? bioUnit() : null); if (!cal) continue;
    const d = C.describe(nGrid(b, cal)); if (!d.n) continue;
    const ha = f.g ? f.g.cell * f.g.cell / 10000 * d.n : 0, c = bCrop(b);
    if (!by.has(c)) by.set(c, { n: 0, ha: 0, sum: 0, lo: Infinity, hi: -Infinity });
    const o = by.get(c); o.n++; o.ha += ha; o.sum += d.mean * ha; o.lo = Math.min(o.lo, d.mean); o.hi = Math.max(o.hi, d.mean);
  }
  if (!by.size) { $('bioSum').innerHTML = ''; return; }
  $('bioSum').innerHTML = `<h2>Azote absorbé moyen par culture</h2><p class="hint">${STAGE[stage]} ${camp - 1}–${camp}, parcelles qui ont une image et un calage.</p>
    <div class="scroll"><table><thead><tr><th>Culture</th><th>Parcelles</th><th>ha</th><th>kg N/ha moyen</th><th>Écart entre parcelles</th></tr></thead><tbody>${[...by].map(([c, o]) => `<tr><td>${esc(BCROP[c].label)}</td><td>${o.n}</td><td>${fmt(o.ha, 1)}</td><td><b>${fmt(o.ha ? o.sum / o.ha : 0, 0)}</b></td><td>${o.n > 1 ? `${fmt(o.lo, 0)}–${fmt(o.hi, 0)}` : '–'}</td></tr>`).join('')}</tbody></table></div>`;
}

// ---------- Dose d'azote du colza : bilan du référentiel GREN Nouvelle-Aquitaine (annexe 2.4) ----------
// X = (Pf + Rf) − (Pi + Ri + M + Fleg + Fass + Mha + Nirr + Xa), Pf = b·y (b = 7 kg N/q, plafond 330), X plafonné à 250 kg N/ha.
// Pi : Nabs SH = MV SH × 65 ; Nabs EH = MV EH × 50 ; si Nabs SH < Nabs EH (gel) : Pi = Nabs SH + ½(Nabs EH − Nabs SH)/1,35.
const NDEF = { y: 35, deep: '1', ri: '', fleg: '0', fass: '0', mha: 0, xa: 0, nirr: 0 };
let ndoseState = null;
async function ndoseLoad() {
  const k = `ndose|${S.field.id}|${bioCamp()}`;
  if (ndoseState && ndoseState.k === k) return ndoseState;
  let m = null; try { m = await DB.get('meta', k); } catch (e) {}
  ndoseState = Object.assign({ k }, NDEF, m || {});
  return ndoseState;
}
async function ndoseSave() { try { await DB.put('meta', ndoseState); } catch (e) {} }
function ndoseTerms(p) {
  const deep = p.deep === '1', y = +p.y || 0;
  const Pf = Math.min(7 * y, 330), Rf = deep ? 30 : 15, Ri = p.ri !== '' && Number.isFinite(+p.ri) ? +p.ri : (deep ? 30 : 20), M = deep ? 40 : 20;
  const Fleg = p.fleg === '1' ? 25 : 0, Fass = p.fass === '1' ? 30 : 0;
  return { Pf, Rf, Ri, M, Fleg, Fass, Mha: +p.mha || 0, Nirr: +p.nirr || 0, Xa: +p.xa || 0 };
}
// azote absorbé du colza à un stade (kg N/ha), quelle que soit l'unité des pesées
function nAbsGrid(stage) {
  const b = (S.bio || []).find(x => x.camp === bioCamp() && x.stage === stage && bCrop(x) === 'colza'); if (!b) return null;
  const cal = bioCalOf(b, bioCrop() === 'colza' ? bioUnit() : null); return cal ? nGrid(b, cal) : null;
}
function ndoseGrid(p) {
  const sh = nAbsGrid('SH'); if (!sh) return null;
  const eh = nAbsGrid('EH'), T = ndoseTerms(p), n = sh.length;
  const X = new Float32Array(n).fill(NaN), Pi = new Float32Array(n).fill(NaN);
  let gel = 0, tot = 0;
  for (let k = 0; k < n; k++) {
    if (!S.mask[k] || !Number.isFinite(sh[k])) continue; tot++;
    const nsh = sh[k], neh = eh && Number.isFinite(eh[k]) ? eh[k] : NaN;
    let pi = nsh;
    if (Number.isFinite(neh) && nsh < neh) { pi = nsh + 0.5 * (neh - nsh) / 1.35; gel++; }
    Pi[k] = pi;
    X[k] = Math.min(250, Math.max(0, T.Pf + T.Rf - (pi + T.Ri + T.M + T.Fleg + T.Fass + T.Mha + T.Nirr + T.Xa)));
  }
  return { X, Pi, T, withEH: !!eh, gelShare: tot ? gel / tot : 0 };
}
async function renderNdose() {
  if (!S.field) return;
  const p = await ndoseLoad();
  $('ndY').value = p.y; $('ndDeep').value = p.deep; $('ndRi').value = p.ri; $('ndFleg').value = p.fleg; $('ndFass').value = p.fass; $('ndMha').value = p.mha; $('ndXa').value = p.xa; $('ndNirr').value = p.nirr;
  const r = ndoseGrid(p), T = ndoseTerms(p);
  $('ndTerms').textContent = `Besoin ${Math.round(T.Pf)} (7 kg N/q × ${p.y} q, plafond 330) + reliquat récolte ${T.Rf} − [azote absorbé + reliquat ${T.Ri} + minéralisation ${T.M}${T.Fleg ? ' + pois ' + T.Fleg : ''}${T.Fass ? ' + légumineuses ' + T.Fass : ''}${T.Mha ? ' + organique passé ' + T.Mha : ''}${T.Xa ? ' + organique ' + T.Xa : ''}${T.Nirr ? ' + irrigation ' + T.Nirr : ''}]`;
  if (!r) { $('ndRes').innerHTML = `<div class="empty">Il faut la carte de biomasse de <b>sortie d'hiver</b> calée par au moins 3 pesées : c'est elle qui donne l'azote absorbé. L'entrée d'hiver sert à corriger les pertes de feuilles par le gel.</div>`; $('btnNdose').disabled = true; $('btnNdoseRx').disabled = true; return; }
  const d = C.describe(r.X), dp = C.describe(r.Pi), ha = S.g.cell * S.g.cell / 10000;
  const total = Array.from(r.X).reduce((s, v) => s + (Number.isFinite(v) ? v * ha : 0), 0);
  $('ndRes').innerHTML = `<div class="kpi"><div><b>${fmt(d.mean, 0)}</b><span>kg N/ha en moyenne</span></div><div><b>${fmt(d.p5, 0)}–${fmt(d.p95, 0)}</b><span>plage (5–95 %)</span></div><div><b>${fmt(total, 0)}</b><span>kg N pour la parcelle</span></div></div>
    <p class="hint">Azote absorbé par le colza : ${fmt(dp.mean, 0)} kg N/ha en moyenne. ${r.withEH ? `Correction gel appliquée sur ${Math.round(r.gelShare * 100)} % de la parcelle (biomasse en baisse depuis l'entrée d'hiver).` : 'Pas de biomasse d\'entrée d\'hiver calée : calcul avec la sortie d\'hiver seule.'}</p>`;
  $('btnNdose').disabled = false; $('btnNdoseRx').disabled = false;
}
$('ndForm').oninput = async e => {
  const p = await ndoseLoad(), map2 = { ndY: 'y', ndDeep: 'deep', ndRi: 'ri', ndFleg: 'fleg', ndFass: 'fass', ndMha: 'mha', ndXa: 'xa', ndNirr: 'nirr' };
  const k = map2[e.target.id]; if (!k) return;
  p[k] = e.target.value; clearTimeout(ndoseSave.t); ndoseSave.t = setTimeout(ndoseSave, 400);
  renderNdose(); if (S.shown && S.shown.kind === 'ndose') showNdose();
};
async function showNdose() {
  const r = ndoseGrid(await ndoseLoad()); if (!r) return;
  const d = C.describe(r.X), lo = Math.floor(d.p5 / 10) * 10, hi = Math.max(lo + 10, Math.ceil(d.p95 / 10) * 10), fn = v => C.relColor(1 - (v - lo) / (hi - lo));
  S.shown = { kind: 'ndose' };
  showGrid(r.X, fn, { title: 'Dose d\'azote colza (kg N/ha)', fn, min: lo, max: hi, d: 0 });
}
$('btnNdose').onclick = showNdose;
// envoi vers la modulation : 4 zones de dose, dose moyenne de chaque zone arrondie à 5 kg
// carte de modulation (4 zones) à partir d'une grille de doses
async function rxFromGrid(X, label, step, min, max) {
  const k = 4, vals = Array.from(X).filter((v, i) => S.mask[i] && Number.isFinite(v)); if (vals.length < 4) return flash('Pas assez de valeurs pour faire des zones.');
  const centers = C.kmeans1d(vals, k);
  let cls = C.majorityFilter(C.classify(X, S.mask, centers), S.g, 2); cls = C.fillGaps(cls, S.mask, S.g);
  const st = C.zoneStats(cls, X, S.g, S.mask), R0 = v => Math.round(v / step) * step;
  const keepD = (S.zones && S.zones.drawn || []).filter(d => d.target >= 100), keepF = (S.zones && S.zones.defs || []).filter(d => d.id >= 100);
  S.zones = { fieldId: S.field.id, src: 'dose', srcLabel: label, k, centers, base: cls,
    defs: centers.map((c, i) => ({ id: i + 1, name: `Zone ${i + 1} · ${R0(c)} kg N`, color: C.relColor(1 - i / (k - 1)) })).concat(keepF), drawn: keepD };
  await saveZones();
  const rx = rxState(), oldD = rx.doses || {}; rx.type = 'N'; rx.name = label; rx.doses = {};
  for (const f of keepF) if (oldD[f.id] !== undefined) rx.doses[f.id] = oldD[f.id];
  for (let i = 1; i <= k; i++) rx.doses[i] = st[i] && st[i].n ? R0(st[i].mean) : R0(centers[i - 1]);
  rx.def = R0(C.describe(X).mean); rx.min = min; rx.max = max;
  await saveRx(); openTab('modulation'); renderRx(); rxSummary();
  flash('Carte de modulation azote préparée : vérifiez les doses par zone puis exportez.', 6000);
}
$('btnNdoseRx').onclick = async () => {
  const r = ndoseGrid(await ndoseLoad()); if (!r) return;
  const k = 4, vals = Array.from(r.X).filter((v, i) => S.mask[i]), centers = C.kmeans1d(vals, k);
  let cls = C.majorityFilter(C.classify(r.X, S.mask, centers), S.g, 2); cls = C.fillGaps(cls, S.mask, S.g);
  const st = C.zoneStats(cls, r.X, S.g, S.mask);
  S.zones = { fieldId: S.field.id, src: 'ndose', srcLabel: `Dose d'azote colza ${bioCamp()}`, k, centers, base: cls,
    defs: centers.map((c, i) => ({ id: i + 1, name: `Zone ${i + 1} · ${Math.round(c / 5) * 5} kg N`, color: C.relColor(1 - i / (k - 1)) })), drawn: [] };
  await saveZones();
  const rx = rxState(); rx.type = 'N'; rx.name = rx.name || 'Azote colza'; rx.doses = {};
  for (let i = 1; i <= k; i++) rx.doses[i] = st[i] && st[i].n ? Math.round(st[i].mean / 5) * 5 : Math.round(centers[i - 1] / 5) * 5;
  rx.def = Math.round(C.describe(r.X).mean / 5) * 5; rx.min = 0; rx.max = 250;
  await saveRx(); openTab('modulation'); renderRx(); rxSummary();
  flash('Carte de modulation azote préparée : vérifiez les doses par zone puis exportez.', 6000);
};

// saisie d'une pesée sur la carte
$('btnSample').onclick = () => {
  if (!S.field) return;
  S.sampling = true; S.samplePt = null; $('samplebar').classList.add('on'); $('sampleKg').value = '';
  $('sampleTxt').textContent = 'Touchez l\'endroit de la pesée'; map.getCanvas().style.cursor = 'crosshair';
  if (window.innerWidth < 760) $('map').scrollIntoView({ behavior: 'smooth' });
};
function sampleAt(lon, lat) {
  S.samplePt = [lon, lat];
  map.getSource('draw').setData({ type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [lon, lat] } }] });
  $('sampleTxt').textContent = BUNIT[bioUnit()].label; $('sampleKg').focus();
}
function endSample() { S.sampling = false; $('samplebar').classList.remove('on'); map.getCanvas().style.cursor = ''; map.getSource('draw').setData(EMPTY); }
$('sampleCancel').onclick = endSample;
$('sampleOk').onclick = async () => {
  const kg = parseFloat(String($('sampleKg').value).replace(',', '.'));
  if (!S.samplePt) { flash('Touchez d\'abord la carte à l\'endroit de la pesée.'); return; }
  const U = BUNIT[bioUnit()];
  if (!(kg >= 0 && kg < U.max)) { flash(`Indiquez une valeur en ${U.short} (entre 0 et ${U.max}).`); return; }
  const [lon, lat] = S.samplePt;
  const f = S.fields.find(x => C.pointInPolygon(lon, lat, x.rings)) || S.field;
  S.samples.push({ id: 'p' + Date.now().toString(36), fieldId: f.id, camp: bioCamp(), stage: bioStage(), crop: bioCrop(), unit: bioUnit(), lon, lat, kg, date: new Date().toISOString().slice(0, 10) });
  await saveSamples(); endSample(); await refreshBioAll(); renderBio(); showBio(); renderZones();
};
$('sampleList').onclick = async e => {
  const id = e.target.dataset.del; if (!id) return;
  S.samples = S.samples.filter(s => s.id !== id); await saveSamples(); renderBio(); showBio(); renderZones();
};
// import CSV des pesées : colonnes latitude, longitude, biomasse (kg/m²)
$('inSamples').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try {
    const { head, rows } = C.parseCsv(await f.text());
    const la = head.find(h => /^lat/i.test(h)), lo = head.find(h => /^(lon|lng|long)/i.test(h)), kg = head.find(h => /bio|kg|poids|masse|azote|^n$|valeur|ms|dose/i.test(h) && !/^(lat|lon|lng)/i.test(h));
    if (!la || !lo || !kg) throw new Error(`colonnes attendues : latitude, longitude, valeur (${BUNIT[bioUnit()].short})`);
    let n = 0;
    for (const r of rows) {
      if (!Number.isFinite(r[la]) || !Number.isFinite(r[lo]) || !Number.isFinite(r[kg])) continue;
      const fl = S.fields.find(x => C.pointInPolygon(r[lo], r[la], x.rings)); if (!fl) continue;
      S.samples.push({ id: 'p' + Date.now().toString(36) + n, fieldId: fl.id, camp: bioCamp(), stage: bioStage(), crop: bioCrop(), unit: bioUnit(), lon: r[lo], lat: r[la], kg: r[kg], date: new Date().toISOString().slice(0, 10) }); n++;
    }
    await saveSamples(); await refreshBioAll(); renderBio(); showBio(); renderZones();
    flash(`${n} mesure(s) importée(s) : ${BCROP[bioCrop()].label}, ${STAGE[bioStage()]} ${bioCamp()}, ${BUNIT[bioUnit()].short}.`);
  } catch (err) { flash('Pesées : ' + err.message, 8000); }
};

// ---------- Rendement ----------
let pendingYield = null;
$('inYield').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try {
    if (/\.jddm$/i.test(f.name) || (/\.zip$/i.test(f.name) && Object.keys((await JSZip.loadAsync(f)).files).some(n => /(^|\/)adm\/Catalog\.adm$|(^|\/)index\.vy1$|\.tlo$/i.test(n)))) { await importAdm(f); return; }
    status('Lecture du fichier…');
    let rows = [];
    if (/\.(csv|txt)$/i.test(f.name)) {
      const { head, rows: R } = C.parseCsv(await f.text());
      const la = head.find(h => /^lat/i.test(h)), lo = head.find(h => /^(lon|lng|long)/i.test(h));
      if (!la || !lo) throw new Error('colonnes Latitude / Longitude introuvables');
      rows = R.map(r => Object.assign({ __lon: r[lo], __lat: r[la] }, r));
    } else {
      let gj = /\.zip$/i.test(f.name) ? await shp(await f.arrayBuffer()) : JSON.parse(await f.text());
      if (Array.isArray(gj)) gj = { features: gj.flatMap(x => x.features) };
      for (const ft of gj.features || []) {
        const g = ft.geometry; if (!g) continue;
        let c = null;
        if (g.type === 'Point') c = g.coordinates;
        else if (g.type === 'Polygon') { const r = g.coordinates[0]; c = [r.reduce((a, p) => a + p[0], 0) / r.length, r.reduce((a, p) => a + p[1], 0) / r.length]; }
        else if (g.type === 'MultiPolygon') { const r = g.coordinates[0][0]; c = [r.reduce((a, p) => a + p[0], 0) / r.length, r.reduce((a, p) => a + p[1], 0) / r.length]; }
        if (c) rows.push(Object.assign({ __lon: c[0], __lat: c[1] }, ft.properties));
      }
    }
    rows = rows.filter(r => Number.isFinite(r.__lon) && Number.isFinite(r.__lat));
    if (!rows.length) throw new Error('aucun point lu');
    if (Math.abs(rows[0].__lon) > 180 || Math.abs(rows[0].__lat) > 90) throw new Error('coordonnées non géographiques : exportez le fichier en WGS84 (EPSG:4326)');
    const keys = Object.keys(rows[0]).filter(k => !k.startsWith('__') && rows.slice(0, 50).some(r => Number.isFinite(r[k])));
    const attr = C.guessYieldAttr(keys);
    // parcelle la plus probable
    const sample = rows.filter((_, i) => i % Math.max(1, Math.floor(rows.length / 300)) === 0);
    let bestF = null, bestN = 0;
    for (const fl of S.fields) {
      const b = C.bboxOf(fl.rings);
      const nIn = sample.filter(r => r.__lon >= b[0] && r.__lon <= b[2] && r.__lat >= b[1] && r.__lat <= b[3] && C.pointInPolygon(r.__lon, r.__lat, fl.rings)).length;
      if (nIn > bestN) { bestN = nIn; bestF = fl; }
    }
    const yr = (f.name.match(/20\d\d/) || [])[0] || (String(Object.values(rows[0]).find(v => /20\d\d-\d\d/.test(String(v))) || '').match(/20\d\d/) || [])[0] || String(new Date().getFullYear());
    pendingYield = { rows, keys, name: f.name };
    status('');
    $('yieldForm').innerHTML = `<div class="item" style="display:block;margin-top:10px"><b>${esc(f.name)}</b><small>${rows.length.toLocaleString('fr-FR')} points lus</small>
      <label for="yAttr">Colonne du rendement</label><select id="yAttr">${keys.map(k => `<option ${k === attr ? 'selected' : ''}>${esc(k)}</option>`).join('')}</select>
      <div class="row"><div><label for="yUnit">Unité du fichier</label><select id="yUnit"><option value="1">t/ha</option><option value="0.1">q/ha</option><option value="0.001">kg/ha</option></select></div>
      <div><label for="yYear">Année</label><input type="text" id="yYear" value="${esc(yr)}"></div></div>
      <div class="row"><div><label for="yCrop">Culture</label><input type="text" id="yCrop" placeholder="Blé, maïs semence…"></div>
      <div><label for="yField">Parcelle</label><select id="yField">${S.fields.map(fl => `<option value="${esc(fl.id)}" ${bestF && fl.id === bestF.id ? 'selected' : ''}>${esc(fl.name)}</option>`).join('')}</select></div></div>
      <p class="hint" id="yGuess"></p>
      <div class="row"><button class="btn" id="yGo">Nettoyer et importer</button><button class="btn ghost" id="yCancel">Annuler</button></div></div>`;
    const setGuess = () => { const g = C.guessUnitFactor(rows.slice(0, 2000).map(r => r[$('yAttr').value])); $('yUnit').value = String(g.f); $('yGuess').textContent = `Valeur médiane ${fmt(C.describe(rows.slice(0, 2000).map(r => r[$('yAttr').value])).median, 1)} : unité supposée ${g.unit}. Corrigez si besoin.`; };
    $('yAttr').onchange = setGuess; setGuess();
    if (!S.fields.length) $('yGuess').textContent += ' Importez d\'abord les parcelles.';
    $('yCancel').onclick = () => { pendingYield = null; $('yieldForm').innerHTML = ''; };
    $('yGo').onclick = importYield;
  } catch (err) { status(''); flash('Lecture impossible : ' + err.message, 8000); }
};
async function importYield() {
  const p = pendingYield; if (!p) return;
  const fl = S.fields.find(x => x.id === $('yField').value); if (!fl) { flash('Choisissez une parcelle.'); return; }
  const attr = $('yAttr').value, fac = +$('yUnit').value;
  const k0 = p.keys, spd = k0.find(k => /speed|vitesse/i.test(k)), hd = k0.find(k => /heading|track|^cap$|^dir/i.test(k));
  status('Nettoyage et interpolation…');
  await new Promise(r => setTimeout(r, 30));
  const pts = p.rows.map(r => ({ lon: r.__lon, lat: r.__lat, v: +r[attr] * fac, speed: spd ? +r[spd] : NaN, heading: hd ? +r[hd] : NaN, row: r }));
  const cl = C.cleanYield(pts);
  const g = fl.g, mask = C.gridMask(g, fl.rings);
  const inField = cl.points.filter(q => C.pointInPolygon(q.lon, q.lat, fl.rings));
  const grid = C.idwToGrid(inField, g, mask);
  const xy = new Float64Array(inField.length * 3); inField.forEach((q, i) => { xy[i * 3] = q.lon; xy[i * 3 + 1] = q.lat; xy[i * 3 + 2] = q.v; });
  const d = C.describe(grid);
  const extra = p.keys.filter(k => k !== attr && !/^(lat|lon|lng|long)|time|date|heure|^id$|^fid$|objectid|^x$|^y$|heading|^cap$|track|accum|cumul/i.test(k)).slice(0, 12);
  const known = k => /moist|humid/i.test(k) ? 'moist' : /speed|vitesse/i.test(k) ? 'speed' : /elev|alti/i.test(k) ? 'alt' : /width|largeur/i.test(k) ? 'width' : 'a:' + k;
  const getters = {}; for (const k of extra) { const kk = known(k); if (!getters[kk]) getters[kk] = q => q.row[k]; }
  const ex = buildLayers(inField, fl, getters);
  const rec = { layers: ex.layers, layerGrids: ex.grids, id: `${fl.id}|${Date.now()}`, fieldId: fl.id, name: p.name, year: $('yYear').value.trim(), crop: $('yCrop').value.trim(), unit: 't/ha', nRaw: p.rows.length, nKept: inField.length, reasons: cl.reasons, pts: xy, grid, mean: d.mean, created: Date.now() };
  await DB.put('yields', rec);
  pendingYield = null; $('yieldForm').innerHTML = ''; status('');
  if (!S.field || S.field.id !== fl.id) await selectField(fl.id); else { S.yields.unshift(rec); refreshAll(); }
  const y = S.yields.find(x => x.id === rec.id); if (y) showYield(y);
  flash(`${rec.nKept.toLocaleString('fr-FR')} points gardés sur ${rec.nRaw.toLocaleString('fr-FR')} · moyenne ${fmt(d.mean, 2)} t/ha.`, 6000);
}
// ---------- Import ADAPT (.jddm : export d'une console Case IH / New Holland converti au format ADAPT) ----------
const CROP_FR = { Rapeseed: ['Colza', 9], Canola: ['Colza', 9], Wheat: ['Blé', 15], 'Wheat Durum': ['Blé dur', 15], 'Durum Wheat': ['Blé dur', 15], Barley: ['Orge', 15], Sunflowers: ['Tournesol', 9], Sunflower: ['Tournesol', 9], Lupins: ['Lupin', 14], Triticale: ['Triticale', 15], 'Peas Field': ['Pois', 14], Peas: ['Pois', 14], Corn: ['Maïs', 15], 'Corn Grain': ['Maïs', 15], Maize: ['Maïs', 15], Soybeans: ['Soja', 14], Oats: ['Avoine', 15], 'Fava Beans': ['Féverole', 14], Rye: ['Seigle', 15] };
const cropFr = c => CROP_FR[c] || [c || '', NaN];
let pendingAdm = null;
async function importAdm(file) {
  status('Ouverture du fichier de la moissonneuse…', 0);
  const ops = await new Promise((res, rej) => {
    const w = new Worker('adm.js'), out = [];
    w.onmessage = e => {
      const m = e.data;
      if (m.type === 'progress') status(`Lecture des opérations de récolte… ${m.done}/${m.total}`, m.total ? m.done / m.total : 0);
      else if (m.type === 'op') { if (m.n) out.push(m); }
      else if (m.type === 'end') { w.terminate(); res(out); }
      else if (m.type === 'error') { w.terminate(); rej(new Error(m.message)); }
    };
    w.onerror = e => { w.terminate(); rej(new Error(e.message || 'lecteur ADAPT')); };
    w.postMessage({ file, centroids: S.fields.map(fl => { const b = C.bboxOf(fl.rings); return [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]; }) });
  });
  if (!ops.length) throw new Error('aucun point de récolte dans ce fichier');
  status('Rapprochement avec les parcelles…');
  const G = new Map();
  for (const o of ops) {
    const yr = o.t0 ? String(new Date(o.t0 * 1000).getFullYear()) : '';
    const k = `${o.field}|${o.crop}|${yr}`;
    if (!G.has(k)) G.set(k, { key: k, field: o.field, farm: o.farm, crop: o.crop, year: yr, ops: [] });
    G.get(k).ops.push(o);
  }
  const groups = [...G.values()].map(g => {
    g.n = g.ops.reduce((s, o) => s + o.n, 0);
    g.massKg = g.ops.reduce((s, o) => s + o.massKg, 0); g.areaM2 = g.ops.reduce((s, o) => s + o.areaM2, 0);
    const mw = g.ops.filter(o => Number.isFinite(o.moistMean)); const W = mw.reduce((s, o) => s + o.massKg, 0);
    g.moist = W ? mw.reduce((s, o) => s + o.moistMean * o.massKg, 0) / W : NaN;
    const t = g.ops.map(o => o.t0).filter(Boolean); g.t0 = t.length ? Math.min(...t) : null;
    // parcelle de Carto Plaine qui contient le plus de points
    const step = Math.max(1, Math.floor(g.n / 400)), smp = [];
    let k = 0; for (const o of g.ops) for (let i = 0; i < o.n; i++, k++) if (k % step === 0) smp.push([o.lon[i], o.lat[i]]);
    let best = null, bn = 0;
    for (const fl of S.fields) {
      const b = C.bboxOf(fl.rings);
      const c = smp.filter(p => p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3] && C.pointInPolygon(p[0], p[1], fl.rings)).length;
      if (c > bn) { bn = c; best = fl; }
    }
    g.target = best && bn >= smp.length * 0.3 ? best.id : ((S.fields.find(fl => fl.id === slug(g.field)) || {}).id || '');
    g.share = smp.length ? bn / smp.length : 0;
    return g;
  }).sort((p, q) => q.year.localeCompare(p.year) || p.field.localeCompare(q.field, 'fr'));
  pendingAdm = { name: file.name, groups };
  status('');
  renderAdmForm();
}
function renderAdmForm() {
  const P = pendingAdm, opts = '<option value="">— ne pas importer —</option>' + S.fields.map(fl => `<option value="${esc(fl.id)}">${esc(fl.name)}</option>`).join('');
  const nOk = P.groups.filter(g => g.target).length;
  $('yieldForm').innerHTML = `<div class="item" style="display:block;margin-top:10px"><b>${esc(P.name)}</b><small>${P.groups.length} récoltes (parcelle, culture, année) · ${P.groups.reduce((s, g) => s + g.n, 0).toLocaleString('fr-FR')} points · ${nOk} rattachée(s) à une parcelle</small>
    <label class="chk"><input type="checkbox" id="admNorm" checked> Rendement aux normes d'humidité (colza et tournesol 9 %, céréales 15 %, protéagineux 14 %)</label>
    <div class="scroll"><table class="stack"><thead><tr><th></th><th>Récolte</th><th>Brut</th><th>Parcelle Carto Plaine</th></tr></thead><tbody>
    ${P.groups.map((g, i) => `<tr><td><input type="checkbox" data-adm="${i}" ${g.target ? 'checked' : ''} aria-label="Importer"></td><td><b>${esc(g.field)}</b> · ${esc(cropFr(g.crop)[0])} ${esc(g.year || 'année ?')}<br><small>${g.n.toLocaleString('fr-FR')} pts · ${fmt(g.areaM2 / 1e4, 1)} ha</small></td><td>${fmt(g.massKg / g.areaM2 * 10, 2)} t/ha<br><small>${fmt(g.moist, 1)} % hum.</small></td><td><select data-admf="${i}" style="min-height:36px;font-size:14px">${opts}</select></td></tr>`).join('')}
    </tbody></table></div>
    <p class="hint">Rattachement automatique : la parcelle qui contient le plus de points. Les récoltes sans parcelle sont ignorées : importez d'abord les contours (Carnet ou AgOpenGPS) pour les rattacher.</p>
    <div class="row"><button class="btn" id="admGo">Importer la sélection</button><button class="btn ghost" id="admCancel">Annuler</button></div></div>`;
  P.groups.forEach((g, i) => { const s = document.querySelector(`[data-admf="${i}"]`); s.value = g.target; });
  $('yieldForm').onchange = e => {
    const i = e.target.dataset.admf; if (i === undefined) return;
    P.groups[i].target = e.target.value; document.querySelector(`[data-adm="${i}"]`).checked = !!e.target.value;
  };
  $('admCancel').onclick = () => { pendingAdm = null; $('yieldForm').innerHTML = ''; $('yieldForm').onchange = null; };
  $('admGo').onclick = importAdmSelection;
}
async function importAdmSelection() {
  const P = pendingAdm; if (!P) return;
  const norm = $('admNorm').checked;
  const picked = P.groups.filter((g, i) => document.querySelector(`[data-adm="${i}"]`).checked && g.target);
  if (!picked.length) { flash('Aucune récolte sélectionnée avec une parcelle.'); return; }
  // plusieurs noms de parcelle de la console peuvent correspondre à la même parcelle : on les cumule
  const M = new Map();
  for (const g of picked) {
    const k = `${g.target}|${g.crop}|${g.year}`;
    if (!M.has(k)) M.set(k, Object.assign({}, g, { ops: [], fields: [], massKg: 0, areaM2: 0, mw: 0, ms: 0, t0: null }));
    const m = M.get(k);
    m.ops.push(...g.ops); m.fields.push(g.field); m.massKg += g.massKg; m.areaM2 += g.areaM2;
    if (Number.isFinite(g.moist)) { m.ms += g.moist * g.massKg; m.mw += g.massKg; }
    if (g.t0 && (!m.t0 || g.t0 < m.t0)) m.t0 = g.t0;
  }
  const sel = [...M.values()].map(m => Object.assign(m, { field: m.fields.join(' + '), moist: m.mw ? m.ms / m.mw : NaN }));
  let k = 0, last = null;
  for (const g of sel) {
    k++; status(`Nettoyage et carte de rendement… ${k}/${sel.length} (${g.field})`, k / sel.length);
    await new Promise(r => setTimeout(r, 0));
    const fl = S.fields.find(x => x.id === g.target); if (!fl) continue;
    const [crop, hstd] = cropFr(g.crop);
    const pts = [];
    for (const o of g.ops) for (let i = 0; i < o.n; i++) {
      let v = o.wet[i] / 1000;
      if (norm && Number.isFinite(hstd) && Number.isFinite(o.moist[i]) && o.moist[i] > 0 && o.moist[i] < 60) v *= (100 - o.moist[i]) / (100 - hstd);
      pts.push({ lon: o.lon[i], lat: o.lat[i], v, wet: o.wet[i] / 1000, moist: o.moist[i], speed: o.speed[i], heading: o.heading[i], alt: o.alt ? o.alt[i] : NaN, width: o.width ? o.width[i] : NaN, fuel: o.fuel ? o.fuel[i] : NaN });
    }
    const cl = C.cleanYield(pts);
    const mask = C.gridMask(fl.g, fl.rings);
    const inF = cl.points.filter(q => C.pointInPolygon(q.lon, q.lat, fl.rings));
    if (inF.length < 20) continue;
    const grid = C.idwToGrid(inF, fl.g, mask), d = C.describe(grid);
    const xy = new Float64Array(inF.length * 3); inF.forEach((q, i) => { xy[i * 3] = q.lon; xy[i * 3 + 1] = q.lat; xy[i * 3 + 2] = q.v; });
    const nf = norm && Number.isFinite(hstd) && Number.isFinite(g.moist) ? (100 - g.moist) / (100 - hstd) : 1;
    const ex = buildLayers(inF, fl, { wet: q => q.wet, moist: q => q.moist, speed: q => q.speed, alt: q => q.alt, width: q => q.width, fuel: q => q.fuel });
    const rec = { layers: ex.layers, layerGrids: ex.grids, id: `adm|${fl.id}|${slug(crop)}|${g.year}`, fieldId: fl.id, source: 'ADAPT', name: P.name, srcField: g.field, date: g.t0 ? new Date(g.t0 * 1000).toISOString().slice(0, 10) : '', year: g.year, crop, unit: 't/ha',
      normalized: norm && Number.isFinite(hstd), hstd, tonnes: g.massKg / 1000 * nf, ha: g.areaM2 / 1e4, moist: g.moist, nRaw: pts.length, nKept: inF.length, reasons: cl.reasons, pts: xy, grid, mean: d.mean, created: Date.now() };
    await DB.put('yields', rec); last = rec;
  }
  pendingAdm = null; $('yieldForm').innerHTML = ''; $('yieldForm').onchange = null; status('');
  if (last) { if (!S.field || S.field.id !== last.fieldId) await selectField(last.fieldId); else { S.yields = (await DB.byField('yields', S.field.id)).sort((a, b2) => String(b2.date || b2.year).localeCompare(String(a.date || a.year))); refreshAll(); } const y = S.yields.find(x => x.id === last.id); if (y) { openTab('rendement'); showYield(y); } }
  flash(`${sel.length} carte(s) de rendement créée(s) à partir de ${picked.length} récolte(s).`, 6000);
}
function yieldLabel(y) { return `Rendement ${y.date ? frDate(y.date) : y.year}${y.crop ? ' ' + y.crop : ''}`; }
function showYield(y) {
  const key = S.yvar && (S.yvar === 'yield' || (y.layers && y.layers[S.yvar])) ? S.yvar : 'yield';
  const base = key === 'yield' ? y.grid : y.layerGrids[key], info = varInfo(key);
  const fine = fineYieldGrid(y, key), vals = fine ? fine.grid : base;
  const d = C.describe(key === 'yield' ? y.grid : base);
  const lo = key === 'yield' ? d.p5 : d.p5, hi = d.p95 > lo ? d.p95 : lo + 1;
  const fn = key === 'yield' || key === 'wet' ? v => C.relColor((v - lo) / (hi - lo)) : key === 'alt' ? v => C.terrainColor((v - lo) / (hi - lo)) : v => C.seqColor((v - lo) / (hi - lo));
  S.shown = { kind: 'yield', id: y.id, key, lid: 'y:' + y.id + (key === 'yield' ? '' : '|' + key) };
  showGrid(vals, fn, { title: `${info.label} · ${yieldLabel(y).replace(/^Rendement /, '')}${info.unit ? ` (${info.unit})` : ''}`, fn, min: lo, max: hi, d: info.d }, fine ? { grid: fine.g } : {});
  renderYields();
}
function renderYieldVars() {
  const y = S.shown && S.shown.kind === 'yield' ? S.yields.find(x => x.id === S.shown.id) : null;
  const keys = y ? ['yield'].concat(Object.keys(y.layers || {})) : [];
  $('yieldVarBox').hidden = !y || keys.length < 2;
  if (!y) return;
  $('yieldVar').innerHTML = keys.map(k => { const i = varInfo(k); return `<option value="${esc(k)}">${esc(i.label)}${i.unit ? ` (${esc(i.unit)})` : ''}</option>`; }).join('');
  $('yieldVar').value = S.shown.key || 'yield';
}
$('yieldVar').onchange = () => { S.yvar = $('yieldVar').value; const y = S.yields.find(x => x.id === S.shown.id); if (y) showYield(y); };
// onglet Cartes : toutes les cartes de la parcelle sauf les images satellite, rangées par rubrique
function showLayerMain(l) {
  if (l.id.startsWith('y:')) { const [yid, key] = l.id.slice(2).split('|'); const y = S.yields.find(x => x.id === yid || l.id.startsWith('y:' + x.id)); if (y) { S.yvar = key || 'yield'; showYield(y); S.shown.lid = l.id; renderMapList(); return; } }
  if (l.kind === 'zones') { showZones(); S.shown = { kind: 'layer', lid: l.id }; renderMapList(); return; }
  if (l.defs) { const m = new Map(l.defs.map(d => [d.id, d.color])), fn = v => Number.isFinite(v) ? m.get(v) || [190, 190, 190] : null; S.shown = { kind: 'layer', lid: l.id }; showGrid(l.grid, fn, { title: l.label, classes: l.defs.map(d => ({ color: d.color, label: d.name })) }); renderMapList(); return; }
  const { fn, lo, hi } = cmpColor(l);
  S.shown = { kind: 'layer', lid: l.id };
  showGrid(l.grid, fn, { title: l.label, fn, min: lo, max: hi, d: l.d });
  renderMapList();
}
function renderMapList() {
  const el = $('mapList'); if (!el) return;
  if (!S.field) { el.innerHTML = '<div class="empty">Sélectionnez une parcelle.</div>'; return; }
  const L = layersOfField().filter(l => !/^(s|p):/.test(l.id)); S.mapL = L;
  if (!L.length) { el.innerHTML = '<div class="empty">Pas encore de carte : importez un rendement ou calculez une biomasse.</div>'; return; }
  const G = new Map(); for (const l of L) { const [g, t] = layerGroup(l); if (!G.has(g)) G.set(g, []); G.get(g).push([l, t]); }
  const cur = S.shown && S.shown.lid;
  S.mapOpen = S.mapOpen || {};
  el.innerHTML = [...G].map(([g, items], i) => `<details class="mgrp" data-g="${esc(g)}"${S.mapOpen[g] ?? (i === 0 || items.some(([l]) => l.id === cur)) ? ' open' : ''}><summary>${esc(g)} <small style="font-weight:400;color:var(--mute)">· ${items.length}</small></summary>${items.map(([l, t]) => `<div class="item${l.id === cur ? ' on' : ''}" data-lid="${esc(l.id)}"><div class="grow">${esc(t)}</div></div>`).join('')}</details>`).join('');
}
$('mapList').addEventListener('toggle', e => { const d = e.target.closest('.mgrp'); if (d) S.mapOpen[d.dataset.g] = d.open; }, true);
$('mapList').onclick = e => { const it = e.target.closest('[data-lid]'); if (!it) return; const l = (S.mapL || []).find(x => x.id === it.dataset.lid); if (l) showLayerMain(l); };
function renderYields() {
  renderMapList();
  renderYieldVars();
  $('yieldList').innerHTML = !S.field ? '<div class="empty">Sélectionnez une parcelle pour voir ses cartes.</div>'
    : S.yields.length ? S.yields.map(y => { const r = y.reasons || {}; return `<div class="item ${S.shown && S.shown.id === y.id ? 'on' : ''}" data-id="${esc(y.id)}"><div class="grow"><b>${esc(yieldLabel(y))}</b><small>${y.carnet ? `${fmt(y.mean, 2)} t/ha · ${fmt(y.tonnes, 1)} t sur ${fmt(y.ha, 2)} ha${Number.isFinite(y.moist) ? ` · ${fmt(y.moist, 1)} % hum.` : ''} · YieldFlo, via le Carnet` : `${fmt(y.mean, 2)} t/ha${y.normalized ? ` aux normes (${y.hstd} %)` : ''}${Number.isFinite(y.moist) && y.source === 'ADAPT' ? ` · ${fmt(y.moist, 1)} % hum. récolte` : ''}${y.srcField ? ` · console : ${esc(y.srcField)}` : ''} · ${y.nKept.toLocaleString('fr-FR')} / ${y.nRaw.toLocaleString('fr-FR')} points gardés · retirés : ${r.nul || 0} nuls, ${(r.vitesse || 0) + (r.virage || 0)} arrêts/virages, ${(r.aberrant || 0) + (r.local || 0)} aberrants`}</small></div>${y.carnet ? '' : '<button class="btn small danger" data-act="del">✕</button>'}</div>`; }).join('')
      : '<div class="empty">Aucune carte de rendement pour cette parcelle.</div>';
}
$('yieldList').onclick = async e => {
  const it = e.target.closest('.item'); if (!it) return;
  const y = S.yields.find(x => x.id === it.dataset.id); if (!y) return;
  if (e.target.dataset.act === 'del') {
    if (e.target.dataset.sure !== '1') { e.target.dataset.sure = '1'; e.target.textContent = 'Confirmer'; return; }
    await DB.del('yields', y.id); S.yields = S.yields.filter(x => x !== y); if (S.shown && S.shown.id === y.id) hideGrid(); refreshAll(); return;
  }
  showYield(y);
};

// ---------- Zones ----------
// grille calculée seulement quand on l'affiche (les couches de biomasse, d'INN et de potentiel coûtent cher)
function lazyL(o, fn) { let g = null; Object.defineProperty(o, 'grid', { enumerable: true, get() { return g || (g = fn()); } }); return o; }
const memo = fn => { let v; return () => v || (v = fn()); };
// menus de cartes regroupés : une rubrique par récolte (toutes ses couches dedans), par campagne de biomasse, etc.
function layerGroup(l) {
  const id = l.id, cp = c => `${c - 1}–${c}`;
  if (id.startsWith('p:')) return ['NDVI au pic (chaque année)', l.label];
  if (id.startsWith('s:')) { const m = l.label.match(/(\d{2})\/(\d{2})\/(\d{4})/); return [`Images satellite ${m ? m[3] : ''}`.trim(), l.label]; }
  if (id.startsWith('y:')) {
    const y = S.yields.find(x => id === 'y:' + x.id || id.startsWith('y:' + x.id + '|')), t = y ? yieldLabel(y).replace(/^Rendement /, '') : '';
    return [`Récolte ${t}`, l.short || l.label.replace(' · ' + t, '').replace(t, '').replace(/\s+\(/, ' (').trim()];
  }
  const b = /^(b|n|l|cv|cn|i|q|id):/.test(id) && (S.bio || []).find(x => id.endsWith(':' + x.key));
  if (b) return [`Biomasse ${cp(b.camp)} · ${STAGE[b.stage]}`, l.label.replace(` ${STAGE[b.stage]}`, '').replace(` ${b.camp}`, '').replace(/ (fin montaison|couvert)/, '')];
  if (id.startsWith('fs:')) return ['Cartes Farmstar', l.label];
  if (id.startsWith('el:')) return ['Relief (AgOpenGPS)', l.label];
  if (id.startsWith('vm:')) return [l.vmap ? l.vmap.name : 'Cartes importées', l.label];
  if (id.startsWith('so:')) return [`Analyses de sol${l.soil && l.soil.name ? ' · ' + l.soil.name : ''}`, l.label];
  if (id.startsWith('ap:')) return [`Application ${frDate(l.app.date)}${l.app.prescription ? ' · carte ' + l.app.prescription : ''}`, l.short];
  if (id === 'pot' || id === 'potsd') return ['Potentiel sur plusieurs années', l.label];
  return ['Zones et modulation', l.label];
}
function layerOptions(L) {
  const G = new Map();
  for (const l of L) { const [g, t] = layerGroup(l); if (!G.has(g)) G.set(g, []); G.get(g).push(`<option value="${esc(l.id)}">${esc(t)}</option>`); }
  return [...G].map(([g, o]) => `<optgroup label="${esc(g)}">${o.join('')}</optgroup>`).join('');
}
function layersOfField() {
  const L = [];
  for (const p of S.peaks || []) L.push({ id: 'p:' + p.year, label: `NDVI au pic ${p.year} (${frDate(p.date)})`, grid: p.grid, kind: 'ndvi', d: 2 });
  for (const s of S.scenes.slice().reverse()) if (s.valid >= 0.8) L.push({ id: 's:' + s.key, label: sceneLabel(s), grid: s.grid, kind: 'ndvi', d: 2 });
  for (const y of S.yields) { L.push({ id: 'y:' + y.id, short: 'Rendement (t/ha)', label: yieldLabel(y) + ' (t/ha)', grid: y.grid, kind: 'yield', d: 2 }); for (const [k, gr] of Object.entries(y.layerGrids || {})) { const i = varInfo(k); L.push({ id: 'y:' + y.id + '|' + k, short: `${i.label}${i.unit ? ` (${i.unit})` : ''}`, label: `${i.label} · ${yieldLabel(y).replace(/^Rendement /, '')}${i.unit ? ` (${i.unit})` : ''}`, grid: gr, kind: 'yield', d: i.d }); } }
  for (const b of (S.bio || []).slice().sort((p, q) => q.date.localeCompare(p.date))) {
    const cal = bioCalOf(b);
    if (cal) {
      if (cal.unit === 'dose') L.push(lazyL({ id: 'b:' + b.key, label: `Dose azote ${STAGE[b.stage]} ${b.camp} (kg N/ha)`, kind: 'bio', d: 0, inv: true }, () => bioGrid(b, cal)));
      else {
        if (cal.unit !== 'n') L.push(lazyL({ id: 'b:' + b.key, label: `Biomasse ${STAGE[b.stage]} ${b.camp} (${BUNIT[cal.unit].short})`, kind: 'bio', d: BUNIT[cal.unit].d }, () => bioGrid(b, cal)));
        L.push(lazyL({ id: 'n:' + b.key, label: `Azote absorbé ${STAGE[b.stage]} ${b.camp} (kg N/ha)`, kind: 'bio', d: 0 }, () => nGrid(b, cal)));
      }
    }
    L.push({ id: 'l:' + b.key, label: `LAI ${STAGE[b.stage]} ${b.camp}`, grid: b.lai, kind: 'lai', d: 2 });
    if (b.stage === 'CV') { const cg = memo(() => coverGrids(b, bioCal(b.camp, 'CV', idxOf(b), 'couvert', 'ms'))), dt = frDate(b.date); L.push(lazyL({ id: 'cv:' + b.key, label: `Biomasse couvert ${dt} (t MS/ha)`, kind: 'bio', d: 1 }, () => cg().MS)); if (b.ccc) L.push(lazyL({ id: 'cn:' + b.key, label: `Azote absorbé couvert ${dt} (kg N/ha)`, kind: 'bio', d: 0 }, () => cg().QN)); }
    if (b.stage === 'FM' && b.ccc) {
      const ig = memo(() => innGrids(b));
      L.push(lazyL({ id: 'i:' + b.key, label: `INN fin montaison ${b.camp}`, kind: 'bio', d: 2 }, () => ig().INN)); L.push(lazyL({ id: 'q:' + b.key, label: `Azote absorbé fin montaison ${b.camp} (kg N/ha)`, kind: 'bio', d: 0 }, () => ig().QN)); L.push(lazyL({ id: 'id:' + b.key, label: `Dose INN fin montaison ${b.camp} (kg N/ha)`, kind: 'bio', d: 0, inv: true }, () => ig().D));
    }
  }
  // applications réelles (RateController, lues par le Carnet sur la tablette)
  const fa = S.field && S.field.carnetId && CARNET.data ? (CARNET.data.applications || []).filter(a => a.fieldId === S.field.carnetId && a.grid && a.grid.v) : [];
  for (const a of fa.sort((p, q) => String(q.date).localeCompare(String(p.date)))) L.push(lazyL({ id: 'ap:' + a.id, label: `Dose appliquée ${a.product || ''} ${frDate(a.date)} (${a.unit || 'L/ha'})`, short: `Dose appliquée ${a.product || ''} (${a.unit || 'L/ha'})`, app: a, kind: 'bio', d: 1 }, () => carnetGrid(a, S.g, S.mask)));
  for (const m of (S.vmaps || []).filter(x => S.field && x.fieldId === S.field.id && x.layers)) m.layers.forEach((l, i) => { if (l.grid && l.grid.length === S.g.nx * S.g.ny) L.push({ id: `vm:${m.k}|${i}`, label: l.label, grid: Float32Array.from(l.grid, (x, k) => S.mask[k] ? x : NaN), kind: 'vmap', d: 0, vmap: m }); });
  for (const m of (S.soils || []).filter(x => S.field && x.fieldId === S.field.id && x.vars)) {
    for (const v of SOIL_VARS) { const gr = m.vars[v.k]; if (gr && gr.length === S.g.nx * S.g.ny) L.push({ id: `so:${m.k}|${v.k}`, label: v.label, grid: Float32Array.from(gr, (x, k) => S.mask[k] ? x : NaN), kind: 'soil', d: v.d, inv: v.inv, soil: m }); }
    if (m.prof && m.prof.length === S.g.nx * S.g.ny && m.profNames && m.profNames.length) L.push({ id: `so:${m.k}|prof`, label: 'Type de sol', grid: Float32Array.from(m.prof, (x, k) => S.mask[k] && x > 0 ? x : NaN), kind: 'soilcat', d: 0, soil: m, defs: m.profNames.map((n, i) => ({ id: i + 1, name: n, color: SOIL_COLORS[i % SOIL_COLORS.length] })) });
  }
  for (const m of (S.elevs || []).filter(x => S.field && x.fieldId === S.field.id && x.grid && x.grid.length === S.g.nx * S.g.ny)) {
    const zg = Float32Array.from(m.grid, (v, k) => S.mask[k] ? v : NaN), d = C.describe(zg);
    L.push({ id: 'el:z', label: 'Altitude AgOpenGPS (m)', grid: zg, kind: 'relief', d: 1 });
    L.push(lazyL({ id: 'el:r', label: 'Relief relatif (m, 0 = médiane)', kind: 'relief', d: 1 }, () => zg.map(v => v - d.median)));
    L.push(lazyL({ id: 'el:s', label: 'Pente (%)', kind: 'relief', d: 1, inv: true }, () => C.slopeGrid(zg, S.g)));
  }
  for (const m of S.fsmaps.filter(x => S.field && x.fieldId === S.field.id)) L.push({ id: 'fs:' + m.k, label: `Carte Farmstar fin montaison ${m.camp} (kg N/ha)`, grid: m.grid, kind: 'bio', d: 0, inv: true });
  if (potYears().length >= 2) {
    const sel = S.zones && S.zones.pot ? new Set(S.zones.pot.years) : null, pc = memo(() => potCompute(sel));
    const tag = sel ? ` (${S.zones.pot.years.length} années${S.zones.pot.crop ? ', ' + S.zones.pot.crop : ''})` : ` (${potYears().length} années)`;
    L.push(lazyL({ id: 'pot', label: `Potentiel pluriannuel${tag} (% de la moyenne)`, kind: 'pot', d: 0 }, () => pc().P.map(v => v * 100)));
    L.push(lazyL({ id: 'potsd', label: `Écart entre années${tag} (± %)`, kind: 'pot', d: 0, inv: true }, () => pc().SD.map(v => v * 100)));
  }
  return L;
}
function composeZones(z) {
  const grid = new Int16Array(z.base);
  for (const d of z.drawn || []) C.burnPolygon(grid, S.g, S.mask, d.rings, d.target);
  return grid;
}
function zoneDefs(z) {
  const defs = (z.defs || []).slice(), grid = composeZones(z);
  if (grid.some((v, k) => S.mask[k] && v === 0)) defs.push({ id: 0, name: 'Reste de la parcelle', color: [190, 190, 190] });
  return defs;
}
async function saveZones() { S.zones.fieldId = S.field.id; await DB.put('zones', S.zones); }
$('btnZones').onclick = async () => {
  const L = layersOfField(), src = L.find(l => l.id === $('zSrc').value);
  if (!src) { flash('Choisissez une couche source.'); return; }
  const k = +$('zK').value, centers = C.kmeans1d(Array.from(src.grid).filter((v, i) => S.mask[i]), k);
  if (centers.length < k) { flash('Pas assez de données pour créer les zones.'); return; }
  let cls = C.classify(src.grid, S.mask, centers);
  if ($('zSmooth').checked) cls = C.majorityFilter(cls, S.g, 2);
  cls = C.fillGaps(cls, S.mask, S.g);
  const names = { 3: ['faible', 'moyenne', 'forte'], 4: ['faible', 'moyenne −', 'moyenne +', 'forte'], 5: ['très faible', 'faible', 'moyenne', 'forte', 'très forte'] }[k];
  const keepDrawn = (S.zones && S.zones.drawn || []).filter(d => d.target >= 100);
  const oldDefs = (S.zones && S.zones.defs || []).filter(d => d.id >= 100);
  S.zones = { fieldId: S.field.id, src: src.id, srcLabel: src.label, k, centers, base: cls, defs: names.map((n, i) => ({ id: i + 1, name: `Zone ${i + 1} · ${n}`, color: C.classColor(i + 1, k), center: centers[i] })).concat(oldDefs), drawn: keepDrawn };
  await saveZones(); showZones(); renderZones(); renderRx();
};
// ---------- Zones de potentiel sur plusieurs années ----------
// Une entrée par campagne : rendement(s) de l'année, complété(s) par le NDVI au pic là où le rendement manque.
// Chaque année est ramenée à sa médiane (1 = moyenne parcelle) : les cultures deviennent comparables.
// Le NDVI, moins contrasté que le rendement, est remis à l'échelle de la dispersion des rendements de la parcelle.
const POT_DEF = [
  { id: 1, name: 'Faible et stable', color: [215, 48, 39] },
  { id: 2, name: 'Moyen', color: [254, 224, 139] },
  { id: 3, name: 'Fort et stable', color: [26, 152, 80] },
  { id: 4, name: 'Instable (varie selon les années)', color: [150, 120, 200] }
];
const normCrop = c => String(c || '').trim().toLowerCase();
function potYears() {
  const by = new Map(), get = yr => by.get(yr) || (by.set(yr, { year: yr, yields: [], peak: null }), by.get(yr));
  for (const y of S.yields) { const yr = +(String(y.date || y.year || '').slice(0, 4)); if (yr) get(yr).yields.push(y); }
  for (const p of S.peaks || []) if (p.year) get(p.year).peak = p;
  return [...by.values()].sort((a, b) => b.year - a.year).map(e => {
    const crops = [...new Set(e.yields.map(y => y.crop).filter(Boolean))];
    return Object.assign(e, { crops, label: `${e.year} · ${e.yields.length ? (crops.join(' + ') || 'rendement') + (e.peak ? ' (rendement + NDVI)' : ' (rendement)') : 'NDVI au pic, culture inconnue'}` });
  });
}
function relOf(grid) {
  const n = S.g.nx * S.g.ny, v = [];
  for (let k = 0; k < n; k++) if (S.mask[k] && Number.isFinite(grid[k])) v.push(grid[k]);
  if (v.length < 20) return null;
  v.sort((a, b) => a - b); const med = C.quantile(v, 0.5); if (!(med > 0)) return null;
  const r = new Float32Array(n).fill(NaN); for (let k = 0; k < n; k++) if (S.mask[k] && Number.isFinite(grid[k])) r[k] = grid[k] / med;
  return { r, spread: (C.quantile(v, 0.9) - C.quantile(v, 0.1)) / med };
}
function potCompute(sel) {
  const n = S.g.nx * S.g.ny, Y = potYears().filter(e => !sel || sel.has(e.year));
  const yr = Y.map(e => ({ e, ys: e.yields.map(y => relOf(y.grid)).filter(Boolean), nd: e.peak ? relOf(e.peak.grid) : null }));
  const sp = yr.flatMap(o => o.ys.map(x => x.spread)).sort((a, b) => a - b), ysp = sp.length ? C.quantile(sp, 0.5) : null;
  const years = [];
  for (const o of yr) {
    const r = new Float32Array(n).fill(NaN), f = o.nd && ysp && o.nd.spread > 0 ? Math.min(4, ysp / o.nd.spread) : 1;
    for (let k = 0; k < n; k++) {
      if (!S.mask[k]) continue;
      let s = 0, c = 0; for (const x of o.ys) if (Number.isFinite(x.r[k])) { s += x.r[k]; c++; }
      if (c) r[k] = s / c; else if (o.nd && Number.isFinite(o.nd.r[k])) r[k] = 1 + (o.nd.r[k] - 1) * f;
    }
    if (r.some(Number.isFinite)) years.push({ year: o.e.year, label: o.e.label, r });
  }
  const P = new Float32Array(n).fill(NaN), SD = new Float32Array(n).fill(NaN), N = new Uint8Array(n);
  for (let k = 0; k < n; k++) {
    if (!S.mask[k]) continue; let s = 0, s2 = 0, c = 0;
    for (const y of years) { const v = y.r[k]; if (Number.isFinite(v)) { s += v; s2 += v * v; c++; } }
    if (!c) continue; N[k] = c; P[k] = s / c; if (c >= 2) SD[k] = Math.sqrt(Math.max(0, s2 / c - (s / c) ** 2));
  }
  return { P, SD, N, years };
}
function potSel() {
  const crop = $('potCrop').value, all = potYears();
  const chk = [...document.querySelectorAll('[data-pot]')];
  const on = chk.length ? new Set(chk.filter(x => x.checked).map(x => +x.dataset.pot)) : new Set(all.map(e => e.year));
  return new Set(all.filter(e => on.has(e.year) && (!crop || e.crops.some(c => normCrop(c) === crop))).map(e => e.year));
}
function renderPotForm() {
  const Y = potYears(), prevCrop = $('potCrop').value;
  const crops = [...new Set(Y.flatMap(e => e.crops.map(normCrop)))].filter(Boolean).sort();
  $('potCrop').innerHTML = '<option value="">Toutes les cultures</option>' + crops.map(c => `<option value="${esc(c)}">${esc(c[0].toUpperCase() + c.slice(1))} seulement</option>`).join('');
  if (crops.includes(prevCrop)) $('potCrop').value = prevCrop;
  const crop = $('potCrop').value, prev = S.potOff && S.potOff.field === S.field.id ? S.potOff.years : new Set();
  $('potYears').innerHTML = Y.length ? Y.map(e => { const ok = !crop || e.crops.some(c => normCrop(c) === crop); return `<label class="chk"${ok ? '' : ' style="opacity:.45"'}><input type="checkbox" data-pot="${e.year}" ${ok && !prev.has(e.year) ? 'checked' : ''} ${ok ? '' : 'disabled'}> ${esc(e.label)}</label>`; }).join('')
    : '<div class="empty">Aucun historique : importez des cartes de rendement ou configurez le serveur de cartes (NDVI au pic).</div>';
  $('btnPot').disabled = Y.length < 2;
  if (S.zones && S.zones.src === 'pot') renderPotTable(); else $('potRes').innerHTML = '';
}
$('potCrop').onchange = () => renderPotForm();
$('potYears').onchange = () => { S.potOff = { field: S.field.id, years: new Set([...document.querySelectorAll('[data-pot]:not(:checked):not(:disabled)')].map(x => +x.dataset.pot)) }; };
function renderPotTable() {
  const z = S.zones; if (!z || !z.pot) return;
  const sel = new Set(z.pot.years), pc = potCompute(sel), cls = z.base, g = S.g, pct = v => Number.isFinite(v) ? `${v >= 1 ? '+' : ''}${fmt((v - 1) * 100, 0)} %` : '–';
  const st = C.zoneStats(cls, pc.P, g, S.mask), sd = C.zoneStats(cls, pc.SD, g, S.mask), per = pc.years.map(y => C.zoneStats(cls, y.r, g, S.mask));
  const defs = z.defs.filter(d => d.id <= 4 && st[d.id] && st[d.id].areaHa > 0);
  $('potRes').innerHTML = `<div class="scroll"><table><thead><tr><th>Zone</th><th>ha</th><th>Moyenne</th><th>Écart entre années</th>${pc.years.map(y => `<th>${y.year}</th>`).join('')}</tr></thead><tbody>${defs.map(d => `<tr><td><span class="sw" style="display:inline-block;vertical-align:-3px;background:rgb(${d.color})"></span> ${esc(d.name)}</td><td>${fmt(st[d.id].areaHa, 2)}</td><td><b>${pct(st[d.id].mean)}</b></td><td>± ${fmt((sd[d.id] && sd[d.id].mean || 0) * 100, 0)} %</td>${per.map(p => `<td>${pct(p[d.id] && p[d.id].mean)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
    <p class="hint">Écart à la moyenne de la parcelle, année par année. ${esc(z.srcLabel)}. Les zones sont aussi disponibles dans Modulation et Comparer (couches « Potentiel » et « Écart entre années »).</p>`;
}
$('btnPot').onclick = async () => {
  const sel = potSel();
  if (sel.size < 2) { flash('Il faut au moins deux années cochées' + ($('potCrop').value ? ' pour cette culture' : '') + '.', 5000); return; }
  const t = +$('potT').value, u = +$('potU').value, pc = potCompute(sel), n = S.g.nx * S.g.ny;
  let cls = new Int16Array(n);
  for (let k = 0; k < n; k++) {
    if (!S.mask[k] || !Number.isFinite(pc.P[k])) continue;
    cls[k] = pc.N[k] >= 2 && pc.SD[k] > u ? 4 : pc.P[k] >= 1 + t ? 3 : pc.P[k] <= 1 - t ? 1 : 2;
  }
  cls = C.fillGaps(C.majorityFilter(cls, S.g, 2), S.mask, S.g);
  const keepDrawn = (S.zones && S.zones.drawn || []).filter(d => d.target >= 100), oldDefs = (S.zones && S.zones.defs || []).filter(d => d.id >= 100);
  const crop = $('potCrop').value, yrs = [...sel].sort();
  S.zones = { fieldId: S.field.id, src: 'pot', srcLabel: `Potentiel ${yrs.length} années (${yrs[0]}–${yrs[yrs.length - 1]}${crop ? ', ' + crop : ''})`, base: cls, defs: POT_DEF.map(d => Object.assign({}, d)).concat(oldDefs), drawn: keepDrawn, pot: { years: yrs, t, u, crop } };
  await saveZones(); showZones(); renderZones(); renderRx();
  flash('Zones de potentiel créées.', 4000);
};
function showZones() {
  if (!S.zones || !S.field) return;
  const grid = composeZones(S.zones), defs = zoneDefs(S.zones), col = {};
  defs.forEach(d => col[d.id] = d.color);
  S.shown = { kind: 'zones' };
  showGrid(grid, v => col[v] || null, { title: 'Zones' + (S.zones.srcLabel ? ` · ${S.zones.srcLabel}` : ''), classes: defs.map(d => ({ color: d.color, label: d.name })) });
  renderDrawnOutlines();
}
function renderDrawnOutlines() {
  if (!map.getSource('zdrawn')) return;
  const z = S.zones, defs = z ? z.defs : [];
  map.getSource('zdrawn').setData(z && S.field ? { type: 'FeatureCollection', features: (z.drawn || []).map(d => ({ type: 'Feature', properties: { color: `rgb(${(defs.find(x => x.id === d.target) || { color: [43, 108, 176] }).color})` }, geometry: { type: 'Polygon', coordinates: d.rings } })) } : EMPTY);
}
function renderZones() {
  const has = !!S.field;
  $('zNoField').hidden = has; $('zBody').hidden = !has;
  if (!has) return;
  renderPotForm();
  const L = layersOfField();
  const prev = $('zSrc').value;
  $('zSrc').innerHTML = L.length ? layerOptions(L) : '<option value="">Aucune couche : récupérez des images ou importez un rendement</option>';
  if (L.some(l => l.id === prev)) $('zSrc').value = prev;
  else { const m = L.find(l => l.label.startsWith('NDVI moyen')); if (m) $('zSrc').value = m.id; }
  const z = S.zones;
  if (!z) { $('zoneList').innerHTML = ''; $('zLayers').innerHTML = ''; $('zTable').innerHTML = '<div class="empty">Pas encore de zones pour cette parcelle.</div>'; return; }
  const grid = composeZones(z), defs = zoneDefs(z);
  const area = C.zoneStats(grid, null, S.g, S.mask);
  $('zoneList').innerHTML = defs.map(d => `<div class="item" data-id="${d.id}"><span class="sw" style="background:rgb(${d.color})"></span><div class="grow">${d.id ? `<input type="text" value="${esc(d.name)}" data-act="name" aria-label="Nom de la zone" style="min-height:34px;padding:4px 8px">` : `<b>${esc(d.name)}</b>`}<small>${fmt(area[d.id] ? area[d.id].areaHa : 0, 2)} ha</small></div>${d.id >= 100 ? '<button class="btn small danger" data-act="del">✕</button>' : ''}</div>`).join('')
    + ((z.drawn || []).some(d => d.target < 100) ? `<button class="btn small ghost" id="zUndoEdits">Annuler les retouches à la main (${z.drawn.filter(d => d.target < 100).length})</button>` : '');
  const u = $('zUndoEdits'); if (u) u.onclick = async () => { z.drawn = z.drawn.filter(d => d.target >= 100); await saveZones(); showZones(); renderZones(); renderRx(); };
  // couches à comparer
  if (!S.cmp || S.cmp.field !== S.field.id) S.cmp = { field: S.field.id, ids: new Set([z.src].concat(S.yields.map(y => 'y:' + y.id)).filter(Boolean)) };
  $('zLayers').innerHTML = L.length ? L.map(l => `<label class="chk"><input type="checkbox" data-id="${esc(l.id)}" ${S.cmp.ids.has(l.id) ? 'checked' : ''}> ${esc(l.label)}</label>`).join('') : '';
  const cols = L.filter(l => S.cmp.ids.has(l.id));
  const stats = cols.map(l => ({ l, st: C.zoneStats(grid, l.grid, S.g, S.mask), all: C.describe(Array.from(l.grid).filter((v, i) => S.mask[i])) }));
  $('zTable').innerHTML = cols.length ? `<table><thead><tr><th>Zone</th><th>ha</th>${stats.map(s => `<th>${esc(s.l.label.replace(' (t/ha)', ''))}</th>`).join('')}</tr></thead><tbody>`
    + defs.map(d => `<tr><td><span class="sw" style="display:inline-block;vertical-align:-3px;background:rgb(${d.color})"></span> ${esc(d.name)}</td><td>${fmt(area[d.id] ? area[d.id].areaHa : 0, 2)}</td>${stats.map(s => { const z2 = s.st[d.id]; if (!z2 || !z2.n) return '<td>–</td>'; const dv = (z2.mean / s.all.mean - 1) * 100; return `<td>${fmt(z2.mean, s.l.d)} <small class="${dv >= 0 ? 'pos' : 'neg'}">${dv >= 0 ? '+' : ''}${fmt(dv, 0)} %</small><br><small>CV ${fmt(z2.cv * 100, 0)} %</small></td>`; }).join('')}</tr>`).join('')
    + `<tr><td><b>Parcelle</b></td><td><b>${fmt(S.field.areaHa, 2)}</b></td>${stats.map(s => `<td><b>${fmt(s.all.mean, s.l.d)}</b></td>`).join('')}</tr></tbody></table><p class="hint">Moyenne de chaque zone, écart à la moyenne de la parcelle et coefficient de variation (CV) dans la zone.</p>`
    : '<p class="hint">Cochez les couches à comparer.</p>';
}
$('zLayers').onchange = e => { const id = e.target.dataset.id; if (!id) return; e.target.checked ? S.cmp.ids.add(id) : S.cmp.ids.delete(id); renderZones(); };
$('zoneList').oninput = async e => {
  if (e.target.dataset.act !== 'name') return;
  const d = S.zones.defs.find(x => x.id === +e.target.closest('.item').dataset.id); if (!d) return;
  d.name = e.target.value; clearTimeout(renderZones.t); renderZones.t = setTimeout(async () => { await saveZones(); setLegendFromZones(); renderRx(); }, 500);
};
function setLegendFromZones() { if (S.shown && S.shown.kind === 'zones') showZones(); }
$('zoneList').onclick = async e => {
  if (e.target.dataset.act !== 'del') return;
  const id = +e.target.closest('.item').dataset.id;
  S.zones.defs = S.zones.defs.filter(d => d.id !== id); S.zones.drawn = S.zones.drawn.filter(d => d.target !== id);
  await saveZones(); showZones(); renderZones(); renderRx();
};
// Dessin
$('btnDraw').onclick = () => {
  if (!S.field) return;
  S.drawing = { pts: [] };
  const defs = S.zones ? S.zones.defs.filter(d => d.id < 100) : [];
  $('drawTarget').innerHTML = '<option value="new">Nouvelle zone de comparaison</option>' + defs.map(d => `<option value="${d.id}">Rattacher à ${esc(d.name)}</option>`).join('');
  $('drawbar').classList.add('on'); map.getCanvas().style.cursor = 'crosshair';
  if (window.innerWidth < 760) $('map').scrollIntoView({ behavior: 'smooth' });
  renderDraw();
};
function renderDraw() {
  const p = S.drawing ? S.drawing.pts : [];
  const feats = p.map(c => ({ type: 'Feature', geometry: { type: 'Point', coordinates: c } }));
  if (p.length >= 3) feats.unshift({ type: 'Feature', geometry: { type: 'Polygon', coordinates: [p.concat([p[0]])] } });
  else if (p.length === 2) feats.unshift({ type: 'Feature', geometry: { type: 'LineString', coordinates: p } });
  map.getSource('draw').setData({ type: 'FeatureCollection', features: feats });
  if (S.drawing && S.drawing.mode === 'strip') {
    if (p.length === 2) map.getSource('draw').setData({ type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Polygon', coordinates: [stripRing(p[0], p[1], Math.max(3, +$('trWidth').value || 24))] } }] });
    if (p.length > 2) p.splice(0, p.length - 2);
    $('drawTxt').textContent = p.length < 2 ? `Touchez le début puis la fin de la bande (${p.length}/2)` : 'Bande placée : « Terminer » pour l\'ajouter';
    $('drawOk').disabled = p.length < 2; return;
  }
  $('drawTxt').textContent = p.length < 3 ? `Touchez la carte pour placer les points (${p.length}/3 minimum)` : `${p.length} points`;
  $('drawOk').disabled = p.length < 3;
}
function endDraw() { $('drawTarget').hidden = false; S.drawing = null; $('drawbar').classList.remove('on'); map.getCanvas().style.cursor = ''; renderDraw(); }
$('drawUndo').onclick = () => { if (S.drawing) { S.drawing.pts.pop(); renderDraw(); } };
$('drawCancel').onclick = endDraw;
$('drawOk').onclick = async () => {
  if (S.drawing && S.drawing.mode === 'strip') { const q = S.drawing.pts.slice(); if (q.length < 2) return; endDraw(); await stripDone(q[0], q[1]); return; }
  const p = S.drawing.pts; if (p.length < 3) return;
  const rings = [C.closeRing(p.slice())];
  if (!S.zones) S.zones = { fieldId: S.field.id, base: new Int16Array(S.g.nx * S.g.ny), defs: [], drawn: [] };
  const t = $('drawTarget').value;
  let target;
  if (t === 'new') {
    target = Math.max(99, ...S.zones.defs.map(d => d.id)) + 1;
    const nDrawn = S.zones.defs.filter(d => d.id >= 100).length;
    S.zones.defs.push({ id: target, name: `Zone dessinée ${nDrawn + 1}`, color: C.DRAWN[nDrawn % C.DRAWN.length] });
  } else target = +t;
  S.zones.drawn.push({ target, rings });
  endDraw(); await saveZones(); showZones(); renderZones(); renderRx(); openTab('zones');
};

// ---------- Modification du contour d'une parcelle ----------
// sommets déplaçables, points milieux pour en ajouter, mode suppression ; enregistrement dans le Carnet (GitHub)
// et export Boundary.txt avec l'origine du champ AgOpenGPS (Field.txt) pour que les lignes de guidage restent en place
const openRing = r => (r.length > 1 && r[0][0] === r[r.length - 1][0] && r[0][1] === r[r.length - 1][1]) ? r.slice(0, -1) : r.slice();
function startBedit() {
  if (!S.field) return;
  S.bedit = { rings: S.field.rings.map(r => openRing(r).map(p => p.slice())), del: false, hist: [] };
  $('beditbar').classList.add('on'); $('beditDel').classList.remove('on');
  map.setLayoutProperty('grid', 'visibility', 'none');
  if (window.innerWidth < 760) $('map').scrollIntoView({ behavior: 'smooth' });
  const bb = C.bboxOf(S.field.rings); map.fitBounds([[bb[0], bb[1]], [bb[2], bb[3]]], { padding: { top: 70, bottom: 90, left: 40, right: 40 }, duration: 0 });
  renderBedit();
}
function renderBedit() {
  const E = S.bedit, feats = [];
  if (E) {
    feats.push({ type: 'Feature', properties: { k: 'poly' }, geometry: { type: 'Polygon', coordinates: E.rings.map(r => r.concat([r[0]])) } });
    E.rings.forEach((r, ri) => r.forEach((p, i) => {
      feats.push({ type: 'Feature', properties: { k: 'v', r: ri, i }, geometry: { type: 'Point', coordinates: p } });
      const q = r[(i + 1) % r.length];
      if (!E.del) feats.push({ type: 'Feature', properties: { k: 'm', r: ri, i }, geometry: { type: 'Point', coordinates: [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2] } });
    }));
    const ha = C.polygonAreaHa(E.rings.map(r => r.concat([r[0]])));
    $('beditTxt').textContent = E.del ? 'Touchez un point pour le supprimer' : `Faites glisser un point · ${fmt(ha, 2)} ha`;
  }
  map.getSource('bedit').setData({ type: 'FeatureCollection', features: feats });
}
function beditDown(e) {
  const E = S.bedit; if (!E || (e.points && e.points.length > 1)) return;
  const f = e.features && e.features[0]; if (!f) return;
  const { k, r, i } = f.properties;
  e.preventDefault();
  E.hist.push(JSON.stringify(E.rings));
  if (E.del) {
    if (k !== 'v') return;
    if (E.rings[r].length <= 3) { E.hist.pop(); return flash('Un contour garde au moins 3 points.'); }
    E.rings[r].splice(i, 1); renderBedit(); return;
  }
  let idx = i;
  if (k === 'm') { idx = i + 1; E.rings[r].splice(idx, 0, [e.lngLat.lng, e.lngLat.lat]); }
  map.dragPan.disable();
  const move = ev => { E.rings[r][idx] = [ev.lngLat.lng, ev.lngLat.lat]; renderBedit(); };
  const up = () => { map.off('mousemove', move); map.off('touchmove', move); map.dragPan.enable(); };
  map.on('mousemove', move); map.on('touchmove', move); map.once('mouseup', up); map.once('touchend', up);
}
function endBedit() { S.bedit = null; $('beditbar').classList.remove('on'); renderBedit(); }
$('beditDel').onclick = () => { if (!S.bedit) return; S.bedit.del = !S.bedit.del; $('beditDel').classList.toggle('on', S.bedit.del); renderBedit(); };
$('beditUndo').onclick = () => { const E = S.bedit; if (E && E.hist.length) { E.rings = JSON.parse(E.hist.pop()); renderBedit(); } };
$('beditCancel').onclick = endBedit;
$('beditOk').onclick = async () => {
  const E = S.bedit, f = S.field; if (!E || !f) return;
  // même sens de parcours que le contour d'origine (AgOpenGPS y tient)
  const signed = r => { let a = 0; for (let i = 0; i < r.length; i++) { const p = r[i], q = r[(i + 1) % r.length]; a += p[0] * q[1] - q[0] * p[1]; } return a; };
  const rings = E.rings.map((r, ri) => { const o = f.rings[ri] ? openRing(f.rings[ri]) : r; const rr = Math.sign(signed(r)) === Math.sign(signed(o)) ? r : r.slice().reverse(); return C.closeRing(rr.map(p => [+p[0].toFixed(8), +p[1].toFixed(8)])); });
  const ha = C.polygonAreaHa(rings);
  if (!confirm(`Enregistrer le nouveau contour de ${f.name} ?\nSurface : ${fmt(f.areaHa, 2)} → ${fmt(ha, 2)} ha.\nLes images, biomasses, zones et cartes de modulation de cette parcelle seront à recalculer ; les cartes de rendement sont refaites sur le nouveau contour.`)) return;
  status('Enregistrement du contour…');
  const g = C.makeGrid(rings, 10), mask = C.gridMask(g, rings);
  for (const x of await DB.byField('scenes', f.id)) await DB.del('scenes', x.key);
  for (const x of await DB.byField('bio', f.id)) await DB.del('bio', x.key);
  await DB.del('zones', f.id); await DB.del('rx', f.id);
  for (const y of await DB.byField('yields', f.id)) {
    if (!y.pts || y.pts.length < 60) { await DB.del('yields', y.id); continue; }
    const pts = []; for (let i = 0; i < y.pts.length; i += 3) if (C.pointInPolygon(y.pts[i], y.pts[i + 1], rings)) pts.push({ lon: y.pts[i], lat: y.pts[i + 1], v: y.pts[i + 2] });
    if (pts.length < 20) { await DB.del('yields', y.id); continue; }
    y.grid = C.idwToGrid(pts, g, mask); y.mean = C.describe(y.grid).mean; y.layers = {}; y.layerGrids = {};
    await DB.put('yields', y);
  }
  let src = 'Contour modifié', pushed = false;
  if (f.carnetId && carnetCfg()) { try { await pushCarnetBoundary(f.carnetId, rings, ha); pushed = true; src = 'Carnet de Champs'; } catch (err) { console.warn(err); flash('Contour gardé ici, mais pas envoyé au Carnet : ' + err.message, 9000); } }
  await DB.put('fields', Object.assign({}, f, { rings, areaHa: ha, g, source: src, edited: Date.now(), updated: Date.now() }));
  endBedit(); status('');
  await loadFields(); await selectField(f.id, true); await refreshBioAll();
  flash(`Contour enregistré (${fmt(ha, 2)} ha)${pushed ? ' et envoyé au Carnet' : ''}.${aogAutoOn() && aogDirHas(f) ? ' AgOpenGPS sera mis à jour automatiquement.' : ' Pour AgOpenGPS : « Mettre à jour dans AgOpenGPS ».'}`, 8000);
};
// le contour du Carnet est dans son fichier de données sur GitHub : [[lat, lon], …] par anneau
async function pushCarnetBoundary(carnetId, rings, ha) {
  return carnetEdit(data => { const fl = data.fields && data.fields[carnetId]; if (!fl) throw new Error('champ introuvable dans le Carnet'); fl.boundary = rings.map(rg => openRing(rg).map(p => [p[1], p[0]])); fl.areaHa = +ha.toFixed(4); return `Carto Plaine : contour de ${fl.name || carnetId} modifié`; });
}
// parcelle supprimée dans Carto Plaine : retirée du Carnet comme le fait le Carnet lui-même (supprimée si aucune
// intervention, sinon marquée « retirée » avec son historique)
async function pushCarnetRemove(carnetId) {
  let how = '';
  await carnetEdit(data => { const fl = data.fields && data.fields[carnetId]; if (!fl) { how = 'absente'; return null; }
    data.removedFields = data.removedFields || {}; data.removedFields[String(fl.name).trim().toLowerCase()] = { name: fl.name, t: Date.now() }; // le Carnet ne le réimporte plus de son dossier AgOpenGPS
    if ((data.interventions || []).some(i => i.fieldId === carnetId)) { fl.archived = true; how = 'retirée (historique gardé)'; } else { delete data.fields[carnetId]; how = 'supprimée'; }
    return `Carto Plaine : parcelle ${fl.name || carnetId} ${how}`; });
  return how;
}
async function carnetEdit(fn) {
  const c = carnetCfg(), url = `https://api.github.com/repos/${c.repo}/contents/${c.path}`, H = { Authorization: 'Bearer ' + c.token, Accept: 'application/vnd.github+json' };
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await fetch(url + '?t=' + Date.now(), { headers: H, cache: 'no-store' }); if (!r.ok) throw new Error('lecture GitHub ' + r.status);
    const meta = await r.json();
    const raw = meta.content ? new TextDecoder().decode(unB64(meta.content.replace(/\n/g, ''))) : await (await fetch(url + '?t=' + Date.now(), { headers: Object.assign({}, H, { Accept: 'application/vnd.github.raw' }), cache: 'no-store' })).text();
    const data = JSON.parse(raw), msg = fn(data); if (msg === null) return;
    const body = new TextEncoder().encode(JSON.stringify(data, null, 2)); let bin = ''; for (let i = 0; i < body.length; i += 0x8000) bin += String.fromCharCode.apply(null, body.subarray(i, i + 0x8000));
    const p = await fetch(url, { method: 'PUT', headers: H, body: JSON.stringify({ message: msg, content: btoa(bin), sha: meta.sha }) });
    if (p.ok) return;
    if (p.status !== 409) throw new Error('écriture GitHub ' + p.status);
  }
  throw new Error('le Carnet a été modifié en même temps, réessayez');
}
// Boundary.txt d'AgOpenGPS : « $Boundary », puis pour chaque anneau : traversable (False), nombre de points,
// « est,nord,cap » en mètres dans le plan local du champ (origine StartFix de Field.txt), cap en radians
function boundaryTxt(rings, o, head) {
  const P = C.LocalPlane(o.lat, o.lon), out = [head || '$Boundary'];
  for (const rg of rings) {
    const pts = openRing(rg).map(p => P.toLocal(p[1], p[0])), n = pts.length;
    out.push('False', String(n));
    for (let i = 0; i < n; i++) {
      const a = pts[(i - 1 + n) % n], b = pts[(i + 1) % n];
      let h = Math.atan2(b.e - a.e, b.n - a.n); if (h < 0) h += 2 * Math.PI;
      out.push(`${pts[i].e.toFixed(3)},${pts[i].n.toFixed(3)},${h.toFixed(5)}`);
    }
  }
  return out.join('\r\n') + '\r\n';
}
function exportBoundary() {
  const f = S.field; if (!f) return;
  if (!f.aogOrigin) { flash("Choisissez le fichier Field.txt de ce champ (dossier AgOpenGPS/Fields/…) : il donne l'origine du champ.", 8000); $('inFieldTxt').click(); return; }
  const blob = new Blob([boundaryTxt(f.rings, f.aogOrigin)], { type: 'text/plain' }), a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = 'Boundary.txt'; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  flash(`Boundary.txt prêt : remplacez celui du dossier du champ dans AgOpenGPS (gardez une copie de l'ancien), puis refaites la tournière.`, 9000);
}
async function onFieldTxt(e) {
  const file = e.target.files[0]; e.target.value = ''; if (!file || !S.field) return;
  const o = C.parseFieldTxt(await file.text()); if (!o) return flash('Field.txt illisible : ligne StartFix introuvable.');
  const f = Object.assign({}, S.field, { aogOrigin: o }); await DB.put('fields', f); S.field = f; const k = S.fields.findIndex(x => x.id === f.id); if (k >= 0) S.fields[k] = f;
  const next = S.aogAfter || exportBoundary; S.aogAfter = null; next();
}

// ---------- Champs d'AgOpenGPS : créer, mettre à jour, supprimer ----------
// dossier Fields relié par l'API File System Access (Chrome/Edge sur PC ou tablette), poignée gardée dans une petite
// base à part (non synchronisée). Créer : dossier du champ avec Field.txt (origine = centre de la parcelle, ou origine
// AOG déjà connue), Boundary.txt, Headland.txt, TrackLines.txt et les fichiers vides qu'AOG attend. Mettre à jour :
// les anciens fichiers sont copiés dans « _avant_carto_<date> » du dossier du champ. Supprimer : le dossier part dans
// la corbeille de Carto (« _supprimes_carto » à côté de Fields) avant d'être retiré. Sans accès direct : .zip à décompresser.
const AOGD = { h: null, names: [] };
const hdb = () => new Promise((res, rej) => { const r = indexedDB.open('cartoplaine-handles', 1); r.onupgradeneeded = () => r.result.createObjectStore('h'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
async function hGet(k) { const d = await hdb(); return new Promise(res => { const q = d.transaction('h').objectStore('h').get(k); q.onsuccess = () => res(q.result || null); q.onerror = () => res(null); }); }
async function hPut(k, v) { const d = await hdb(); return new Promise(res => { const tx = d.transaction('h', 'readwrite'); tx.objectStore('h').put(v, k); tx.oncomplete = res; tx.onerror = res; }); }
const aogDirHas = f => AOGD.names.some(n => n.toLowerCase() === aogFolderName(f).toLowerCase());
const aogFolderName = f => String(f.aogName || f.name).replace(/[\\/:*?"<>|]+/g, '_').trim() || 'Champ';
async function aogPerm(write) { if (!AOGD.h) return false; const o = { mode: write ? 'readwrite' : 'read' }; if (await AOGD.h.queryPermission(o) === 'granted') return true; return (await AOGD.h.requestPermission(o)) === 'granted'; }
async function aogDirList() {
  const el = $('aogDirList'); if (!el) return;
  $('aogDirRefresh').hidden = !AOGD.h;
  if (!AOGD.h) { el.innerHTML = window.showDirectoryPicker ? '' : '<p class="hint">Ce navigateur ne peut pas écrire dans un dossier : utilisez « Télécharger pour AgOpenGPS » sur la fiche de la parcelle.</p>'; return; }
  if (await AOGD.h.queryPermission({ mode: 'readwrite' }) !== 'granted') { el.innerHTML = `<p class="hint">Dossier « ${esc(AOGD.h.name)} » relié : touchez « Actualiser » pour autoriser l'accès.</p>`; return; }
  const names = []; for await (const [n, e] of AOGD.h.entries()) if (e.kind === 'directory' && !n.startsWith('_')) names.push(n);
  AOGD.names = names.sort((a, b) => a.localeCompare(b, 'fr'));
  const inCarto = n => S.fields.find(f => aogFolderName(f).toLowerCase() === n.toLowerCase());
  const missing = S.fields.filter(f => !aogDirHas(f));
  el.innerHTML = `<p class="hint">Dossier « ${esc(AOGD.h.name)} » : ${names.length} champ(s).</p><div class="scroll"><table><tr><th>Champ AgOpenGPS</th><th>Carto Plaine</th><th></th></tr>${names.map(n => { const f = inCarto(n); return `<tr><td>${esc(n)}</td><td>${f ? 'oui' : '–'}</td><td style="white-space:nowrap">${f ? `<button class="btn small ghost" data-aup="${esc(f.id)}">Mettre à jour</button> ` : ''}<button class="btn small danger" data-adel="${esc(n)}">Supprimer d'AOG</button></td></tr>`; }).join('')}</table></div>`
    + (missing.length ? `<p class="hint" style="margin-top:8px">Parcelles de Carto Plaine absentes d'AgOpenGPS :</p><div class="row" style="flex-wrap:wrap;gap:6px">${missing.map(f => `<button class="btn small ghost" data-anew="${esc(f.id)}">Créer « ${esc(f.name)} »</button>`).join('')}</div>` : '');
  renderFieldInfo();
}
async function aogFiles(f) {
  const o = f.aogOrigin || (() => { const b = C.bboxOf(f.rings); return { lat: +((b[1] + b[3]) / 2).toFixed(7), lon: +((b[0] + b[2]) / 2).toFixed(7) }; })();
  const d = new Date(), M = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'], p2 = x => String(x).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${M[d.getMonth()]}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`, head = [stamp, '$FieldDir', aogFolderName(f), '$Offsets', '0,0', 'Convergence', '0', 'StartFix', `${o.lat},${o.lon}`];
  const files = { 'Boundary.txt': boundaryTxt(f.rings, o) };
  if (f.headland) files['Headland.txt'] = boundaryTxt(f.headland, o, '$Headland');
  if ((f.guides || []).length) files['TrackLines.txt'] = tracksTxt(f.guides, o);
  const created = { 'Field.txt': head.join('\r\n') + '\r\n', 'Sections.txt': '', 'Contour.txt': '$Contour\r\n', 'Flags.txt': '$Flags\r\n0\r\n', 'RecPath.txt': '$RecPath\r\n0\r\n',
    'Elevation.txt': head.concat(['Latitude,Longitude,Elevation,Quality,Easting,Northing,Heading,Roll']).join('\r\n') + '\r\n', 'Headland.txt': '$Headland\r\n', 'TrackLines.txt': '$TrackLines\r\n' };
  return { o, files, created };
}
async function aogSend(f, quiet) {
  f = S.fields.find(x => x.id === f.id) || f;
  const { o, files, created } = await aogFiles(f), name = aogFolderName(f);
  if (!AOGD.h) { // pas d'accès direct : .zip du dossier du champ
    const z = new JSZip(), dir = z.folder(name); for (const [k, v] of Object.entries(Object.assign({}, created, files))) dir.file(k, v);
    download(`${name}.zip`, await z.generateAsync({ type: 'blob' }));
    if (!f.aogOrigin) { f.aogOrigin = o; await aogSaveField(f); }
    return flash(`« ${name}.zip » prêt : décompressez-le dans le dossier Fields d'AgOpenGPS (si le champ existe déjà, gardez une copie de l'ancien dossier).`, 9000);
  }
  if (quiet ? (await AOGD.h.queryPermission({ mode: 'readwrite' })) !== 'granted' : !await aogPerm(true)) { if (!quiet) flash('Accès au dossier Fields refusé.'); return false; }
  const exists = aogDirHas(f);
  if (quiet && !exists && !f.aogNew) return false; // en automatique, on ne crée un dossier que pour une parcelle nouvelle
  const dh = await AOGD.h.getDirectoryHandle(name, { create: true });
  const write = async (dir, k, v) => { const w = await (await dir.getFileHandle(k, { create: true })).createWritable(); await w.write(v); await w.close(); };
  if (exists) {
    let bak = null;
    // copie des anciens fichiers, une fois par jour (la première version du jour est gardée)
    for (const k of Object.keys(files)) { let fh = null; try { fh = await dh.getFileHandle(k); } catch (e) { continue; } bak = bak || await dh.getDirectoryHandle('_avant_carto_' + new Date().toISOString().slice(0, 10).replace(/-/g, ''), { create: true }); let had = false; try { await bak.getFileHandle(k); had = true; } catch (e) {} if (!had) await write(bak, k, await (await fh.getFile()).arrayBuffer()); }
    if (!f.aogOrigin) { try { const fo = C.parseFieldTxt(await (await (await dh.getFileHandle('Field.txt')).getFile()).text()); if (fo) { f.aogOrigin = fo; await aogSaveField(f, true); return aogSend(f, quiet); } } catch (e) {} }
  } else for (const [k, v] of Object.entries(created)) if (!(k in files)) await write(dh, k, v);
  if (!exists) await write(dh, 'Field.txt', created['Field.txt']);
  for (const [k, v] of Object.entries(files)) await write(dh, k, v);
  await aogMtRemember(f, dh);
  if (!f.aogOrigin) { f.aogOrigin = o; await aogSaveField(f, true); }
  aogSigSet(f);
  if (quiet) return true;
  await aogDirList();
  flash(exists ? `« ${name} » mis à jour dans AgOpenGPS (contour${f.headland ? ', tournière' : ''}${(f.guides || []).length ? ', lignes' : ''}). Les anciens fichiers sont dans le sous-dossier « _avant_carto_… ». Rouvrez le champ dans AOG.` : `Champ « ${name} » créé dans AgOpenGPS. Ouvrez-le dans AOG et refaites la tournière si besoin.`, 9000);
}
// mise à jour automatique (option de cet appareil) : quand le contour, la tournière ou les lignes d'une parcelle qui
// existe dans AgOpenGPS changent (ici ou par la synchronisation), ses fichiers sont réécrits. Empreinte du dernier
// contenu écrit par parcelle (localStorage cp-aog-sig) ; à l'activation, l'état actuel sert de point de départ.
const aogAutoOn = () => { try { return localStorage.getItem('cp-aog-auto') === '1'; } catch (e) { return false; } };
const aogSig = f => { const t = JSON.stringify([f.rings, f.headland || null, f.guides || []]); let h = 0; for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) | 0; return String(h) + ':' + t.length; };
const aogSigs = () => { try { return JSON.parse(localStorage.getItem('cp-aog-sig') || '{}'); } catch (e) { return {}; } };
function aogSigSet(f) { const m = aogSigs(); m[f.id] = aogSig(f); try { localStorage.setItem('cp-aog-sig', JSON.stringify(m)); } catch (e) {} }
function aogAutoSoon() { if (!aogAutoOn()) return; clearTimeout(aogAutoSoon.t); aogAutoSoon.t = setTimeout(() => aogAuto().catch(e => console.warn('AOG auto', e)), 3000); }
async function aogAuto() {
  if (!aogAutoOn() || !AOGD.h || aogAuto.busy) return;
  const hint = $('aogAutoHint');
  if (await AOGD.h.queryPermission({ mode: 'readwrite' }) !== 'granted') { if (hint) hint.innerHTML = '<b>Mise à jour automatique en attente</b> : Chrome demande de redonner l\'accès au dossier Fields, touchez « Actualiser ».'; return; }
  aogAuto.busy = true;
  try {
    if (!AOGD.names.length) await aogDirList();
    await aogPull(true); // dans le même verrou : pas deux passages en même temps
    const sig = aogSigs(), done = [], has = n => AOGD.names.some(x => x.toLowerCase() === String(n).toLowerCase());
    // parcelles renommées ici : le dossier AgOpenGPS prend le nouveau nom
    for (const f of S.fields.slice()) {
      if (!f.aogName || f.aogName === f.name) continue;
      const to = String(f.name).replace(/[\\/:*?"<>|]+/g, '_').trim();
      const real = n => AOGD.names.find(x => x.toLowerCase() === String(n).toLowerCase());
      if (has(f.aogName) && !has(to)) { await aogRenameDir(real(f.aogName), to); done.push(`${f.aogName} → ${to}`); }
      else if (has(f.aogName) && has(to)) { // renommage déjà fait (ancien dossier resté ou recréé) : on retire l'ancien s'il s'agit bien du même champ
        if (!await aogSameField(real(f.aogName), real(to))) continue; // nom déjà pris par un autre champ : on ne touche à rien
        await aogRemoveDir(real(f.aogName), 'doublon'); done.push(`${f.aogName} (ancien dossier retiré)`);
      }
      const nf = Object.assign({}, f); delete nf.aogName; await aogSaveField(nf, true); await aogDirList();
    }
    // parcelles supprimées ici (bouton ✕) : le champ AgOpenGPS est retiré (copie gardée)
    for (const d of (await DB.all('meta')).filter(x => /^aogdel\|/.test(x.k))) {
      if (!S.fields.some(f => f.id === d.fieldId) && d.folder && has(d.folder)) { await aogRemoveDir(AOGD.names.find(x => x.toLowerCase() === d.folder.toLowerCase())); done.push(`${d.folder} supprimé`); await aogDirList(); }
      await DB.del('meta', d.k);
    }
    // parcelles créées ici (« Nouvelle parcelle ») : créées dans AgOpenGPS
    for (const f of S.fields.slice()) if (f.aogNew) { if (!aogDirHas(f)) { await aogSend(f, true); done.push(`${f.name} créé`); } const nf = Object.assign({}, S.fields.find(x => x.id === f.id) || f); delete nf.aogNew; await aogSaveField(nf, true); }
    if (done.length) await aogDirList();
    for (const f of S.fields) {
      if (!aogDirHas(f)) continue;
      if (!sig[f.id]) { aogSigSet(f); continue; }
      if (sig[f.id] !== aogSig(f) && await aogSend(f, true)) done.push(f.name);
    }
    if (hint) hint.textContent = done.length ? `Dernière mise à jour automatique : ${done.join(', ')} (${new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}).` : 'Mise à jour automatique active : AgOpenGPS est à jour.';
    if (done.length) flash(`AgOpenGPS mis à jour automatiquement : ${done.join(', ')}. Si le champ est ouvert dans AOG, fermez-le sans enregistrer puis rouvrez-le.`, 9000);
  } finally { aogAuto.busy = false; }
}
$('aogAuto').checked = aogAutoOn();
$('aogAuto').onchange = async () => {
  try { localStorage.setItem('cp-aog-auto', $('aogAuto').checked ? '1' : '0'); } catch (e) {}
  if (!$('aogAuto').checked) { $('aogAutoHint').textContent = ''; return; }
  if (!AOGD.h) { $('aogAuto').checked = false; try { localStorage.setItem('cp-aog-auto', '0'); } catch (e) {} return flash('Reliez d\'abord le dossier Fields d\'AgOpenGPS.', 6000); }
  if (!await aogPerm(true)) return;
  await aogDirList(); for (const f of S.fields) if (aogDirHas(f)) aogSigSet(f);
  $('aogAutoHint').textContent = 'Mise à jour automatique active : AgOpenGPS est à jour.';
  flash('Mise à jour automatique activée sur cet appareil. Les prochaines modifications (contour, tournière, lignes) seront écrites dans AgOpenGPS. Le champ doit être fermé dans AOG à ce moment-là.', 10000);
};
// lecture dans l'autre sens : si TrackLines.txt ou Headland.txt d'un champ a été modifié dans AgOpenGPS depuis la
// dernière lecture / écriture par Carto Plaine (date du fichier, localStorage cp-aog-mt), les lignes et la tournière
// sont reprises ici (AgOpenGPS fait foi), sans réécriture en retour. Au retour sur l'appli et toutes les minutes.
const aogMts = () => { try { return JSON.parse(localStorage.getItem('cp-aog-mt') || '{}'); } catch (e) { return {}; } };
async function aogFileMt(dh, k) { try { return (await (await dh.getFileHandle(k)).getFile()).lastModified; } catch (e) { return 0; } }
async function aogMtRemember(f, dh) { const m = aogMts(); m[f.id] = { t: await aogFileMt(dh, 'TrackLines.txt'), h: await aogFileMt(dh, 'Headland.txt') }; try { localStorage.setItem('cp-aog-mt', JSON.stringify(m)); } catch (e) {} }
async function aogPull(inAuto) {
  if (!AOGD.h || aogPull.busy || (!inAuto && aogAuto.busy)) return;
  if (await AOGD.h.queryPermission({ mode: 'read' }) !== 'granted') return;
  aogPull.busy = true; const got = [];
  try {
    if (!AOGD.names.length) await aogDirList();
    const mts = aogMts();
    for (const f0 of S.fields.slice()) {
      if (!aogDirHas(f0)) continue;
      const name = AOGD.names.find(n => n.toLowerCase() === aogFolderName(f0).toLowerCase()), dh = await AOGD.h.getDirectoryHandle(name);
      const t = await aogFileMt(dh, 'TrackLines.txt'), h = await aogFileMt(dh, 'Headland.txt'), old = mts[f0.id];
      if (old && t <= old.t && h <= old.h) continue;
      const f = Object.assign({}, f0);
      let o = f.aogOrigin; if (!o) { try { o = C.parseFieldTxt(await (await (await dh.getFileHandle('Field.txt')).getFile()).text()); } catch (e) {} }
      if (!o) continue;
      const P = C.LocalPlane(o.lat, o.lon); let changed = false;
      if (t && (!old || t > old.t)) { const g = C.parseGuidance({ tracks: await (await (await dh.getFileHandle('TrackLines.txt')).getFile()).text() }, P); if (JSON.stringify(g) !== JSON.stringify(f.guides || [])) { f.guides = g; changed = true; } }
      if (h && (!old || h > old.h)) { const r = C.parseBoundaryTxt(await (await (await dh.getFileHandle('Headland.txt')).getFile()).text(), P); if (r.length && JSON.stringify(r) !== JSON.stringify(f.headland || null)) { f.headland = r; changed = true; } }
      if (!f.aogOrigin) { f.aogOrigin = o; changed = true; }
      if (changed && old) got.push(f.name); // première lecture : simple mise à niveau, sans message
      if (changed) { await aogSaveField(f, true); aogSigSet(f); }
      mts[f.id] = { t, h };
    }
    try { localStorage.setItem('cp-aog-mt', JSON.stringify(mts)); } catch (e) {}
    if (got.length) { flash(`Repris d'AgOpenGPS : lignes et tournière de ${got.join(', ')}.`, 7000); if (CMP.aogEd) aogRender(); }
  } catch (e) { console.warn('lecture AOG', e); } finally { aogPull.busy = false; }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') setTimeout(aogPull, 1500); });
setInterval(() => { if (document.visibilityState === 'visible') aogPull(); }, 60000);
async function aogCopyDir(from, to) { for await (const [k, e] of from.entries()) { if (e.kind === 'file') { const w = await (await to.getFileHandle(k, { create: true })).createWritable(); await w.write(await (await e.getFile()).arrayBuffer()); await w.close(); } else await aogCopyDir(e, await to.getDirectoryHandle(k, { create: true })); } }
async function aogRemoveDir(n, tag) { // copie dans _supprimes_carto puis retrait
  const src = await AOGD.h.getDirectoryHandle(n), bin = await (await AOGD.h.getDirectoryHandle('_supprimes_carto', { create: true })).getDirectoryHandle(`${n}_${tag || 'supprime'}_${new Date().toISOString().slice(0, 10)}`, { create: true });
  await aogCopyDir(src, bin); await AOGD.h.removeEntry(n, { recursive: true });
}
async function aogSameField(a, b) { // même origine (StartFix) dans les deux Field.txt ; dossier sans Field.txt = reste d'un renommage
  const fix = async n => { try { const t = await (await (await (await AOGD.h.getDirectoryHandle(n)).getFileHandle('Field.txt')).getFile()).text(), L = t.split(/\r?\n/), i = L.findIndex(x => /^StartFix/i.test(x.trim())); return i >= 0 ? (L[i + 1] || '').trim() : ''; } catch (e) { return null; } };
  const fa = await fix(a), fb = await fix(b); return fa === null || (fa !== '' && fa === fb);
}
async function aogRenameDir(from, to) { // le navigateur ne sait pas renommer un dossier : copie sous le nouveau nom, nom mis à jour dans Field.txt, ancien retiré (copie gardée)
  const src = await AOGD.h.getDirectoryHandle(from), dst = await AOGD.h.getDirectoryHandle(to, { create: true });
  await aogCopyDir(src, dst);
  try { const fh = await dst.getFileHandle('Field.txt'), L = (await (await fh.getFile()).text()).split(/\r?\n/), i = L.findIndex(x => /^\$FieldDir/i.test(x.trim())); if (i >= 0 && i + 1 < L.length) { L[i + 1] = to; const w = await fh.createWritable(); await w.write(L.join('\r\n')); await w.close(); } } catch (e) {}
  await aogRemoveDir(from, 'ancien_nom');
}
async function aogDelete(n) {
  if (!confirm(`Supprimer le champ « ${n} » d'AgOpenGPS ?\\n\\nUne copie est gardée dans le dossier « _supprimes_carto » de Fields.`)) return;
  if (!await aogPerm(true)) return flash('Accès au dossier Fields refusé.');
  await aogRemoveDir(n);
  await aogDirList(); flash(`« ${n} » supprimé d'AgOpenGPS (copie dans « _supprimes_carto »). La parcelle reste dans Carto Plaine.`, 8000);
}
$('aogDirPick').onclick = async () => {
  if (!window.showDirectoryPicker) return flash('Ce navigateur ne peut pas relier un dossier : utilisez Chrome ou Edge sur PC ou tablette, ou « Télécharger pour AgOpenGPS ».', 8000);
  try { AOGD.h = await window.showDirectoryPicker({ id: 'aog-fields', mode: 'readwrite' }); } catch (e) { return; }
  if (!/fields/i.test(AOGD.h.name)) flash(`Dossier « ${AOGD.h.name} » relié : vérifiez que c'est bien Documents\\AgOpenGPS\\Fields.`, 7000);
  await hPut('aog-fields', AOGD.h); await aogDirList(); await aogPull();
};
$('aogDirRefresh').onclick = async () => { if (await aogPerm(true)) { await aogDirList(); await aogPull(); aogAuto(); } };
$('aogDirList').addEventListener('click', async e => {
  const up = e.target.closest('[data-aup]'), nw = e.target.closest('[data-anew]'), dl = e.target.closest('[data-adel]');
  try {
    if (up || nw) { const f = S.fields.find(x => x.id === (up || nw).dataset[up ? 'aup' : 'anew']); if (f) await aogSend(f); }
    if (dl) await aogDelete(dl.dataset.adel);
  } catch (err) { flash('AgOpenGPS : ' + err.message, 8000); }
});
(async () => { try { AOGD.h = await hGet('aog-fields'); await aogDirList(); await aogPull(); aogAutoSoon(); } catch (e) {} })();
// ---------- Comparer deux cartes côte à côte ----------
// deux cartes synchronisées (déplacement, zoom), chacune avec sa couche ; sous le pointeur, la valeur des deux couches
const CMP = { maps: [], layers: [], sync: false };
function cmpLayers() {
  const L = layersOfField();
  if (S.zones) { const z = composeZones(S.zones), defs = zoneDefs(S.zones); L.push({ id: 'z', label: 'Zones de la parcelle', grid: Float32Array.from(z, (v, k) => S.mask[k] ? v : NaN), kind: 'zones', d: 0, defs }); }
  if (S.rx && S.zones && S.rx.doses) { const z = composeZones(S.zones); L.push({ id: 'rx', label: `Modulation ${S.rx.name || ''} (${RXU[S.rx.type] || 'dose'})`, grid: Float32Array.from(z, (v, k) => S.mask[k] ? (Number.isFinite(+S.rx.doses[v]) ? +S.rx.doses[v] : (S.rx.def ?? NaN)) : NaN), kind: 'rx', d: 0 }); }
  return L;
}
function cmpColor(l) {
  const c = cmpColor0(l), ov = l.kind !== 'zones' && S.scaleOv[scaleKey(l.label)];
  return ov && ov.max > ov.min ? { fn: rescale(c.fn, c.lo, c.hi, ov), lo: ov.min, hi: ov.max } : c;
}
function cmpColor0(l) {
  if (l.defs) { const m = new Map(l.defs.map(d => [d.id, d.color])); return { fn: v => m.get(v) || [190, 190, 190], lo: 0, hi: 0 }; }
  if (l.app) {
    // dose appliquée : valeurs très resserrées autour de la consigne → couleurs par rang (égalisation), sans les passages à vide
    const v = []; for (let k = 0; k < l.grid.length; k++) if (Number.isFinite(l.grid[k]) && S.mask[k]) v.push(l.grid[k]);
    v.sort((a, b) => a - b); const med = v[v.length >> 1] || 0, w = v.filter(x => x >= med * 0.5);
    if (w.length > 10) {
      const lo = C.quantile(w, 0.02), hi = C.quantile(w, 0.98), n = w.length;
      const rank = x => { let a = 0, b = n; while (a < b) { const m = (a + b) >> 1; if (w[m] < x) a = m + 1; else b = m; } return a / n; };
      return { fn: x => C.relColor(x < lo ? 0 : x > hi ? 1 : rank(x)), lo, hi };
    }
  }
  const d = C.describe(l.grid), lo = d.p5, hi = d.p95 > d.p5 ? d.p95 : d.p5 + 1e-6, inv = l.inv || l.kind === 'rx';
  return { fn: v => C.relColor(inv ? 1 - (v - lo) / (hi - lo) : (v - lo) / (hi - lo)), lo, hi };
}
function cmpRender(side) {
  const m = CMP.maps[side], sel = $(side ? 'cmpSelB' : 'cmpSelA'), l = CMP.layers.find(x => x.id === sel.value), g = S.g;
  if (!m) return;
  if (!l) { if (m.getLayer('g')) m.setLayoutProperty('g', 'visibility', 'none'); $(side ? 'cmpLegB' : 'cmpLegA').innerHTML = ''; return; }
  if (m.getLayer('g')) m.setLayoutProperty('g', 'visibility', 'visible');
  const { fn, lo, hi } = cmpColor(l), cv = document.createElement('canvas'); cv.width = g.nx; cv.height = g.ny;
  const ctx = cv.getContext('2d'), im = ctx.createImageData(g.nx, g.ny);
  for (let k = 0; k < g.nx * g.ny; k++) { const v = l.grid[k]; if (!Number.isFinite(v) || !S.mask[k]) continue; const c = fn(v); if (c) im.data.set([c[0], c[1], c[2], 235], k * 4); }
  ctx.putImageData(im, 0, 0);
  const coords = [[g.west, g.north], [g.east, g.north], [g.east, g.south], [g.west, g.south]];
  if (m.getSource('g')) m.getSource('g').updateImage({ url: cv.toDataURL(), coordinates: coords });
  else { m.addSource('g', { type: 'image', url: cv.toDataURL(), coordinates: coords }); m.addLayer({ id: 'g', type: 'raster', source: 'g', paint: { 'raster-opacity': 0.92, 'raster-resampling': l.defs || l.kind === 'rx' ? 'nearest' : 'linear', 'raster-fade-duration': 0 } }, 'outline'); }
  m.setPaintProperty('g', 'raster-resampling', l.defs || l.kind === 'rx' ? 'nearest' : 'linear');
  $(side ? 'cmpLegB' : 'cmpLegA').innerHTML = l.defs ? l.defs.map(d => `<span style="display:inline-flex;align-items:center;gap:4px;margin-right:10px"><i style="width:10px;height:10px;border-radius:2px;background:rgb(${d.color})"></i>${esc(d.name)}</span>`).join('')
    : `<div class="ramp" style="background:linear-gradient(90deg,${[0, .25, .5, .75, 1].map(t => `rgb(${fn(lo + (hi - lo) * t)})`).join(',')})"></div><div class="ends"><span>${fmt(lo, l.d)}</span><span>${fmt(hi, l.d)}</span></div>`;
}
function cmpProbe(lngLat) {
  if (!lngLat) return; CMP.last = lngLat;
  const g = S.g, i = Math.floor((lngLat.lng - g.west) / g.dLon), j = Math.floor((g.north - lngLat.lat) / g.dLat), k = j * g.nx + i;
  const inside = i >= 0 && j >= 0 && i < g.nx && j < g.ny && S.mask[k];
  // même cellule que la fois précédente : rien à redessiner
  const key = (inside ? k : -1) + '|' + $('cmpSelA').value + '|' + $('cmpSelB').value; if (key === CMP.lastK) return; CMP.lastK = key;
  const pt = inside ? { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [lngLat.lng, lngLat.lat] } }] } : EMPTY;
  CMP.maps.forEach(m => m.getSource('pt') && m.getSource('pt').setData(pt));
  if (!inside) { $('cmpRead').innerHTML = 'Hors de la parcelle.'; return; }
  const val = side => { const l = CMP.layers.find(x => x.id === $(side ? 'cmpSelB' : 'cmpSelA').value); if (!l) return '–'; const v = l.grid[k];
    if (l.defs) { const d = l.defs.find(x => x.id === v); return d ? esc(d.name) : '–'; }
    return Number.isFinite(v) ? fmt(v, l.d) : '<span style="font-weight:400;opacity:.7">pas de donnée ici</span>'; };
  const nm = side => { const l = CMP.layers.find(x => x.id === $(side ? 'cmpSelB' : 'cmpSelA').value); return l ? esc(l.label) : ''; };
  $('cmpRead').innerHTML = CMP.maps.length > 1 ? `<div>${nm(0)} : <b>${val(0)}</b></div><div>${nm(1)} : <b>${val(1)}</b></div>` : nm(0) ? `<div>${nm(0)} : <b>${val(0)}</b></div>` : 'Dans la parcelle.';
}
function cmpMap(el) {
  const m = new maplibregl.Map({ container: el, style: { version: 8, sources: { ortho: map.getStyle().sources.ortho }, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#dfe6da' } }, { id: 'ortho', type: 'raster', source: 'ortho' }] }, center: map.getCenter(), zoom: map.getZoom(), attributionControl: false });
  m.on('load', () => {
    m.addSource('outline', { type: 'geojson', data: { type: 'Feature', geometry: { type: 'Polygon', coordinates: S.field.rings } } });
    m.addLayer({ id: 'outline', type: 'line', source: 'outline', paint: { 'line-color': '#e0a526', 'line-width': 2 } });
    m.addSource('zone', { type: 'geojson', data: cmpZoneData() });
    m.addLayer({ id: 'zone-fill', type: 'fill', source: 'zone', filter: ['==', ['geometry-type'], 'Polygon'], paint: { 'fill-color': '#2b6cb0', 'fill-opacity': 0.18 } });
    m.addLayer({ id: 'zone-line', type: 'line', source: 'zone', filter: ['!=', ['geometry-type'], 'Point'], paint: { 'line-color': '#1d4ed8', 'line-width': 2.5, 'line-dasharray': [2, 1] } });
    m.addLayer({ id: 'zone-pt', type: 'circle', source: 'zone', filter: ['==', ['geometry-type'], 'Point'], paint: { 'circle-radius': 4, 'circle-color': '#fff', 'circle-stroke-color': '#1d4ed8', 'circle-stroke-width': 2 } });
    m.addSource('irr', { type: 'geojson', data: CMP.irrGeo || EMPTY });
    m.addLayer({ id: 'irr-dry', type: 'fill', source: 'irr', filter: ['==', ['get', 'k'], 'dry'], paint: { 'fill-color': '#dc2626', 'fill-opacity': 0.55 } });
    m.addLayer({ id: 'irr-wet', type: 'fill', source: 'irr', filter: ['==', ['get', 'k'], 'wet'], paint: { 'fill-color': '#f59e0b', 'fill-opacity': 0.3 } });
    m.addLayer({ id: 'irr-edge', type: 'line', source: 'irr', filter: ['==', ['get', 'k'], 'edge'], paint: { 'line-color': '#f97316', 'line-width': 5, 'line-opacity': 0.9 } });
    m.addLayer({ id: 'irr-line', type: 'line', source: 'irr', filter: ['==', ['get', 'k'], 'pass'], paint: { 'line-color': '#1d4ed8', 'line-width': 3 } });
    m.addLayer({ id: 'irr-lap', type: 'line', source: 'irr', filter: ['==', ['get', 'k'], 'lap'], paint: { 'line-color': '#0d9488', 'line-width': 3 } });
    m.addLayer({ id: 'irr-turn', type: 'line', source: 'irr', filter: ['==', ['get', 'k'], 'turn'], paint: { 'line-color': '#64748b', 'line-width': 1.5, 'line-dasharray': [2, 2] } });
    m.addLayer({ id: 'irr-arrow', type: 'line', source: 'irr', filter: ['==', ['get', 'k'], 'arrow'], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#facc15', 'line-width': 3 } });
    m.addLayer({ id: 'irr-start', type: 'circle', source: 'irr', filter: ['==', ['get', 'k'], 'start'], paint: { 'circle-radius': 8, 'circle-color': '#16a34a', 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 } });
    m.addLayer({ id: 'irr-stop', type: 'circle', source: 'irr', filter: ['==', ['get', 'k'], 'stop'], paint: { 'circle-radius': 8, 'circle-color': '#dc2626', 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 } });
    m.addLayer({ id: 'irr-end', type: 'circle', source: 'irr', filter: ['==', ['get', 'k'], 'end'], paint: { 'circle-radius': 4, 'circle-color': '#1d4ed8', 'circle-stroke-color': '#fff', 'circle-stroke-width': 1.5 } });
    m.addSource('iso', { type: 'geojson', data: EMPTY });
    m.addLayer({ id: 'iso-fill', type: 'fill', source: 'iso', filter: ['==', ['get', 'k'], 'p'], paint: { 'fill-color': ['get', 'c'], 'fill-opacity': 0.22 } });
    m.addLayer({ id: 'iso-pline', type: 'line', source: 'iso', filter: ['==', ['get', 'k'], 'p'], paint: { 'line-color': ['get', 'c'], 'line-width': 2.5 } });
    m.addLayer({ id: 'iso-buf', type: 'line', source: 'iso', filter: ['==', ['get', 'k'], 'b'], paint: { 'line-color': '#dc2626', 'line-width': 2.5, 'line-dasharray': [3, 2] } });
    if (CMP.iso) m.getSource('iso').setData(CMP.iso);
    m.addSource('aog', { type: 'geojson', data: EMPTY });
    m.addLayer({ id: 'aog-line', type: 'line', source: 'aog', layout: { visibility: S.aogOn ? 'visible' : 'none', 'line-cap': 'round' }, paint: { 'line-opacity': ['case', ['==', ['get', 'hid'], 1], 0.35, 1], 'line-color': ['case', ['==', ['get', 'k'], 'bnd'], '#a78bfa', ['==', ['get', 'k'], 'head'], '#22d3ee', '#ec4899'], 'line-width': ['case', ['==', ['get', 'gi'], CMP.aogSel ?? -1], 6, 2.5], 'line-dasharray': ['case', ['==', ['get', 'k'], 'ab'], ['literal', [1]], ['==', ['get', 'k'], 'head'], ['literal', [1, 1]], ['literal', [3, 1.5]]] } });
    m.getSource('aog').setData({ type: 'FeatureCollection', features: aogFeatures(S.fields.find(f => f.id === S.field.id) || S.field, CMP.aogEd ? 'edit' : true) });
    m.addSource('grid', { type: 'geojson', data: EMPTY });
    m.addLayer({ id: 'grid-fill', type: 'fill', source: 'grid', paint: { 'fill-color': ['get', 'col'], 'fill-opacity': 0.55 } });
    // grille d'essai : la faire glisser pour la déplacer (souris ou doigt), dans l'écran Tracés
    const gStart = e => { if (!CMP.grid || CMP.mode !== 'tools' || CMP.gridPlacing || CMP.drawing || CMP.aogAdd) return; if (e.points && e.points.length > 1) return; e.preventDefault(); CMP.gridDrag = { m, ll0: e.lngLat, c0: CMP.grid.center.slice() }; m.dragPan.disable(); m.getCanvas().style.cursor = 'grabbing'; };
    const gMove = e => { const d = CMP.gridDrag; if (!d || d.m !== m) return; CMP.grid = gridBuild([d.c0[0] + e.lngLat.lng - d.ll0.lng, d.c0[1] + e.lngLat.lat - d.ll0.lat], CMP.grid.ang, CMP.grid); gridShow(); d.moved = true; };
    const gEnd = () => { const d = CMP.gridDrag; if (!d || d.m !== m) return; CMP.gridDrag = null; m.dragPan.enable(); m.getCanvas().style.cursor = ''; if (d.moved) CMP.gridDragT = Date.now(); };
    m.on('mousedown', 'grid-fill', gStart); m.on('touchstart', 'grid-fill', gStart); m.on('mousemove', gMove); m.on('touchmove', gMove); m.on('mouseup', gEnd); m.on('touchend', gEnd);
    m.on('mouseenter', 'grid-fill', () => { if (CMP.mode === 'tools' && !CMP.gridDrag) m.getCanvas().style.cursor = 'move'; }); m.on('mouseleave', 'grid-fill', () => { if (!CMP.gridDrag) m.getCanvas().style.cursor = ''; });
    m.addLayer({ id: 'grid-line', type: 'line', source: 'grid', paint: { 'line-color': ['case', ['==', ['get', 'sel'], 1], '#facc15', '#111827'], 'line-width': ['case', ['==', ['get', 'sel'], 1], 4, 1.5] } });
    if (CMP.grid) gridShow();
    m.addSource('pt', { type: 'geojson', data: EMPTY });
    m.addLayer({ id: 'pt', type: 'circle', source: 'pt', paint: { 'circle-radius': 7, 'circle-color': 'rgba(0,0,0,0)', 'circle-stroke-color': '#111', 'circle-stroke-width': 2.5 } });
    cmpRender(CMP.maps.indexOf(m));
  });
  m.on('move', () => { if (CMP.sync) return; CMP.sync = true; const o = CMP.maps.find(x => x !== m); if (o) o.jumpTo({ center: m.getCenter(), zoom: m.getZoom(), bearing: m.getBearing() }); CMP.sync = false; });
  m.on('mousemove', e => { CMP.pending = e.lngLat; if (!CMP.raf) CMP.raf = requestAnimationFrame(() => { CMP.raf = 0; cmpProbe(CMP.pending); }); });
  m.on('click', e => {
    if (CMP.gridPlacing) { gridPlaceAt(e.lngLat); return; }
    if (CMP.aogAdd) { aogAddPt(e.lngLat); return; }
    if (CMP.aogEd && m.getLayer('aog-line')) { const f = m.queryRenderedFeatures([[e.point.x - 6, e.point.y - 6], [e.point.x + 6, e.point.y + 6]], { layers: ['aog-line'] }).find(x => x.properties.gi !== undefined && x.properties.gi !== null); if (f) { aogSelect(+f.properties.gi); return; } }
    if (CMP.drawing) { CMP.zone.push([e.lngLat.lng, e.lngLat.lat]); cmpZoneShow(); return; }
    if (CMP.gridDragT && Date.now() - CMP.gridDragT < 400) return; // fin d'un glisser
    if (CMP.grid && CMP.mode === 'tools' && m.getLayer('grid-fill')) { const f = m.queryRenderedFeatures(e.point, { layers: ['grid-fill'] })[0]; if (f) { gridPick(f.properties.i); return; } }
    cmpProbe(e.lngLat); });
  m.on('dblclick', e => { if (CMP.drawing) { e.preventDefault(); cmpZoneEnd(); } });
  return m;
}
// deux écrans dans la même fenêtre : « Comparer » (deux cartes) et « Tracés » (une carte : zone, périmètre, passages)
function cmpOpen(mode) {
  if (!S.field) return flash("Choisissez d'abord une parcelle.");
  const one = mode === 'tools'; CMP.mode = mode;
  $('cmp').classList.toggle('single', one);
  ['cmpIsoBtn', 'cmpIrrBtn', 'cmpSprBtn', 'cmpGridBtn', 'cmpAogEdBtn'].forEach(id => $(id).hidden = !one);
  if (!one) ['cmpIrrBox', 'cmpSprBox', 'cmpIsoBox', 'cmpGridBox', 'cmpAogBox'].forEach(id => $(id).hidden = true);
  CMP.layers = cmpLayers(); CMP.last = null;
  // sans carte calculée, on ouvre quand même (photo aérienne) : utile pour dessiner une zone ou vérifier un isolement
  const opts = CMP.layers.length ? layerOptions(CMP.layers) : '<option value="">Photo aérienne seule</option>';
  $('cmpSelA').innerHTML = (one && CMP.layers.length ? '<option value="">Photo aérienne seule</option>' : '') + opts; $('cmpSelB').innerHTML = opts;
  if (one) $('cmpSelA').value = '';
  else if (CMP.layers.length) { const prefA = CMP.layers.find(l => l.kind === 'bio') || CMP.layers[0], prefB = CMP.layers.find(l => l.kind === 'yield') || CMP.layers.find(l => l !== prefA) || prefA;
    $('cmpSelA').value = prefA.id; $('cmpSelB').value = prefB.id; }
  $('cmpTitle').textContent = `${one ? 'Tracés' : 'Comparer'} · ${S.field.name}`; renderCmpTrials();
  $('cmp').hidden = false;
  CMP.maps.forEach(m => m.remove()); CMP.maps = [];
  CMP.maps = one ? [cmpMap('cmpMapA')] : [cmpMap('cmpMapA'), cmpMap('cmpMapB')];
  const b = C.bboxOf(S.field.rings); CMP.maps.forEach(m => m.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: 20, duration: 0 }));
  $('cmpRead').textContent = 'Passez le pointeur sur une carte (sur téléphone : touchez-la).';
  CMP.zone = []; CMP.drawing = false; $('cmpDraw').classList.remove('on'); $('cmpDrawOk').hidden = true; $('cmpDrawClear').hidden = true; $('cmpZone').hidden = true;
}
$('btnCmp').onclick = () => cmpOpen('cmp');
$('btnTools').onclick = () => cmpOpen('tools');
// zone dessinée : reproduite sur les deux cartes, avec les statistiques de chaque couche dans la zone
CMP.zone = []; CMP.drawing = false;
function cmpZoneData() {
  const p = CMP.zone || [], f = p.map(c => ({ type: 'Feature', geometry: { type: 'Point', coordinates: c } }));
  if (p.length >= 3) f.unshift({ type: 'Feature', geometry: { type: 'Polygon', coordinates: [p.concat([p[0]])] } });
  else if (p.length === 2) f.unshift({ type: 'Feature', geometry: { type: 'LineString', coordinates: p } });
  return { type: 'FeatureCollection', features: CMP.drawing ? f : f.filter(x => x.geometry.type !== 'Point') };
}
function cmpZoneShow() {
  CMP.maps.forEach(m => m.getSource('zone') && m.getSource('zone').setData(cmpZoneData()));
  $('cmpDrawOk').disabled = CMP.zone.length < 3;
  if (CMP.drawing) $('cmpRead').textContent = CMP.zone.length < 3 ? `Touchez la carte pour placer les points de la zone (${CMP.zone.length}/3 minimum), puis « Terminer la zone ».` : `${CMP.zone.length} points · « Terminer la zone » ou double-clic.`;
}
function cmpZoneStats() {
  const ring = C.closeRing(CMP.zone.slice()), g = S.g, inZ = [], xs = ring.map(p => p[0]), ys = ring.map(p => p[1]);
  const i0 = Math.max(0, Math.floor((Math.min(...xs) - g.west) / g.dLon)), i1 = Math.min(g.nx - 1, Math.ceil((Math.max(...xs) - g.west) / g.dLon));
  const j0 = Math.max(0, Math.floor((g.north - Math.max(...ys)) / g.dLat)), j1 = Math.min(g.ny - 1, Math.ceil((g.north - Math.min(...ys)) / g.dLat));
  for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) { const k = j * g.nx + i; if (!S.mask[k]) continue; const c = C.cellCenter(g, i, j); if (C.pointInPolygon(c[0], c[1], [ring])) inZ.push(k); }
  if (!inZ.length) { $('cmpZone').hidden = false; $('cmpZone').innerHTML = 'La zone ne recouvre pas la parcelle.'; return; }
  const ha = inZ.length * g.cell * g.cell / 1e4;
  const row = side => {
    const l = CMP.layers.find(x => x.id === $(side ? 'cmpSelB' : 'cmpSelA').value); if (!l) return '';
    if (l.defs) { const cnt = new Map(); for (const k of inZ) cnt.set(l.grid[k], (cnt.get(l.grid[k]) || 0) + 1); return `<tr><td>${esc(l.label)}</td><td colspan="3">${[...cnt].sort((a, b) => b[1] - a[1]).map(([v, n]) => { const d = l.defs.find(x => x.id === v); return `${esc(d ? d.name : '?')} ${Math.round(100 * n / inZ.length)} %`; }).join(' · ')}</td></tr>`; }
    const z = C.describe(Float32Array.from(inZ, k => l.grid[k])), all = C.describe(l.grid), dif = z.mean - all.mean;
    return `<tr><td>${esc(l.label)}</td><td><b>${fmt(z.mean, l.d)}</b></td><td>${fmt(z.p5, l.d)}–${fmt(z.p95, l.d)}</td><td>${fmt(all.mean, l.d)} (${dif >= 0 ? '+' : ''}${fmt(all.mean ? 100 * dif / all.mean : 0, 0)} %)</td></tr>`;
  };
  $('cmpZone').hidden = false;
  $('cmpZone').innerHTML = `<b>Zone dessinée · ${fmt(ha, 2)} ha</b> (${fmt(100 * inZ.length / S.mask.reduce((a, b) => a + b, 0), 0)} % de la parcelle)<table><tr><th>Carte</th><th>Moyenne zone</th><th>Plage 5–95 %</th><th>Moyenne parcelle (écart)</th></tr>${row(0)}${CMP.maps.length > 1 ? row(1) : ''}</table>`;
}
function cmpZoneEnd() {
  if (CMP.zone.length < 3) return;
  $('cmpSave').hidden = false; $('cmpNewField').hidden = CMP.mode !== 'tools';
  CMP.drawing = false; $('cmpDraw').classList.remove('on'); $('cmpDrawOk').hidden = true; $('cmpDrawClear').hidden = false;
  CMP.maps.forEach(m => m.doubleClickZoom.enable());
  cmpZoneShow(); cmpZoneStats(); $('cmpRead').textContent = 'Passez le pointeur sur une carte (sur téléphone : touchez-la).';
}
$('cmpDraw').onclick = () => {
  $('cmpSave').hidden = true; $('cmpNewField').hidden = true; $('cmpTrials').value = '';
  CMP.drawing = true; CMP.zone = []; $('cmpDraw').classList.add('on'); $('cmpDrawOk').hidden = false; $('cmpDrawClear').hidden = false; $('cmpZone').hidden = true;
  CMP.maps.forEach(m => m.doubleClickZoom.disable());
  cmpZoneShow();
};
$('cmpDrawOk').onclick = cmpZoneEnd;
$('cmpDrawClear').onclick = () => { $('cmpSave').hidden = true; $('cmpNewField').hidden = true; if ($('cmpTrials').value) $('cmpTrials').value = ''; CMP.drawing = false; CMP.zone = []; $('cmpDraw').classList.remove('on'); $('cmpDrawOk').hidden = true; $('cmpDrawClear').hidden = true; $('cmpZone').hidden = true; CMP.maps.forEach(m => m.doubleClickZoom.enable()); cmpZoneShow(); };
$('cmpSelA').onchange = () => { cmpRender(0); if (CMP.last) cmpProbe(CMP.last); if (!CMP.drawing && CMP.zone.length >= 3) cmpZoneStats(); if (CMP.grid && CMP.mode === 'cmp') gridOpen(CMP.grid); };
$('cmpSelB').onchange = () => { cmpRender(1); if (CMP.last) cmpProbe(CMP.last); if (!CMP.drawing && CMP.zone.length >= 3) cmpZoneStats(); if (CMP.grid && CMP.mode === 'cmp') gridOpen(CMP.grid); };
$('cmpClose').onclick = () => { $('aogEdOff').click(); $('grOff').click(); $('irrOff').click(); $('sprOff').click(); $('cmpIsoOff').click(); $('cmpDrawClear').click(); $('cmp').hidden = true; CMP.maps.forEach(m => m.remove()); CMP.maps = []; };
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('cmp').hidden) $('cmpClose').click(); });



// ---------- Modifier et réexporter les données AgOpenGPS (écran Tracés) ----------
// lignes de guidage (renommer, masquer, décaler, supprimer, ajouter une ligne AB ou reprendre le 1er passage du
// pulvérisateur / de l'irrigation), tournière recréée à une distance du bord ; export TrackLines.txt, Headland.txt,
// Boundary.txt dans le repère du champ (Field.txt). Les fichiers remplacent ceux du dossier du champ dans AgOpenGPS.
CMP.aogEd = false; CMP.aogSel = -1; CMP.aogAdd = null;
const curField = () => S.field && (S.fields.find(f => f.id === S.field.id) || S.field);
async function aogSaveField(f, noAuto) { f.updated = Date.now(); await DB.put('fields', f); const k = S.fields.findIndex(x => x.id === f.id); if (k >= 0) S.fields[k] = f; if (S.field && S.field.id === f.id) S.field = f; aogShow(); if (!noAuto) aogAutoSoon(); }
function aogSelect(i) {
  CMP.aogSel = i; CMP.maps.forEach(m => m.getLayer('aog-line') && m.setPaintProperty('aog-line', 'line-width', ['case', ['==', ['get', 'gi'], i], 6, 2.5]));
  $('aogList').querySelectorAll('tr[data-ai]').forEach(tr => tr.classList.toggle('on', +tr.dataset.ai === i));
}
function aogRender() {
  const f = curField(), G = (f && f.guides) || [], K = { ab: 'Ligne AB', curve: 'Courbe', bnd: 'Bordure' };
  $('aogList').innerHTML = (G.length ? `<div class="scroll"><table><tr><th>Ligne</th><th>Type</th><th>Visible</th><th>Décaler (m)</th><th></th></tr>${G.map((g, i) => `<tr data-ai="${i}"${i === CMP.aogSel ? ' class="on"' : ''}><td><input type="text" data-an="${i}" value="${esc(g.name || '')}" style="min-width:120px"></td><td>${K[g.kind] || g.kind}</td><td><input type="checkbox" data-av="${i}"${g.vis !== false ? ' checked' : ''} aria-label="Visible"></td><td style="white-space:nowrap"><input type="number" data-ao="${i}" value="" placeholder="+ droite / − gauche" step="0.1" style="width:120px"> <button class="btn small ghost" data-aob="${i}">OK</button></td><td><button class="btn small danger" data-ad="${i}" aria-label="Supprimer">✕</button></td></tr>`).join('')}</table></div>` : '<p class="hint">Aucune ligne de guidage : importez le dossier Fields d\'AgOpenGPS, ou ajoutez-en une.</p>')
    + `<p class="hint" style="margin:4px 0">${f && f.headland ? `Tournière : ${f.headland.length} contour(s), en cyan sur la carte.` : 'Pas de tournière.'} ${f && f.aogOrigin ? 'Origine du champ AgOpenGPS connue.' : 'Origine du champ inconnue : le fichier Field.txt sera demandé à l\'export.'}</p>`;
}
// décalage perpendiculaire (m) d'une ligne, positif à droite du sens A → B
function aogOffset(g, d) {
  const pts = g.pts, lat = pts[0][1], mx = C.mPerDegLon(lat), my = C.mPerDegLat(lat), n = pts.length;
  g.pts = pts.map((p, i) => { const a = pts[Math.max(0, i - 1)], b = pts[Math.min(n - 1, i + 1)], dx = (b[0] - a[0]) * mx, dy = (b[1] - a[1]) * my, L = Math.hypot(dx, dy) || 1; return [p[0] + dy / L * d / mx, p[1] - dx / L * d / my]; });
}
$('aogList').addEventListener('change', async e => {
  const t = e.target, f = curField(); if (!f || !f.guides) return;
  if (t.dataset.an) { f.guides[+t.dataset.an].name = t.value.trim(); await aogSaveField(f); }
  if (t.dataset.av) { f.guides[+t.dataset.av].vis = t.checked; await aogSaveField(f); }
});
$('aogList').addEventListener('click', async e => {
  const f = curField(); if (!f || !f.guides) return;
  const tr = e.target.closest('tr[data-ai]'), ob = e.target.closest('[data-aob]'), dl = e.target.closest('[data-ad]');
  if (ob) { const i = +ob.dataset.aob, v = parseFloat(String($('aogList').querySelector(`[data-ao="${i}"]`).value).replace(',', '.')); if (!Number.isFinite(v) || !v) return flash('Indiquez un décalage en mètres (+ à droite, − à gauche du sens A → B).'); aogOffset(f.guides[i], v); await aogSaveField(f); aogRender(); aogSelect(i); flash(`« ${f.guides[i].name} » décalée de ${fmt(v, 1)} m.`); return; }
  if (dl) { const i = +dl.dataset.ad; if (!confirm(`Supprimer la ligne « ${f.guides[i].name} » ?`)) return; f.guides.splice(i, 1); CMP.aogSel = -1; await aogSaveField(f); aogRender(); return; }
  if (tr && !e.target.closest('input')) aogSelect(+tr.dataset.ai);
});
$('cmpAogEdBtn').onclick = () => {
  $('cmpAogBox').hidden = !$('cmpAogBox').hidden; CMP.aogEd = !$('cmpAogBox').hidden;
  if (CMP.aogEd && !S.aogOn) aogToggle(); aogShow(); aogRender(); CMP.maps.forEach(m => m.resize());
};
$('aogEdOff').onclick = () => { CMP.aogEd = false; CMP.aogAdd = null; CMP.aogSel = -1; $('cmpAogBox').hidden = true; aogShow(); };
$('aogAddAB').onclick = () => { CMP.aogAdd = []; $('cmpRead').textContent = 'Touchez le point A de la nouvelle ligne, puis le point B.'; };
async function aogAddPt(ll) {
  CMP.aogAdd.push([ll.lng, ll.lat]);
  if (CMP.aogAdd.length < 2) { $('cmpRead').textContent = 'Point A placé : touchez le point B.'; return; }
  const f = curField(), pts = CMP.aogAdd; CMP.aogAdd = null;
  const name = prompt('Nom de la ligne', `AB ${((f.guides || []).length) + 1}`); if (!name) { $('cmpRead').textContent = ''; return; }
  f.guides = (f.guides || []).concat([{ name: name.trim(), kind: 'ab', mode: 2, nudge: 0, vis: true, pts }]);
  await aogSaveField(f); aogRender(); aogSelect(f.guides.length - 1); $('cmpRead').textContent = 'Ligne ajoutée.';
}
$('aogFromPlan').onclick = async () => {
  const P = CMP.irr && CMP.irr.plans[CMP.irr.cur]; if (!P || !P.lines.length) return flash('Tracez d\'abord les passages (Pulvérisateur ou Irrigation) et choisissez une proposition.', 6000);
  const l = P.lines[0], f = curField(), curve = l.length > 2;
  const name = prompt('Nom de la ligne', `${CMP.irr.kind === 'spr' ? 'Pulvé' : 'Enrouleur'} ${P.ax.label.replace(/\s*\(.*\)/, '')}`); if (!name) return;
  f.guides = (f.guides || []).concat([{ name: name.trim(), kind: curve ? 'curve' : 'ab', mode: curve ? 4 : 2, nudge: 0, vis: true, pts: l.map(p => p.slice()) }]);
  await aogSaveField(f); if ($('cmpAogBox').hidden) $('cmpAogEdBtn').click(); else aogRender(); aogSelect(f.guides.length - 1);
  flash(`Ligne « ${name.trim()} » créée sur le 1er passage : exportez TrackLines.txt pour l'avoir dans AgOpenGPS.`, 7000);
};
$('aogHeadGo').onclick = async () => {
  const d = +$('aogHeadD').value; if (!(d > 0)) return flash('Indiquez la largeur de la tournière en mètres.');
  if (!window.turf) await loadScript('lib/turf.min.js');
  const f = curField(), b = window.turf.buffer(window.turf.polygon(f.rings), -d, { units: 'meters', steps: 8 });
  if (!b || !b.geometry) return flash('Tournière impossible : la parcelle est trop étroite pour cette largeur.');
  const polys = b.geometry.type === 'Polygon' ? [b.geometry.coordinates] : b.geometry.coordinates;
  f.headland = polys.sort((p, q) => q[0].length - p[0].length).flat();
  await aogSaveField(f); aogRender(); flash(`Tournière recréée à ${fmt(d, 0)} m du bord. Elle sert au pulvérisateur ; exportez Headland.txt pour AgOpenGPS.`, 7000);
};
$('aogHeadDel').onclick = async () => { const f = curField(); if (!f.headland || !confirm('Supprimer la tournière ?')) return; delete f.headland; await aogSaveField(f); aogRender(); };
// export dans le repère du champ ; sans origine connue, on demande Field.txt puis on reprend l'export
function aogNeedOrigin(fn) { const f = curField(); if (f.aogOrigin) return false; S.aogAfter = fn; flash("Choisissez le fichier Field.txt de ce champ (dossier AgOpenGPS/Fields/…) : il donne l'origine du champ.", 8000); $('inFieldTxt').click(); return true; }
function dlTxt(name, txt) { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([txt], { type: 'text/plain' })); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000); }
function tracksTxt(guides, o) {
  const P = C.LocalPlane(o.lat, o.lon), out = ['$TrackLines'], hd = (a, b) => { let h = Math.atan2(b.e - a.e, b.n - a.n); if (h < 0) h += 2 * Math.PI; return h; }, xy = q => `${q.e.toFixed(3)},${q.n.toFixed(3)}`;
  for (const g of guides) {
    if (!g.pts || g.pts.length < 2) continue;
    const pts = g.pts.map(p => P.toLocal(p[1], p[0])), A = pts[0], B = pts[pts.length - 1], mode = g.mode || (g.kind === 'curve' ? 4 : 2), cur = mode !== 2;
    out.push(g.name || 'Ligne', hd(A, B).toFixed(6), xy(A), xy(B), String(g.nudge || 0), String(mode), g.vis === false ? 'False' : 'True', String(cur ? pts.length : 0));
    if (cur) pts.forEach((q, i) => out.push(`${xy(q)},${hd(pts[Math.max(0, i - 1)], pts[Math.min(pts.length - 1, i + 1)]).toFixed(5)}`));
  }
  return out.join('\r\n') + '\r\n';
}
$('aogExpTracks').onclick = function go() {
  const f = curField(); if (!f) return; if (aogNeedOrigin(go)) return;
  if (!(f.guides || []).length) return flash('Aucune ligne à exporter.');
  dlTxt('TrackLines.txt', tracksTxt(f.guides, f.aogOrigin));
  flash('TrackLines.txt prêt : fermez le champ dans AgOpenGPS, remplacez le fichier du dossier du champ (gardez une copie de l\'ancien), puis rouvrez le champ.', 9000);
};
$('aogExpHead').onclick = function go() {
  const f = curField(); if (!f) return; if (aogNeedOrigin(go)) return;
  if (!f.headland) return flash('Pas de tournière : recréez-la d\'abord.');
  dlTxt('Headland.txt', boundaryTxt(f.headland, f.aogOrigin, '$Headland'));
  flash('Headland.txt prêt : remplacez celui du dossier du champ dans AgOpenGPS (gardez une copie de l\'ancien).', 8000);
};
$('aogExpBnd').onclick = () => { S.aogAfter = null; exportBoundary(); };
// ---------- Périmètre d'isolement (Comparer) ----------
// tampon de d mètres autour de la zone (ou de la parcelle) ; parcelles du Carnet et parcelles voisines du RPG (IGN)
// qui le touchent, avec leur culture et leur distance au plus près
const RPG_GROUP = { 1: 'Blé tendre', 2: 'Maïs', 3: 'Orge', 4: 'Autres céréales', 5: 'Colza', 6: 'Tournesol', 7: 'Autres oléagineux', 8: 'Protéagineux', 9: 'Plantes à fibres', 11: 'Gel', 14: 'Riz', 15: 'Légumineuses à grains', 16: 'Fourrage', 17: 'Estives, landes', 18: 'Prairie permanente', 19: 'Prairie temporaire', 20: 'Vergers', 21: 'Vignes', 22: 'Fruits à coque', 23: 'Oliviers', 24: 'Autres cultures industrielles', 25: 'Légumes, fleurs', 28: 'Divers' };
const RPG_CODE = { MIS: 'Maïs', MIE: 'Maïs ensilage', MID: 'Maïs doux', BTH: 'Blé tendre hiver', BTP: 'Blé tendre printemps', BDH: 'Blé dur hiver', ORH: 'Orge hiver', ORP: 'Orge printemps', CZH: 'Colza hiver', TRN: 'Tournesol', TTH: 'Triticale', SOJ: 'Soja', LUD: 'Lupin doux', PPH: 'Prairie permanente', PTR: 'Prairie temporaire', JNO: 'Jachère', SRS: 'Sorgho', AVH: 'Avoine hiver', FVL: 'Féverole', PHI: 'Pois hiver', PPR: 'Pois printemps' };
CMP.iso = null;
// cultures suivies pour l'isolement : couleur du contour sur la carte
const ISO_CROPS = { mais: { label: 'Maïs', color: '#dc2626' }, tournesol: { label: 'Tournesol', color: '#eab308' }, lupin: { label: 'Lupin', color: '#a855f7' }, pois: { label: 'Pois', color: '#16a34a' } };
function isoCrop(code, grp) {
  code = String(code || '').toUpperCase();
  if (grp === '2' || /^MI[SED]$/.test(code)) return 'mais';
  if (code === 'TRN' || code === 'TRS') return 'tournesol';
  if (/^(LD[HP]|LUD|LUP|LUH)$/.test(code)) return 'lupin';
  if (/^(PHI|PPR|PPO|POI)$/.test(code)) return 'pois';
  return '';
}
function isoLines(T, f) { const out = []; T.flattenEach(T.polygonToLine(f), l => { if (l.geometry.type === 'LineString') out.push(l); else for (const c of l.geometry.coordinates) out.push(T.lineString(c)); }); return out; }
function isoDist(T, a, b, La, Lb) {
  if (T.booleanIntersects(a, b)) return 0;
  let m = Infinity;
  const step = (pts, lines) => { for (const p of pts) for (const l of lines) { const d = T.pointToLineDistance(p, l, { units: 'meters' }); if (d < m) m = d; } };
  step(T.coordAll(b).map(c => T.point(c)), La); step(T.coordAll(a).map(c => T.point(c)), Lb);
  return m;
}
async function cmpIsolation() {
  const d = +$('cmpIsoD').value; if (!(d > 0)) return flash('Indiquez une distance en mètres.');
  try {
    $('cmpIso').innerHTML = '<p class="hint">Calcul du périmètre…</p>';
    if (!window.turf) await loadScript('lib/turf.min.js');
    const T = window.turf, onZone = CMP.zone.length >= 3 && !CMP.drawing;
    const base = onZone ? T.polygon([C.closeRing(CMP.zone.slice())]) : T.polygon(S.field.rings);
    const buf = T.buffer(base, d, { units: 'meters', steps: 16 }), bb = T.bbox(buf), Lb = isoLines(T, base);
    let rpg = [], rpgErr = '';
    try {
      const url = `https://data.geopf.fr/wfs/ows?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature&TYPENAMES=RPG.LATEST:parcelles_graphiques&outputFormat=application/json&COUNT=2000&BBOX=${bb[1]},${bb[0]},${bb[3]},${bb[2]},urn:ogc:def:crs:EPSG::4326`;
      const r = await fetch(url); if (!r.ok) throw new Error('IGN ' + r.status);
      rpg = ((await r.json()).features || []).filter(f => f.geometry);
    } catch (e) { rpgErr = 'Registre parcellaire (IGN) indisponible : seules vos parcelles du Carnet sont vérifiées.'; }
    const ownF = S.fields.map(f => ({ f, poly: T.polygon(f.rings) }));
    const ownOf = poly => { const c = T.pointOnFeature(poly); const o = ownF.find(x => T.booleanPointInPolygon(c, x.poly)); return o ? o.f : null; };
    const rows = [], seenOwn = new Set(), filt = $('cmpIsoF').value;
    for (const ft of rpg) {
      if (!T.booleanIntersects(ft, buf)) continue;
      const own = ownOf(ft), p = ft.properties || {}, grp = String(p.code_group || ''), cult = RPG_CODE[p.code_cultu] || RPG_GROUP[grp] || p.code_cultu || '?';
      if (own && own.id === S.field.id && !onZone) continue;
      if (own) seenOwn.add(own.id);
      const dist = isoDist(T, base, ft, Lb, isoLines(T, ft));
      if (onZone && dist === 0 && own && own.id === S.field.id) continue;
      rows.push({ geo: ft, name: own ? own.name : 'Voisin · îlot ' + (p.num_ilot || '?'), own: !!own, cult, grp, crop: isoCrop(p.code_cultu, grp), ha: p.surf_parc, dist });
    }
    for (const o of ownF) {
      if (o.f.id === S.field.id || seenOwn.has(o.f.id) || !T.booleanIntersects(o.poly, buf)) continue;
      rows.push({ geo: o.poly, name: o.f.name, own: true, cult: 'culture non connue', grp: '', crop: '', ha: o.f.areaHa, dist: isoDist(T, base, o.poly, Lb, isoLines(T, o.poly)) });
    }
    const R = rows.filter(r => !filt || r.crop === filt).sort((a, b) => a.dist - b.dist);
    const col = r => r.crop ? ISO_CROPS[r.crop].color : r.own ? '#f97316' : '#93c5fd';
    CMP.iso = { type: 'FeatureCollection', features: [Object.assign(T.clone(buf), { properties: { k: 'b' } })].concat(R.map(r => ({ type: 'Feature', geometry: r.geo.geometry, properties: { k: 'p', c: col(r) } }))) };
    CMP.maps.forEach(m => { m.resize(); m.getSource('iso') && m.getSource('iso').setData(CMP.iso); });
    if (CMP.maps[0]) CMP.maps[0].fitBounds([[bb[0], bb[1]], [bb[2], bb[3]]], { padding: 16, duration: 0 });
    const sum = Object.keys(ISO_CROPS).map(k => { const L = R.filter(r => r.crop === k); return L.length ? `<b style="color:${ISO_CROPS[k].color}">${ISO_CROPS[k].label} : ${L.length}, le plus proche à ${L[0].dist < 1 ? '0' : fmt(L[0].dist, 0)} m</b>` : ''; }).filter(Boolean);
    $('cmpIso').innerHTML = `<p style="margin:4px 0"><b>${R.length} parcelle(s) à moins de ${fmt(d, 0)} m</b> ${onZone ? 'de la zone' : 'de ' + esc(S.field.name)}.</p><p style="margin:4px 0">${sum.length ? sum.join(' · ') : 'Aucun maïs, tournesol, lupin ni pois déclaré dans ce périmètre.'}</p>${rpgErr ? `<p class="hint">${rpgErr}</p>` : ''}
      ${R.length ? `<div class="scroll"><table><tr><th>Parcelle</th><th>Culture déclarée</th><th>ha</th><th>Distance</th></tr>${R.map(r => `<tr${r.crop ? ` style="color:${ISO_CROPS[r.crop].color};font-weight:600"` : ''}><td>${esc(r.name)}${r.own ? ' <small>(vous)</small>' : ''}</td><td>${esc(r.cult)}</td><td>${Number.isFinite(+r.ha) ? fmt(+r.ha, 1) : ''}</td><td>${r.dist < 1 ? 'contiguë' : fmt(r.dist, 0) + ' m'}</td></tr>`).join('')}</table></div>` : ''}
      <p class="hint">Contours : ${Object.values(ISO_CROPS).map(c => `<b style="color:${c.color}">${c.label}</b>`).join(' · ')} · <b style="color:#f97316">vos autres parcelles</b> · <b style="color:#60a5fa">autres cultures des voisins</b>. Distance mesurée bord à bord.</p>`;
  } catch (err) { $('cmpIso').innerHTML = ''; flash('Périmètre impossible : ' + err.message, 7000); }
}
$('cmpIsoBtn').onclick = () => { $('cmpIsoBox').hidden = !$('cmpIsoBox').hidden; if (!$('cmpIsoBox').hidden) cmpIsolation(); };
$('cmpIsoGo').onclick = cmpIsolation;
$('cmpIsoF').onchange = cmpIsolation;
$('cmpIsoOff').onclick = () => { CMP.iso = null; CMP.maps.forEach(m => m.getSource('iso') && m.getSource('iso').setData(EMPTY)); $('cmpIso').innerHTML = ''; $('cmpIsoBox').hidden = true; };

// ---------- Passages d'irrigation (Comparer) ----------
// Plusieurs propositions : passages parallèles à une bordure (ou au plus petit rectangle englobant), ou courbes le long
// d'une bordure courbe (rayon mini réglable, très grand pour l'enrouleur). Premier passage à d m de la bordure,
// écartement régulier ≤ largeur max, bouts arrêtés à d m du bord. Couverture : chaque passage arrose jusqu'à la portée
// du canon (de chaque côté et au-delà des bouts) → surface non arrosée (pointes, bouts) et surface arrosée hors contour.
CMP.irr = null; CMP.irrGeo = null;
function irrFrame(rings) {
  const P = rings[0], lat0 = P.reduce((s, p) => s + p[1], 0) / P.length, lon0 = P.reduce((s, p) => s + p[0], 0) / P.length;
  const mx = C.mPerDegLon(lat0), my = C.mPerDegLat(lat0);
  return { to: p => [(p[0] - lon0) * mx, (p[1] - lat0) * my], from: q => [q[0] / mx + lon0, q[1] / my + lat0] };
}
function dpSimplify(pts, tol) {
  if (pts.length < 3) return pts.slice();
  const d2 = (p, a, b) => { const dx = b[0] - a[0], dy = b[1] - a[1], L = dx * dx + dy * dy || 1e-9, t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L)); return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy); };
  let im = 0, dm = 0; for (let i = 1; i < pts.length - 1; i++) { const d = d2(pts[i], pts[0], pts[pts.length - 1]); if (d > dm) { dm = d; im = i; } }
  if (dm <= tol) return [pts[0], pts[pts.length - 1]];
  const A = dpSimplify(pts.slice(0, im + 1), tol), B = dpSimplify(pts.slice(im), tol);
  return A.slice(0, -1).concat(B);
}
const compass = a => { let d = ((90 - a * 180 / Math.PI) % 180 + 180) % 180; return d < 22.5 || d >= 157.5 ? 'Nord-Sud' : d < 67.5 ? 'NE-SO' : d < 112.5 ? 'Est-Ouest' : 'NO-SE'; };
// géométrie plane (mètres)
function segD(q, a, b) { const dx = b[0] - a[0], dy = b[1] - a[1], L = dx * dx + dy * dy || 1e-9, t = Math.max(0, Math.min(1, ((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / L)); return Math.hypot(q[0] - a[0] - t * dx, q[1] - a[1] - t * dy); }
function polyD(q, P) { let m = Infinity; for (let i = 0; i < P.length - 1; i++) { const d = segD(q, P[i], P[i + 1]); if (d < m) m = d; } return m; }
function sDist(q, P) { // distance signée (> 0 à gauche du sens de P)
  let m = Infinity, s = 1;
  for (let i = 0; i < P.length - 1; i++) { const a = P[i], b = P[i + 1], d = segD(q, a, b); if (d < m) { m = d; s = (b[0] - a[0]) * (q[1] - a[1]) - (b[1] - a[1]) * (q[0] - a[0]) >= 0 ? 1 : -1; } }
  return m * s;
}
function pipM(q, RM) { let ins = false; for (const r of RM) for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const a = r[i], b = r[j]; if ((a[1] > q[1]) !== (b[1] > q[1]) && q[0] < (b[0] - a[0]) * (q[1] - a[1]) / (b[1] - a[1]) + a[0]) ins = !ins; } return ins; }
function plLen(P) { let s = 0; for (let i = 0; i < P.length - 1; i++) s += Math.hypot(P[i + 1][0] - P[i][0], P[i + 1][1] - P[i][1]); return s; }
function resample(P, h) {
  const out = [P[0]]; let carry = 0;
  for (let i = 0; i < P.length - 1; i++) { const a = P[i], b = P[i + 1], L = Math.hypot(b[0] - a[0], b[1] - a[1]); let t = h - carry;
    while (t <= L) { out.push([a[0] + (b[0] - a[0]) * t / L, a[1] + (b[1] - a[1]) * t / L]); t += h; } carry = L - (t - h); }
  const e = P[P.length - 1], l = out[out.length - 1]; if (Math.hypot(e[0] - l[0], e[1] - l[1]) > h * 0.3) out.push(e);
  return out;
}
// bordures courbes : suites de côtés sans angle vif (> maxTurn), assez longues et vraiment courbées (flèche ≥ 6 m)
function curveChains(RM0, maxTurn) {
  let P = dpSimplify(RM0, 2); if (P.length > 2 && Math.hypot(P[0][0] - P[P.length - 1][0], P[0][1] - P[P.length - 1][1]) < 0.5) P = P.slice(0, -1);
  const m = P.length; if (m < 4) return [];
  const turn = i => { const a = P[(i - 1 + m) % m], b = P[i], c = P[(i + 1) % m], t = Math.atan2(c[1] - b[1], c[0] - b[0]) - Math.atan2(b[1] - a[1], b[0] - a[0]); return Math.abs(Math.atan2(Math.sin(t), Math.cos(t))); };
  const corners = []; for (let i = 0; i < m; i++) if (turn(i) > maxTurn) corners.push(i);
  if (!corners.length) corners.push(0);
  const out = [];
  for (let k = 0; k < corners.length; k++) {
    const c0 = corners[k], c1 = corners[(k + 1) % corners.length], ch = [];
    for (let i = c0; ; i = (i + 1) % m) { ch.push(P[i]); if (ch.length > 1 && i === c1) break; if (ch.length > m + 1) break; }
    const L = plLen(ch), A = ch[0], B = ch[ch.length - 1]; let sag = 0; for (const q of ch) sag = Math.max(sag, segD(q, A, B));
    if (L >= 150 && sag >= 6) out.push({ ch, L });
  }
  return out.sort((a, b) => b.L - a.L).slice(0, 2);
}
// référence courbe : arc de cercle (irrigation, rayon ≥ Rmin) ou bordure lissée (pulvérisateur), prolongée en ligne droite
function curveRef(ch, Rmin, mode, diam) {
  let P;
  if (mode === 'irr') {
    const A = ch[0], B = ch[ch.length - 1], c = Math.hypot(B[0] - A[0], B[1] - A[1]), u0 = [-(B[1] - A[1]) / c, (B[0] - A[0]) / c];
    let h = 0; for (const q of ch) { const v = (q[0] - A[0]) * u0[0] + (q[1] - A[1]) * u0[1]; if (Math.abs(v) > Math.abs(h)) h = v; }
    const sg = Math.sign(h) || 1, u = [u0[0] * sg, u0[1] * sg]; h = Math.abs(h);
    let R = (c * c / 4 + h * h) / (2 * h); if (R < Rmin) { R = Math.max(Rmin, c / 2 + 1e-6); h = R - Math.sqrt(R * R - c * c / 4); }
    if (h < 3) return null;
    const Mc = [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2], O = [Mc[0] - u[0] * (R - h), Mc[1] - u[1] * (R - h)], th = Math.atan2(u[1], u[0]), ph = Math.asin(Math.min(1, c / 2 / R));
    const n = Math.max(8, Math.ceil(2 * ph * R / 4)); P = Array.from({ length: n + 1 }, (_, i) => { const t = th - ph + 2 * ph * i / n; return [O[0] + R * Math.cos(t), O[1] + R * Math.sin(t)]; });
    if (Math.hypot(P[0][0] - A[0], P[0][1] - A[1]) > Math.hypot(P[0][0] - B[0], P[0][1] - B[1])) P.reverse();
    P = resample(P, 4);
  } else {
    P = resample(ch, 4); const w = Math.max(1, Math.min(30, Math.round(Rmin / 8)));
    for (let pass = 0; pass < 3; pass++) P = P.map((p, i) => { if (i === 0 || i === P.length - 1) return p; const a = Math.max(0, i - w), b = Math.min(P.length - 1, i + w); let x = 0, y = 0; for (let j = a; j <= b; j++) { x += P[j][0]; y += P[j][1]; } return [x / (b - a + 1), y / (b - a + 1)]; });
    P = smoothR(resample(P, 4), Rmin);
  }
  const t0 = [P[0][0] - P[1][0], P[0][1] - P[1][1]], t1 = [P[P.length - 1][0] - P[P.length - 2][0], P[P.length - 1][1] - P[P.length - 2][1]], n0 = Math.hypot(...t0), n1 = Math.hypot(...t1);
  const ext0 = [P[0][0] + t0[0] / n0 * diam, P[0][1] + t0[1] / n0 * diam], ext1 = [P[P.length - 1][0] + t1[0] / n1 * diam, P[P.length - 1][1] + t1[1] / n1 * diam];
  return resample([ext0].concat(P, [ext1]), 4);
}
function irrAxes(rings, mode, Rmin) {
  const F = irrFrame(rings), P = rings[0].map(F.to), S0 = dpSimplify(P, 8), E = [];
  for (let i = 0; i < S0.length - 1; i++) { const a = S0[i], b = S0[i + 1], L = Math.hypot(b[0] - a[0], b[1] - a[1]); if (L >= 30) E.push({ a, b, L, ang: Math.atan2(b[1] - a[1], b[0] - a[0]) }); }
  E.sort((p, q) => q.L - p.L);
  const out = [], same = (x, y) => { let d = Math.abs(((x - y) % Math.PI + Math.PI) % Math.PI); return Math.min(d, Math.PI - d) < 8 * Math.PI / 180; };
  for (const e of E) { if (out.some(o => o.edge && same(o.ang, e.ang))) continue; out.push({ edge: [e.a, e.b], ang: e.ang, label: `Bordure de ${Math.round(e.L)} m (${compass(e.ang)})` }); if (out.length >= 4) break; }
  // plus petit rectangle englobant (enveloppe convexe, calipers)
  const H = (() => { const p = P.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]), cr = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]), lo = [], up = [];
    for (const q of p) { while (lo.length >= 2 && cr(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
    for (const q of p.reverse()) { while (up.length >= 2 && cr(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop(); up.push(q); }
    return lo.slice(0, -1).concat(up.slice(0, -1)); })();
  let best = null;
  for (let i = 0; i < H.length; i++) { const a = H[i], b = H[(i + 1) % H.length], ang = Math.atan2(b[1] - a[1], b[0] - a[0]), c = Math.cos(ang), sn = Math.sin(ang);
    let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9; for (const q of H) { const xr = q[0] * c + q[1] * sn, yr = -q[0] * sn + q[1] * c; x0 = Math.min(x0, xr); x1 = Math.max(x1, xr); y0 = Math.min(y0, yr); y1 = Math.max(y1, yr); }
    const A = (x1 - x0) * (y1 - y0); if (!best || A < best.A) best = { A, ang: (x1 - x0) >= (y1 - y0) ? ang : ang + Math.PI / 2 }; }
  if (best && !out.some(o => same(o.ang, best.ang))) out.push({ edge: null, ang: best.ang, label: `Axe de la parcelle (${compass(best.ang)})` });
  // courbes
  if (Rmin > 0) {
    let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9; for (const q of P) { x0 = Math.min(x0, q[0]); x1 = Math.max(x1, q[0]); y0 = Math.min(y0, q[1]); y1 = Math.max(y1, q[1]); }
    const diam = Math.hypot(x1 - x0, y1 - y0) + 50;
    for (const c of curveChains(P, (mode === 'irr' ? 25 : 40) * Math.PI / 180)) {
      const ref = curveRef(c.ch, Rmin, mode, diam); if (!ref) continue;
      const A = c.ch[0], B = c.ch[c.ch.length - 1], ang = Math.atan2(B[1] - A[1], B[0] - A[0]);
      out.push({ curve: c.ch, ref, ang, rmin: Rmin, label: `Courbe le long de la bordure de ${Math.round(c.L)} m (${compass(ang)})` });
    }
    const cv = out.filter(o => o.curve);
    for (let i = out.length - 1; i >= 0; i--) { const e = out[i].edge; if (e && cv.some(c => polyD(e[0], c.curve) < 3 && polyD(e[1], c.curve) < 3)) out.splice(i, 1); }
  }
  return { F, axes: out };
}
// géométrie commune d'un calcul : contour en mètres, segments de bordure, grille de cellules (dedans / distance au bord)
function irrGeom(rings, F, R) {
  const RM = rings.map(r => r.map(F.to)), BD = RM.map(r => dpSimplify(r, 0.5));
  let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9; for (const q of RM[0]) { x0 = Math.min(x0, q[0]); x1 = Math.max(x1, q[0]); y0 = Math.min(y0, q[1]); y1 = Math.max(y1, q[1]); }
  const area = (x1 - x0 + 2 * R) * (y1 - y0 + 2 * R), cs = Math.max(5, Math.sqrt(area / 20000)), cells = [];
  const bD = q => { let m = Infinity; for (const r of BD) { const d = polyD(q, r); if (d < m) m = d; } return m; };
  for (let y = y0 - R + cs / 2; y < y1 + R; y += cs) for (let x = x0 - R + cs / 2; x < x1 + R; x += cs) { const q = [x, y], ins = pipM(q, RM); cells.push({ q, ins, db: ins ? bD(q) : 0 }); }
  return { RM, BD, bD, cells, cs, box: [x0, y0, x1, y1] };
}
// couverture : cellules dans le contour à plus de R de tout passage (non arrosées), hors contour à moins de R (arrosées dehors)
function irrCover(G, ml, R) {
  const segs = []; for (const l of ml) for (let i = 0; i < l.length - 1; i++) { const a = l[i], b = l[i + 1]; segs.push([a, b, Math.min(a[0], b[0]) - R, Math.max(a[0], b[0]) + R, Math.min(a[1], b[1]) - R, Math.max(a[1], b[1]) + R]); }
  const near = q => { for (const s of segs) if (q[0] >= s[2] && q[0] <= s[3] && q[1] >= s[4] && q[1] <= s[5] && segD(q, s[0], s[1]) <= R) return true; return false; };
  let tot = 0; const dry = [], wet = [];
  for (const c of G.cells) { if (c.ins) { tot++; if (!near(c.q)) dry.push(c.q); } else if (near(c.q)) wet.push(c.q); }
  const a = G.cs * G.cs / 1e4;
  return { dry, wet, dryHa: dry.length * a, wetHa: wet.length * a, dryPct: tot ? dry.length / tot * 100 : 0 };
}
// passages courbes : décalages de la référence, boucles retirées, coupés au contour (et à trim m du bord)
function curveLanes(G, ax, offs, trim, minL) {
  const P = ax.ref, N = P.map((p, i) => { const a = P[Math.max(0, i - 1)], b = P[Math.min(P.length - 1, i + 1)], L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1; return [-(b[1] - a[1]) / L * ax.side, (b[0] - a[0]) / L * ax.side]; });
  const [bx0, by0, bx1, by1] = G.box, lanes = [];
  const okIn = q => pipM(q, G.RM) && (trim <= 0 || G.bD(q) >= trim);
  offs.forEach((s, li) => {
    const Q = P.map((p, i) => [p[0] + s * N[i][0], p[1] + s * N[i][1]]);
    const ok = Q.map(q => q[0] >= bx0 - 5 && q[0] <= bx1 + 5 && q[1] >= by0 - 5 && q[1] <= by1 + 5 && okIn(q) && polyD(q, P) >= Math.abs(s) - 1.5);
    const edge = (a, b) => { let lo = a, hi = b; for (let k = 0; k < 10; k++) { const m = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2]; if (okIn(m)) lo = m; else hi = m; } return lo; };
    let run = null;
    const close = () => { if (run && run.length >= 2 && plLen(run) >= minL) lanes.push({ li, pts: dpSimplify(ax.rmin ? smoothR(resample(run, 4), ax.rmin) : run, 0.3) }); run = null; };
    for (let i = 0; i < Q.length; i++) {
      if (ok[i]) { if (!run) run = i > 0 && !ok[i - 1] ? [edge(Q[i], Q[i - 1])] : []; run.push(Q[i]); }
      else if (run) { run.push(edge(Q[i - 1], Q[i])); close(); }
    }
    close();
  });
  return lanes;
}
function clipRuns(Q, ok) { // morceaux d'une polyligne à l'intérieur (bords affinés par dichotomie)
  const edge = (a, b) => { let lo = a, hi = b; for (let k = 0; k < 10; k++) { const m = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2]; if (ok(m)) lo = m; else hi = m; } return lo; };
  const runs = []; let run = null;
  for (let i = 0; i < Q.length; i++) { const k = ok(Q[i]);
    if (k) { if (!run) run = i > 0 ? [edge(Q[i], Q[i - 1])] : []; run.push(Q[i]); }
    else if (run) { run.push(edge(Q[i - 1], Q[i])); runs.push(run); run = null; } }
  if (run) runs.push(run);
  return runs.filter(r => r.length >= 2);
}
function trimPl(P, d) { // retire d m à chaque bout (le long du passage)
  const cut = (P, d) => { let acc = 0; for (let i = 0; i < P.length - 1; i++) { const L = Math.hypot(P[i + 1][0] - P[i][0], P[i + 1][1] - P[i][1]); if (acc + L >= d) { const t = (d - acc) / L; return [[P[i][0] + (P[i + 1][0] - P[i][0]) * t, P[i][1] + (P[i + 1][1] - P[i][1]) * t]].concat(P.slice(i + 1)); } acc += L; } return null; };
  if (d <= 0) return P; const a = cut(P, d); if (!a) return null; const b = cut(a.slice().reverse(), d); return b ? b.reverse() : null;
}
function smoothR(P, Rmin) { // adoucit les pointes : virage ≤ 4 m / Rmin par point (bouts fixes)
  const lim = 4 / Rmin, turnMax = P => { let m = 0; for (let i = 1; i < P.length - 1; i++) { const t = Math.atan2(P[i + 1][1] - P[i][1], P[i + 1][0] - P[i][0]) - Math.atan2(P[i][1] - P[i - 1][1], P[i][0] - P[i - 1][0]); m = Math.max(m, Math.abs(Math.atan2(Math.sin(t), Math.cos(t)))); } return m; };
  for (let it = 0; it < 6000 && P.length > 2; it++) {
    if (it % 25 === 0) { if (turnMax(P) <= lim * 1.05) break; if (it && it % 200 === 0) P = resample(P, 4); } // le lissage resserre les points : on les respace
    P = P.map((p, i) => i === 0 || i === P.length - 1 ? p : [(P[i - 1][0] + 2 * p[0] + P[i + 1][0]) / 4, (P[i - 1][1] + 2 * p[1] + P[i + 1][1]) / 4]);
  }
  return P;
}
function curveSide(G, ax) { // la parcelle est-elle à gauche (+1) ou à droite (−1) de la référence ?
  let s = 0; for (const c of G.cells) if (c.ins) s += Math.sign(sDist(c.q, ax.ref)); return s >= 0 ? 1 : -1;
}
function curveRange(G, ax, dmin) { let lo = Infinity, hi = -Infinity; for (const c of G.cells) if (c.ins && c.db >= dmin) { const v = sDist(c.q, ax.ref) * ax.side; lo = Math.min(lo, v); hi = Math.max(hi, v); } return [lo, hi]; }
function irrPlan(G, ax, d, W, F, R) {
  let ml, n, sp;
  if (ax.ref) {
    // enrouleur : tous les passages sont la même courbe douce décalée (même rayon pour tous, pas de resserrement)
    const c = Math.cos(ax.ang), sn = Math.sin(ax.ang), rot = q => [q[0] * c + q[1] * sn, -q[0] * sn + q[1] * c], unrot = q => [q[0] * c - q[1] * sn, q[0] * sn + q[1] * c];
    const RF = ax.ref.map(rot); if (RF.some((q, i) => i && q[0] <= RF[i - 1][0])) return null;
    const f = x => { let lo = 0, hi = RF.length - 1; if (x <= RF[0][0]) return RF[0][1]; if (x >= RF[hi][0]) return RF[hi][1]; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (RF[m][0] <= x) lo = m; else hi = m; } const a = RF[lo], b = RF[hi]; return a[1] + (b[1] - a[1]) * (x - a[0]) / (b[0] - a[0]); };
    const v = q => { const r = rot(q); return r[1] - f(r[0]); };
    let sg = 0; for (const cl of G.cells) if (cl.ins) sg += Math.sign(v(cl.q)); sg = sg >= 0 ? 1 : -1;
    const first = Math.max(...ax.curve.map(q => v(q) * sg)) + d, last = Math.max(...G.RM[0].map(q => v(q) * sg)) - d;
    if (!(last > first - 1)) return null;
    n = last - first < 1 ? 1 : Math.ceil((last - first) / W - 1e-6) + 1; sp = n > 1 ? (last - first) / (n - 1) : 0;
    const offs = n === 1 ? [(first + last) / 2] : Array.from({ length: n }, (_, i) => first + sp * i);
    ml = [];
    for (const o of offs) for (const run of clipRuns(RF.map(q => unrot([q[0], q[1] + sg * o])), q => pipM(q, G.RM))) { const t = trimPl(run, d); if (t && plLen(t) >= 20) ml.push(dpSimplify(t, 0.3)); }
  } else {
    const c = Math.cos(ax.ang), sn = Math.sin(ax.ang), rot = q => [q[0] * c + q[1] * sn, -q[0] * sn + q[1] * c], unrot = q => [q[0] * c - q[1] * sn, q[0] * sn + q[1] * c];
    const RR = G.RM.map(r => r.map(rot));
    let ymin = 1e9, ymax = -1e9; for (const q of RR[0]) { ymin = Math.min(ymin, q[1]); ymax = Math.max(ymax, q[1]); }
    let first, last;
    const ye = ax.edge ? (rot(ax.edge[0])[1] + rot(ax.edge[1])[1]) / 2 : null;
    if (ax.edge && Math.min(ye - ymin, ymax - ye) <= W / 2) { if (ye - ymin <= ymax - ye) { first = ye + d; last = ymax - d; } else { first = ye - d; last = ymin + d; } }
    else if (ax.edge) { first = ymin + d; last = ymax - d; } // bordure au milieu de la parcelle (forme en L…) : passages sur toute la largeur
    else { first = ymin + d; last = ymax - d; }
    const span = last - first; n = Math.abs(span) < 1 || Math.sign(span) !== Math.sign(last - first) ? 1 : Math.ceil(Math.abs(span) / W - 1e-6) + 1;
    const ys = n === 1 ? [(ymin + ymax) / 2 > Math.min(first, last) && (ymin + ymax) / 2 < Math.max(first, last) ? (first + last) / 2 : (ymin + ymax) / 2] : Array.from({ length: n }, (_, i) => first + span * i / (n - 1));
    sp = n > 1 ? Math.abs(span) / (n - 1) : 0; ml = [];
    ys.forEach(y => {
      const xs = []; for (const r of RR) for (let i = 0; i < r.length - 1; i++) { const a = r[i], b = r[i + 1]; if ((a[1] <= y && b[1] > y) || (b[1] <= y && a[1] > y)) xs.push(a[0] + (y - a[1]) * (b[0] - a[0]) / (b[1] - a[1])); }
      xs.sort((p, q) => p - q);
      for (let i = 0; i + 1 < xs.length; i += 2) { const x0 = xs[i] + d, x1 = xs[i + 1] - d; if (x1 - x0 >= 20) ml.push([unrot([x0, y]), unrot([x1, y])]); }
    });
  }
  const lens = ml.map(plLen), len = lens.reduce((s, v) => s + v, 0), short = lens.filter(v => v < 150).length, cov = irrCover(G, ml, R);
  return Object.assign({ ax, n, nSeg: ml.length, sp, len, short, ml, lines: ml.map(l => l.map(F.from)), cost: ml.length * 10 + short * 15 + cov.dryPct * 4 + len / 1000 + (ax.ref ? 3 : 0) }, cov);
}
function irrShow(i) {
  const P = CMP.irr && CMP.irr.plans[i]; if (!P) return;
  CMP.irr.cur = i;
  const F = CMP.irr.F, feats = [], h = (CMP.irr.cs || 8) / 2;
  const sq = (q, k) => ({ type: 'Feature', properties: { k }, geometry: { type: 'Polygon', coordinates: [[[q[0] - h, q[1] - h], [q[0] + h, q[1] - h], [q[0] + h, q[1] + h], [q[0] - h, q[1] + h], [q[0] - h, q[1] - h]].map(F.from)] } });
  (P.dry || []).forEach(q => feats.push(sq(q, 'dry'))); (P.wet || []).forEach(q => feats.push(sq(q, 'wet')));
  (CMP.irr.laps || []).forEach(r => feats.push({ type: 'Feature', properties: { k: 'lap' }, geometry: { type: 'LineString', coordinates: r } }));
  const ref = P.ax.edge || P.ax.curve; if (ref) feats.push({ type: 'Feature', properties: { k: 'edge' }, geometry: { type: 'LineString', coordinates: ref.map(F.from) } });
  if (P.ord) { // pulvérisateur : flèches du sens de travail, demi-tours en pointillé, départ et arrivée
    const ln = (pts, k) => feats.push({ type: 'Feature', properties: { k }, geometry: { type: 'LineString', coordinates: pts.map(F.from) } });
    P.ord.forEach((l, i) => {
      ln(l, 'pass');
      const L = plLen(l), nA = Math.max(1, Math.round(L / 120));
      for (let a = 0; a < nA; a++) { let t = L * (a + 0.5) / nA, j = 0; while (j < l.length - 2 && t > Math.hypot(l[j + 1][0] - l[j][0], l[j + 1][1] - l[j][1])) { t -= Math.hypot(l[j + 1][0] - l[j][0], l[j + 1][1] - l[j][1]); j++; }
        const A = l[j], B = l[j + 1], d = Math.hypot(B[0] - A[0], B[1] - A[1]) || 1, ux = (B[0] - A[0]) / d, uy = (B[1] - A[1]) / d, f = Math.min(1, t / d), tip = [A[0] + (B[0] - A[0]) * f + ux * 6, A[1] + (B[1] - A[1]) * f + uy * 6], s = 9;
        ln([[tip[0] - ux * s - uy * s * 0.7, tip[1] - uy * s + ux * s * 0.7], tip, [tip[0] - ux * s + uy * s * 0.7, tip[1] - uy * s - ux * s * 0.7]], 'arrow'); }
      if (i + 1 < P.ord.length) ln([l[l.length - 1], P.ord[i + 1][0]], 'turn');
    });
    const st = P.ord[0], en = P.ord[P.ord.length - 1];
    if (st) { feats.push({ type: 'Feature', properties: { k: 'start' }, geometry: { type: 'Point', coordinates: F.from(st[0]) } }); feats.push({ type: 'Feature', properties: { k: 'stop' }, geometry: { type: 'Point', coordinates: F.from(en[en.length - 1]) } }); }
  } else P.lines.forEach(l => { feats.push({ type: 'Feature', properties: { k: 'pass' }, geometry: { type: 'LineString', coordinates: l } }); [l[0], l[l.length - 1]].forEach(p => feats.push({ type: 'Feature', properties: { k: 'end' }, geometry: { type: 'Point', coordinates: p } })); });
  CMP.irrGeo = { type: 'FeatureCollection', features: feats };
  CMP.maps.forEach(m => m.getSource('irr') && m.getSource('irr').setData(CMP.irrGeo));
  document.querySelectorAll(CMP.irr.kind === 'spr' ? '#sprRes tr[data-i]' : '#irrRes tr[data-i]').forEach(tr => tr.classList.toggle('on', +tr.dataset.i === i));
}
function irrRings() { return CMP.zone.length >= 3 && !CMP.drawing ? [C.closeRing(CMP.zone.slice())] : S.field.rings; }
const irrRmin = () => Math.max(0, +$('irrC').value || 0), sprRmin = () => Math.max(0, +$('sprC').value || 0);
function irrFillAxes() {
  const { axes } = irrAxes(irrRings(), 'irr', irrRmin()), prev = $('irrAxis').value;
  $('irrAxis').innerHTML = '<option value="">Automatique : toutes les propositions</option>' + axes.map((a, i) => `<option value="${i}">${esc(a.label)}</option>`).join('');
  if ([...$('irrAxis').options].some(o => o.value === prev)) $('irrAxis').value = prev;
}
function irrRun() {
  const d = Math.max(0, +$('irrD').value || 0), W = Math.max(5, +$('irrW').value || 72), R = Math.max(5, +$('irrR').value || 45), rings = irrRings(), { F, axes } = irrAxes(rings, 'irr', irrRmin());
  const pick = $('irrAxis').value, list = pick === '' ? axes : [axes[+pick]].filter(Boolean), G = irrGeom(rings, F, R);
  const plans = list.map(ax => irrPlan(G, ax, d, W, F, R)).filter(Boolean).sort((a, b) => a.cost - b.cost);
  CMP.irr = { F, plans, cur: 0, kind: 'irr', cs: G.cs };
  const L = 'ABCDEFGH', b = plans[0];
  $('irrRes').innerHTML = plans.length ? `<div class="scroll"><table><tr><th></th><th>Alignement</th><th>Passages</th><th>Écartement</th><th>Longueur totale</th><th>Passages courts (&lt; 150 m)</th><th>Non arrosé</th><th>Arrosé hors contour</th></tr>${plans.map((p, i) => `<tr data-i="${i}" style="cursor:pointer"><td><b>${L[i]}</b>${i === 0 ? ' <span class="pill">conseillée</span>' : ''}</td><td>${esc(p.ax.label)}</td><td>${p.nSeg}${p.nSeg !== p.n ? ` <small>(${p.n} lignes)</small>` : ''}</td><td>${p.n > 1 ? fmt(p.sp, 1) + ' m' : '–'}</td><td>${fmt(p.len / 1000, 2)} km</td><td>${p.short}</td><td>${fmt(p.dryHa, 2)} ha <small>(${fmt(p.dryPct, 1)} %)</small></td><td>${fmt(p.wetHa, 2)} ha</td></tr>`).join('')}</table></div>
    <p class="hint">${plans.length > 1 ? `<b>Proposition A conseillée</b> : ${b.nSeg} passages de ${fmt(b.len / Math.max(1, b.nSeg), 0)} m en moyenne, ${b.short ? b.short + ' court(s)' : 'aucun court'}, ${fmt(b.dryHa, 2)} ha hors de portée du canon. ` : ''}<b style="color:#dc2626">En rouge</b> : surface non arrosée avec une portée de ${fmt(R, 0)} m (pointes, bouts) ; <b style="color:#d97706">en orange clair</b> : eau envoyée hors du contour (chemins, voisins). Touchez une ligne pour l'afficher. Le classement privilégie le moins de passages, puis le moins de passages courts et de surface non arrosée ; à égalité, la ligne droite passe avant la courbe.</p>` : '<p class="hint">Aucune bordure exploitable.</p>';
  $('irrRes').querySelectorAll('tr[data-i]').forEach(tr => tr.onclick = () => irrShow(+tr.dataset.i));
  irrShow(0);
}
$('cmpIrrBtn').onclick = () => { $('cmpIrrBox').hidden = !$('cmpIrrBox').hidden; if (!$('cmpIrrBox').hidden) { $('cmpSprBox').hidden = true; irrFillAxes(); irrRun(); CMP.maps.forEach(m => m.resize()); } };
$('irrGo').onclick = () => { irrFillAxes(); irrRun(); };
$('irrAxis').onchange = irrRun;
['irrD', 'irrW', 'irrR'].forEach(id => $(id).onchange = irrRun);
$('irrC').onchange = () => { irrFillAxes(); irrRun(); };
$('irrOff').onclick = () => { CMP.irr = null; CMP.irrGeo = null; CMP.maps.forEach(m => m.getSource('irr') && m.getSource('irr').setData(EMPTY)); $('irrRes').innerHTML = ''; $('cmpIrrBox').hidden = true; };
$('irrKml').onclick = () => {
  const P = CMP.irr && CMP.irr.plans[CMP.irr.cur]; if (!P) return flash('Tracez d\'abord les passages.');
  const pm = P.lines.map((l, i) => `<Placemark><name>Passage ${i + 1}</name><LineString><coordinates>${l.map(p => p[0].toFixed(7) + ',' + p[1].toFixed(7) + ',0').join(' ')}</coordinates></LineString></Placemark>`).join('');
  const kml = `<?xml version="1.0" encoding="UTF-8"?><kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>Passages ${CMP.irr.kind === 'spr' ? 'pulvérisateur' : 'irrigation'} ${esc(S.field.name)}</name>${pm}</Document></kml>`;
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([kml], { type: 'application/vnd.google-earth.kml+xml' })); a.download = `passages-${CMP.irr.kind === 'spr' ? 'pulverisateur' : 'irrigation'}-${S.field.name.replace(/[^\w-]+/g, '_')}.kml`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
};

// ---------- Jalonnage du pulvérisateur (Comparer) ----------
// Par alignement (droit ou courbe) : passages tous les W m (premier à W/2 de la bordure de référence), arrêtés sur la
// tournière ; temps de travail (passages + tournière) + demi-tours (×1,5 si le bout est en biais de plus de 30°),
// recouvrement de la dernière passe. Proposition conseillée = la plus rapide.
function sprPlan(G, ax, o, F) {
  const W = o.W, K = o.clip || G, Hd = o.clip ? 0 : o.nH * W; let segs = [], n, span;
  const tilt = (p, q) => { // biais du bout : angle entre le passage et la perpendiculaire au bord le plus proche
    let best = null, m = Infinity; for (const r of K.BD) for (let i = 0; i < r.length - 1; i++) { const d = segD(q, r[i], r[i + 1]); if (d < m) { m = d; best = [r[i], r[i + 1]]; } }
    if (!best) return 0; const a1 = Math.atan2(q[1] - p[1], q[0] - p[0]), a2 = Math.atan2(best[1][1] - best[0][1], best[1][0] - best[0][0]);
    let t = Math.abs(Math.atan2(Math.sin(a1 - a2), Math.cos(a1 - a2))); t = Math.min(t, Math.PI - t); return Math.PI / 2 - t;
  };
  if (ax.ref) {
    ax.side = ax.side || curveSide(G, ax);
    const [lo, hi] = curveRange(G, ax, 0); if (!(hi > lo)) return null;
    const k0 = Math.ceil((lo - W / 2) / W - 0.49), k1 = Math.floor((hi - W / 2) / W + 0.49); span = hi - lo; n = Math.max(1, k1 - k0 + 1); // des deux côtés de la référence
    segs = curveLanes(K, ax, Array.from({ length: n }, (_, i) => W / 2 + (k0 + i) * W), Hd, 10).map(l => { const P = l.pts, k = P.length; return { pts: P, ob: (tilt(P[1], P[0]) > Math.PI / 6 ? 1 : 0) + (tilt(P[k - 2], P[k - 1]) > Math.PI / 6 ? 1 : 0) }; });
  } else {
    const c = Math.cos(ax.ang), sn = Math.sin(ax.ang), rot = q => [q[0] * c + q[1] * sn, -q[0] * sn + q[1] * c], unrot = q => [q[0] * c - q[1] * sn, q[0] * sn + q[1] * c];
    const RR = G.RM.map(r => r.map(rot)), RC = K.RM.map(r => r.map(rot));
    let ymin = 1e9, ymax = -1e9; for (const q of RR[0]) { ymin = Math.min(ymin, q[1]); ymax = Math.max(ymax, q[1]); }
    // passages calés sur la bordure de référence (premier à W/2), des deux côtés si la parcelle déborde de part et d'autre
    let y0 = ymin; if (ax.edge) y0 = (rot(ax.edge[0])[1] + rot(ax.edge[1])[1]) / 2;
    const k0 = Math.ceil((ymin - y0 - W / 2) / W - 0.49), k1 = Math.floor((ymax - y0 - W / 2) / W + 0.49);
    span = ymax - ymin; n = Math.max(1, k1 - k0 + 1);
    for (let i = k0; i <= k1; i++) {
      const y = y0 + W / 2 + i * W, xs = [];
      for (const r of RC) for (let k = 0; k < r.length - 1; k++) { const a = r[k], b = r[k + 1]; if ((a[1] <= y && b[1] > y) || (b[1] <= y && a[1] > y)) { const x = a[0] + (y - a[1]) * (b[0] - a[0]) / (b[1] - a[1]), t = Math.abs(Math.atan2(b[0] - a[0], b[1] - a[1])); xs.push([x, Math.min(t, Math.PI - t)]); } }
      xs.sort((p, q) => p[0] - q[0]);
      for (let k = 0; k + 1 < xs.length; k += 2) { const x0 = xs[k][0] + Hd, x1 = xs[k + 1][0] - Hd; if (x1 - x0 < 10) continue; segs.push({ pts: [unrot([x0, y]), unrot([x1, y])], ob: (xs[k][1] > Math.PI / 6 ? 1 : 0) + (xs[k + 1][1] > Math.PI / 6 ? 1 : 0) }); }
    }
  }
  // sens de travail : aller-retour, un passage sur deux dans l'autre sens
  const ord = segs.map((sg, k) => k % 2 ? sg.pts.slice().reverse() : sg.pts);
  const lens = segs.map(s => plLen(s.pts)), len = lens.reduce((s, v) => s + v, 0), turns = Math.max(0, segs.length - 1), obl = segs.reduce((s, x) => s + x.ob, 0), fOb = segs.length ? obl / (2 * segs.length) : 0;
  const per = plLen(G.RM[0]);
  const headLen = o.lapLen != null ? o.lapLen : o.nH > 0 ? Array.from({ length: o.nH }, (_, k) => Math.max(0, per - 8 * W * (k + 0.5))).reduce((s, v) => s + v, 0) : 0;
  const v = o.V / 3.6, tWork = (len + headLen) / v, tTurn = turns * o.T * (1 + 0.5 * fOb);
  const over = span > 0 ? (n * W - span) / span * 100 : 0, short = lens.filter(x => x < 100).length;
  return { ax, nSeg: segs.length, turns, obl, short, over, len, headLen, t: tWork + tTurn, tTurn, lines: ord.map(l => l.map(F.from)), ord, cost: tWork + tTurn + short * o.T + (ax.ref ? 1 : 0) };
}
const hm = sec => { const m = Math.round(sec / 60); return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}` : `${m} min`; };
async function sprRun() {
  if (!window.turf) { try { await loadScript('lib/turf.min.js'); } catch (e) {} }
  const o = { W: Math.max(3, +$('sprW').value || 24), nH: Math.max(0, Math.round(+$('sprH').value || 0)), V: Math.max(1, +$('sprV').value || 10), T: Math.max(0, +$('sprT').value || 30) };
  const rings = irrRings(), { F, axes } = irrAxes(rings, 'spr', sprRmin()), pick = $('sprAxis').value, list = pick === '' ? axes : [axes[+pick]].filter(Boolean), G = irrGeom(rings, F, 0);
  // tournière d'AgOpenGPS : les passages s'arrêtent sur son bord intérieur ; nombre de tours = largeur moyenne / rampe
  const hdOk = rings === S.field.rings && sprHead(), useHd = hdOk && $('sprHd').checked;
  $('sprHdW').hidden = !hdOk; $('sprH').disabled = useHd;
  if (useHd) { const hr = sprHead(), K = irrGeom(hr, F, 0), wid = Math.max(0, (C.polygonAreaHa(rings) - C.polygonAreaHa(hr)) * 1e4 / plLen(G.RM[0])); o.clip = K; o.nH = Math.max(1, Math.round(wid / o.W)); o.hdW = wid; }
  // tours de tournière : contour décalé vers l'intérieur de W/2, 3W/2… (vraies longueurs pour le temps)
  const laps = []; o.lapLen = null;
  if (window.turf && o.nH > 0) { const T = window.turf; let L = 0;
    for (let k = 0; k < o.nH; k++) { let b = null; try { b = T.buffer(T.polygon(rings), -(o.W / 2 + k * o.W), { units: 'meters', steps: 8 }); } catch (e) {}
      if (!b || !b.geometry) break; const polys = b.geometry.type === 'Polygon' ? [b.geometry.coordinates] : b.geometry.coordinates;
      for (const pg of polys) for (const r of pg) { laps.push(r); L += T.length(T.lineString(r), { units: 'meters' }); } }
    o.lapLen = L;
    // les passages s'arrêtent sur le bord intérieur de la tournière (contour décalé de tours × rampe), y compris le long des côtés
    if (!o.clip) { try { const b = T.buffer(T.polygon(rings), -o.nH * o.W, { units: 'meters', steps: 8 }); if (b && b.geometry) o.clip = irrGeom(b.geometry.type === 'Polygon' ? b.geometry.coordinates : b.geometry.coordinates.flat(), F, 0); } catch (e) {} } }
  const plans = list.map(ax => sprPlan(G, ax, o, F)).filter(Boolean).sort((a, b) => a.cost - b.cost);
  CMP.irr = { F, plans, cur: 0, kind: 'spr', o, laps };
  const L = 'ABCDEFGH', b = plans[0];
  $('sprRes').innerHTML = plans.length ? `<div class="scroll"><table><tr><th></th><th>Alignement</th><th>Passages</th><th>Demi-tours</th><th>Bouts en biais</th><th>Passages courts (&lt; 100 m)</th><th>Recouvrement dernière passe</th><th>Temps</th></tr>${plans.map((p, i) => `<tr data-i="${i}" style="cursor:pointer"><td><b>${L[i]}</b>${i === 0 ? ' <span class="pill">conseillée</span>' : ''}</td><td>${esc(p.ax.label)}</td><td>${p.nSeg}</td><td>${p.turns}</td><td>${p.obl}</td><td>${p.short}</td><td>${fmt(p.over, 0)} %</td><td><b>${hm(p.t)}</b> <small>(dont ${hm(p.tTurn)} de demi-tours)</small></td></tr>`).join('')}</table></div>
    <p class="hint">${plans.length > 1 ? `<b>Proposition A conseillée</b> : ${hm(b.t)} pour ${b.nSeg} passages et ${b.turns} demi-tours${b.obl ? `, dont ${b.obl} bout(s) en biais` : ', tous les bouts d\'équerre'}${plans[1] ? `, soit ${hm(Math.max(0, plans[1].t - b.t))} de moins que la proposition B` : ''}. ` : ''}Sur la carte : <b style="color:#ca8a04">flèches jaunes</b> = sens de travail, <b style="color:#16a34a">point vert</b> = premier passage, <b style="color:#dc2626">point rouge</b> = fin, pointillés = demi-tours${laps.length ? `, <b style="color:#0d9488">vert d'eau</b> = ${o.nH} tour(s) de tournière (${fmt(o.lapLen / 1000, 2)} km)` : ''}. Temps hors remplissages et trajets. Touchez une ligne pour l'afficher.${o.clip ? ` Tournière d'AgOpenGPS : ${fmt(o.hdW, 0)} m de large en moyenne, comptée comme ${o.nH} tour(s) de rampe.` : ''}</p>` : '<p class="hint">Aucune bordure exploitable.</p>';
  $('sprRes').querySelectorAll('tr[data-i]').forEach(tr => tr.onclick = () => irrShow(+tr.dataset.i));
  irrShow(0);
}
function sprHead() { const f = S.field && (S.fields.find(x => x.id === S.field.id) || S.field); return f && f.headland && f.headland.length ? f.headland : null; }
function sprFillAxes() { const { axes } = irrAxes(irrRings(), 'spr', sprRmin()), prev = $('sprAxis').value; $('sprAxis').innerHTML = '<option value="">Automatique : toutes les propositions</option>' + axes.map((a, i) => `<option value="${i}">${esc(a.label)}</option>`).join(''); if ([...$('sprAxis').options].some(x => x.value === prev)) $('sprAxis').value = prev; }
$('cmpSprBtn').onclick = () => { $('cmpSprBox').hidden = !$('cmpSprBox').hidden; if (!$('cmpSprBox').hidden) { $('cmpIrrBox').hidden = true; sprFillAxes(); sprRun(); CMP.maps.forEach(m => m.resize()); } };
$('sprGo').onclick = () => { sprFillAxes(); sprRun(); };
$('sprAxis').onchange = sprRun;
['sprW', 'sprH', 'sprV', 'sprT', 'sprHd'].forEach(id => $(id).onchange = sprRun);
$('sprC').onchange = () => { sprFillAxes(); sprRun(); };
$('sprOff').onclick = () => { CMP.irr = null; CMP.irrGeo = null; CMP.maps.forEach(m => m.getSource('irr') && m.getSource('irr').setData(EMPTY)); $('sprRes').innerHTML = ''; $('cmpSprBox').hidden = true; };
$('sprKml').onclick = () => $('irrKml').onclick();
// ---------- Carte Farmstar importée, zones et bandes d'essai enregistrées ----------
// carte Farmstar : polygones ou points avec une dose, ramenés sur la grille de la parcelle (meta 'fsmap|parcelle|campagne')
// essais : zones dessinées et bandes, gardées par parcelle (meta 'trials'), synchronisées, comparables au rendement
S.fsmaps = []; S.trials = [];
async function loadTrials() {
  try { const m = await DB.get('meta', 'trials'); S.trials = (m && m.list) || []; } catch (e) { S.trials = []; }
  try { const M = await DB.all('meta'); S.fsmaps = M.filter(x => /^fsmap\|/.test(x.k)); S.elevs = M.filter(x => /^elev\|/.test(x.k)); S.soils = M.filter(x => /^soil\|/.test(x.k)); S.vmaps = M.filter(x => /^vmap\|/.test(x.k)); } catch (e) { S.fsmaps = []; S.elevs = []; S.soils = []; S.vmaps = []; }
}
async function saveTrials() { await DB.put('meta', { k: 'trials', list: S.trials }); }
const fieldTrials = () => S.field ? S.trials.filter(t => t.fieldId === S.field.id) : [];
function fsAttr(props) {
  const keys = Object.keys(props || {}).filter(k => Number.isFinite(+props[k]) && props[k] !== '' && props[k] !== null);
  return keys.find(k => /dose|rate|taux|qte|quant|azote|^n$|^n_|valeur|value|preco/i.test(k)) || keys.find(k => !/^(id|fid|objectid|zone|class|surf|area|ha)/i.test(k)) || keys[0];
}
$('inFs').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f || !S.field) return;
  try {
    let gj = /\.zip$/i.test(f.name) ? await shp(await f.arrayBuffer()) : JSON.parse(await f.text());
    if (Array.isArray(gj)) gj = { features: gj.flatMap(x => x.features) };
    const feats = (gj.features || []).filter(x => x.geometry); if (!feats.length) throw new Error('aucune forme lue');
    const attr = fsAttr(feats[0].properties); if (!attr) throw new Error('aucune colonne de dose');
    const g = S.g, n = g.nx * g.ny, grid = new Float32Array(n).fill(NaN), sum = new Float32Array(n), cnt = new Uint16Array(n);
    let pts = 0;
    for (const ft of feats) {
      const v = +ft.properties[attr]; if (!Number.isFinite(v)) continue;
      const G = ft.geometry, polys = G.type === 'Polygon' ? [G.coordinates] : G.type === 'MultiPolygon' ? G.coordinates : [];
      if (Math.abs((polys[0] || [[[0, 0]]])[0][0][0]) > 180) throw new Error('coordonnées non géographiques : exportez en WGS84');
      for (const rings of polys) { const z = new Int16Array(n); C.burnPolygon(z, g, S.mask, rings, 1); for (let k = 0; k < n; k++) if (z[k]) grid[k] = v; }
      if (G.type === 'Point') { const c = C.cellOf(g, G.coordinates[0], G.coordinates[1]); if (c >= 0 && S.mask[c]) { sum[c] += v; cnt[c]++; pts++; } }
    }
    if (pts) for (let k = 0; k < n; k++) if (cnt[k]) grid[k] = sum[k] / cnt[k];
    const d = C.describe(grid); if (!d.n) throw new Error('la carte ne recouvre pas la parcelle');
    const rec = { k: `fsmap|${S.field.id}|${bioCamp()}`, fieldId: S.field.id, camp: bioCamp(), attr, name: f.name, grid };
    await DB.put('meta', rec); await loadTrials(); renderBio();
    flash(`Carte Farmstar importée (colonne « ${attr} ») : ${fmt(d.mean, 0)} kg N/ha en moyenne. Elle est dans Comparer.`, 7000);
  } catch (err) { flash('Carte Farmstar : ' + err.message, 8000); }
};
const curFs = () => S.field && S.fsmaps.find(x => x.fieldId === S.field.id && x.camp === bioCamp());
function renderFsInfo() {
  const m = curFs(); if (!$('fsInfo')) return;
  $('fsInfo').innerHTML = m ? `Carte Farmstar importée (${esc(m.name)}) : <b>${fmt(C.describe(m.grid).mean, 0)} kg N/ha</b> en moyenne, visible dans Comparer et utilisée pour les bandes d'essai. <button class="linkbtn" id="fsDel">Retirer</button>` : '';
  const b = $('fsDel'); if (b) b.onclick = async () => { await DB.del('meta', m.k); await loadTrials(); renderBio(); };
}
// rectangle de largeur w (m) autour du segment A–B
function stripRing(A, B, w) {
  const lat = (A[1] + B[1]) / 2, mx = C.mPerDegLon(lat), my = C.mPerDegLat(lat);
  const dx = (B[0] - A[0]) * mx, dy = (B[1] - A[1]) * my, L = Math.hypot(dx, dy) || 1, nx = -dy / L * w / 2, ny = dx / L * w / 2;
  const o = (P, s) => [P[0] + s * nx / mx, P[1] + s * ny / my];
  return [o(A, 1), o(B, 1), o(B, -1), o(A, -1), o(A, 1)];
}
function ringMean(grid, ring) {
  const g = S.g; let s = 0, n = 0;
  for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) { const k = j * g.nx + i; if (!S.mask[k] || !Number.isFinite(grid[k])) continue; const c = C.cellCenter(g, i, j); if (C.pointInPolygon(c[0], c[1], [ring])) { s += grid[k]; n++; } }
  return n ? s / n : NaN;
}
// une bande ou zone d'essai devient une zone dessinée de la modulation, avec sa dose
async function trialToRx(t) {
  if (!S.zones) S.zones = { fieldId: S.field.id, base: new Int16Array(S.g.nx * S.g.ny), defs: [], drawn: [] };
  if (t.kind === 'grille') { // un carré = une zone dessinée avec sa valeur ; la modulation prend le type de l'essai
    const rx = rxState(); rx.type = t.type; if (t.type === 'X' && t.unit) rx.unit = t.unit;
    for (const c of t.cells) {
      const key = t.id + '#' + c.name; let def = S.zones.defs.find(d => d.trial === key);
      if (!def) { def = { id: Math.max(99, ...S.zones.defs.map(d => d.id)) + 1, name: `${t.name} · ${c.name}`, color: [142, 68, 173], trial: key }; S.zones.defs.push(def); }
      S.zones.drawn = S.zones.drawn.filter(x => x.target !== def.id).concat([{ target: def.id, rings: [c.ring] }]);
      if (Number.isFinite(c.value)) rx.doses[def.id] = c.value;
    }
    await saveZones(); await saveRx(); return;
  }
  let def = S.zones.defs.find(d => d.trial === t.id);
  if (!def) { def = { id: Math.max(99, ...S.zones.defs.map(d => d.id)) + 1, name: t.name, color: [142, 68, 173], trial: t.id }; S.zones.defs.push(def); S.zones.drawn.push({ target: def.id, rings: [t.ring] }); }
  await saveZones();
  if (Number.isFinite(t.dose)) { const rx = rxState(); rx.doses[def.id] = t.dose; await saveRx(); }
}
$('btnStrip').onclick = () => {
  if (!S.field) return;
  S.drawing = { pts: [], mode: 'strip' };
  $('drawTarget').hidden = true; $('drawbar').classList.add('on'); map.getCanvas().style.cursor = 'crosshair';
  if (window.innerWidth < 760) $('map').scrollIntoView({ behavior: 'smooth' });
  renderDraw();
};
async function stripDone(A, B) {
  const w = Math.max(3, +$('trWidth').value || 24), ring = stripRing(A, B, w);
  let dose = parseFloat($('trDose').value);
  const fs = curFs();
  if (!Number.isFinite(dose) && fs) dose = Math.round(ringMean(fs.grid, ring) / 5) * 5;
  const nth = fieldTrials().filter(t => t.kind === 'bande').length + 1;
  const t = { id: 't' + Date.now().toString(36), fieldId: S.field.id, kind: 'bande', name: $('trName').value.trim() || `Bande ${nth}${Number.isFinite(dose) ? ' · ' + dose + ' kg N' : ''}`, ring, width: w, dose: Number.isFinite(dose) ? dose : undefined, camp: bioCamp(), created: new Date().toISOString() };
  S.trials.push(t); await saveTrials(); await trialToRx(t);
  showZones(); renderZones(); renderRx(); openTab('modulation');
  flash(Number.isFinite(dose) ? `${t.name} ajoutée à la modulation (${dose} kg N/ha).` : `${t.name} ajoutée : indiquez sa dose dans le tableau des zones.`, 6000);
}
function renderTrials() {
  const L = fieldTrials(); if (!$('trList')) return;
  $('trList').innerHTML = L.length ? `<div class="scroll"><table><thead><tr><th>Bande ou zone</th><th>Campagne</th><th>Dose</th><th></th></tr></thead><tbody>${L.map(t => `<tr><td>${esc(t.name)}</td><td>${t.camp ? (t.camp - 1) + '–' + t.camp : ''}</td><td>${t.kind === 'grille' ? `grille ${t.rows}×${t.cols}` : Number.isFinite(t.dose) ? t.dose + ' kg N' : '–'}</td><td><button class="btn small ghost" data-trx="${esc(t.id)}">Dans la modulation</button> <button class="btn small danger" data-trdel="${esc(t.id)}" aria-label="Supprimer">✕</button></td></tr>`).join('')}</tbody></table></div>` : '';
}
document.addEventListener('click', async e => {
  const a = e.target.closest('[data-trx]'), d = e.target.closest('[data-trdel]');
  if (a) { const t = S.trials.find(x => x.id === a.dataset.trx); if (t) { await trialToRx(t); showZones(); renderZones(); renderRx(); } }
  if (d) {
    const t = S.trials.find(x => x.id === d.dataset.trdel); if (!t || !confirm(`Supprimer « ${t.name} » ?`)) return;
    S.trials = S.trials.filter(x => x !== t); await saveTrials();
    if (S.zones) { const ds = S.zones.defs.filter(x => x.trial === t.id || String(x.trial || '').startsWith(t.id + '#')); if (ds.length) { const ids = new Set(ds.map(x => x.id)); S.zones.defs = S.zones.defs.filter(x => !ids.has(x.id)); S.zones.drawn = S.zones.drawn.filter(x => !ids.has(x.target)); await saveZones(); } }
    showZones(); renderZones(); renderRx();
  }
});
// Comparer : enregistrer la zone dessinée, rouvrir une zone ou une bande enregistrée
function renderCmpTrials() {
  const L = fieldTrials();
  $('cmpTrials').hidden = !L.length;
  $('cmpTrials').innerHTML = '<option value="">Zones enregistrées…</option>' + L.map(t => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join('');
}
$('cmpNewField').onclick = async () => {
  if (CMP.zone.length < 3) return;
  const name = prompt('Nom de la nouvelle parcelle', ''); if (!name || !name.trim()) return;
  if (S.fields.some(f => f.name.toLowerCase() === name.trim().toLowerCase())) return flash('Une parcelle porte déjà ce nom.');
  const id = await saveField(name.trim(), [C.closeRing(CMP.zone.slice())], 'Dessinée', undefined, { aogNew: true }); await loadFields(); aogDirList();
  flash(`Parcelle « ${name.trim()} » créée. Sur sa fiche : « ${AOGD.h ? 'Créer dans AgOpenGPS' : 'Télécharger pour AgOpenGPS'} ».`, 8000);
  $('cmpClose').click(); await selectField(id); openTab('parcelles');
};
$('cmpSave').onclick = async () => {
  if (CMP.zone.length < 3) return;
  const name = prompt('Nom de la zone (ex. mouillère, bande témoin…)', `Zone ${fieldTrials().filter(t => t.kind === 'zone').length + 1}`); if (!name) return;
  S.trials.push({ id: 't' + Date.now().toString(36), fieldId: S.field.id, kind: 'zone', name: name.trim(), ring: C.closeRing(CMP.zone.slice()), camp: bioCamp(), created: new Date().toISOString() });
  await saveTrials(); renderCmpTrials(); renderTrials(); flash('Zone enregistrée : retrouvez-la dans « Zones enregistrées », par exemple sur la carte de rendement de la prochaine récolte.', 6000);
};
$('cmpTrials').onchange = () => {
  const t = S.trials.find(x => x.id === $('cmpTrials').value); if (!t) return;
  if (t.kind === 'grille') { $('cmpDrawClear').click(); $('cmpTrials').value = t.id; gridOpen(t); return; }
  if (CMP.grid) { CMP.grid = null; gridShow(); }
  CMP.drawing = false; CMP.zone = t.ring.slice(0, -1); $('cmpDraw').classList.remove('on'); $('cmpDrawOk').hidden = true; $('cmpDrawClear').hidden = false;
  cmpZoneShow(); cmpZoneStats();
  const h = $('cmpZone').querySelector('b'); if (h) h.textContent = h.textContent.replace('Zone dessinée', t.name);
};
// ---------- Grille d'essai (écran Tracés) ----------
// lignes × colonnes de rectangles (largeur × longueur, allée entre carrés), orientés sur une bordure ou un axe,
// placés d'un toucher sur la carte ; une valeur (dose d'engrais, densité de semis…) et une note par carré.
// Enregistrée avec les zones (meta 'trials', kind 'grille'), envoyable dans la modulation, exportable en shapefile.
const GRID_T = { N: { label: 'Engrais azoté', unit: 'kg N/ha' }, SK: { label: 'Engrais ou produit', unit: 'kg/ha' }, SG: { label: 'Densité de semis', unit: 'grains/ha' }, X: { label: 'Autre', unit: '' } };
CMP.grid = null; CMP.gridPlacing = false; CMP.gridSel = -1;
const gridUnit = G => G.type === 'X' ? (G.unit || 'u/ha') : GRID_T[G.type].unit;
const gridName = (r, c) => String.fromCharCode(65 + r) + (c + 1);
function gridAxes() {
  const { axes } = irrAxes(irrRings(), 'spr', 0);
  return axes.filter(a => !a.curve).concat([{ ang: Math.PI / 2, label: 'Nord-Sud' }, { ang: 0, label: 'Est-Ouest' }]);
}
function gridFillAxes() {
  const prev = $('grAxis').value; CMP.gridAxes = gridAxes();
  $('grAxis').innerHTML = CMP.gridAxes.map((a, i) => `<option value="${i}">Longueur ${a.edge ? 'le long de la ' + a.label.charAt(0).toLowerCase() + a.label.slice(1) : a.label === 'Nord-Sud' || a.label === 'Est-Ouest' ? 'orientée ' + a.label : 'sur l\'' + a.label.charAt(0).toLowerCase() + a.label.slice(1)}</option>`).join('');
  if ([...$('grAxis').options].some(o => o.value === prev)) $('grAxis').value = prev;
}
function gridParams() {
  return { rows: Math.max(1, Math.min(26, Math.round(+$('grRows').value || 2))), cols: Math.max(1, Math.min(50, Math.round(+$('grCols').value || 3))), w: Math.max(1, +$('grW').value || 24), l: Math.max(1, +$('grL').value || 50), gap: Math.max(0, +$('grGap').value || 0), type: $('grType').value, unit: $('grUnit').value.trim() };
}
// recalcule les carrés autour du centre (lon/lat), en gardant valeurs et notes des carrés de même nom
function gridBuild(center, ang, keep) {
  if (Math.cos(ang) < -1e-6 || (Math.abs(Math.cos(ang)) <= 1e-6 && Math.sin(ang) < 0)) ang += Math.PI; // longueur vers l'est (ou le nord) : A1 en haut à gauche
  const p = gridParams(), F = irrFrame([[center, center]]), cx = 0, cy = 0, u = [Math.cos(ang), Math.sin(ang)], v = [-u[1], u[0]];
  const TL = p.cols * p.l + (p.cols - 1) * p.gap, TW = p.rows * p.w + (p.rows - 1) * p.gap, old = new Map(((keep && keep.cells) || []).map(c => [c.name, c]));
  const cells = [];
  for (let r = 0; r < p.rows; r++) for (let c = 0; c < p.cols; c++) {
    const a0 = -TL / 2 + c * (p.l + p.gap), b0 = TW / 2 - r * (p.w + p.gap) - p.w;
    const pt = (a, b) => F.from([cx + u[0] * a + v[0] * b, cy + u[1] * a + v[1] * b]);
    const ring = [pt(a0, b0), pt(a0 + p.l, b0), pt(a0 + p.l, b0 + p.w), pt(a0, b0 + p.w), pt(a0, b0)];
    const name = gridName(r, c), o = old.get(name);
    cells.push({ name, r, c, ring, value: o ? o.value : null, note: o ? o.note : '' });
  }
  return Object.assign({}, keep || {}, p, { center, ang, cells });
}
function gridShow() {
  const G = CMP.grid, feats = [];
  if (G) {
    const vals = G.cells.map(c => c.value).filter(Number.isFinite), lo = Math.min(...vals), hi = Math.max(...vals);
    G.cells.forEach((c, i) => {
      const col = Number.isFinite(c.value) ? C.relColor(hi > lo ? (c.value - lo) / (hi - lo) : 0.5) : [200, 200, 200];
      feats.push({ type: 'Feature', id: i, properties: { i, col: `rgb(${col.join(',')})`, sel: i === CMP.gridSel ? 1 : 0 }, geometry: { type: 'Polygon', coordinates: [c.ring] } });
    });
  }
  CMP.maps.forEach(m => m.getSource('grid') && m.getSource('grid').setData({ type: 'FeatureCollection', features: feats }));
}
function gridTable() {
  const G = CMP.grid;
  if (!G) { $('grRes').innerHTML = ''; return; }
  const u = gridUnit(G), ha = G.w * G.l / 1e4;
  let body = '';
  for (let r = 0; r < G.rows; r++) body += `<tr>${G.cells.filter(c => c.r === r).map(c => { const i = G.cells.indexOf(c); return `<td class="grc${i === CMP.gridSel ? ' on' : ''}" data-gi="${i}"><b>${c.name}</b><input type="number" inputmode="decimal" data-gv="${i}" value="${Number.isFinite(c.value) ? c.value : ''}" placeholder="${esc(u)}" aria-label="Valeur ${c.name}"><input type="text" data-gn="${i}" value="${esc(c.note || '')}" placeholder="note (produit, variété…)" aria-label="Note ${c.name}"></td>`; }).join('')}</tr>`;
  $('grRes').innerHTML = `<p class="hint" style="margin:4px 0">${G.rows * G.cols} carrés de ${fmt(G.w, 0)} × ${fmt(G.l, 0)} m (${fmt(ha, 2)} ha chacun, ${fmt(ha * G.rows * G.cols, 2)} ha en tout). ${GRID_T[G.type].label} en <b>${esc(u)}</b> : saisissez la valeur de chaque carré. Touchez un carré sur la carte pour le retrouver ici.</p><div class="scroll"><table class="grtab">${body}</table></div>`;
}
// orientation libre : azimut de la longueur des carrés, en degrés depuis le nord (0 à 179)
const gridAz = ang => Math.round(((90 - ang * 180 / Math.PI) % 180 + 180) % 180);
function gridRotSync() { if (!CMP.grid) return; const a = gridAz(CMP.grid.ang); $('grRot').value = a; $('grRotN').value = a; }
function gridSetAz(az) { if (!CMP.grid) return; az = ((Math.round(+az) % 180) + 180) % 180; CMP.grid = gridBuild(CMP.grid.center, (90 - az) * Math.PI / 180, CMP.grid); gridShow(); gridRotSync(); }
$('grRot').oninput = () => gridSetAz($('grRot').value);
$('grRotN').onchange = () => gridSetAz($('grRotN').value);
$('grRotL').onclick = () => gridSetAz(+$('grRot').value - 1); $('grRotR').onclick = () => gridSetAz(+$('grRot').value + 1);
function gridRedraw() { if (!CMP.grid) return; CMP.grid = gridBuild(CMP.grid.center, CMP.grid.ang, CMP.grid); gridShow(); gridTable(); }
$('cmpGridBtn').onclick = () => {
  $('cmpGridBox').hidden = !$('cmpGridBox').hidden;
  if ($('cmpGridBox').hidden) return;
  gridFillAxes(); CMP.maps.forEach(m => m.resize());
  if (!CMP.grid) { CMP.gridPlacing = true; $('cmpRead').textContent = 'Touchez la carte à l\'endroit du centre de la grille.'; }
};
$('grPlace').onclick = () => { CMP.gridPlacing = true; $('cmpRead').textContent = 'Touchez la carte à l\'endroit du centre de la grille.'; };
function gridPlaceAt(ll) {
  CMP.gridPlacing = false; const ax = (CMP.gridAxes || gridAxes())[+$('grAxis').value || 0];
  CMP.grid = gridBuild([ll.lng, ll.lat], CMP.grid ? CMP.grid.ang : ax ? ax.ang : 0, CMP.grid); gridShow(); gridTable(); gridRotSync();
  $('cmpRead').textContent = 'Grille placée : faites-la glisser pour la déplacer, tournez-la avec « Rotation ».';
}
['grRows', 'grCols', 'grW', 'grL', 'grGap'].forEach(id => $(id).onchange = gridRedraw);
$('grAxis').onchange = () => { if (!CMP.grid) return; const ax = CMP.gridAxes[+$('grAxis').value]; CMP.grid.ang = ax.ang; gridRedraw(); gridRotSync(); };
$('grType').onchange = () => { $('grUnitW').hidden = $('grType').value !== 'X'; if (CMP.grid) { CMP.grid.type = $('grType').value; gridTable(); } };
$('grUnit').onchange = () => { if (CMP.grid) { CMP.grid.unit = $('grUnit').value.trim(); gridTable(); } };
$('grRes').addEventListener('input', e => {
  const t = e.target, G = CMP.grid; if (!G) return;
  if (t.dataset.gv) { const v = parseFloat(String(t.value).replace(',', '.')); G.cells[+t.dataset.gv].value = Number.isFinite(v) ? v : null; gridShow(); }
  if (t.dataset.gn) G.cells[+t.dataset.gn].note = t.value;
});
$('grRes').addEventListener('focusin', e => { const td = e.target.closest('[data-gi]'); if (td) { CMP.gridSel = +td.dataset.gi; $('grRes').querySelectorAll('[data-gi]').forEach(x => x.classList.toggle('on', x === td)); gridShow(); } });
function gridPick(i) {
  CMP.gridSel = i; gridShow();
  const td = $('grRes').querySelector(`[data-gi="${i}"]`); if (!td) return;
  $('grRes').querySelectorAll('[data-gi]').forEach(x => x.classList.toggle('on', x === td));
  td.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' }); const inp = td.querySelector('input'); if (inp) inp.focus({ preventScroll: true });
}
$('grSave').onclick = async () => {
  const G = CMP.grid; if (!G) return flash('Placez d\'abord la grille.');
  const name = prompt('Nom de l\'essai', G.name || `Essai ${GRID_T[G.type].label.toLowerCase()} ${G.rows}×${G.cols}`); if (!name) return;
  const rec = { id: G.id || 't' + Date.now().toString(36), fieldId: S.field.id, kind: 'grille', name: name.trim(), camp: G.camp || bioCamp(), created: G.created || new Date().toISOString(),
    rows: G.rows, cols: G.cols, w: G.w, l: G.l, gap: G.gap, type: G.type, unit: G.unit, center: G.center, ang: G.ang, cells: G.cells.map(c => ({ name: c.name, r: c.r, c: c.c, ring: c.ring, value: c.value, note: c.note })) };
  S.trials = S.trials.filter(t => t.id !== rec.id).concat([rec]); CMP.grid = Object.assign(G, { id: rec.id, name: rec.name, camp: rec.camp, created: rec.created });
  await saveTrials(); renderCmpTrials(); renderTrials();
  flash(`« ${rec.name} » enregistré : retrouvez-le dans « Zones enregistrées », par exemple sur la carte de rendement (moyenne par carré).`, 7000);
};
$('grRx').onclick = async () => {
  const G = CMP.grid; if (!G) return flash('Placez d\'abord la grille.');
  if (!G.id) await $('grSave').onclick(); if (!G.id) return;
  const t = S.trials.find(x => x.id === G.id); if (!t) return;
  await trialToRx(t); showZones(); renderZones(); renderRx();
  flash('Carrés ajoutés à la modulation de la parcelle, chacun avec sa valeur (onglet Modulation).', 6000);
};
$('grShp').onclick = async () => {
  const G = CMP.grid; if (!G) return flash('Placez d\'abord la grille.');
  const recs = G.cells.map(c => ({ ring: c.ring, props: { RATE: Number.isFinite(c.value) ? c.value : 0, CARRE: c.name, NOTE: (c.note || '').slice(0, 60), UNITE: gridUnit(G) } }));
  const out = C.writeShapefile(recs, [{ name: 'RATE', type: 'N', len: 12, dec: 2 }, { name: 'CARRE', type: 'C', len: 8 }, { name: 'NOTE', type: 'C', len: 60 }, { name: 'UNITE', type: 'C', len: 12 }]);
  const z = new JSZip(), n = `essai_${slug(S.field.name)}_${slug(G.name || 'grille')}`;
  z.file(n + '.shp', out.shp); z.file(n + '.shx', out.shx); z.file(n + '.dbf', out.dbf); z.file(n + '.prj', out.prj); z.file(n + '.cpg', out.cpg);
  download(n + '.zip', await z.generateAsync({ type: 'blob' }));
  flash(`Shapefile exporté : ${recs.length} carrés (colonne RATE).`);
};
$('grOff').onclick = () => { CMP.grid = null; CMP.gridPlacing = false; CMP.gridSel = -1; gridShow(); $('grRes').innerHTML = ''; $('cmpGridBox').hidden = true; };
// rouvrir un essai enregistré : grille sur les cartes, et dans Comparer la moyenne de chaque couche par carré
function gridOpen(t) {
  CMP.grid = JSON.parse(JSON.stringify(t)); CMP.gridSel = -1;
  ['grRows', 'grCols', 'grW', 'grL', 'grGap', 'grType', 'grUnit'].forEach((id, i) => { $(id).value = [t.rows, t.cols, t.w, t.l, t.gap, t.type, t.unit || ''][i]; });
  $('grUnitW').hidden = t.type !== 'X'; gridShow(); gridRotSync();
  if (CMP.mode === 'tools') { $('cmpGridBox').hidden = false; gridFillAxes(); gridTable(); $('cmpZone').hidden = true; return; }
  const g = S.g, layer = side => CMP.layers.find(x => x.id === $(side ? 'cmpSelB' : 'cmpSelA').value);
  const mean = (l, ring) => { if (!l || l.defs) return '–'; const v = ringMean(l.grid, ring); return Number.isFinite(v) ? fmt(v, l.d) : '–'; };
  const A = layer(0), B = layer(1), u = gridUnit(t);
  $('cmpZone').hidden = false;
  $('cmpZone').innerHTML = `<b>${esc(t.name)}</b> · ${t.rows * t.cols} carrés<div class="scroll"><table><tr><th>Carré</th><th>Valeur (${esc(u)})</th><th>Note</th><th>${A ? esc(A.label) : ''}</th><th>${B ? esc(B.label) : ''}</th></tr>${t.cells.map(c => `<tr><td><b>${c.name}</b></td><td>${Number.isFinite(c.value) ? fmt(c.value, 0) : '–'}</td><td>${esc(c.note || '')}</td><td>${mean(A, c.ring)}</td><td>${mean(B, c.ring)}</td></tr>`).join('')}</table></div>`;
  void g;
}
// ---------- Moduler à partir de n'importe quelle carte de la parcelle ----------
// « Dose qui suit la carte » : dose linéaire entre deux valeurs de la carte (bornée), arrondie, au plus 15 niveaux
// (devenus des zones) ; carte de dose (INN, Farmstar, dose azote) : doses = valeurs de la carte. « Zones » : k classes
// (k-means, lissées) ou une zone par classe pour une carte par classes (type de sol, zones), doses à saisir.
const MM_U = { N: 'kg N/ha', SG: 'grains/ha', SK: 'kg/ha' };
const mmLayer = () => (S.mmL || []).find(l => l.id === $('mmSrc').value);
const mmIsDose = l => l && /dose|farmstar|modulation/i.test(l.label) && !l.app;
function mmFill() {
  const L = layersOfField(); S.mmL = L; const prev = $('mmSrc').value;
  $('mmSrc').innerHTML = L.length ? layerOptions(L) : '<option value="">Aucune carte pour cette parcelle</option>';
  if (L.some(l => l.id === prev)) $('mmSrc').value = prev;
  else { const d = L.find(mmIsDose) || L.find(l => l.kind === 'yield') || L[0]; if (d) $('mmSrc').value = d.id; }
  const key = S.field.id + '|' + $('mmSrc').value; if (S.mmKey !== key) { S.mmKey = key; mmPrefill(); } // ne pas effacer une saisie en cours
}
function mmPrefill() {
  const l = mmLayer(); if (!l) return;
  const cat = !!l.defs; $('mmMeth').disabled = cat; if (cat) $('mmMeth').value = 'zones';
  $('mmLin').hidden = $('mmMeth').value !== 'lin'; $('mmKW').hidden = $('mmMeth').value !== 'zones' || cat;
  if (cat) return;
  const d = C.describe(Float32Array.from(l.grid, (v, k) => S.mask[k] ? v : NaN)); if (!d.n) return;
  const r = v => +v.toFixed(Math.max(0, l.d ?? 2));
  $('mmVlo').value = r(d.p5); $('mmVhi').value = r(d.p95);
  if (mmIsDose(l)) { $('mmDlo').value = Math.round(d.p5); $('mmDhi').value = Math.round(d.p95); if (/kg N/i.test(l.label)) $('mmType').value = 'N'; }
  else { $('mmDlo').value = ''; $('mmDhi').value = ''; }
  $('mmStep').value = { N: 5, SG: 5000, SK: 5, X: 1 }[$('mmType').value];
}
$('mmSrc').onchange = () => { S.mmKey = S.field.id + '|' + $('mmSrc').value; mmPrefill(); };
$('mmMeth').onchange = mmPrefill;
$('mmType').onchange = () => { $('mmUnitW').hidden = $('mmType').value !== 'X'; $('mmStep').value = { N: 5, SG: 5000, SK: 5, X: 1 }[$('mmType').value]; };
$('btnMm').onclick = async () => {
  const l = mmLayer(); if (!l) return flash('Choisissez une carte.');
  const type = $('mmType').value, unit = type === 'X' ? ($('mmUnit').value.trim() || 'u/ha') : MM_U[type], g = S.g, n = S.mask.length;
  const grid = Float32Array.from(l.grid, (v, k) => S.mask[k] ? v : NaN);
  let cls = new Int16Array(n), defs = [], dz = {}, ref;
  if (l.defs) { // carte par classes : une zone par classe présente
    const present = l.defs.filter(d => grid.some(v => v === d.id));
    for (let k = 0; k < n; k++) if (S.mask[k]) { const i = present.findIndex(d => d.id === grid[k]); cls[k] = i + 1; }
    cls = C.fillGaps(cls, S.mask, g); defs = present.map((d, i) => ({ id: i + 1, name: d.name, color: d.color }));
  } else if ($('mmMeth').value === 'zones') {
    const k = +$('mmK').value, centers = C.kmeans1d(Array.from(grid).filter(Number.isFinite), k);
    if (centers.length < k) return flash('Pas assez de valeurs sur cette carte pour faire ces zones.');
    cls = C.fillGaps(C.majorityFilter(C.classify(grid, S.mask, centers), g, 2), S.mask, g);
    const st = C.zoneStats(cls, grid, g, S.mask);
    defs = centers.map((c, i) => ({ id: i + 1, name: `Zone ${i + 1} · ${fmt(st[i + 1] ? st[i + 1].mean : c, l.d ?? 1)}`, color: C.classColor(i + 1, k) }));
  } else {
    const v0 = +$('mmVlo').value, v1 = +$('mmVhi').value, d0 = +$('mmDlo').value, d1 = +$('mmDhi').value, step0 = Math.max(1e-6, +$('mmStep').value || 1);
    if (![v0, v1, d0, d1].every(Number.isFinite) || $('mmDlo').value === '' || $('mmDhi').value === '' || v0 === v1) return flash('Indiquez les deux valeurs de la carte et la dose pour chacune.', 6000);
    const doseOf = v => { const t = Math.max(0, Math.min(1, (v - v0) / (v1 - v0))); return d0 + (d1 - d0) * t; };
    // trous de la carte : dose moyenne ; quelques cellules isolées lissées (3 × 3)
    const sm = new Float32Array(n).fill(NaN);
    for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) { const k = j * g.nx + i; if (!S.mask[k]) continue; let s = 0, c = 0; for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) { const ii = i + di, jj = j + dj; if (ii < 0 || jj < 0 || ii >= g.nx || jj >= g.ny) continue; const v = grid[jj * g.nx + ii]; if (Number.isFinite(v)) { s += v; c++; } } sm[k] = c ? s / c : NaN; }
    const mean = C.describe(sm).mean; ref = doseOf(mean);
    let st = step0, levels, dose = new Float32Array(n).fill(NaN);
    for (;;) { for (let k = 0; k < n; k++) if (S.mask[k]) dose[k] = Math.max(0, Math.round(doseOf(Number.isFinite(sm[k]) ? sm[k] : mean) / st) * st); levels = [...new Set(Array.from(dose).filter(Number.isFinite))].sort((a, b) => a - b); if (levels.length <= 15) break; st *= 2; }
    for (let k = 0; k < n; k++) if (S.mask[k]) cls[k] = levels.indexOf(dose[k]) + 1;
    cls = C.fillGaps(C.majorityFilter(cls, g, 1), S.mask, g);
    defs = levels.map((v, i) => ({ id: i + 1, name: `${fmt(v, 0)} ${unit}`, color: C.relColor(levels.length > 1 ? i / (levels.length - 1) : 0.5) }));
    levels.forEach((v, i) => dz[i + 1] = v);
  }
  S.zones = { fieldId: S.field.id, src: l.id, srcLabel: l.label, base: cls, defs, drawn: [] };
  await saveZones();
  const r = rxState(); r.type = type; if (type === 'X') r.unit = unit; r.doses = dz;
  const vals = Object.values(dz); r.def = vals.length ? Math.round(ref ?? vals.reduce((a, b) => a + b, 0) / vals.length) : (r.def || 0);
  r.min = 0; r.max = vals.length ? Math.max(...vals) * 1.5 : Math.max(r.max || 0, r.def * 2); r.name = r.name || '';
  await saveRx(); showZones(); renderZones(); renderRx();
  const b = $('mBody'); if (b && !b.hidden) b.scrollIntoView({ behavior: 'smooth', block: 'start' });
  flash(vals.length ? `Modulation créée depuis « ${l.label} » : ${defs.length} niveau(x) de dose. Ajustez si besoin, puis exportez.` : `${defs.length} zones créées depuis « ${l.label} » : saisissez la dose de chacune ci-dessous.`, 7000);
};
// ---------- Modulation ----------
const RXU = { N: 'kg N/ha', SG: 'grains/ha', SK: 'kg/ha' };
const rxUnit = () => $('rxType').value === 'X' ? ($('rxUnit').value || 'u/ha') : RXU[$('rxType').value];
function rxState() {
  if (!S.rx || S.rx.fieldId !== S.field.id) S.rx = { fieldId: S.field.id, type: 'N', name: '', unit: 'L/ha', doses: {}, def: 150, min: 0, max: 250 };
  return S.rx;
}
function renderRx() {
  renderPreco(); renderTrials();
  const ok = S.field && S.zones && zoneDefs(S.zones).length;
  $('mNoZones').hidden = !!ok; $('mBody').hidden = !ok;
  if (!ok) return;
  const r = rxState();
  $('rxType').value = r.type; $('rxName').value = r.name; $('rxUnit').value = r.unit; $('rxUnitRow').hidden = r.type !== 'X';
  $('rxDefault').value = r.def; $('rxMin').value = r.min; $('rxMax').value = r.max;
  const defs = zoneDefs(S.zones).filter(d => d.id !== 0), area = C.zoneStats(composeZones(S.zones), null, S.g, S.mask);
  $('rxTable').innerHTML = `<table><thead><tr><th>Zone</th><th>ha</th><th>Dose (${esc(rxUnit())})</th></tr></thead><tbody>${defs.map(d => `<tr><td><span class="sw" style="display:inline-block;vertical-align:-3px;background:rgb(${d.color})"></span> ${esc(d.name)}</td><td>${fmt(area[d.id] ? area[d.id].areaHa : 0, 2)}</td><td><input type="number" data-zone="${d.id}" value="${esc(r.doses[d.id] ?? r.def)}" style="width:110px;min-height:36px;text-align:right"></td></tr>`).join('')}</tbody></table>`;
  rxSummary();
}
function rxCodes() {
  const r = rxState(), grid = composeZones(S.zones), rate = new Float32Array(grid.length).fill(NaN);
  let clamped = 0;
  for (let k = 0; k < grid.length; k++) {
    if (!S.mask[k]) continue;
    let v = grid[k] === 0 ? +r.def : +(r.doses[grid[k]] ?? r.def);
    if (v < r.min) { v = +r.min; clamped++; } if (v > r.max) { v = +r.max; clamped++; }
    rate[k] = v;
  }
  return { grid, rate, clamped };
}
function rxSummary() {
  const { rate, clamped } = rxCodes(), d = C.describe(rate), ha = S.g.cell * S.g.cell / 10000;
  const total = Array.from(rate).reduce((a, v) => a + (Number.isFinite(v) ? v * ha : 0), 0);
  const u = rxUnit(), tu = u.replace('/ha', '');
  $('rxKpi').innerHTML = `<div><b>${fmt(d.mean, 0)}</b><span>dose moyenne (${esc(u)})</span></div><div><b>${fmt(d.min, 0)}–${fmt(d.max, 0)}</b><span>plage</span></div><div><b>${total >= 1e5 ? fmt(total / 1000, 1) + ' k' : fmt(total, 0)}</b><span>total ${esc(tu)}${clamped ? ` · ${clamped} cellules bornées` : ''}</span></div>`;
  const lo = d.min, hi = d.max === d.min ? d.min + 1 : d.max, fn = v => C.relColor((v - lo) / (hi - lo));
  if (document.querySelector('#tab-modulation.on')) { S.shown = { kind: 'rx' }; showGrid(rate, fn, { title: `Modulation (${u})`, fn, min: lo, max: hi, d: 0 }); }
}
async function saveRx() { await DB.put('rx', rxState()); }
$('mBody').oninput = e => {
  const r = rxState(), t = e.target;
  if (t.dataset.zone) r.doses[t.dataset.zone] = +t.value;
  else if (t.id === 'rxType') { r.type = t.value; $('rxUnitRow').hidden = r.type !== 'X'; renderRx(); }
  else if (t.id === 'rxName') r.name = t.value;
  else if (t.id === 'rxUnit') r.unit = t.value;
  else if (t.id === 'rxDefault') r.def = +t.value;
  else if (t.id === 'rxMin') r.min = +t.value;
  else if (t.id === 'rxMax') r.max = +t.value;
  else return;
  rxSummary(); clearTimeout(saveRx.t); saveRx.t = setTimeout(saveRx, 400);
};
$('btnFill').onclick = () => {
  const r = rxState(), base = +$('rxBase').value, sp = +$('rxSpread').value / 100, up = $('rxDir').value === 'up';
  const auto = S.zones.defs.filter(d => d.id < 100).sort((a, b) => a.id - b.id);
  auto.forEach((d, i) => { const t = auto.length > 1 ? i / (auto.length - 1) * 2 - 1 : 0; r.doses[d.id] = Math.round(base * (1 + (up ? t : -t) * sp)); });
  S.zones.defs.filter(d => d.id >= 100).forEach(d => r.doses[d.id] = base);
  r.def = base; renderRx(); saveRx();
};
function rxFeatures() {
  const r = rxState(), { grid, rate } = rxCodes();
  const codes = new Float64Array(rate.length);
  for (let k = 0; k < rate.length; k++) codes[k] = Number.isFinite(rate[k]) ? Math.round(rate[k] * 100) * 1000 + Math.max(0, grid[k]) : 0;
  const names = {}; zoneDefs(S.zones).forEach(d => names[d.id] = d.name);
  return C.gridToRects(codes, S.g, S.mask).map(x => ({ ring: x.ring, props: { RATE: Math.floor(x.code / 1000) / 100, ZONE: names[x.code % 1000] || '', PRODUIT: r.name || '', UNITE: rxUnit() } }));
}
const rxFile = () => `modulation_${slug(S.field.name)}_${slug(rxState().name || rxUnit())}`;
$('btnShp').onclick = async () => {
  const recs = rxFeatures();
  const out = C.writeShapefile(recs, [{ name: 'RATE', type: 'N', len: 12, dec: 2 }, { name: 'ZONE', type: 'C', len: 40 }, { name: 'PRODUIT', type: 'C', len: 40 }, { name: 'UNITE', type: 'C', len: 12 }]);
  const z = new JSZip(), n = rxFile();
  z.file(n + '.shp', out.shp); z.file(n + '.shx', out.shx); z.file(n + '.dbf', out.dbf); z.file(n + '.prj', out.prj); z.file(n + '.cpg', out.cpg);
  download(n + '.zip', await z.generateAsync({ type: 'blob' }));
  flash(`Shapefile exporté : ${recs.length} polygones.`);
};
$('btnGeo').onclick = () => {
  const recs = rxFeatures();
  download(rxFile() + '.geojson', JSON.stringify({ type: 'FeatureCollection', features: recs.map(x => ({ type: 'Feature', properties: x.props, geometry: { type: 'Polygon', coordinates: [x.ring] } })) }), 'application/geo+json');
};


// ---------- Lien avec le Carnet de Champs ----------
// Le Carnet et Carto Plaine sont servis depuis le même site (GitHub Pages) :
// on réutilise la connexion GitHub déjà faite dans le Carnet (même navigateur).
const GH_KEY = 'carnet-de-champs-gh-config';
const CARNET = { data: null, when: null };
function carnetCfg() { try { const c = JSON.parse(localStorage.getItem(GH_KEY) || 'null'); return c && c.token && c.repo && c.path ? c : null; } catch (e) { return null; } }
async function carnetFetch() {
  const c = carnetCfg(); if (!c) throw new Error('Carnet non connecté à GitHub sur cet appareil');
  const r = await fetch(`https://api.github.com/repos/${c.repo}/contents/${c.path}?t=${Date.now()}`, { cache: 'no-store', headers: { Authorization: 'Bearer ' + c.token, Accept: 'application/vnd.github.v3.raw' } });
  if (!r.ok) throw new Error('lecture GitHub refusée (' + r.status + ')');
  return JSON.parse((await r.text()).trim() || '{}');
}
function unB64(b) { const s = atob(b), u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; }
// Grille d'une récolte du Carnet (origine au coin sud-ouest, valeur/10 = t/ha, 255 = vide) → grille de la parcelle
function carnetGrid(h, g, mask) {
  const hg = h.grid, V = unB64(hg.v), mlat = 111320, mlon = 111320 * Math.cos(hg.lat0 * Math.PI / 180);
  const out = new Float32Array(g.nx * g.ny).fill(NaN);
  for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) {
    const k = j * g.nx + i; if (!mask[k]) continue;
    const c = C.cellCenter(g, i, j);
    const cx = Math.floor((c[0] - hg.lon0) * mlon / hg.step), cy = Math.floor((c[1] - hg.lat0) * mlat / hg.step);
    if (cx < 0 || cy < 0 || cx >= hg.nx || cy >= hg.ny) continue;
    const v = V[cy * hg.nx + cx]; if (v !== 255) out[k] = hg.scale ? v * hg.scale : v / 10;
  }
  return out;
}
async function applyCarnet(data, silent) {
  CARNET.data = data; CARNET.when = new Date();
  try { await DB.put('meta', { k: 'carnet', data, when: CARNET.when.toISOString() }); } catch (e) {}
  const map2 = {};
  let nf = 0, nh = 0;
  const hid = new Set((((await DB.get('meta', 'carnet-hide')) || {}).list || []).map(x => x.id)); // supprimées dans Carto Plaine
  // supprimées ici mais encore actives dans le Carnet (avant la version qui les retire du Carnet) : retirées maintenant
  const still = [...hid].filter(id => data.fields && data.fields[id] && (!data.fields[id].archived || !(data.removedFields || {})[String(data.fields[id].name).trim().toLowerCase()]));
  if (still.length && carnetCfg() && !applyCarnet.cleaning) { applyCarnet.cleaning = true; (async () => { let n = 0; for (const id of still) { try { await pushCarnetRemove(id); n++; } catch (e) { console.warn('Carnet', e); } } if (n) flash(`${n} parcelle(s) supprimée(s) dans Carto Plaine retirée(s) aussi du Carnet de Champs.`, 8000); applyCarnet.cleaning = false; })(); }
  const fl = Object.values(data.fields || {}).filter(f => !f.archived && !hid.has(f.id) && f.boundary && f.boundary.length && f.boundary[0].length > 2);
  for (const [i, f] of fl.entries()) {
    if (!silent) status(`Parcelles du Carnet… ${i + 1}/${fl.length}`, (i + 1) / fl.length);
    const rings = f.boundary.filter(r => r.length > 2).map(r => C.closeRing(r.map(p => [p[1], p[0]])));
    map2[f.id] = await saveField(f.name, rings, 'Carnet de Champs', null, { carnetId: f.id, client: f.client || '' }); nf++;
  }
  for (const h of data.harvests || []) {
    const fid = map2[h.fieldId]; if (!fid || !h.grid || !h.grid.v) continue;
    const fl2 = await DB.get('fields', fid), mask = C.gridMask(fl2.g, fl2.rings), grid = carnetGrid(h, fl2.g, mask);
    const d = C.describe(grid);
    await DB.put('yields', { id: 'carnet|' + h.id, fieldId: fid, carnet: true, name: 'YieldFlo', date: h.date, year: String(h.date || '').slice(0, 4), crop: h.crop || '', unit: 't/ha', tonnes: h.tonnes, ha: h.ha, moist: h.moist, nRaw: h.nPts || 0, nKept: h.nClean || 0, reasons: {}, pts: new Float64Array(0), grid, mean: Number.isFinite(h.tha) && h.tha > 0 ? h.tha : d.mean, created: Date.now() });
    nh++;
  }
  // récoltes retirées du Carnet
  for (const y of await DB.all('yields')) if (y.carnet && !(data.harvests || []).some(h => 'carnet|' + h.id === y.id)) await DB.del('yields', y.id);
  status('');
  await loadFields();
  if (S.field) await selectField(S.field.id, true);
  renderCarnet();
  return { nf, nh };
}
async function syncCarnet(silent) {
  try {
    if (!silent) status('Lecture du Carnet de Champs…');
    const r = await applyCarnet(await carnetFetch(), silent);
    if (!silent) flash(`Carnet synchronisé : ${r.nf} parcelle(s), ${r.nh} récolte(s).`);
  } catch (err) { status(''); CARNET.err = err.message; renderCarnet(); if (!silent) flash('Carnet : ' + err.message, 8000); }
}
function renderCarnet() {
  const c = carnetCfg();
  $('carnetState').innerHTML = c
    ? `Connecté au Carnet (${esc(c.repo)}).${CARNET.when ? ` Dernière lecture ${CARNET.when.toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })}.` : ''}${CARNET.err ? ` <span class="neg">${esc(CARNET.err)}</span>` : ''}`
    : `Le Carnet n'est pas connecté à GitHub dans ce navigateur. Ouvrez <a href="../">le Carnet de Champs</a> sur cet appareil et connectez GitHub, ou importez le fichier carnet-donnees.json.`;
  $('btnCarnet').disabled = !c;
}
$('btnCarnet').onclick = () => syncCarnet(false);
$('inCarnet').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try { status('Lecture du Carnet…'); const r = await applyCarnet(JSON.parse(await f.text()), false); flash(`Carnet importé : ${r.nf} parcelle(s), ${r.nh} récolte(s).`); }
  catch (err) { status(''); flash('Fichier du Carnet illisible : ' + err.message, 8000); }
};
// Liens depuis le Carnet : #f=<id du champ>&h=<id de la récolte>
async function handleHash() {
  const p = new URLSearchParams(location.hash.slice(1)); const fid = p.get('f'); if (!fid) return;
  const f = S.fields.find(x => x.carnetId === fid || x.id === fid); if (!f) return;
  await selectField(f.id);
  const hid = p.get('h');
  if (hid) { const y = S.yields.find(x => x.id === 'carnet|' + hid); if (y) { openTab('rendement'); showYield(y); } }
}
window.addEventListener('hashchange', handleHash);


// ---------- Préconisation à partir de l'historique ----------
// Potentiel = moyenne, sur les cartes choisies, du rapport à la médiane de la parcelle (1 = moyenne parcelle).
// Instabilité = écart-type de ce rapport entre les années. Doses : semis par écart au potentiel ; azote par bilan
// (dose moyenne + b × objectif × (potentiel − 1)), b selon le référentiel GREN (blé tendre 3, blé dur 3,7, orge 2,5,
// triticale 2,6, seigle 2,3, avoine 2,2, colza 7 kg N/q). Densités et écarts par défaut : indicatifs, à ajuster.
const PC = {
  ble: { label: 'Blé tendre', b: 3, y: 75, d: 170, dens: 250, unit: 'grains/m²', spread: 15, dir: -1 },
  bledur: { label: 'Blé dur', b: 3.7, y: 65, d: 190, dens: 300, unit: 'grains/m²', spread: 15, dir: -1 },
  orge: { label: 'Orge', b: 2.5, y: 70, d: 140, dens: 250, unit: 'grains/m²', spread: 15, dir: -1 },
  triticale: { label: 'Triticale', b: 2.6, y: 65, d: 130, dens: 250, unit: 'grains/m²', spread: 15, dir: -1 },
  seigle: { label: 'Seigle', b: 2.3, y: 55, d: 110, dens: 250, unit: 'grains/m²', spread: 15, dir: -1 },
  avoine: { label: 'Avoine', b: 2.2, y: 55, d: 100, dens: 300, unit: 'grains/m²', spread: 15, dir: -1 },
  colza: { label: 'Colza', b: 7, y: 35, d: 160, dens: 35, unit: 'grains/m²', spread: 15, dir: -1, nNote: 'Pour le colza, préférez le calcul par la biomasse (onglet Biomasse) : il tient compte de l\'azote déjà absorbé.' },
  mais: { label: 'Maïs grain', b: null, y: 110, d: 180, dens: 90000, unit: 'grains/ha', spread: 10, dir: 1, curve: [100, 80000, 140, 100000], nNote: 'Pour le maïs, le besoin par quintal dépend de l\'objectif (référentiel GREN, annexe 2.2) : saisissez la valeur de votre plan de fumure.' },
  tournesol: { label: 'Tournesol', b: null, y: 30, d: 50, dens: 65000, unit: 'grains/ha', spread: 10, dir: 1, curve: [25, 55000, 40, 70000], nNote: 'Le tournesol relève de la méthode pivot du référentiel (pas de besoin par quintal) : modulation de l\'azote déconseillée ici.' },
  pois: { label: 'Pois / protéagineux', b: null, y: 45, d: 0, dens: 80, unit: 'grains/m²', spread: 15, dir: -1, nNote: 'Légumineuse : pas de fertilisation azotée.' }
};
function initPreco() {
  $('pcCrop').innerHTML = Object.entries(PC).map(([k, c]) => `<option value="${k}">${c.label}</option>`).join('');
  pcDefaults();
}
function pcDefaults() {
  const c = PC[$('pcCrop').value];
  $('pcDens').value = c.dens; $('pcSpread').value = c.spread; $('pcDir').value = String(c.dir); $('pcDensL').textContent = `Densité de référence (${c.unit})`;
  $('pcY').value = c.y; $('pcD').value = c.d; $('pcB').value = c.b ?? '';
  $('pcNHint').textContent = c.nNote || `Besoin par défaut du référentiel GREN Nouvelle-Aquitaine pour ${c.label.toLowerCase()} : ${String(c.b).replace('.', ',')} kg N/q (à adapter selon la variété).`;
  $('pcPmg').disabled = c.unit !== 'grains/m²';
  const cv = c.curve || [Math.round(c.y * 0.75), Math.round(c.dens * 1.1), Math.round(c.y * 1.2), Math.round(c.dens * 0.9)];
  $('pcYs').value = c.y; $('pcYlo').value = cv[0]; $('pcDlo').value = cv[1]; $('pcYhi').value = cv[2]; $('pcDhi').value = cv[3];
  $('pcMethod').value = c.curve ? 'curve' : 'pct'; pcMethodUI();
  document.querySelectorAll('.pcDensU').forEach(x => x.textContent = c.unit);
}
function pcMethodUI() { const cu = $('pcMethod').value === 'curve'; $('pcPct').hidden = cu; $('pcCurve').hidden = !cu; }
$('pcMethod').onchange = pcMethodUI;
$('pcCrop').onchange = pcDefaults;
$('pcProd').onchange = () => { $('pcSeed').hidden = $('pcProd').value !== 'seed'; $('pcN').hidden = $('pcProd').value !== 'N'; };
// toutes les cartes disponibles, de la plus récente à la plus ancienne
function pcHistory() {
  const L = [];
  for (const y of S.yields) L.push({ id: 'y:' + y.id, label: yieldLabel(y), grid: y.grid, year: +(String(y.date || y.year).slice(0, 4)) || null, def: true });
  for (const p of S.peaks || []) L.push({ id: 'p:' + p.year, label: `NDVI au pic ${p.year}`, grid: p.grid, year: p.year, def: true });
  for (const s of S.scenes.filter(s => s.sat === 'MOY')) L.push({ id: 's:' + s.key, label: sceneLabel(s), grid: s.grid, year: +s.date.slice(0, 4), def: !S.yields.length && !(S.peaks || []).length });
  return L.sort((p, q) => (q.year || 0) - (p.year || 0));
}
function renderPreco() {
  const has = !!S.field;
  $('pcNoField').hidden = has; $('pcBody').hidden = !has;
  if (!has) return;
  mmFill();
  const L = pcHistory(), prev = S.pcSel && S.pcSel.field === S.field.id ? S.pcSel.ids : null;
  $('pcLayers').innerHTML = L.length ? L.map(l => `<label class="chk"><input type="checkbox" data-pc="${esc(l.id)}" ${(prev ? prev.has(l.id) : l.def) ? 'checked' : ''}> ${esc(l.label)}</label>`).join('')
    : '<div class="empty">Aucun historique pour cette parcelle : importez des cartes de rendement (onglet Rendement) ou calculez un NDVI moyen (onglet Satellite).</div>';
  $('btnPreco').disabled = !L.length;
}
$('pcLayers').onchange = () => { S.pcSel = { field: S.field.id, ids: new Set([...document.querySelectorAll('[data-pc]:checked')].map(x => x.dataset.pc)) }; };
function pcPotential(layers) {
  const n = S.g.nx * S.g.ny, rels = [], wts = [], y0 = new Date().getFullYear(), recent = $('pcRecent').checked;
  for (const l of layers) {
    const v = Array.from(l.grid).filter((x, i) => S.mask[i] && Number.isFinite(x));
    if (v.length < 20) continue;
    const med = C.quantile(v.sort((p, q) => p - q), 0.5); if (!(med > 0)) continue;
    const r = new Float32Array(n).fill(NaN); for (let k = 0; k < n; k++) if (S.mask[k] && Number.isFinite(l.grid[k])) r[k] = l.grid[k] / med;
    rels.push(r); wts.push(recent && l.year ? Math.pow(0.85, Math.max(0, y0 - l.year)) : 1);
  }
  const P = new Float32Array(n).fill(NaN), SD = new Float32Array(n).fill(NaN);
  for (let k = 0; k < n; k++) {
    if (!S.mask[k]) continue;
    let s = 0, s2 = 0, w = 0, c = 0; rels.forEach((r, i) => { if (Number.isFinite(r[k])) { s += wts[i] * r[k]; s2 += wts[i] * r[k] * r[k]; w += wts[i]; c++; } });
    if (!c) continue; P[k] = s / w; if (c >= 2) SD[k] = Math.sqrt(Math.max(0, s2 / w - (s / w) ** 2));
  }
  return { P, SD, n: rels.length };
}
// dose de semis selon la méthode choisie : ± % autour de la référence, ou courbe densité / rendement attendu (variété)
function pcSeedDose(p, ctx) {
  if (ctx.method === 'curve') {
    const y = ctx.Y * p, t = Math.max(0, Math.min(1, (y - ctx.Ylo) / (ctx.Yhi - ctx.Ylo || 1)));
    return ctx.Dlo + (ctx.Dhi - ctx.Dlo) * t;
  }
  const t = Math.max(-1, Math.min(1, (p - 1) / ctx.maxDev));
  return ctx.B * (1 + ctx.dir * ctx.s * t);
}
$('btnPreco').onclick = async () => {
  const ids = new Set([...document.querySelectorAll('[data-pc]:checked')].map(x => x.dataset.pc));
  const layers = pcHistory().filter(l => ids.has(l.id));
  if (!layers.length) { flash('Cochez au moins une carte de l\'historique.'); return; }
  const { P, SD, n } = pcPotential(layers);
  const detail = $('pcK').value, thr = +$('pcStab').value, unstable = thr > 0 && n >= 2;
  const crop = PC[$('pcCrop').value], prod = $('pcProd').value, r = rxState();
  // paramètres de dose
  const vals = Array.from(P).filter((v, i) => S.mask[i] && Number.isFinite(v));
  if (vals.length < 20) { flash('Pas assez de données pour cette parcelle.'); return; }
  const dev = vals.map(v => Math.abs(v - 1)).sort((p, q) => p - q);
  const ctx = { method: $('pcMethod').value, B: +$('pcDens').value, s: +$('pcSpread').value / 100, dir: +$('pcDir').value, maxDev: Math.max(0.01, C.quantile(dev, 0.95)),
    Y: +$('pcYs').value, Ylo: +$('pcYlo').value, Dlo: +$('pcDlo').value, Yhi: +$('pcYhi').value, Dhi: +$('pcDhi').value };
  const pmg = +$('pcPmg').value, toKg = prod === 'seed' && crop.unit === 'grains/m²' && pmg > 0;
  let unit, type, step, ref, doseOf;
  if (prod === 'seed') {
    if (ctx.method === 'curve' && !(ctx.Y > 0 && ctx.Yhi > ctx.Ylo)) { flash('Complétez la courbe : rendement moyen attendu et deux points rendement → densité.'); return; }
    unit = toKg ? 'kg/ha' : crop.unit; type = toKg ? 'SK' : crop.unit === 'grains/ha' ? 'SG' : 'X'; step = toKg ? 1 : crop.unit === 'grains/ha' ? 1000 : 5;
    const conv = v => toKg ? v * pmg / 100 : v;
    doseOf = p => conv(pcSeedDose(p, ctx)); ref = doseOf(1);
    r.name = `Semis ${crop.label.toLowerCase()}`;
  } else {
    const Y = +$('pcY').value, D = +$('pcD').value, b = +$('pcB').value;
    if (!(b > 0)) { flash('Indiquez le besoin en azote par quintal (kg N/q) pour cette culture.'); return; }
    unit = 'kg N/ha'; type = 'N'; step = 5; doseOf = p => D + b * Y * (p - 1); ref = D;
    r.name = `Azote ${crop.label.toLowerCase()}`;
  }
  const q = v => Math.max(0, Math.round(v / step) * step);
  let cls, defs, dz = {};
  if (detail === 'fine') {
    // carte fine : dose calculée cellule par cellule sur le potentiel lissé (3 × 3), arrondie au pas du semoir ou de l'épandeur
    const g = S.g, Ps = new Float32Array(P.length).fill(NaN);
    for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) {
      const k = j * g.nx + i; if (!S.mask[k]) continue;
      let s = 0, c = 0; for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) { const ii = i + di, jj = j + dj; if (ii < 0 || jj < 0 || ii >= g.nx || jj >= g.ny) continue; const v = P[jj * g.nx + ii]; if (Number.isFinite(v)) { s += v; c++; } }
      Ps[k] = c ? s / c : NaN;
      if (unstable && SD[k] > thr) Ps[k] = 1;
    }
    // écrêtage aux valeurs courantes (2 – 98 %) : quelques cellules extrêmes en bordure ne doivent pas donner de doses aberrantes
    const sv = Array.from(Ps).filter(Number.isFinite).sort((p, q2) => p - q2), lo = C.quantile(sv, 0.02), hi = C.quantile(sv, 0.98);
    for (let k = 0; k < Ps.length; k++) if (Number.isFinite(Ps[k])) Ps[k] = Math.min(hi, Math.max(lo, Ps[k]));
    let st2 = step, levels;
    const dose = new Float32Array(P.length).fill(NaN);
    for (;;) {
      for (let k = 0; k < P.length; k++) if (S.mask[k]) dose[k] = Number.isFinite(Ps[k]) ? Math.max(0, Math.round(doseOf(Ps[k]) / st2) * st2) : Math.round(ref / st2) * st2;
      levels = [...new Set(Array.from(dose).filter(Number.isFinite))].sort((p, q2) => p - q2);
      if (levels.length <= 15) break;
      st2 *= 2; // au plus 15 niveaux de dose
    }
    cls = new Int16Array(P.length);
    for (let k = 0; k < P.length; k++) if (S.mask[k]) cls[k] = levels.indexOf(dose[k]) + 1;
    cls = C.fillGaps(C.majorityFilter(cls, S.g, 1), S.mask, S.g); // retire les cellules isolées
    defs = levels.map((v, i) => ({ id: i + 1, name: `${fmt(v, 0)} ${unit}`, color: C.relColor(levels.length > 1 ? i / (levels.length - 1) : 0.5), dose: v }));
    defs.forEach(d => dz[d.id] = d.dose);
  } else {
    const k = +detail;
    const centers = C.kmeans1d(vals, k);
    if (centers.length < k) { flash('Pas assez de données pour cette parcelle.'); return; }
    cls = C.majorityFilter(C.classify(P, S.mask, centers), S.g, 2); cls = C.fillGaps(cls, S.mask, S.g);
    if (unstable) { for (let i = 0; i < cls.length; i++) if (S.mask[i] && SD[i] > thr) cls[i] = k + 1; cls = C.majorityFilter(cls, S.g, 1); }
    const st = C.zoneStats(cls, P, S.g, S.mask);
    const names = { 2: ['faible', 'fort'], 3: ['faible', 'moyen', 'fort'], 4: ['faible', 'moyen −', 'moyen +', 'fort'] }[k];
    defs = names.map((nm, i) => ({ id: i + 1, name: `Potentiel ${nm}`, color: C.classColor(i + 1, k), p: st[i + 1] ? st[i + 1].mean : centers[i] }));
    if (unstable && st[k + 1] && st[k + 1].areaHa > 0) defs.push({ id: k + 1, name: 'Instable (varie selon les années)', color: [150, 120, 200], p: 1, unstable: true });
    for (const d of defs) dz[d.id] = q(d.unstable ? ref : doseOf(d.p));
  }
  S.zones = { fieldId: S.field.id, src: 'preco', srcLabel: `Potentiel (${layers.length} carte${layers.length > 1 ? 's' : ''})`, base: cls, defs: defs.map(({ id, name, color }) => ({ id, name, color })), drawn: [] };
  await saveZones();
  r.type = type; r.unit = unit; r.doses = dz; r.def = q(ref);
  r.min = 0; r.max = Math.max(...Object.values(dz)) * 1.5 || ref * 2;
  await saveRx();
  const area = C.zoneStats(cls, null, S.g, S.mask);
  $('pcRes').innerHTML = `<div class="scroll"><table><thead><tr><th>${detail === 'fine' ? 'Niveau' : 'Zone'}</th><th>ha</th>${detail === 'fine' ? '' : '<th>Potentiel</th>'}<th>Dose (${esc(unit)})</th></tr></thead><tbody>${defs.map(d => `<tr><td><span class="sw" style="display:inline-block;vertical-align:-3px;background:rgb(${d.color})"></span> ${esc(d.name)}</td><td>${fmt(area[d.id] ? area[d.id].areaHa : 0, 2)}</td>${detail === 'fine' ? '' : `<td>${d.unstable ? '–' : (d.p >= 1 ? '+' : '') + fmt((d.p - 1) * 100, 0) + ' %'}</td>`}<td>${fmt(dz[d.id], 0)}</td></tr>`).join('')}</tbody></table></div>
    <p class="hint">Potentiel calculé sur ${n} carte(s)${detail === 'fine' ? ', dose calculée tous les 10 m puis arrondie' : ''}. ${unstable ? 'Les endroits dont le classement change d\'une année à l\'autre reçoivent la dose de référence.' : n < 2 ? 'Une seule carte : la stabilité entre années ne peut pas être évaluée.' : ''} Les doses sont reprises ci-dessous : vous pouvez les ajuster avant d'exporter.</p>`;
  renderRx(); rxSummary();
  flash('Proposition de modulation prête.', 4000);
};


// ---------- Serveur de cartes (Cloudflare R2, rempli chaque nuit par GitHub Actions) ----------
const SRV = { index: null, err: null, peaks: new Map(), years: new Map() };
const SRV_DEFAULT_URL = 'https://pub-a62036867548469081c4e2e3e2b5b663.r2.dev'; // adresse publique du bucket carto-plaine
function srvCfg() { try { const c = JSON.parse(localStorage.getItem('cp-server') || 'null'); return c && c.url && c.key ? c : null; } catch (e) { return null; } }
async function srvGet(path) {
  const c = srvCfg(); if (!c) throw new Error('serveur non configuré');
  const r = await fetch(`${c.url.replace(/\/+$/, '')}/${encodeURIComponent(c.key)}/${path}`, { cache: 'no-cache' });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error('serveur : erreur ' + r.status);
  return r.json();
}
async function inflate16(b64, n) {
  const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  const buf = await new Response(new Blob([bin]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer();
  return { arr: new Int16Array(buf), n };
}
async function srvLoadIndex() {
  if (!srvCfg()) { SRV.index = null; renderServer(); return; }
  try { SRV.index = await srvGet('index.json'); SRV.err = SRV.index ? null : 'aucune donnée pour l\'instant (la première synchronisation n\'a pas encore tourné)'; }
  catch (e) { SRV.index = null; SRV.err = e.message; }
  renderServer();
}
function srvFieldId(f) {
  if (!SRV.index || !f) return null;
  const m = SRV.index.fields.find(x => x.id === f.carnetId) || SRV.index.fields.find(x => slug(x.name) === f.id);
  return m ? m.id : null;
}
// correspondance cellule locale → cellule de la grille du serveur (les contours peuvent venir d'AgOpenGPS ou du Carnet)
function srvMap(sg) {
  const g = S.g, idx = new Int32Array(g.nx * g.ny).fill(-1);
  for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) {
    const k = j * g.nx + i; if (!S.mask[k]) continue;
    const c = C.cellCenter(g, i, j), si = Math.floor((c[0] - sg.west) / sg.dLon), sj = Math.floor((sg.north - c[1]) / sg.dLat);
    if (si >= 0 && sj >= 0 && si < sg.nx && sj < sg.ny) idx[k] = sj * sg.nx + si;
  }
  return idx;
}
function srvSlice(arr, row, ncell, idx) {
  const out = new Float32Array(idx.length).fill(NaN), o = row * ncell;
  for (let k = 0; k < idx.length; k++) { const s = idx[k]; if (s < 0) continue; const v = arr[o + s]; if (v !== -32768) out[k] = v / 10000; }
  return out;
}
async function srvLoadField() {
  S.peaks = [];
  const fid = srvFieldId(S.field); if (!fid) return;
  try {
    const p = SRV.peaks.get(fid) || await srvGet(`fields/${encodeURIComponent(fid)}/peaks.json`);
    if (!p || !p.grid) return;
    SRV.peaks.set(fid, p);
    const idx = srvMap(p.grid), ncell = p.grid.nx * p.grid.ny;
    for (const y of p.years) {
      const { arr } = await inflate16(y.data, ncell);
      S.peaks.push({ year: y.year, date: y.date, n: y.n, grid: srvSlice(arr, 0, ncell, idx) });
    }
  } catch (e) { console.warn(e); }
}
async function srvLoadYear(year) {
  const fid = srvFieldId(S.field); if (!fid || !S.field) return;
  const key = `${fid}|${year}`, fieldId = S.field.id;
  try {
    let d = SRV.years.get(key);
    if (d === undefined) { d = await srvGet(`fields/${encodeURIComponent(fid)}/${year}.json`); SRV.years.set(key, d); }
    if (!d || !d.scenes || !S.field || S.field.id !== fieldId) return;
    const ncell = d.grid.nx * d.grid.ny, idx = srvMap(d.grid), { arr } = await inflate16(d.data, ncell);
    const have = new Set(S.scenes.map(s => s.id));
    d.scenes.forEach((m, row) => {
      if (have.has(m.id)) return;
      const grid = srvSlice(arr, row, ncell, idx), st = C.describe(grid), inF = S.mask.reduce((a, b) => a + b, 0);
      S.scenes.push({ key: `srv|${fieldId}|${m.id}`, fieldId, id: m.id, sat: m.sat, src: 'server', date: m.date, cloud: m.cloud, valid: inF ? st.n / inF : 0, mean: st.mean, grid });
    });
    S.scenes.sort((p, q) => p.date.localeCompare(q.date));
  } catch (e) { console.warn(e); }
}
function renderServer() {
  const c = srvCfg(), ix = SRV.index;
  $('srvUrl').value = c ? c.url : SRV_DEFAULT_URL; $('srvKey').value = c ? c.key : '';
  let h = '';
  if (!c) h = 'Pas encore de serveur : les images sont calculées dans ce navigateur, parcelle par parcelle.';
  else if (SRV.err) h = `<span class="neg">${esc(SRV.err)}</span>`;
  else if (ix) {
    const prog = ix.progress || {}, done = Object.entries(prog).filter(([, v]) => v === 'complet').map(([k]) => k);
    const yrs = done.map(k => +k.split('-')[1]); const oldest = yrs.length ? Math.min(...yrs) : null;
    h = `Connecté · ${ix.fields.length} parcelles · mise à jour ${esc(new Date(ix.updated).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' }))}${oldest ? ` · historique complet jusqu'à ${oldest}` : ''}.`;
  }
  $('srvState').innerHTML = h;
  const g = carnetCfg();
  $('srvSecrets').innerHTML = g ? `Pour les secrets GitHub : <b>CARNET_REPO</b> = <code>${esc(g.repo)}</code> · <b>CARNET_PATH</b> = <code>${esc(g.path)}</code> · <b>CARNET_TOKEN</b> = le jeton GitHub du Carnet (bouton ci-dessous).` : 'Connectez d\'abord le Carnet à GitHub sur cet appareil pour voir les valeurs à recopier dans les secrets.';
  $('btnCopyToken').hidden = !g;
}
$('btnSrvSave').onclick = async () => {
  const url = $('srvUrl').value.trim(), key = $('srvKey').value.trim();
  try { if (url && key) localStorage.setItem('cp-server', JSON.stringify({ url, key })); else localStorage.removeItem('cp-server'); } catch (e) {}
  SRV.peaks.clear(); SRV.years.clear();
  await srvLoadIndex();
  if (S.field) await selectField(S.field.id, true);
};
$('btnCopyToken').onclick = async () => {
  const g = carnetCfg(); if (!g) return;
  try { await navigator.clipboard.writeText(g.token); flash('Jeton copié : collez-le dans le secret CARNET_TOKEN sur GitHub.'); } catch (e) { flash('Copie impossible dans ce navigateur.'); }
};

// ---------- Démarrage ----------
(async () => {
  initSatControls(); initBio(); initViewOpts(); initPreco();
  srvLoadIndex();
  try { await DB.open(); } catch (e) { flash('Stockage local indisponible dans ce navigateur.', 10000); return; }
  try { const m = await DB.get('meta', 'carnet'); if (m) { CARNET.data = m.data; CARNET.when = new Date(m.when); } } catch (e) {}
  await fixS2Offset();
  await loadSamples(); await loadRefs(); await loadCals(); await loadDfe(); await loadInnPar(); await loadTrials(); await refreshBioAll();
  // calcule et garde tous les calages disponibles (pesées et références de toutes les campagnes)
  try {
    const seen = new Set();
    for (const r of [...(S.refs || []), ...(S.samples || [])]) {
      const k = [r.camp, r.stage, r.crop || 'colza', r.unit || 'mv'].join('|'); if (seen.has(k)) continue; seen.add(k);
      for (const idx of ['lai', 'cire', 'ndre', 'ndvi']) bioCalOwn(r.camp, r.stage, idx, r.crop || 'colza', r.unit || 'mv');
    }
  } catch (e) { console.warn(e); }
  await loadFields();
  await rematchRefs();
  refreshAll(); renderCarnet();
  if (carnetCfg()) {
    ghLast = Date.now(); await ghSync(false);
  }
  renderGhSync();
  if (carnetCfg()) await syncCarnet(true);
  if (srvCfg()) { await srvLoadIndex(); if (S.field) await selectField(S.field.id, true); }
  await handleHash();
})();
// correction du 7/12/2026 : les images Sentinel-2 traitées depuis 2022 (offset appliqué deux fois) sont effacées
// pour être recalculées ; les références gardent leur parcelle mais perdent leur image.
async function fixS2Offset() {
  try {
    if (await DB.get('meta', 'fix-s2-offset')) return;
    let n = 0, nb = 0;
    for (const sc of await DB.all('scenes')) if (sc.src === 'S2' && !(sc.v >= 3) && sc.date >= '2022-01-25') { await DB.del('scenes', sc.key); n++; }
    for (const b of await DB.all('bio')) if (!(b.v >= 3) && b.date >= '2022-01-25') { await DB.del('bio', b.key); nb++; }
    const m = await DB.get('meta', 'refs');
    if (m) { for (const r of m.list) { r.sceneId = null; r.imgDate = null; r.valid = null; } await DB.put('meta', m); }
    await DB.put('meta', { k: 'fix-s2-offset', when: new Date().toISOString(), scenes: n, bio: nb });
    if (n || nb) flash(`Correction Sentinel-2 : ${n} image(s) et ${nb} biomasse(s) calculées avec une erreur de réflectance ont été effacées. Relancez les calculs.`, 12000);
  } catch (e) { console.warn(e); }
}
// une fois : nouveau rapprochement des références avec les parcelles (règle améliorée du 7/12/2026)
async function rematchRefs() {
  try {
    if (await DB.get('meta', 'refs-rematch-1') || !(S.refs || []).length) return;
    let n = 0;
    for (const r of S.refs) { const g = guessField(r.name, r.ha); if (g && g !== r.fieldId) { r.fieldId = g; n++; } }
    await saveRefs(); await DB.put('meta', { k: 'refs-rematch-1', when: new Date().toISOString(), n });
  } catch (e) { console.warn(e); }
}
window.CartoPlaine = { S, DB, selectField, showZones, map, CMP };
// ---------- Volet latéral redimensionnable (glisser la barre ; bouton ‹ › pour le masquer) ----------
(function () {
  const wrap = document.querySelector('.wrap'), sp = $('splitter'), btn = $('splitBtn'), mob = () => window.innerWidth <= 760;
  const lsg = k => { try { return localStorage.getItem(k); } catch (e) { return null; } }, lss = (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} };
  let W = +lsg('cp-panel-w') || 400, H = +lsg('cp-panel-h') || 0, hidden = lsg('cp-panel-hidden') === '1';
  const apply = () => {
    wrap.style.setProperty('--panel-w', (hidden ? 0 : W) + 'px');
    if (H) wrap.style.setProperty('--panel-h', H + 'px'); else wrap.style.removeProperty('--panel-h');
    $('panel').style.visibility = hidden && !mob() ? 'hidden' : '';
    btn.textContent = hidden ? '›' : '‹';
    requestAnimationFrame(() => { try { map.resize(); } catch (e) {} });
  };
  apply();
  sp.addEventListener('pointerdown', e => {
    e.preventDefault(); sp.setPointerCapture(e.pointerId); sp.classList.add('drag');
    const move = ev => {
      if (mob()) { H = Math.max(120, Math.min(window.innerHeight - 160, window.innerHeight - ev.clientY)); }
      else { hidden = false; W = Math.max(260, Math.min(window.innerWidth - 300, ev.clientX)); }
      apply();
    };
    const up = () => { sp.classList.remove('drag'); sp.removeEventListener('pointermove', move); sp.removeEventListener('pointerup', up); lss('cp-panel-w', W); lss('cp-panel-h', H); lss('cp-panel-hidden', hidden ? '1' : '0'); };
    sp.addEventListener('pointermove', move); sp.addEventListener('pointerup', up);
  });
  sp.addEventListener('dblclick', () => { W = 400; H = 0; hidden = false; apply(); lss('cp-panel-w', W); lss('cp-panel-h', 0); lss('cp-panel-hidden', '0'); });
  btn.onclick = () => { hidden = !hidden; apply(); lss('cp-panel-hidden', hidden ? '1' : '0'); };
  window.addEventListener('resize', apply);
})();
// mise à jour automatique : si une nouvelle version de l'appli est en ligne, on synchronise puis on recharge
(function () {
  const mine = ((document.querySelector('script[src*="app.js?v="]') || {}).src || '').split('v=')[1];
  if (!mine) return;
  let busy = false;
  async function check() {
    if (busy || document.visibilityState !== 'visible' || S.bedit || !$('cmp').hidden || ghBusy || /^(INPUT|SELECT|TEXTAREA)$/.test((document.activeElement || {}).tagName || '')) return;
    busy = true;
    try {
      const html = await (await fetch('index.html?t=' + Date.now(), { cache: 'no-store' })).text();
      const m = html.match(/app\.js\?v=([\w-]+)/);
      if (m && m[1] !== mine) {
        const d = !!(lsGet('cp-gh-dirty') || lsGet('cp-gh-dirty-y'));
        if (d && carnetCfg()) await ghSync(false);
        flash('Nouvelle version de Carto Plaine : rechargement…', 3000);
        setTimeout(() => location.reload(), 1500);
      }
    } catch (e) {}
    busy = false;
  }
  setInterval(check, 300000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') setTimeout(check, 2000); });
  setTimeout(check, 20000);
})();
}
