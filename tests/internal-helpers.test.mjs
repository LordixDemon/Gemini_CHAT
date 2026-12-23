import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  CONV_ID_RE,
  IMAGE_MIME_TYPES,
  addCappedSet,
  getImageMimeType,
  normalizeFileUriOrPath,
  readJsonFileSafe,
  setCappedMap,
  terminateChildProcess,
  uriToFsPath,
  writeJsonFile,
} from '../packages/bridge-core/src/internal-helpers.mjs';
import * as lanPeerDiscovery from '../packages/bridge-core/src/lan-peer-discovery.mjs';
import * as peerFederation from '../packages/bridge-core/src/peer-federation.mjs';

test('CONV_ID_RE validates length and allowed characters case-insensitively', () => {
  assert.equal(CONV_ID_RE.test('12345678'), true);
  assert.equal(CONV_ID_RE.test('aB3-cD4-Ef5'), true);
  assert.equal(CONV_ID_RE.test('3204d0a4-270e-4824-8b0b-2051422fbd06'), true);
  assert.equal(CONV_ID_RE.test('A'.repeat(64)), true);

  assert.equal(CONV_ID_RE.test(''), false);
  assert.equal(CONV_ID_RE.test('1234567'), false);
  assert.equal(CONV_ID_RE.test('a'.repeat(65)), false);
  assert.equal(CONV_ID_RE.test('valid_id_with_underscore'), false);
  assert.equal(CONV_ID_RE.test('valid id space'), false);
  assert.equal(CONV_ID_RE.test('../12345678'), false);
});

test('getImageMimeType resolves all 9 extensions case-insensitively and rejects non-images', () => {
  const expected = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.bmp': 'image/bmp',
    '.heic': 'image/heic',
    '.heif': 'image/heif',
    '.svg': 'image/svg+xml',
  };
  assert.deepEqual(IMAGE_MIME_TYPES, expected);
  assert.equal(Object.keys(IMAGE_MIME_TYPES).length, 9);

  for (const [ext, mime] of Object.entries(expected)) {
    assert.equal(getImageMimeType(`/tmp/sample${ext}`), mime);
    assert.equal(getImageMimeType(`/tmp/SAMPLE${ext.toUpperCase()}`), mime);
    const mixed = ext.slice(0, 2) + ext.slice(2).toUpperCase();
    assert.equal(getImageMimeType(`dir/asset${mixed}`), mime);
  }

  for (const nonImg of ['', null, undefined, '/tmp/noext', '/tmp/a.txt', '/tmp/a.pdf', '/tmp/a.png.bak', '.hidden']) {
    assert.equal(getImageMimeType(nonImg), '');
  }
});

test('uriToFsPath (strict) vs normalizeFileUriOrPath (lenient) handle #, <...>, encoding, and malformed URIs', () => {
  // Strict uriToFsPath semantics
  assert.equal(uriToFsPath('/Users/dev/c#-proj'), '/Users/dev/c#-proj');
  assert.equal(uriToFsPath('  /Users/dev/c#-proj  '), '/Users/dev/c#-proj');
  assert.equal(uriToFsPath('file:///tmp/a%20b.txt'), '/tmp/a b.txt');
  assert.equal(uriToFsPath('file://%ZZ'), '');
  assert.equal(uriToFsPath('</tmp/foo.png#L10>'), '</tmp/foo.png#L10>');
  assert.equal(uriToFsPath(''), '');
  assert.equal(uriToFsPath(null), '');
  assert.equal(uriToFsPath(123), '');

  // Lenient normalizeFileUriOrPath semantics
  assert.equal(normalizeFileUriOrPath('</tmp/foo.png#L10>'), '/tmp/foo.png');
  assert.equal(normalizeFileUriOrPath('  <file:///tmp/a%20b.png#L42>  '), '/tmp/a b.png');
  assert.equal(normalizeFileUriOrPath('/Users/dev/c#-proj'), '/Users/dev/c');
  assert.equal(normalizeFileUriOrPath('file:///tmp/bad%ZZ.png?v=1'), '/tmp/bad%ZZ.png');
  assert.doesNotThrow(() => {
    assert.equal(normalizeFileUriOrPath('file://%E0%A4%A'), '%E0%A4%A');
  });
  assert.equal(normalizeFileUriOrPath(''), '');
  assert.equal(normalizeFileUriOrPath('   '), '');
  assert.equal(normalizeFileUriOrPath(undefined), '');
});

test('setCappedMap and addCappedSet promote on overwrite and evict oldest (FIFO)', () => {
  const map = new Map();
  setCappedMap(map, 'noop', 1, 0);
  setCappedMap(map, 'neg', 1, -2);
  assert.equal(map.size, 0);

  setCappedMap(map, 'a', 1, 3);
  setCappedMap(map, 'b', 2, 3);
  setCappedMap(map, 'c', 3, 3);
  assert.deepEqual([...map.entries()], [['a', 1], ['b', 2], ['c', 3]]);

  // Promote existing key 'a' to most recent position
  setCappedMap(map, 'a', 10, 3);
  assert.deepEqual([...map.entries()], [['b', 2], ['c', 3], ['a', 10]]);

  // Insert new key 'd' -> evicts oldest ('b')
  setCappedMap(map, 'd', 4, 3);
  assert.deepEqual([...map.entries()], [['c', 3], ['a', 10], ['d', 4]]);

  // Shrink cap -> evicts until size < maxSize before inserting
  setCappedMap(map, 'e', 5, 2);
  assert.deepEqual([...map.entries()], [['d', 4], ['e', 5]]);

  const set = new Set();
  addCappedSet(set, 'noop', 0);
  addCappedSet(set, 'neg', -1);
  assert.equal(set.size, 0);

  addCappedSet(set, 'x', 3);
  addCappedSet(set, 'y', 3);
  addCappedSet(set, 'z', 3);
  assert.deepEqual([...set.values()], ['x', 'y', 'z']);

  // Promote existing value 'x'
  addCappedSet(set, 'x', 3);
  assert.deepEqual([...set.values()], ['y', 'z', 'x']);

  // Evict oldest ('y')
  addCappedSet(set, 'w', 3);
  assert.deepEqual([...set.values()], ['z', 'x', 'w']);

  // Shrink cap
  addCappedSet(set, 'q', 2);
  assert.deepEqual([...set.values()], ['w', 'q']);
});

test('terminateChildProcess clears kill timer on fast exit and does not send SIGKILL', async () => {
  const signals = [];
  let timerCreated = 0;
  let timerCleared = 0;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const createdTimers = new Set();

  globalThis.setTimeout = (...args) => {
    timerCreated += 1;
    const id = origSetTimeout(...args);
    createdTimers.add(id);
    return id;
  };
  globalThis.clearTimeout = (id) => {
    if (createdTimers.delete(id)) timerCleared += 1;
    return origClearTimeout(id);
  };

  try {
    const proc = new EventEmitter();
    proc.exitCode = null;
    proc.signalCode = null;
    proc.kill = (sig) => {
      signals.push(sig);
    };

    terminateChildProcess(proc, { graceMs: 30 });
    assert.deepEqual(signals, ['SIGTERM']);
    assert.equal(timerCreated, 1);

    proc.exitCode = 0;
    proc.emit('exit', 0, null);
    assert.equal(timerCleared, 1);
    assert.equal(proc.listenerCount('exit'), 0);
    assert.equal(proc.listenerCount('close'), 0);

    await new Promise((resolve) => origSetTimeout(resolve, 60));
    assert.deepEqual(signals, ['SIGTERM']);
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});

test('terminateChildProcess sends SIGKILL after graceMs when SIGTERM is ignored', async () => {
  const signals = [];
  const proc = new EventEmitter();
  proc.exitCode = null;
  proc.signalCode = null;
  proc.kill = (sig) => {
    signals.push(sig);
  };

  terminateChildProcess(proc, { graceMs: 30 });
  assert.deepEqual(signals, ['SIGTERM']);

  await new Promise((resolve) => setTimeout(resolve, 75));
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(proc.listenerCount('exit'), 0);
  assert.equal(proc.listenerCount('close'), 0);
});

test('terminateChildProcess does not schedule a timer when SIGTERM throws', async () => {
  let timerCreated = 0;
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (...args) => {
    timerCreated += 1;
    return origSetTimeout(...args);
  };

  try {
    const proc = new EventEmitter();
    proc.exitCode = null;
    proc.signalCode = null;
    proc.kill = () => {
      throw new Error('ESRCH');
    };

    assert.doesNotThrow(() => terminateChildProcess(proc, { graceMs: 30 }));
    assert.equal(timerCreated, 0);
    assert.equal(proc.listenerCount('exit'), 0);
    assert.equal(proc.listenerCount('close'), 0);
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }
});

test('readJsonFileSafe and writeJsonFile handle fallback, mkdir, 0o600 mode, and write errors', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-internal-helpers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fallback = { ok: false };
  assert.equal(readJsonFileSafe('', fallback), fallback);
  assert.equal(readJsonFileSafe(join(dir, 'missing.json'), fallback), fallback);

  const brokenPath = join(dir, 'broken.json');
  writeFileSync(brokenPath, '{ invalid json', 'utf-8');
  assert.equal(readJsonFileSafe(brokenPath, fallback), fallback);

  const nestedPath = join(dir, 'nested', 'deep', 'config.json');
  const payload = { version: 1, peers: ['a', 'b'] };
  writeJsonFile(nestedPath, payload, { mode: 0o600 });
  assert.deepEqual(readJsonFileSafe(nestedPath, null), payload);
  if (process.platform !== 'win32') {
    assert.equal(statSync(nestedPath).mode & 0o777, 0o600);
  }

  // Writing to an existing directory must throw
  assert.throws(() => writeJsonFile(dir, { bad: true }));
});

test('peer-federation.mjs re-exports exact references from lan-peer-discovery.mjs', () => {
  assert.strictEqual(peerFederation.FEDERATED_ID_PREFIX, lanPeerDiscovery.FEDERATED_ID_PREFIX);
  assert.strictEqual(peerFederation.makeFederatedId, lanPeerDiscovery.makeFederatedId);
  assert.strictEqual(peerFederation.parseFederatedId, lanPeerDiscovery.parseFederatedId);
  assert.strictEqual(peerFederation.discoverLanBridges, lanPeerDiscovery.discoverLanBridges);
});
