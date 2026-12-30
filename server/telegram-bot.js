import { isDate, today } from '../src/domain.js';
import { actionFromCommand, applyTelegramDraft, describeAction, helpText, reminderText, telegramReminderSamples } from './telegram-actions.js';
import { previousReportMonth, scheduledTelegramReports, telegramReport, textReportCommand } from './telegram-reports.js';
import { telegramNotices, telegramNoticeExamples, telegramVerificationExamples } from './telegram-notices.js';
import { applyMeterAlbum, meterAddress, meterAlbumContext, recognizeMeterAlbum } from './telegram-meter-album.js';
import { voiceCommand } from './telegram-voice.js';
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
    webLink: config.username ? 'https://web.telegram.org/a/#@' + config.username : null,
    pairWindow: Boolean(pairCode),
    lastDelivery: config.lastDelivery || null,
    lastVoice: config.lastVoice || null,
    lastMeterAlbum: config.lastMeterAlbum || null,
    webhook: Boolean(config.webhookUrl),
    lastReportReply: config.lastReportReply || null,
    pairCommand: pairCode ? '/pair ' + pairCode : null,
    lastDueReply: config.lastDueReply || null,
    candidates: pairCode ? (config.candidates || []).map(({ id, label }) => ({ id, label })) : [],
    lastRun: config.lastRun || null,
  };
}

async function configure(config, body, portfolio) {
  if (body.disconnect === true) {
    if (config.webhookUrl) await telegramClient(config.token)('deleteWebhook');
    return {};
  }
  if (typeof body.approveChat === 'string') {
    const candidate = !config.chat && config.pairUntil > Date.now()
      ? (config.candidates || []).find(item => item.id === body.approveChat) : null;
    if (!candidate) throw Error('Запрос на привязку истёк. Обновите ссылку и отправьте /due.');
    const telegram = telegramClient(config.token);
    const { state } = await portfolio.read();
    const due = reminderText(state, today()) || 'Текущих напоминаний нет.';
    await telegram('sendMessage', {
      chat_id: Number(candidate.id), text: 'Telegram подключён к Rental Apart KW.\n\n' + due,
    });
    const now = new Date().toISOString();
    const connected = { ...config, chat: candidate.id, lastDueReply: now, lastDelivery: now };
    delete connected.candidates;
    delete connected.pairCode;
    delete connected.pairUntil;
    return connected;
  }
  if (body.renewPair === true && config.token && !config.chat) {
    return { ...config, candidates: [], pairCode: crypto.randomUUID().replaceAll('-', ''), pairUntil: Date.now() + 15 * 60_000 };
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
  if (config.webhookUrl) await telegramClient(config.token)('deleteWebhook');
  return { token, username: bot.username, botId: bot.id, visionKey,
    offset: previous.length ? previous[0].update_id + 1 : undefined,
    pairCode: crypto.randomUUID().replaceAll('-', ''), pairUntil: Date.now() + 15 * 60_000 };
}

async function collectMeterPhotos(config, message, send, telegram, portfolio) {
  if (!message.photo?.length || /^\/(pay|meter)(\s|$)/.test(message.caption || '')) return false;
  const reply = message.reply_to_message;
  const meterReply = Number(reply?.from?.id) === Number(config.botId) && reply?.text?.includes('пришлите фотографии показаний на');
  const now = Date.now();
  if (!message.media_group_id && !meterReply && !(config.meterAddress?.expires > now) && message.caption) {
    const { state } = await portfolio.read();
    if (meterAddress(state, message.caption)) config.meterAddress = { caption: message.caption.slice(0, 500), expires: now + 60 * 60_000 };
  }
  const group = message.media_group_id ? 'album:' + message.media_group_id : meterReply ? 'reply:' + reply.message_id :
    config.meterAddress?.expires > now ? 'address:' + config.meterAddress.expires : '';
  if (!group) return false;
  config.meterGroups = (config.meterGroups || []).filter(item => item.expires > now);
  if ((config.finishedMeterGroups || []).includes(group)) return true;
  let batch = config.meterGroups.find(item => item.group === group);
  if (!batch) {
    batch = { group, photos: [], expires: now + 60 * 60_000 };
    config.meterGroups = [...config.meterGroups.slice(-4), batch];
  }
  const photo = message.photo.at(-1);
  const photoId = photo.file_unique_id || photo.file_id;
  if (!batch.photos.some(item => item.photoId === photoId)) batch.photos.push({
    photoId, photo: { file_id: photo.file_id, file_size: photo.file_size },
    caption: (message.caption || '').slice(0, 500),
    reply: meterReply ? reply.text.slice(0, 700) : '', replyBot: meterReply ? reply.from.id : null,
  });
  if (batch.photos.length < 3) return true;
  const { state } = await portfolio.read();
  const messages = batch.photos;
  if (!meterAlbumContext(state, messages, config.botId).property && config.meterAddress?.expires > now) {
    messages[0].caption += '\n' + config.meterAddress.caption;
  }
  if (meterAlbumContext(state, messages, config.botId).property) {
    await prepareMeterAlbum(config, messages, send, telegram, state);
    delete config.unassignedMeterAlbum;
  } else {
    config.unassignedMeterAlbum = { photos: messages, expires: now + 60 * 60_000 };
    await send('Получил три фотографии. Напишите адрес или номер квартиры. Если показания на другой месяц, добавьте дату в формате ГГГГ-ММ-ДД.');
  }
  delete config.meterAddress;
  config.meterGroups = config.meterGroups.filter(item => item.group !== group);
  if (message.media_group_id) config.finishedMeterGroups = [...(config.finishedMeterGroups || []).slice(-19), group];
  return true;
}

async function prepareMeterAlbum(config, photos, send, telegram, state) {
  let draft;
  try {
    draft = await recognizeMeterAlbum(photos, state, telegram, config);
  } catch (error) {
    const expected = /^(Для распознавания|Фото слишком|Сервис распознавания|Не удалось|Не смог)/.test(error.message);
    await send(expected ? error.message : 'Не удалось обработать фотографии. Отправьте три фото одним альбомом.');
  }
  if (draft) {
    const now = Date.now();
    const code = crypto.randomUUID().slice(0, 8);
    await send(`Проверьте три показания\n${draft.summary}\n\nЗаписать все три: /yes ${code}\nОтменить: /cancel ${code}`);
    config.meterDrafts = [...(config.meterDrafts || []).filter(item => item.expires > now).slice(-5),
      { ...draft, code, id: 'tg-meter-' + crypto.randomUUID(), expires: now + 72 * 60 * 60_000 }];
    config.lastMeterAlbum = { status: 'review', summary: draft.summary, at: new Date().toISOString() };
  }
}

async function processMessage(config, update, telegram, portfolio) {
  const message = update.message;
  if (message?.chat?.type !== 'private' || message.chat.id !== message.from?.id) return;
  const chat = String(message.chat.id);
  let content = (message.text || message.caption || '').trim().slice(0, 1000);
  const send = text => telegram('sendMessage', { chat_id: Number(chat), text, link_preview_options: { is_disabled: true } });
  if (!config.chat) {
    const match = content.match(/^\/(?:start|pair)(?:@([a-zA-Z0-9_]+))?\s+([a-f0-9]{32})$/);
    if (config.pairUntil > Date.now() && match?.[2] === config.pairCode &&
        (!match[1] || match[1].toLowerCase() === config.username.toLowerCase())) {
      await send('Telegram подключён к Rental Apart KW. Отправьте /help, чтобы увидеть команды.');
      config.chat = chat;
      config.lastDelivery = new Date().toISOString();
      delete config.pairCode;
      delete config.pairUntil;
      delete config.candidates;
    } else if (config.pairUntil > Date.now() && /^\/(?:start|pair|due)(?:@\w+)?(?:\s|$)/i.test(content)) {
      const name = [message.from.first_name, message.from.last_name].filter(Boolean).join(' ').slice(0, 100);
      const username = /^\w{1,32}$/.test(message.from.username || '') ? '@' + message.from.username : '';
      const label = [name, username].filter(Boolean).join(' · ') || 'Чат Telegram';
      const others = (config.candidates || []).filter(item => item.id !== chat);
      config.candidates = [...others.slice(-4), { id: chat, label }];
    }
    return;
  }
  if (config.chat !== chat) return;
  if (await collectMeterPhotos(config, message, send, telegram, portfolio)) return;
  const albumDecision = content.match(/^\/(yes|cancel) ([a-f0-9]{8})$/);
  const meterDraft = albumDecision && (config.meterDrafts || []).find(item => item.code === albumDecision[2] && item.expires > Date.now());
  if (meterDraft) {
    if (albumDecision[1] === 'yes') {
      const { state, revision } = await portfolio.read();
      let added;
      try { added = applyMeterAlbum(state, meterDraft); }
      catch (error) { await send(error.message); return; }
      if (added) {
        const saved = await portfolio.save(revision, state);
        if (!saved.ok) {
          await send(saved.status === 409 ? 'Данные изменились. Повторите подтверждение.' : 'Сохранение отклонено. Проверьте показания в приложении.');
          return;
        }
      }
      await send(`${added ? 'Показания сохранены в годовой таблице Rental Apart KW.' : 'Эти показания уже записаны.'}\n\n${meterDraft.summary}`);
      config.lastMeterAlbum = { status: added ? 'saved' : 'already_saved', summary: meterDraft.summary, at: new Date().toISOString() };
    } else {
      await send('Черновик показаний отменён.');
    }
    config.meterDrafts = config.meterDrafts.filter(item => item.code !== meterDraft.code);
    return;
  }
  if (content === '/cancel') {
    await send('Черновик отменён.');
    delete config.pending;
    delete config.unassignedMeterAlbum;
    delete config.meterAddress;
    return;
  }
  const { state, revision } = await portfolio.read();
  if (message.voice) {
    // Keep a delivery receipt without storing the audio or its transcript.
    config.lastVoice = {
      status: 'received', at: new Date().toISOString(),
      telegramSentAt: Number.isSafeInteger(message.date) && message.date > 0 ? new Date(message.date * 1000).toISOString() : null,
    };
    try {
      content = await voiceCommand(message.voice, state, telegram, config.token, config.visionKey);
      config.lastVoice.status = 'recognized';
    } catch (error) {
      await send(error.message);
      config.lastVoice.status = 'recognition_failed';
      config.lastVoice.reason = error.reason || 'invalid_voice';
      return;
    }
  }
  if (['/help', '/start', '/list'].includes(content)) { await send(helpText(state)); return; }
  if (message.text && !message.voice) {
    try { content = textReportCommand(content) || content; }
    catch (error) { await send(error.message); return; }
  }
  const report = content.match(/^\/(month|year)(?:@\w+)?(?:\s+(\S+))?$/);
  if (report) {
    const day = today();
    const period = report[2] || (report[1] === 'month' ? previousReportMonth(day) : day.slice(0, 4));
    let text;
    try {
      if (period.length !== (report[1] === 'month' ? 7 : 4)) throw Error('Проверьте формат в /help.');
      text = telegramReport(state, period, day);
    } catch (error) { await send(error.message); return; }
    const reply = await send(text);
    config.lastDelivery = new Date().toISOString();
    config.lastReportReply = {
      period, at: config.lastDelivery, messageId: reply.message_id, source: message.voice ? 'voice' : 'text',
    };
    if (message.voice) config.lastVoice = { ...config.lastVoice, status: 'report_sent', ...config.lastReportReply };
    return;
  }
  if (content === '/due') {
    await send(reminderText(state, today()) || 'Текущих напоминаний нет.');
    config.lastDueReply = new Date().toISOString();
    config.lastDelivery = config.lastDueReply;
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
  if (message.text && !content.startsWith('/')) {
    const property = meterAddress(state, content);
    if (property) {
      const date = content.match(/\b20\d{2}-\d{2}-\d{2}\b/)?.[0];
      if (date && !isDate(date)) { await send('Проверьте дату показаний.'); return; }
      const address = property.address || property.title;
      const caption = `${address}${date ? '\n' + date : ''}`;
      const album = config.unassignedMeterAlbum;
      if (album?.expires > Date.now()) {
        album.photos[0].caption += '\n' + caption;
        await prepareMeterAlbum(config, album.photos, send, telegram, state);
        delete config.unassignedMeterAlbum;
      } else {
        config.meterAddress = { caption, expires: Date.now() + 60 * 60_000 };
        await send(`Квартира: ${address}. Отправьте три фото счётчиков одним альбомом или по одному.`);
      }
      return;
    }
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

async function verifyKeys(config) {
  let bot = 'absent';
  if (config.token) {
    try {
      const info = await telegramClient(config.token)('getMe');
      bot = info.is_bot && info.username === config.username ? 'ok' : 'error';
    } catch { bot = 'error'; }
  }
  let vision = 'absent';
  if (config.visionKey) {
    try {
      const response = await fetch('https://api.openai.com/v1/models/gpt-4.1-mini', {
        headers: { Authorization: `Bearer ${config.visionKey}` },
        redirect: 'error', signal: AbortSignal.timeout(6000),
      });
      vision = response.ok ? 'ok' : 'error';
    } catch { vision = 'error'; }
  }
  return { bot, vision };
}

async function setupWebhookQueue(db) {
  await db.prepare('CREATE TABLE IF NOT EXISTS telegram_updates (update_id INTEGER PRIMARY KEY, payload TEXT NOT NULL)').run();
}

async function receiveWebhook(request, env, portfolio, ctx) {
  const secret = env.TELEGRAM_RELAY_SECRET;
  if (request.method !== 'POST') return reply({ error: 'Метод не поддерживается.' }, 405);
  if (!secret || request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== secret) return reply({ error: 'Доступ запрещён.' }, 403);
  const body = await request.text();
  if (body.length > 96_000) return reply({ error: 'Слишком большой запрос.' }, 413);
  let update;
  try { update = JSON.parse(body); } catch { return reply({ error: 'Некорректный запрос.' }, 400); }
  if (!Number.isSafeInteger(update?.update_id)) return reply({ error: 'Некорректный запрос.' }, 400);
  if (update.message?.chat?.type !== 'private') return reply({ accepted: true });
  await setup(env.DB);
  const row = await env.DB.prepare('SELECT config FROM telegram_bot WHERE id = 1').first();
  const config = JSON.parse(row.config);
  if (!config.webhookUrl) return reply({ error: 'Вебхук Telegram не включён.' }, 503);
  if (String(update.message.chat.id) !== config.chat || update.message.chat.id !== update.message.from?.id) return reply({ accepted: true });
  await setupWebhookQueue(env.DB);
  await env.DB.prepare('INSERT OR IGNORE INTO telegram_updates (update_id, payload) VALUES (?, ?)').bind(update.update_id, body).run();
  const origin = new URL(request.url).origin;
  const drain = async () => {
    for (const delay of [0, 500, 1000, 2000, 4000]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      const result = await handleTelegram(new Request(origin + '/api/telegram/tick', { method: 'POST', headers: { Origin: origin } }), env, portfolio);
      if (result.status !== 409) return;
    }
  };
  if (ctx?.waitUntil) ctx.waitUntil(drain());
  else await drain();
  return reply({ accepted: true });
}

export async function handleTelegram(request, env, portfolio, ctx) {
  if (!env.DB) return reply({ error: 'Хранилище Telegram недоступно.' }, 503);
  const url = new URL(request.url);
  if (url.pathname === '/api/telegram/webhook') {
    try { return await receiveWebhook(request, env, portfolio, ctx); }
    catch { return reply({ error: 'Очередь Telegram недоступна.' }, 503); }
  }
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
        const body = await request.json();
        if (body.enableWebhook === true) {
          if (!config.token || !config.chat) return reply({ error: 'Сначала привяжите личный чат Telegram.' }, 409);
          const webhookUrl = env.TELEGRAM_WEBHOOK_URL;
          const secret = env.TELEGRAM_RELAY_SECRET;
          if (!webhookUrl || !secret) return reply({ error: 'Приём Telegram ещё не настроен.' }, 503);
          const telegram = telegramClient(config.token);
          const previous = await telegram('getWebhookInfo');
          if (previous.url && previous.url !== webhookUrl) return reply({ error: 'Бот уже использует другой входящий адрес.' }, 409);
          await setupWebhookQueue(db);
          const priorUrl = config.webhookUrl;
          config.webhookUrl = webhookUrl;
          await save();
          try {
            await telegram('setWebhook', { url: webhookUrl, secret_token: secret, max_connections: 1, allowed_updates: ['message'] });
            const verified = await telegram('getWebhookInfo');
            if (verified.url !== webhookUrl) throw Error('Telegram не подтвердил входящий адрес.');
            return reply({ webhook: true, pending: verified.pending_update_count });
          } catch {
            if (priorUrl) config.webhookUrl = priorUrl;
            else delete config.webhookUrl;
            await save();
            return reply({ error: 'Telegram не подтвердил входящий адрес.' }, 502);
          }
        }
        if (typeof body.reportRequestId === 'string' && /^[a-f0-9-]{36}$/.test(body.reportRequestId)) {
          if (!config.chat || !config.token) return reply({ error: 'Сначала привяжите личный чат Telegram.' }, 409);
          const day = today();
          if (config.reportRequest?.id !== body.reportRequestId) {
            const periods = typeof body.reportPeriod === 'string'
              ? [body.reportPeriod] : [previousReportMonth(day), day.slice(0, 4)];
            const annualAsOf = body.annualAsOf;
            if (annualAsOf !== undefined && (!isDate(annualAsOf) || annualAsOf > day || annualAsOf.slice(0, 4) !== day.slice(0, 4))) {
              return reply({ error: 'Укажите прошедшую дату текущего года для примера.' }, 400);
            }
            config.reportRequest = { id: body.reportRequestId, day, periods, annualAsOf, sent: [] };
          }
          const { state } = await portfolio.read();
          const telegram = telegramClient(config.token);
          const requestDay = config.reportRequest.day;
          const reports = [];
          for (const period of config.reportRequest.periods || [previousReportMonth(requestDay), requestDay.slice(0, 4)]) {
            const asOf = period.length === 4 ? config.reportRequest.annualAsOf || requestDay : requestDay;
            let text;
            try { text = telegramReport(state, period, asOf); }
            catch (error) { return reply({ error: error.message }, 400); }
            reports.push({ period, text });
            if (config.reportRequest.sent.includes(period)) continue;
            try {
              await telegram('sendMessage', { chat_id: Number(config.chat), text });
            } catch {
              return reply({ sent: config.reportRequest.sent, error: 'Telegram отклонил отчёт.' }, 502);
            }
            config.reportRequest.sent.push(period);
            config.lastDelivery = new Date().toISOString();
            await save();
          }
          return reply({ sent: config.reportRequest.sent, asOf: requestDay, ...(body.includeText === true ? { reports } : {}) });
        }
        const previewType = typeof body.verificationPreviewId === 'string' ? 'verification' :
          typeof body.rentPreviewId === 'string' ? 'rent' : 'photos';
        const previewId = body.verificationPreviewId ?? body.rentPreviewId ?? body.meterPreviewId;
        if (typeof previewId === 'string' && /^[a-f0-9-]{36}$/.test(previewId)) {
          if (!config.chat || !config.token) return reply({ error: 'Сначала привяжите личный чат Telegram.' }, 409);
          const { state } = await portfolio.read();
          const examples = previewType === 'verification' ? { verification: telegramVerificationExamples(state) } : telegramNoticeExamples(state);
          if (config.noticePreview?.id !== previewId || config.noticePreview.type !== previewType) {
            config.noticePreview = { id: previewId, type: previewType, sent: 0 };
          }
          const telegram = telegramClient(config.token);
          for (const text of examples[previewType].slice(config.noticePreview.sent)) {
            await telegram('sendMessage', { chat_id: Number(config.chat), text: 'Предпросмотр уведомления\n\n' + text });
            config.noticePreview.sent++;
            config.lastDelivery = new Date().toISOString();
            await save();
          }
          return reply({ sent: config.noticePreview.sent, ...examples });
        }
        if (typeof body.testReminderId === 'string' && /^[a-f0-9-]{36}$/.test(body.testReminderId)) {
          if (!config.chat || !config.token) return reply({ error: 'Сначала привяжите личный чат Telegram.' }, 409);
          if (config.reminderTest?.id !== body.testReminderId) {
            config.reminderTest = { id: body.testReminderId, sent: 0 };
          }
          const telegram = telegramClient(config.token);
          while (config.reminderTest.sent < telegramReminderSamples.length) {
            try {
              await telegram('sendMessage', {
                chat_id: Number(config.chat), text: telegramReminderSamples[config.reminderTest.sent],
              });
            } catch {
              return reply({ sent: config.reminderTest.sent, error: 'Telegram отклонил тестовое сообщение.' }, 502);
            }
            config.reminderTest.sent++;
            config.lastDelivery = new Date().toISOString();
            await save();
          }
          return reply({ sent: config.reminderTest.sent });
        }
        if (body.verifyKeys === true) {
          const keys = await verifyKeys(config);
          let delivery = config.chat ? 'unchecked' : 'unpaired';
          if (body.testDelivery === true && keys.bot === 'ok' && config.chat) {
            // Reuse a recent successful send so repeated clicks do not flood the chat.
            if (Date.now() - Date.parse(config.lastDelivery) < 60_000) {
              delivery = 'ok';
            } else {
              try {
                await telegramClient(config.token)('sendMessage', {
                  chat_id: Number(config.chat), text: 'Rental Apart KW · Проверка подключения прошла.',
                });
                config.lastDelivery = new Date().toISOString();
                delivery = 'ok';
                await save();
              } catch { delivery = 'error'; }
            }
          }
          return reply({ ...publicStatus(config), keys, delivery });
        }
        const previousConfig = config;
        config = await configure(config, body, portfolio);
        if (previousConfig.webhookUrl && !config.webhookUrl) {
          await db.prepare('DELETE FROM telegram_updates').run();
        }
        await save();
        return reply(publicStatus(config));
      }
      if (!config.token) return reply({ configured: false });
      const telegram = telegramClient(config.token);
      let updates;
      if (config.webhookUrl) {
        await setupWebhookQueue(db);
        const queue = await db.prepare('SELECT update_id, payload FROM telegram_updates ORDER BY update_id LIMIT 8').all();
        updates = queue.results.map(item => JSON.parse(item.payload));
      } else {
        updates = await telegram('getUpdates', { offset: config.offset, timeout: 0, limit: 3, allowed_updates: ['message'] });
      }
      for (const update of updates) {
        if (update.update_id >= (config.offset || 0)) {
          await processMessage(config, update, telegram, portfolio);
          config.offset = update.update_id + 1;
          await save();
        }
        if (config.webhookUrl) await db.prepare('DELETE FROM telegram_updates WHERE update_id = ?').bind(update.update_id).run();
      }
      const day = today();
      const moscowHour = new Intl.DateTimeFormat('en-GB', {timeZone:'Europe/Moscow', hour:'2-digit', hourCycle:'h23'}).format(new Date());
      if (config.chat && Number(moscowHour) >= 10 && config.reminderDay !== day) {
        const { state } = await portfolio.read();
        const notices = telegramNotices(state, day, { includeModels: Boolean(config.visionKey) });
        if (config.noticeDelivery?.day !== day) config.noticeDelivery = { day, ids: [] };
        for (const notice of notices) {
          if (config.noticeDelivery.ids.includes(notice.id)) continue;
          await telegram('sendMessage', { chat_id: Number(config.chat), text: notice.text });
          config.noticeDelivery.ids.push(notice.id);
          config.lastDelivery = new Date().toISOString();
          await save();
        }
        config.reminderDay = day;
        await save();
      }
      if (config.chat && Number(moscowHour) >= 9) {
        const pending = scheduledTelegramReports(day).filter(period => period !== config.sentReportPeriods?.[period.length]);
        if (pending.length) {
          const { state } = await portfolio.read();
          config.sentReportPeriods ||= {};
          for (const period of pending) {
            await telegram('sendMessage', { chat_id: Number(config.chat), text: telegramReport(state, period, day) });
            config.sentReportPeriods[period.length] = period;
            config.lastDelivery = new Date().toISOString();
            await save();
          }
        }
      }
      config.lastRun = new Date().toISOString();
      await save();
      return reply({ configured: true, paired: Boolean(config.chat), processed: updates.length, lastDueReply: config.lastDueReply || null, lastVoice: config.lastVoice || null, lastReportReply: config.lastReportReply || null });
    } finally {
      await db.prepare('UPDATE telegram_bot SET lease = 0 WHERE id = 1 AND lease = ?').bind(lease).run();
    }
  } catch (error) {
    const expected = !tick && /^(Вставьте токен|Проверьте формат|Токен не принадлежит|Этот бот уже подключён|Telegram отклонил|Запрос на привязку истёк)/.test(error.message);
    return reply({ error: expected ? error.message : 'Не удалось обработать запрос Telegram. Проверьте подключение бота.' }, expected ? 400 : 503);
  }
}
