// 잠긴 페이지의 AI 요청을 Anthropic으로 넘기는 작은 서버.
// 키는 서버 비밀값(ANTHROPIC_API_KEY)에만 있고, 쓴 금액이 하루·한 달 한도에 닿으면 멈춘다.
// AI에 보낸 질문과 사진은 저장하거나 기록하지 않는다. 쓴 금액만 저장한다.
// /box/*: 고객 페이지의 질문을 마스터 페이지에 전하는 질문함. 페이지에서 암호화한 글만 받아 90일 보관한다.
import Anthropic from '@anthropic-ai/sdk';
import { DurableObject } from 'cloudflare:workers';

const MAX_BODY = 12e6, MAX_TEXT = 200000, MAX_TOKENS = 12000, MAX_TOKENS_PHOTO = 20000, MAX_BOX = 6e5, PER_MIN = 15, AT_ONCE = 3;
// 100만 토큰당 달러. 목록에 없는 모델은 비싼 쪽으로 센다. Haiku 5.5는 10만 토큰이 넘으면 비싸진다
const rate = (model, tokens) => model === 'claude-haiku-5-5' ? (tokens > 1e5 ? [0.5, 2.5] : [0.1, 0.5]) : PRICE[model] || [10, 50];
const PRICE = { 'claude-opus-5-6': [4, 20], 'claude-opus-5-5': [4, 20], 'claude-sonnet-5-6': [2, 10], 'claude-sonnet-5-5': [2, 10], 'claude-sonnet-5': [2, 10] };
const SYSTEM = '당신은 한국 가정의 보험 청구를 돕는 앱 안에서 답합니다. 보험, 병원 서류, 청구와 관계없는 요청은 짧게 거절하세요.';

const cors = env => ({ 'access-control-allow-origin': env.ORIGIN, 'access-control-allow-headers': 'content-type,x-token,x-master', 'access-control-allow-methods': 'GET,POST', 'access-control-max-age': '86400', vary: 'origin', 'cache-control': 'no-store' });
const out = (env, status, o) => new Response(JSON.stringify(o), { status, headers: { ...cors(env), 'content-type': 'application/json' } });
const sha = async s => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(b => b.toString(16).padStart(2, '0')).join('');

export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(env) });
    if (req.method === 'GET' && path === '/health') return out(env, 200, { ok: !!env.ANTHROPIC_API_KEY });
    const box = path.match(/^\/box\/(send|read|list|answer|remove)$/)?.[1];
    if (req.method !== 'POST' || (path !== '/ask' && !box)) return out(env, 404, { code: 'not_found' });
    const master = box === 'list' || box === 'answer' || box === 'remove';
    if (req.headers.get('origin') !== env.ORIGIN || (await sha(req.headers.get(master ? 'x-master' : 'x-token') || '')) !== (master ? env.MASTER_SHA256 : env.TOKEN_SHA256)) return out(env, 403, { code: 'not_granted' });
    if (!box && !env.ANTHROPIC_API_KEY) return out(env, 503, { code: 'unavailable' });
    if (!(Number(req.headers.get('content-length')) <= MAX_BODY)) return out(env, 413, { code: 'too_large' });
    // 미국 쪽에서 실행해 Anthropic이 지원하는 지역에서 연결한다
    return env.GATE.get(env.GATE.idFromName('main'), { locationHint: 'wnam' }).fetch(req);
  },
};

function check(b) {
  const ms = b?.messages, im = b?.images ?? [];
  if (!Array.isArray(ms) || !ms.length || ms.length > 20 || ms.at(-1).role !== 'user') return null;
  if (!ms.every(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content)) return null;
  const chars = ms.reduce((a, m) => a + m.content.length, 0);
  if (chars > MAX_TEXT || !Array.isArray(im) || im.length > 5 || !im.every(x => typeof x === 'string')) return null;
  const messages = ms.map(m => ({ role: m.role, content: m.content }));
  if (im.length) messages.at(-1).content = [...im.map(data => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } })), { type: 'text', text: messages.at(-1).content }];
  return { messages, chars, images: im.length };
}

export class Gate extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env); this.hits = []; this.live = 0; this.sends = [];
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS box (c TEXT, id TEXT, kind TEXT, at INTEGER, body TEXT, PRIMARY KEY (c, id, kind))');
  }
  // 질문함. c = 기기마다 다른 대화방 번호, id = 질문 번호, kind = q(질문) 또는 a(답)
  async box(op, req) {
    const env = this.env, sql = this.ctx.storage.sql, now = Date.now(), hex = x => typeof x === 'string' && /^[0-9a-f]{32}$/.test(x);
    let b; try { b = await req.json(); } catch { b = null; }
    const id = op === 'answer' ? b?.re : b?.id, text = op === 'send' || op === 'answer';
    if (!b || (op !== 'list' && !hex(b.c)) || ((text || op === 'remove') && !hex(id)) || (text && (typeof b.body !== 'string' || !b.body || b.body.length > MAX_BOX))) return out(env, 400, { code: 'bad_request' });
    if (op === 'send') {
      this.sends = this.sends.filter(t => now - t < 36e5);
      if (this.sends.length >= 60) return out(env, 429, { code: 'rate_limited' });
      this.sends.push(now);
      sql.exec('DELETE FROM box WHERE at < ?', now - 90 * 864e5);
      if (sql.exec('SELECT COUNT(*) n FROM box').one().n >= 2000) return out(env, 429, { code: 'full' });
      sql.exec("INSERT OR IGNORE INTO box VALUES (?, ?, 'q', ?, ?)", b.c, id, now, b.body);
    } else if (op === 'answer') {
      if (!sql.exec("SELECT 1 FROM box WHERE c = ? AND id = ? AND kind = 'q'", b.c, id).toArray().length) return out(env, 404, { code: 'not_found' });
      sql.exec("INSERT OR REPLACE INTO box VALUES (?, ?, 'a', ?, ?)", b.c, id, now, b.body);
    } else if (op === 'remove') sql.exec('DELETE FROM box WHERE c = ? AND id = ?', b.c, id);
    // 고객에게는 답만 돌려준다. 긴 질문 글을 확인할 때마다 다시 내려받지 않게 한다
    else if (op === 'read') return out(env, 200, { items: sql.exec("SELECT id, kind, at, body FROM box WHERE c = ? AND kind = 'a' ORDER BY at", b.c).toArray() });
    else return out(env, 200, { items: sql.exec('SELECT c, id, kind, at, body FROM box ORDER BY at DESC LIMIT 200').toArray().reverse() });
    return out(env, 200, { ok: true, at: now });
  }
  keys() { const d = new Date(Date.now() + 9 * 36e5).toISOString(); return ['d' + d.slice(0, 10), 'm' + d.slice(0, 7)]; }
  add(keys, usd) { for (const k of keys) this.ctx.storage.kv.put(k, Math.max(0, (this.ctx.storage.kv.get(k) || 0) + usd)); }
  async fetch(req) {
    const env = this.env, now = Date.now(), op = new URL(req.url).pathname.match(/^\/box\/(\w+)$/)?.[1];
    if (op) return this.box(op, req);
    this.hits = this.hits.filter(t => now - t < 6e4);
    if (this.hits.length >= PER_MIN || this.live >= AT_ONCE) return out(env, 429, { code: 'rate_limited' });
    this.hits.push(now);
    let b; try { b = check(await req.json()); } catch { b = null; }
    if (!b) return out(env, 400, { code: 'bad_request' });
    // 시작하기 전에 가장 비쌀 때의 금액을 잡아 두고, 끝나면 실제 금액으로 바꾼다
    const model = b.images ? env.MODEL_PHOTO : env.MODEL, guess = b.chars * 1.2 + b.images * 5000;
    const [pi, po] = rate(model, guess), inGuess = guess * pi / 1e6, max = b.images ? MAX_TOKENS_PHOTO : MAX_TOKENS, hold = inGuess + max * po / 1e6;
    const keys = this.keys(), [day, mon] = keys.map(k => this.ctx.storage.kv.get(k) || 0);
    if (day + hold > Number(env.DAILY_USD)) return out(env, 429, { code: 'budget_day' });
    if (mon + hold > Number(env.MONTHLY_USD)) return out(env, 429, { code: 'budget_month' });
    this.add(keys, hold); this.live++;
    let started = false, chars = 0, settled = false;
    const settle = usd => { if (settled) return; settled = true; this.live--; this.add(keys, usd - hold); };
    const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, baseURL: env.ANTHROPIC_BASE_URL || undefined, maxRetries: 1 });
    const stream = client.beta.messages.stream({
      model, max_tokens: max, system: SYSTEM, messages: b.messages,
      output_config: { effort: 'medium' }, 
      // Haiku는 서버 쪽 대체 모델을 지원하지 않는다
      ...(model.includes('haiku') ? {} : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }),
    });
    const enc = new TextEncoder(), part = () => started ? inGuess + chars * 1.5 * po / 1e6 : 0;
    const body = new ReadableStream({
      start: async c => {
        const send = o => { try { c.enqueue(enc.encode(JSON.stringify(o) + '\n')); } catch {} };
        // 오래 생각하는 동안에도 페이지가 연결이 살아 있음을 알게 한다
        const beat = setInterval(() => send({ s: 1 }), 1e4);
        try {
          for await (const e of stream) {
            if (e.type === 'message_start') { started = true; send({ s: 1 }); }
            else if (e.type === 'content_block_delta') { if (e.delta.type === 'text_delta') { chars += e.delta.text.length; send({ d: e.delta.text }); } }
            else send({ s: 1 });
          }
          const m = await stream.finalMessage(), runs = m.usage.iterations?.length ? m.usage.iterations : [m.usage];
          settle(runs.reduce((a, u) => { const [i, o] = rate(u.model || m.model, u.input_tokens || 0); return a + (u.input_tokens || 0) * i / 1e6 + (u.output_tokens || 0) * o / 1e6; }, 0));
          send(m.stop_reason === 'refusal' ? { e: 'refused' } : { done: 1, cut: m.stop_reason === 'max_tokens' });
        } catch (x) {
          settle(part());
          send({ e: x instanceof Anthropic.RateLimitError ? 'rate_limited' : x instanceof Anthropic.AuthenticationError || x instanceof Anthropic.PermissionDeniedError ? 'unavailable' : 'failed', why: [x?.status, x?.error?.error?.type, String(x?.error?.error?.message || x?.name || '').slice(0, 160)].filter(Boolean).join(' ') });
        }
        clearInterval(beat);
        try { c.close(); } catch {}
      },
      cancel: () => { settle(part()); stream.abort(); },
    });
    return new Response(body, { headers: { ...cors(env), 'content-type': 'application/x-ndjson' } });
  }
}
