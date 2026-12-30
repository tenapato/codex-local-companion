import test from 'node:test';
import assert from 'node:assert/strict';
import { Pairings } from '../src/pairing.js';
import { draftRpc } from '../src/returns.js';
import { networkConfig } from '../src/network.js';
import { prepareChat } from '../client/index.js';

test('no-key chats use only bare official links and explicit one-time draft instructions', () => {
  const ticket = { code: 'x'.repeat(32), id: 'private-read-id', expiresAt: 90000 };
  for (const provider of ['claude', 'gemini'] as const) {
    const manual = prepareChat(provider, ' private changes ');
    assert.equal(
      manual.url,
      provider === 'claude' ? 'https://claude.ai/new' : 'https://gemini.google.com/app',
    );
    assert.equal(manual.prompt, 'private changes');
    const linked = prepareChat(provider, manual.prompt, ticket);
    assert.equal(linked.url, manual.url);
    assert.ok(linked.prompt.includes(ticket.code));
    assert.ok(!linked.prompt.includes(ticket.id));
    assert.match(linked.prompt, /confirm/);
  }
});

test('returns require opt-in, expire with the session and cannot be read by another pairing', () => {
  assert.throws(() => networkConfig({ CLC_DRAFT_MCP: '1' }), /public_origin_required/);
  assert.equal(
    networkConfig({ CLC_PUBLIC_ORIGIN: 'https://companion.example.com', CLC_DRAFT_MCP: '1' }).draftMcp,
    true,
  );
  let now = 0;
  const p = new Pairings(() => now);
  const origin = 'https://build.example.com';
  const { session } = p.redeem(origin, p.issue(origin, 'test').code);
  const r = p.returns;
  const t = r.create(session);
  assert.throws(() => r.read('other', t.id), /return_not_found/);
  assert.throws(() => r.read('other', t.id, true), /return_not_found/);
  assert.deepEqual(r.read(session.id, t.id), { draft: null });
  for (const text of [' ', 'x'.repeat(16001), 'bad\0', null]) assert.equal(r.submit(t.code, text), false);
  assert.equal(r.submit(t.id, 'confused id'), false);
  assert.equal(r.submit(t.code, 'hello'), true);
  assert.equal(r.submit(t.code, 'changed'), false);
  assert.equal(r.read(session.id, t.id).draft, 'hello');
  now = 600000;
  assert.throws(() => r.read(session.id, t.id), /return_not_found/);
  const cancelled = r.create(session);
  r.read(session.id, cancelled.id, true);
  assert.equal(r.submit(cancelled.code, 'late'), false);
  now = session.expiresAt - 1;
  const late = r.create(session);
  now++;
  assert.equal(r.submit(late.code, 'late'), false);
});

test('return tool never exposes a private method, token or draft', () => {
  const p = new Pairings();
  const origin = 'https://build.example.com';
  const { session } = p.redeem(origin, p.issue(origin, 'test').code);
  const ticket = p.returns.create(session);
  const call = (method: string, params?: object) =>
    draftRpc({ id: 1, jsonrpc: '2.0', method, params }, p.returns) as any;
  assert.equal(call('tools/list').result.tools.length, 1);
  assert.equal(call('tools/list').result.tools[0].name, 'return_draft');
  for (const m of ['jobs/submit', 'resources/read', 'returns/read']) assert.equal(call(m).error.code, -32601);
  assert.equal(call('tools/call', { name: 'generate', arguments: {} }).error.code, -32602);
  const args = { code: ticket.code, draft: 'sensitive text' };
  const send = () => call('tools/call', { name: 'return_draft', arguments: args });
  const result = send();
  assert.equal(result.result.isError, false);
  assert.ok(!JSON.stringify(result).includes(args.draft));
  assert.ok(!JSON.stringify(result).includes(args.code));
  assert.equal(send().result.isError, true);
  const second = p.returns.create(session);
  p.revoke(session.id);
  assert.equal(p.returns.submit(second.code, 'late'), false);
  assert.throws(() => p.returns.read(session.id, ticket.id), /return_not_found/);
});

test('a release is private to a grant, expires, and cannot use a public return code', () => {
  let now = 100;
  const p = new Pairings(() => now);
  const origin = 'https://build.example.com';
  const { session } = p.redeem(origin, p.issue(origin, 'test', false, true).code);
  const r = p.returns;
  const t = r.share(session, 'grant', 'Faster search');
  assert.equal(r.submit('', 'hello'), false);
  assert.equal(r.pending('different grant'), null);
  assert.deepEqual(r.pending('grant'), { releaseId: t.id, changes: 'Faster search' });
  assert.equal(r.finish('grant', t.id, 'a'.repeat(4001)), false);
  now = t.expiresAt;
  assert.equal(r.pending('grant'), null);
  assert.equal(r.finish('grant', t.id, 'late'), false);
  assert.throws(() => r.read(session.id, t.id), /return_not_found/);
});

test('listing format is explicit and scoped to the approved chat grant', () => {
  const p = new Pairings();
  const origin = 'https://build.example.com';
  const { session } = p.redeem(origin, p.issue(origin, 'test', false, true).code);
  const r = p.returns;
  assert.throws(() => r.share(session, 'grant', 'changes', 'unknown'), /invalid_input/);
  const ticket = r.share(session, 'grant', 'changes', 'listing');
  assert.equal(r.pending('other'), null);
  assert.equal(r.finish('grant', ticket.id, 'premature'), false);
  assert.deepEqual(r.pending('grant'), { releaseId: ticket.id, changes: 'changes', format: 'listing' });
  assert.equal(r.finish('grant', ticket.id, 'a'.repeat(16001)), false);
  const draft = JSON.stringify({ description: 'A'.repeat(3000), keywords: 'search', whatsNew: 'B'.repeat(2000) });
  assert.equal(r.finish('grant', ticket.id, draft), true);
  assert.equal(r.read(session.id, ticket.id).draft, draft);
});
