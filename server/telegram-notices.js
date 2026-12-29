import { addMonths, charges, money, monthOf, today } from '../src/domain.js';
import { reminders } from '../src/reminders.js';

const modelDeadlines = [
  { id: 'gpt-4.1-mini', reminder: '2027-01-11', end: '2027-01-14', replacement: 'GPT‑6 Luna', use: 'распознавания фото и понимания голосовых команд' },
  { id: 'gpt-4o-mini-transcribe', reminder: '2027-02-23', end: '2027-02-26', replacement: 'GPT‑Transcribe', use: 'расшифровки голосовых' },
];

const displayDate = date => date.split('-').reverse().join('.');
const propertyLabel = property => property.address || property.title;

export function meterPhotoText(property, readingDay) {
  return [
    'Показания счётчиков',
    '',
    `Здравствуйте! Пожалуйста, пришлите фотографии показаний на ${displayDate(readingDay)}:`,
    '• газ',
    '• свет (электричество)',
    '• холодная вода',
    '',
    'Пожалуйста, сфотографируйте цифры крупно, чтобы они читались. Спасибо!',
    '',
    `Квартира: ${propertyLabel(property)}.`,
  ].join('\n');
}

function rentNotice(property, charge, day) {
  const alertDay = new Date(Date.parse(charge.due + 'T00:00:00Z') - 86_400_000).toISOString().slice(0, 10);
  const heading = alertDay === day ? 'Аренда завтра' : `Напоминание на ${displayDate(alertDay)}`;
  return [
    heading,
    `Дата оплаты по договору: ${displayDate(charge.due)}.`,
    `Осталось получить: ${money(charge.debt)}.`,
    'Согласуйте удобное время и отметьте платёж после получения.',
    '',
    `Квартира: ${propertyLabel(property)}.`,
  ].join('\n');
}

function upcomingRent(state, through, day) {
  return charges(state, through, day).filter(item => item.due && item.due > day && item.debt > 0);
}

export function telegramNotices(state, day = today(), { includeModels = true } = {}) {
  const tomorrow = new Date(Date.parse(day + 'T00:00:00Z') + 86_400_000).toISOString().slice(0, 10);
  const readingsDay = day.endsWith('-12-31') ? tomorrow : day;
  const meterDay = day.endsWith('-12-31') || (day.endsWith('-01') && !day.endsWith('-01-01'));
  const meters = meterDay ? reminders(state, readingsDay).filter(item => item.type === 'readings').map(item => ({
    id: 'meter:' + item.propertyId,
    text: meterPhotoText(state.properties.find(property => property.id === item.propertyId), readingsDay),
  })) : [];
  const rent = upcomingRent(state, monthOf(tomorrow), day).filter(item => item.due === tomorrow).map(item => ({
    id: 'rent:' + item.id,
    text: rentNotice(state.properties.find(property => property.id === item.propertyId), item, day),
  }));
  const models = includeModels ? modelDeadlines.filter(item => item.reminder === day).map(item => ({
    id: 'model:' + item.id,
    text: [
      'Rental Apart KW · Замена модели OpenAI',
      `Через 3 дня, ${displayDate(item.end)}, OpenAI отключит ${item.id}.`,
      `До этой даты замените модель для ${item.use}. Рекомендуемая замена: ${item.replacement}.`,
    ].join('\n'),
  })) : [];
  return [...meters, ...rent, ...models];
}

export function telegramNoticeExamples(state, day = today()) {
  const period = addMonths(monthOf(day), 1);
  const photos = state.properties.filter(property => state.meters.some(meter => !meter.retired && meter.propertyId === property.id))
    .map(property => meterPhotoText(property, period + '-01'));
  const nextCharges = upcomingRent(state, period, day).sort((a, b) => a.due.localeCompare(b.due));
  const rent = state.properties.flatMap(property => {
    const next = nextCharges.find(charge => charge.propertyId === property.id);
    return next ? [rentNotice(property, next, day)] : [];
  });
  return { photos, rent };
}
