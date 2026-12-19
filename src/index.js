// Mačji beg — server za boss meč (Cloudflare Worker + Durable Object)
// Svaka soba: LOBI (čeka igrače, lista sa imenom, levelom i rankom) -> ODBROJAVANJE -> BORBA.
// Najviše 30 mačaka po sobi. Borba kreće kad se skupi dovoljno igrača (min dolazi iz igre, podrazumevano 10).
// U borbi server 20 puta u sekundi šalje svima JEDNU poruku sa svim pozicijama.
const MAX_IN_ROOM = 30;
const TICK_MS = 50;          // 20 puta u sekundi
const MIN_MSG_MS = 40;
const COUNTDOWN_MS = 10000;  // odbrojavanje pre borbe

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
    this.phase = 'lobby';    // lobby | count | fight
    this.startAt = 0;
    this.min = 10;
    this.n = 0;
  }

  async fetch(req) {
    const url = new URL(req.url);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    // puna soba ili borba već traje -> igra traži sledeću sobu
    if (this.cats.size >= MAX_IN_ROOM || this.phase === 'fight') {
      try { server.send(JSON.stringify({ t: 'full', phase: this.phase })); server.close(4001, 'full'); } catch (e) {}
      return new Response(null, { status: 101, webSocket: client });
    }
    if (!this.cats.size) { const mn = Math.round(+url.searchParams.get('min')); this.min = Number.isFinite(mn) && mn >= 1 && mn <= MAX_IN_ROOM ? mn : 10; this.phase = 'lobby'; this.startAt = 0; }
    const me = { p: '', n: 'Mačka', sk: '', lvl: 1, rp: 0, x: 0, z: 0, y: 0, d: 0, o: 0, e: 0, t: 0, last: 0, ok: false, hi: false, at: Date.now() };
    this.cats.set(server, me);
    server.addEventListener('message', ev => this.onMsg(server, me, ev.data));
    const bye = () => { if (!this.cats.has(server)) return; this.cats.delete(server); this.send({ t: 'bye', p: me.p }); if (!this.cats.size) { this.stop(); this.phase = 'lobby'; this.startAt = 0; } else this.lobbyCheck(true); };
    server.addEventListener('close', bye);
    server.addEventListener('error', bye);
    this.dirty = true;
    this.start();
    return new Response(null, { status: 101, webSocket: client });
  }

  onMsg(ws, me, data) {
    const now = Date.now();
    if (typeof data !== 'string' || data.length > 400) return;
    let m; try { m = JSON.parse(data); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'hi') {
      me.p = clean(m.p, 16) || me.p; me.n = clean(m.n, 16) || 'Mačka'; me.sk = clean(m.sk, 20);
      me.lvl = Math.max(1, Math.min(9999, Math.round(+m.lvl) || 1)); me.rp = Math.max(0, Math.min(99999, Math.round(+m.rp) || 0));
      me.hi = true; me.ok = !!me.p; this.lobbyCheck(true); return;
    }
    if (now - me.last < MIN_MSG_MS) return;
    me.last = now;
    me.p = clean(m.p, 16) || me.p;
    me.n = clean(m.n, 16) || me.n;
    me.sk = clean(m.sk, 20);
    me.x = num(m.x, -60, 60); me.z = num(m.z, -60, 60); me.y = num(m.y, 0, 20); me.d = num(m.d, -50, 50);
    me.o = m.o ? 1 : 0;
    { const e = Math.round(+m.e); me.e = Number.isFinite(e) && e >= 0 && e <= 9 ? e : 0; }
    { const t = Math.round(+m.t); me.t = Number.isFinite(t) && t >= 0 && t < 1e12 ? t : 0; }
    me.ok = !!me.p; me.pos = true;
    this.dirty = true;
  }

  lobbyList() { const l = []; for (const c of this.cats.values()) if (c.hi) l.push([c.p, c.n, c.lvl, c.rp, c.sk]); return l; }
  lobbyCheck(force) {
    const n = this.lobbyList().length, now = Date.now();
    if (this.phase === 'lobby' && n >= this.min) { this.phase = 'count'; this.startAt = now + COUNTDOWN_MS; force = true; }
    else if (this.phase === 'count' && n < this.min) { this.phase = 'lobby'; this.startAt = 0; force = true; }
    else if (this.phase === 'count' && now >= this.startAt) { this.phase = 'fight'; this.send({ t: 'go', startAt: this.startAt, now }); force = true; }
    if (force) this.send({ t: 'lobby', l: this.lobbyList(), min: this.min, max: MAX_IN_ROOM, phase: this.phase, startAt: this.startAt, now });
  }

  start() { if (this.timer) return; this.timer = setInterval(() => this.tick(), TICK_MS); }
  stop() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }

  tick() {
    if (!this.cats.size) { this.stop(); return; }
    this.n++;
    if (this.phase !== 'fight') { this.lobbyCheck(this.n % 20 === 0); return; }
    if (!this.dirty && this.n % 20) return;   // bar jednom u sekundi i kad niko ne mrda
    this.dirty = false;
    const l = [];
    for (const c of this.cats.values()) if (c.ok && c.pos) l.push([c.p, c.n, c.x, c.z, c.y, c.d, c.sk, c.o, c.t || 0, c.e || 0]);
    this.send({ t: 's', l });
  }

  send(obj) {
    const s = JSON.stringify(obj);
    for (const ws of this.cats.keys()) { try { ws.send(s); } catch (e) { this.cats.delete(ws); } }
  }
}
