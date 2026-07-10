import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const mod = await import(pathToFileURL(path.join(root, 'electron/license.js')).href);
const license = mod.default || mod;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'motionlite-license-'));
license.setUserDataPath(tmpDir);

test.after(() => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
});

test('normalizeKey trims and uppercases', () => {
  assert.equal(license.normalizeKey('  ml-abcd-1234  '), 'ML-ABCD-1234');
  assert.equal(license.normalizeKey(''), '');
});

test('friendlyError maps known codes', () => {
  assert.match(license.friendlyError('expired'), /expired/i);
  assert.match(license.friendlyError('disabled'), /disabled/i);
});

test('isRevokedCode identifies server revocation codes', () => {
  assert.equal(license.isRevokedCode('disabled'), true);
  assert.equal(license.isRevokedCode('expired'), true);
  assert.equal(license.isRevokedCode('not_found'), true);
  assert.equal(license.isRevokedCode('not_activated'), true);
  assert.equal(license.isRevokedCode('validation_failed'), false);
});

test('withinOfflineGrace respects the grace window', () => {
  const now = Date.now();
  assert.equal(license.withinOfflineGrace({ lastOnlineCheck: now - 1000 }), true);
  assert.equal(
    license.withinOfflineGrace({ lastOnlineCheck: now - license.OFFLINE_GRACE_MS - 1 }),
    false,
  );
});

test('bootstrap allows offline grace only on network errors', async () => {
  license.clearStored();
  const stored = {
    licenseKey: 'ML-TEST-KEY',
    machineId: license.machineId(),
    machineName: 'test-machine',
    lastOnlineCheck: Date.now() - 60_000,
  };
  fs.writeFileSync(path.join(tmpDir, 'license.json'), JSON.stringify(stored), 'utf8');

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('offline');
  };
  try {
    const result = await license.bootstrap();
    assert.equal(result.ok, true);
    assert.equal(result.offline, true);
  } finally {
    globalThis.fetch = originalFetch;
    license.clearStored();
  }
});

test('bootstrap rejects disabled license even within offline grace', async () => {
  license.clearStored();
  const stored = {
    licenseKey: 'ML-DISABLED-KEY',
    machineId: license.machineId(),
    machineName: 'test-machine',
    lastOnlineCheck: Date.now() - 60_000,
  };
  fs.writeFileSync(path.join(tmpDir, 'license.json'), JSON.stringify(stored), 'utf8');

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false,
    status: 403,
    async json() {
      return { ok: false, code: 'disabled', message: 'disabled' };
    },
  });
  try {
    const result = await license.bootstrap();
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'disabled');
    assert.equal(result.revoked, true);
    assert.equal(license.loadStored(), null);
  } finally {
    globalThis.fetch = originalFetch;
    license.clearStored();
  }
});

test('activate stores a successful API response', async () => {
  license.clearStored();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    assert.match(String(url), /\/v1\/activate$/);
    const body = JSON.parse(opts.body);
    assert.equal(body.licenseKey, 'ML-ABCD-EFGH-IJKL');
    assert.ok(body.machineId);
    return {
      ok: true,
      async json() {
        return {
          ok: true,
          customerName: 'Buyer',
          expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
          productName: 'ArcMotion',
        };
      },
    };
  };
  try {
    const result = await license.activate('ml-abcd-efgh-ijkl');
    assert.equal(result.ok, true);
    const saved = license.loadStored();
    assert.equal(saved.licenseKey, 'ML-ABCD-EFGH-IJKL');
    assert.equal(saved.customerName, 'Buyer');
    assert.ok(saved.machineId);
  } finally {
    globalThis.fetch = originalFetch;
    license.clearStored();
  }
});

test('bootstrap clears stored license when server reports expired', async () => {
  license.clearStored();
  const stored = {
    licenseKey: 'ML-OLD-KEY',
    machineId: license.machineId(),
    machineName: 'test-machine',
    lastOnlineCheck: Date.now() - 60_000,
  };
  fs.writeFileSync(path.join(tmpDir, 'license.json'), JSON.stringify(stored), 'utf8');

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false,
    status: 403,
    async json() {
      return { ok: false, code: 'expired', message: 'expired' };
    },
  });
  try {
    const result = await license.bootstrap();
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'expired');
    assert.equal(result.revoked, true);
    assert.equal(license.loadStored(), null);
  } finally {
    globalThis.fetch = originalFetch;
    license.clearStored();
  }
});

test('revalidate clears stored license when server reports disabled', async () => {
  license.clearStored();
  const stored = {
    licenseKey: 'ML-LIVE-KEY',
    machineId: license.machineId(),
    machineName: 'test-machine',
    lastOnlineCheck: Date.now() - 60_000,
  };
  fs.writeFileSync(path.join(tmpDir, 'license.json'), JSON.stringify(stored), 'utf8');

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false,
    status: 403,
    async json() {
      return { ok: false, code: 'disabled', message: 'disabled' };
    },
  });
  try {
    const result = await license.revalidate();
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'disabled');
    assert.equal(result.revoked, true);
    assert.equal(license.loadStored(), null);
  } finally {
    globalThis.fetch = originalFetch;
    license.clearStored();
  }
});

test('revalidate allows offline grace on network errors', async () => {
  license.clearStored();
  const stored = {
    licenseKey: 'ML-OFFLINE-KEY',
    machineId: license.machineId(),
    machineName: 'test-machine',
    lastOnlineCheck: Date.now() - 60_000,
  };
  fs.writeFileSync(path.join(tmpDir, 'license.json'), JSON.stringify(stored), 'utf8');

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('network down');
  };
  try {
    const result = await license.revalidate();
    assert.equal(result.ok, true);
    assert.equal(result.offline, true);
    assert.equal(license.loadStored().licenseKey, 'ML-OFFLINE-KEY');
  } finally {
    globalThis.fetch = originalFetch;
    license.clearStored();
  }
});

test('revalidate reports not_activated when cache is empty', async () => {
  license.clearStored();
  const result = await license.revalidate();
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'not_activated');
  assert.equal(result.revoked, true);
});

test('bootstrap rejects not_activated (revoked machine) and clears cache', async () => {
  license.clearStored();
  const stored = {
    licenseKey: 'ML-REVOKED-MACHINE',
    machineId: license.machineId(),
    machineName: 'test-machine',
    lastOnlineCheck: Date.now() - 60_000,
  };
  fs.writeFileSync(path.join(tmpDir, 'license.json'), JSON.stringify(stored), 'utf8');

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false,
    status: 403,
    async json() {
      return { ok: false, code: 'not_activated', message: 'not activated' };
    },
  });
  try {
    const result = await license.bootstrap();
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'not_activated');
    assert.equal(result.revoked, true);
    assert.equal(license.loadStored(), null);
  } finally {
    globalThis.fetch = originalFetch;
    license.clearStored();
  }
});

test('activate clears cache when server reports disabled', async () => {
  license.clearStored();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false,
    status: 403,
    async json() {
      return { ok: false, code: 'disabled', message: 'disabled' };
    },
  });
  try {
    // Seed a stale cache first
    fs.writeFileSync(
      path.join(tmpDir, 'license.json'),
      JSON.stringify({
        licenseKey: 'ML-OLD',
        machineId: license.machineId(),
        lastOnlineCheck: Date.now(),
      }),
      'utf8',
    );
    const result = await license.activate('ml-disabled-key');
    assert.equal(result.ok, false);
    assert.match(result.error, /disabled/i);
    assert.equal(license.loadStored(), null);
  } finally {
    globalThis.fetch = originalFetch;
    license.clearStored();
  }
});

test('resolveSkipLicense ignores --skip-license when packaged', () => {
  assert.equal(license.resolveSkipLicense(true, true), false);
  assert.equal(license.resolveSkipLicense(true, false), true);
  assert.equal(license.resolveSkipLicense(false, false), false);
  assert.equal(license.resolveSkipLicense(false, true), false);
});

test('canUseApp requires license unless skip is allowed', () => {
  assert.equal(license.canUseApp(true, false), true);
  assert.equal(license.canUseApp(false, true), true);
  assert.equal(license.canUseApp(false, false), false);
  assert.equal(license.canUseApp(true, true), true);
});

test('bootstrap skip flag returns skipped without touching cache', async () => {
  license.clearStored();
  const result = await license.bootstrap({ skip: true });
  assert.equal(result.ok, true);
  assert.equal(result.skipped, true);
  assert.equal(license.loadStored(), null);
});

test('license-config defaults to akbariouz Telegram', async () => {
  const cfg = await import(pathToFileURL(path.join(root, 'electron/license-config.js')).href);
  const config = cfg.default || cfg;
  assert.equal(config.purchaseUrl, 'https://t.me/akbariouz');
  assert.equal(config.supportTelegram, 'https://t.me/akbariouz');
});
