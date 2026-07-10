const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const licenseConfig = require('./license-config');

const OFFLINE_GRACE_MS = 3 * 24 * 60 * 60 * 1000;
const REVALIDATE_INTERVAL_MS = 20 * 60 * 1000;
const LICENSE_FILE = 'license.json';

const REVOKED_CODES = new Set(['disabled', 'expired', 'not_found', 'not_activated']);

let userDataPath = null;

function setUserDataPath(p) {
  userDataPath = p;
}

function licenseFilePath() {
  if (!userDataPath) throw new Error('license: userDataPath not set');
  return path.join(userDataPath, LICENSE_FILE);
}

function machineName() {
  return `${os.hostname()}-${os.userInfo().username}`;
}

function machineId() {
  const raw = `${os.hostname()}|${os.userInfo().username}|${os.homedir()}`;
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32);
}

function normalizeKey(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw.trim().replace(/\s+/g, '').toUpperCase();
}

function apiUrl(pathname) {
  const base = String(licenseConfig.apiUrl || 'http://localhost:3847').replace(/\/$/, '');
  return `${base}${pathname}`;
}

const ERROR_MESSAGES = {
  not_found: 'That license key was not found. Check the key and try again.',
  disabled: 'This license has been disabled. Message us on Telegram to renew.',
  expired: 'Your subscription has expired. Renew on Telegram to keep using ArcMotion.',
  machine_limit: 'This license is already active on the maximum number of machines.',
  not_activated: 'This machine is not activated. Enter your license key again.',
  invalid_key: 'Enter a valid license key.',
};

function friendlyError(code, fallback) {
  if (code && ERROR_MESSAGES[code]) return ERROR_MESSAGES[code];
  return fallback || 'Could not verify your license. Try again.';
}

function isRevokedCode(code) {
  return REVOKED_CODES.has(code);
}

function loadStored() {
  try {
    const p = licenseFilePath();
    if (!fs.existsSync(p)) return null;
    const doc = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!doc || !doc.licenseKey || !doc.machineId) return null;
    return doc;
  } catch (_) {
    return null;
  }
}

function saveStored(doc) {
  const p = licenseFilePath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(doc, null, 2), 'utf8');
}

function clearStored() {
  try {
    const p = licenseFilePath();
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch (_) {
    /* ignore */
  }
}

async function postLicense(pathname, body) {
  const res = await fetch(apiUrl(pathname), {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  let data = null;
  try {
    data = await res.json();
  } catch (_) {
    data = null;
  }
  return { httpOk: res.ok, status: res.status, data };
}

function withinOfflineGrace(stored) {
  const last = Number(stored && stored.lastOnlineCheck) || 0;
  return last > 0 && Date.now() - last < OFFLINE_GRACE_MS;
}

function publicStatus(stored, extra = {}) {
  if (!stored) {
    return { licensed: false, ...extra };
  }
  return {
    licensed: true,
    customerName: stored.customerName || null,
    productName: stored.productName || 'ArcMotion',
    machineName: stored.machineName || machineName(),
    expiresAt: stored.expiresAt || null,
    offline: !!extra.offline,
    lastValidatedAt: stored.lastOnlineCheck || stored.validatedAt || null,
  };
}

async function validateStored(stored) {
  const { httpOk, data } = await postLicense('/v1/validate', {
    licenseKey: stored.licenseKey,
    machineId: stored.machineId,
  });
  if (!httpOk || !data || data.ok !== true) {
    return {
      ok: false,
      error: friendlyError(data && data.code, data && data.message),
      code: (data && data.code) || 'validation_failed',
      explicit: httpOk === false && !!(data && data.code),
    };
  }
  const next = {
    ...stored,
    customerName: data.customerName || stored.customerName || null,
    productName: data.productName || stored.productName || 'ArcMotion',
    expiresAt: data.expiresAt ?? stored.expiresAt ?? null,
    lastOnlineCheck: Date.now(),
  };
  saveStored(next);
  return { ok: true, stored: next };
}

async function evaluateStored(stored) {
  try {
    const online = await validateStored(stored);
    if (online.ok) return { ok: true, stored: online.stored };
    if (isRevokedCode(online.code)) {
      clearStored();
      return {
        ok: false,
        reason: online.code,
        message: online.error,
        revoked: true,
      };
    }
    // Server responded but license is not valid — no offline grace, keep cache
    // only when the failure is ambiguous (e.g. gateway HTML) so a brief outage
    // does not force re-entry. Explicit revoke codes already cleared above.
    return {
      ok: false,
      reason: online.code || 'validation_failed',
      message: online.error,
    };
  } catch (_) {
    if (withinOfflineGrace(stored)) {
      return { ok: true, stored, offline: true, reason: 'offline_grace' };
    }
    return {
      ok: false,
      reason: 'offline_expired',
      message: 'Could not reach the license server and the offline grace period has expired.',
    };
  }
}

async function bootstrap({ skip = false } = {}) {
  if (skip) return { ok: true, skipped: true };

  const stored = loadStored();
  if (!stored) return { ok: false, reason: 'not_activated' };

  return evaluateStored(stored);
}

async function revalidate() {
  const stored = loadStored();
  if (!stored) {
    return { ok: false, reason: 'not_activated', revoked: true };
  }
  return evaluateStored(stored);
}

async function activate(licenseKey) {
  const key = normalizeKey(licenseKey);
  if (!key) return { ok: false, error: 'Enter your license key.' };

  const mid = machineId();
  const mname = machineName();

  let httpOk;
  let data;
  try {
    ({ httpOk, data } = await postLicense('/v1/activate', {
      licenseKey: key,
      machineId: mid,
      machineName: mname,
    }));
  } catch (err) {
    const hint =
      err && typeof err === 'object' && 'cause' in err && err.cause && typeof err.cause === 'object' && 'code' in err.cause && err.cause.code === 'ENOTFOUND'
        ? ' The app may be using an outdated license server address — reinstall the latest build from the website.'
        : '';
    return {
      ok: false,
      error: `Could not reach the license server. Check your internet connection and try again.${hint}`,
    };
  }

  if (!httpOk || !data || data.ok !== true) {
    if (!data) {
      return {
        ok: false,
        error: 'The license server returned an unexpected response. Try again in a few minutes.',
      };
    }
    const code = data.code || 'activation_failed';
    if (isRevokedCode(code)) {
      clearStored();
    }
    return { ok: false, error: friendlyError(code, data.message), code };
  }

  const stored = {
    licenseKey: key,
    machineId: mid,
    machineName: mname,
    customerName: data.customerName || null,
    productName: data.productName || 'ArcMotion',
    expiresAt: data.expiresAt ?? null,
    validatedAt: Date.now(),
    lastOnlineCheck: Date.now(),
  };
  saveStored(stored);
  return { ok: true, status: publicStatus(stored) };
}

async function deactivate() {
  const stored = loadStored();
  if (!stored) return { ok: true };

  try {
    await postLicense('/v1/deactivate', {
      licenseKey: stored.licenseKey,
      machineId: stored.machineId,
    });
  } catch (_) {
    /* still clear locally */
  }
  clearStored();
  return { ok: true };
}

function getStatus() {
  const stored = loadStored();
  return publicStatus(stored);
}

function isLicensedSync() {
  return !!loadStored();
}

/**
 * Packaged Setup/Portable builds must never honor `--skip-license`.
 * Unpackaged/dev can skip when the flag is present.
 */
function resolveSkipLicense(wantSkip, isPackaged) {
  return Boolean(wantSkip) && !Boolean(isPackaged);
}

/** Gate used by IPC handlers: skip flag (dev only) or an active license. */
function canUseApp(skipLicense, licenseActive) {
  return Boolean(skipLicense) || Boolean(licenseActive);
}

module.exports = {
  setUserDataPath,
  machineName,
  machineId,
  normalizeKey,
  friendlyError,
  isRevokedCode,
  withinOfflineGrace,
  OFFLINE_GRACE_MS,
  REVALIDATE_INTERVAL_MS,
  bootstrap,
  revalidate,
  activate,
  deactivate,
  getStatus,
  isLicensedSync,
  loadStored,
  clearStored,
  resolveSkipLicense,
  canUseApp,
};
