// Shared between server (Node) and client (browser): constants, deterministic Kelowna map, car physics.
(function (root) {
  'use strict';
  // Real scale: 1 tile = 15 m = 120 px  ->  8 px per metre (a 4.5 m car is ~36 px long).
  const TILE = 120, W = 360, H = 360;
  const T = { ROAD: 0, WALK: 1, BLDG: 2, WATER: 3, BRIDGE: 4, GRASS: 5, TREE: 6, PLAZA: 7 };

  // hq = [tileX, tileY] of the HQ compound centre; filled in from the map file (loadMap)
  const COMPANIES = [
    { id: 0, name: 'Orchard Corp', color: '#4caf50', hq: [0, 0], where: 'Downtown' },
    { id: 1, name: 'Lakeview Capital', color: '#42a5f5', hq: [0, 0], where: 'South Pandosy' },
    { id: 2, name: 'Summit Energy', color: '#ff9800', hq: [0, 0], where: 'North End' },
    { id: 3, name: 'Hwy 97 Logistics', color: '#ab47bc', hq: [0, 0], where: 'Orchard Park' },
  ];
  const MAX_TEAM = 6;
  const CAPTURE_RADIUS = 650;
  const ROAD_PX = [72, 104, 176]; // road width in px by class: residential 9 m, collector 13 m, arterial/highway 22 m
  const SPAWN_RADIUS = 360;

  const ROLES = {
    driver: { name: 'Driver', blurb: 'Armoured. Ramming hurts twice as much.', hp: 150, max: 380, accel: 520, brake: 860, turn: 2.6, vision: 880, ram: 2, cap: 1, r: 25, fire: 0.25, len: 38, wid: 20 },
    scout: { name: 'Scout', blurb: 'Fast and sees far. Fragile.', hp: 70, max: 490, accel: 640, brake: 900, turn: 3.1, vision: 1900, ram: 1, cap: 1, r: 19, fire: 0.3, len: 28, wid: 15 },
    hacker: { name: 'Hacker', blurb: 'Captures HQs 3x faster.', hp: 100, max: 360, accel: 490, brake: 840, turn: 2.5, vision: 1040, ram: 1, cap: 3, r: 23, fire: 0.35, len: 36, wid: 20 },
    medic: { name: 'Medic', blurb: 'Heals nearby teammates.', hp: 100, max: 380, accel: 520, brake: 860, turn: 2.6, vision: 1040, ram: 1, cap: 1, r: 23, fire: 0.4, len: 36, wid: 20, heal: 11, healRadius: 520 },
  };

  // Heavy tracked gun carrier parked at every HQ. Any teammate can board it with E (see server 'tk' message).
  // shell: slow heavy rounds with big splash (dmg = direct hit, splash* = radius / damage to players / NPCs, bldg = damage to buildings)
  const VEHICLES = {
    striker: { name: 'Striker', blurb: 'Tracked gun carrier with a heavy cannon and a missile pod.', hp: 450, max: 250, accel: 330, brake: 650, turn: 1.7, vision: 1000, ram: 3, cap: 1, r: 30, fire: 0.85, len: 44, wid: 34,
      shell: 1, dmg: 75, splash: 240, splashP: 40, splashN: 60, bldg: 90 },
  };
  const unitOf = (p) => (p.veh ? VEHICLES[p.veh] : ROLES[p.role]);

  // Rectangles in tile coords (filled from the map file). Discovering any tile inside announces it to the team.
  const LANDMARKS = [];

  function hash(x, y, s) {
    let h = (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul((s || 0) + 1, 1442695041)) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  }

  const inRect = (x, y, r) => x >= r.x && y >= r.y && x < r.x + r.w && y < r.y + r.h;

  function hqGeom(c) {
    return { x0: c.hq[0] - 4, y0: c.hq[1] - 4, cx: c.hq[0] * TILE, cy: c.hq[1] * TILE };
  }

  // Map comes from shared/kelowna.json (+ kelowna-vec.json), built from OpenStreetMap by tools/build-map.js
  let MAP = null, COL = null, DEADG = null;
  const CELL = TILE;
  function loadMap(meta, vec) {
    if (meta.W !== W || meta.H !== H) throw new Error('map size mismatch');
    MAP = typeof Buffer !== 'undefined' ? Uint8Array.from(Buffer.from(meta.tiles, 'base64')) : Uint8Array.from(atob(meta.tiles), (ch) => ch.charCodeAt(0));
    meta.hqs.forEach((h, i) => { COMPANIES[i].hq = h; });
    LANDMARKS.length = 0;
    meta.landmarks.forEach((l) => LANDMARKS.push(l));
    if (vec) COL = buildCollision(vec);
    return MAP;
  }
  function buildMap() {
    if (!MAP) throw new Error('map not loaded');
    return MAP;
  }

  // ---- exact collision against the real building / water outlines ----
  const KV = TILE / 100; // vector ints are 1/100 tile
  function toPx(rings) { return rings.map((r) => Float64Array.from(r, (v) => v * KV)); }
  function boxOf(rings) {
    let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
    for (const r of rings) for (let i = 0; i < r.length; i += 2) { if (r[i] < a) a = r[i]; if (r[i] > c) c = r[i]; if (r[i + 1] < b) b = r[i + 1]; if (r[i + 1] > d) d = r[i + 1]; }
    return [a, b, c, d];
  }
  function reg(grid, i, bb) {
    for (let cy = Math.floor(bb[1] / CELL); cy <= Math.floor(bb[3] / CELL); cy++) for (let cx = Math.floor(bb[0] / CELL); cx <= Math.floor(bb[2] / CELL); cx++) {
      const k = cy * 1000 + cx; const a = grid.get(k); if (a) a.push(i); else grid.set(k, [i]);
    }
  }
  function buildCollision(vec) {
    const col = { bld: [], bgrid: new Map(), water: [], wgrid: new Map(), bigWater: [], bridges: [], rgrid: new Map() };
    vec.bld.forEach((rings, i) => { const r = toPx(rings); const bb = boxOf(r); col.bld.push({ r, bb }); reg(col.bgrid, i, bb); });
    vec.water.forEach((rings) => {
      const r = toPx(rings), bb = boxOf(r), w = { r, bb };
      if ((bb[2] - bb[0]) * (bb[3] - bb[1]) > 4000 * CELL * CELL / 16) col.bigWater.push(w);
      else { col.water.push(w); reg(col.wgrid, col.water.length - 1, bb); }
    });
    vec.road.forEach((rd) => {
      if (!rd.b) return;
      const p = Float64Array.from(rd.p, (v) => v * KV), bb = boxOf([p]);
      col.bridges.push({ p, hw: ROAD_PX[rd.c] / 2 + 6, bb }); reg(col.rgrid, col.bridges.length - 1, bb);
    });
    return col;
  }
  function inRings(rings, x, y) {
    let inside = false;
    for (const r of rings) for (let i = 0, n = r.length, j = n - 2; i < n; j = i, i += 2) {
      const xi = r[i], yi = r[i + 1], xj = r[j], yj = r[j + 1];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  function segDist2(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
    let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0; t = t < 0 ? 0 : t > 1 ? 1 : t;
    const qx = ax + t * dx - px, qy = ay + t * dy - py;
    return qx * qx + qy * qy;
  }
  function nearRings(rings, x, y, r) {
    const r2 = r * r;
    for (const ring of rings) for (let i = 0, n = ring.length, j = n - 2; i < n; j = i, i += 2) if (segDist2(x, y, ring[j], ring[j + 1], ring[i], ring[i + 1]) < r2) return true;
    return false;
  }
  const boxHit = (bb, x, y, r) => x + r >= bb[0] && x - r <= bb[2] && y + r >= bb[1] && y - r <= bb[3];
  function onBridge(x, y) {
    const a = COL.rgrid.get(Math.floor(y / CELL) * 1000 + Math.floor(x / CELL));
    if (!a) return false;
    for (const i of a) {
      const b = COL.bridges[i], hw2 = b.hw * b.hw;
      for (let k = 2; k < b.p.length; k += 2) if (segDist2(x, y, b.p[k - 2], b.p[k - 1], b.p[k], b.p[k + 1]) < hw2) return true;
    }
    return false;
  }
  function hitsWater(x, y, r) {
    const tx = Math.floor(x / TILE), ty = Math.floor(y / TILE), g = MAP;
    let wet = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const X = tx + dx, Y = ty + dy; if (X >= 0 && Y >= 0 && X < W && Y < H && g[Y * W + X] === T.WATER) wet++; }
    if (wet === 0) {
      // quick reject only if no polygon outline is near
    }
    if (wet === 0 && !COL.water.length) return false;
    if (wet === 9) return !onBridge(x, y);
    const test = (w) => boxHit(w.bb, x, y, r) && (inRings(w.r, x, y) || nearRings(w.r, x, y, r));
    let hit = false;
    for (const w of COL.bigWater) if (test(w)) { hit = true; break; }
    if (!hit) {
      const a = COL.wgrid.get(ty * 1000 + tx);
      if (a) for (const i of a) if (test(COL.water[i])) { hit = true; break; }
    }
    return hit && !onBridge(x, y);
  }
  // trees: deterministic per TREE tile, so server and client agree
  function treesOfTile(tx, ty) {
    const n = 2 + (hash(tx, ty, 40) > 0.6 ? 1 : 0), out = [];
    for (let k = 0; k < n; k++) out.push({ x: (tx + 0.15 + 0.7 * hash(tx * 3 + k, ty, 41)) * TILE, y: (ty + 0.15 + 0.7 * hash(tx, ty * 3 + k, 42)) * TILE, r: 26 + hash(tx + k, ty, 43) * 14, trunk: 9 });
    return out;
  }

  // index of the (standing) building at / next to a point, or -1
  function buildingAt(px, py, r, dead) {
    if (!COL) return -1;
    let best = -1, bd = Infinity;
    for (let cy = Math.floor((py - r) / CELL); cy <= Math.floor((py + r) / CELL); cy++) for (let cx = Math.floor((px - r) / CELL); cx <= Math.floor((px + r) / CELL); cx++) {
      const a = COL.bgrid.get(cy * 1000 + cx); if (!a) continue;
      for (const i of a) {
        if (dead && dead.has(i)) continue;
        const b = COL.bld[i]; if (!boxHit(b.bb, px, py, r)) continue;
        if (inRings(b.r, px, py)) return i;
        if (nearRings(b.r, px, py, r)) { const d = (px - (b.bb[0] + b.bb[2]) / 2) ** 2 + (py - (b.bb[1] + b.bb[3]) / 2) ** 2; if (d < bd) { bd = d; best = i; } }
      }
    }
    return best;
  }
  function buildingsNear(px, py, r, dead) {
    const out = [];
    for (let cy = Math.floor((py - r) / CELL); cy <= Math.floor((py + r) / CELL); cy++) for (let cx = Math.floor((px - r) / CELL); cx <= Math.floor((px + r) / CELL); cx++) {
      const a = COL && COL.bgrid.get(cy * 1000 + cx); if (!a) continue;
      for (const i of a) if (!(dead && dead.has(i)) && !out.includes(i) && boxHit(COL.bld[i].bb, px, py, r)) out.push(i);
    }
    return out;
  }
  const bldBox = (i) => (COL && COL.bld[i] ? COL.bld[i].bb : null);
  const bldCount = () => (COL ? COL.bld.length : 0);
  const setDead = (set) => { DEADG = set; };

  function tileAt(px, py) {
    const tx = Math.floor(px / TILE), ty = Math.floor(py / TILE);
    if (tx < 0 || ty < 0 || tx >= W || ty >= H) return T.BLDG;
    return buildMap()[ty * W + tx];
  }
  function hitsTerrain(px, py, r, dead) {
    const D = dead || DEADG;
    const g = buildMap();
    if (px < r || py < r || px > W * TILE - r || py > H * TILE - r) return true;
    const x0 = Math.floor((px - r - 20) / TILE), x1 = Math.floor((px + r + 20) / TILE);
    const y0 = Math.floor((py - r - 20) / TILE), y1 = Math.floor((py + r + 20) / TILE);
    for (let ty = y0; ty <= y1; ty++) for (let tx = x0; tx <= x1; tx++) {
      if (tx < 0 || ty < 0 || tx >= W || ty >= H || g[ty * W + tx] !== T.TREE) continue;
      for (const t of treesOfTile(tx, ty)) { const dx = px - t.x, dy = py - t.y, rr = r + t.trunk; if (dx * dx + dy * dy < rr * rr) return true; }
    }
    if (!COL) return false;
    const cx0 = Math.floor((px - r) / CELL), cx1 = Math.floor((px + r) / CELL), cy0 = Math.floor((py - r) / CELL), cy1 = Math.floor((py + r) / CELL);
    for (let cy = cy0; cy <= cy1; cy++) for (let cx = cx0; cx <= cx1; cx++) {
      const a = COL.bgrid.get(cy * 1000 + cx);
      if (!a) continue;
      for (const i of a) { if (D && D.has(i)) continue; const b = COL.bld[i]; if (boxHit(b.bb, px, py, r) && (inRings(b.r, px, py) || nearRings(b.r, px, py, r))) return true; }
    }
    return hitsWater(px, py, r);
  }


  // ---------- infrastructure (player-built structures) ----------
  // Resources every company banks: gold (from mines), chips, compute power, money, support.
  const RES = ['gold', 'chips', 'compute', 'money', 'support'];
  const RES_NAME = { gold: 'Gold', chips: 'Chips', compute: 'Compute Power', money: 'Money', support: 'Support' };
  // w x h in px, centred on (x, y) and rotated by a. shots: bullets are stopped (and damage it). hp 0 = indestructible.
  const SDEFS = {
    wall: { name: 'Wall', w: 120, h: 26, hp: 320, cost: { money: 40 }, shots: true, blurb: 'Solid barrier. Stops cars, people and bullets.' },
    moat: { name: 'Moat', w: 120, h: 72, hp: 0, cost: { money: 60, support: 5 }, shots: false, blurb: 'Water trench. Nothing crosses it, but bullets fly over.' },
    armed: { name: 'Armed wall', w: 120, h: 30, hp: 380, cost: { money: 80, gold: 25, chips: 15, compute: 20 }, shots: true, range: 760, dmg: 12, rate: 0.5, blurb: 'A wall with an automatic gun that shoots enemy players.' },
    mine: { name: 'Mine', w: 92, h: 92, hp: 220, cost: { money: 100, chips: 5 }, shots: true, gold: 2.5, max: 6, blurb: 'Produces gold for your company (2.5/s).' },
  };
  const SORDER = ['wall', 'moat', 'armed', 'mine'];
  const BUILD_RADIUS = 1900, MAX_STRUCTS = 60;
  let SLIST = [];
  const setStructs = (l) => { SLIST = l; };
  function rectCircle(s, x, y, r) {
    const D = SDEFS[s.k], dx = x - s.x, dy = y - s.y, c = Math.cos(s.a), sn = Math.sin(s.a);
    const lx = dx * c + dy * sn, ly = -dx * sn + dy * c, hx = D.w / 2, hy = D.h / 2;
    const qx = Math.max(-hx, Math.min(hx, lx)) - lx, qy = Math.max(-hy, Math.min(hy, ly)) - ly;
    return qx * qx + qy * qy < r * r;
  }
  // first structure touching the circle. shotCo given = a bullet of that company: passes own structures and moats.
  function structHit(list, x, y, r, shotCo) {
    for (const s of list) {
      const D = SDEFS[s.k];
      if (shotCo !== undefined && (!D.shots || s.co === shotCo)) continue;
      const rr = Math.hypot(D.w, D.h) / 2 + r;
      if ((x - s.x) ** 2 + (y - s.y) ** 2 > rr * rr) continue;
      if (rectCircle(s, x, y, r)) return s;
    }
    return null;
  }
  function hitsSolid(px, py, r, dead, shotCo) {
    if (shotCo === undefined && SLIST.length && structHit(SLIST, px, py, r)) return true;
    return hitsTerrain(px, py, r, dead);
  }
  function corners(k, x, y, a, shrink) {
    const D = SDEFS[k], hx = D.w / 2 - shrink, hy = D.h / 2 - shrink, c = Math.cos(a), s = Math.sin(a);
    return [[-hx, -hy], [hx, -hy], [hx, hy], [-hx, hy]].map(([u, v]) => [x + u * c - v * s, y + u * s + v * c]);
  }
  function satOverlap(A, B) {
    for (const P of [A, B]) for (let i = 0; i < 4; i++) {
      const p = P[i], q = P[(i + 1) % 4], nx = p[1] - q[1], ny = q[0] - p[0];
      let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
      for (const v of A) { const d = v[0] * nx + v[1] * ny; if (d < a0) a0 = d; if (d > a1) a1 = d; }
      for (const v of B) { const d = v[0] * nx + v[1] * ny; if (d < b0) b0 = d; if (d > b1) b1 = d; }
      if (a1 <= b0 || b1 <= a0) return false;
    }
    return true;
  }
  // '' when a structure can be built here, else the reason. env: { list, hqs: [{x, y}] of HQs the builder owns, dead }
  function canPlace(k, x, y, a, co, env) {
    const D = SDEFS[k];
    if (!D) return 'Unknown structure';
    if (!env.hqs.some((h) => (h.x - x) ** 2 + (h.y - y) ** 2 < BUILD_RADIUS * BUILD_RADIUS)) return 'Too far from your HQ';
    let mine = 0, own = 0;
    for (const s of env.list) if (s.co === co) { own++; if (s.k === k) mine++; }
    if (own >= MAX_STRUCTS) return 'Structure limit reached';
    if (D.max && mine >= D.max) return `${D.name} limit reached (${D.max})`;
    const n = Math.ceil(D.w / 30), rad = Math.min(D.w, D.h) / 2 * 0.8, c = Math.cos(a), sn = Math.sin(a);
    for (let i = 0; i <= n; i++) {
      const t = (i / n - 0.5) * (D.w - rad), px = x + c * t, py = y + sn * t;
      if (hitsTerrain(px, py, rad, env.dead)) return 'Blocked by buildings or water';
    }
    const A = corners(k, x, y, a, 2);
    for (const s of env.list) {
      const E = SDEFS[s.k], rr = (Math.hypot(D.w, D.h) + Math.hypot(E.w, E.h)) / 2;
      if ((s.x - x) ** 2 + (s.y - y) ** 2 > rr * rr) continue;
      if (satOverlap(A, corners(s.k, s.x, s.y, s.a, 2))) return 'Blocked by another structure';
    }
    return '';
  }

  // c: {x,y,a,v}; inp: {th,st} each in [-1,1]
  function stepCar(c, inp, dt, R) {
    const surf = tileAt(c.x, c.y) === T.GRASS ? 0.55 : 1;
    const max = R.max * surf;
    if (inp.th > 0) c.v += (c.v < 0 ? R.brake : R.accel) * inp.th * dt;
    else if (inp.th < 0) c.v -= (c.v > 0 ? R.brake : R.accel * 0.6) * -inp.th * dt;
    c.v -= c.v * (inp.th ? 0.35 : 1.4) * dt;
    c.v = Math.max(-max * 0.5, Math.min(max, c.v));
    const auth = Math.max(-1, Math.min(1, c.v / 150));
    c.a += inp.st * R.turn * auth * dt;
    const nx = c.x + Math.cos(c.a) * c.v * dt, ny = c.y + Math.sin(c.a) * c.v * dt;
    if (!hitsSolid(nx, ny, R.r)) { c.x = nx; c.y = ny; }
    else if (!hitsSolid(nx, c.y, R.r)) { c.x = nx; c.v *= 0.8; }
    else if (!hitsSolid(c.x, ny, R.r)) { c.y = ny; c.v *= 0.8; }
    else c.v *= -0.25;
  }

  function packBits(arr) {
    const out = new Uint8Array(Math.ceil(arr.length / 8));
    for (let i = 0; i < arr.length; i++) if (arr[i]) out[i >> 3] |= 1 << (i & 7);
    return out;
  }
  function unpackBits(bytes, n) {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = (bytes[i >> 3] >> (i & 7)) & 1;
    return out;
  }

  const SCALE = 1.45; // cars are drawn this much bigger than their base len/wid
  const FOOT = { r: 7, max: 135, vis: 0.7 };
  const API = { SCALE, FOOT, TILE, W, H, T, COMPANIES, ROLES, VEHICLES, unitOf, LANDMARKS, MAX_TEAM, CAPTURE_RADIUS, ROAD_PX, SPAWN_RADIUS, treesOfTile, buildingAt, buildingsNear, bldBox, bldCount, setDead, hash, loadMap, buildMap, tileAt, hitsSolid, hitsTerrain, RES, RES_NAME, SDEFS, SORDER, BUILD_RADIUS, MAX_STRUCTS, setStructs, structHit, rectCircle, canPlace, stepCar, hqGeom, inRect, packBits, unpackBits };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  else root.Common = API;
})(typeof self !== 'undefined' ? self : this);
