import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractErrorMessageFromSafeJson,
  readJsonResponseSafely,
} from './httpResponse';

test('readJsonResponseSafely parses valid JSON, classifies HTTP 200 HTML, 502 HTML, empty, malformed, and 429', async () => {
  const validRes = new Response(JSON.stringify({ ok: true, id: 'sc_1' }), {
    status: 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
  const valid = await readJsonResponseSafely<{ ok: boolean; id: string }>(validRes);
  assert.equal(valid.ok, true);
  assert.equal(valid.status, 200);
  assert.match(valid.contentType, /application\/json/);
  assert.deepEqual(valid.data, { ok: true, id: 'sc_1' });
  assert.equal(valid.parseError, undefined);
  assert.equal(valid.errorCategory, undefined);

  const html200Res = new Response('<!doctype html><html><body>SPA Index</body></html>', {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
  const html200 = await readJsonResponseSafely(html200Res);
  assert.equal(html200.ok, false);
  assert.equal(html200.status, 200);
  assert.equal(html200.errorCategory, 'unexpected_content_type');
  assert.match(html200.parseError || '', /HTML замість JSON \(HTTP 200\)/);

  const html502Res = new Response('<!doctype html><html><body>502 Bad Gateway</body></html>', {
    status: 502,
    headers: { 'Content-Type': 'text/html' },
  });
  const html502 = await readJsonResponseSafely(html502Res);
  assert.equal(html502.ok, false);
  assert.equal(html502.status, 502);
  assert.equal(html502.data, null);
  assert.equal(html502.errorCategory, 'unexpected_content_type');
  assert.match(html502.parseError || '', /HTML замість JSON.*502/);
  assert.match(extractErrorMessageFromSafeJson(html502, 'Fallback'), /HTTP 502/);

  const textPlainRes = new Response('not json plain text', {
    status: 200,
    headers: { 'Content-Type': 'text/plain' },
  });
  const textPlain = await readJsonResponseSafely(textPlainRes);
  assert.equal(textPlain.ok, false);
  assert.equal(textPlain.errorCategory, 'unexpected_content_type');

  const malformedJsonRes = new Response('{"broken": ', {
    status: 500,
    headers: { 'Content-Type': 'application/json' },
  });
  const malformedJson = await readJsonResponseSafely(malformedJsonRes);
  assert.equal(malformedJson.ok, false);
  assert.equal(malformedJson.errorCategory, 'malformed_json');

  const emptyRes = new Response('   ', { status: 504 });
  const empty = await readJsonResponseSafely(emptyRes);
  assert.equal(empty.ok, false);
  assert.equal(empty.data, null);
  assert.equal(empty.errorCategory, 'empty_response');
  assert.match(empty.parseError || '', /порожню відповідь.*504/);

  const rateLimitRes = new Response(
    JSON.stringify({ error: 'Quota exceeded', retryAfterSec: 17 }),
    { status: 429, headers: { 'Content-Type': 'application/json' } }
  );
  const rateLimit = await readJsonResponseSafely<{ error?: string; retryAfterSec?: number }>(rateLimitRes);
  assert.equal(extractErrorMessageFromSafeJson(rateLimit, 'Fallback'), 'Quota exceeded (17s)');
});
