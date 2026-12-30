import { contractForMonth, isDate, monthOf, money, number, RESOURCES, today } from '../src/domain.js';
import { reminders } from '../src/reminders.js';

export const apartmentShortCodes = new Map([['1', 'p231'], ['2', 'p741'], ['3', 'p17']]);

export function reminderText(state, date, dueOnly = false) {
  const list = reminders(state, date).filter(item => !dueOnly || item.date === date);
  return list.map(item => item.type === 'readings'
    ? `${item.title}: внести показания (${item.detail})`
    : `${item.title}: получить ${money(item.amount)} за ${item.period} (срок ${item.date})`).join('\n');
}

export const telegramReminderSamples = [
  'ТЕСТ · Счётчики\nЗавтра 1-е число. Внесите показания воды, газа и электричества.',
  'ТЕСТ · Аренда\nЗавтра расчётный день по договору. После получения аренды отметьте платёж.',
  'ТЕСТ · Поверка счётчика\nСрок поверки приближается. Проверьте дату и запланируйте визит специалиста.',
];

export function helpText(state) {
  return [
    'Rental Apart KW',
    'Короткие номера: 1 — Денисова, 2 — Крымский, 3 — Окружная.',
    ...state.properties.map(p => `${p.id} — ${p.title}`),
    '',
    'Голосовые до 1 минуты: отчёты, ближайшие сроки, черновики платежей и показаний.',
    '/due — напоминания',
    'Можно написать «Пришли отчёт за сентябрь» или «Отчёт за 2026 год».',
    '/month [ГГГГ-ММ] — отчёт за завершённый или указанный месяц',
    '/year [ГГГГ] — отчёт за текущий или указанный год',
    '/pay p231 50000 2026-12 2026-12-06 перевод — получена аренда',
    '/meter p231 water 1048 2026-12-01 — показание (water, gas, power)',
    'Для счётчиков отправьте три фото одним альбомом или по одному после адреса. Можно указать короткий номер квартиры.',
    'Можно прислать квитанцию с подписью в формате /pay или /meter. При включённом распознавании подпись необязательна.',
    'Для записи отправьте команду подтверждения из черновика. /cancel — отменить.',
  ].join('\n');
}

export function actionFromCommand(state, command, date = today()) {
  const [kind, apartment, first, second, third, fourth, ...extra] = command.trim().split(/\s+/);
  const propertyId = apartmentShortCodes.get(apartment) || apartment;
  const valueText = kind === '/pay' ? first : second;
  if (!['/pay', '/meter'].includes(kind)) throw Error('Укажите /pay или /meter. Форматы есть в /help.');
  const property = state.properties.find(p => p.id === propertyId);
  if (!property) throw Error('Квартира не найдена. Список кодов есть в /help.');
  if (!/^\d+(?:[.,]\d{1,3})?$/.test(valueText || '') || extra.length) throw Error('Проверьте формат команды в /help.');
  const value = Number(valueText.replace(',', '.'));
  if (value > 1e10) throw Error('Значение слишком большое.');
  if (kind === '/pay') {
    const period = second || monthOf(date);
    const received = third || date;
    const method = { перевод: 'Перевод', наличные: 'Наличные' }[fourth] || '';
    if (!/^20\d\d-(0[1-9]|1[0-2])$/.test(period) || !isDate(received) || received > date ||
        property.use !== 'rental' || (fourth && !method) || Math.abs(value * 100 - Math.round(value * 100)) > 0.000001) throw Error('Проверьте сумму, квартиру, месяц, дату и способ оплаты.');
    const contract = contractForMonth(state, propertyId, period);
    if (value > 0 && !contract) throw Error('Нет договора на указанный месяц.');
    return { type: 'payment', record: { propertyId, contractId: contract?.id || '', kind: 'rent',
      amount: value, period, date: received, datePrecision: 'day', method: value ? method : '', note: 'Telegram' } };
  }
  const readingDate = third || monthOf(date) + '-01';
  const meters = state.meters.filter(m => m.propertyId === propertyId && m.type === first && !m.retired);
  if (meters.length !== 1 || fourth || !isDate(readingDate) || readingDate > date) throw Error('Проверьте тип счётчика и дату показания.');
  return { type: 'reading', propertyId, resource: first, record: { meterId: meters[0].id, value, date: readingDate, note: 'Telegram' } };
}

export function describeAction(state, draft) {
  const p = state.properties.find(p => p.id === (draft.record.propertyId || draft.propertyId));
  const r = draft.record;
  return draft.type === 'payment'
    ? `Аренда · ${p.title}\n${money(r.amount)} за ${r.period}\nДата получения: ${r.date}\nСпособ: ${r.method || 'не указан'}`
    : `Счётчик · ${p.title}\n${RESOURCES[draft.resource].label}: ${number(r.value)} ${RESOURCES[draft.resource].unit}\nДата показания: ${r.date}`;
}

export function applyTelegramDraft(state, draft, id) {
  const r = draft.record;
  const records = draft.type === 'payment' ? state.payments : state.readings;
  if (records.some(item => item.id === id)) return false;
  if (draft.type === 'reading' && records.some(x => x.meterId === r.meterId && x.date === r.date)) {
    throw Error('На эту дату уже есть показание. Исправьте его в приложении.');
  }
  if (draft.type === 'payment' && records.some(x => x.kind === 'rent' && x.propertyId === r.propertyId && x.period === r.period && x.date === r.date && x.amount === r.amount)) {
    throw Error('Такой платёж уже есть в приложении.');
  }
  records.push({ ...r, id });
  return true;
}
