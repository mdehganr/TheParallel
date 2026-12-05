#!/usr/bin/env node
// Converts OpenStreetMap GeoJSON layers of Kelowna into the game's tile map (shared/kelowna.json).
// Usage: node tools/build-map.js <dir with kelowna_*.geojson> [out.json]
// Data: (c) OpenStreetMap contributors, ODbL. https://www.openstreetmap.org/copyright
'use strict';
const fs = require('fs');
const path = require('path');
const C = require('../shared/common.js');

const dir = process.argv[2];
const out = process.argv[3] || path.join(__dirname, '..', 'shared', 'kelowna.json');
if (!dir) { console.error('usage: build-map.js <geojson dir> [out]'); process.exit(1); }
const { W, H, T, TILE } = C;

// ~15 m per tile. South-west corner of the window (lon/lat) and tile size in degrees.
const TILE_M = 15;
const LAT0 = 49.855, LON0 = -119.512;
const dLat = TILE_M / 111320;
const dLon = TILE_M / (111320 * Math.cos((LAT0 + (H * dLat) / 2) * Math.PI / 180));
const N = LAT0 + H * dLat;
const fx = (lon) => (lon - LON0) / dLon;
const fy = (lat) => (N - lat) / dLat;
const load = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).features;

const g = new Uint8Array(W * H).fill(T.GRASS);
const park = new Uint8Array(W * H); // 1 = park/forest (no sidewalks)
const set = (x, y, v) => { if (x >= 0 && y >= 0 && x < W && y < H) g[y * W + x] = v; };
const get = (x, y) => (x < 0 || y < 0 || x >= W || y >= H ? -1 : g[y * W + x]);

const polys = (geom) => (geom.type === 'Polygon' ? [geom.coordinates] : geom.type === 'MultiPolygon' ? geom.coordinates : []);
const toTile = (ring) => ring.map((p) => [fx(p[0]), fy(p[1])]);

function fillRings(rings0, cb, sc = 1) {
  const rings = sc === 1 ? rings0 : rings0.map((r) => r.map((p) => [p[0] * sc, p[1] * sc]));
  const WW = W * sc, HH = H * sc;
  let minY = Infinity, maxY = -Infinity;
  for (const r of rings) for (const p of r) { if (p[1] < minY) minY = p[1]; if (p[1] > maxY) maxY = p[1]; }
  const y0 = Math.max(0, Math.floor(minY - 0.5)), y1 = Math.min(HH - 1, Math.ceil(maxY - 0.5));
  for (let y = y0; y <= y1; y++) {
    const cy = y + 0.5, xs = [];
    for (const r of rings) for (let i = 0, n = r.length; i < n; i++) {
      const a = r[i], b = r[(i + 1) % n];
      if ((a[1] <= cy && b[1] > cy) || (b[1] <= cy && a[1] > cy)) xs.push(a[0] + ((cy - a[1]) / (b[1] - a[1])) * (b[0] - a[0]));
    }
    xs.sort((p, q) => p - q);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const xa = Math.max(0, Math.ceil(xs[k] - 0.5)), xb = Math.min(WW - 1, Math.floor(xs[k + 1] - 0.5));
      for (let x = xa; x <= xb; x++) cb(x, y);
    }
  }
}
// Douglas-Peucker simplification (tile units) + quantise to 1/10 tile ints
function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const st = [[0, pts.length - 1]];
  while (st.length) {
    const [i, j] = st.pop(); let md = 0, mi = -1;
    const [ax, ay] = pts[i], [bx, by] = pts[j], dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
    for (let k = i + 1; k < j; k++) {
      const t = l2 ? Math.max(0, Math.min(1, ((pts[k][0] - ax) * dx + (pts[k][1] - ay) * dy) / l2)) : 0;
      const d = Math.hypot(pts[k][0] - (ax + t * dx), pts[k][1] - (ay + t * dy));
      if (d > md) { md = d; mi = k; }
    }
    if (md > tol && mi > 0) { keep[mi] = 1; st.push([i, mi], [mi, j]); }
  }
  return pts.filter((_, k) => keep[k]);
}
const flat = (pts) => { const o = []; for (const p of pts) o.push(Math.round(p[0] * 10), Math.round(p[1] * 10)); return o; };
const ringVec = (ring, tol) => flat(simplify(ring, tol));
const SUB = 4; // collision cells per tile side
const FW = W * SUB, FH = H * SUB;
const fine = new Uint8Array(FW * FH); // 1 = solid (water / building)
const vec = { lu: [], water: [], bld: [], road: [] };
function bboxOf(rings) {
  let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
  for (const r of rings) for (const p of r) { a = Math.min(a, p[0]); b = Math.min(b, p[1]); c = Math.max(c, p[0]); d = Math.max(d, p[1]); }
  return [a, b, c, d];
}
const inWin = (bb, m) => bb[2] >= -m && bb[3] >= -m && bb[0] <= W + m && bb[1] <= H + m;
const ringAreaM2 = (ring) => { // tile-space shoelace -> m^2
  let s = 0; for (let i = 0, n = ring.length; i < n; i++) { const a = ring[i], b = ring[(i + 1) % n]; s += a[0] * b[1] - b[0] * a[1]; }
  return Math.abs(s / 2) * TILE_M * TILE_M;
};

// ---- land use & parks ----
const BUILT = new Set(['commercial', 'retail', 'industrial', 'construction', 'railway', 'garages', 'education', 'institutional']);
const GREEN_LU = new Set(['grass', 'meadow', 'cemetery', 'recreation_ground', 'farmland', 'orchard', 'vineyard', 'village_green', 'allotments', 'greenfield', 'flowerbed']);
const stats = {};
const landuseFeatures = load('kelowna_parks_landuse.geojson');
const lu = landuseFeatures.filter((f) => f.geometry && polys(f.geometry).length);
function paintArea(f) {
  const p = f.properties;
  const isForest = p.landuse === 'forest' || p.natural === 'wood';
  const isPark = ['park', 'garden', 'pitch', 'playground', 'golf_course', 'nature_reserve', 'common', 'dog_park'].includes(p.leisure) || isForest || GREEN_LU.has(p.landuse);
  const built = BUILT.has(p.landuse);
  if (!isPark && !built) return;
  for (const poly of polys(f.geometry)) {
    const rings = poly.map(toTile);
    const bb = bboxOf(rings);
    if (!inWin(bb, 0)) continue;
    const big = ringAreaM2(rings[0]) > 350000;
    vec.lu.push({ k: built ? 'built' : isForest ? 'forest' : 'park', r: rings.map((r) => ringVec(r, 0.12)) });
    fillRings(rings, (x, y) => {
      if (built) { set(x, y, T.PLAZA); return; }
      park[y * W + x] = 1;
      const forest = isForest || (big && p.leisure !== 'pitch');
      if (forest) set(x, y, C.hash((x / 3) | 0, (y / 3) | 0, 11) > (isForest ? 0.42 : 0.55) ? T.TREE : T.GRASS);
      else set(x, y, C.hash(x, y, 5) > 0.93 ? T.TREE : T.GRASS);
    });
    stats[isForest ? 'forest' : built ? 'builtup' : 'park'] = (stats[isForest ? 'forest' : built ? 'builtup' : 'park'] || 0) + 1;
  }
}
// large areas first so small ones draw on top
lu.sort((a, b) => b.geometry.coordinates.length - a.geometry.coordinates.length).forEach(paintArea);

// ---- water ----
const water = new Uint8Array(W * H);
for (const f of load('kelowna_water.geojson')) {
  if (!f.geometry) continue;
  const p = f.properties;
  if (!(p.natural === 'water' || p.waterway === 'riverbank' || p.water)) continue;
  for (const poly of polys(f.geometry)) {
    const rings = poly.map(toTile);
    if (!inWin(bboxOf(rings), 0)) continue;
    fillRings(rings, (x, y) => { water[y * W + x] = 1; g[y * W + x] = T.WATER; });
    fillRings(rings, (x, y) => { fine[y * FW + x] = 1; }, SUB);
    vec.water.push(rings.map((r) => ringVec(r, 0.15)));
    stats.water = (stats.water || 0) + 1;
  }
}

// ---- buildings ----
const SKIP_B = new Set(['shed', 'garage', 'garages', 'roof', 'carport', 'hut', 'cabin', 'service', 'greenhouse', 'container', 'kiosk']);
let nb = 0;
for (const f of load('kelowna_buildings.geojson')) {
  if (!f.geometry || SKIP_B.has(f.properties.building)) continue;
  for (const poly of polys(f.geometry)) {
    const rings = poly.map(toTile);
    const bb = bboxOf(rings);
    if (!inWin(bb, 0)) continue;
    const area = ringAreaM2(rings[0]);
    if (area < 60) continue;
    nb++;
    vec.bld.push(rings.map((r) => ringVec(r, 0.08)));
    fillRings(rings, (x, y) => { fine[y * FW + x] = 1; }, SUB);
    fillRings(rings, (x, y) => { if (!water[y * W + x]) g[y * W + x] = T.BLDG; });
    const cx = Math.floor((bb[0] + bb[2]) / 2), cy = Math.floor((bb[1] + bb[3]) / 2);
    if (cx >= 0 && cy >= 0 && cx < W && cy < H && !water[cy * W + cx] && area < 400) g[cy * W + cx] = T.BLDG;
  }
}
stats.buildings = nb;

// ---- roads ----
const WIDTH = { motorway: 3, motorway_link: 2, trunk: 3, trunk_link: 2, primary: 3, primary_link: 2, secondary: 2, secondary_link: 2, tertiary: 2, residential: 2, unclassified: 2, living_street: 2 };
const roadMask = new Uint8Array(W * H);
let nr = 0;
function stamp(x, y, r, bridge) {
  for (let ty = Math.floor(y - r); ty <= Math.ceil(y + r); ty++) for (let tx = Math.floor(x - r); tx <= Math.ceil(x + r); tx++) {
    if (tx < 0 || ty < 0 || tx >= W || ty >= H) continue;
    const dx = tx + 0.5 - x, dy = ty + 0.5 - y;
    if (dx * dx + dy * dy > r * r) continue;
    const i = ty * W + tx;
    if (water[i]) { if (bridge) { g[i] = T.BRIDGE; roadMask[i] = 1; } continue; }
    g[i] = T.ROAD; roadMask[i] = 1;
  }
}
const roads = load('kelowna_roads.geojson').filter((f) => f.geometry && f.geometry.type === 'LineString' && WIDTH[f.properties.highway]);
// minor roads first, big ones on top
roads.sort((a, b) => WIDTH[a.properties.highway] - WIDTH[b.properties.highway]);
for (const f of roads) {
  const p = f.properties;
  if (p.tunnel && p.tunnel !== 'no') continue;
  const bridge = p.bridge && p.bridge !== 'no';
  const r = WIDTH[p.highway] / 2 + (WIDTH[p.highway] === 3 ? 0 : 0.05);
  const pts = f.geometry.coordinates.map((c) => [fx(c[0]), fy(c[1])]);
  if (!inWin(bboxOf([pts]), 4)) continue;
  nr++;
  const cls = WIDTH[p.highway] === 3 ? 2 : p.highway === 'residential' || p.highway === 'unclassified' || p.highway === 'living_street' ? 0 : 1;
  vec.road.push({ c: cls, b: bridge ? 1 : 0, p: flat(simplify(pts, 0.1)) });
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i], b = pts[i + 1], len = Math.hypot(b[0] - a[0], b[1] - a[1]), steps = Math.max(1, Math.ceil(len / 0.35));
    for (let s = 0; s <= steps; s++) {
      const sx = a[0] + ((b[0] - a[0]) * s) / steps, sy = a[1] + ((b[1] - a[1]) * s) / steps;
      stamp(sx, sy, r, bridge);
      if (bridge) for (let fy2 = Math.floor((sy - r) * SUB); fy2 <= Math.ceil((sy + r) * SUB); fy2++) for (let fx2 = Math.floor((sx - r) * SUB); fx2 <= Math.ceil((sx + r) * SUB); fx2++) {
        if (fx2 < 0 || fy2 < 0 || fx2 >= FW || fy2 >= FH) continue;
        const dx = (fx2 + 0.5) / SUB - sx, dy = (fy2 + 0.5) / SUB - sy;
        if (dx * dx + dy * dy <= r * r) fine[fy2 * FW + fx2] = 0;
      }
    }
  }
}
stats.roads = nr;

// ---- sidewalks next to roads (not in parks) ----
const walk = [];
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  const t = g[y * W + x];
  if ((t !== T.GRASS && t !== T.PLAZA) || park[y * W + x]) continue;
  if (get(x - 1, y) === T.ROAD || get(x + 1, y) === T.ROAD || get(x, y - 1) === T.ROAD || get(x, y + 1) === T.ROAD) walk.push(y * W + x);
}
for (const i of walk) g[i] = T.WALK;

// ---- landmarks (bounding boxes of named OSM features) ----
const LM = [
  ['City Park', /^(Kelowna )?City Park$/], ['Knox Mountain', /Knox Mountain/], ['Mission Creek Park', /Mission Creek/],
  ['Orchard Park Mall', /Orchard Park/], ['Gyro Beach', /Gyro/], ['Waterfront Park', /Waterfront Park/], ['Rotary Beach', /Rotary Beach/],
  ['Prospera Place', /Prospera Place/], ['Kelowna General Hospital', /Kelowna General Hospital/], ['Pandosy Village', /Pandosy/],
  ['Mission Creek', /^Mission Creek$/],
];
const named = [...load('kelowna_parks_landuse.geojson'), ...load('kelowna_pois.geojson'), ...load('kelowna_buildings.geojson').filter((f) => f.properties.name), ...load('kelowna_water.geojson')].filter((f) => f.geometry && f.properties.name);
const landmarks = [];
for (const [name, re] of LM) {
  let bb = null;
  for (const f of named) {
    if (!re.test(f.properties.name)) continue;
    const geoms = f.geometry.type === 'Point' ? [[[[f.geometry.coordinates[0] - 0.0004, f.geometry.coordinates[1] - 0.0003], [f.geometry.coordinates[0] + 0.0004, f.geometry.coordinates[1] + 0.0003]]]] : polys(f.geometry);
    for (const poly of geoms) {
      const b = bboxOf(poly.map(toTile));
      if (!inWin(b, -2)) continue;
      bb = bb ? [Math.min(bb[0], b[0]), Math.min(bb[1], b[1]), Math.max(bb[2], b[2]), Math.max(bb[3], b[3])] : b;
    }
  }
  if (!bb) continue;
  const x0 = Math.max(0, Math.floor(bb[0])), y0 = Math.max(0, Math.floor(bb[1])), x1 = Math.min(W, Math.ceil(bb[2])), y1 = Math.min(H, Math.ceil(bb[3]));
  if (x1 - x0 < 1 || y1 - y0 < 1) continue;
  landmarks.push({ name, x: x0, y: y0, w: Math.max(6, x1 - x0), h: Math.max(6, y1 - y0) });
}
// the lake itself
{
  let x1 = 0, y0 = H, y1 = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (water[y * W + x]) { x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  landmarks.push({ name: 'Okanagan Lake', x: 0, y: y0, w: Math.max(10, Math.floor(x1 * 0.6)), h: y1 - y0 + 1 });
}

// ---- HQ sites: nearest dry, fairly open spot to a wanted lon/lat ----
const SITES = [
  [-119.4955, 49.8870], // Downtown
  [-119.4875, 49.8705], // South Pandosy
  [-119.4945, 49.9005], // North End
  [-119.4560, 49.8800], // Orchard Park / Hwy 97
];
const hqs = SITES.map(([lon, lat]) => {
  const tx = Math.round(fx(lon)), ty = Math.round(fy(lat));
  let best = null;
  for (let r = 0; r < 40 && !best; r++) for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
    if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
    const cx = tx + dx, cy = ty + dy;
    if (cx < 6 || cy < 6 || cx > W - 6 || cy > H - 6) continue;
    let wet = 0;
    for (let y = cy - 5; y <= cy + 5; y++) for (let x = cx - 5; x <= cx + 5; x++) if (water[y * W + x]) wet++;
    if (wet === 0 && !best) best = [cx, cy];
  }
  return best;
});
hqs.forEach(([cx, cy]) => {
  for (let y = cy - 4; y < cy + 4; y++) for (let x = cx - 4; x < cx + 4; x++) {
    const inner = x >= cx - 2 && x < cx + 2 && y >= cy - 2 && y < cy + 2;
    set(x, y, inner ? T.BLDG : T.PLAZA);
    for (let sy = 0; sy < SUB; sy++) for (let sx = 0; sx < SUB; sx++) fine[(y * SUB + sy) * FW + x * SUB + sx] = inner ? 1 : 0;
  }
});

// ---- write ----
const meta = { W, H, tileMeters: TILE_M, window: { lat0: LAT0, lon0: LON0, dLat, dLon }, hqs, landmarks, tiles: Buffer.from(g).toString('base64'), sub: SUB, fine: Buffer.from(C.packBits(fine)).toString('base64'), attribution: '(c) OpenStreetMap contributors, ODbL' };
fs.writeFileSync(out, JSON.stringify(meta));
const vecOut = out.replace(/\.json$/, '-vec.json');
fs.writeFileSync(vecOut, JSON.stringify(vec));
console.log('stats', stats);
console.log('hqs', hqs, 'landmarks', landmarks.map((l) => l.name).join(', '));
console.log('wrote', out, (fs.statSync(out).size / 1024).toFixed(0) + ' KB;', vecOut, (fs.statSync(vecOut).size / 1024).toFixed(0) + ' KB');
