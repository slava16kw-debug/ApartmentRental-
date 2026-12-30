import html from 'app:html';
import client from 'app:client';
import theme from 'app:theme';
import css from 'app:css';
import workbookCss from 'app:workbook-css';
import publicFiles from 'app:public';
import { initialState, validateState } from '../src/domain.js';
import { handleReminderPush } from '../server/reminder-push.js';
import { handleTelegram } from '../server/telegram-bot.js';
import { handlePortfolio } from '../server/portfolio-api.js';
import { handleJanuaryExcel } from '../server/january-excel-sync.js';
import { handleGoogleWorkbook, syncGoogleWorkbook } from '../server/google-workbook-sync.js';
const publicAssets = new Map(Object.entries(JSON.parse(publicFiles)).map(([path, file]) => [path, {
  contentType: file.contentType,
  body: Uint8Array.from(atob(file.body), character => character.charCodeAt(0)),
}]));

const SECURITY = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'Cache-Control': 'no-store' };
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { ...SECURITY, 'Content-Type': 'application/json; charset=utf-8' } });
const worker = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // This shared family workspace is intentionally deployed behind owner-private
    // Sites authentication. It must not be deployed to a public Worker endpoint.
    if (env.PRIVATE_SITE !== 'true') return json({ error: 'Не настроен приватный доступ приложения.' }, 503);
    const onSaved = async snapshot => {
      const sync = syncGoogleWorkbook(env.DB, snapshot).catch(() => {});
      if (ctx?.waitUntil) ctx.waitUntil(sync);
      else await sync;
    };
    if (url.pathname === '/api/google-workbook') {
      return handleGoogleWorkbook(request, env.DB, async () => {
        const response = await worker.fetch(new Request(new URL('/api/portfolio', url)), env);
        if (!response.ok) throw Error('Portfolio unavailable');
        return response.json();
      }, ctx);
    }
    if (['/api/excel-january', '/api/excel-january/key', '/api/excel-sync', '/api/excel-sync/key'].includes(url.pathname)) {
      return handleJanuaryExcel(request, env.DB, async () => {
        const response = await worker.fetch(new Request(new URL('/api/portfolio', url)), env);
        if (!response.ok) throw Error('Portfolio unavailable');
        return (await response.json()).state;
      });
    }
    if (['/api/telegram', '/api/telegram/tick', '/api/telegram/webhook'].includes(url.pathname)) {
      const portfolioUrl = new URL('/api/portfolio', url);
      return handleTelegram(request, env, {
        async read() {
          const response = await worker.fetch(new Request(portfolioUrl), env);
          if (!response.ok) throw Error('Portfolio unavailable');
          return response.json();
        },
        save(revision, state) {
          return worker.fetch(new Request(portfolioUrl, {
            method: 'PUT', headers: { 'Content-Type': 'application/json', Origin: url.origin },
            body: JSON.stringify({ revision, state }),
          }), env);
        },
      }, ctx);
    }
    if (['/api/reminder-devices', '/api/reminder-devices/dispatch'].includes(url.pathname)) {
      return handleReminderPush(request, env, async () => {
        const portfolio = await worker.fetch(new Request(new URL('/api/portfolio', url)), env);
        if (!portfolio.ok) throw Error('Portfolio is unavailable');
        return (await portfolio.json()).state;
      });
    }
    if (url.pathname.startsWith('/api/')) {
      if (url.pathname === '/api/portfolio' && env.BLOB_READ_WRITE_TOKEN) return handlePortfolio(request, { token: env.BLOB_READ_WRITE_TOKEN, writeLocked: env.RENTAL_DATA_MIGRATION_LOCK === 'true', onSaved });
      if (url.pathname === '/api/portfolio' && request.method === 'PUT' && env.RENTAL_DATA_MIGRATION_LOCK === 'true') return json({ error: 'Обновляем хранилище. Сохраните запись ещё раз через минуту.' }, 503);
      if (!env.DB) return json({ error: 'Хранилище ещё подключается. Повторите попытку через минуту.' }, 503);
      if (url.pathname === '/api/health') return json({ ok: true, storage: 'D1', version: '0.1.0' });
      if (url.pathname !== '/api/portfolio') return json({ error: 'Раздел не найден.' }, 404);
      try {
        if (request.method === 'GET') {
          let row = await env.DB.prepare('SELECT revision, data, updated_at FROM portfolio WHERE id = 1').first();
          if (!row) {
            let config = {};
            try { config = JSON.parse(env.INITIAL_CONFIG || '{}'); } catch { /* generic safe defaults */ }
            const state = validateState(initialState(config));
            await env.DB.prepare('INSERT OR IGNORE INTO portfolio (id, revision, data, updated_at) VALUES (1, 0, ?, ?)').bind(JSON.stringify(state), new Date().toISOString()).run();
            row = await env.DB.prepare('SELECT revision, data, updated_at FROM portfolio WHERE id = 1').first();
          }
          return json({ revision: row.revision, state: JSON.parse(row.data), updatedAt: row.updated_at });
        }
        if (request.method === 'PUT') {
          if (request.headers.get('origin') && request.headers.get('origin') !== url.origin) return json({ error: 'Сохранение разрешено только из приложения.' }, 403);
          if (!request.headers.get('content-type')?.includes('application/json')) return json({ error: 'Ожидается JSON.' }, 415);
          if (Number(request.headers.get('content-length') || 0) > 3000000) return json({ error: 'Резервная копия слишком большая.' }, 413);
          const raw = await request.text();
          if (raw.length > 3000000) return json({ error: 'Слишком много данных.' }, 413);
          const body = JSON.parse(raw);
          if (!Number.isInteger(body.revision) || body.revision < 0) return json({ error: 'Обновите страницу перед сохранением.' }, 400);
          validateState(body.state);
          const updatedAt = new Date().toISOString();
          const result = await env.DB.prepare('UPDATE portfolio SET data = ?, revision = revision + 1, updated_at = ? WHERE id = 1 AND revision = ? RETURNING revision').bind(JSON.stringify(body.state), updatedAt, body.revision).first();
          if (!result) return json({ error: 'Данные изменились на другом устройстве. Обновите страницу и повторите действие.' }, 409);
          await onSaved({ revision: result.revision, state: body.state });
          return json({ revision: result.revision, updatedAt });
        }
        return json({ error: 'Метод не поддерживается.' }, 405);
      } catch (error) {
        if (error instanceof SyntaxError || !String(error.message).includes('D1')) return json({ error: error.message || 'Проверьте введённые данные.' }, 400);
        return json({ error: 'Не удалось сохранить данные. Ваши записи не удалены; повторите попытку.' }, 500);
      }
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });
    const headers = { ...SECURITY };
    let content;
    if (url.pathname === '/assets/app.js') { headers['Content-Type'] = 'text/javascript; charset=utf-8'; content = client; }
    else if (url.pathname === '/assets/theme.js') { headers['Content-Type'] = 'text/javascript; charset=utf-8'; content = theme; }
    else if (url.pathname === '/assets/style.css') { headers['Content-Type'] = 'text/css; charset=utf-8'; content = css; }
    else if (url.pathname === '/assets/workbook.css') { headers['Content-Type'] = 'text/css; charset=utf-8'; content = workbookCss; }
    else if (publicAssets.has(url.pathname)) { const asset = publicAssets.get(url.pathname); headers['Content-Type'] = asset.contentType; content = asset.body; }
    else if (url.pathname === '/' || !url.pathname.includes('.')) { headers['Content-Type'] = 'text/html; charset=utf-8'; content = html; }
    else return new Response('Not found', { status: 404 });
    headers['Content-Security-Policy'] = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'";
    return new Response(request.method === 'HEAD' ? null : content, { headers });
  },
};

export default worker;
