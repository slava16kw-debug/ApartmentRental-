import { addMonths, charges, dueDate, isDate, money, monthOf, today } from '../src/domain.js';
import { reminders } from '../src/reminders.js';

const modelDeadlines = [
  { id: 'gpt-4.1-mini', reminder: '2027-01-11', end: '2027-01-14', replacement: 'GPT‑6 Luna', use: 'распознавания фото и понимания голосовых команд' },
  { id: 'gpt-4o-mini-transcribe', reminder: '2027-02-23', end: '2027-02-26', replacement: 'GPT‑Transcribe', use: 'расшифровки голосовых' },
];

const displayDate = date => date.split('-').reverse().join('.');
const propertyLabel = property => property.address || property.title;

export function meterPhotoText(property, readingDay) {
  return [
    `Здравствуйте! Пожалуйста, пришлите фотографии показаний на ${displayDate(readingDay)}:`,
    '• газ',
    '• свет (электричество)',
    '• холодная вода',
    '',
    'Спасибо!',
    `Квартира: ${propertyLabel(property)}.`,
  ].join('\n');
}

function rentNotice(property, charge) {
  return [
    'Напоминание за 1 день!',
    `Квартира: ${propertyLabel(property)}.`,
    `День расчёта: ${displayDate(charge.due)}.`,
    `Оплата к получению: ${money(charge.debt)}.`,
    'Согласуйте удобное время и отметьте платёж после получения.',
  ].join('\n');
}

function upcomingRent(state, through, day) {
  return charges(state, through, day).filter(item => item.due && item.due > day && item.debt > 0);
}

const meterNames = {
  water: 'счётчик холодной воды',
  gas: 'газовый счётчик',
  power: 'электросчётчик',
};
const verificationSteps = [
  { months: 2, heading: 'Поверка счётчика через 2 месяца' },
  { months: 1, heading: 'Поверка счётчика через 1 месяц' },
  { months: 0, heading: 'Сегодня истекает срок поверки счётчика' },
];

function verificationText(property, meter, step) {
  return [
    step.heading,
    `Квартира: ${propertyLabel(property)}.`,
    `Прибор: ${meterNames[meter.type]}.`,
    `Действующая поверка до ${displayDate(meter.due)}.`,
    step.months ? 'Запланируйте поверку. После неё обновите дату в Rental Apart KW.' :
      'Если поверка уже пройдена, внесите новую дату в Rental Apart KW. Если ещё нет, согласуйте поверку.',
  ].join('\n');
}

function verificationNotices(state, day) {
  return state.meters.filter(meter => !meter.retired && isDate(meter.due)).flatMap(meter => {
    const property = state.properties.find(p => p.id === meter.propertyId);
    if (!property) return [];
    return verificationSteps.filter(({ months }) =>
      dueDate(addMonths(monthOf(meter.due), -months), Number(meter.due.slice(-2))) === day
    ).map(step => ({
      id: `verification:${meter.id}:${meter.due}:${step.months}`,
      text: verificationText(property, meter, step),
    }));
  });
}

export function telegramVerificationExamples(state, day = today()) {
  const active = state.meters.filter(meter => !meter.retired && isDate(meter.due) && meter.due >= day)
    .sort((a, b) => a.due.localeCompare(b.due));
  const meter = active.find(item => state.properties.some(p => p.id === item.propertyId));
  const messages = meter ? [verificationText(state.properties.find(p => p.id === meter.propertyId), meter, verificationSteps[0])] : [];
  messages.push([
    'Проверка газового оборудования',
    'Уточните дату планового обслуживания по договору и согласуйте время визита специалиста.',
    'Обеспечьте доступ к оборудованию. После визита сохраните акт проверки.',
  ].join('\n'));
  return messages;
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
    text: rentNotice(state.properties.find(property => property.id === item.propertyId), item),
  }));
  const models = includeModels ? modelDeadlines.filter(item => item.reminder === day).map(item => ({
    id: 'model:' + item.id,
    text: [
      'Rental Apart KW · Замена модели OpenAI',
      `Через 3 дня, ${displayDate(item.end)}, OpenAI отключит ${item.id}.`,
      `До этой даты замените модель для ${item.use}. Рекомендуемая замена: ${item.replacement}.`,
    ].join('\n'),
  })) : [];
  return [...meters, ...rent, ...verificationNotices(state, day), ...models];
}

export function telegramNoticeExamples(state, day = today()) {
  const period = addMonths(monthOf(day), 1);
  const photos = state.properties.filter(property => state.meters.some(meter => !meter.retired && meter.propertyId === property.id))
    .map(property => meterPhotoText(property, period + '-01'));
  const nextCharges = upcomingRent(state, period, day).sort((a, b) => a.due.localeCompare(b.due));
  const rent = state.properties.flatMap(property => {
    const next = nextCharges.find(charge => charge.propertyId === property.id);
    return next ? [rentNotice(property, next)] : [];
  });
  return { photos, rent };
}
