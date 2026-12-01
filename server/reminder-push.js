import { buildPushPayload } from '@block65/webcrypto-web-push';
import { today } from '../src/domain.js';
import { reminders } from '../src/reminders.js';

const standardPushHosts = new Set(['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com']);
function validEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > 2048) return false;
  try {
    const url = new URL(endpoint);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
      (standardPushHosts.has(url.hostname) || url.hostname.endsWith('.push.apple.com') || url.hostname.endsWith('.notify.windows.com'));
  } catch { return false; }
}

function json(body, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
}
async function ensureTable(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS reminder_devices (
    endpoint TEXT PRIMARY KEY, subscription TEXT NOT NULL, last_sent_day TEXT, claim TEXT
  )`).run();
}
export async function handleReminderPush(request, env, readState) {
  if (!env.DB || !env.REMINDER_VAPID_PUBLIC || !env.REMINDER_VAPID_PRIVATE) return json({ error: 'Уведомления ещё не настроены.' }, 503);
  const url = new URL(request.url);
  const dispatch = url.pathname.endsWith('/dispatch');
  if (request.method === 'GET' && !dispatch) return json({ publicKey: env.REMINDER_VAPID_PUBLIC });
  if (request.headers.get('Origin') !== url.origin) return json({ error: 'Недопустимый источник запроса.' }, 403);
  const db = env.DB;
  try {
    await ensureTable(db);
    if (dispatch && request.method === 'POST') {
      const day = today();
      const items = reminders(await readState(), day);
      const due = items.filter(item => item.date === day);
      if (!due.length) return json({ day, due: 0, sent: 0, failed: 0 });
      const { results } = await db.prepare('SELECT endpoint, subscription FROM reminder_devices WHERE last_sent_day IS NULL OR last_sent_day <> ?').bind(day).all();
      const body = [
        due.some(item => item.type === 'readings') && 'Внесите показания счётчиков.',
        due.some(item => item.type === 'payment') && 'Сегодня день оплаты аренды.',
      ].filter(Boolean).join(' ');
      const vapid = { subject: url.origin, publicKey: env.REMINDER_VAPID_PUBLIC, privateKey: env.REMINDER_VAPID_PRIVATE };
      let sent = 0, failed = 0;
      for (const device of results) {
        const claim = crypto.randomUUID();
        const claimed = await db.prepare('UPDATE reminder_devices SET last_sent_day = ?, claim = ? WHERE endpoint = ? AND (last_sent_day IS NULL OR last_sent_day <> ?) RETURNING endpoint').bind(day, claim, device.endpoint, day).first();
        if (!claimed) continue;
        try {
          const payload = await buildPushPayload({ data: JSON.stringify({ body, count: items.length }), options: { ttl: 43200 } }, JSON.parse(device.subscription), vapid);
          const response = await fetch(device.endpoint, { ...payload, redirect: 'error', signal: AbortSignal.timeout(6000) });
          if (response.status === 404 || response.status === 410) {
            await db.prepare('DELETE FROM reminder_devices WHERE endpoint = ? AND claim = ?').bind(device.endpoint, claim).run();
          } else if (response.ok) sent++;
          else throw Error('Push provider rejected notification');
        } catch {
          failed++;
          await db.prepare('UPDATE reminder_devices SET last_sent_day = NULL, claim = NULL WHERE endpoint = ? AND claim = ?').bind(device.endpoint, claim).run();
        }
      }
      return json({ day, due: due.length, sent, failed }, failed ? 502 : 200);
    }
    if (dispatch || !['PUT', 'DELETE'].includes(request.method)) return json({ error: 'Метод не поддерживается.' }, 405);
    if (!request.headers.get('content-type')?.startsWith('application/json')) return json({ error: 'Ожидается JSON.' }, 415);
    const raw = await request.text();
    if (raw.length > 4096) return json({ error: 'Слишком большая подписка.' }, 413);
    let subscription;
    try { subscription = JSON.parse(raw); } catch { return json({ error: 'Некорректная подписка.' }, 400); }
    const endpoint = subscription?.endpoint;
    if (!validEndpoint(endpoint)) return json({ error: 'Сервис уведомлений не поддерживается.' }, 400);
    if (request.method === 'DELETE') {
      await db.prepare('DELETE FROM reminder_devices WHERE endpoint = ?').bind(endpoint).run();
    } else {
      const { p256dh, auth } = subscription.keys || {};
      if (!/^[\w-]{87}$/.test(p256dh) || !/^[\w-]{22}$/.test(auth)) return json({ error: 'Некорректные ключи подписки.' }, 400);
      await db.prepare('INSERT INTO reminder_devices (endpoint, subscription) VALUES (?, ?) ON CONFLICT(endpoint) DO UPDATE SET subscription = excluded.subscription')
        .bind(endpoint, JSON.stringify({ endpoint, keys: { p256dh, auth }, expirationTime: null })).run();
    }
    return json({ ok: true });
  } catch { return json({ error: 'Не удалось обработать уведомления.' }, 503); }
}
