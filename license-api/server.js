const http = require('http');
const crypto = require('crypto');
const { URL } = require('url');
const { openDb } = require('./db');
const { randomId, generateLicenseKey } = require('./keys');

const PORT = Number(process.env.LICENSE_API_PORT) || 3847;
const ADMIN_PASSWORD = process.env.LICENSE_ADMIN_PASSWORD || 'motionlite-admin';
const ADMIN_SECRET = process.env.LICENSE_ADMIN_SECRET || crypto.randomBytes(32).toString('hex');
const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const db = openDb();

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type, authorization',
    'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  });
  res.end(payload);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) {
        reject(new Error('payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (_) {
        reject(new Error('invalid json'));
      }
    });
    req.on('error', reject);
  });
}

function signToken() {
  const exp = Date.now() + TOKEN_TTL_MS;
  const body = Buffer.from(JSON.stringify({ exp })).toString('base64url');
  const sig = crypto.createHmac('sha256', ADMIN_SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return false;
  const [body, sig] = token.split('.');
  if (!body || !sig) return false;
  const expected = crypto.createHmac('sha256', ADMIN_SECRET).update(body).digest('base64url');
  if (sig.length !== expected.length) return false;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return Number(payload.exp) > Date.now();
  } catch (_) {
    return false;
  }
}

function authAdmin(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  return verifyToken(token);
}

function normalizeKey(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw.trim().replace(/\s+/g, '').toUpperCase();
}

function getLicenseByKey(key) {
  return db.prepare('SELECT * FROM licenses WHERE license_key = ?').get(key);
}

function licenseIsValid(license) {
  if (!license) return { ok: false, code: 'not_found', message: 'License key not found.' };
  if (!license.active) {
    return { ok: false, code: 'disabled', message: 'This license has been disabled. Contact support on Telegram.' };
  }
  if (license.expires_at && Date.now() > license.expires_at) {
    return { ok: false, code: 'expired', message: 'This subscription has expired. Renew on Telegram to continue.' };
  }
  return { ok: true };
}

function licenseRowToPublic(row, activations = []) {
  return {
    id: row.id,
    key: row.license_key,
    customerName: row.customer_name,
    customerTelegram: row.customer_telegram,
    notes: row.notes,
    active: !!row.active,
    maxMachines: row.max_machines,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    activations: activations.map((a) => ({
      id: a.id,
      machineId: a.machine_id,
      machineName: a.machine_name,
      activatedAt: a.activated_at,
      lastSeenAt: a.last_seen_at,
    })),
  };
}

function listActivations(licenseId) {
  return db
    .prepare('SELECT * FROM activations WHERE license_id = ? ORDER BY last_seen_at DESC')
    .all(licenseId);
}

function handleActivate(body) {
  const key = normalizeKey(body.licenseKey || body.license_key || '');
  const machineId = String(body.machineId || body.machine_id || '').trim();
  const machineName = String(body.machineName || body.machine_name || 'Unknown machine').trim();

  if (!key) return { status: 400, body: { ok: false, code: 'invalid_key', message: 'Enter a license key.' } };
  if (!machineId) {
    return { status: 400, body: { ok: false, code: 'invalid_machine', message: 'Machine id missing.' } };
  }

  const license = getLicenseByKey(key);
  const valid = licenseIsValid(license);
  if (!valid.ok) return { status: 403, body: { ok: false, ...valid } };

  const existing = db
    .prepare('SELECT * FROM activations WHERE license_id = ? AND machine_id = ?')
    .get(license.id, machineId);

  const now = Date.now();
  if (existing) {
    db.prepare('UPDATE activations SET last_seen_at = ?, machine_name = ? WHERE id = ?').run(
      now,
      machineName,
      existing.id,
    );
  } else {
    const count = db
      .prepare('SELECT COUNT(*) AS c FROM activations WHERE license_id = ?')
      .get(license.id).c;
    if (count >= license.max_machines) {
      return {
        status: 403,
        body: {
          ok: false,
          code: 'machine_limit',
          message: `This license is already active on ${license.max_machines} machines.`,
        },
      };
    }
    db.prepare(
      'INSERT INTO activations (id, license_id, machine_id, machine_name, activated_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(randomId(), license.id, machineId, machineName, now, now);
  }

  return {
    status: 200,
    body: {
      ok: true,
      customerName: license.customer_name,
      customerTelegram: license.customer_telegram,
      expiresAt: license.expires_at,
      productName: 'ArcMotion',
    },
  };
}

function handleValidate(body) {
  const key = normalizeKey(body.licenseKey || body.license_key || '');
  const machineId = String(body.machineId || body.machine_id || '').trim();
  if (!key || !machineId) {
    return { status: 400, body: { ok: false, code: 'invalid_request', message: 'Missing key or machine id.' } };
  }

  const license = getLicenseByKey(key);
  const valid = licenseIsValid(license);
  if (!valid.ok) return { status: 403, body: { ok: false, ...valid } };

  const activation = db
    .prepare('SELECT * FROM activations WHERE license_id = ? AND machine_id = ?')
    .get(license.id, machineId);
  if (!activation) {
    return {
      status: 403,
      body: {
        ok: false,
        code: 'not_activated',
        message: 'This machine is not activated. Enter your license key again.',
      },
    };
  }

  const now = Date.now();
  db.prepare('UPDATE activations SET last_seen_at = ? WHERE id = ?').run(now, activation.id);

  return {
    status: 200,
    body: {
      ok: true,
      active: true,
      expiresAt: license.expires_at,
      customerName: license.customer_name,
      productName: 'ArcMotion',
    },
  };
}

function handleDeactivate(body) {
  const key = normalizeKey(body.licenseKey || body.license_key || '');
  const machineId = String(body.machineId || body.machine_id || '').trim();
  const license = getLicenseByKey(key);
  if (!license || !machineId) return { status: 200, body: { ok: true } };
  db.prepare('DELETE FROM activations WHERE license_id = ? AND machine_id = ?').run(license.id, machineId);
  return { status: 200, body: { ok: true } };
}

function handleAdminLogin(body) {
  const password = String(body.password || '');
  if (!password || password !== ADMIN_PASSWORD) {
    return { status: 401, body: { ok: false, message: 'Invalid password.' } };
  }
  return { status: 200, body: { ok: true, token: signToken() } };
}

function handleAdminList() {
  const rows = db.prepare('SELECT * FROM licenses ORDER BY created_at DESC').all();
  return {
    status: 200,
    body: {
      ok: true,
      licenses: rows.map((row) => licenseRowToPublic(row, listActivations(row.id))),
    },
  };
}

function handleAdminCreate(body) {
  const days = Math.max(1, Math.min(3650, Number(body.expiresInDays) || 30));
  const now = Date.now();
  const expiresAt = now + days * 24 * 60 * 60 * 1000;
  const key = generateLicenseKey();
  const id = randomId();

  db.prepare(
    `INSERT INTO licenses
      (id, license_key, customer_name, customer_telegram, notes, active, max_machines, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
  ).run(
    id,
    key,
    body.customerName ? String(body.customerName).trim() : null,
    body.customerTelegram ? String(body.customerTelegram).trim() : null,
    body.notes ? String(body.notes).trim() : null,
    Math.max(1, Math.min(10, Number(body.maxMachines) || 2)),
    now,
    expiresAt,
  );

  const row = db.prepare('SELECT * FROM licenses WHERE id = ?').get(id);
  return { status: 201, body: { ok: true, license: licenseRowToPublic(row, []) } };
}

function handleAdminPatch(id, body) {
  const row = db.prepare('SELECT * FROM licenses WHERE id = ?').get(id);
  if (!row) return { status: 404, body: { ok: false, message: 'License not found.' } };

  let expiresAt = row.expires_at;
  if (body.extendDays != null) {
    const days = Math.max(1, Math.min(3650, Number(body.extendDays) || 0));
    const base = expiresAt && expiresAt > Date.now() ? expiresAt : Date.now();
    expiresAt = base + days * 24 * 60 * 60 * 1000;
  }
  if (body.expiresAt != null) {
    expiresAt = Number(body.expiresAt) || null;
  }

  const active = body.active != null ? (body.active ? 1 : 0) : row.active;

  db.prepare(
    `UPDATE licenses SET
      customer_name = ?,
      customer_telegram = ?,
      notes = ?,
      active = ?,
      max_machines = ?,
      expires_at = ?
     WHERE id = ?`,
  ).run(
    body.customerName != null ? String(body.customerName).trim() : row.customer_name,
    body.customerTelegram != null ? String(body.customerTelegram).trim() : row.customer_telegram,
    body.notes != null ? String(body.notes).trim() : row.notes,
    active,
    body.maxMachines != null ? Math.max(1, Math.min(10, Number(body.maxMachines) || 2)) : row.max_machines,
    expiresAt,
    id,
  );

  const updated = db.prepare('SELECT * FROM licenses WHERE id = ?').get(id);
  return { status: 200, body: { ok: true, license: licenseRowToPublic(updated, listActivations(id)) } };
}

function handleAdminDelete(id) {
  const row = db.prepare('SELECT * FROM licenses WHERE id = ?').get(id);
  if (!row) return { status: 404, body: { ok: false, message: 'License not found.' } };
  db.prepare('DELETE FROM licenses WHERE id = ?').run(id);
  return { status: 200, body: { ok: true } };
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') {
      return json(res, 204, {});
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    if (req.method === 'GET' && pathname === '/health') {
      return json(res, 200, { ok: true, service: 'motionlite-license-api' });
    }

    if (req.method === 'POST' && pathname === '/v1/activate') {
      const body = await readJson(req);
      const result = handleActivate(body);
      return json(res, result.status, result.body);
    }

    if (req.method === 'POST' && pathname === '/v1/validate') {
      const body = await readJson(req);
      const result = handleValidate(body);
      return json(res, result.status, result.body);
    }

    if (req.method === 'POST' && pathname === '/v1/deactivate') {
      const body = await readJson(req);
      const result = handleDeactivate(body);
      return json(res, result.status, result.body);
    }

    if (req.method === 'POST' && pathname === '/admin/login') {
      const body = await readJson(req);
      const result = handleAdminLogin(body);
      return json(res, result.status, result.body);
    }

    if (pathname.startsWith('/admin/licenses')) {
      if (!authAdmin(req)) return json(res, 401, { ok: false, message: 'Unauthorized.' });

      if (req.method === 'GET' && pathname === '/admin/licenses') {
        const result = handleAdminList();
        return json(res, result.status, result.body);
      }

      if (req.method === 'POST' && pathname === '/admin/licenses') {
        const body = await readJson(req);
        const result = handleAdminCreate(body);
        return json(res, result.status, result.body);
      }

      const match = pathname.match(/^\/admin\/licenses\/([^/]+)$/);
      if (match) {
        const id = match[1];
        if (req.method === 'PATCH') {
          const body = await readJson(req);
          const result = handleAdminPatch(id, body);
          return json(res, result.status, result.body);
        }
        if (req.method === 'DELETE') {
          const result = handleAdminDelete(id);
          return json(res, result.status, result.body);
        }
      }
    }

    return json(res, 404, { ok: false, message: 'Not found.' });
  } catch (err) {
    console.error(err);
    return json(res, 500, { ok: false, message: 'Server error.' });
  }
});

server.listen(PORT, () => {
  console.log(`ArcMotion license API listening on http://localhost:${PORT}`);
  if (ADMIN_PASSWORD === 'motionlite-admin') {
    console.warn('WARNING: using default admin password. Set LICENSE_ADMIN_PASSWORD.');
  }
});
