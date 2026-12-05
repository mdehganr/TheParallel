// Shared between server (Node) and client (browser): constants, deterministic Kelowna map, car physics.
(function (root) {
  'use strict';
  const TILE = 32, W = 360, H = 360;
  const T = { ROAD: 0, WALK: 1, BLDG: 2, WATER: 3, BRIDGE: 4, GRASS: 5, TREE: 6, PLAZA: 7 };

  // hq = [tileX, tileY] of the HQ compound centre; filled in from the map file (loadMap)
  const COMPANIES = [
    { id: 0, name: 'Orchard Corp', color: '#4caf50', hq: [0, 0], where: 'Downtown' },
    { id: 1, name: 'Lakeview Capital', color: '#42a5f5', hq: [0, 0], where: 'South Pandosy' },
    { id: 2, name: 'Summit Energy', color: '#ff9800', hq: [0, 0], where: 'North End' },
    { id: 3, name: 'Hwy 97 Logistics', color: '#ab47bc', hq: [0, 0], where: 'Orchard Park' },
  ];
  const MAX_TEAM = 6;
  const CAPTURE_RADIUS = 230;

  const ROLES = {
    driver: { name: 'Driver', blurb: 'Armoured. Ramming hurts twice as much.', hp: 150, max: 270, accel: 380, brake: 620, turn: 2.6, vision: 300, ram: 2, cap: 1, r: 17, fire: 0.25, len: 38, wid: 20 },
    scout: { name: 'Scout', blurb: 'Fast and sees far. Fragile.', hp: 70, max: 350, accel: 460, brake: 640, turn: 3.1, vision: 560, ram: 1, cap: 1, r: 13, fire: 0.3, len: 28, wid: 15 },
    hacker: { name: 'Hacker', blurb: 'Captures HQs 3x faster.', hp: 100, max: 255, accel: 350, brake: 600, turn: 2.5, vision: 340, ram: 1, cap: 3, r: 16, fire: 0.35, len: 36, wid: 20 },
    medic: { name: 'Medic', blurb: 'Heals nearby teammates.', hp: 100, max: 270, accel: 380, brake: 620, turn: 2.6, vision: 340, ram: 1, cap: 1, r: 16, fire: 0.4, len: 36, wid: 20, heal: 11, healRadius: 180 },
  };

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

  // Map comes from shared/kelowna.json, built from OpenStreetMap by tools/build-map.js
  let MAP = null, FINE = null, SUB = 1;
  function unpack(b64) {
    const bytes = typeof Buffer !== 'undefined' ? Uint8Array.from(Buffer.from(b64, 'base64')) : Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
    return unpackBits(bytes, W * SUB * H * SUB);
  }
  function loadMap(meta) {
    if (meta.W !== W || meta.H !== H) throw new Error('map size mismatch');
    const bin = typeof Buffer !== 'undefined' ? Uint8Array.from(Buffer.from(meta.tiles, 'base64')) : Uint8Array.from(atob(meta.tiles), (ch) => ch.charCodeAt(0));
    MAP = bin;
    SUB = meta.sub || 1;
    FINE = meta.fine ? unpack(meta.fine) : null;
    meta.hqs.forEach((h, i) => { COMPANIES[i].hq = h; });
    LANDMARKS.length = 0;
    meta.landmarks.forEach((l) => LANDMARKS.push(l));
    return MAP;
  }
  function buildMap() {
    if (!MAP) throw new Error('map not loaded');
    return MAP;
  }

  const solidType = (t) => t === T.BLDG || t === T.WATER || t === T.TREE;
  function tileAt(px, py) {
    const tx = Math.floor(px / TILE), ty = Math.floor(py / TILE);
    if (tx < 0 || ty < 0 || tx >= W || ty >= H) return T.BLDG;
    return buildMap()[ty * W + tx];
  }
  // Solid = trees (per tile) and water/buildings (fine grid, 1/SUB tile cells), or off the map
  function hitsSolid(px, py, r) {
    const g = buildMap();
    const x0 = Math.floor((px - r) / TILE), x1 = Math.floor((px + r) / TILE);
    const y0 = Math.floor((py - r) / TILE), y1 = Math.floor((py + r) / TILE);
    for (let ty = y0; ty <= y1; ty++) for (let tx = x0; tx <= x1; tx++) {
      const oob = tx < 0 || ty < 0 || tx >= W || ty >= H;
      if (oob || g[ty * W + tx] === T.TREE || (!FINE && solidType(g[ty * W + tx]))) {
        const nx = Math.max(tx * TILE, Math.min(px, tx * TILE + TILE));
        const ny = Math.max(ty * TILE, Math.min(py, ty * TILE + TILE));
        const dx = px - nx, dy = py - ny;
        if (dx * dx + dy * dy < r * r) return true;
      }
    }
    if (FINE) {
      const cs = TILE / SUB, FW = W * SUB, FH = H * SUB;
      const fx0 = Math.max(0, Math.floor((px - r) / cs)), fx1 = Math.min(FW - 1, Math.floor((px + r) / cs));
      const fy0 = Math.max(0, Math.floor((py - r) / cs)), fy1 = Math.min(FH - 1, Math.floor((py + r) / cs));
      for (let fy = fy0; fy <= fy1; fy++) for (let fx = fx0; fx <= fx1; fx++) {
        if (!FINE[fy * FW + fx]) continue;
        const nx = Math.max(fx * cs, Math.min(px, fx * cs + cs)), ny = Math.max(fy * cs, Math.min(py, fy * cs + cs));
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

  const API = { TILE, W, H, T, COMPANIES, ROLES, LANDMARKS, MAX_TEAM, CAPTURE_RADIUS, hash, loadMap, buildMap, tileAt, hitsSolid, stepCar, hqGeom, inRect, packBits, unpackBits, solidType };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  else root.Common = API;
})(typeof self !== 'undefined' ? self : this);
