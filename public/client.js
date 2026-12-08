'use strict';
(async function () {
  const vec = await (await fetch('/shared/kelowna-vec.json')).json();
  Common.loadMap(await (await fetch('/shared/kelowna.json')).json(), vec);
  const { TILE, W, H, T, COMPANIES, ROLES, LANDMARKS } = Common;
  const $ = (id) => document.getElementById(id);
  const unit = (e) => (e.veh ? Common.VEHICLES[e.veh] : ROLES[e.role]); // stats of whatever the entity is driving
  const map = Common.buildMap();
  let POIS = [];
  try { POIS = await (await fetch('/shared/kelowna-poi.json')).json(); } catch (e) {}
  const canvas = $('game'), ctx = canvas.getContext('2d');
  const mini = $('mini'), mctx = mini.getContext('2d');

  // ---------- lobby ----------
  let selCo = 0, selRole = 'scout';
  $('name').value = localStorage.getItem('tp_name') || 'Player' + Math.floor(Math.random() * 90 + 10);
  const q = new URLSearchParams(location.search);
  if (q.get('room')) $('room').value = q.get('room');
  if (q.get('co')) selCo = +q.get('co') || 0;
  if (q.get('role') && ROLES[q.get('role')]) selRole = q.get('role');

  function renderLobby(counts) {
    $('cos').innerHTML = '';
    COMPANIES.forEach((c) => {
      const info = counts ? counts.companies[c.id] : { count: 0, hqs: 1 };
      const el = document.createElement('div');
      el.className = 'card' + (selCo === c.id ? ' sel' : '') + (info.hqs === 0 || info.count >= 6 ? ' off' : '');
      el.style.borderLeft = '8px solid ' + c.color;
      el.innerHTML = `<b style="color:${c.color}">${c.name}</b>HQ: ${c.where}<br>${info.hqs === 0 ? 'CAPTURED' : info.count + ' / 6 players'}`;
      el.onclick = () => { selCo = c.id; renderLobby(counts); };
      $('cos').appendChild(el);
    });
    $('roles').innerHTML = '';
    Object.entries(ROLES).forEach(([k, r]) => {
      const el = document.createElement('div');
      el.className = 'card' + (selRole === k ? ' sel' : '');
      el.innerHTML = `<canvas class="pt" width="64" height="64"></canvas><b>${r.name}</b>${r.blurb}<br>HP ${r.hp} · Speed ${r.max} · Sight ${r.vision}`;
      drawPerson(el.firstChild.getContext('2d'), { co: selCo, role: k, x: 32, y: 34, a: -Math.PI / 2, sc: 2.9, walk: 0 }, false, true);
      el.onclick = () => { selRole = k; renderLobby(counts); };
      $('roles').appendChild(el);
    });
  }
  let lobbyCounts = null;
  async function pollLobby() {
    try { lobbyCounts = await (await fetch('/api/lobby?room=' + encodeURIComponent($('room').value))).json(); } catch (e) {}
    if (!$('lobby').classList.contains('hidden')) renderLobby(lobbyCounts);
  }
  renderLobby(null); pollLobby(); setInterval(pollLobby, 3000);
  $('room').addEventListener('change', pollLobby);

  // ---------- state ----------
  let ws, my = null; // my: {id, co, role, x,y,a,v, hp, alive}
  const others = new Map(); // id -> entity
  let bullets = [], bulletsAt = 0, hqState = [], pings = [], respawnIn = 0, tanks = [];
  const explored = new Uint8Array(W * H);
  const keys = new Set();
  let fireHeld = false, touchStick = { x: 0, y: 0 }, mouse = { x: 0, y: 0 };
  let banner = null, bannerUntil = 0, shake = 0;

  // ---------- resources + infrastructure ----------
  const SD = Common.SDEFS, RESK = Common.RES;
  const structs = new Map(); // id -> {id,k,co,x,y,a,hp,max,ta,tta}
  let res = [0, 0, 0, 0, 0], resShown = [-1, -1, -1, -1, -1];
  let buildKind = null, buildAng = 0, ghost = null; // ghost: {x, y, a, why}
  const syncStructs = () => Common.setStructs([...structs.values()]);
  $('topbar').innerHTML = RESK.map((k) => `<div class="res" id="res-${k}">${Icons[k]}<span class="lb">${Common.RES_NAME[k]}</span><span class="v">0</span></div>`).join('');
  $('infraList').innerHTML = Common.SORDER.map((k, i) => `<div class="item" data-k="${k}" title="${SD[k].blurb}"><div class="ico">${Icons[k]}</div><div><div class="nm">${SD[k].name}</div><div class="cost">${Object.entries(SD[k].cost).map(([r, v]) => `<span data-r="${r}" data-v="${v}">${Icons[r]}${v}</span>`).join('')}</div></div><span class="key">${i + 4}</span></div>`).join('');
  function selectBuild(k) {
    buildKind = buildKind === k ? null : k;
    document.querySelectorAll('#infraList .item').forEach((el) => el.classList.toggle('sel', el.dataset.k === buildKind));
    $('buildbar').classList.toggle('hidden', !buildKind);
  }
  document.querySelectorAll('#infraList .item').forEach((el) => { el.onclick = () => selectBuild(el.dataset.k); });
  const rotateGhost = () => { buildAng = (buildAng + Math.PI / 4) % (Math.PI * 2); };
  $('bRot').onclick = rotateGhost; $('bCancel').onclick = () => selectBuild(null); $('bPlace').onclick = () => placeNow();
  function placeNow() {
    if (!buildKind || !my || !my.alive || !ghost) return;
    if (ghost.why) { $('buildMsg').textContent = ghost.why; return; }
    send({ t: 'build', k: buildKind, x: ghost.x, y: ghost.y, a: ghost.a });
  }
  function ownedHqs() { return hqState.filter((h) => h[1] === my.co).map((h) => { const g = Common.hqGeom(COMPANIES[h[0]]); return { x: g.cx, y: g.cy }; }); }
  const canAfford = (D) => Object.entries(D.cost).every(([r, v]) => res[RESK.indexOf(r)] >= v);
  function updateGhost() {
    ghost = null;
    if (!buildKind || !my || !my.alive) return;
    const D = SD[buildKind], w = screenToWorld(mouse.x, mouse.y);
    let x = Math.round(w.x / 20) * 20, y = Math.round(w.y / 20) * 20, a = buildKind === 'mine' ? 0 : buildAng;
    if (buildKind !== 'mine') for (const s of structs.values()) { // click walls together end to end
      if (s.co !== my.co || s.k === 'mine') continue;
      const da = Math.abs(Math.atan2(Math.sin(s.a - a), Math.cos(s.a - a)));
      if (da > 0.01 && Math.abs(da - Math.PI) > 0.01) continue;
      const sw = SD[s.k].w / 2 + D.w / 2, ca = Math.cos(s.a), sa = Math.sin(s.a);
      for (const sg of [-1, 1]) { const cx = s.x + ca * sw * sg, cy = s.y + sa * sw * sg; if (Math.hypot(w.x - cx, w.y - cy) < 50) { x = cx; y = cy; } }
    }
    let why = Common.canPlace(buildKind, x, y, a, my.co, { list: [...structs.values()], hqs: ownedHqs(), dead: destroyed });
    if (!why) for (const [r, v] of Object.entries(D.cost)) if (res[RESK.indexOf(r)] < v) { why = `Need ${v} ${Common.RES_NAME[r]}`; break; }
    ghost = { x, y, a, why };
    const m = $('buildMsg'); m.textContent = why || `${D.name}: click to place`; m.classList.toggle('bad', !!why);
  }
  function demolishNear() {
    let best = null, bd = 450;
    for (const s of structs.values()) { const d = Math.hypot(s.x - my.x, s.y - my.y); if (s.co === my.co && d < bd) { bd = d; best = s; } }
    if (best) send({ t: 'demo', id: best.id }); else hint('No structure of yours nearby');
  }

  // fog mask + minimap
  const fogC = document.createElement('canvas'); fogC.width = W; fogC.height = H;
  const fogX = fogC.getContext('2d'); const fogImg = fogX.createImageData(W, H);
  for (let i = 0; i < W * H; i++) fogImg.data[i * 4 + 3] = 255;
  const fogB = document.createElement('canvas'); fogB.width = W; fogB.height = H;
  const fogBX = fogB.getContext('2d');
  function refreshFog() {
    fogX.putImageData(fogImg, 0, 0);
    fogBX.clearRect(0, 0, W, H);
    if ('filter' in fogBX) fogBX.filter = 'blur(1.4px)';
    fogBX.drawImage(fogC, 0, 0); fogBX.filter = 'none';
  }
  const mmC = document.createElement('canvas'); mmC.width = W; mmC.height = H;
  const mmX = mmC.getContext('2d');
  const MM_COL = ['#555a60', '#8d8878', '#6b5d57', '#3b6e9a', '#7a6a50', '#4f7035', '#2c5128', '#8d8a85'];
  function markExplored(i) {
    if (explored[i]) return;
    explored[i] = 1;
    fogImg.data[i * 4 + 3] = 0;
    mmX.fillStyle = MM_COL[map[i]]; mmX.fillRect(i % W, (i / W) | 0, 1, 1);
  }
  function clearExplored() {
    explored.fill(0);
    for (let i = 0; i < W * H; i++) fogImg.data[i * 4 + 3] = 255;
    mmX.clearRect(0, 0, W, H);
  }

  // ---------- networking ----------
  function connect() {
    $('err').textContent = '';
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}`);
    ws.onopen = () => ws.send(JSON.stringify({ t: 'join', name: $('name').value, room: $('room').value, co: selCo, role: selRole }));
    ws.onmessage = (e) => handle(JSON.parse(e.data));
    ws.onclose = () => { if (my) { showBanner('DISCONNECTED', '#ff5252', 1e9); } };
  }
  function send(m) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); }

  function handle(m) {
    switch (m.t) {
      case 'err': $('err').textContent = m.m; try { ws.close(); } catch (e) {} my = null; break;
      case 'hi': {
        const first = !my;
        my = Object.assign(my || { x: 0, y: 0, a: 0, v: 0, hp: 100, alive: true }, { id: m.id, co: m.co, role: m.role });
        if (first) {
          $('lobby').classList.add('hidden');
          ['hud', 'hqs', 'mini', 'help', 'topbar', 'infra'].forEach((i) => $(i).classList.remove('hidden'));
          if ('ontouchstart' in window) $('touch').classList.remove('hidden');
        }
        $('meCo').textContent = COMPANIES[my.co].name; $('meCo').style.color = COMPANIES[my.co].color;
        $('meRole').textContent = '· ' + ROLES[my.role].name;
        break;
      }
      case 'full': {
        clearExplored();
        const bytes = Uint8Array.from(atob(m.b), (c) => c.charCodeAt(0));
        const bits = Common.unpackBits(bytes, W * H);
        for (let i = 0; i < bits.length; i++) if (bits[i]) markExplored(i);
        refreshFog();
        break;
      }
      case 'spawn':
        if (my) { my.x = m.x; my.y = m.y; my.a = m.a; my.v = 0; my.alive = true; my.foot = false; my.car = null; my.veh = null; my.tid = 0; my.ep = m.ep | 0; my.hp = ROLES[my.role].hp; my.co = m.co; respawnIn = 0; }
        break;
      case 'dead': if (my) { my.alive = false; shake = 0.4; explode(my.x, my.y); wrecks.push({ x: my.x, y: my.y, a: my.a, role: my.role, veh: my.veh, co: my.co, t: performance.now() }); my.veh = null; } break;
      case 'drive': {
        if (!my) break;
        my.ep = m.ep | 0; my.hp = m.hp;
        if (m.id) { if (!my.foot && !my.veh) my.car = { x: my.x, y: my.y, a: my.a }; my.veh = 'striker'; my.tid = m.id; my.foot = false; my.x = m.x; my.y = m.y; my.a = m.a; my.v = 0; showBanner('STRIKER - SPACE fires the cannon, E to climb out', '#ffd54f', 2600); }
        else { my.veh = null; my.tid = 0; if (my.exitSpot) { my.x = my.exitSpot.x; my.y = my.exitSpot.y; my.foot = true; my.v = 0; } my.exitSpot = null; }
        break;
      }
      case 'bl': {
        const old = new Map(structs); structs.clear();
        for (const [id, k, co, x, y, a, hp, max] of m.l) { const o = old.get(id); structs.set(id, { id, k, co, x, y, a, hp, max, ta: o ? o.ta : a, tta: o ? o.tta : a }); }
        syncStructs(); break;
      }
      case 's': snapshot(m); break;
      case 'bx': destroyed.add(m.i); Common.setDead(destroyed); invalidateBuilding(m.i); bdmg.delete(m.i); break;
      case 'bxs': destroyed.clear(); m.l.forEach((i) => destroyed.add(i)); Common.setDead(destroyed); chunks.clear(); bdmg.clear(); npcs.clear(); break;
      case 'ev': addFeed(m.m, m.k); if (m.k === 'big') showBanner(m.m, '#ffd54f', 3500); break;
      case 'chat': addFeed(m.n + ': ' + m.m, 'chat'); break;
      case 'ping': pings.push({ x: m.x, y: m.y, k: m.k, n: m.n, t: performance.now() }); addFeed(`${m.n} pinged: ${['GO HERE', 'ATTACK HERE', 'NEED HELP'][m.k]}`, 'team'); break;
      case 'end': showBanner(`${COMPANIES[m.winner].name.toUpperCase()} OWNS KELOWNA`, COMPANIES[m.winner].color, m.in * 1000); break;
      case 'newround': banner = null; addFeed('New round. The city goes dark again.', 'big'); break;
    }
  }

  function snapshot(m) {
    const seen = new Set();
    for (const p of m.p) {
      const [id, x, y, a, hp, co, role, name, alive, v, foot, veh] = p;
      seen.add(id);
      if (my && id === my.id) { if (hp < my.hp - 0.5 && alive) shake = Math.max(shake, 0.12); my.hp = hp; my.alive = !!alive; continue; }
      let o = others.get(id);
      if (!o) { o = { x, y, a }; others.set(id, o); }
      if (o.alive && !alive) { explode(o.x, o.y); if (!o.foot) wrecks.push({ x: o.x, y: o.y, a: o.a, role, veh: o.veh, co, t: performance.now() }); }
      Object.assign(o, { id, tx: x, ty: y, ta: a, hp, co, role, name, alive: !!alive, v, foot: !!foot, veh: veh ? 'striker' : null });
    }
    for (const id of [...others.keys()]) if (!seen.has(id)) others.delete(id);
    if (m.r) res = m.r;
    for (const [id, hp, ta] of (m.sd || [])) { const o = structs.get(id); if (o) { o.hp = hp; o.tta = ta; } }
    tanks = m.tk || [];
    parked = new Map((m.pk || []).filter((q) => !my || q[0] !== my.id).map((q) => [q[0], q.slice(1)]));
    const nowT = performance.now(), cur = new Map();
    for (const b of m.b) cur.set(b[5], b);
    for (const f of (m.x || [])) {
      if (f[2] === 3) { spark(f[0], f[1]); for (let k = 0; k < 4; k++) parts.push({ k: 'smoke', x: f[0], y: f[1], vx: (Math.random() - 0.5) * 40, vy: (Math.random() - 0.5) * 40, life: 0.8, max: 0.8, size: 6 }); }
      else if (f[2] === 2) { explode(f[0], f[1], 1.8); for (let k = 0; k < 5; k++) setTimeout(() => explode(f[0] + (Math.random() - 0.5) * 200, f[1] + (Math.random() - 0.5) * 200, 0.9), 120 + k * 110); }
      else if (f[2] === 4) { explode(f[0], f[1], 1.7); scorch.push({ x: f[0], y: f[1], r: 70, t: performance.now() }); }
      else explode(f[0], f[1], f[2] === 1 ? 0.75 : 0.5);
    }
    // civilians and police
    const nseen = new Set();
    for (const n of (m.n || [])) {
      const [id, type, x, y, a, hp, variant] = n; nseen.add(id);
      let o = npcs.get(id); if (!o) { o = { x, y, a }; npcs.set(id, o); }
      Object.assign(o, { id, type, tx: x, ty: y, ta: a, hp, variant });
    }
    for (const id of [...npcs.keys()]) if (!nseen.has(id)) npcs.delete(id);
    bdmg.clear(); for (const [i, pct] of (m.bd || [])) bdmg.set(i, pct);
    wanted = m.w || 0;
    for (const [id, b] of cur) if (!prevBullets.has(id)) { flash(b[0], b[1]); if (b[6]) { for (let k = 0; k < 6; k++) parts.push({ k: 'smoke', x: b[0], y: b[1], vx: (Math.random() - 0.5) * 90 + b[2] * 0.08, vy: (Math.random() - 0.5) * 90 + b[3] * 0.08, life: 0.6, max: 0.6, size: 7 }); if (my && Math.hypot(my.x - b[0], my.y - b[1]) < 500) shake = Math.max(shake, 0.09); } }
    prevBullets = cur;
    bullets = m.b; bulletsAt = nowT;
    for (const h of m.h) {
      if (prevOwner[h[0]] !== undefined && prevOwner[h[0]] !== h[1]) {
        const g = Common.hqGeom(COMPANIES[h[0]]); const t0 = performance.now();
        for (let k = 0; k < 10; k++) chain.push({ t: t0 + k * 230, x: g.cx + (Math.random() - 0.5) * 460, y: g.cy + (Math.random() - 0.5) * 460, sc: 1.1 + Math.random() * 0.7 });
      }
      prevOwner[h[0]] = h[1];
    }
    hqState = m.h;
    respawnIn = m.rs;
    if (m.e.length) { for (const i of m.e) markExplored(i); refreshFog(); }
  }

  const feedEl = $('feed');
  function addFeed(text, kind) {
    const d = document.createElement('div'); d.className = kind || ''; d.textContent = text;
    feedEl.appendChild(d);
    while (feedEl.children.length > 9) feedEl.removeChild(feedEl.firstChild);
    setTimeout(() => d.remove(), 14000);
  }
  function showBanner(text, color, ms) { banner = { text, color }; bannerUntil = performance.now() + ms; }

  // ---------- input ----------
  addEventListener('keydown', (e) => {
    if (document.activeElement === $('chat')) {
      if (e.key === 'Enter') { const t = $('chat').value.trim(); if (t) send({ t: 'chat', m: t }); $('chat').value = ''; $('chat').classList.add('hidden'); $('chat').blur(); }
      else if (e.key === 'Escape') { $('chat').classList.add('hidden'); $('chat').blur(); }
      return;
    }
    if (!my) return;
    if (e.key === 'Enter') { $('chat').classList.remove('hidden'); $('chat').focus(); e.preventDefault(); return; }
    if (['1', '2', '3'].includes(e.key)) { const w = screenToWorld(mouse.x, mouse.y); send({ t: 'ping', x: w.x, y: w.y, k: +e.key - 1 }); }
    if (e.key.toLowerCase() === 'e' && !e.repeat) toggleCar();
    if (['4', '5', '6', '7'].includes(e.key)) selectBuild(Common.SORDER[+e.key - 4]);
    if (e.key === 'Escape' && buildKind) selectBuild(null);
    if (e.key.toLowerCase() === 'r' && buildKind && !e.repeat) rotateGhost();
    if (e.key.toLowerCase() === 'x' && !e.repeat) demolishNear();
    keys.add(e.key.toLowerCase());
    if ([' ', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(e.key.toLowerCase())) e.preventDefault();
  });
  addEventListener('keyup', (e) => keys.delete(e.key.toLowerCase()));
  addEventListener('blur', () => keys.clear());
  canvas.addEventListener('pointerdown', (e) => {
    if (!my || e.button) return;
    mouse.x = e.clientX; mouse.y = e.clientY;
    if (buildKind && e.pointerType === 'mouse') { updateGhost(); placeNow(); }
  });
  canvas.addEventListener('mousemove', (e) => { mouse.x = e.clientX; mouse.y = e.clientY; mouse.moved = true; });
  canvas.addEventListener('contextmenu', (e) => { e.preventDefault(); if (!my) return; const w = screenToWorld(e.clientX, e.clientY); send({ t: 'ping', x: w.x, y: w.y, k: 0 }); });

  // touch controls
  const stick = $('stick'), nub = $('nub');
  function stickMove(e) {
    const r = stick.getBoundingClientRect();
    let dx = (e.clientX - (r.left + r.width / 2)) / 60, dy = (e.clientY - (r.top + r.height / 2)) / 60;
    const l = Math.hypot(dx, dy); if (l > 1) { dx /= l; dy /= l; }
    touchStick = { x: dx, y: dy };
    nub.style.left = 50 + dx * 50 + 'px'; nub.style.top = 50 + dy * 50 + 'px';
  }
  stick.addEventListener('pointerdown', (e) => { stick.setPointerCapture(e.pointerId); stickMove(e); });
  stick.addEventListener('pointermove', (e) => { if (e.buttons || e.pressure) stickMove(e); });
  const stickEnd = () => { touchStick = { x: 0, y: 0 }; nub.style.left = '50px'; nub.style.top = '50px'; };
  stick.addEventListener('pointerup', stickEnd); stick.addEventListener('pointercancel', stickEnd);
  $('bEnter').addEventListener('pointerdown', (e) => { e.preventDefault(); toggleCar(); });
  $('bFire').addEventListener('pointerdown', () => { fireHeld = true; });
  $('bFire').addEventListener('pointerup', () => { fireHeld = false; });
  $('bFire').addEventListener('pointercancel', () => { fireHeld = false; });
  $('bPing').addEventListener('pointerdown', () => { if (!my) return; send({ t: 'ping', x: my.x + Math.cos(my.a) * 250, y: my.y + Math.sin(my.a) * 250, k: 1 }); });

  $('go').onclick = () => { localStorage.setItem('tp_name', $('name').value); connect(); };

  // ---------- rendering helpers ----------
  const chunks = new Map(); let RS = 1;
  let zoom = 1, camX = 0, camY = 0, dpr = 1, camReady = false;
  function resize() {
    dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = innerWidth * dpr; canvas.height = innerHeight * dpr;
    zoom = Math.max(0.45, Math.min(1.0, Math.min(innerWidth, innerHeight * 1.5) / 1500));
    const nrs = Math.min(1.25, zoom * dpr); if (Math.abs(nrs - RS) > 0.01) { RS = nrs; chunks.clear(); }
  }
  addEventListener('resize', resize); resize();
  const screenToWorld = (sx, sy) => ({ x: (sx - innerWidth / 2) / zoom + camX, y: (sy - innerHeight / 2) / zoom + camY });

  const tileAtG = (x, y) => (x < 0 || y < 0 || x >= W || y >= H ? T.BLDG : map[y * W + x]);

  // ---------- vector map renderer ----------
  const CH = 4, CHPX = CH * TILE, PADPX = 24, K = TILE / 100; // vector coords are ints in 1/100 tile
  const ROOFS = ['#a79f8e', '#8e98a3', '#a9644f', '#7b8fa4', '#b9ae93', '#7e8f76', '#9b7050', '#d0d0cb'];
  const ROOF_STYLE = ['gravel', 'metal', 'tile', 'flat', 'gravel', 'metal', 'tile', 'membrane'];
  const ROAD_W = Common.ROAD_PX.map((v) => v / TILE); // visual width in tiles per class (real: 9 / 13 / 22 m)
  const bins = new Map();
  function ringsBox(rings) {
    let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
    for (const r of rings) for (let i = 0; i < r.length; i += 2) { if (r[i] < a) a = r[i]; if (r[i] > c) c = r[i]; if (r[i + 1] < b) b = r[i + 1]; if (r[i + 1] > d) d = r[i + 1]; }
    return [a * K, b * K, c * K, d * K];
  }
  function binAdd(kind, i, bb) {
    const x0 = Math.max(0, Math.floor((bb[0] - PADPX) / CHPX)), x1 = Math.min(W / CH - 1, Math.floor((bb[2] + PADPX) / CHPX));
    const y0 = Math.max(0, Math.floor((bb[1] - PADPX) / CHPX)), y1 = Math.min(H / CH - 1, Math.floor((bb[3] + PADPX) / CHPX));
    for (let cy = y0; cy <= y1; cy++) for (let cx = x0; cx <= x1; cx++) {
      const k = cy * 100 + cx; let b = bins.get(k);
      if (!b) { b = { lu: [], water: [], road: [], bld: [] }; bins.set(k, b); }
      b[kind].push(i);
    }
  }
  vec.bbox = { bld: [], lu: [], water: [] };
  vec.lu.forEach((f, i) => binAdd('lu', i, ringsBox(f.r)));
  vec.water.forEach((rings, i) => binAdd('water', i, ringsBox(rings)));
  vec.bld.forEach((rings, i) => { const bb = ringsBox(rings); vec.bbox.bld[i] = bb; binAdd('bld', i, bb); });
  vec.road.forEach((r, i) => { let L = 0; for (let k = 2; k < r.p.length; k += 2) L += Math.hypot(r.p[k] - r.p[k - 2], r.p[k + 1] - r.p[k - 1]); r.long = L / 100 > 14; binAdd('road', i, ringsBox([r.p])); });

  function pathRings(g, rings) {
    g.beginPath();
    for (const r of rings) { g.moveTo(r[0] * K, r[1] * K); for (let i = 2; i < r.length; i += 2) g.lineTo(r[i] * K, r[i + 1] * K); g.closePath(); }
  }
  function strokeRoad(g, r, w, color) {
    const p = r.p; g.beginPath(); g.moveTo(p[0] * K, p[1] * K);
    for (let i = 2; i < p.length; i += 2) g.lineTo(p[i] * K, p[i + 1] * K);
    g.lineWidth = w * TILE; g.strokeStyle = color; g.stroke();
  }

  function renderChunk(cx, cy) {
    const size = Math.ceil((CHPX + 2 * PADPX) * RS);
    const cv = document.createElement('canvas'); cv.width = cv.height = size;
    const g = cv.getContext('2d');
    g.scale(RS, RS); g.translate(PADPX - cx * CHPX, PADPX - cy * CHPX);
    const bin = bins.get(cy * 100 + cx) || { lu: [], water: [], road: [], bld: [] };
    const X0 = cx * CHPX - PADPX, Y0 = cy * CHPX - PADPX, SZ = CHPX + 2 * PADPX;
    // grass base with subtle texture
    g.fillStyle = '#5d7d3f'; g.fillRect(X0, Y0, SZ, SZ);
    const tx0 = Math.max(0, Math.floor(X0 / TILE)), tx1 = Math.min(W - 1, Math.floor((X0 + SZ) / TILE));
    const ty0 = Math.max(0, Math.floor(Y0 / TILE)), ty1 = Math.min(H - 1, Math.floor((Y0 + SZ) / TILE));
    for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
      for (let k = 0; k < 14; k++) {
        const a = Common.hash(tx * 13 + k, ty * 3, 6), b = Common.hash(tx * 5, ty * 11 + k, 7);
        g.fillStyle = a > 0.5 ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.07)'; g.fillRect(tx * TILE + a * (TILE - 10), ty * TILE + b * (TILE - 6), 9, 4);
      }
    }
    // land use
    g.lineJoin = 'round'; g.lineCap = 'round';
    for (const i of bin.lu) {
      const f = vec.lu[i]; pathRings(g, f.r);
      g.fillStyle = f.k === 'built' ? '#8f8c87' : f.k === 'forest' ? '#4f7c3a' : '#62904a'; g.fill('evenodd');
    }
    // sidewalks under roads
    for (const i of bin.road) { const r = vec.road[i]; if (!r.b) strokeRoad(g, r, ROAD_W[r.c] + 0.4, '#a39d8a'); }
    // water: deep fill, soft shallow rim, foam line
    for (const i of bin.water) {
      const rings = vec.water[i]; pathRings(g, rings); g.fillStyle = '#31618e'; g.fill('evenodd');
      g.save(); pathRings(g, rings); g.clip('evenodd'); g.lineJoin = 'round';
      g.strokeStyle = 'rgba(120,185,225,0.22)'; g.lineWidth = 300; g.stroke();
      g.strokeStyle = 'rgba(120,185,225,0.26)'; g.lineWidth = 170; g.stroke();
      g.strokeStyle = 'rgba(160,210,240,0.30)'; g.lineWidth = 70; g.stroke();
      g.restore();
      pathRings(g, rings); g.strokeStyle = 'rgba(235,245,255,0.75)'; g.lineWidth = 7; g.stroke();
    }
    // road curbs then asphalt (so intersections merge)
    const roads = bin.road.map((i) => vec.road[i]);
    for (const r of roads) if (!r.b) strokeRoad(g, r, ROAD_W[r.c] + 0.05, '#8a8e93');
    for (const r of roads) if (!r.b) strokeRoad(g, r, ROAD_W[r.c], '#4a4f55');
    g.lineCap = 'butt';
    for (const r of roads) {
      if (r.b || r.c === 0 || !r.long) continue;
      g.setLineDash(r.c === 2 ? [] : [70, 52]); strokeRoad(g, r, 0.022, 'rgba(235,205,80,0.9)');
    }
    g.setLineDash([]); g.lineCap = 'round';
    // bridges: shadow on water, deck with rails
    for (const r of roads) if (r.b) { g.save(); g.translate(14, 20); strokeRoad(g, r, ROAD_W[r.c] + 0.12, 'rgba(0,0,0,0.28)'); g.restore(); }
    for (const r of roads) if (r.b) { g.lineCap = 'butt'; strokeRoad(g, r, ROAD_W[r.c] + 0.12, '#2f2c27'); strokeRoad(g, r, ROAD_W[r.c] + 0.07, '#bdb7aa'); strokeRoad(g, r, ROAD_W[r.c], '#4a4f55'); g.setLineDash(r.c === 2 ? [] : [70, 52]); strokeRoad(g, r, 0.022, 'rgba(235,205,80,0.9)'); g.setLineDash([]); g.lineCap = 'round'; }
    // buildings: shadow, wall, roof
    g.lineJoin = 'miter';
    for (const i of bin.bld) {
      if (!destroyed.has(i)) continue;
      const rings = vec.bld[i], bb = vec.bbox.bld[i];
      pathRings(g, rings); g.fillStyle = '#3d3935'; g.fill('evenodd');
      g.save(); pathRings(g, rings); g.clip('evenodd');
      for (let k = 0; k < 60; k++) { const a = Common.hash(i, k, 81), b2 = Common.hash(k, i, 82); g.fillStyle = a > 0.55 ? 'rgba(150,140,128,0.5)' : 'rgba(10,8,6,0.55)'; g.fillRect(bb[0] + a * (bb[2] - bb[0]), bb[1] + b2 * (bb[3] - bb[1]), 6 + b2 * 14, 4 + a * 10); }
      g.restore();
    }
    for (const i of bin.bld) { if (destroyed.has(i)) continue; pathRings(g, vec.bld[i]); g.save(); g.translate(16, 19); g.fillStyle = 'rgba(0,0,0,0.30)'; g.fill('evenodd'); g.restore(); }
    for (const i of bin.bld) {
      if (destroyed.has(i)) continue;
      const rings = vec.bld[i], ri = Math.floor(Common.hash(i, 7, 9) * ROOFS.length), bb = vec.bbox.bld[i];
      const base = ROOFS[ri], bw = bb[2] - bb[0], bh = bb[3] - bb[1];
      pathRings(g, rings); g.save(); g.translate(7, 9); g.fillStyle = 'rgba(30,26,22,0.88)'; g.fill('evenodd'); g.restore();
      pathRings(g, rings); g.fillStyle = base; g.fill('evenodd');
      if (bw > 90 && bh > 90) {
        g.save(); pathRings(g, rings); g.clip('evenodd');
        const st = ROOF_STYLE[ri];
        if (st === 'metal') { g.fillStyle = 'rgba(0,0,0,0.14)'; for (let x = Math.ceil(bb[0] / 20) * 20; x < bb[2]; x += 20) g.fillRect(x, bb[1], 4, bh); }
        else if (st === 'tile') { g.fillStyle = 'rgba(0,0,0,0.18)'; for (let y = Math.ceil(bb[1] / 15) * 15; y < bb[3]; y += 15) g.fillRect(bb[0], y, bw, 2); }
        else if (st === 'gravel') { for (let k = 0; k < Math.min(120, bw * bh / 1800); k++) { const a = Common.hash(i, k, 3), b = Common.hash(k, i, 4); g.fillStyle = a > 0.5 ? 'rgba(255,255,255,0.14)' : 'rgba(0,0,0,0.12)'; g.fillRect(bb[0] + a * bw, bb[1] + b * bh, 5, 5); } }
        else { g.fillStyle = 'rgba(255,255,255,0.07)'; g.fillRect(bb[0], bb[1], bw, bh / 2); }
        g.restore();
        if (bw > 150 && bh > 150) {
          const n = Math.min(4, Math.floor(bw * bh / 40000) + 1);
          for (let k = 0; k < n; k++) {
            const ux = bb[0] + 30 + Common.hash(i, k, 5) * (bw - 100), uy = bb[1] + 30 + Common.hash(k, i, 6) * (bh - 100);
            g.fillStyle = 'rgba(0,0,0,0.3)'; g.fillRect(ux + 5, uy + 6, 40, 40); g.fillStyle = '#cfd2d6'; g.fillRect(ux, uy, 40, 40); g.fillStyle = '#9aa0a6'; g.fillRect(ux + 5, uy + 5, 30, 30); g.fillStyle = '#2d3238'; g.beginPath(); g.arc(ux + 20, uy + 20, 10, 0, 6.3); g.fill();
          }
        }
      }
      pathRings(g, rings); g.strokeStyle = 'rgba(0,0,0,0.4)'; g.lineWidth = 2; g.stroke();
      g.save(); g.translate(-1.5, -1.5); pathRings(g, rings); g.strokeStyle = 'rgba(255,255,255,0.28)'; g.lineWidth = 2; g.stroke(); g.restore();
    }
    // trees (same positions the server uses for collision)
    for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
      if (map[ty * W + tx] !== T.TREE) continue;
      for (const t of Common.treesOfTile(tx, ty)) {
        const jx = t.x, jy = t.y, rad = t.r;
        g.fillStyle = 'rgba(0,0,0,0.30)'; g.beginPath(); g.arc(jx + 12, jy + 14, rad, 0, 6.3); g.fill();
        g.fillStyle = '#244d22'; g.beginPath(); g.arc(jx, jy, rad + 2, 0, 6.3); g.fill();
        g.fillStyle = '#2f6a2c'; g.beginPath(); g.arc(jx - 2, jy - 2, rad - 4, 0, 6.3); g.fill();
        g.fillStyle = '#3f8a38'; g.beginPath(); g.arc(jx - 8, jy - 8, rad * 0.5, 0, 6.3); g.fill();
        g.fillStyle = 'rgba(255,255,255,0.15)'; g.beginPath(); g.arc(jx - 12, jy - 12, 5, 0, 6.3); g.fill();
      }
    }
    return cv;
  }
  function getChunk(cx, cy) {
    const k = cy * 100 + cx;
    let c = chunks.get(k);
    if (c) { chunks.delete(k); chunks.set(k, c); return c; }
    c = renderChunk(cx, cy);
    chunks.set(k, c);
    if (chunks.size > 70) chunks.delete(chunks.keys().next().value);
    return c;
  }

  // ---------- civilians, police, building damage ----------
  const npcs = new Map(), destroyed = new Set(), bdmg = new Map();
  let wanted = 0, prevOwner = {};
  const chain = [];
  const CIV_COL = [['#c0392b', '#e6685a'], ['#2980b9', '#5aa9dc'], ['#27ae60', '#5fd48c'], ['#e5b61a', '#ffe066'], ['#dfe4e6', '#ffffff'], ['#7f8c8d', '#aab7b8'], ['#8e44ad', '#b57ad0'], ['#d35400', '#f5873a']];
  const SHIRT = ['#e74c3c', '#3498db', '#2ecc71', '#f1c40f', '#ecf0f1', '#9b59b6', '#e67e22', '#34495e'];

  const SC = Common.SCALE, FT = Common.FOOT;
  function drawStruct(c, s, now, tint) {
    const D = SD[s.k], hw = D.w / 2, hh = D.h / 2, col = COMPANIES[s.co].color;
    c.save(); c.translate(s.x, s.y); c.rotate(s.a);
    if (s.k === 'wall' || s.k === 'armed') {
      const armed = s.k === 'armed';
      c.fillStyle = 'rgba(0,0,0,0.3)'; c.fillRect(-hw + 4, -hh + 6, D.w, D.h);
      const g = c.createLinearGradient(0, -hh, 0, hh);
      g.addColorStop(0, armed ? '#8c98a6' : '#bdb9ae'); g.addColorStop(0.5, armed ? '#5f6a77' : '#9d998e'); g.addColorStop(1, armed ? '#404953' : '#716d64');
      c.fillStyle = g; c.fillRect(-hw, -hh, D.w, D.h);
      c.strokeStyle = 'rgba(0,0,0,0.33)'; c.lineWidth = 1.4;
      for (let x = -hw + 20; x < hw; x += 20) { c.beginPath(); c.moveTo(x, -hh); c.lineTo(x, hh); c.stroke(); }
      c.beginPath(); c.moveTo(-hw, 0); c.lineTo(hw, 0); c.stroke();
      c.fillStyle = col; c.fillRect(-hw, -hh, D.w, 5); c.fillStyle = 'rgba(255,255,255,0.35)'; c.fillRect(-hw, -hh + 5, D.w, 2);
      c.strokeStyle = '#000'; c.lineWidth = 2.5; c.strokeRect(-hw, -hh, D.w, D.h);
      const lost = s.max ? 1 - s.hp / s.max : 0;
      if (lost > 0.25) { c.strokeStyle = 'rgba(0,0,0,0.65)'; c.lineWidth = 2; for (let k = 0; k < Math.floor(lost * 7); k++) { const x0 = (Common.hash(s.id | 0, k, 81) - 0.5) * D.w * 0.9, y0 = (Common.hash(k, s.id | 0, 82) - 0.5) * D.h; c.beginPath(); c.moveTo(x0, y0); c.lineTo(x0 + (Common.hash(k, 3, 83) - 0.5) * 30, y0 + (Common.hash(k, 4, 84) - 0.5) * 20); c.stroke(); } }
      if (armed) {
        c.save(); c.rotate(s.ta - s.a);
        c.fillStyle = '#2b3138'; c.beginPath(); c.arc(0, 0, 15, 0, 6.3); c.fill(); c.strokeStyle = '#000'; c.lineWidth = 2; c.stroke();
        c.strokeStyle = col; c.lineWidth = 3; c.beginPath(); c.arc(0, 0, 12.5, 0, 6.3); c.stroke();
        c.fillStyle = '#1b1f24'; c.fillRect(6, -3.6, 34, 7.2); c.fillStyle = '#4a525c'; c.fillRect(6, -3.6, 34, 2); c.fillStyle = '#0d0f12'; c.fillRect(36, -4.8, 6, 9.6);
        c.fillStyle = '#c0352f'; c.beginPath(); c.arc(0, 0, 5.5, 0, 6.3); c.fill(); c.strokeStyle = '#000'; c.lineWidth = 1.4; c.stroke();
        c.restore();
      }
    } else if (s.k === 'moat') {
      const ins = 9;
      c.fillStyle = '#7d6a45'; c.fillRect(-hw, -hh, D.w, D.h);
      c.fillStyle = 'rgba(0,0,0,0.18)'; for (let x = -hw + 6; x < hw; x += 17) { c.fillRect(x, -hh + 2, 6, 3); c.fillRect(x + 7, hh - 5, 6, 3); }
      const gw = c.createLinearGradient(0, -hh, 0, hh); gw.addColorStop(0, '#2c76ad'); gw.addColorStop(0.5, '#4299d4'); gw.addColorStop(1, '#245f8c');
      c.fillStyle = gw; c.fillRect(-hw, -hh + ins, D.w, D.h - ins * 2);
      c.strokeStyle = 'rgba(225,244,255,0.55)'; c.lineWidth = 2;
      for (let r = 0; r < 3; r++) { const yy = -hh + ins + 11 + r * 14; c.beginPath(); for (let x = -hw; x <= hw; x += 8) { const y2 = yy + Math.sin(now / 500 + (x + s.x) * 0.09 + r) * 2; if (x === -hw) c.moveTo(x, y2); else c.lineTo(x, y2); } c.stroke(); }
      c.strokeStyle = 'rgba(35,24,8,0.8)'; c.lineWidth = 3; c.beginPath(); c.moveTo(-hw, -hh + ins); c.lineTo(hw, -hh + ins); c.moveTo(-hw, hh - ins); c.lineTo(hw, hh - ins); c.stroke();
      c.fillStyle = col; c.fillRect(-hw, -hh, D.w, 3); c.fillRect(-hw, hh - 3, D.w, 3);
    } else { // mine
      c.fillStyle = 'rgba(0,0,0,0.3)'; c.beginPath(); c.arc(4, 6, hw, 0, 6.3); c.fill();
      const dg = c.createRadialGradient(0, 0, 8, 0, 0, hw); dg.addColorStop(0, '#82694a'); dg.addColorStop(1, '#4d3c28');
      c.fillStyle = dg; c.beginPath(); c.arc(0, 0, hw, 0, 6.3); c.fill(); c.strokeStyle = '#000'; c.lineWidth = 2.5; c.stroke();
      const pg = c.createRadialGradient(0, 0, 4, 0, 0, 29); pg.addColorStop(0, '#050403'); pg.addColorStop(1, '#2b2218');
      c.fillStyle = pg; c.beginPath(); c.arc(0, 0, 29, 0, 6.3); c.fill(); c.strokeStyle = '#000'; c.lineWidth = 2; c.stroke();
      c.strokeStyle = '#a07b48'; c.lineWidth = 3; c.beginPath(); c.moveTo(-hw + 2, -5); c.lineTo(-24, -5); c.moveTo(-hw + 2, 5); c.lineTo(-24, 5); c.stroke();
      c.strokeStyle = '#3d2f1e'; c.lineWidth = 6; c.beginPath(); c.moveTo(-31, -31); c.lineTo(31, 31); c.moveTo(31, -31); c.lineTo(-31, 31); c.stroke();
      c.strokeStyle = '#6a5233'; c.lineWidth = 2; c.stroke();
      c.fillStyle = '#c9a227'; c.beginPath(); c.arc(0, 0, 11, 0, 6.3); c.fill(); c.strokeStyle = '#000'; c.lineWidth = 2; c.stroke();
      c.strokeStyle = '#6e5611'; c.lineWidth = 2; for (let k = 0; k < 4; k++) { const an = k * Math.PI / 2 + now / 420; c.beginPath(); c.moveTo(0, 0); c.lineTo(Math.cos(an) * 9, Math.sin(an) * 9); c.stroke(); }
      c.fillStyle = '#ffd54f'; for (let k = 0; k < 5; k++) { c.beginPath(); c.arc((Common.hash(k, 5, 91) - 0.5) * 70, (Common.hash(5, k, 92) - 0.5) * 70 + 10, 2.2, 0, 6.3); c.fill(); }
      c.fillStyle = col; c.fillRect(hw - 22, -hw + 8, 14, 14); c.strokeStyle = '#000'; c.lineWidth = 2; c.strokeRect(hw - 22, -hw + 8, 14, 14);
      if (!tint) { c.save(); c.globalCompositeOperation = 'lighter'; const gl = c.createRadialGradient(0, 0, 0, 0, 0, 44); gl.addColorStop(0, `rgba(255,205,60,${0.22 + 0.1 * Math.sin(now / 300)})`); gl.addColorStop(1, 'rgba(255,160,0,0)'); c.fillStyle = gl; c.beginPath(); c.arc(0, 0, 44, 0, 6.3); c.fill(); c.restore(); }
    }
    if (tint) { c.globalAlpha *= 0.45; c.fillStyle = tint; if (s.k === 'mine') { c.beginPath(); c.arc(0, 0, hw, 0, 6.3); c.fill(); } else c.fillRect(-hw, -hh, D.w, D.h); }
    c.restore();
    if (!tint && D.hp && s.hp < s.max) {
      const f = Math.max(0, s.hp / s.max); c.fillStyle = '#000'; c.fillRect(s.x - 26, s.y - 40, 52, 7); c.fillStyle = f > 0.4 ? '#66ff66' : '#ff5252'; c.fillRect(s.x - 25, s.y - 39, 50 * f, 5);
    }
  }
  // role looks: a top-down head / gear layer drawn on the person sprite (forward = +x)
  function drawGear(c, role, col) {
    if (role === 'driver') { // armoured vest, shoulder plates, visored helmet
      c.fillStyle = '#3a4047'; c.fillRect(-3, -10.8, 6, 3.4); c.fillRect(-3, 7.4, 6, 3.4);
      c.fillStyle = '#4b525a'; c.beginPath(); c.arc(0, 0, 5.3, 0, 6.3); c.fill(); c.strokeStyle = '#000'; c.lineWidth = 0.7; c.stroke();
      c.fillStyle = '#8fd3ff'; c.beginPath(); c.moveTo(1.2, -3.6); c.lineTo(5, -2.4); c.lineTo(5, 2.4); c.lineTo(1.2, 3.6); c.closePath(); c.fill();
    } else if (role === 'scout') { // peaked cap, binoculars on the chest
      c.fillStyle = '#1d1d1d'; c.fillRect(2.4, -5.2, 3.6, 2.6); c.fillRect(2.4, 2.6, 3.6, 2.6);
      c.fillStyle = '#ece6cc'; c.beginPath(); c.arc(0, 0, 4.7, 0, 6.3); c.fill(); c.strokeStyle = '#000'; c.lineWidth = 0.6; c.stroke();
      c.fillStyle = '#2a2a2a'; c.fillRect(3.4, -2.8, 3.8, 5.6); c.fillStyle = col; c.fillRect(-4, -1, 3, 2);
    } else if (role === 'hacker') { // dark hood, laptop glowing on the back
      c.fillStyle = '#272c33'; c.fillRect(-9, -4.4, 5, 8.8); c.fillStyle = '#4dffd2'; c.fillRect(-8.2, -3.4, 3, 6.8);
      c.fillStyle = '#171b20'; c.beginPath(); c.arc(-0.3, 0, 5.5, 0, 6.3); c.fill(); c.strokeStyle = '#000'; c.lineWidth = 0.6; c.stroke();
      c.fillStyle = '#4dffd2'; c.fillRect(3.4, -2.2, 1.6, 1.2); c.fillRect(3.4, 1, 1.6, 1.2);
    } else if (role === 'medic') { // white cap with a red cross, medical backpack
      c.fillStyle = '#f2f2f2'; c.fillRect(-9, -4.6, 5, 9.2); c.fillStyle = '#d32f2f'; c.fillRect(-7.2, -0.9, 1.6, 1.8); c.fillRect(-7.8, -0.3, 2.8, 0.6);
      c.fillStyle = '#f7f7f7'; c.beginPath(); c.arc(0, 0, 5, 0, 6.3); c.fill(); c.strokeStyle = '#000'; c.lineWidth = 0.6; c.stroke();
      c.fillStyle = '#d32f2f'; c.fillRect(-1.1, -3.1, 2.2, 6.2); c.fillRect(-3.1, -1.1, 6.2, 2.2);
    } else { c.fillStyle = '#2a2018'; c.beginPath(); c.arc(-0.8, 0, 4.4, 1.2, 5.1); c.fill(); }
  }
  function drawPerson(c, e, isMe, portrait) {
    const col = COMPANIES[e.co].color, ph = e.walk || 0, st = e.moving ? Math.sin(ph) * 4 : 0;
    c.save(); c.translate(e.x, e.y); c.rotate(e.a); c.scale(e.sc || 1.7, e.sc || 1.7);
    c.fillStyle = 'rgba(0,0,0,0.3)'; c.beginPath(); c.ellipse(2, 3, 7, 11, 0, 0, 6.3); c.fill();
    c.fillStyle = '#1d1f24'; c.beginPath(); c.ellipse(st, -3.5, 3.6, 2.4, 0, 0, 6.3); c.fill(); c.beginPath(); c.ellipse(-st, 3.5, 3.6, 2.4, 0, 0, 6.3); c.fill();
    const g = c.createLinearGradient(0, -9, 0, 9); g.addColorStop(0, col); g.addColorStop(1, '#00000088');
    c.fillStyle = col; c.beginPath(); c.ellipse(0, 0, 5, 9.5, 0, 0, 6.3); c.fill(); c.fillStyle = g; c.fill();
    c.strokeStyle = 'rgba(0,0,0,0.6)'; c.lineWidth = 0.8; c.stroke();
    c.fillStyle = '#1b1b1b'; c.fillRect(3, 2.2, 15, 2.8); c.fillRect(2, 1.5, 5, 4.2);
    c.fillStyle = '#d9a982'; c.beginPath(); c.arc(4.5, 5, 1.8, 0, 6.3); c.fill(); c.beginPath(); c.arc(4, -5, 1.8, 0, 6.3); c.fill();
    c.fillStyle = '#d9a982'; c.beginPath(); c.arc(0, 0, 4.6, 0, 6.3); c.fill();
    drawGear(c, e.role, col);
    c.restore();
    if (portrait) return;
    c.textAlign = 'center'; c.font = 'bold 11px Trebuchet MS'; c.lineWidth = 3; c.strokeStyle = '#000'; c.fillStyle = isMe ? '#fff' : col;
    c.strokeText(e.name || 'You', e.x, e.y - 32); c.fillText(e.name || 'You', e.x, e.y - 32);
    const hpMax = ROLES[e.role].hp;
    if (e.hp < hpMax) { c.fillStyle = '#000'; c.fillRect(e.x - 17, e.y - 27, 34, 5); c.fillStyle = e.hp / hpMax > 0.4 ? '#66ff66' : '#ff5252'; c.fillRect(e.x - 16, e.y - 26, 32 * Math.max(0, e.hp) / hpMax, 3); }
  }
  let parked = new Map(); // id -> [x,y,a,co,role]
  const BOARD = 290; // must stay under the server's BOARD_RANGE (320)
  const hint = (t) => { banner = { text: t, color: '#ffd54f' }; bannerUntil = performance.now() + 1200; };
  // free base Striker of my team within r of me (tuple: id, x, y, a, co, hp, driver)
  function tankNear(r) {
    if (!my) return null;
    let best = null, bd = r;
    for (const t of tanks) { if (t[4] !== my.co || t[6]) continue; const d = Math.hypot(t[1] - my.x, t[2] - my.y); if (d < bd) { bd = d; best = t; } }
    return best;
  }
  function exitSpot(U, ox, oy, oa) {
    const side = U.wid * SC / 2 + FT.r + 6, back = U.len * SC / 2 + FT.r + 6;
    for (const [ang, d] of [[Math.PI / 2, side], [-Math.PI / 2, side], [Math.PI, back], [0, back]]) {
      const px = ox + Math.cos(oa + ang) * d, py = oy + Math.sin(oa + ang) * d;
      if (!Common.hitsSolid(px, py, FT.r)) return { x: px, y: py };
    }
    return null;
  }
  function toggleCar() {
    if (!my || !my.alive) return;
    if (my.veh) { // climb out of the Striker (server confirms, then we step out beside it)
      if (Math.abs(my.v) > 120) return hint('Slow down to get out');
      const sp = exitSpot(unit(my), my.x, my.y, my.a);
      if (!sp) return hint('No room to get out here');
      my.exitSpot = sp; send({ t: 'tk', on: 0 }); return;
    }
    const tk = tankNear(BOARD), cd = my.foot && my.car ? Math.hypot(my.x - my.car.x, my.y - my.car.y) : Infinity;
    if (tk && (!my.foot || Math.hypot(tk[1] - my.x, tk[2] - my.y) <= cd || cd >= 130)) {
      if (!my.foot && Math.abs(my.v) > 160) return hint('Slow down to board the Striker');
      send({ t: 'tk', on: 1, id: tk[0] }); return;
    }
    const R = ROLES[my.role];
    if (!my.foot) {
      if (Math.abs(my.v) > 120) return hint('Slow down to get out');
      const side = R.wid * SC / 2 + FT.r + 6, back = R.len * SC / 2 + FT.r + 6;
      for (const [ang, d] of [[Math.PI / 2, side], [-Math.PI / 2, side], [Math.PI, back], [0, back]]) {
        const px = my.x + Math.cos(my.a + ang) * d, py = my.y + Math.sin(my.a + ang) * d;
        if (Common.hitsSolid(px, py, FT.r)) continue;
        my.car = { x: my.x, y: my.y, a: my.a }; my.foot = true; my.v = 0; my.x = px; my.y = py; return;
      }
      hint('No room to get out here');
    } else if (my.car && cd < 130) {
      my.x = my.car.x; my.y = my.car.y; my.a = my.car.a; my.v = 0; my.foot = false; my.car = null;
    } else hint('Walk to your car or the base Striker and press E');
  }
  function drawCivCar(c, n) {
    const L = 34, Wd = 17, pal = CIV_COL[n.variant % 8];
    c.save(); c.translate(n.x, n.y); c.rotate(n.a); c.scale(SC, SC);
    c.save(); c.rotate(-n.a); c.translate(4, 5); c.rotate(n.a); c.fillStyle = 'rgba(0,0,0,0.3)'; rr(c, -L / 2, -Wd / 2, L, Wd, 5); c.fill(); c.restore();
    c.fillStyle = '#0c0c0c'; for (const wx of [-L * 0.3, L * 0.3]) { c.fillRect(wx - 5, -Wd / 2 - 2, 10, 3.5); c.fillRect(wx - 5, Wd / 2 - 1.5, 10, 3.5); }
    const gr = c.createLinearGradient(0, -Wd / 2, 0, Wd / 2); gr.addColorStop(0, pal[1]); gr.addColorStop(0.5, pal[0]); gr.addColorStop(1, '#00000055');
    c.fillStyle = pal[0]; rr(c, -L / 2, -Wd / 2, L, Wd, 5); c.fill(); c.fillStyle = gr; rr(c, -L / 2, -Wd / 2, L, Wd, 5); c.fill();
    c.strokeStyle = 'rgba(0,0,0,0.6)'; c.lineWidth = 1; c.stroke();
    const wg = c.createLinearGradient(0, -Wd / 2, 0, Wd / 2); wg.addColorStop(0, '#6f8ea8'); wg.addColorStop(1, '#16212b');
    c.fillStyle = wg; rr(c, L * 0.06, -Wd / 2 + 3, L * 0.2, Wd - 6, 2); c.fill(); rr(c, -L * 0.38, -Wd / 2 + 3, L * 0.12, Wd - 6, 2); c.fill();
    c.fillStyle = 'rgba(255,255,255,0.18)'; c.fillRect(-L * 0.22, -Wd / 2 + 3.5, L * 0.28, Wd - 7);
    c.fillStyle = '#fff3b0'; c.fillRect(L / 2 - 2.5, -Wd / 2 + 2, 2.5, 3.5); c.fillRect(L / 2 - 2.5, Wd / 2 - 5.5, 2.5, 3.5);
    c.fillStyle = '#c4271f'; c.fillRect(-L / 2, -Wd / 2 + 2, 2, 3.5); c.fillRect(-L / 2, Wd / 2 - 5.5, 2, 3.5);
    c.restore();
  }
  function drawCop(c, n, now) {
    const L = 38, Wd = 20;
    c.save(); c.translate(n.x, n.y); c.rotate(n.a); c.scale(SC, SC);
    c.save(); c.rotate(-n.a); c.translate(5, 6); c.rotate(n.a); c.fillStyle = 'rgba(0,0,0,0.32)'; rr(c, -L / 2, -Wd / 2, L, Wd, 6); c.fill(); c.restore();
    c.fillStyle = '#0c0c0c'; for (const wx of [-L * 0.3, L * 0.3]) { c.fillRect(wx - 5, -Wd / 2 - 2, 10, 4); c.fillRect(wx - 5, Wd / 2 - 2, 10, 4); }
    c.fillStyle = '#16181c'; rr(c, -L / 2, -Wd / 2, L, Wd, 6); c.fill();
    c.fillStyle = '#f2f2f2'; c.fillRect(-L * 0.28, -Wd / 2 + 1, L * 0.34, Wd - 2);
    c.strokeStyle = 'rgba(0,0,0,0.7)'; c.lineWidth = 1; rr(c, -L / 2, -Wd / 2, L, Wd, 6); c.stroke();
    const wg = c.createLinearGradient(0, -Wd / 2, 0, Wd / 2); wg.addColorStop(0, '#6f8ea8'); wg.addColorStop(1, '#16212b');
    c.fillStyle = wg; rr(c, L * 0.1, -Wd / 2 + 3.5, L * 0.18, Wd - 7, 2); c.fill(); rr(c, -L * 0.4, -Wd / 2 + 3.5, L * 0.1, Wd - 7, 2); c.fill();
    const fl = Math.floor(now / 140) % 2;
    c.fillStyle = fl ? '#ff2a2a' : '#2a5bff'; c.fillRect(-L * 0.08, -Wd / 2 + 2, 4.5, 7); c.fillStyle = fl ? '#2a5bff' : '#ff2a2a'; c.fillRect(-L * 0.08, Wd / 2 - 9, 4.5, 7);
    c.fillStyle = '#fff3b0'; c.fillRect(L / 2 - 3, -Wd / 2 + 2, 3, 4); c.fillRect(L / 2 - 3, Wd / 2 - 6, 3, 4);
    c.restore();
    c.save(); c.globalCompositeOperation = 'lighter';
    const gx = n.x - Math.sin(n.a) * 0, gy = n.y;
    const g1 = c.createRadialGradient(n.x, n.y, 0, n.x, n.y, 85); g1.addColorStop(0, fl ? 'rgba(255,40,40,0.5)' : 'rgba(50,100,255,0.5)'); g1.addColorStop(1, 'rgba(0,0,0,0)');
    c.fillStyle = g1; c.beginPath(); c.arc(n.x, n.y, 85, 0, 6.3); c.fill(); c.restore();
  }
  function drawPed(c, n) {
    c.save(); c.translate(n.x, n.y); c.rotate(n.a);
    c.fillStyle = 'rgba(0,0,0,0.3)'; c.beginPath(); c.ellipse(2, 3, 7, 5, 0, 0, 6.3); c.fill();
    c.fillStyle = SHIRT[n.variant % 8]; c.beginPath(); c.ellipse(0, 0, 4.5, 8, 0, 0, 6.3); c.fill();
    c.strokeStyle = 'rgba(0,0,0,0.5)'; c.lineWidth = 1; c.stroke();
    c.fillStyle = '#e0b48a'; c.beginPath(); c.arc(1.5, 0, 4, 0, 6.3); c.fill();
    c.fillStyle = ['#2b1d12', '#5a3a1a', '#b58a3c', '#111'][n.variant % 4]; c.beginPath(); c.arc(0.5, 0, 3.3, 0, 6.3); c.fill();
    c.restore();
  }
  function invalidateBuilding(i) {
    const bb = vec.bbox.bld[i]; if (!bb) return;
    for (let cy = Math.max(0, Math.floor((bb[1] - PADPX) / CHPX)); cy <= Math.floor((bb[3] + PADPX) / CHPX); cy++) for (let cx = Math.max(0, Math.floor((bb[0] - PADPX) / CHPX)); cx <= Math.floor((bb[2] + PADPX) / CHPX); cx++) chunks.delete(cy * 100 + cx);
  }
  // smoke, fire and small blasts on damaged buildings; HQs break down gradually
  function damageEffects(dt, now) {
    const near = (x, y) => Math.abs(x - camX) < 1700 && Math.abs(y - camY) < 1200;
    for (const [i, pct] of bdmg) {
      const bb = vec.bbox.bld[i]; if (!bb) continue;
      const cx = (bb[0] + bb[2]) / 2, cy = (bb[1] + bb[3]) / 2; if (!near(cx, cy)) continue;
      const f = pct / 100, rp = () => [bb[0] + Math.random() * (bb[2] - bb[0]), bb[1] + Math.random() * (bb[3] - bb[1])];
      if (Math.random() < dt * (2 + 10 * f)) { const [x, y] = rp(); parts.push({ k: 'smoke', x, y, vx: (Math.random() - 0.3) * 20, vy: -18, life: 1.6, max: 1.6, size: 8 + f * 8 }); }
      if (pct > 30 && Math.random() < dt * 8 * f) { const [x, y] = rp(); parts.push({ k: 'fire', x, y, vx: 0, vy: -26, life: 0.45, max: 0.45, size: 6 + f * 8 }); }
      if (pct > 60 && Math.random() < dt * 0.7 * f) { const [x, y] = rp(); explode(x, y, 0.4); }
    }
    for (const h of hqState) {
      const dmg = h[4] || 0; if (dmg < 8) continue;
      const g = Common.hqGeom(COMPANIES[h[0]]); if (!near(g.cx, g.cy)) continue;
      const f = dmg / 100, rp = () => [g.cx + (Math.random() - 0.5) * 460, g.cy + (Math.random() - 0.5) * 460];
      if (Math.random() < dt * (3 + 22 * f)) { const [x, y] = rp(); parts.push({ k: 'smoke', x, y, vx: (Math.random() - 0.3) * 24, vy: -22, life: 2.0, max: 2.0, size: 12 + f * 14 }); }
      if (dmg > 25 && Math.random() < dt * 14 * f) { const [x, y] = rp(); parts.push({ k: 'fire', x, y, vx: 0, vy: -30, life: 0.5, max: 0.5, size: 8 + f * 12 }); }
      if (dmg > 50 && Math.random() < dt * (0.5 + (dmg - 50) * 0.05)) { const [x, y] = rp(); explode(x, y, 0.45 + f * 0.6); }
    }
    for (let i = chain.length - 1; i >= 0; i--) { if (now >= chain[i].t) { explode(chain[i].x, chain[i].y, chain[i].sc); chain.splice(i, 1); } }
  }

  function drawHQ(c, co, owner, prog, byCo, dmg) {
    const g = Common.hqGeom(COMPANIES[co]);
    const col = COMPANIES[owner].color;
    const x = (g.x0 + 2) * TILE, y = (g.y0 + 2) * TILE, s = 4 * TILE;
    c.fillStyle = '#8f8c87'; c.fillRect(g.x0 * TILE, g.y0 * TILE, 8 * TILE, 8 * TILE);
    c.fillStyle = 'rgba(255,255,255,0.5)'; for (let k = 24; k < 8 * TILE - 24; k += 64) { c.fillRect(g.x0 * TILE + k, g.y0 * TILE + 40, 5, 90); c.fillRect(g.x0 * TILE + k, g.y0 * TILE + 8 * TILE - 130, 5, 90); }
    c.fillStyle = col; c.globalAlpha = 0.22; c.fillRect(g.x0 * TILE, g.y0 * TILE, 8 * TILE, 8 * TILE); c.globalAlpha = 1;
    c.strokeStyle = col; c.lineWidth = 9; c.setLineDash([50, 34]); c.strokeRect(g.x0 * TILE + 6, g.y0 * TILE + 6, 8 * TILE - 12, 8 * TILE - 12); c.setLineDash([]);
    c.fillStyle = '#2b2f36'; c.fillRect(x, y, s, s);
    c.fillStyle = col; c.fillRect(x + 16, y + 16, s - 32, s - 32);
    c.fillStyle = 'rgba(0,0,0,0.35)'; c.fillRect(x + 16, y + s - 40, s - 32, 22);
    if (dmg > 8) {
      c.fillStyle = `rgba(10,8,6,${Math.min(0.75, dmg / 130)})`; c.fillRect(x, y, s, s);
      c.strokeStyle = 'rgba(0,0,0,0.8)'; c.lineWidth = 4;
      for (let k = 0; k < Math.floor(dmg / 9); k++) { const a0 = Common.hash(co, k, 71) * s, b0 = Common.hash(k, co, 72) * s; c.beginPath(); c.moveTo(x + a0, y + b0); c.lineTo(x + a0 + (Common.hash(k, 1, 73) - 0.5) * 120, y + b0 + (Common.hash(k, 2, 74) - 0.5) * 120); c.stroke(); }
      if (dmg > 30) { c.save(); c.globalCompositeOperation = 'lighter'; for (let k = 0; k < Math.floor(dmg / 14); k++) { const px2 = x + Common.hash(co, k, 75) * s, py2 = y + Common.hash(k, co, 76) * s, fl = 0.5 + 0.5 * Math.sin(performance.now() / 120 + k * 3); const gg = c.createRadialGradient(px2, py2, 0, px2, py2, 46); gg.addColorStop(0, `rgba(255,170,60,${0.55 * fl})`); gg.addColorStop(1, 'rgba(255,60,0,0)'); c.fillStyle = gg; c.beginPath(); c.arc(px2, py2, 46, 0, 6.3); c.fill(); } c.restore(); }
    }
    c.fillStyle = '#fff'; c.font = 'bold 40px Trebuchet MS'; c.textAlign = 'center';
    c.fillText(COMPANIES[owner].name.toUpperCase(), g.cx, g.cy + 14);
    c.beginPath(); c.arc(g.cx, g.cy, Common.CAPTURE_RADIUS, 0, 6.3); c.strokeStyle = 'rgba(255,255,255,0.3)'; c.lineWidth = 5; c.stroke();
    if (prog > 0) {
      c.beginPath(); c.arc(g.cx, g.cy, Common.CAPTURE_RADIUS, -Math.PI / 2, -Math.PI / 2 + (prog / 100) * Math.PI * 2);
      c.strokeStyle = byCo >= 0 ? COMPANIES[byCo].color : '#ffd54f'; c.lineWidth = 18; c.stroke();
    }
  }

  function rr(c, x, y, w, h, r) { c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath(); }
  const BODY = { driver: ['#8a2a2a', '#b84a4a', '#561616'], scout: ['#d6d6d2', '#ffffff', '#9a9a96'], hacker: ['#363c45', '#5a626e', '#1c2026'], medic: ['#efefef', '#ffffff', '#b8b8b8'] };

  function drawCar(c, e, isMe, wreck) {
    const R = unit(e), col = COMPANIES[e.co].color, L = R.len, Wd = R.wid, now = performance.now();
    if (e.veh) { drawStriker(c, e, wreck); if (!wreck) drawTag(c, e, isMe, R, col, 52); return; }
    c.save(); c.translate(e.x, e.y); c.rotate(e.a); c.scale(SC, SC);
    // soft shadow
    c.save(); c.rotate(-e.a); c.translate(5, 6); c.rotate(e.a); c.fillStyle = 'rgba(0,0,0,0.33)'; rr(c, -L / 2, -Wd / 2, L, Wd, 6); c.fill(); c.restore();
    // wheels
    c.fillStyle = '#0c0c0c';
    for (const wx of [-L * 0.3, L * 0.3]) { c.fillRect(wx - 5, -Wd / 2 - 2, 10, 4); c.fillRect(wx - 5, Wd / 2 - 2, 10, 4); }
    // body with shading
    const pal = wreck ? ['#2b2a28', '#3a3836', '#161514'] : BODY[e.role];
    const gr = c.createLinearGradient(0, -Wd / 2, 0, Wd / 2);
    gr.addColorStop(0, pal[1]); gr.addColorStop(0.5, pal[0]); gr.addColorStop(1, pal[2]);
    c.fillStyle = gr; rr(c, -L / 2, -Wd / 2, L, Wd, 6); c.fill();
    c.strokeStyle = 'rgba(0,0,0,0.65)'; c.lineWidth = 1; c.stroke();
    if (!wreck) {
      // team colour: stripes down the sides + hood panel
      c.fillStyle = col; c.fillRect(-L / 2 + 3, -Wd / 2 + 1, L - 6, 2.5); c.fillRect(-L / 2 + 3, Wd / 2 - 3.5, L - 6, 2.5);
      c.globalAlpha = 0.85; c.fillRect(L * 0.3, -Wd / 2 + 4, L * 0.17, Wd - 8); c.globalAlpha = 1;
      // windows
      const wg = c.createLinearGradient(0, -Wd / 2, 0, Wd / 2); wg.addColorStop(0, '#6f8ea8'); wg.addColorStop(1, '#16212b');
      c.fillStyle = wg; rr(c, L * 0.06, -Wd / 2 + 3.5, L * 0.2, Wd - 7, 2); c.fill(); rr(c, -L * 0.4, -Wd / 2 + 3.5, L * 0.12, Wd - 7, 2); c.fill();
      c.fillStyle = 'rgba(255,255,255,0.35)'; c.fillRect(L * 0.1, -Wd / 2 + 5, 2, Wd - 12);
      // roof highlight
      c.fillStyle = 'rgba(255,255,255,0.18)'; c.fillRect(-L * 0.24, -Wd / 2 + 4, L * 0.28, Wd - 8);
      if (e.role === 'medic') {
        c.fillStyle = '#d32f2f'; c.fillRect(-L * 0.17, -1.8, 9, 3.6); c.fillRect(-L * 0.17 + 2.7, -4.5, 3.6, 9);
        const fl = Math.floor(now / 160) % 2;
        c.fillStyle = fl ? '#ff3b30' : '#2f6bff'; c.fillRect(-L * 0.02, -Wd / 2 + 2, 4, 6); c.fillStyle = fl ? '#2f6bff' : '#ff3b30'; c.fillRect(-L * 0.02, Wd / 2 - 8, 4, 6);
      } else if (e.role === 'hacker') {
        c.fillStyle = '#9aa0a6'; c.beginPath(); c.arc(-L * 0.14, 0, 4.5, 0, 6.3); c.fill(); c.strokeStyle = col; c.lineWidth = 1.5; c.stroke();
        c.fillStyle = col; c.fillRect(-L * 0.14, -0.7, 8, 1.4);
      } else if (e.role === 'driver') {
        c.fillStyle = '#25282c'; rr(c, L / 2 - 4, -Wd / 2 + 1, 4, Wd - 2, 1.5); c.fill();
        c.fillStyle = '#f4d35e'; c.fillRect(-L * 0.12, -Wd / 2 + 6, 3, 2); c.fillRect(-L * 0.12, Wd / 2 - 8, 3, 2);
      } else if (e.role === 'scout') {
        c.fillStyle = 'rgba(255,255,255,0.9)'; c.fillRect(-L / 2 + 3, -2.5, L - 6, 1.6); c.fillRect(-L / 2 + 3, 0.9, L - 6, 1.6);
      }
      // lights
      c.fillStyle = '#fff3b0'; c.fillRect(L / 2 - 3, -Wd / 2 + 2, 3, 4); c.fillRect(L / 2 - 3, Wd / 2 - 6, 3, 4);
      c.fillStyle = e.v < -5 ? '#ffd0d0' : '#c4271f'; c.fillRect(-L / 2, -Wd / 2 + 2, 2.5, 4); c.fillRect(-L / 2, Wd / 2 - 6, 2.5, 4);
    } else {
      c.fillStyle = 'rgba(0,0,0,0.5)'; c.fillRect(-L * 0.3, -Wd * 0.3, L * 0.5, Wd * 0.6);
    }
    c.restore();
    if (wreck) return;
    drawTag(c, e, isMe, R, col, 42);
  }
  function drawTag(c, e, isMe, R, col, dy) {
    c.textAlign = 'center';
    c.font = 'bold 11px Trebuchet MS'; c.lineWidth = 3; c.strokeStyle = '#000'; c.fillStyle = isMe ? '#fff' : col;
    c.strokeText(e.name || 'You', e.x, e.y - dy); c.fillText(e.name || 'You', e.x, e.y - dy);
    const hpMax = R.hp;
    if (e.hp < hpMax) { c.fillStyle = '#000'; c.fillRect(e.x - 21, e.y - dy + 5, 42, 6); c.fillStyle = e.hp / hpMax > 0.4 ? '#66ff66' : '#ff5252'; c.fillRect(e.x - 20, e.y - dy + 6, 40 * Math.max(0, e.hp) / hpMax, 4); }
  }

  // Striker: tracked hull, heavy cannon forward, missile pod (cone) in front of a curved slatted array at the rear
  function drawStriker(c, e, wreck) {
    const U = Common.VEHICLES.striker, col = COMPANIES[e.co].color, L = U.len, Wd = U.wid, tw = 10, now = performance.now();
    c.save(); c.translate(e.x, e.y); c.rotate(e.a); c.scale(SC, SC);
    c.save(); c.rotate(-e.a); c.translate(6, 7); c.rotate(e.a); c.fillStyle = 'rgba(0,0,0,0.36)'; rr(c, -L / 2, -Wd / 2, L, Wd, 6); c.fill(); c.restore();
    // tracks with links and road wheels
    for (const sy of [-1, 1]) {
      const ty = sy * (Wd / 2 - tw / 2);
      c.fillStyle = wreck ? '#171615' : '#1a1c1f'; rr(c, -L / 2, ty - tw / 2, L, tw, 4.5); c.fill();
      c.strokeStyle = 'rgba(0,0,0,0.85)'; c.lineWidth = 1; c.stroke();
      c.strokeStyle = 'rgba(135,140,146,0.42)'; c.lineWidth = 1;
      for (let x = -L / 2 + 3; x < L / 2 - 1; x += 3.2) { c.beginPath(); c.moveTo(x, ty - tw / 2 + 1); c.lineTo(x, ty + tw / 2 - 1); c.stroke(); }
      c.fillStyle = wreck ? '#2a2927' : '#3b4046';
      for (let k = 0; k < 5; k++) { c.beginPath(); c.arc(-L / 2 + 6.5 + k * (L - 13) / 4, ty, 2.7, 0, 6.3); c.fill(); }
    }
    // hull
    const pal = wreck ? ['#2b2a28', '#3a3836', '#161514'] : ['#59663f', '#7a8a58', '#323b24'];
    const hw = Wd - 2 * tw + 3, gr = c.createLinearGradient(0, -hw / 2, 0, hw / 2);
    gr.addColorStop(0, pal[1]); gr.addColorStop(0.5, pal[0]); gr.addColorStop(1, pal[2]);
    c.fillStyle = gr; rr(c, -L / 2 + 2, -hw / 2, L - 4, hw, 5); c.fill();
    c.strokeStyle = 'rgba(0,0,0,0.7)'; c.lineWidth = 1; c.stroke();
    if (wreck) { c.fillStyle = 'rgba(0,0,0,0.5)'; c.fillRect(-L * 0.25, -hw * 0.3, L * 0.5, hw * 0.6); c.restore(); return; }
    c.fillStyle = col; c.globalAlpha = 0.9; c.fillRect(L * 0.27, -hw / 2 + 2, 5, hw - 4); c.fillRect(-L / 2 + 4, -hw / 2 + 1.5, 4, hw - 3); c.globalAlpha = 1;
    // curved slatted array behind the pod
    const px = -L * 0.06;
    c.save(); c.translate(px, 0);
    c.fillStyle = '#23272c'; c.beginPath(); c.arc(0, 0, 17, Math.PI * 0.64, Math.PI * 1.36); c.arc(0, 0, 10.5, Math.PI * 1.36, Math.PI * 0.64, true); c.closePath(); c.fill();
    c.strokeStyle = '#8b949e'; c.lineWidth = 1;
    for (let k = 0; k <= 7; k++) { const a = Math.PI * (0.68 + k * 0.0914); c.beginPath(); c.moveTo(Math.cos(a) * 11.5, Math.sin(a) * 11.5); c.lineTo(Math.cos(a) * 16, Math.sin(a) * 16); c.stroke(); }
    c.restore();
    // cannon
    c.fillStyle = '#20242a'; rr(c, L * 0.02, -2.2, L * 0.6, 4.4, 1.5); c.fill();
    c.fillStyle = '#343a42'; c.fillRect(L * 0.58, -3.4, 6, 6.8);
    c.fillStyle = 'rgba(255,255,255,0.18)'; c.fillRect(L * 0.04, -1.6, L * 0.5, 1.1);
    // turret ring + missile pod seen from above (the cone)
    c.fillStyle = '#3b4251'; c.beginPath(); c.arc(px + 4, 0, 11, 0, 6.3); c.fill(); c.strokeStyle = col; c.lineWidth = 1.8; c.stroke();
    const cg = c.createRadialGradient(px + 3, -2, 0.5, px + 4, 0, 8); cg.addColorStop(0, '#ffe9b0'); cg.addColorStop(0.45, '#d9d9d6'); cg.addColorStop(1, '#6a7078');
    c.fillStyle = cg; c.beginPath(); c.arc(px + 4, 0, 7, 0, 6.3); c.fill(); c.strokeStyle = 'rgba(0,0,0,0.55)'; c.lineWidth = 0.9; c.stroke();
    c.fillStyle = '#e8541e'; c.beginPath(); c.arc(px + 4, 0, 2.1, 0, 6.3); c.fill();
    // lights
    const fl = Math.floor(now / 380) % 2; c.fillStyle = fl ? '#ffb84a' : '#7a4a10'; c.fillRect(-L / 2 + 1, -hw / 2 + 1, 2, 3); c.fillRect(-L / 2 + 1, hw / 2 - 4, 2, 3);
    c.fillStyle = '#fff3b0'; c.fillRect(L / 2 - 3, -hw / 2 + 1, 2.5, 3.5); c.fillRect(L / 2 - 3, hw / 2 - 4.5, 2.5, 3.5);
    c.restore();
  }

  // ---------- effects ----------
  const parts = [], wrecks = [];
  const scorch = [];
  function explode(x, y, sc = 1) {
    const nf = Math.round(28 * sc), ns = Math.round(16 * sc);
    for (let i = 0; i < nf; i++) { const a = Math.random() * 6.3, sp = (40 + Math.random() * 230) * (0.6 + sc * 0.4), l = 0.35 + Math.random() * 0.6; parts.push({ k: 'fire', x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, life: l, max: l, size: (4 + Math.random() * 8) * (0.7 + sc * 0.5) }); }
    for (let i = 0; i < ns; i++) { const a = Math.random() * 6.3, sp = 10 + Math.random() * 50, l = 1.0 + Math.random() * 1.2; parts.push({ k: 'smoke', x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 10, life: l, max: l, size: (7 + Math.random() * 9) * (0.7 + sc * 0.5) }); }
    parts.push({ k: 'blast', x, y, vx: 0, vy: 0, life: 0.28, max: 0.28, size: 70 * sc + 20 });
    spark(x, y);
    scorch.push({ x, y, r: 26 * sc + 10, t: performance.now() });
    if (scorch.length > 60) scorch.shift();
    if (my && Math.hypot(my.x - x, my.y - y) < 900) shake = Math.max(shake, 0.1 + 0.18 * sc);
  }
  function spark(x, y) { for (let i = 0; i < 7; i++) { const a = Math.random() * 6.3, sp = 80 + Math.random() * 180; parts.push({ k: 'spark', x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, life: 0.25, max: 0.25, size: 1.5 }); } }
  function flash(x, y) { parts.push({ k: 'flash', x, y, vx: 0, vy: 0, life: 0.06, max: 0.06, size: 13 }); }
  function stepParts(dt) {
    for (let i = parts.length - 1; i >= 0; i--) {
      const p = parts[i]; p.life -= dt;
      if (p.life <= 0) { parts.splice(i, 1); continue; }
      p.x += p.vx * dt; p.y += p.vy * dt; const d = Math.pow(p.k === 'smoke' ? 0.5 : 0.06, dt); p.vx *= d; p.vy *= d;
    }
    for (let i = wrecks.length - 1; i >= 0; i--) {
      const w = wrecks[i]; if (performance.now() - w.t > 9000) { wrecks.splice(i, 1); continue; }
      if (Math.random() < dt * 8) parts.push({ k: 'smoke', x: w.x + (Math.random() - 0.5) * 14, y: w.y + (Math.random() - 0.5) * 10, vx: (Math.random() - 0.5) * 12, vy: -14, life: 1.1, max: 1.1, size: 6 });
      if (Math.random() < dt * 5) parts.push({ k: 'fire', x: w.x + (Math.random() - 0.5) * 16, y: w.y + (Math.random() - 0.5) * 10, vx: 0, vy: -20, life: 0.35, max: 0.35, size: 5 });
    }
  }
  function drawParts(c) {
    for (const p of parts) {
      const k = Math.max(0, p.life / p.max);
      if (p.k === 'fire') { c.globalCompositeOperation = 'lighter'; c.fillStyle = `rgba(255,${Math.floor(70 + 160 * k)},${Math.floor(30 * k)},${0.9 * k})`; c.beginPath(); c.arc(p.x, p.y, p.size * (1.3 - k * 0.5), 0, 6.3); c.fill(); c.globalCompositeOperation = 'source-over'; }
      else if (p.k === 'smoke') { c.fillStyle = `rgba(28,28,30,${0.5 * k})`; c.beginPath(); c.arc(p.x, p.y, p.size * (2.2 - k), 0, 6.3); c.fill(); }
      else if (p.k === 'spark') { c.globalCompositeOperation = 'lighter'; c.fillStyle = `rgba(255,220,120,${k})`; c.fillRect(p.x - 1, p.y - 1, 2.5, 2.5); c.globalCompositeOperation = 'source-over'; }
      else if (p.k === 'blast') { c.globalCompositeOperation = 'lighter'; const rr2 = p.size * (1.15 - k * 0.9); const gg = c.createRadialGradient(p.x, p.y, 0, p.x, p.y, rr2); gg.addColorStop(0, `rgba(255,250,200,${0.9 * k})`); gg.addColorStop(0.5, `rgba(255,150,40,${0.6 * k})`); gg.addColorStop(1, 'rgba(255,60,0,0)'); c.fillStyle = gg; c.beginPath(); c.arc(p.x, p.y, rr2, 0, 6.3); c.fill(); c.globalCompositeOperation = 'source-over'; }
      else if (p.k === 'flash') { c.globalCompositeOperation = 'lighter'; c.fillStyle = 'rgba(255,240,170,0.9)'; c.beginPath(); c.arc(p.x, p.y, p.size * k + 4, 0, 6.3); c.fill(); c.globalCompositeOperation = 'source-over'; }
    }
  }
  function drawHeadlights(c, e) {
    const len = 300 + Math.max(0, e.v || 0) * 0.25;
    c.save(); c.translate(e.x, e.y); c.rotate(e.a); c.globalCompositeOperation = 'lighter';
    const g = c.createRadialGradient(18, 0, 4, 18 + len * 0.5, 0, len);
    g.addColorStop(0, 'rgba(255,244,190,0.20)'); g.addColorStop(1, 'rgba(255,244,190,0)');
    c.fillStyle = g; c.beginPath(); c.moveTo(16, -5); c.lineTo(16 + len, -len * 0.38); c.lineTo(16 + len, len * 0.38); c.lineTo(16, 5); c.closePath(); c.fill();
    c.restore();
  }
  let prevBullets = new Map();

  const PING_COL = ['#4fc3f7', '#ff5252', '#ffd54f'];

  // ---------- business signs (names + stylized brand badges from OpenStreetMap) ----------
  const BRAND = { 'Starbucks': '#00704a', 'Tim Hortons': '#c8102e', 'Subway': '#008c15', 'McDonald\'s': '#da291c', 'A&W': '#8b1a10', 'KFC': '#e4002b', 'Costco': '#e31837', 'Canada Post': '#d52b1e',
    'RBC': '#005daa', 'BMO': '#0079c1', 'TD': '#2db928', 'CIBC': '#a6192e', 'Scotiabank': '#ec111a', 'Shoppers Drug Mart': '#e4002b', 'Pharmasave': '#00a651', 'Esso': '#0033a0', 'Shell': '#fbce07', 'Petro-Canada': '#e4002b',
    'Dollarama': '#ffc20e', 'Save-On-Foods': '#e4002b', 'IGA': '#e31837', 'Best Buy': '#0046be', 'Domino\'s': '#006491', 'Pita Pit': '#8dc63f', 'Blenz Coffee': '#2c5234', 'Circle K': '#e4002b', 'Booster Juice': '#f47b20', 'Safeway': '#e31837', 'Walmart': '#0071ce', 'Home Depot': '#f96302', 'Canadian Tire': '#e31837' };
  const KCOL = { food: '#d9622b', cafe: '#8a5a3c', bar: '#7a3e8e', bank: '#1f6fb5', health: '#2aa36b', fuel: '#d8372f', shop: '#2f8fbf', beauty: '#c0628f', fun: '#b8923a', hotel: '#4a67b8', school: '#5a7d8c', post: '#c0392b', church: '#7b6f8a', car: '#68707a' };
  const KGLYPH = { food: '\u{1F374}', cafe: '\u2615', bar: '\u{1F37A}', bank: '$', health: '+', fuel: '\u26FD', shop: '\u{1F6D2}', beauty: '\u2702', fun: '\u{1F3AC}', hotel: 'H', school: '\u{1F4DA}', post: '\u2709', church: '\u271D', car: '\u{1F697}' };
  const initials = (n) => { const w = n.replace(/[^A-Za-z0-9& ]/g, '').split(/\s+/).filter(Boolean); return (w.length > 1 ? w[0][0] + w[1][0] : (w[0] || '?').slice(0, 2)).toUpperCase(); };
  function drawBiz(c, now) {
    if (!POIS.length || zoom < 0.5) return;
    const inv = 1 / zoom, vw = innerWidth / zoom, vh = innerHeight / zoom;
    const L = camX - vw / 2 - 150, R = camX + vw / 2 + 150, Tp = camY - vh / 2 - 100, B = camY + vh / 2 + 100;
    const used = []; const showLabel = zoom >= 0.7;
    c.save(); c.textAlign = 'left'; c.textBaseline = 'middle';
    // brands first so they win overlap checks
    for (let pass = 0; pass < 2; pass++) for (const p of POIS) {
      if (p[4] !== (pass === 0 ? 1 : 0)) continue;
      const x = p[2], y = p[3]; if (x < L || x > R || y < Tp || y > B) continue;
      const ti = ((y / TILE) | 0) * W + ((x / TILE) | 0); if (!explored[ti]) continue;
      let clash = false; const ww = (showLabel ? 40 + p[0].length * 6.6 : 30) * inv;
      for (const u of used) if (x < u[0] + u[2] + 8 * inv && u[0] < x + ww + 8 * inv && Math.abs(u[1] - y) < 22 * inv) { clash = true; break; }
      if (clash) continue; used.push([x, y, ww]);
      const col = BRAND[p[0]] || KCOL[p[1]] || '#555', r = 13 * inv;
      c.shadowColor = 'rgba(0,0,0,0.55)'; c.shadowBlur = 6 * inv; c.shadowOffsetY = 2 * inv;
      c.fillStyle = '#fff'; c.beginPath(); c.arc(x, y, r + 2 * inv, 0, 6.3); c.fill();
      c.shadowColor = 'transparent'; c.fillStyle = col; c.beginPath(); c.arc(x, y, r, 0, 6.3); c.fill();
      c.fillStyle = (col === '#fbce07' || col === '#ffc20e' || col === '#8dc63f') ? '#222' : '#fff'; c.textAlign = 'center';
      if (BRAND[p[0]]) { c.font = `bold ${(p[0].length > 3 ? 11 : 12) * inv}px Trebuchet MS, sans-serif`; c.fillText(p[0].length <= 3 ? p[0] : initials(p[0]), x, y + 1 * inv); }
      else { c.font = `${12 * inv}px sans-serif`; c.fillText(KGLYPH[p[1]] || initials(p[0]), x, y + 1 * inv); }
      if (showLabel) {
        c.font = `bold ${11 * inv}px Trebuchet MS, sans-serif`; c.textAlign = 'left';
        const w = c.measureText(p[0]).width, px = x + r + 5 * inv, h = 16 * inv;
        c.fillStyle = 'rgba(15,18,24,0.78)'; c.beginPath(); c.roundRect(px - 4 * inv, y - h / 2, w + 8 * inv, h, 4 * inv); c.fill();
        c.fillStyle = '#fff'; c.fillText(p[0], px, y + 1 * inv);
      }
    }
    c.restore();
  }
  function drawPings(c, now) {
    pings = pings.filter((p) => now - p.t < 8000);
    for (const p of pings) {
      const age = (now - p.t) / 1000, col = PING_COL[p.k];
      c.strokeStyle = col; c.lineWidth = 4;
      c.beginPath(); c.arc(p.x, p.y, 14 + (age % 1) * 40, 0, 6.3); c.globalAlpha = 1 - (age % 1); c.stroke(); c.globalAlpha = 1;
      c.fillStyle = col; c.beginPath(); c.moveTo(p.x, p.y - 4); c.lineTo(p.x - 12, p.y - 30); c.lineTo(p.x + 12, p.y - 30); c.fill();
      c.font = 'bold 12px Trebuchet MS'; c.textAlign = 'center'; c.lineWidth = 3; c.strokeStyle = '#000';
      c.strokeText(p.n, p.x, p.y - 36); c.fillStyle = '#fff'; c.fillText(p.n, p.x, p.y - 36);
    }
  }

  // dim layer: areas that are explored but not currently seen by anyone on your team
  const dimC = document.createElement('canvas'), dimX = dimC.getContext('2d');
  function drawDim() {
    dimC.width = canvas.width; dimC.height = canvas.height;
    dimX.setTransform(1, 0, 0, 1, 0, 0);
    dimX.fillStyle = 'rgba(0,0,10,0.5)'; dimX.fillRect(0, 0, dimC.width, dimC.height);
    dimX.globalCompositeOperation = 'destination-out';
    const mates = [my, ...[...others.values()].filter((o) => o.co === my.co)];
    for (const m of mates) {
      if (m.alive === false) continue;
      const r = unit(m).vision * (m.foot ? FT.vis : 1) * zoom * dpr;
      const sx = ((m.x - camX) * zoom + innerWidth / 2) * dpr, sy = ((m.y - camY) * zoom + innerHeight / 2) * dpr;
      const gr = dimX.createRadialGradient(sx, sy, r * 0.6, sx, sy, r);
      gr.addColorStop(0, 'rgba(0,0,0,1)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
      dimX.fillStyle = gr; dimX.beginPath(); dimX.arc(sx, sy, r, 0, 6.3); dimX.fill();
    }
    dimX.globalCompositeOperation = 'source-over';
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(dimC, 0, 0);
  }

  // ---------- main loop ----------
  let lastT = performance.now(), sendT = 0;
  function frame(now) {
    requestAnimationFrame(frame);
    const dt = Math.min(0.05, (now - lastT) / 1000); lastT = now;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    if (!my) return;

    // input + physics (client authoritative for own car)
    const R = unit(my);
    let th = 0, st = 0;
    if (keys.has('w') || keys.has('arrowup')) th += 1;
    if (keys.has('s') || keys.has('arrowdown')) th -= 1;
    if (keys.has('d') || keys.has('arrowright')) st += 1;
    if (keys.has('a') || keys.has('arrowleft')) st -= 1;
    if (touchStick.x || touchStick.y) {
      let d = touchStick.x * 0 + 0;
      const targ = Math.atan2(touchStick.y, touchStick.x), mag = Math.hypot(touchStick.x, touchStick.y);
      d = Math.atan2(Math.sin(targ - my.a), Math.cos(targ - my.a));
      if (mag > 0.25) { st = Math.max(-1, Math.min(1, d * 2)) * (my.v < -5 ? -1 : 1); th = Math.abs(d) > 2.2 ? -1 : Math.min(1, mag * 1.3); }
    }
    const firing = keys.has(' ') || fireHeld;
    if (my.alive && my.foot) {
      let mx = 0, mz = 0;
      if (keys.has('w') || keys.has('arrowup')) mz -= 1;
      if (keys.has('s') || keys.has('arrowdown')) mz += 1;
      if (keys.has('d') || keys.has('arrowright')) mx += 1;
      if (keys.has('a') || keys.has('arrowleft')) mx -= 1;
      mx += touchStick.x; mz += touchStick.y;
      const mm = Math.hypot(mx, mz); if (mm > 1) { mx /= mm; mz /= mm; }
      const nx = my.x + mx * FT.max * dt, ny = my.y + mz * FT.max * dt;
      if (!Common.hitsSolid(nx, ny, FT.r)) { my.x = nx; my.y = ny; }
      else if (!Common.hitsSolid(nx, my.y, FT.r)) my.x = nx;
      else if (!Common.hitsSolid(my.x, ny, FT.r)) my.y = ny;
      my.v = 0; my.moving = mm > 0.1; if (my.moving) my.walk = (my.walk || 0) + dt * 11;
      if (mouse.moved) { const w = screenToWorld(mouse.x, mouse.y); my.a = Math.atan2(w.y - my.y, w.x - my.x); }
      else if (mm > 0.1) my.a = Math.atan2(mz, mx);
    } else if (my.alive) {
      Common.stepCar(my, { th, st }, dt, R);
      // soft collisions with visible cars
      for (const o of others.values()) {
        if (!o.alive || o.foot) continue;
        const dx = my.x - o.x, dy = my.y - o.y, d = Math.hypot(dx, dy), rr = R.r + unit(o).r;
        if (d < rr && d > 0.01) {
          const nx = my.x + (dx / d) * (rr - d), ny = my.y + (dy / d) * (rr - d);
          if (!Common.hitsSolid(nx, ny, R.r)) { my.x = nx; my.y = ny; }
          my.v *= 0.9;
        }
      }
    } else my.v = 0;
    sendT -= dt;
    if (sendT <= 0) { sendT = 0.05; send({ t: 'st', ep: my.ep | 0, x: my.x, y: my.y, a: my.a, v: my.v, f: my.alive && firing ? 1 : 0, ft: my.foot ? 1 : 0, cx: my.car ? my.car.x : 0, cy: my.car ? my.car.y : 0, ca: my.car ? my.car.a : 0 }); }

    // interpolate others
    for (const o of others.values()) {
      o.moving = Math.hypot(o.tx - o.x, o.ty - o.y) > 1.5; if (o.moving) o.walk = (o.walk || 0) + dt * 11;
      o.x += (o.tx - o.x) * Math.min(1, dt * 14); o.y += (o.ty - o.y) * Math.min(1, dt * 14);
      o.a += Math.atan2(Math.sin(o.ta - o.a), Math.cos(o.ta - o.a)) * Math.min(1, dt * 14);
    }

    // camera: locked on the car so it stays in the centre of the screen
    camX = my.x; camY = my.y; camReady = true;
    if (shake > 0) shake -= dt;
    const sx = shake > 0 ? (Math.random() - 0.5) * 12 : 0, sy = shake > 0 ? (Math.random() - 0.5) * 12 : 0;

    // world
    const s = zoom * dpr;
    ctx.setTransform(s, 0, 0, s, (innerWidth / 2 - camX * zoom + sx) * dpr, (innerHeight / 2 - camY * zoom + sy) * dpr);
    const vw = innerWidth / zoom, vh = innerHeight / zoom;
    const x0 = Math.max(0, Math.floor((camX - vw / 2) / CHPX)), x1 = Math.min(Math.ceil(W / CH) - 1, Math.floor((camX + vw / 2) / CHPX));
    const y0 = Math.max(0, Math.floor((camY - vh / 2) / CHPX)), y1 = Math.min(Math.ceil(H / CH) - 1, Math.floor((camY + vh / 2) / CHPX));
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    for (let cy = y0; cy <= y1; cy++) for (let cx = x0; cx <= x1; cx++) {
      // skip fully unexplored chunks (cheap check on mask)
      ctx.drawImage(getChunk(cx, cy), cx * CHPX - PADPX, cy * CHPX - PADPX, CHPX + 2 * PADPX, CHPX + 2 * PADPX);
    }
    // HQ overlays (known only)
    for (const h of hqState) drawHQ(ctx, h[0], h[1], h[2], h[3], h[4] || 0);
    for (const o of structs.values()) {
      if (Math.abs(o.x - camX) > vw / 2 + 120 || Math.abs(o.y - camY) > vh / 2 + 120) continue;
      if (o.k === 'armed') o.ta += Math.atan2(Math.sin(o.tta - o.ta), Math.cos(o.tta - o.ta)) * Math.min(1, dt * 14);
      drawStruct(ctx, o, now);
    }
    updateGhost();
    if (ghost) {
      ctx.save(); ctx.lineWidth = 4; ctx.setLineDash([26, 22]); ctx.strokeStyle = 'rgba(255,255,255,0.28)';
      for (const hq of ownedHqs()) { ctx.beginPath(); ctx.arc(hq.x, hq.y, Common.BUILD_RADIUS, 0, 6.3); ctx.stroke(); }
      if (buildKind === 'armed') { ctx.strokeStyle = 'rgba(255,90,70,0.5)'; ctx.beginPath(); ctx.arc(ghost.x, ghost.y, SD.armed.range, 0, 6.3); ctx.stroke(); }
      ctx.restore();
      ctx.globalAlpha = 0.7; drawStruct(ctx, { k: buildKind, co: my.co, x: ghost.x, y: ghost.y, a: ghost.a, ta: ghost.a, hp: 1, max: 1 }, now, ghost.why ? 'rgba(255,40,40,1)' : 'rgba(60,255,90,1)'); ctx.globalAlpha = 1;
    }
    // scorch marks left by explosions
    for (let i = scorch.length - 1; i >= 0; i--) {
      const m = scorch[i], age = (now - m.t) / 1000;
      if (age > 12) { scorch.splice(i, 1); continue; }
      const gg = ctx.createRadialGradient(m.x, m.y, 0, m.x, m.y, m.r);
      gg.addColorStop(0, `rgba(10,8,6,${0.5 * (1 - age / 12)})`); gg.addColorStop(1, 'rgba(10,8,6,0)');
      ctx.fillStyle = gg; ctx.beginPath(); ctx.arc(m.x, m.y, m.r, 0, 6.3); ctx.fill();
    }
    // bullets
    const bdt = (now - bulletsAt) / 1000;
    for (const b of bullets) {
      const bx = b[0] + b[2] * bdt, by = b[1] + b[3] * bdt;
      const sp = Math.hypot(b[2], b[3]) || 1, ux = b[2] / sp, uy = b[3] / sp;
      ctx.globalCompositeOperation = 'lighter';
      const tr = ctx.createLinearGradient(bx, by, bx - ux * 70, by - uy * 70);
      tr.addColorStop(0, 'rgba(255,200,90,0.9)'); tr.addColorStop(1, 'rgba(255,90,0,0)');
      ctx.strokeStyle = tr; ctx.lineWidth = b[6] ? 11 : 6; ctx.lineCap = 'round'; ctx.beginPath(); ctx.moveTo(bx, by); ctx.lineTo(bx - ux * (b[6] ? 120 : 70), by - uy * (b[6] ? 120 : 70)); ctx.stroke();
      const gl = ctx.createRadialGradient(bx, by, 0, bx, by, b[6] ? 26 : 16); gl.addColorStop(0, 'rgba(255,255,220,1)'); gl.addColorStop(1, 'rgba(255,170,60,0)');
      ctx.fillStyle = gl; ctx.beginPath(); ctx.arc(bx, by, b[6] ? 26 : 16, 0, 6.3); ctx.fill();
      ctx.globalCompositeOperation = 'source-over';
      ctx.fillStyle = b[4] === 4 ? '#7fb8ff' : COMPANIES[b[4]].color; ctx.beginPath(); ctx.arc(bx, by, 3, 0, 6.3); ctx.fill();
    }
    // animated water shimmer
    {
      const tx0 = Math.max(0, Math.floor((camX - vw / 2) / TILE)), tx1 = Math.min(W - 1, Math.ceil((camX + vw / 2) / TILE));
      const ty0 = Math.max(0, Math.floor((camY - vh / 2) / TILE)), ty1 = Math.min(H - 1, Math.ceil((camY + vh / 2) / TILE));
      ctx.fillStyle = '#fff';
      for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
        if (map[ty * W + tx] !== T.WATER) continue;
        const hh = Common.hash(tx, ty, 21); if (hh < 0.45) continue;
        const ph = now / 700 + tx * 0.9 + ty * 1.7;
        ctx.globalAlpha = 0.07 + 0.09 * (0.5 + 0.5 * Math.sin(ph));
        for (let q = 0; q < 3; q++) ctx.fillRect(tx * TILE + 10 + q * 30 + Math.sin(ph * 0.7 + q) * 14 + hh * 20, ty * TILE + 14 + ((hh * 77 + q * 41) % 90), 28 + hh * 24, 4);
      }
      ctx.globalAlpha = 1;
    }
    // headlights, wrecks, cars, effects
    for (const o of others.values()) if (o.alive && !o.foot) drawHeadlights(ctx, o);
    if (my.alive && !my.foot) drawHeadlights(ctx, my);
    for (const n of npcs.values()) {
      n.x += (n.tx - n.x) * Math.min(1, dt * 12); n.y += (n.ty - n.y) * Math.min(1, dt * 12);
      n.a += Math.atan2(Math.sin(n.ta - n.a), Math.cos(n.ta - n.a)) * Math.min(1, dt * 12);
    }
    for (const n of npcs.values()) if (n.type === 1) drawPed(ctx, n);
    for (const n of npcs.values()) { if (n.type === 2) drawHeadlights(ctx, n); }
    for (const w of wrecks) drawCar(ctx, w, false, true);
    for (const n of npcs.values()) { if (n.type === 0) drawCivCar(ctx, n); else if (n.type === 2) drawCop(ctx, n, now); }
    for (const t of tanks) { // base Strikers standing empty (also mine while I step out and the server confirms)
      if (t[6] && !(t[6] === my.id && my.foot)) continue;
      drawCar(ctx, { x: t[1], y: t[2], a: t[3], co: t[4], role: 'driver', veh: 'striker', hp: 9999, v: 0, name: ' ' }, false);
      if (t[5] < Common.VEHICLES.striker.hp) { const f = t[5] / Common.VEHICLES.striker.hp; ctx.fillStyle = '#000'; ctx.fillRect(t[1] - 21, t[2] - 52, 42, 6); ctx.fillStyle = f > 0.4 ? '#66ff66' : '#ff5252'; ctx.fillRect(t[1] - 20, t[2] - 51, 40 * f, 4); }
      if (my.alive && !my.veh && t[4] === my.co && Math.hypot(my.x - t[1], my.y - t[2]) < BOARD) {
        const pu = 0.6 + 0.4 * Math.sin(now / 160);
        ctx.strokeStyle = `rgba(255,235,120,${pu})`; ctx.lineWidth = 3; ctx.beginPath(); ctx.arc(t[1], t[2], 62, 0, 6.3); ctx.stroke();
        ctx.fillStyle = '#000'; ctx.fillRect(t[1] - 12, t[2] - 92, 24, 20); ctx.fillStyle = '#ffe97a'; ctx.font = 'bold 15px Trebuchet MS'; ctx.textAlign = 'center'; ctx.fillText('E', t[1], t[2] - 77);
        ctx.font = 'bold 11px Trebuchet MS'; ctx.lineWidth = 3; ctx.strokeStyle = '#000'; ctx.fillStyle = '#fff'; ctx.strokeText('STRIKER', t[1], t[2] - 97); ctx.fillText('STRIKER', t[1], t[2] - 97);
      }
    }
    for (const q of parked.values()) drawCar(ctx, { x: q[0], y: q[1], a: q[2], co: q[3], role: q[4], hp: 9999, v: 0, name: ' ' }, false);
    if (my.alive && (my.foot || my.veh) && my.car) {
      drawCar(ctx, { ...my.car, co: my.co, role: my.role, hp: 9999, v: 0, name: ' ' }, false);
      if (my.foot && Math.hypot(my.x - my.car.x, my.y - my.car.y) < 130) {
        const pu = 0.6 + 0.4 * Math.sin(now / 160);
        ctx.strokeStyle = `rgba(255,235,120,${pu})`; ctx.lineWidth = 3; ctx.beginPath(); ctx.arc(my.car.x, my.car.y, 46, 0, 6.3); ctx.stroke();
        ctx.fillStyle = '#000'; ctx.fillRect(my.car.x - 12, my.car.y - 66, 24, 20); ctx.fillStyle = '#ffe97a'; ctx.font = 'bold 15px Trebuchet MS'; ctx.textAlign = 'center'; ctx.fillText('E', my.car.x, my.car.y - 51);
      }
    }
    for (const o of others.values()) if (o.alive) { if (o.foot) drawPerson(ctx, o, false); else drawCar(ctx, o, false); }
    if (my.alive) { if (my.foot) drawPerson(ctx, { ...my, name: $('name').value }, true); else drawCar(ctx, { ...my, name: $('name').value }, true); }
    stepParts(dt); damageEffects(dt, now); drawParts(ctx);
    drawBiz(ctx, now);
    drawPings(ctx, now);

    // dim memory + fog
    // explored areas stay fully lit; only never-seen tiles are black
    ctx.setTransform(s, 0, 0, s, (innerWidth / 2 - camX * zoom + sx) * dpr, (innerHeight / 2 - camY * zoom + sy) * dpr);
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(fogB, 0, 0, W * TILE, H * TILE);
    // death overlay
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (!my.alive) {
      ctx.fillStyle = 'rgba(120,0,0,0.35)'; ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#fff'; ctx.font = `bold ${36 * dpr}px Trebuchet MS`; ctx.textAlign = 'center';
      ctx.fillText(`WASTED — respawn in ${respawnIn}s`, canvas.width / 2, canvas.height / 2);
    }

    updateHud(now);
    drawMini(now);
  }

  const hqEl = $('hqs'), rosterEl = $('roster');
  let hudT = 0;
  function updateHud() {
    $('stars').textContent = wanted ? '\u2605'.repeat(wanted) + '\u2606'.repeat(4 - wanted) : '';
    document.body.classList.toggle('wanted', wanted > 0);
    for (let i = 0; i < 5; i++) if (res[i] !== resShown[i]) {
      const el = $('res-' + RESK[i]).lastChild; el.textContent = res[i]; resShown[i] = res[i];
      const box = el.parentNode; box.classList.add('pop'); setTimeout(() => box.classList.remove('pop'), 220);
      document.querySelectorAll('#infraList .item').forEach((it) => {
        it.classList.toggle('no', !canAfford(SD[it.dataset.k]));
        it.querySelectorAll('.cost span').forEach((sp) => sp.classList.toggle('lack', res[RESK.indexOf(sp.dataset.r)] < +sp.dataset.v));
      });
    }
    $('hpBar').style.width = Math.max(0, Math.min(100, my.hp / unit(my).hp * 100)) + '%';
    if (banner) { const b = $('banner'); b.textContent = banner.text; b.style.color = banner.color; b.classList.toggle('hidden', performance.now() > bannerUntil); }
    else $('banner').classList.add('hidden');
    // capture indicator: any known HQ within radius
    let cap = null;
    for (const h of hqState) {
      const g = Common.hqGeom(COMPANIES[h[0]]);
      if (Math.hypot(my.x - g.cx, my.y - g.cy) < Common.CAPTURE_RADIUS) cap = h;
    }
    const capEl = $('capture');
    if (cap && (cap[1] !== my.co || cap[2] > 0)) {
      capEl.classList.remove('hidden');
      $('capLabel').textContent = cap[1] === my.co ? `DEFENDING ${COMPANIES[cap[1]].name.toUpperCase()} HQ` : `CAPTURING ${COMPANIES[cap[1]].name.toUpperCase()} HQ`;
      $('capBar').style.width = cap[2] + '%';
    } else capEl.classList.add('hidden');
    if (performance.now() - hudT < 250) return;
    hudT = performance.now();
    hqEl.innerHTML = '<div style="color:#ddd">HEADQUARTERS</div>' + COMPANIES.map((c) => {
      const h = hqState.find((x) => x[0] === c.id);
      return h ? `<div style="color:${COMPANIES[h[1]].color}">${c.where}: ${COMPANIES[h[1]].name}${h[2] > 0 ? ' (' + h[2] + '%)' : ''}</div>` : `<div style="color:#777">??? unexplored</div>`;
    }).join('');
    const mates = [{ name: $('name').value + ' (you)', role: my.role, veh: my.veh, hp: my.hp, alive: my.alive }, ...[...others.values()].filter((o) => o.co === my.co)];
    rosterEl.innerHTML = mates.map((m) => `<div class="r"><span class="dot" style="background:${m.alive ? COMPANIES[my.co].color : '#555'}"></span>${m.name} · ${m.veh ? 'Striker' : ROLES[m.role].name} · ${m.alive ? Math.round(m.hp) : 'down'}</div>`).join('');
  }

  function drawMini(now) {
    mctx.setTransform(1, 0, 0, 1, 0, 0);
    mctx.fillStyle = '#000'; mctx.fillRect(0, 0, 190, 190);
    const k = 190 / W;
    mctx.imageSmoothingEnabled = false;
    mctx.drawImage(mmC, 0, 0, 190, 190);
    const P = (x, y) => [x / TILE * k, y / TILE * k];
    for (const h of hqState) {
      const g = Common.hqGeom(COMPANIES[h[0]]); const [x, y] = P(g.cx, g.cy);
      mctx.fillStyle = COMPANIES[h[1]].color; mctx.fillRect(x - 4, y - 4, 8, 8); mctx.strokeStyle = '#000'; mctx.strokeRect(x - 4, y - 4, 8, 8);
    }
    for (const o of structs.values()) {
      if (o.co !== my.co && !explored[Math.floor(o.y / TILE) * W + Math.floor(o.x / TILE)]) continue;
      const [x, y] = P(o.x, o.y); mctx.fillStyle = o.k === 'mine' ? '#ffd54f' : COMPANIES[o.co].color; mctx.fillRect(x - 1.5, y - 1.5, 3, 3);
    }
    for (const p of pings) { const [x, y] = P(p.x, p.y); mctx.strokeStyle = PING_COL[p.k]; mctx.lineWidth = 2; mctx.beginPath(); mctx.arc(x, y, 5 + ((now - p.t) / 200) % 6, 0, 6.3); mctx.stroke(); }
    for (const t of tanks) { if (t[4] !== my.co || t[6]) continue; const [x, y] = P(t[1], t[2]); mctx.fillStyle = COMPANIES[t[4]].color; mctx.fillRect(x - 3, y - 2, 6, 4); mctx.strokeStyle = '#fff'; mctx.lineWidth = 1; mctx.strokeRect(x - 3, y - 2, 6, 4); }
    for (const o of others.values()) { if (!o.alive) continue; const [x, y] = P(o.x, o.y); mctx.fillStyle = COMPANIES[o.co].color; mctx.beginPath(); mctx.arc(x, y, o.co === my.co ? 2.5 : 3, 0, 6.3); mctx.fill(); if (o.co !== my.co) { mctx.strokeStyle = '#fff'; mctx.lineWidth = 1; mctx.stroke(); } }
    for (const n of npcs.values()) if (n.type === 2) { const [x, y] = P(n.x, n.y); mctx.fillStyle = Math.floor(performance.now() / 200) % 2 ? '#ff3b30' : '#3b6cff'; mctx.fillRect(x - 2.5, y - 2.5, 5, 5); mctx.strokeStyle = '#fff'; mctx.lineWidth = 1; mctx.strokeRect(x - 2.5, y - 2.5, 5, 5); }
    const [mx, my2] = P(my.x, my.y); mctx.fillStyle = '#fff'; mctx.beginPath(); mctx.arc(mx, my2, 3.5, 0, 6.3); mctx.fill();
    mctx.strokeStyle = COMPANIES[my.co].color; mctx.lineWidth = 2; mctx.stroke();
  }

  requestAnimationFrame(frame);
  window.__tp = { get my() { return my; }, get others() { return others; }, get tanks() { return tanks; } }; // debug hook
})();
