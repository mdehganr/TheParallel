'use strict';
const http = require('http');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const C = require('../shared/common.js');
const NPC = require('./npc.js');

const PORT = process.env.PORT || 3000;
const ROOT = path.join(__dirname, '..');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.json': 'application/json' };
const TICK = 1 / 30;
const RESPAWN = 6, END_DELAY = 12, CAP_RATE = 3;

C.loadMap(JSON.parse(fs.readFileSync(path.join(ROOT, 'shared', 'kelowna.json'), 'utf8')), JSON.parse(fs.readFileSync(path.join(ROOT, 'shared', 'kelowna-vec.json'), 'utf8')));
NPC.init(JSON.parse(fs.readFileSync(path.join(ROOT, 'shared', 'kelowna-vec.json'), 'utf8')));

const prad = (p) => (p.foot ? C.FOOT.r : C.unitOf(p).r);
const pvis = (p) => C.unitOf(p).vision * (p.foot ? C.FOOT.vis : 1);
const STRIKER = C.VEHICLES.striker, TANK_RESPAWN = 30, BOARD_RANGE = 320;
const BIG = { r: STRIKER.splash, pd: STRIKER.splashP, nd: STRIKER.splashN };
// company economy: per second, per owned HQ / per living player / per mine (gold)
const INCOME = { money: 3, chips: 0.4, compute: 1, supportHq: 0.08, supportPl: 0.05 };
const KILL_MONEY = 30, STRUCT_KILL_MONEY = 10, CAPTURE_SUPPORT = 20, DEMO_RANGE = 450;

// parking spot for a base Striker: just inside the HQ compound, facing outwards, on free ground
function parkSpot(h) {
  for (let k = 0; k < 30; k++) {
    const ang = Math.PI * 0.25 + (k % 2 ? 1 : -1) * Math.ceil(k / 2) * 0.28;
    const x = h.x + Math.cos(ang) * 410, y = h.y + Math.sin(ang) * 410;
    if (!C.hitsSolid(x, y, STRIKER.r + 8)) return { x, y, a: ang };
  }
  return { x: h.x + 410, y: h.y, a: 0 };
}
class Room {
  constructor(name) {
    this.name = name;
    this.players = new Map();
    this.nextId = 1;
    this.snapT = 0;
    this.pairCd = new Map();
    this.hqBld = C.COMPANIES.map((c, i) => C.bldCount() - 4 + i);
    this.fx = [];
    this.reset();
  }

  reset() {
    this.hqs = C.COMPANIES.map((c) => { const g = C.hqGeom(c); return { i: c.id, owner: c.id, prog: 0, by: -1, x: g.cx, y: g.cy }; });
    this.teams = C.COMPANIES.map(() => ({ explored: new Uint8Array(C.W * C.H), found: new Set(), fresh: [] }));
    this.tanks = this.hqs.map((h) => { const s = parkSpot(h); return { id: h.i + 1, home: h.i, co: h.owner, x: s.x, y: s.y, a: s.a, hp: STRIKER.hp, driver: 0, dead: false, respawn: 0 }; });
    this.bullets = [];
    this.npcs = []; this.nextNpc = 1; this.npcT = 0;
    this.destroyed = new Set(); this.bhp = new Map(); this.bmax = new Map();
    this.fx = [];
    this.structs = []; this.sid = 1;
    this.res = C.COMPANIES.map(() => ({ gold: 0, chips: 0, compute: 0, money: 0, support: 0 }));
    this.toAll({ t: 'bxs', l: [] });
    this.toAll({ t: 'bl', l: [] });
    this.ended = null;
    this.endTimer = 0;
    for (const p of this.players.values()) { p.co = p.baseCo; this.spawn(p, true); this.sendFull(p); }
  }

  teamCount(co) { let n = 0; for (const p of this.players.values()) if (p.co === co) n++; return n; }
  ownsHq(co) { return this.hqs.some((h) => h.owner === co); }

  lobby() {
    return C.COMPANIES.map((c) => ({ id: c.id, count: this.teamCount(c.id), hqs: this.hqs.filter((h) => h.owner === c.id).length }));
  }

  send(p, m) { if (p.ws.readyState === 1) p.ws.send(JSON.stringify(m)); }
  toTeam(co, m) { for (const p of this.players.values()) if (p.co === co) this.send(p, m); }
  toAll(m) { for (const p of this.players.values()) this.send(p, m); }
  feed(co, text, kind) { const m = { t: 'ev', m: text, k: kind || 'info' }; if (co === null) this.toAll(m); else this.toTeam(co, m); }

  sendFull(p) {
    this.send(p, { t: 'full', b: Buffer.from(C.packBits(this.teams[p.co].explored)).toString('base64') });
  }

  spawn(p, silent) {
    const mine = this.hqs.filter((h) => h.owner === p.co);
    const h = mine[Math.floor(Math.random() * mine.length)] || this.hqs[0];
    const R = C.ROLES[p.role];
    let ang = 0;
    for (let tries = 0; tries < 24; tries++) {
      ang = Math.random() * Math.PI * 2;
      const sx = h.x + Math.cos(ang) * C.SPAWN_RADIUS, sy = h.y + Math.sin(ang) * C.SPAWN_RADIUS;
      if (!C.hitsSolid(sx, sy, R.r + 3) && !this.tanks.some((t) => !t.dead && (t.x - sx) ** 2 + (t.y - sy) ** 2 < 110 * 110)) break;
    }
    p.x = h.x + Math.cos(ang) * C.SPAWN_RADIUS; p.y = h.y + Math.sin(ang) * C.SPAWN_RADIUS; p.a = ang; p.v = 0;
    p.foot = false; p.car = null; p.veh = null; p.tank = 0; p.ep = (p.ep | 0) + 1; p.hp = R.hp; p.alive = true; p.cd = 0; p.fire = false; p.heat = 0; p.lastCrime = 0;
    this.send(p, { t: 'spawn', x: p.x, y: p.y, a: p.a, co: p.co, ep: p.ep });
  }

  add(ws, msg) {
    const co = msg.co | 0;
    if (!C.COMPANIES[co] || !C.ROLES[msg.role]) return { err: 'Bad company or role.' };
    if (!this.ownsHq(co)) return { err: 'That company has been captured. Pick another.' };
    if (this.teamCount(co) >= C.MAX_TEAM) return { err: 'That team is full.' };
    const p = { id: this.nextId++, ws, name: String(msg.name || 'Player').replace(/[^\w \-.]/g, '').slice(0, 14) || 'Player', co, baseCo: co, role: msg.role, respawn: 0, veh: null, tank: 0, ep: 0, carHp: 0 };
    this.players.set(p.id, p);
    this.send(p, { t: 'hi', id: p.id, co: p.co, role: p.role, room: this.name, W: C.W, H: C.H });
    this.send(p, { t: 'bxs', l: [...this.destroyed] });
    this.send(p, this.blMsg());
    this.spawn(p);
    this.sendFull(p);
    this.feed(p.co, `${p.name} joined as ${C.ROLES[p.role].name}`, 'team');
    return {};
  }

  remove(p) {
    if (p.tank) this.leaveTank(p);
    this.players.delete(p.id);
    this.feed(p.co, `${p.name} left`, 'team');
  }

  visibleTo(co, x, y) {
    for (const q of this.players.values()) {
      if (q.co !== co || !q.alive) continue;
      const v = pvis(q);
      const dx = q.x - x, dy = q.y - y;
      if (dx * dx + dy * dy < v * v) return true;
    }
    return false;
  }

  kill(victim, killerName, killerCo) {
    if (victim.tank) { const t = this.tanks.find((x) => x.id === victim.tank); victim.tank = 0; victim.veh = null; if (t) this.destroyTank(t); }
    if (killerCo >= 0 && killerCo <= 3 && killerCo !== victim.co) this.res[killerCo].money += KILL_MONEY;
    victim.alive = false; victim.foot = false; victim.car = null; victim.respawn = RESPAWN; victim.fire = false;
    const cn = (c) => (c === 4 ? 'law enforcement' : C.COMPANIES[c].name);
    if (killerCo !== 4) this.feed(killerCo, `${killerName} destroyed ${victim.name} (${cn(victim.co)})`, 'good');
    this.feed(victim.co, `${victim.name} was destroyed by ${killerName} (${cn(killerCo)})`, 'bad');
    this.send(victim, { t: 'dead' });
  }

  // splash damage around an explosion (players of other teams and civilians / police)
  blast(x, y, shooter, co, skipPlayer, skipNpc, o) {
    const r2 = (o ? o.r : 140) ** 2, pd = o ? o.pd : 8, nd = o ? o.nd : 12;
    for (const q of this.players.values()) {
      if (q === skipPlayer || !q.alive || q.co === co) continue;
      if ((q.x - x) ** 2 + (q.y - y) ** 2 < r2) { q.hp -= pd; if (q.hp <= 0) this.kill(q, shooter ? shooter.name : 'Police', co); }
    }
    for (const n of this.npcs) {
      if (n === skipNpc || n.dead) continue;
      if ((n.x - x) ** 2 + (n.y - y) ** 2 < r2) NPC.hitNpc(this, n, nd, shooter);
    }
  }

  // ---- base Strikers ----
  board(p, t) {
    p.carHp = p.hp; p.hp = t.hp;
    t.driver = p.id; p.tank = t.id; p.veh = 'striker'; p.foot = false;
    p.x = t.x; p.y = t.y; p.a = t.a; p.v = 0; p.fire = false; p.ep = (p.ep | 0) + 1;
    this.send(p, { t: 'drive', id: t.id, x: t.x, y: t.y, a: t.a, hp: p.hp, ep: p.ep });
    this.feed(p.co, `${p.name} took the Striker`, 'team');
  }
  // driver leaves the Striker where it stands (hp carries over); returns the tank
  leaveTank(p) {
    const t = this.tanks.find((x) => x.id === p.tank);
    if (t) { t.driver = 0; t.hp = Math.max(1, p.hp); t.x = p.x; t.y = p.y; t.a = p.a; }
    p.hp = Math.min(C.ROLES[p.role].hp, p.carHp || C.ROLES[p.role].hp);
    p.tank = 0; p.veh = null; p.fire = false;
    return t;
  }
  destroyTank(t) {
    if (t.dead) return;
    t.dead = true; t.respawn = TANK_RESPAWN; t.driver = 0;
    this.fx.push([Math.round(t.x), Math.round(t.y), 4], [Math.round(t.x), Math.round(t.y), 2]);
    this.feed(t.co, 'Your Striker was destroyed. A new one will be parked at HQ shortly.', 'bad');
    this.blast(t.x, t.y, null, t.co, null, null, { r: 180, pd: 25, nd: 40 });
  }

  // ---- infrastructure ----
  blMsg() { return { t: 'bl', l: this.structs.map((s) => [s.id, s.k, s.co, Math.round(s.x), Math.round(s.y), +s.a.toFixed(3), Math.round(s.hp), s.max]) }; }
  sendBl() { this.toAll(this.blMsg()); }

  build(p, m) {
    const D = C.SDEFS[m.k];
    if (!D || !p.alive || this.ended || !Number.isFinite(m.x) || !Number.isFinite(m.y)) return;
    const x = Math.round(m.x), y = Math.round(m.y), a = m.k === 'mine' ? 0 : (+m.a || 0);
    const hqs = this.hqs.filter((h) => h.owner === p.co);
    const bad = (t) => this.send(p, { t: 'ev', m: t, k: 'bad' });
    const why = C.canPlace(m.k, x, y, a, p.co, { list: this.structs, hqs, dead: this.destroyed });
    if (why) return bad(why);
    const probe = { k: m.k, x, y, a };
    for (const q of this.players.values()) if (q.alive && C.rectCircle(probe, q.x, q.y, prad(q) + 8)) return bad('Someone is in the way');
    for (const n of this.npcs) if (!n.dead && C.rectCircle(probe, n.x, n.y, NPC.NPC_R[n.type] + 4)) return bad('Traffic is in the way');
    const bank = this.res[p.co];
    for (const k in D.cost) if (bank[k] < D.cost[k]) return bad(`Not enough ${C.RES_NAME[k]} for a ${D.name}`);
    for (const k in D.cost) bank[k] -= D.cost[k];
    this.structs.push({ id: this.sid++, k: m.k, co: p.co, x, y, a, hp: D.hp, max: D.hp, cd: 0, ta: a, dirty: false });
    this.sendBl();
    this.feed(p.co, `${p.name} built a ${D.name}`, 'team');
  }

  demolish(p, id) {
    const i = this.structs.findIndex((s) => s.id === (id | 0));
    const s = this.structs[i];
    if (!s || s.co !== p.co || !p.alive) return;
    if ((s.x - p.x) ** 2 + (s.y - p.y) ** 2 > DEMO_RANGE * DEMO_RANGE) return this.send(p, { t: 'ev', m: 'Get closer to demolish it', k: 'bad' });
    this.structs.splice(i, 1);
    this.res[p.co].money += Math.floor((C.SDEFS[s.k].cost.money || 0) / 2);
    this.sendBl();
    this.feed(p.co, `${p.name} demolished a ${C.SDEFS[s.k].name} (50% money back)`, 'team');
  }

  damageStruct(s, dmg, byCo) {
    const D = C.SDEFS[s.k];
    if (!D.hp || !this.structs.includes(s)) return;
    s.hp -= dmg; s.dirty = true;
    if (s.hp > 0) return;
    this.structs.splice(this.structs.indexOf(s), 1);
    this.fx.push([Math.round(s.x), Math.round(s.y), 4]);
    if (byCo >= 0 && byCo <= 3) this.res[byCo].money += STRUCT_KILL_MONEY;
    this.feed(s.co, `Your ${D.name} was destroyed!`, 'bad');
    this.sendBl();
  }

  splashStructs(x, y, r, dmg, co) {
    for (const s of [...this.structs]) if (s.co !== co && (s.x - x) ** 2 + (s.y - y) ** 2 < r * r) this.damageStruct(s, dmg, co);
  }

  economy(dt, players) {
    for (const co of [0, 1, 2, 3]) {
      const hq = this.hqs.filter((h) => h.owner === co).length;
      if (!hq) continue;
      const r = this.res[co];
      const pl = players.reduce((n, p) => n + (p.co === co && p.alive ? 1 : 0), 0);
      r.money += INCOME.money * hq * dt; r.chips += INCOME.chips * hq * dt; r.compute += INCOME.compute * hq * dt;
      r.support += (INCOME.supportHq * hq + INCOME.supportPl * pl) * dt;
      for (const s of this.structs) if (s.co === co && s.k === 'mine') r.gold += C.SDEFS.mine.gold * dt;
      for (const k of C.RES) r[k] = Math.min(9999, r[k]);
    }
  }

  turrets(dt, players) {
    const D = C.SDEFS.armed;
    for (const s of this.structs) {
      if (s.k !== 'armed') continue;
      s.cd -= dt;
      let best = null, bd = D.range * D.range;
      for (const p of players) {
        if (!p.alive || p.co === s.co) continue;
        const d2 = (p.x - s.x) ** 2 + (p.y - s.y) ** 2;
        if (d2 < bd) { bd = d2; best = p; }
      }
      if (!best) continue;
      const want = Math.atan2(best.y - s.y, best.x - s.x), diff = Math.atan2(Math.sin(want - s.ta), Math.cos(want - s.ta));
      const turn = 7 * dt;
      if (Math.abs(diff) > 0.02) { s.ta += Math.max(-turn, Math.min(turn, diff)); s.dirty = true; }
      if (s.cd <= 0 && Math.abs(diff) < 0.25 && !this.ended) {
        s.cd = D.rate;
        const ca = Math.cos(s.ta), sa = Math.sin(s.ta);
        this.bullets.push({ x: s.x + ca * 44, y: s.y + sa * 44, vx: ca * 1100, vy: sa * 1100, co: s.co, owner: 0, name: 'Turret', life: 0.9, big: 0, dmg: D.dmg, id: (this.bid = (this.bid || 0) + 1) });
      }
    }
  }

  hitBuilding(i, dmg, shooter, depth) {
    const hi = this.hqBld.indexOf(i);
    if (hi >= 0) { const h = this.hqs[hi]; h.dmg = Math.min(99, (h.dmg || 0) + 2.5); h.dmgT = Date.now(); return; }
    const bb = C.bldBox(i); if (!bb) return;
    const mx = this.bmax.get(i) || Math.min(260, 45 + (((bb[2] - bb[0]) * (bb[3] - bb[1])) / 64 * 0.6) / 4);
    const hp = (this.bhp.has(i) ? this.bhp.get(i) : mx) - dmg;
    if (hp <= 0) this.destroyBuilding(i, shooter, depth); else { this.bhp.set(i, hp); this.bmax.set(i, mx); }
  }

  destroyBuilding(i, shooter, depth) {
    this.destroyed.add(i); this.bhp.delete(i); this.bmax.delete(i);
    const bb = C.bldBox(i), cx = (bb[0] + bb[2]) / 2, cy = (bb[1] + bb[3]) / 2;
    this.fx.push([Math.round(cx), Math.round(cy), 2]);
    this.toAll({ t: 'bx', i });
    for (const p of this.players.values()) {
      if (!p.alive || (p.x - cx) ** 2 + (p.y - cy) ** 2 > 260 * 260) continue;
      p.hp -= 30; if (p.hp <= 0) this.kill(p, shooter ? shooter.name : 'a collapsing building', shooter ? shooter.co : 4);
    }
    for (const n of this.npcs) if (!n.dead && (n.x - cx) ** 2 + (n.y - cy) ** 2 < 300 * 300) NPC.hitNpc(this, n, 60, shooter);
    if ((depth || 0) < 2) for (const j of C.buildingsNear(cx, cy, 220, this.destroyed)) this.hitBuilding(j, 35, shooter, (depth || 0) + 1);
  }

  tick(dt) {
    const players = [...this.players.values()];
    if (this.ended) {
      this.endTimer -= dt;
      if (this.endTimer <= 0) { this.reset(); this.toAll({ t: 'newround' }); }
    }

    // firing & bullets
    for (const p of players) {
      if (!p.alive) { p.respawn -= dt; if (p.respawn <= 0 && !this.ended) this.spawn(p); continue; }
      p.cd -= dt;
      if (p.fire && p.cd <= 0 && !this.ended) {
        const R = C.unitOf(p);
        p.cd = R.fire;
        const sp = R.shell ? 1000 : 1100, mz = p.foot ? 14 : R.len * C.SCALE / 2 + (R.shell ? 10 : 0);
        this.bullets.push({ x: p.x + Math.cos(p.a) * mz, y: p.y + Math.sin(p.a) * mz, vx: Math.cos(p.a) * sp + Math.cos(p.a) * Math.max(0, p.v), vy: Math.sin(p.a) * sp + Math.sin(p.a) * Math.max(0, p.v), co: p.co, owner: p.id, name: p.name, life: R.shell ? 1.5 : 1.2, big: R.shell ? 1 : 0, dmg: R.shell ? R.dmg : 18, id: (this.bid = (this.bid || 0) + 1) });
      }
    }
    if (!this.ended) { this.economy(dt, players); this.turrets(dt, players); }
    this.bullets = this.bullets.filter((b) => {
      b.x += b.vx * dt; b.y += b.vy * dt; b.life -= dt;
      if (b.life <= 0) return false;
      const shooter = b.co === 4 || !b.owner ? null : this.players.get(b.owner);
      const sh = C.structHit(this.structs, b.x, b.y, 3, b.co);
      if (sh) {
        this.fx.push([Math.round(b.x), Math.round(b.y), b.big ? 4 : 0]);
        this.damageStruct(sh, b.big ? b.dmg : b.dmg * 1.2, b.co);
        if (b.big) { this.splashStructs(b.x, b.y, 130, 60, b.co); this.blast(b.x, b.y, shooter, b.co, null, null, BIG); }
        return false;
      }
      if (C.hitsSolid(b.x, b.y, 2, this.destroyed)) {
        this.fx.push([Math.round(b.x), Math.round(b.y), b.big ? 4 : 0]);
        if (b.big) {
          this.splashStructs(b.x, b.y, 130, 60, b.co);
          const bi = C.buildingAt(b.x, b.y, 14, this.destroyed);
          for (const j of C.buildingsNear(b.x, b.y, 130, this.destroyed)) this.hitBuilding(j, j === bi ? STRIKER.bldg : 40, shooter, 0);
          this.blast(b.x, b.y, shooter, b.co, null, null, BIG);
        } else if (b.co !== 4) { const bi = C.buildingAt(b.x, b.y, 8, this.destroyed); if (bi >= 0) this.hitBuilding(bi, 22, shooter, 0); }
        return false;
      }
      if (b.co === 4) { // police fire
        for (const p of players) {
          if (!p.alive) continue;
          const dx = p.x - b.x, dy = p.y - b.y, r = prad(p) + 3;
          if (dx * dx + dy * dy < r * r) { this.fx.push([Math.round(b.x), Math.round(b.y), 0]); p.hp -= 6; if (p.hp <= 0) this.kill(p, 'Police', 4); return false; }
        }
        return true;
      }
      for (const p of players) {
        if (!p.alive || p.co === b.co) continue;
        const dx = p.x - b.x, dy = p.y - b.y, r = prad(p) + 3;
        if (dx * dx + dy * dy < r * r) {
          this.fx.push([Math.round(b.x), Math.round(b.y), b.big ? 4 : 1]);
          p.hp -= b.dmg;
          if (p.hp <= 0) this.kill(p, b.name, b.co);
          this.blast(b.x, b.y, shooter, b.co, p, null, b.big ? BIG : null);
          return false;
        }
      }
      for (const t of this.tanks) { // enemy Strikers standing empty can be shot up
        if (t.dead || t.driver || t.co === b.co) continue;
        const dx = t.x - b.x, dy = t.y - b.y, r = STRIKER.r + 3;
        if (dx * dx + dy * dy < r * r) {
          this.fx.push([Math.round(b.x), Math.round(b.y), b.big ? 4 : 1]);
          t.hp -= b.dmg; if (t.hp <= 0) this.destroyTank(t);
          this.blast(b.x, b.y, shooter, b.co, null, null, b.big ? BIG : null);
          return false;
        }
      }
      for (const n of this.npcs) {
        if (n.dead) continue;
        const dx = n.x - b.x, dy = n.y - b.y, r = NPC.NPC_R[n.type] + 3;
        if (dx * dx + dy * dy < r * r) {
          if (n.type === NPC.TYPE.PED && !b.big) this.fx.push([Math.round(b.x), Math.round(b.y), 3]); else this.fx.push([Math.round(b.x), Math.round(b.y), b.big ? 4 : 1]);
          NPC.hitNpc(this, n, b.dmg, shooter);
          this.blast(b.x, b.y, shooter, b.co, null, n, b.big ? BIG : null);
          return false;
        }
      }
      return true;
    });

    // ramming
    for (const cd of this.pairCd.keys()) { const v = this.pairCd.get(cd) - dt; if (v <= 0) this.pairCd.delete(cd); else this.pairCd.set(cd, v); }
    for (let i = 0; i < players.length; i++) for (let j = i + 1; j < players.length; j++) {
      const a = players[i], b = players[j];
      if (!a.alive || !b.alive || a.co === b.co || a.foot || b.foot) continue;
      const Ra = C.unitOf(a), Rb = C.unitOf(b);
      const dx = a.x - b.x, dy = a.y - b.y, rr = Ra.r + Rb.r;
      if (dx * dx + dy * dy > rr * rr) continue;
      const key = a.id + ':' + b.id;
      if (this.pairCd.has(key)) continue;
      const rvx = Math.cos(a.a) * a.v - Math.cos(b.a) * b.v, rvy = Math.sin(a.a) * a.v - Math.sin(b.a) * b.v;
      const rel = Math.hypot(rvx, rvy);
      if (rel < 180) continue;
      this.pairCd.set(key, 0.7);
      const base = (rel - 140) * 0.1;
      a.hp -= base * Rb.ram; b.hp -= base * Ra.ram;
      if (b.hp <= 0) this.kill(b, a.name, a.co);
      if (a.hp <= 0) this.kill(a, b.name, b.co);
    }

    // medics
    for (const m of players) {
      if (!m.alive || m.veh || !C.ROLES[m.role].heal) continue;
      const R = C.ROLES[m.role];
      for (const p of players) {
        if (!p.alive || p.co !== m.co || p === m) continue;
        const dx = p.x - m.x, dy = p.y - m.y;
        if (dx * dx + dy * dy < R.healRadius * R.healRadius) p.hp = Math.min(C.unitOf(p).hp, p.hp + R.heal * dt);
      }
    }

    for (const t of this.tanks) {
      if (t.dead) { t.respawn -= dt; if (t.respawn <= 0) { const h = this.hqs[t.home], s = parkSpot(h); Object.assign(t, { dead: false, co: h.owner, x: s.x, y: s.y, a: s.a, hp: STRIKER.hp, driver: 0 }); this.feed(t.co, 'A new Striker is parked at HQ.', 'good'); } continue; }
      if (t.driver) { const d = this.players.get(t.driver); if (d && d.tank === t.id) { t.x = d.x; t.y = d.y; t.a = d.a; t.hp = d.hp; } else t.driver = 0; }
    }
    for (const h of this.hqs) if (h.dmg > 0 && Date.now() - (h.dmgT || 0) > 6000) h.dmg = Math.max(0, h.dmg - 4 * dt);
    NPC.tick(this, dt, players);

    // headquarters capture
    if (!this.ended) for (const h of this.hqs) {
      let def = 0; const att = {};
      for (const p of players) {
        if (!p.alive) continue;
        const dx = p.x - h.x, dy = p.y - h.y;
        if (dx * dx + dy * dy > C.CAPTURE_RADIUS * C.CAPTURE_RADIUS) continue;
        const w = C.unitOf(p).cap;
        if (p.co === h.owner) def += w; else att[p.co] = (att[p.co] || 0) + w;
      }
      let best = -1, bw = 0;
      for (const k in att) if (att[k] > bw) { bw = att[k]; best = +k; }
      if (best >= 0 && bw > def) {
        if (h.by !== best) { h.by = best; h.prog = 0; this.feed(h.owner, `${C.COMPANIES[best].name} is attacking ${C.COMPANIES[h.owner].name} HQ!`, 'bad'); this.feed(best, `Capturing ${C.COMPANIES[h.owner].name} HQ - hold position!`, 'good'); }
        h.prog += (bw - def) * CAP_RATE * dt;
        if (h.prog >= 100) this.capture(h, best);
      } else h.prog = Math.max(0, h.prog - 6 * dt);
    }

    // exploration
    for (const p of players) {
      if (!p.alive) continue;
      const t = this.teams[p.co];
      const rad = pvis(p) / C.TILE;
      const cx = p.x / C.TILE, cy = p.y / C.TILE;
      for (let y = Math.max(0, Math.floor(cy - rad)); y <= Math.min(C.H - 1, Math.ceil(cy + rad)); y++) {
        for (let x = Math.max(0, Math.floor(cx - rad)); x <= Math.min(C.W - 1, Math.ceil(cx + rad)); x++) {
          const dx = x + 0.5 - cx, dy = y + 0.5 - cy, i = y * C.W + x;
          if (dx * dx + dy * dy <= rad * rad && !t.explored[i]) { t.explored[i] = 1; t.fresh.push(i); }
        }
      }
    }
    C.COMPANIES.forEach((c, co) => {
      const t = this.teams[co];
      if (!t.fresh.length) return;
      for (const lm of C.LANDMARKS) {
        if (t.found.has(lm.name)) continue;
        if (t.fresh.some((i) => C.inRect(i % C.W, (i / C.W) | 0, lm))) {
          t.found.add(lm.name);
          this.feed(co, `Discovered: ${lm.name}`, 'discover');
        }
      }
    });

    this.snapT -= dt;
    if (this.snapT <= 0) { this.snapT = 0.05; this.snapshot(); }
  }

  capture(h, co) {
    const old = h.owner;
    h.owner = co; h.prog = 0; h.by = -1; h.dmg = 0;
    const cn = C.COMPANIES;
    this.feed(null, `${cn[co].name} captured ${cn[old].name}'s headquarters!`, 'big');
    this.res[co].support += CAPTURE_SUPPORT;
    for (const t of this.tanks) if (t.home === h.i) { t.co = co; if (!t.driver && !t.dead) { const s = parkSpot(h); Object.assign(t, { x: s.x, y: s.y, a: s.a, hp: STRIKER.hp }); } }
    if (!this.ownsHq(old)) {
      this.feed(null, `${cn[old].name} has been absorbed by ${cn[co].name}`, 'big');
      const dst = this.teams[co].explored, src = this.teams[old].explored;
      for (let i = 0; i < dst.length; i++) if (src[i] && !dst[i]) dst[i] = 1;
      for (const t of this.tanks) if (t.co === old) t.co = co;
      for (const k of C.RES) { this.res[co][k] += this.res[old][k]; this.res[old][k] = 0; }
      for (const st of this.structs) if (st.co === old) st.co = co;
      this.sendBl();
      for (const p of this.players.values()) if (p.co === old) { p.co = co; this.send(p, { t: 'hi', id: p.id, co: p.co, role: p.role, room: this.name, W: C.W, H: C.H }); }
      for (const p of this.players.values()) if (p.co === co) this.sendFull(p);
      this.teams[old].fresh = [];
    }
    if (this.hqs.every((x) => x.owner === co)) {
      this.ended = { winner: co }; this.endTimer = END_DELAY;
      this.toAll({ t: 'end', winner: co, in: END_DELAY });
    }
  }

  snapshot() {
    const players = [...this.players.values()];
    const sd = this.structs.filter((s) => s.dirty).map((s) => [s.id, Math.round(s.hp), +s.ta.toFixed(2)]);
    for (const s of this.structs) s.dirty = false;
    for (const p of players) {
      const t = this.teams[p.co];
      const rs = this.res[p.co], r = C.RES.map((k) => Math.floor(rs[k]));
      const ps = [];
      for (const q of players) {
        if (q.co === p.co || (q.alive && this.visibleTo(p.co, q.x, q.y))) {
          ps.push([q.id, Math.round(q.x), Math.round(q.y), +q.a.toFixed(2), Math.round(q.hp), q.co, q.role, q.name, q.alive ? 1 : 0, Math.round(q.v), q.foot ? 1 : 0, q.veh ? 1 : 0]);
        }
      }
      const pk = [];
      for (const q of players) if (q.alive && (q.foot || q.veh) && q.car && (q.co === p.co || this.visibleTo(p.co, q.car.x, q.car.y))) pk.push([q.id, Math.round(q.car.x), Math.round(q.car.y), +q.car.a.toFixed(2), q.co, q.role]);
      const bs = [];
      for (const b of this.bullets) if (b.co === p.co || this.visibleTo(p.co, b.x, b.y)) bs.push([Math.round(b.x), Math.round(b.y), Math.round(b.vx), Math.round(b.vy), b.co, b.id, b.big ? 1 : 0]);
      const hqs = [];
      for (const h of this.hqs) {
        const known = h.owner === p.co || t.explored[Math.floor(h.y / C.TILE) * C.W + Math.floor(h.x / C.TILE)];
        if (known) hqs.push([h.i, h.owner, Math.round(h.prog), h.by, Math.round(Math.max(h.dmg || 0, h.prog * 0.9))]);
      }
      const tk = [];
      for (const t of this.tanks) if (!t.dead && (t.co === p.co || this.visibleTo(p.co, t.x, t.y))) tk.push([t.id, Math.round(t.x), Math.round(t.y), +t.a.toFixed(2), t.co, Math.round(t.hp), t.driver]);
      const ns = [];
      for (const n of this.npcs) if (this.visibleTo(p.co, n.x, n.y)) ns.push([n.id, n.type, Math.round(n.x), Math.round(n.y), +n.a.toFixed(2), Math.round(n.hp), n.variant]);
      const bd = [];
      for (const [bi, hp] of this.bhp) { const bb = C.bldBox(bi); if (this.visibleTo(p.co, (bb[0] + bb[2]) / 2, (bb[1] + bb[3]) / 2)) bd.push([bi, Math.round((1 - hp / this.bmax.get(bi)) * 100)]); }
      this.send(p, { t: 's', r, sd, tk, pk, n: ns, bd, w: NPC.stars(p), p: ps, b: bs, h: hqs, e: t.fresh, x: (this.fx || []).filter((f) => this.visibleTo(p.co, f[0], f[1])), rs: p.alive ? 0 : Math.ceil(p.respawn) });
    }
    for (const t of this.teams) t.fresh = [];
    this.fx = [];
  }
}

const gzCache = new Map();
const rooms = new Map();
const cleanRoom = (s) => String(s || 'main').toLowerCase().replace(/[^a-z0-9\-]/g, '').slice(0, 20) || 'main';

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/api/lobby') {
    const r = rooms.get(cleanRoom(url.searchParams.get('room')));
    const lob = r ? r.lobby() : C.COMPANIES.map((c) => ({ id: c.id, count: 0, hqs: 1 }));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ companies: lob, max: C.MAX_TEAM }));
  }
  let rel = url.pathname === '/' ? '/index.html' : url.pathname;
  let file = rel.startsWith('/shared/') ? path.join(ROOT, rel) : path.join(ROOT, 'public', rel);
  if (!file.startsWith(ROOT) || rel.includes('..')) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    const h = { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' };
    if (/gzip/.test(req.headers['accept-encoding'] || '') && data.length > 2048) {
      h['Content-Encoding'] = 'gzip';
      if (!gzCache.has(file) || gzCache.get(file).m !== data.length) gzCache.set(file, { m: data.length, z: zlib.gzipSync(data) });
      res.writeHead(200, h); return res.end(gzCache.get(file).z);
    }
    res.writeHead(200, h); res.end(data);
  });
});

const wss = new WebSocketServer({ server });
wss.on('connection', (ws) => {
  let room = null, me = null;
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'join' && !me) {
      const name = cleanRoom(m.room);
      let r = rooms.get(name); if (!r) { r = new Room(name); rooms.set(name, r); }
      const out = r.add(ws, m);
      if (out.err) { ws.send(JSON.stringify({ t: 'err', m: out.err })); return; }
      room = r; me = [...r.players.values()].find((p) => p.ws === ws);
      return;
    }
    if (!me) return;
    if (m.t === 'st') {
      if (!me.alive || !Number.isFinite(m.x) || !Number.isFinite(m.y) || (m.ep | 0) !== me.ep) return;
      me.x = Math.max(0, Math.min(C.W * C.TILE, m.x)); me.y = Math.max(0, Math.min(C.H * C.TILE, m.y));
      me.a = +m.a || 0; me.v = Math.max(-400, Math.min(400, +m.v || 0)); me.fire = !!m.f;
      me.foot = !!m.ft; me.car = null;
      if ((me.foot || me.veh) && Number.isFinite(m.cx) && Number.isFinite(m.cy)) me.car = { x: Math.max(0, Math.min(C.W * C.TILE, m.cx)), y: Math.max(0, Math.min(C.H * C.TILE, m.cy)), a: +m.ca || 0 };
    } else if (m.t === 'tk') {
      if (!me.alive) return;
      if (m.on) {
        if (me.veh) return;
        const t = room.tanks.find((x) => x.id === (m.id | 0));
        if (!t || t.dead || t.driver || t.co !== me.co) { room.send(me, { t: 'ev', m: 'That Striker is not available.', k: 'bad' }); return; }
        if ((t.x - me.x) ** 2 + (t.y - me.y) ** 2 > BOARD_RANGE * BOARD_RANGE) return;
        room.board(me, t);
      } else if (me.veh) {
        room.leaveTank(me);
        me.ep++;
        room.send(me, { t: 'drive', id: 0, hp: me.hp, ep: me.ep });
      }
    } else if (m.t === 'build') {
      room.build(me, m);
    } else if (m.t === 'demo') {
      room.demolish(me, m.id);
    } else if (m.t === 'ping') {
      const k = [0, 1, 2].includes(m.k) ? m.k : 0;
      room.toTeam(me.co, { t: 'ping', x: +m.x || 0, y: +m.y || 0, k, n: me.name });
    } else if (m.t === 'chat') {
      const text = String(m.m || '').slice(0, 80);
      if (text) room.toTeam(me.co, { t: 'chat', n: me.name, m: text });
    }
  });
  ws.on('close', () => {
    if (room && me) { room.remove(me); if (!room.players.size) rooms.delete(room.name); }
  });
});

let last = Date.now();
setInterval(() => {
  const now = Date.now(); const dt = Math.min(0.1, (now - last) / 1000); last = now;
  for (const r of rooms.values()) r.tick(dt);
}, TICK * 1000);

server.listen(PORT, () => console.log(`The Parallel running on http://localhost:${PORT}`));
