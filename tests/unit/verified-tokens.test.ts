import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import argon2 from 'argon2';

// A key pays for argon2 once; revoking or rotating it still counts at once (src/auth.ts verifiedTokens).
const dir = mkdtempSync(path.join(os.tmpdir(), 'ws-verified-'));
process.env.DATA_DIR = dir;
let auth: typeof import('../../src/auth.js');
const spy = vi.spyOn(argon2, 'verify');
const calls = () => spy.mock.calls.length;
const reset = () => { spy.mockClear(); };

const keys = ['first', 'second', 'last'];
const file = path.join(dir, 'tenants.json');
let hashes: Record<string, string>;
const record = (name: string, extra = {}) => ({ displayName: name, bearerHash: hashes[name], expiringHashes: [], createdAt: '', lastUsedAt: null, ...extra });
const store = (tenants: object) => { writeFileSync(file, JSON.stringify(tenants)); auth.invalidateTenantsCache(); };
const all = () => Object.fromEntries(keys.map((k) => [k, record(k)]));

async function who(token: string): Promise<string | null> {
  const req = { headers: { authorization: `Bearer ${token}` } } as never as import('express').Request;
  const res = { status: () => res, json: () => res, set: () => res } as never as import('express').Response;
  let passed = false;
  await auth.requireBearer(req, res, () => { passed = true; });
  return passed ? req.tenant!.id : null;
}

beforeAll(async () => {
  hashes = Object.fromEntries(await Promise.all(keys.map(async (k) => [k, await argon2.hash(k)])));
  auth = await import('../../src/auth.js');
});
beforeEach(reset);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it('a key that passed once is not hashed again, whatever its position', async () => {
  store(all());
  expect((await who('last'))).toBe('last');
  expect(calls()).toBe(keys.length);
  reset();
  expect((await who('last'))).toBe('last');
  expect(calls()).toBe(0);
});

it('a remembered key is refused as soon as it is revoked, and works again if restored', async () => {
  store(all());
  expect((await who('last'))).toBe('last');
  const { last, ...rest } = all();
  store(rest);
  expect((await who('last'))).toBe(null);
  store({ ...rest, last });
  expect((await who('last'))).toBe('last');
});

it('a rotated key works until its grace ends, then is refused', async () => {
  const rotated = (expiresAt: number) => ({ last: record('last', { bearerHash: hashes.first, expiringHashes: [{ hash: hashes.last, expiresAt }] }) });
  store(rotated(Number.MAX_SAFE_INTEGER));
  expect((await who('last'))).toBe('last');
  store(rotated(0));
  expect((await who('last'))).toBe(null);
  expect((await who('first'))).toBe('last');
});

it('a wrong key is refused every time and never remembered', async () => {
  store(all());
  expect((await who('wrong'))).toBe(null);
  expect((await who('last'))).toBe('last');
  expect((await who('wrong'))).toBe(null);
});
