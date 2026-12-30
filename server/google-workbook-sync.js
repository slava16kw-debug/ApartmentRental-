import { workbookRecords } from './january-excel-sync.js';

export const googleWorkbookId = '1EAHe36w_Db3mHEzjEfxbGBs5EvO7xUjlIVD7WrKLyeI';
const endpointPattern = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]{12,180}\/exec$/;
const reply = (value, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'private, no-store' } });
const hints = {
  access: 'Google требует вход. В развертывании выберите «Выполнять от моего имени» и доступ «Все», затем сохраните развертывание.',
  url: 'Веб-приложение по этой ссылке недоступно. В Apps Script откройте «Управление развертываниями» и скопируйте действующий URL с окончанием /exec.',
  code: 'Google не запустил doPost. Проверьте, что весь код переноса сохранён и в развертывании выбрана новая версия.',
  key: 'Код Google ответил, но отклонил проверку. Сверьте значение RENTAL_SYNC_KEY в свойствах скрипта с полем «Ключ» в приложении и убедитесь, что владелец развертывания может открыть новую таблицу.',
  target: 'Скрипт подключён к другой таблице или в ней нет листа «2027». Используйте код переноса из Rental Apart KW для новой таблицы.',
  network: 'Не удалось получить ответ от Google. Повторите попытку. Если ошибка повторяется, проверьте развертывание Apps Script.',
  timeout: 'Google не завершил сверку вовремя. Повторите её через «Сверить сейчас».',
  records: 'В приложении есть неоднозначные показания для одной ячейки. Проверьте записи и повторите сверку.',
  result: 'Google не вернул результат записи в ожидаемом формате. Проверьте версию кода в развертывании.',
};
const errorReason = error => error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'timeout' :
  Object.hasOwn(hints, error?.message) ? error.message : 'network';

async function configuration(db) {
  try { return await db.prepare('SELECT * FROM google_workbook_sync WHERE id = 1').first(); }
  catch (error) { if (String(error.message).includes('no such table')) return null; throw error; }
}

async function invokeScript(config, payload) {
  const signal = AbortSignal.timeout(25000);
  let response = await fetch(config.endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'manual', signal,
    body: JSON.stringify({ ...payload, key: config.secret, spreadsheetId: googleWorkbookId }),
  });
  if ([302, 303].includes(response.status)) {
    const target = new URL(response.headers.get('Location') || '', config.endpoint);
    if (target.origin === 'https://accounts.google.com') throw Error('access');
    if (target.origin !== 'https://script.googleusercontent.com' || target.username || target.password || target.pathname !== '/macros/echo') throw Error('network');
    response = await fetch(target, { redirect: 'error', signal });
  }
  if ([401, 403].includes(response.status)) throw Error('access');
  if ([404, 410].includes(response.status)) throw Error('url');
  if ([400, 405].includes(response.status)) throw Error('code');
  if (!response.ok) throw Error('network');
  const raw = await response.text();
  let data;
  try { data = JSON.parse(raw); }
  catch {
    if (/accounts\.google\.com|ServiceLogin/.test(raw)) throw Error('access');
    throw Error('code');
  }
  if (data?.ok !== true) throw Error('key');
  if (data.spreadsheetId !== googleWorkbookId) throw Error('target');
  return data;
}

export async function syncGoogleWorkbook(db, snapshot, { force = false } = {}) {
  if (!db) return;
  const config = await configuration(db);
  if (!config) return;
  const revision = snapshot.revision;
  if (revision < config.last_revision) return;
  let result;
  let fingerprint = null;
  let reason = 'records';
  const started = Date.now();
  try {
    const records = workbookRecords(snapshot.state).sort((a, b) => `${a.period}/${a.property}/${a.type}`.localeCompare(`${b.period}/${b.property}/${b.type}`));
    fingerprint = JSON.stringify(records);
    if (!force && config.fingerprint === fingerprint && JSON.parse(config.result || '{}').status === 'synced') return;
    reason = 'network';
    const data = await invokeScript(config, { operation: 'sync', revision, records });
    if (data.stale) return;
    const conflicts = Array.isArray(data.conflicts) ? data.conflicts.slice(0, 18).filter(x => typeof x === 'string' && /^[\w!:/-]{1,60}$/.test(x)) : [];
    if (!Number.isInteger(data.written) || !Number.isInteger(data.matched) || !Array.isArray(data.conflicts)) throw Error('result');
    result = { status: data.conflicts.length ? 'conflict' : 'synced', written: data.written, matched: data.matched, conflicts };
  } catch (error) {
    const detail = reason === 'records' ? reason : errorReason(error);
    result = { status: 'error', reason: detail, hint: hints[detail], elapsedMs: Date.now() - started };
  }
  await db.prepare('UPDATE google_workbook_sync SET last_revision = ?, result = ?, fingerprint = ? WHERE id = 1 AND generation = ? AND last_revision <= ?')
    .bind(revision, JSON.stringify({ ...result, at: new Date().toISOString() }), fingerprint, config.generation, revision).run();
}

export async function handleGoogleWorkbook(request, db, readSnapshot, ctx) {
  if (!db) return reply({ error: 'Хранилище настроек недоступно.' }, 503);
  if (request.method === 'GET') {
    const config = await configuration(db);
    return reply({ connected: !!config, result: config?.result ? JSON.parse(config.result) : null });
  }
  if (request.method !== 'POST' || request.headers.get('Origin') !== new URL(request.url).origin) return reply({}, 403);
  try {
    const payload = await request.json();
    if (payload.retry === true) {
      if (!await configuration(db)) return reply({ error: 'Сначала подключите Google Таблицу.' }, 409);
    } else {
      const endpoint = String(payload.endpoint || '').trim();
      const secret = String(payload.secret || '').trim();
      if (!endpointPattern.test(endpoint) || !/^[a-f0-9]{64}$/.test(secret)) {
        return reply({ error: 'Укажите URL веб-приложения Apps Script с окончанием /exec и ключ из 64 символов.' }, 400);
      }
      try { if (!(await invokeScript({ endpoint, secret }, { operation: 'ping' })).ready) throw Error('target'); }
      catch (error) { return reply({ error: hints[errorReason(error)] }, 422); }
      await db.prepare('CREATE TABLE IF NOT EXISTS google_workbook_sync (id INTEGER PRIMARY KEY, endpoint TEXT NOT NULL, secret TEXT NOT NULL, generation TEXT NOT NULL, last_revision INTEGER NOT NULL DEFAULT -1, result TEXT, fingerprint TEXT)').run();
      await db.prepare('INSERT OR REPLACE INTO google_workbook_sync (id, endpoint, secret, generation) VALUES (1, ?, ?, ?)')
        .bind(endpoint, secret, crypto.randomUUID()).run();
    }
    const task = Promise.resolve().then(readSnapshot).then(snapshot => syncGoogleWorkbook(db, snapshot, { force: true }));
    if (ctx?.waitUntil) ctx.waitUntil(task.catch(() => {}));
    else await task;
    return reply({ connected: true, queued: true });
  } catch { return reply({ error: 'Не удалось сохранить подключение к Google Таблицам.' }, 503); }
}
