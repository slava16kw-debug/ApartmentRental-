const badgePreference = 'rental:mobile-reminders';
let badgeDisabled = false;
try { badgeDisabled = localStorage.getItem(badgePreference) === 'off'; } catch {}

function setBadgeDisabled(disabled) {
  badgeDisabled = disabled;
  try { localStorage.setItem(badgePreference, disabled ? 'off' : 'on'); } catch {}
}

async function requestPush(method = 'GET', subscription) {
  const response = await fetch('/api/reminder-devices', {
    method,
    ...(subscription ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(subscription) } : {}),
  });
  if (!response.ok) throw Error('Не удалось подключить напоминания на этом устройстве.');
  return response.json();
}

export function refreshReminderBadge(count) {
  const result = count && !badgeDisabled ? navigator.setAppBadge?.(count) : navigator.clearAppBadge?.();
  result?.catch(() => {});
}

async function registration() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    throw Error('Откройте сайт в браузере с поддержкой уведомлений. На iPhone сначала добавьте сайт на экран «Домой» и запустите с этого значка.');
  }
  const worker = await navigator.serviceWorker.register('/reminders-sw.js');
  return worker.active ? worker : navigator.serviceWorker.ready;
}

export async function enableMobileReminders() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return registration();
  if (await Notification.requestPermission() !== 'granted') {
    throw Error('Разрешите уведомления для Rental Apart KW в настройках устройства.');
  }
  const [worker, config] = await Promise.all([registration(), requestPush()]);
  const subscription = await worker.pushManager.getSubscription() || await worker.pushManager.subscribe({
    userVisibleOnly: true, applicationServerKey: config.publicKey,
  });
  await requestPush('PUT', subscription.toJSON());
  setBadgeDisabled(false);
}

export async function disableMobileReminders() {
  const worker = await navigator.serviceWorker?.getRegistration('/');
  const subscription = await worker?.pushManager.getSubscription();
  if (subscription) {
    await requestPush('DELETE', { endpoint: subscription.endpoint });
    await subscription.unsubscribe();
  }
  setBadgeDisabled(true);
  refreshReminderBadge(0);
}
