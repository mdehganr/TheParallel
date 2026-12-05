'use strict';
(async function () {
  Common.loadMap(await (await fetch('/shared/kelowna.json')).json());
  const { TILE, W, H, T, COMPANIES, ROLES, LANDMARKS } = Common;
  const $ = (id) => document.getElementById(id);
  const map = Common.buildMap();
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
      el.innerHTML = `<b>${r.name}</b>${r.blurb}<br>HP ${r.hp} · Speed ${r.max} · Sight ${r.vision}`;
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
  let bullets = [], bulletsAt = 0, hqState = [], pings = [], respawnIn = 0;
  const explored = new Uint8Array(W * H);
  const keys = new Set();
  let fireHeld = false, touchStick = { x: 0, y: 0 }, mouse = { x: 0, y: 0 };
  let banner = null, bannerUntil = 0, shake = 0;

  // fog mask + minimap
  const fogC = document.createElement('canvas'); fogC.width = W; fogC.height = H;
  const fogX = fogC.getContext('2d'); const fogImg = fogX.createImageData(W, H);
  for (let i = 0; i < W * H; i++) fogImg.data[i * 4 + 3] = 255;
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
          ['hud', 'hqs', 'mini', 'help'].forEach((i) => $(i).classList.remove('hidden'));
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
        fogX.putImageData(fogImg, 0, 0);
        break;
      }
      case 'spawn':
        if (my) { my.x = m.x; my.y = m.y; my.a = m.a; my.v = 0; my.alive = true; my.hp = ROLES[my.role].hp; my.co = m.co; respawnIn = 0; }
        break;
      case 'dead': if (my) { my.alive = false; shake = 0.4; } break;
      case 's': snapshot(m); break;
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
      const [id, x, y, a, hp, co, role, name, alive, v] = p;
      seen.add(id);
      if (my && id === my.id) { my.hp = hp; my.alive = !!alive; continue; }
      let o = others.get(id);
      if (!o) { o = { x, y, a }; others.set(id, o); }
      Object.assign(o, { id, tx: x, ty: y, ta: a, hp, co, role, name, alive: !!alive, v });
    }
    for (const id of [...others.keys()]) if (!seen.has(id)) others.delete(id);
    bullets = m.b; bulletsAt = performance.now();
    hqState = m.h;
    respawnIn = m.rs;
    if (m.e.length) { for (const i of m.e) markExplored(i); fogX.putImageData(fogImg, 0, 0); }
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
    keys.add(e.key.toLowerCase());
    if ([' ', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(e.key.toLowerCase())) e.preventDefault();
  });
  addEventListener('keyup', (e) => keys.delete(e.key.toLowerCase()));
  addEventListener('blur', () => keys.clear());
  canvas.addEventListener('mousemove', (e) => { mouse.x = e.clientX; mouse.y = e.clientY; });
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
  $('bFire').addEventListener('pointerdown', () => { fireHeld = true; });
  $('bFire').addEventListener('pointerup', () => { fireHeld = false; });
  $('bFire').addEventListener('pointercancel', () => { fireHeld = false; });
  $('bPing').addEventListener('pointerdown', () => { if (!my) return; send({ t: 'ping', x: my.x + Math.cos(my.a) * 250, y: my.y + Math.sin(my.a) * 250, k: 1 }); });

  $('go').onclick = () => { localStorage.setItem('tp_name', $('name').value); connect(); };

  // ---------- rendering helpers ----------
  let zoom = 1, camX = 0, camY = 0, dpr = 1, camReady = false;
  function resize() {
    dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = innerWidth * dpr; canvas.height = innerHeight * dpr;
    zoom = Math.max(0.55, Math.min(1.25, Math.min(innerWidth, innerHeight * 1.5) / 900));
  }
  addEventListener('resize', resize); resize();
  const screenToWorld = (sx, sy) => ({ x: (sx - innerWidth / 2) / zoom + camX, y: (sy - innerHeight / 2) / zoom + camY });

  const ROOFS = ['#b9a77f', '#9aa3ad', '#a78a7a', '#7f94a8', '#c2b59b', '#8d9b83', '#b08968', '#969088'];
  const tileAtG = (x, y) => (x < 0 || y < 0 || x >= W || y >= H ? T.BLDG : map[y * W + x]);

  function drawTile(c, tx, ty, px, py) {
    const t = map[ty * W + tx], S = TILE, h = Common.hash(tx, ty, 1);
    switch (t) {
      case T.ROAD: {
        c.fillStyle = h > 0.5 ? '#4a4f55' : '#474c52'; c.fillRect(px, py, S, S);
        if (h > 0.86) { c.fillStyle = 'rgba(0,0,0,0.12)'; c.fillRect(px + h * 18, py + h * 10, 9, 2); }
        const isR = (x, y) => { const k = tileAtG(x, y); return k === T.ROAD || k === T.BRIDGE; };
        c.fillStyle = '#7b7f84';
        if (!isR(tx - 1, ty)) c.fillRect(px, py, 3, S);
        if (!isR(tx + 1, ty)) c.fillRect(px + S - 3, py, 3, S);
        if (!isR(tx, ty - 1)) c.fillRect(px, py, S, 3);
        if (!isR(tx, ty + 1)) c.fillRect(px, py + S - 3, S, 3);
        // centre line on straight two-wide roads
        if (isR(tx - 1, ty) && isR(tx + 1, ty) && !isR(tx, ty - 1) && isR(tx, ty + 1) && !isR(tx, ty + 2)) { c.fillStyle = '#d8c04a'; c.fillRect(px, py + S - 2, S, 4); }
        if (isR(tx, ty - 1) && isR(tx, ty + 1) && !isR(tx - 1, ty) && isR(tx + 1, ty) && !isR(tx + 2, ty)) { c.fillStyle = '#d8c04a'; c.fillRect(px + S - 2, py, 4, S); }
        break;
      }
      case T.WALK: c.fillStyle = '#9c9684'; c.fillRect(px, py, S, S); c.strokeStyle = 'rgba(0,0,0,0.12)'; c.strokeRect(px + 0.5, py + 0.5, S - 1, S - 1); break;
      case T.PLAZA: c.fillStyle = '#8d8a85'; c.fillRect(px, py, S, S); c.strokeStyle = 'rgba(0,0,0,0.1)'; c.strokeRect(px + 0.5, py + 0.5, S - 1, S - 1); if (h > 0.8) { c.fillStyle = 'rgba(255,255,255,0.25)'; c.fillRect(px + 4, py + 10, 24, 2); } break;
      case T.GRASS: case T.TREE:
        c.fillStyle = h > 0.5 ? '#5d7d3f' : '#587a3c'; c.fillRect(px, py, S, S);
        c.fillStyle = 'rgba(0,0,0,0.07)'; c.fillRect(px + h * 22, py + (1 - h) * 22, 5, 3);
        if (t === T.TREE) {
          c.fillStyle = 'rgba(0,0,0,0.25)'; c.beginPath(); c.arc(px + 18, py + 19, 13, 0, 6.3); c.fill();
          c.fillStyle = '#2f5a2a'; c.beginPath(); c.arc(px + 16, py + 16, 13, 0, 6.3); c.fill();
          c.fillStyle = '#3f7a35'; c.beginPath(); c.arc(px + 13, py + 12, 7, 0, 6.3); c.fill();
        }
        break;
      case T.WATER: {
        c.fillStyle = '#3b6e9a'; c.fillRect(px, py, S, S);
        c.fillStyle = 'rgba(255,255,255,0.12)';
        if (h > 0.55) c.fillRect(px + h * 16, py + 8, 10, 2);
        if (h < 0.35) c.fillRect(px + 6, py + 20 + h * 8, 12, 2);
        c.fillStyle = '#7fb0cf';
        if (tileAtG(tx - 1, ty) !== T.WATER && tileAtG(tx - 1, ty) !== T.BRIDGE) c.fillRect(px, py, 3, S);
        if (tileAtG(tx + 1, ty) !== T.WATER && tileAtG(tx + 1, ty) !== T.BRIDGE) c.fillRect(px + S - 3, py, 3, S);
        break;
      }
      case T.BRIDGE: {
        c.fillStyle = '#3b6e9a'; c.fillRect(px, py, S, S);
        c.fillStyle = '#7a6a50'; c.fillRect(px, py, S, S);
        c.fillStyle = 'rgba(0,0,0,0.18)'; for (let k = 0; k < S; k += 8) c.fillRect(px + k, py, 1, S);
        c.fillStyle = '#4a4036';
        if (tileAtG(tx, ty - 1) !== T.BRIDGE && tileAtG(tx, ty - 1) !== T.ROAD) c.fillRect(px, py, S, 4);
        if (tileAtG(tx, ty + 1) !== T.BRIDGE && tileAtG(tx, ty + 1) !== T.ROAD) c.fillRect(px, py + S - 4, S, 4);
        break;
      }
      case T.BLDG: {
        const base = ROOFS[Math.floor(Common.hash((tx / 3) | 0, (ty / 3) | 0, 9) * ROOFS.length)];
        c.fillStyle = base; c.fillRect(px, py, S, S);
        c.fillStyle = 'rgba(255,255,255,0.08)'; c.fillRect(px, py, S, 2);
        if (h > 0.82) { c.fillStyle = 'rgba(0,0,0,0.25)'; c.fillRect(px + 8, py + 8, 10, 10); c.fillStyle = '#c9ccd0'; c.fillRect(px + 9, py + 9, 8, 8); }
        c.fillStyle = 'rgba(0,0,0,0.45)';
        if (tileAtG(tx, ty + 1) !== T.BLDG) c.fillRect(px, py + S - 4, S, 4);
        if (tileAtG(tx + 1, ty) !== T.BLDG) c.fillRect(px + S - 4, py, 4, S);
        c.fillStyle = 'rgba(0,0,0,0.2)';
        if (tileAtG(tx, ty - 1) !== T.BLDG) c.fillRect(px, py, S, 2);
        if (tileAtG(tx - 1, ty) !== T.BLDG) c.fillRect(px, py, 2, S);
        break;
      }
    }
  }

  const CH = 16, CHPX = CH * TILE;
  const chunks = new Map();
  function getChunk(cx, cy) {
    const k = cy * 100 + cx;
    let c = chunks.get(k);
    if (c) { chunks.delete(k); chunks.set(k, c); return c; }
    c = document.createElement('canvas'); c.width = c.height = CHPX;
    const g = c.getContext('2d');
    for (let y = 0; y < CH; y++) for (let x = 0; x < CH; x++) {
      const tx = cx * CH + x, ty = cy * CH + y;
      if (tx < W && ty < H) drawTile(g, tx, ty, x * TILE, y * TILE);
    }
    chunks.set(k, c);
    if (chunks.size > 60) chunks.delete(chunks.keys().next().value);
    return c;
  }

  function drawHQ(c, co, owner, prog, byCo) {
    const g = Common.hqGeom(COMPANIES[co]);
    const col = COMPANIES[owner].color;
    const x = (g.x0 + 2) * TILE, y = (g.y0 + 2) * TILE, s = 4 * TILE;
    c.fillStyle = col; c.globalAlpha = 0.22; c.fillRect(g.x0 * TILE, g.y0 * TILE, 8 * TILE, 8 * TILE); c.globalAlpha = 1;
    c.strokeStyle = col; c.lineWidth = 3; c.setLineDash([14, 10]); c.strokeRect(g.x0 * TILE + 2, g.y0 * TILE + 2, 8 * TILE - 4, 8 * TILE - 4); c.setLineDash([]);
    c.fillStyle = '#2b2f36'; c.fillRect(x, y, s, s);
    c.fillStyle = col; c.fillRect(x + 6, y + 6, s - 12, s - 12);
    c.fillStyle = 'rgba(0,0,0,0.35)'; c.fillRect(x + 6, y + s - 14, s - 12, 8);
    c.fillStyle = '#fff'; c.font = 'bold 15px Trebuchet MS'; c.textAlign = 'center';
    c.fillText(COMPANIES[owner].name.toUpperCase(), g.cx, g.cy + 5);
    c.beginPath(); c.arc(g.cx, g.cy, Common.CAPTURE_RADIUS, 0, 6.3); c.strokeStyle = 'rgba(255,255,255,0.25)'; c.lineWidth = 2; c.stroke();
    if (prog > 0) {
      c.beginPath(); c.arc(g.cx, g.cy, Common.CAPTURE_RADIUS, -Math.PI / 2, -Math.PI / 2 + (prog / 100) * Math.PI * 2);
      c.strokeStyle = byCo >= 0 ? COMPANIES[byCo].color : '#ffd54f'; c.lineWidth = 7; c.stroke();
    }
  }

  function drawCar(c, e, isMe) {
    const R = ROLES[e.role], col = COMPANIES[e.co].color;
    c.save(); c.translate(e.x, e.y); c.rotate(e.a);
    const L = R.len, Wd = R.wid;
    c.fillStyle = 'rgba(0,0,0,0.3)'; c.fillRect(-L / 2 + 3, -Wd / 2 + 3, L, Wd);
    const body = e.role === 'medic' ? '#f2f2f2' : e.role === 'hacker' ? '#2f343b' : e.role === 'driver' ? '#6e1f1f' : '#d9d9d9';
    c.fillStyle = body; c.fillRect(-L / 2, -Wd / 2, L, Wd);
    c.fillStyle = col; c.fillRect(-L / 2, -Wd / 2, L, 4); c.fillRect(-L / 2, Wd / 2 - 4, L, 4);
    c.fillStyle = '#10151a'; c.fillRect(L * 0.08, -Wd / 2 + 4, L * 0.22, Wd - 8);
    c.fillRect(-L * 0.38, -Wd / 2 + 4, L * 0.12, Wd - 8);
    if (e.role === 'medic') { c.fillStyle = '#d32f2f'; c.fillRect(-L * 0.18, -2, 10, 4); c.fillRect(-L * 0.18 + 3, -5, 4, 10); }
    if (e.role === 'hacker') { c.fillStyle = col; c.fillRect(-L * 0.2, -3, 8, 6); }
    if (e.role === 'scout') { c.fillStyle = '#ff5252'; c.fillRect(-L * 0.45, -2, 3, 4); }
    c.fillStyle = '#fff6b0'; c.fillRect(L / 2 - 3, -Wd / 2 + 2, 3, 4); c.fillRect(L / 2 - 3, Wd / 2 - 6, 3, 4);
    c.restore();
    // label + hp
    c.textAlign = 'center';
    c.font = 'bold 11px Trebuchet MS'; c.lineWidth = 3; c.strokeStyle = '#000'; c.fillStyle = isMe ? '#fff' : col;
    c.strokeText(e.name || 'You', e.x, e.y - 26); c.fillText(e.name || 'You', e.x, e.y - 26);
    const hpMax = R.hp;
    if (e.hp < hpMax) { c.fillStyle = '#000'; c.fillRect(e.x - 16, e.y - 22, 32, 4); c.fillStyle = e.hp / hpMax > 0.4 ? '#66ff66' : '#ff5252'; c.fillRect(e.x - 15, e.y - 21, 30 * Math.max(0, e.hp) / hpMax, 2); }
  }

  const PING_COL = ['#4fc3f7', '#ff5252', '#ffd54f'];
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
      const r = ROLES[m.role].vision * zoom * dpr;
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
    const R = ROLES[my.role];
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
    if (my.alive) {
      Common.stepCar(my, { th, st }, dt, R);
      // soft collisions with visible cars
      for (const o of others.values()) {
        if (!o.alive) continue;
        const dx = my.x - o.x, dy = my.y - o.y, d = Math.hypot(dx, dy), rr = R.r + ROLES[o.role].r;
        if (d < rr && d > 0.01) {
          const nx = my.x + (dx / d) * (rr - d), ny = my.y + (dy / d) * (rr - d);
          if (!Common.hitsSolid(nx, ny, R.r)) { my.x = nx; my.y = ny; }
          my.v *= 0.9;
        }
      }
    } else my.v = 0;
    sendT -= dt;
    if (sendT <= 0) { sendT = 0.05; send({ t: 'st', x: my.x, y: my.y, a: my.a, v: my.v, f: my.alive && firing ? 1 : 0 }); }

    // interpolate others
    for (const o of others.values()) {
      o.x += (o.tx - o.x) * Math.min(1, dt * 14); o.y += (o.ty - o.y) * Math.min(1, dt * 14);
      o.a += Math.atan2(Math.sin(o.ta - o.a), Math.cos(o.ta - o.a)) * Math.min(1, dt * 14);
    }

    // camera (look ahead a bit)
    const look = Math.max(0, my.v) * 0.35;
    const tx = my.x + Math.cos(my.a) * look, ty = my.y + Math.sin(my.a) * look;
    if (!camReady) { camX = my.x; camY = my.y; camReady = true; }
    camX += (tx - camX) * Math.min(1, dt * 5); camY += (ty - camY) * Math.min(1, dt * 5);
    if (shake > 0) shake -= dt;
    const sx = shake > 0 ? (Math.random() - 0.5) * 12 : 0, sy = shake > 0 ? (Math.random() - 0.5) * 12 : 0;

    // world
    const s = zoom * dpr;
    ctx.setTransform(s, 0, 0, s, (innerWidth / 2 - camX * zoom + sx) * dpr, (innerHeight / 2 - camY * zoom + sy) * dpr);
    const vw = innerWidth / zoom, vh = innerHeight / zoom;
    const x0 = Math.max(0, Math.floor((camX - vw / 2) / CHPX)), x1 = Math.min(Math.ceil(W / CH) - 1, Math.floor((camX + vw / 2) / CHPX));
    const y0 = Math.max(0, Math.floor((camY - vh / 2) / CHPX)), y1 = Math.min(Math.ceil(H / CH) - 1, Math.floor((camY + vh / 2) / CHPX));
    ctx.imageSmoothingEnabled = false;
    for (let cy = y0; cy <= y1; cy++) for (let cx = x0; cx <= x1; cx++) {
      // skip fully unexplored chunks (cheap check on mask)
      ctx.drawImage(getChunk(cx, cy), cx * CHPX, cy * CHPX);
    }
    // HQ overlays (known only)
    for (const h of hqState) drawHQ(ctx, h[0], h[1], h[2], h[3]);
    // bullets
    const bdt = (now - bulletsAt) / 1000;
    for (const b of bullets) {
      const bx = b[0] + b[2] * bdt, by = b[1] + b[3] * bdt;
      ctx.strokeStyle = COMPANIES[b[4]].color; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(bx, by); ctx.lineTo(bx - b[2] * 0.03, by - b[3] * 0.03); ctx.stroke();
      ctx.fillStyle = '#fff'; ctx.fillRect(bx - 1.5, by - 1.5, 3, 3);
    }
    // cars
    for (const o of others.values()) if (o.alive) drawCar(ctx, o, false);
    if (my.alive) drawCar(ctx, { ...my, name: $('name').value }, true);
    drawPings(ctx, now);

    // dim memory + fog
    // explored areas stay fully lit; only never-seen tiles are black
    ctx.setTransform(s, 0, 0, s, (innerWidth / 2 - camX * zoom + sx) * dpr, (innerHeight / 2 - camY * zoom + sy) * dpr);
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(fogC, 0, 0, W * TILE, H * TILE);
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
    $('hpBar').style.width = Math.max(0, my.hp / ROLES[my.role].hp * 100) + '%';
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
    const mates = [{ name: $('name').value + ' (you)', role: my.role, hp: my.hp, alive: my.alive }, ...[...others.values()].filter((o) => o.co === my.co)];
    rosterEl.innerHTML = mates.map((m) => `<div class="r"><span class="dot" style="background:${m.alive ? COMPANIES[my.co].color : '#555'}"></span>${m.name} · ${ROLES[m.role].name} · ${m.alive ? Math.round(m.hp) : 'down'}</div>`).join('');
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
    for (const p of pings) { const [x, y] = P(p.x, p.y); mctx.strokeStyle = PING_COL[p.k]; mctx.lineWidth = 2; mctx.beginPath(); mctx.arc(x, y, 5 + ((now - p.t) / 200) % 6, 0, 6.3); mctx.stroke(); }
    for (const o of others.values()) { if (!o.alive) continue; const [x, y] = P(o.x, o.y); mctx.fillStyle = COMPANIES[o.co].color; mctx.beginPath(); mctx.arc(x, y, o.co === my.co ? 2.5 : 3, 0, 6.3); mctx.fill(); if (o.co !== my.co) { mctx.strokeStyle = '#fff'; mctx.lineWidth = 1; mctx.stroke(); } }
    const [mx, my2] = P(my.x, my.y); mctx.fillStyle = '#fff'; mctx.beginPath(); mctx.arc(mx, my2, 3.5, 0, 6.3); mctx.fill();
    mctx.strokeStyle = COMPANIES[my.co].color; mctx.lineWidth = 2; mctx.stroke();
  }

  requestAnimationFrame(frame);
  window.__tp = { get my() { return my; }, get others() { return others; } }; // debug hook
})();
