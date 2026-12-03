// Survey backend for zhuhong.me/survey-hosting — config + responses stored in Vercel Blob.
// No external dependencies; talks to the Blob REST API directly.
const crypto = require('crypto');

const TOKEN = process.env.BLOB_READ_WRITE_TOKEN;
const BLOB_API = 'https://blob.vercel-storage.com';
const CONFIG_PATH = 'hosting-survey/config.json';
const RESP_PREFIX = 'hosting-survey/responses/';

function sha256(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 512 * 1024) req.destroy(); });
    req.on('end', () => {
      try { resolve(JSON.parse(data || '{}')); } catch (e) { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

async function blobPut(pathname, bodyStr) {
  const r = await fetch(BLOB_API + '/' + pathname, {
    method: 'PUT',
    headers: {
      Authorization: 'Bearer ' + TOKEN,
      'x-api-version': '7',
      'x-access': 'public',
      'x-content-type': 'application/json',
      'x-add-random-suffix': '0',
      'x-allow-overwrite': '1',
    },
    body: bodyStr,
  });
  if (!r.ok) throw new Error('blob put failed: ' + r.status);
  return r.json();
}

async function blobList(prefix) {
  const r = await fetch(BLOB_API + '?prefix=' + encodeURIComponent(prefix) + '&limit=1000', {
    headers: { Authorization: 'Bearer ' + TOKEN, 'x-api-version': '7' },
  });
  if (!r.ok) throw new Error('blob list failed: ' + r.status);
  const j = await r.json();
  return j.blobs || [];
}

async function blobDelete(urls) {
  if (!urls.length) return;
  const r = await fetch(BLOB_API + '/delete', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + TOKEN, 'x-api-version': '7', 'Content-Type': 'application/json' },
    body: JSON.stringify({ urls }),
  });
  if (!r.ok) throw new Error('blob delete failed: ' + r.status);
}

async function readConfig() {
  const blobs = await blobList('hosting-survey/');
  const b = blobs.find((x) => x.pathname === CONFIG_PATH);
  if (!b) return null;
  const r = await fetch(b.url);
  if (!r.ok) return null;
  return r.json();
}

function sanitizeConfig(input) {
  const title = String(input.title || '').slice(0, 80).trim() || '小调研';
  const intro = String(input.intro || '').slice(0, 300).trim();
  const questions = [];
  const rawQs = Array.isArray(input.questions) ? input.questions.slice(0, 20) : [];
  for (const q of rawQs) {
    const text = String((q && q.text) || '').slice(0, 200).trim();
    const options = (Array.isArray(q && q.options) ? q.options : [])
      .map((o) => String(o || '').slice(0, 80).trim())
      .filter(Boolean)
      .slice(0, 8);
    if (!text || options.length < 2) continue;
    questions.push({ id: String(q.id || 'q' + questions.length + 1).slice(0, 40), text, options });
  }
  return { title, intro, questions };
}

function publicConfig(cfg) {
  return { title: cfg.title, intro: cfg.intro, questions: cfg.questions };
}

module.exports = async (req, res) => {
  try {
    if (!TOKEN) return send(res, 500, { error: 'storage_not_connected' });
    const url = new URL(req.url, 'http://localhost');
    const action = url.searchParams.get('action') || '';
    const cfg = await readConfig();

    if (action === 'config') {
      return send(res, 200, { initialized: !!cfg, config: cfg ? publicConfig(cfg) : null });
    }

    if (action === 'setup' && req.method === 'POST') {
      if (cfg) return send(res, 409, { error: 'already_initialized' });
      const body = await readBody(req);
      const passcode = String(body.passcode || '');
      if (passcode.length < 4) return send(res, 400, { error: 'passcode_too_short' });
      const clean = sanitizeConfig(body.config || {});
      if (!clean.questions.length) return send(res, 400, { error: 'no_questions' });
      const record = { passHash: sha256(passcode), ...clean };
      await blobPut(CONFIG_PATH, JSON.stringify(record));
      return send(res, 200, { ok: true });
    }

    if (action === 'submit' && req.method === 'POST') {
      if (!cfg) return send(res, 409, { error: 'not_initialized' });
      const body = await readBody(req);
      const name = String(body.name || '').slice(0, 50).trim();
      if (!name) return send(res, 400, { error: 'name_required' });
      const answersIn = body.answers || {};
      const answers = {};
      for (const q of cfg.questions) {
        const v = answersIn[q.id];
        const idx = Number.isInteger(v) ? v : -1;
        answers[q.id] = idx >= 0 && idx < q.options.length ? idx : null;
      }
      const record = { name, answers, ts: Date.now() };
      const suffix = crypto.randomBytes(4).toString('hex');
      await blobPut(RESP_PREFIX + record.ts + '-' + suffix + '.json', JSON.stringify(record));
      return send(res, 200, { ok: true });
    }

    // Everything below requires the admin passcode.
    const passcode = req.headers['x-passcode'] || '';
    if (!cfg || sha256(passcode) !== cfg.passHash) {
      return send(res, 401, { error: 'unauthorized' });
    }

    if (action === 'save' && req.method === 'POST') {
      const body = await readBody(req);
      const clean = sanitizeConfig(body.config || {});
      if (!clean.questions.length) return send(res, 400, { error: 'no_questions' });
      await blobPut(CONFIG_PATH, JSON.stringify({ passHash: cfg.passHash, ...clean }));
      return send(res, 200, { ok: true });
    }

    if (action === 'results') {
      const blobs = await blobList(RESP_PREFIX);
      const responses = [];
      for (const b of blobs) {
        try {
          const r = await fetch(b.url);
          if (r.ok) responses.push(await r.json());
        } catch (e) { /* skip unreadable */ }
      }
      responses.sort((a, b) => (a.ts || 0) - (b.ts || 0));
      return send(res, 200, { config: publicConfig(cfg), responses });
    }

    if (action === 'clear' && req.method === 'POST') {
      const blobs = await blobList(RESP_PREFIX);
      await blobDelete(blobs.map((b) => b.url));
      return send(res, 200, { ok: true, deleted: blobs.length });
    }

    return send(res, 404, { error: 'unknown_action' });
  } catch (e) {
    return send(res, 500, { error: 'server_error', detail: String(e && e.message || e) });
  }
};
