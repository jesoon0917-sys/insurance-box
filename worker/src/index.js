// 잠긴 페이지의 AI 요청을 Anthropic으로 넘기는 작은 서버.
// 키는 서버 비밀값(ANTHROPIC_API_KEY)에만 있고, 쓴 금액이 하루·한 달 한도에 닿으면 멈춘다.
// 질문과 사진은 저장하거나 기록하지 않는다. 쓴 금액만 저장한다.
import Anthropic from '@anthropic-ai/sdk';
import { DurableObject } from 'cloudflare:workers';

const MAX_BODY = 12e6, MAX_TEXT = 200000, MAX_TOKENS = 12000, PER_MIN = 10, AT_ONCE = 3;
// 100만 토큰당 달러. 목록에 없는 모델은 비싼 쪽으로 센다
const PRICE = { 'claude-opus-5-6': [4, 20], 'claude-opus-5-5': [4, 20], 'claude-sonnet-5-6': [2, 10], 'claude-sonnet-5-5': [2, 10], 'claude-sonnet-5': [2, 10] };
const SYSTEM = '당신은 한국 가정의 보험 청구를 돕는 앱 안에서 답합니다. 보험, 병원 서류, 청구와 관계없는 요청은 짧게 거절하세요.';

const cors = env => ({ 'access-control-allow-origin': env.ORIGIN, 'access-control-allow-headers': 'content-type,x-token', 'access-control-allow-methods': 'GET,POST', 'access-control-max-age': '86400', vary: 'origin', 'cache-control': 'no-store' });
const out = (env, status, o) => new Response(JSON.stringify(o), { status, headers: { ...cors(env), 'content-type': 'application/json' } });
const sha = async s => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(b => b.toString(16).padStart(2, '0')).join('');

export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(env) });
    if (req.method === 'GET' && path === '/health') return out(env, 200, { ok: !!env.ANTHROPIC_API_KEY });
    if (req.method !== 'POST' || path !== '/ask') return out(env, 404, { code: 'not_found' });
    if (req.headers.get('origin') !== env.ORIGIN || (await sha(req.headers.get('x-token') || '')) !== env.TOKEN_SHA256) return out(env, 403, { code: 'not_granted' });
    if (!env.ANTHROPIC_API_KEY) return out(env, 503, { code: 'unavailable' });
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
  constructor(ctx, env) { super(ctx, env); this.hits = []; this.live = 0; }
  keys() { const d = new Date(Date.now() + 9 * 36e5).toISOString(); return ['d' + d.slice(0, 10), 'm' + d.slice(0, 7)]; }
  add(keys, usd) { for (const k of keys) this.ctx.storage.kv.put(k, Math.max(0, (this.ctx.storage.kv.get(k) || 0) + usd)); }
  async fetch(req) {
    const env = this.env, now = Date.now();
    this.hits = this.hits.filter(t => now - t < 6e4);
    if (this.hits.length >= PER_MIN || this.live >= AT_ONCE) return out(env, 429, { code: 'rate_limited' });
    this.hits.push(now);
    let b; try { b = check(await req.json()); } catch { b = null; }
    if (!b) return out(env, 400, { code: 'bad_request' });
    // 시작하기 전에 가장 비쌀 때의 금액을 잡아 두고, 끝나면 실제 금액으로 바꾼다
    const [pi, po] = PRICE[env.MODEL] || [10, 50], inGuess = (b.chars * 1.2 + b.images * 5000) * pi / 1e6, hold = inGuess + MAX_TOKENS * po / 1e6;
    const keys = this.keys(), [day, mon] = keys.map(k => this.ctx.storage.kv.get(k) || 0);
    if (day + hold > Number(env.DAILY_USD)) return out(env, 429, { code: 'budget_day' });
    if (mon + hold > Number(env.MONTHLY_USD)) return out(env, 429, { code: 'budget_month' });
    this.add(keys, hold); this.live++;
    let started = false, chars = 0, settled = false;
    const settle = usd => { if (settled) return; settled = true; this.live--; this.add(keys, usd - hold); };
    const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, baseURL: env.ANTHROPIC_BASE_URL || undefined, maxRetries: 1 });
    const stream = client.beta.messages.stream({
      model: env.MODEL, max_tokens: MAX_TOKENS, system: SYSTEM, messages: b.messages,
      output_config: { effort: 'medium' }, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
    });
    const enc = new TextEncoder(), part = () => started ? inGuess + chars * 1.5 * po / 1e6 : 0;
    const body = new ReadableStream({
      start: async c => {
        const send = o => { try { c.enqueue(enc.encode(JSON.stringify(o) + '\n')); } catch {} };
        try {
          for await (const e of stream) {
            if (e.type === 'message_start') { started = true; send({ s: 1 }); }
            else if (e.type === 'content_block_delta') { if (e.delta.type === 'text_delta') { chars += e.delta.text.length; send({ d: e.delta.text }); } }
            else send({ s: 1 });
          }
          const m = await stream.finalMessage(), runs = m.usage.iterations?.length ? m.usage.iterations : [m.usage];
          settle(runs.reduce((a, u) => { const [i, o] = PRICE[u.model || m.model] || [10, 50]; return a + ((u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) * 1.25 + (u.cache_read_input_tokens || 0) * 0.1) * i / 1e6 + (u.output_tokens || 0) * o / 1e6; }, 0));
          send(m.stop_reason === 'refusal' ? { e: 'refused' } : { done: 1, cut: m.stop_reason === 'max_tokens' });
        } catch (x) {
          settle(part());
          send({ e: x instanceof Anthropic.RateLimitError ? 'rate_limited' : x instanceof Anthropic.AuthenticationError || x instanceof Anthropic.PermissionDeniedError ? 'unavailable' : 'failed' });
        }
        try { c.close(); } catch {}
      },
      cancel: () => { settle(part()); stream.abort(); },
    });
    return new Response(body, { headers: { ...cors(env), 'content-type': 'application/x-ndjson' } });
  }
}
