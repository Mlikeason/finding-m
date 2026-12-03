import crypto from 'node:crypto';
import fs from 'node:fs/promises';

const LOCAL_DATA_URL = new URL('../.local-survey-data.json', import.meta.url);
const KV_PREFIX = (process.env.SURVEY_KV_PREFIX || 'only_survey').trim() || 'only_survey';

function createDefaultSurvey() {
  return {
    title: '朋友小调研 · 周末聚会安排',
    description: '只需 30 秒做几道单选，最后留个名字，方便我统计大家的想法。',
    isOpen: true,
    nameLabel: '你的名字',
    namePlaceholder: '怎么称呼你？（必填）',
    thankYouMessage: '收到啦，感谢你的认真反馈！我会根据大家的选项安排后续。',
    updatedAt: Date.now(),
    questions: [
      {
        id: 'q1',
        title: '这周大家哪天最方便碰面？',
        options: ['周六下午', '周六晚上', '周日下午', '下周再约'],
      },
      {
        id: 'q2',
        title: '你更倾向哪种聚会形式？',
        options: ['轻松吃顿饭', '找个安静咖啡馆聊天', '户外散步 / 晒太阳', '线上语音 / 桌游'],
      },
      {
        id: 'q3',
        title: '饮食口味有没有特别偏好？',
        options: ['都可以，不挑', '清淡 / 不太辣', '重口 / 辣一点开心', '想吃甜品咖啡为主'],
      },
    ],
  };
}

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'string') {
      return req.body ? JSON.parse(req.body) : {};
    }
    if (Buffer.isBuffer(req.body)) {
      const str = req.body.toString('utf8');
      return str ? JSON.parse(str) : {};
    }
    if (typeof req.body === 'object') {
      return req.body;
    }
  }

  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > 512 * 1024) {
      throw new Error('Request payload too large');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

function getRedisCredentials() {
  const url = (
    process.env.KV_REST_API_URL ||
    process.env.UPSTASH_REDIS_REST_URL ||
    ''
  )
    .trim()
    .replace(/\/+$/, '');
  const token = (
    process.env.KV_REST_API_TOKEN ||
    process.env.UPSTASH_REDIS_REST_TOKEN ||
    ''
  ).trim();
  if (url && token) {
    return { url, token };
  }
  return null;
}

async function redisCommand(creds, commandArgs) {
  const response = await fetch(creds.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${creds.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(commandArgs),
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`Redis error HTTP ${response.status}: ${text}`);
  }
  const data = await response.json();
  if (data.error) {
    throw new Error(String(data.error));
  }
  return data.result;
}

async function readLocalData() {
  try {
    const raw = await fs.readFile(LOCAL_DATA_URL, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      survey: parsed?.survey || createDefaultSurvey(),
      responses: Array.isArray(parsed?.responses) ? parsed.responses : [],
    };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      const initial = { survey: createDefaultSurvey(), responses: [] };
      await writeLocalData(initial);
      return initial;
    }
    throw err;
  }
}

async function writeLocalData(data) {
  await fs.writeFile(LOCAL_DATA_URL, JSON.stringify(data, null, 2), 'utf8');
}

function createStorage() {
  const redisCreds = getRedisCredentials();
  if (redisCreds) {
    const configKey = `${KV_PREFIX}:config`;
    const responsesKey = `${KV_PREFIX}:responses`;

    return {
      mode: 'redis',
      async getSurvey() {
        const raw = await redisCommand(redisCreds, ['GET', configKey]);
        if (!raw) {
          const def = createDefaultSurvey();
          await redisCommand(redisCreds, ['SET', configKey, JSON.stringify(def)]);
          return def;
        }
        return JSON.parse(raw);
      },
      async saveSurvey(survey) {
        await redisCommand(redisCreds, ['SET', configKey, JSON.stringify(survey)]);
      },
      async getResponses() {
        const items = await redisCommand(redisCreds, ['LRANGE', responsesKey, 0, -1]);
        if (!Array.isArray(items)) return [];
        return items
          .map((item) => {
            try {
              return JSON.parse(item);
            } catch {
              return null;
            }
          })
          .filter(Boolean);
      },
      async appendResponse(entry) {
        await redisCommand(redisCreds, ['RPUSH', responsesKey, JSON.stringify(entry)]);
      },
      async deleteResponse(id) {
        const items = await redisCommand(redisCreds, ['LRANGE', responsesKey, 0, -1]);
        if (!Array.isArray(items) || items.length === 0) return false;
        const kept = [];
        let removed = false;
        for (const raw of items) {
          try {
            const parsed = JSON.parse(raw);
            if (parsed && parsed.id === id) {
              removed = true;
              continue;
            }
          } catch {
            // Keep unparseable item untouched
          }
          kept.push(raw);
        }
        if (!removed) return false;
        await redisCommand(redisCreds, ['DEL', responsesKey]);
        if (kept.length > 0) {
          await redisCommand(redisCreds, ['RPUSH', responsesKey, ...kept]);
        }
        return true;
      },
      async clearResponses() {
        await redisCommand(redisCreds, ['DEL', responsesKey]);
      },
    };
  }

  const blobToken = (process.env.BLOB_READ_WRITE_TOKEN || '').trim();
  if (blobToken) {
    const BLOB_API = 'https://blob.vercel-storage.com';
    const configPath = 'only-survey/config.json';
    const respPrefix = 'only-survey/responses/';

    async function blobPut(pathname, bodyStr) {
      const r = await fetch(`${BLOB_API}/${pathname}`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${blobToken}`,
          'x-api-version': '7',
          'x-access': 'public',
          'x-content-type': 'application/json',
          'x-add-random-suffix': '0',
          'x-allow-overwrite': '1',
          'x-cache-control-max-age': '0',
        },
        body: bodyStr,
      });
      if (!r.ok) {
        const text = await r.text().catch(() => '');
        throw new Error(`Vercel Blob put failed (${r.status}): ${text}`);
      }
      return r.json();
    }

    async function blobList(prefix) {
      const all = [];
      let cursor = '';
      do {
        const qs = `prefix=${encodeURIComponent(prefix)}&limit=1000${
          cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
        }`;
        const r = await fetch(`${BLOB_API}?${qs}`, {
          headers: {
            Authorization: `Bearer ${blobToken}`,
            'x-api-version': '7',
          },
          cache: 'no-store',
        });
        if (!r.ok) {
          const text = await r.text().catch(() => '');
          throw new Error(`Vercel Blob list failed (${r.status}): ${text}`);
        }
        const j = await r.json();
        if (Array.isArray(j.blobs)) {
          all.push(...j.blobs);
        }
        cursor = j.hasMore && j.cursor ? String(j.cursor) : '';
      } while (cursor);
      return all;
    }

    async function blobDelete(urls) {
      for (let i = 0; i < urls.length; i += 100) {
        const batch = urls.slice(i, i + 100);
        if (batch.length === 0) continue;
        const r = await fetch(`${BLOB_API}/delete`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${blobToken}`,
            'x-api-version': '7',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ urls: batch }),
        });
        if (!r.ok) {
          const text = await r.text().catch(() => '');
          throw new Error(`Vercel Blob delete failed (${r.status}): ${text}`);
        }
      }
    }

    return {
      mode: 'vercel-blob',
      async getSurvey() {
        const blobs = await blobList(configPath);
        const match = blobs.find((b) => b.pathname === configPath);
        if (match?.url) {
          const r = await fetch(`${match.url}?t=${Date.now()}`, { cache: 'no-store' });
          if (r.ok) {
            return r.json();
          }
        }
        const def = createDefaultSurvey();
        await blobPut(configPath, JSON.stringify(def));
        return def;
      },
      async saveSurvey(survey) {
        await blobPut(configPath, JSON.stringify(survey));
      },
      async getResponses() {
        const blobs = await blobList(respPrefix);
        const loaded = await Promise.all(
          blobs.map(async (b) => {
            try {
              const r = await fetch(`${b.url}?t=${Date.now()}`, { cache: 'no-store' });
              if (!r.ok) return null;
              return r.json();
            } catch {
              return null;
            }
          })
        );
        return loaded.filter(Boolean);
      },
      async appendResponse(entry) {
        await blobPut(
          `${respPrefix}${entry.submittedAt}-${entry.id}.json`,
          JSON.stringify(entry)
        );
      },
      async deleteResponse(id) {
        const blobs = await blobList(respPrefix);
        const target = blobs.find((b) => b.pathname?.endsWith(`-${id}.json`));
        if (!target) return false;
        await blobDelete([target.url]);
        return true;
      },
      async clearResponses() {
        const blobs = await blobList(respPrefix);
        if (blobs.length > 0) {
          await blobDelete(blobs.map((b) => b.url));
        }
      },
    };
  }

  if (process.env.VERCEL) {
    return null;
  }

  return {
    mode: 'local-file',
    async getSurvey() {
      const data = await readLocalData();
      return data.survey;
    },
    async saveSurvey(survey) {
      const data = await readLocalData();
      data.survey = survey;
      await writeLocalData(data);
    },
    async getResponses() {
      const data = await readLocalData();
      return data.responses;
    },
    async appendResponse(entry) {
      const data = await readLocalData();
      data.responses.push(entry);
      await writeLocalData(data);
    },
    async deleteResponse(id) {
      const data = await readLocalData();
      const before = data.responses.length;
      data.responses = data.responses.filter((r) => r.id !== id);
      if (data.responses.length === before) return false;
      await writeLocalData(data);
      return true;
    },
    async clearResponses() {
      const data = await readLocalData();
      data.responses = [];
      await writeLocalData(data);
    },
  };
}

function getExpectedAdminPassword() {
  const configured = (
    process.env.SURVEY_ADMIN_PASSWORD ||
    process.env.ADMIN_PASSWORD ||
    ''
  ).trim();
  if (configured) {
    return { password: configured, isDefaultPassword: false };
  }
  if (process.env.VERCEL) {
    return { password: null, isDefaultPassword: false };
  }
  return { password: 'admin123', isDefaultPassword: true };
}

function timingSafePasswordMatch(provided, expected) {
  const hashA = crypto.createHash('sha256').update(String(provided)).digest();
  const hashB = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function checkAdminAuth(req, res) {
  const { password: expected, isDefaultPassword } = getExpectedAdminPassword();
  if (!expected) {
    sendJson(res, 503, {
      error: '请在 Vercel 项目的 Environment Variables 中设置 SURVEY_ADMIN_PASSWORD（管理员口令）。',
    });
    return { ok: false };
  }

  const authHeader = String(req.headers?.authorization || '');
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const provided = match ? match[1].trim() : '';

  if (!provided || !timingSafePasswordMatch(provided, expected)) {
    sendJson(res, 401, { error: '管理员密码不正确或尚未登录。' });
    return { ok: false };
  }

  return { ok: true, isDefaultPassword };
}

function validateAndNormalizeSurvey(input) {
  if (!input || typeof input !== 'object') {
    return { error: '无效的问卷格式。' };
  }

  const title = String(input.title || '').trim().slice(0, 120);
  if (!title) {
    return { error: '请填写调研标题。' };
  }

  const description = String(input.description || '').trim().slice(0, 500);
  const nameLabel = String(input.nameLabel || '').trim().slice(0, 60) || '你的名字';
  const namePlaceholder =
    String(input.namePlaceholder || '').trim().slice(0, 80) || '怎么称呼你？';
  const thankYouMessage =
    String(input.thankYouMessage || '').trim().slice(0, 300) || '感谢参与调研，你的回答已收到！';
  const isOpen = input.isOpen !== false;

  if (!Array.isArray(input.questions) || input.questions.length === 0) {
    return { error: '至少需要保留 1 道单选题。' };
  }
  if (input.questions.length > 30) {
    return { error: '单次问卷最多支持 30 道题目。' };
  }

  const seenQIds = new Set();
  const questions = [];
  for (let i = 0; i < input.questions.length; i++) {
    const rawQ = input.questions[i];
    const qTitle = String(rawQ?.title || '').trim().slice(0, 200);
    if (!qTitle) {
      return { error: `第 ${i + 1} 题的题干不能为空。` };
    }

    const rawOptions = Array.isArray(rawQ?.options) ? rawQ.options : [];
    const options = [];
    const seenOpts = new Set();
    for (const opt of rawOptions) {
      const cleaned = String(opt || '').trim().slice(0, 120);
      if (cleaned && !seenOpts.has(cleaned)) {
        seenOpts.add(cleaned);
        options.push(cleaned);
      }
    }

    if (options.length < 2) {
      return { error: `第 ${i + 1} 题「${qTitle}」至少需要 2 个不重复的选项。` };
    }

    let qId = String(rawQ?.id || `q${i + 1}`)
      .trim()
      .replace(/[^a-zA-Z0-9_-]/g, '');
    if (!qId || seenQIds.has(qId)) {
      qId = `q_${Date.now().toString(36)}_${i + 1}`;
    }
    seenQIds.add(qId);

    questions.push({ id: qId, title: qTitle, options });
  }

  return {
    survey: {
      title,
      description,
      isOpen,
      nameLabel,
      namePlaceholder,
      thankYouMessage,
      updatedAt: Date.now(),
      questions,
    },
  };
}

export default async function handler(req, res) {
  const method = (req.method || 'GET').toUpperCase();
  const reqUrl = new URL(req.url || '/api/survey', 'http://localhost');
  const storage = createStorage();

  if (!storage) {
    sendJson(res, 503, {
      error:
        '尚未绑定云端存储：请在 Vercel 控制台 → Storage 中创建免费的 Vercel Blob 或 Upstash Redis 并关联到当前项目。',
    });
    return;
  }

  try {
    if (method === 'GET') {
      const mode = reqUrl.searchParams.get('mode');
      const survey = await storage.getSurvey();

      if (mode === 'admin') {
        const auth = checkAdminAuth(req, res);
        if (!auth.ok) return;
        const responses = await storage.getResponses();
        const sorted = [...responses].sort(
          (a, b) => (b.submittedAt || 0) - (a.submittedAt || 0)
        );
        sendJson(res, 200, {
          survey,
          responses: sorted,
          storageMode: storage.mode,
          isDefaultPassword: Boolean(auth.isDefaultPassword),
        });
        return;
      }

      sendJson(res, 200, { survey });
      return;
    }

    if (method === 'POST') {
      const survey = await storage.getSurvey();
      if (!survey.isOpen) {
        sendJson(res, 403, { error: '这次调研已经暂停收集啦。' });
        return;
      }

      const body = await readJsonBody(req);
      const name = String(body?.name || '').trim().slice(0, 80);
      if (!name) {
        sendJson(res, 400, { error: `请填写「${survey.nameLabel || '你的名字'}」。` });
        return;
      }

      const rawAnswers = body?.answers && typeof body.answers === 'object' ? body.answers : {};
      const cleanAnswers = {};
      const questionSnapshot = {};

      for (const q of survey.questions) {
        const picked = typeof rawAnswers[q.id] === 'string' ? rawAnswers[q.id].trim() : '';
        if (!picked || !q.options.includes(picked)) {
          sendJson(res, 400, { error: `请选择「${q.title}」的选项。` });
          return;
        }
        cleanAnswers[q.id] = picked;
        questionSnapshot[q.id] = q.title;
      }

      const entry = {
        id: `resp-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`,
        name,
        answers: cleanAnswers,
        questionSnapshot,
        submittedAt: Date.now(),
      };

      await storage.appendResponse(entry);
      sendJson(res, 201, { ok: true, id: entry.id, submittedAt: entry.submittedAt });
      return;
    }

    if (method === 'PUT') {
      const auth = checkAdminAuth(req, res);
      if (!auth.ok) return;

      const body = await readJsonBody(req);
      const { survey, error } = validateAndNormalizeSurvey(body?.survey ?? body);
      if (error) {
        sendJson(res, 400, { error });
        return;
      }

      await storage.saveSurvey(survey);
      sendJson(res, 200, { ok: true, survey });
      return;
    }

    if (method === 'DELETE') {
      const auth = checkAdminAuth(req, res);
      if (!auth.ok) return;

      if (reqUrl.searchParams.get('all') === '1') {
        await storage.clearResponses();
        sendJson(res, 200, { ok: true });
        return;
      }

      const id = reqUrl.searchParams.get('id');
      if (!id) {
        sendJson(res, 400, { error: '请指定要删除的记录 ID。' });
        return;
      }
      await storage.deleteResponse(id);
      sendJson(res, 200, { ok: true });
      return;
    }

    res.setHeader('Allow', 'GET, POST, PUT, DELETE');
    sendJson(res, 405, { error: `Method ${method} not allowed` });
  } catch (err) {
    console.error('[survey-api]', err);
    sendJson(res, 500, {
      error: err instanceof Error ? err.message : '服务器处理请求时出错。',
    });
  }
}
