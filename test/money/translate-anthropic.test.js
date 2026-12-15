import { test } from 'node:test';
import assert from 'node:assert/strict';
import { onRequestPost } from '../../functions/api/translate.js';

const req = (texts = ['Check today']) => new Request('http://localhost/api/translate', {
  method: 'POST', body: JSON.stringify({ to: 'es', texts }),
});
function bindings({ spent = 0, key = 'fixture-not-a-secret' } = {}) {
  const kv = new Map();
  const spend = [];
  return {
    kv, spend,
    env: {
      ANTHROPIC_API_KEY: key,
      SESSIONS: { get: async (k) => kv.get(k), put: async (k,v) => kv.set(k,v) },
      DB: { prepare: () => ({ bind: (...args) => ({
        first: async () => ({ c: spent }), run: async () => spend.push(args),
      }) }) },
    },
  };
}
test('Sonnet 5.5 request parses text after thinking and meters once; cached retry makes no request', async (t) => {
  const { env, spend } = bindings();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    calls++;
    assert.equal(url, 'https://api.anthropic.com/v1/messages');
    const body = JSON.parse(opts.body);
    assert.equal(body.model, 'claude-sonnet-5-5');
    assert.equal(body.max_tokens, 4000);
    assert.deepEqual(body.thinking, { type: 'between_tools' });
    assert.deepEqual(body.output_config, { effort: 'low' });
    for (const key of ['temperature', 'top_p', 'top_k']) assert.ok(!(key in body));
    return Response.json({ usage: { input_tokens: 100, output_tokens: 20 }, stop_reason: 'end_turn', content: [
      { type: 'thinking', thinking: '' }, { type: 'text', text: '["Revisa' }, { type: 'text', text: ' hoy"]' },
    ] });
  });
  const result = await (await onRequestPost({ env, request: req() })).json();
  assert.equal(result.translations['Check today'], 'Revisa hoy');
  assert.equal(spend[0][4], 'claude-sonnet-5-5');
  assert.equal(spend[0][7], 400);
  const cached = await (await onRequestPost({ env, request: req() })).json();
  assert.equal(cached.cached, 1);
  assert.equal(calls, 1);
});
test('refusal, malformed or incomplete output does not populate cache; metering remains intact', async (t) => {
  const replies = [
    { stop_reason: 'refusal', content: [{ type: 'text', text: '["No"]' }] },
    { stop_reason: 'end_turn', content: [{ type: 'text', text: '[null]' }] },
    { stop_reason: 'max_tokens', content: [{ type: 'text', text: '["Incompleto"]' }] },
  ];
  const { env, kv, spend } = bindings();
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    ...replies.shift(), usage: { input_tokens: 10, output_tokens: 5 },
  }));
  for (let i = 0; i < 3; i++) {
    const result = await (await onRequestPost({ env, request: req() })).json();
    assert.deepEqual(result, { ok: true, translations: {}, unavailable: true, missing: 1 });
  }
  assert.equal([...kv.keys()].filter((key) => key.startsWith('tr:')).length, 0);
  assert.equal(spend.length, 3);
});
test('missing credentials, full budget, or unreadable budget produce no provider call', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw Error('unexpected network'); });
  for (const config of [{ key: '' }, { spent: 50_000_000 }, { spent: null }]) {
    const { env } = bindings(config);
    const r = await onRequestPost({ env, request: req() });
    assert.equal((await r.json()).unavailable, true);
  }
  assert.equal(fetch.mock.callCount(), 0);
});
