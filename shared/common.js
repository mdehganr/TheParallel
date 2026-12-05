// Shared between server (Node) and client (browser): constants, deterministic Kelowna map, car physics.
(function (root) {
  'use strict';
  const TILE = 32, W = 240, H = 240;
  const T = { ROAD: 0, WALK: 1, BLDG: 2, WATER: 3, BRIDGE: 4, GRASS: 5, TREE: 6, PLAZA: 7 };

  // hq = [blockX, blockY]; HQ occupies the 8x8 block starting at tile (10*bx+2, 10*by+2)
  const COMPANIES = [
    { id: 0, name: 'Orchard Corp', color: '#4caf50', hq: [10, 8], where: 'Downtown' },
    { id: 1, name: 'Lakeview Capital', color: '#42a5f5', hq: [11, 19], where: 'South Pandosy' },
    { id: 2, name: 'Summit Energy', color: '#ff9800', hq: [15, 5], where: 'Glenmore' },
    { id: 3, name: 'Bridgeway Logistics', color: '#ab47bc', hq: [1, 14], where: 'Westside' },
  ];
  const MAX_TEAM = 6;
  const CAPTURE_RADIUS = 230;

  const ROLES = {
    driver: { name: 'Driver', blurb: 'Armoured. Ramming hurts twice as much.', hp: 150, max: 270, accel: 380, brake: 620, turn: 2.6, vision: 300, ram: 2, cap: 1, r: 17, fire: 0.25, len: 38, wid: 20 },
    scout: { name: 'Scout', blurb: 'Fast and sees far. Fragile.', hp: 70, max: 350, accel: 460, brake: 640, turn: 3.1, vision: 560, ram: 1, cap: 1, r: 13, fire: 0.3, len: 28, wid: 15 },
    hacker: { name: 'Hacker', blurb: 'Captures HQs 3x faster.', hp: 100, max: 255, accel: 350, brake: 600, turn: 2.5, vision: 340, ram: 1, cap: 3, r: 16, fire: 0.35, len: 36, wid: 20 },
    medic: { name: 'Medic', blurb: 'Heals nearby teammates.', hp: 100, max: 270, accel: 380, brake: 620, turn: 2.6, vision: 340, ram: 1, cap: 1, r: 16, fire: 0.4, len: 36, wid: 20, heal: 11, healRadius: 180 },
  };

  // Rectangles in tile coords. Discovering any tile inside announces it to the team.
  const LANDMARKS = [
    { name: 'Kelowna Bridge', x: 30, y: 97, w: 46, h: 7 },
    { name: 'City Park', x: 77, y: 76, w: 14, h: 18 },
    { name: 'Knox Mountain', x: 78, y: 8, w: 47, h: 44 },
    { name: 'Orchard Park Mall', x: 135, y: 112, w: 20, h: 16 },
    { name: 'Mission Creek Park', x: 150, y: 134, w: 20, h: 16 },
    { name: 'Pandosy Village', x: 82, y: 150, w: 20, h: 16 },
    { name: 'Westside', x: 0, y: 70, w: 26, h: 100 },
    { name: 'Okanagan Lake', x: 40, y: 20, w: 25, h: 60 },
  ];

  function hash(x, y, s) {
    let h = (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul((s || 0) + 1, 1442695041)) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  }

  const westShore = (y) => 28 + 3 * Math.sin(y / 17 + 1);
  const eastShore = (y) => 74 + 5 * Math.sin(y / 22) + Math.max(0, y - 150) * 0.12;
  function hwyY(x) {
    if (x > 76) return 100 - (x - 76) * 0.12;
    if (x < 28) return 100 + (28 - x) * 0.6;
    return 100;
  }
  function level(x, y) {
    if (x < 28) return 2;
    if (x >= 76 && x < 150 && y >= 55 && y < 145) return 1;
    if (x >= 76 && x < 200 && y >= 30 && y < 190) return 2;
    return 3;
  }
  function keep(lv, i) {
    const k = (i / 10) | 0;
    return lv === 1 || (lv === 2 && k % 2 === 0) || (lv === 3 && k % 4 === 0);
  }
  const inRect = (x, y, r) => x >= r.x && y >= r.y && x < r.x + r.w && y < r.y + r.h;
  const lm = (n) => LANDMARKS.find((l) => l.name === n);

  function hqGeom(c) {
    const x0 = c.hq[0] * 10 + 2, y0 = c.hq[1] * 10 + 2;
    return { x0, y0, cx: (x0 + 4) * TILE, cy: (y0 + 4) * TILE };
  }

  let MAP = null;
  function buildMap() {
    if (MAP) return MAP;
    const g = new Uint8Array(W * H);
    const road = new Uint8Array(W * H);
    const water = new Uint8Array(W * H);
    const hwy = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x;
      water[i] = x >= westShore(y) && x < eastShore(y) ? 1 : 0;
      hwy[i] = Math.abs(y - hwyY(x)) < 1.7 ? 1 : 0;
      const lv = level(x, y);
      const rv = x % 10 < 2 && keep(lv, x), rh = y % 10 < 2 && keep(lv, y);
      road[i] = rv || rh || hwy[i] ? 1 : 0;
    }
    const isRoad = (x, y) => x >= 0 && y >= 0 && x < W && y < H && road[y * W + x] === 1 && !water[y * W + x];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (water[i]) { g[i] = hwy[i] ? T.BRIDGE : T.WATER; continue; }
      if (road[i]) { g[i] = T.ROAD; continue; }
      const near = isRoad(x - 1, y) || isRoad(x + 1, y) || isRoad(x, y - 1) || isRoad(x, y + 1);
      const lv = level(x, y);
      const lot = hash((x / 4) | 0, (y / 4) | 0, 7);
      const lx = x % 4, ly = y % 4;
      if (near) { g[i] = T.WALK; continue; }
      if (lv === 1) g[i] = lot < 0.72 && lx < 3 && ly < 3 ? T.BLDG : T.WALK;
      else if (lv === 2) g[i] = lot < 0.4 && lx < 3 && ly < 3 ? T.BLDG : T.GRASS;
      else g[i] = lot < 0.07 && lx < 3 && ly < 3 ? T.BLDG : hash(x, y, 3) > 0.93 ? T.TREE : T.GRASS;
    }
    const set = (x, y, t) => { if (x >= 0 && y >= 0 && x < W && y < H) g[y * W + x] = t; };
    // Knox Mountain: forested hill
    const knox = lm('Knox Mountain');
    for (let y = knox.y; y < knox.y + knox.h; y++) for (let x = knox.x; x < knox.x + knox.w; x++) {
      const i = y * W + x;
      if (g[i] === T.WATER || g[i] === T.BRIDGE || g[i] === T.ROAD) continue;
      g[i] = hash((x / 3) | 0, (y / 3) | 0, 11) > 0.5 ? T.TREE : T.GRASS;
    }
    // City Park
    const cp = lm('City Park');
    for (let y = cp.y; y < cp.y + cp.h; y++) for (let x = cp.x; x < cp.x + cp.w; x++) {
      const i = y * W + x;
      if (water[i]) continue;
      g[i] = hash(x, y, 5) > 0.92 ? T.TREE : T.GRASS;
    }
    // Mission Creek Park
    const mc = lm('Mission Creek Park');
    for (let y = mc.y; y < mc.y + mc.h; y++) for (let x = mc.x; x < mc.x + mc.w; x++) {
      if (g[y * W + x] === T.ROAD) continue;
      g[y * W + x] = hash(x, y, 6) > 0.9 ? T.TREE : T.GRASS;
    }
    // Orchard Park Mall: car park with one big building
    const mall = lm('Orchard Park Mall');
    for (let y = mall.y; y < mall.y + mall.h; y++) for (let x = mall.x; x < mall.x + mall.w; x++) set(x, y, T.PLAZA);
    for (let y = mall.y + 4; y < mall.y + 11; y++) for (let x = mall.x + 4; x < mall.x + 16; x++) set(x, y, T.BLDG);
    // Company HQ compounds
    for (const c of COMPANIES) {
      const q = hqGeom(c);
      for (let y = q.y0; y < q.y0 + 8; y++) for (let x = q.x0; x < q.x0 + 8; x++) {
        const inner = x >= q.x0 + 2 && x < q.x0 + 6 && y >= q.y0 + 2 && y < q.y0 + 6;
        set(x, y, inner ? T.BLDG : T.PLAZA);
      }
    }
    MAP = g;
    return g;
  }

  const solidType = (t) => t === T.BLDG || t === T.WATER || t === T.TREE;
  function tileAt(px, py) {
    const tx = Math.floor(px / TILE), ty = Math.floor(py / TILE);
    if (tx < 0 || ty < 0 || tx >= W || ty >= H) return T.BLDG;
    return buildMap()[ty * W + tx];
  }
  function hitsSolid(px, py, r) {
    const g = buildMap();
    const x0 = Math.floor((px - r) / TILE), x1 = Math.floor((px + r) / TILE);
    const y0 = Math.floor((py - r) / TILE), y1 = Math.floor((py + r) / TILE);
    for (let ty = y0; ty <= y1; ty++) for (let tx = x0; tx <= x1; tx++) {
      if (tx < 0 || ty < 0 || tx >= W || ty >= H || solidType(g[ty * W + tx])) {
        const nx = Math.max(tx * TILE, Math.min(px, tx * TILE + TILE));
        const ny = Math.max(ty * TILE, Math.min(py, ty * TILE + TILE));
        const dx = px - nx, dy = py - ny;
        if (dx * dx + dy * dy < r * r) return true;
      }
    }
    return false;
  }

  // c: {x,y,a,v}; inp: {th,st} each in [-1,1]
  function stepCar(c, inp, dt, R) {
    const surf = tileAt(c.x, c.y) === T.GRASS ? 0.55 : 1;
    const max = R.max * surf;
    if (inp.th > 0) c.v += (c.v < 0 ? R.brake : R.accel) * inp.th * dt;
    else if (inp.th < 0) c.v -= (c.v > 0 ? R.brake : R.accel * 0.6) * -inp.th * dt;
    c.v -= c.v * (inp.th ? 0.35 : 1.4) * dt;
    c.v = Math.max(-max * 0.5, Math.min(max, c.v));
    const auth = Math.max(-1, Math.min(1, c.v / 110));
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

  const API = { TILE, W, H, T, COMPANIES, ROLES, LANDMARKS, MAX_TEAM, CAPTURE_RADIUS, hash, buildMap, tileAt, hitsSolid, stepCar, hqGeom, inRect, packBits, unpackBits, solidType };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  else root.Common = API;
})(typeof self !== 'undefined' ? self : this);
