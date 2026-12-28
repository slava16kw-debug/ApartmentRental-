import { today } from '../src/domain.js';
import { actionFromCommand, applyTelegramDraft, describeAction, helpText, reminderText } from './telegram-actions.js';
import { recognizeTelegramPhoto } from './telegram-vision.js';

function telegramClient(token) {
  return async (method, params = {}) => {
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params), redirect: 'error', signal: AbortSignal.timeout(6000),
    });
    const body = await response.json();
    if (!response.ok || !body.ok) throw Error('Telegram отклонил запрос. Проверьте токен и отсутствие другого подключения к боту.');
    return body.result;
  };
}

function reply(body, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

async function setup(db) {
  await db.prepare('CREATE TABLE IF NOT EXISTS telegram_bot (id INTEGER PRIMARY KEY, config TEXT NOT NULL, lease INTEGER NOT NULL DEFAULT 0)').run();
  await db.prepare("INSERT OR IGNORE INTO telegram_bot (id, config) VALUES (1, '{}')").run();
}

function publicStatus(config) {
  const link = config.username ? `https://t.me/${config.username}` : null;
  const pairCode = config.pairUntil > Date.now() && !config.chat ? config.pairCode : null;
  return {
    configured: Boolean(config.token), paired: Boolean(config.chat), vision: Boolean(config.visionKey),
    link: link && pairCode ? link + '?start=' + pairCode : link,
    pairCommand: pairCode ? '/pair ' + pairCode : null,
    lastDueReply: config.lastDueReply || null,
    lastRun: config.lastRun || null,
  };
}

async function configure(config, request) {
  const body = await request.json();
  if (body.disconnect === true) return {};
  if (body.renewPair === true && config.token && !config.chat) {
    return { ...config, pairCode: crypto.randomUUID().replaceAll('-', ''), pairUntil: Date.now() + 15 * 60_000 };
  }
  const token = typeof body.token === 'string' ? body.token.trim() : '';
  const visionKey = typeof body.visionKey === 'string' ? body.visionKey.trim() : '';
  if (!token && !config.token) throw Error('Вставьте токен бота от BotFather.');
  if (visionKey && !/^sk-[\w-]{20,300}$/.test(visionKey)) throw Error('Проверьте формат ключа OpenAI.');
  if (!token || token === config.token) return { ...config, visionKey: visionKey || config.visionKey || '' };
  if (!/^\d{5,16}:[\w-]{25,100}$/.test(token)) throw Error('Проверьте формат токена Telegram.');
  const telegram = telegramClient(token);
  const bot = await telegram('getMe');
  if (!bot.is_bot || !/^\w{5,32}$/.test(bot.username)) throw Error('Токен не принадлежит боту Telegram.');
  const webhook = await telegram('getWebhookInfo');
  if (webhook.url) throw Error('Этот бот уже подключён к другому сервису. Создайте отдельного бота для Rental Apart KW.');
  const previous = await telegram('getUpdates', { offset: -1, limit: 1, timeout: 0, allowed_updates: ['message'] });
  return { token, username: bot.username, botId: bot.id, visionKey,
    offset: previous.length ? previous[0].update_id + 1 : undefined,
    pairCode: crypto.randomUUID().replaceAll('-', ''), pairUntil: Date.now() + 15 * 60_000 };
}

async function processMessage(config, update, telegram, portfolio) {
  const message = update.message;
  if (message?.chat?.type !== 'private' || message.chat.id !== message.from?.id) return;
  const chat = String(message.chat.id);
  const content = (message.text || message.caption || '').trim().slice(0, 1000);
  const send = text => telegram('sendMessage', { chat_id: chat, text, link_preview_options: { is_disabled: true } });
  if (!config.chat) {
    const match = content.match(/^\/(?:start|pair)(?:@([a-zA-Z0-9_]+))?\s+([a-f0-9]{32})$/);
    if (config.pairUntil > Date.now() && match?.[2] === config.pairCode &&
        (!match[1] || match[1].toLowerCase() === config.username.toLowerCase())) {
      await send('Telegram подключён к Rental Apart KW. Отправьте /help, чтобы увидеть команды.');
      config.chat = chat;
      delete config.pairCode;
      delete config.pairUntil;
    }
    return;
  }
  if (config.chat !== chat) return;
  if (content === '/cancel') {
    await send('Черновик отменён.');
    delete config.pending;
    return;
  }
  const { state, revision } = await portfolio.read();
  if (['/help', '/start', '/list'].includes(content)) { await send(helpText(state)); return; }
  if (content === '/due') {
    await send(reminderText(state, today()) || 'Текущих напоминаний нет.');
    config.lastDueReply = new Date().toISOString();
    return;
  }
  if (content.startsWith('/yes')) {
    const draft = config.pending;
    if (!draft || content !== '/yes ' + draft.code || draft.expires < Date.now()) {
      await send('Подтверждение устарело. Создайте новый черновик.');
      return;
    }
    const id = `tg-${config.botId}-${draft.updateId}`;
    let changed;
    try { changed = applyTelegramDraft(state, draft, id); }
    catch (error) { await send(error.message); return; }
    if (changed) {
      const saved = await portfolio.save(revision, state);
      if (!saved.ok) {
        await send(saved.status === 409 ? 'Данные изменились в приложении. Повторите подтверждение.' :
          'Запись отклонена. Проверьте сумму, дату и историю в приложении.');
        return;
      }
    }
    await send('Сохранено в Rental Apart KW.\n' + draft.summary);
    delete config.pending;
    return;
  }
  let draft;
  let summary;
  try {
    let command = content;
    if (message.photo?.length && !/^\/(pay|meter)(\s|$)/.test(content)) {
      command = await recognizeTelegramPhoto(message.photo.at(-1), content,
        state.properties.map(({ id, title, address }) => ({ id, title, address })), telegram, config.token, config.visionKey);
    }
    draft = actionFromCommand(state, command);
    summary = describeAction(state, draft);
  } catch (error) { await send(error.message); return; }
  const code = crypto.randomUUID().slice(0, 8);
  await send(`Проверьте черновик\n${summary}\n\nДля записи отправьте /yes ${code}\nДля отмены отправьте /cancel`);
  config.pending = { ...draft, code, summary, updateId: update.update_id, expires: Date.now() + 30 * 60_000 };
}

export async function handleTelegram(request, env, portfolio) {
  if (!env.DB) return reply({ error: 'Хранилище Telegram недоступно.' }, 503);
  const url = new URL(request.url);
  if (request.method !== 'GET' && request.headers.get('Origin') !== url.origin) return reply({ error: 'Недопустимый источник запроса.' }, 403);
  const tick = url.pathname === '/api/telegram/tick';
  if (tick ? request.method !== 'POST' : !['GET', 'PUT'].includes(request.method)) return reply({ error: 'Метод не поддерживается.' }, 405);
  const db = env.DB;
  try {
    await setup(db);
    if (request.method === 'GET') {
      const row = await db.prepare('SELECT config FROM telegram_bot WHERE id = 1').first();
      return reply(publicStatus(JSON.parse(row.config)));
    }
    const now = Date.now();
    const lease = now + 180_000;
    const row = await db.prepare('UPDATE telegram_bot SET lease = ? WHERE id = 1 AND lease < ? RETURNING config').bind(lease, now).first();
    if (!row) return reply({ error: 'Обработка уже идёт. Попробуйте чуть позже.' }, 409);
    let config = JSON.parse(row.config);
    const save = () => db.prepare('UPDATE telegram_bot SET config = ? WHERE id = 1 AND lease = ?').bind(JSON.stringify(config), lease).run();
    try {
      if (!tick) {
        config = await configure(config, request);
        await save();
        return reply(publicStatus(config));
      }
      if (!config.token) return reply({ configured: false });
      const telegram = telegramClient(config.token);
      const updates = await telegram('getUpdates', { offset: config.offset, timeout: 0, limit: 3, allowed_updates: ['message'] });
      for (const update of updates) {
        await processMessage(config, update, telegram, portfolio);
        config.offset = update.update_id + 1;
        await save();
      }
      const day = today();
      const moscowHour = new Intl.DateTimeFormat('en-GB', {timeZone:'Europe/Moscow', hour:'2-digit', hourCycle:'h23'}).format(new Date());
      if (config.chat && Number(moscowHour) >= 9 && config.reminderDay !== day) {
        const { state } = await portfolio.read();
        const text = reminderText(state, day, true);
        if (text) await telegram('sendMessage', { chat_id: config.chat, text: `Rental Apart KW\n${text}` });
        config.reminderDay = day;
      }
      config.lastRun = new Date().toISOString();
      await save();
      return reply({ configured: true, paired: Boolean(config.chat), processed: updates.length, lastDueReply: config.lastDueReply || null });
    } finally {
      await db.prepare('UPDATE telegram_bot SET lease = 0 WHERE id = 1 AND lease = ?').bind(lease).run();
    }
  } catch (error) {
    const expected = !tick && /^(Вставьте токен|Проверьте формат|Токен не принадлежит|Этот бот уже подключён|Telegram отклонил)/.test(error.message);
    return reply({ error: expected ? error.message : 'Не удалось обработать запрос Telegram. Проверьте подключение бота.' }, expected ? 400 : 503);
  }
}
