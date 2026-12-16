// Mačji beg — server za pozicije mačaka u boss meču (Cloudflare Worker + Durable Object)
// Svaki boss događaj ima svoju sobu. Mačke šalju poziciju serveru, a server 10 puta u sekundi
// šalje svima JEDNU poruku sa svim mačkama.
const MAX_IN_ROOM = 80;      // najviše mačaka u jednoj sobi
const TICK_MS = 100;         // 10 puta u sekundi
const MIN_MSG_MS = 40;       // jedna mačka može da pošalje najviše ~25 poruka u sekundi

const clean = (v, n) => String(v ?? '').replace(/[\u0000-\u001f<>]/g, '').slice(0, n);
const num = (v, lo, hi) => { const x = +v; return Number.isFinite(x) ? Math.max(lo, Math.min(hi, Math.round(x * 100) / 100)) : 0; };

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const m = url.pathname.match(/^\/room\/([A-Za-z0-9_-]{1,40})$/);
    if (!m) return new Response('Mačji beg boss server radi.', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('Treba WebSocket', { status: 426 });
    const stub = env.ROOM.get(env.ROOM.idFromName(m[1]));
    return stub.fetch(req);
  }
};

export class BossRoom {
  constructor(state, env) {
    this.state = state;
    this.cats = new Map();   // socket -> podaci o mački
    this.timer = null;
  }

  async fetch(req) {
    if (this.cats.size >= MAX_IN_ROOM) return new Response('Soba je puna', { status: 503 });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    const me = { p: '', n: 'Mačka', sk: '', x: 0, z: 0, y: 0, d: 0, o: 0, t: 0, last: 0, ok: false };
    this.cats.set(server, me);
    server.addEventListener('message', ev => this.onMsg(server, me, ev.data));
    const bye = () => { this.cats.delete(server); this.send({ t: 'bye', p: me.p }); if (!this.cats.size) this.stop(); };
    server.addEventListener('close', bye);
    server.addEventListener('error', bye);
    this.dirty = true;
    this.start();
    return new Response(null, { status: 101, webSocket: client });
  }

  onMsg(ws, me, data) {
    const now = Date.now();
    if (now - me.last < MIN_MSG_MS) return;
    me.last = now;
    if (typeof data !== 'string' || data.length > 400) return;
    let m; try { m = JSON.parse(data); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    me.p = clean(m.p, 16) || me.p;
    me.n = clean(m.n, 16) || 'Mačka';
    me.sk = clean(m.sk, 20);
    me.x = num(m.x, -60, 60); me.z = num(m.z, -60, 60); me.y = num(m.y, 0, 20); me.d = num(m.d, -50, 50);
    me.o = m.o ? 1 : 0;
    { const t = Math.round(+m.t); me.t = Number.isFinite(t) && t >= 0 && t < 1e12 ? t : 0; }
    me.ok = !!me.p;
    this.dirty = true;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }
  stop() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }

  tick() {
    if (!this.cats.size) { this.stop(); return; }
    this.n = (this.n || 0) + 1;
    if (!this.dirty && this.n % 10) return;   // bar jednom u sekundi i kad niko ne mrda
    this.dirty = false;
    const l = [];
    for (const c of this.cats.values()) if (c.ok) l.push([c.p, c.n, c.x, c.z, c.y, c.d, c.sk, c.o, c.t || 0]);
    this.send({ t: 's', l });
  }

  send(obj) {
    const s = JSON.stringify(obj);
    for (const ws of this.cats.keys()) { try { ws.send(s); } catch (e) { this.cats.delete(ws); } }
  }
}
