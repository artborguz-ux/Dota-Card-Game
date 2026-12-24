/* Servidor del juego de cartas (sin dependencias: solo hace falta Node.js).
   Uso:  node servidor.js [puerto]      (por defecto 3000; en un alojamiento web usa la variable PORT)
   Sirve para red local y para jugar online desde una página web.
   Cada partida vive en una SALA (parámetro ?sala=codigo). Dentro de una sala, el primero que entra
   juega con Radiant (abajo) y el segundo con Dire; los demás miran como espectadores.
   El servidor solo guarda el último estado de cada partida y se lo pasa al otro jugador. */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = Number(process.env.PORT || process.argv[2] || 3000);
const ROOT = __dirname;
const MIME = { '.html': 'text/html; charset=utf-8', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.ico': 'image/x-icon' };

const MAX_ROOMS = 300;
const ROOM_IDLE_MS = 60 * 1000;   /* una sala sin jugadores (ni espectadores) se borra tras 1 minuto */
const rooms = new Map();

/* Una sala = una partida: dos asientos, espectadores, el último estado, su versión y el chat */
function newRoom() {
  return {
    players: { you: { cid: null, res: null }, rival: { cid: null, res: null } },
    specs: new Map(),   /* espectadores: ven la partida pero no juegan (cid -> respuesta) */
    specNames: new Map(),   /* nombre de cada espectador (cid -> nombre) */
    state: null,
    rev: 0,   /* número de versión del estado: cada cambio aceptado lo sube en 1 */
    chatLog: [],   /* últimos mensajes del chat */
    lastChat: 0,
    seen: Date.now()
  };
}
/* Nombre opcional del jugador o espectador: sin caracteres de control ni de marcado, hasta 16 letras */
function cleanName(v) { return String(v || '').replace(/[\u0000-\u001f<>&"']/g, '').replace(/\s+/g, ' ').trim().slice(0, 16); }
function namesOf(R) { return { you: R.players.you.name || '', rival: R.players.rival.name || '' }; }
function sendNames(R) { const all = [R.players.you.res, R.players.rival.res].concat(Array.from(R.specs.values())); all.forEach((r) => { if (r) { try { sse(r, 'names', namesOf(R)); } catch (e) {} } }); }
function cleanRoomName(v) { return String(v || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24); }
const SND_KEYS = new Set(['ow', 'oy', 'money', 'shrapnel', 'ai', 'next', 'wait', 'gil', 'oidos', 'quien']);
function roomFor(name, create) {
  const key = cleanRoomName(name);
  let R = rooms.get(key);
  if (!R) {
    if (create === false) return null;
    if (rooms.size >= MAX_ROOMS) return null;
    R = newRoom(); rooms.set(key, R);
  }
  R.seen = Date.now();
  return R;
}
setInterval(() => {
  const now = Date.now();
  rooms.forEach((R, k) => {
    const empty = !R.players.you.res && !R.players.rival.res && R.specs.size === 0;
    if (!empty) { R.emptySince = 0; return; }
    if (!R.emptySince) { R.emptySince = now; return; }
    if (now - R.emptySince >= ROOM_IDLE_MS) rooms.delete(k);
  });
}, 5 * 1000).unref();

function lanUrls() {
  const out = [];
  const nets = os.networkInterfaces();
  Object.keys(nets).forEach((n) => (nets[n] || []).forEach((a) => {
    if (a.family === 'IPv4' && !a.internal) out.push('http://' + a.address + ':' + PORT);
  }));
  return out;
}

function sse(res, event, data) {
  res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
}

function seatInfo(R) { return { you: !!R.players.you.res, rival: !!R.players.rival.res }; }
function sendSeats(R) { R.specs.forEach((r) => { try { sse(r, 'seats', seatInfo(R)); } catch (e) {} }); }

function other(role) { return role === 'you' ? 'rival' : 'you'; }

function roleOf(R, cid) {
  if (R.players.you.cid === cid) return 'you';
  if (R.players.rival.cid === cid) return 'rival';
  return null;
}

function pageHTML() {
  const body = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  if (/<html[\s>]/i.test(body)) return body.replace(/<head[^>]*>/i, (m) => m + '<script>window.LAN_MODE=true</script>');
  return '<!doctype html><html lang="es" translate="no"><head><meta charset="utf-8"><meta name="google" content="notranslate">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<style>html{color-scheme:light}body{margin:0;font:14px system-ui,sans-serif}img{max-width:100%}[hidden]{display:none!important}</style>' +
    '<script>window.LAN_MODE=true</script>' + body + '</html>';
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); return; }

  if (url.pathname === '/roomcheck') {
    /* ¿existe la sala? (para "Unirse a una sala"): no la crea */
    const RC = rooms.get(cleanRoomName(url.searchParams.get('sala')));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ exists: !!RC, players: RC ? (RC.players.you.res ? 1 : 0) + (RC.players.rival.res ? 1 : 0) : 0 }));
    return;
  }

  if (url.pathname === '/delete' && req.method === 'POST') {
    /* Eliminar sala: cualquier jugador o espectador de la sala la cierra para todos */
    const key = cleanRoomName(url.searchParams.get('sala'));
    const RD = rooms.get(key);
    const dcid = url.searchParams.get('cid') || '';
    if (!RD) { res.writeHead(404); res.end(); return; }
    if (!roleOf(RD, dcid) && !RD.specs.has(dcid)) { res.writeHead(403); res.end(); return; }
    const all = [RD.players.you.res, RD.players.rival.res].concat(Array.from(RD.specs.values()));
    all.forEach((r) => { if (r) { try { sse(r, 'closed', {}); } catch (e) {} } });
    setTimeout(() => { all.forEach((r) => { if (r) { try { r.end(); } catch (e) {} } }); }, 300);
    rooms.delete(key);
    res.writeHead(200); res.end('{}');
    return;
  }

  let R = null, players = null, specs = null;
  if (url.pathname === '/events' || url.pathname === '/chat' || url.pathname === '/send') {
    R = roomFor(url.searchParams.get('sala'), url.pathname === '/events');
    if (!R) { res.writeHead(url.pathname === '/events' ? 503 : 404); res.end('Hay demasiadas salas abiertas, prueba más tarde.'); return; }
    players = R.players; specs = R.specs;
  }

  if (url.pathname === '/events') {
    const cid = url.searchParams.get('cid') || '';
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const wantsSpec = url.searchParams.get('spec') === '1';
    let role = wantsSpec ? null : roleOf(R, cid);
    if (!role && !wantsSpec) {
      role = !players.you.res ? 'you' : (!players.rival.res ? 'rival' : null);
      if (role) players[role].cid = cid;
    }
    const myName = cleanName(url.searchParams.get('name'));
    const spectator = !role;   /* con la partida llena, o por elección, se entra como espectador */
    if (role) {
      if (players[role].res) { try { players[role].res.end(); } catch (e) {} }
      players[role].res = res;
      players[role].name = myName;
    } else {
      R.specNames.set(cid, myName);
      if (specs.has(cid)) { try { specs.get(cid).end(); } catch (e) {} }
      specs.set(cid, res);
    }
    sse(res, 'hello', { role, spectator, seats: seatInfo(R), names: namesOf(R), chat: R.chatLog, state: R.state, rev: R.rev, peer: role ? !!players[other(role)].res : false, urls: lanUrls() });
    if (role && players[other(role)].res) sse(players[other(role)].res, 'peer', { online: true });
    if (role) { sendSeats(R); sendNames(R); }
    const beat = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) {} }, 15000);
    req.on('close', () => {
      clearInterval(beat);
      if (role && players[role].res === res) {
        players[role].res = null;
        if (players[other(role)].res) sse(players[other(role)].res, 'peer', { online: false });
        sendSeats(R);
      }
      if (spectator && specs.get(cid) === res) { specs.delete(cid); R.specNames.delete(cid); }
    });
    return;
  }

  if (url.pathname === '/chat' && req.method === 'POST') {
    const cid = url.searchParams.get('cid') || '';
    const role = roleOf(R, cid);
    if (!role && !specs.has(cid)) { res.writeHead(403); res.end(); return; }
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 4000) req.destroy(); else chunks.push(c); });
    req.on('end', () => {
      try {
        const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        let text = String(msg.text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
        if (!text) { res.writeHead(400); res.end(); return; }
        const now = Date.now();
        if (text.charCodeAt(0) === 1) {
          /* sonido rápido: solo jugadores, de la lista permitida y 1 cada 5 segundos */
          const sk = text.slice(5);
          if (!role || text.slice(1, 5) !== 'snd:' || !SND_KEYS.has(sk)) { res.writeHead(403); res.end(); return; }
          R.lastSnd = R.lastSnd || {};
          if (now - (R.lastSnd[role] || 0) < 5000) { res.writeHead(429); res.end(); return; }
          R.lastSnd[role] = now;
          text = '\u0001snd:' + sk;
        }
        if (now - R.lastChat < 150) { res.writeHead(429); res.end(); return; }
        R.lastChat = now;
        const nm = role ? players[role].name : (R.specNames.get(cid) || '');
        const m = { name: role ? (nm || (role === 'you' ? 'Radiant' : 'Dire')) : (nm ? nm + ' (espectador)' : 'Espectador'), role: role || 'spec', text, ts: now };
        R.chatLog.push(m); if (R.chatLog.length > 60) R.chatLog.shift();
        [players.you.res, players.rival.res].concat(Array.from(specs.values())).forEach((r) => { if (r) { try { sse(r, 'chat', m); } catch (e) {} } });
        res.writeHead(200); res.end('{}');
      } catch (e) { res.writeHead(400); res.end(); }
    });
    return;
  }

  if (url.pathname === '/send' && req.method === 'POST') {
    const role = roleOf(R, url.searchParams.get('cid') || '');
    if (!role) { res.writeHead(403); res.end(); return; }
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 5e6) req.destroy(); else chunks.push(c); });
    req.on('end', () => {
      try {
        const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const snap = msg.snap;
        if (!snap || typeof snap !== 'object') { res.writeHead(400); res.end(); return; }
        /* Solo se acepta un cambio basado en la última versión. Si el cliente iba por detrás
           (su estado ya estaba anticuado), se rechaza y se le devuelve el estado actual: así un
           estado viejo nunca pisa a uno nuevo. */
        if ((msg.base | 0) !== R.rev) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ rev: R.rev, state: R.state }));
          return;
        }
        R.rev++;
        snap.rev = R.rev;
        R.state = snap;
        const to = players[other(role)].res;
        if (to) sse(to, 'state', snap);
        specs.forEach((r) => { try { sse(r, 'state', snap); } catch (e) {} });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ rev: R.rev }));
      } catch (e) { res.writeHead(400); res.end(); }
    });
    return;
  }

  if (url.pathname === '/' || url.pathname === '/index.html') {
    try {
      res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
      res.end(pageHTML());
    } catch (e) { res.writeHead(500); res.end('Falta index.html junto a servidor.js'); }
    return;
  }

  /* Archivos de imágenes: solo dentro de las carpetas del juego */
  const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
  const file = path.join(ROOT, rel);
  if (!/^(heroes|habilidades|tienda|moneda|fondos)\//.test(rel) || !file.startsWith(ROOT + path.sep)) { res.writeHead(404); res.end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'max-age=3600' });
    res.end(data);
  });
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error('\nEl puerto ' + PORT + ' ya está en uso. Prueba con otro: node servidor.js ' + (PORT + 1));
  else console.error(e);
  process.exit(1);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('\nJuego de cartas en red local, servidor en marcha.\n');
  console.log('  En este ordenador (Radiant, el primero que abre la página):');
  console.log('    http://localhost:' + PORT);
  const urls = lanUrls();
  console.log('\n  En el otro ordenador (Dire), abre una de estas direcciones:');
  (urls.length ? urls : ['(no se ha encontrado una red; conecta los dos ordenadores a la misma red)']).forEach((u) => console.log('    ' + u));
  console.log('\n  Para parar el servidor, cierra esta ventana o pulsa Ctrl+C.\n');
});
