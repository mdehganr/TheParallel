'use strict';
// Civilian traffic and pedestrians, police response, wanted levels.
const C = require('../shared/common.js');

const CELL = 500;
const TYPE = { CAR: 0, PED: 1, COP: 2 };
const NPC_R = [26, 7, 26];
let ROADS = [], GRID = new Map();

function init(vec) {
  const K = C.TILE / 100;
  ROADS = [];
  for (const r of vec.road) {
    const p = r.p.map((v) => v * K), cum = [0];
    for (let i = 2; i < p.length; i += 2) cum.push(cum[cum.length - 1] + Math.hypot(p[i] - p[i - 2], p[i + 1] - p[i - 1]));
    if (cum[cum.length - 1] < 200 || p.length / 2 > 999) continue;
    ROADS.push({ p, cum, len: cum[cum.length - 1], c: r.c, b: r.b });
  }
  GRID = new Map();
  ROADS.forEach((r, ri) => {
    for (let s = 0; s < r.p.length / 2 - 1; s++) {
      const x0 = Math.min(r.p[s * 2], r.p[s * 2 + 2]), x1 = Math.max(r.p[s * 2], r.p[s * 2 + 2]);
      const y0 = Math.min(r.p[s * 2 + 1], r.p[s * 2 + 3]), y1 = Math.max(r.p[s * 2 + 1], r.p[s * 2 + 3]);
      for (let cy = Math.floor(y0 / CELL); cy <= Math.floor(y1 / CELL); cy++) for (let cx = Math.floor(x0 / CELL); cx <= Math.floor(x1 / CELL); cx++) {
        const k = cy * 1000 + cx, a = GRID.get(k); if (a) a.push(ri * 1000 + s); else GRID.set(k, [ri * 1000 + s]);
      }
    }
  });
}

function nearestRoad(x, y, maxD) {
  let best = null, bd = maxD * maxD;
  for (let cy = Math.floor((y - maxD) / CELL); cy <= Math.floor((y + maxD) / CELL); cy++) for (let cx = Math.floor((x - maxD) / CELL); cx <= Math.floor((x + maxD) / CELL); cx++) {
    const a = GRID.get(cy * 1000 + cx); if (!a) continue;
    for (const code of a) {
      const ri = Math.floor(code / 1000), s = code % 1000, r = ROADS[ri];
      const ax = r.p[s * 2], ay = r.p[s * 2 + 1], bx = r.p[s * 2 + 2], by = r.p[s * 2 + 3], dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
      const t = l2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0;
      const qx = ax + t * dx - x, qy = ay + t * dy - y, d = qx * qx + qy * qy;
      if (d < bd) { bd = d; best = { ri, dist: r.cum[s] + t * Math.sqrt(l2) }; }
    }
  }
  return best;
}

function pointOn(r, d) {
  d = Math.max(0, Math.min(r.len - 0.01, d));
  let lo = 0, hi = r.cum.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (r.cum[mid] <= d) lo = mid; else hi = mid; }
  const sl = r.cum[lo + 1] - r.cum[lo] || 1, t = (d - r.cum[lo]) / sl;
  const ax = r.p[lo * 2], ay = r.p[lo * 2 + 1], bx = r.p[lo * 2 + 2], by = r.p[lo * 2 + 3];
  return { x: ax + (bx - ax) * t, y: ay + (by - ay) * t, a: Math.atan2(by - ay, bx - ax) };
}

const angDiff = (a, b) => Math.atan2(Math.sin(a - b), Math.cos(a - b));
const stars = (p) => (p.heat > 0 ? Math.min(4, Math.ceil(p.heat / 25)) : 0);

function place(n) {
  const r = ROADS[n.ri], q = pointOn(r, n.dist);
  const h = n.dir > 0 ? q.a : q.a + Math.PI, rx = -Math.sin(h), ry = Math.cos(h);
  n.a = h; n.x = q.x + rx * n.lat; n.y = q.y + ry * n.lat;
}

function spawnCivil(room, type, x, y) {
  const nr = nearestRoad(x, y, 450); if (!nr) return;
  const r = ROADS[nr.ri];
  const n = { id: room.nextNpc++, type, hp: type === TYPE.PED ? 10 : 45, ri: nr.ri, dist: nr.dist, dir: Math.random() < 0.5 ? 1 : -1, cd: 0, flee: 0, v: 0, variant: Math.floor(Math.random() * 8) };
  if (type === TYPE.CAR) { n.speed = 80 + Math.random() * 70; n.lat = C.ROAD_PX[r.c] * 0.22; }
  else { n.speed = 18 + Math.random() * 10; n.lat = (Math.random() < 0.5 ? 1 : -1) * (C.ROAD_PX[r.c] / 2 + 26); }
  place(n);
  for (const p of room.players.values()) if ((p.x - n.x) ** 2 + (p.y - n.y) ** 2 < 850 * 850) return;
  if (C.hitsSolid(n.x, n.y, NPC_R[type], room.destroyed) && type === TYPE.CAR) return;
  room.npcs.push(n);
}

function spawnCop(room, p) {
  const ang = Math.random() * 6.28, d = 1000 + Math.random() * 500;
  const nr = nearestRoad(p.x + Math.cos(ang) * d, p.y + Math.sin(ang) * d, 600); if (!nr) return false;
  const r = ROADS[nr.ri], q = pointOn(r, nr.dist);
  for (const pl of room.players.values()) if ((pl.x - q.x) ** 2 + (pl.y - q.y) ** 2 < 650 * 650) return false;
  room.npcs.push({ id: room.nextNpc++, type: TYPE.COP, hp: 60, x: q.x, y: q.y, a: q.a, v: 0, target: p.id, fireCd: 1, cd: 0, blocked: 0, backT: 0, leave: false, leaveT: 0, variant: 0 });
  return true;
}

function crime(room, p, amt) {
  if (!p) return;
  if (p.heat <= 0) {
    room.send(p, { t: 'ev', m: 'WANTED! The police are coming for you!', k: 'bad' });
    room.feed(p.co, `${p.name} is wanted by the police!`, 'bad');
  }
  p.heat = Math.min(100, p.heat + amt); p.lastCrime = Date.now();
}

function panic(room, x, y) {
  for (const n of room.npcs) if (n.type !== TYPE.COP && (n.x - x) ** 2 + (n.y - y) ** 2 < 800 * 800) n.flee = 7;
}

// damage an NPC; shooter is the player responsible (or null)
function hitNpc(room, n, dmg, shooter) {
  if (n.dead) return;
  n.hp -= dmg;
  const kill = n.hp <= 0;
  if (shooter) {
    if (n.type === TYPE.PED) crime(room, shooter, kill ? 35 : 15);
    else if (n.type === TYPE.CAR) crime(room, shooter, kill ? 32 : 10);
    else crime(room, shooter, kill ? 42 : 20);
  }
  panic(room, n.x, n.y);
  if (kill) {
    n.dead = true;
    if (shooter && n.type !== TYPE.COP && room.res && room.res[shooter.co]) room.res[shooter.co].support = Math.max(0, room.res[shooter.co].support - 2); // hurting civilians costs public support
    room.fx.push([Math.round(n.x), Math.round(n.y), n.type === TYPE.PED ? 3 : 1]);
    if (n.type === TYPE.COP && shooter) room.feed(shooter.co, `${shooter.name} took down a police car!`, 'big');
  }
}

function copTick(room, n, dt) {
  const T = room.players.get(n.target);
  if (!n.leave && (!T || !T.alive || T.heat <= 0)) { n.leave = true; n.leaveT = 0; }
  if (n.leave) n.leaveT += dt;
  const R = 16;
  let want = n.leave ? n.a : Math.atan2(T.y - n.y, T.x - n.x);
  const probe = (ang, dist) => C.hitsSolid(n.x + Math.cos(ang) * dist, n.y + Math.sin(ang) * dist, R, room.destroyed);
  if (probe(want, 120)) for (const off of [0.5, -0.5, 1.0, -1.0, 1.6, -1.6]) if (!probe(want + off, 120)) { want += off; break; }
  let tv = n.leave ? 200 : 330;
  if (n.backT > 0) { n.backT -= dt; tv = -110; want = n.a + n.turnSign * 1.2; }
  const diff = angDiff(want, n.a);
  if (n.backT > 0) n.a += n.turnSign * -1.8 * dt;
  else n.a += Math.max(-3 * dt, Math.min(3 * dt, diff));
  if (n.backT <= 0 && Math.abs(diff) > 1) tv *= Math.max(0.3, Math.cos(diff));
  n.v += (tv - n.v) * Math.min(1, dt * 2.5);
  const nx = n.x + Math.cos(n.a) * n.v * dt, ny = n.y + Math.sin(n.a) * n.v * dt;
  if (!C.hitsSolid(nx, ny, R, room.destroyed)) { n.x = nx; n.y = ny; n.blocked = Math.max(0, n.blocked - dt); }
  else if (!C.hitsSolid(nx, n.y, R, room.destroyed)) { n.x = nx; n.v *= 0.6; }
  else if (!C.hitsSolid(n.x, ny, R, room.destroyed)) { n.y = ny; n.v *= 0.6; }
  else { n.v *= 0.2; n.blocked += dt; if (n.blocked > 0.5 && n.backT <= 0) { n.backT = 0.9; n.turnSign = Math.random() < 0.5 ? 1 : -1; n.blocked = 0; } }
  n.cd -= dt; n.fireCd -= dt;
  if (n.leave || !T) return;
  const dx = T.x - n.x, dy = T.y - n.y, d = Math.hypot(dx, dy);
  if (d < 40 && n.cd <= 0) { n.cd = 0.8; T.hp -= 8; hitNpc(room, n, 4, null); if (T.hp <= 0 && T.alive) room.kill(T, 'Police', 4); }
  if (d < 780 && n.fireCd <= 0) {
    let clear = true;
    for (let k = 1; k <= 6; k++) if (C.hitsSolid(n.x + (dx * k) / 7, n.y + (dy * k) / 7, 3, room.destroyed)) { clear = false; break; }
    if (clear) {
      const a = Math.atan2(dy, dx) + (Math.random() - 0.5) * 0.22;
      room.bullets.push({ x: n.x + Math.cos(a) * 24, y: n.y + Math.sin(a) * 24, vx: Math.cos(a) * 950, vy: Math.sin(a) * 950, co: 4, owner: -n.id, name: 'Police', life: 1.0, id: (room.bid = (room.bid || 0) + 1) });
      n.fireCd = 0.5 + Math.random() * 0.3;
    }
  }
}

function tick(room, dt, players) {
  const now = Date.now();
  // wanted level: decay once the player lies low
  for (const p of players) {
    if (p.heat > 0 && now - p.lastCrime > 12000) { p.heat -= 4 * dt; if (p.heat <= 0) { p.heat = 0; room.send(p, { t: 'ev', m: 'You lost the police.', k: 'good' }); } }
  }
  // spawn / despawn civilians around players, cops for wanted players
  room.npcT -= dt;
  if (room.npcT <= 0) {
    room.npcT = 0.45;
    for (const p of players) {
      if (!p.alive) continue;
      let cars = 0, peds = 0, cops = 0;
      for (const n of room.npcs) {
        if ((n.x - p.x) ** 2 + (n.y - p.y) ** 2 > 2600 * 2600) continue;
        if (n.type === TYPE.CAR) cars++; else if (n.type === TYPE.PED) peds++; else if (n.target === p.id && !n.leave) cops++;
      }
      const a = Math.random() * 6.28, d = 1000 + Math.random() * 1100;
      if (cars < 10) spawnCivil(room, TYPE.CAR, p.x + Math.cos(a) * d, p.y + Math.sin(a) * d);
      if (peds < 14) spawnCivil(room, TYPE.PED, p.x + Math.cos(a + 1) * (d * 0.7), p.y + Math.sin(a + 1) * (d * 0.7));
      const want = [0, 1, 2, 3, 5][stars(p)];
      if (cops < want && room.npcs.filter((n) => n.type === TYPE.COP).length < 14) spawnCop(room, p);
    }
  }
  for (const n of room.npcs) {
    if (n.dead) continue;
    if (n.type === TYPE.COP) { copTick(room, n, dt); continue; }
    const sp = n.speed * (n.flee > 0 ? (n.type === TYPE.PED ? 4 : 1.6) : 1);
    n.flee = Math.max(0, n.flee - dt);
    n.dist += n.dir * sp * dt;
    if (n.dist < 0 || n.dist > ROADS[n.ri].len) { n.dead = true; n.quiet = true; continue; }
    place(n); n.v = sp;
  }
  // players run into NPCs
  for (const p of players) {
    if (!p.alive || (!p.foot && Math.abs(p.v) < 70)) continue;
    const R = C.unitOf(p), pr = p.foot ? C.FOOT.r : R.r;
    for (const n of room.npcs) {
      if (n.dead || n.type === TYPE.COP) continue;
      if (p.foot && (n.type !== TYPE.CAR || n.v < 60)) continue;
      const rr = pr + NPC_R[n.type];
      if ((n.x - p.x) ** 2 + (n.y - p.y) ** 2 > rr * rr || n.cd > 0) continue;
      n.cd = 0.6;
      if (n.type === TYPE.PED) hitNpc(room, n, 50, p);
      else if (p.foot) { p.hp -= n.v * 0.25; if (p.hp <= 0) room.kill(p, 'traffic', 4); }
      else { hitNpc(room, n, Math.abs(p.v) * 0.22, p); p.hp -= Math.abs(p.v) * 0.03; if (p.hp <= 0) room.kill(p, 'traffic', 4); }
    }
  }
  for (const n of room.npcs) n.cd = Math.max(0, n.cd - dt);
  // remove dead / far NPCs
  room.npcs = room.npcs.filter((n) => {
    if (n.dead) return false;
    if (n.type === TYPE.COP && n.leave && n.leaveT > 9) return false;
    let near = false;
    for (const p of players) if ((n.x - p.x) ** 2 + (n.y - p.y) ** 2 < 3400 * 3400) { near = true; break; }
    return near;
  });
}

module.exports = { init, tick, hitNpc, crime, panic, stars, TYPE, NPC_R };
