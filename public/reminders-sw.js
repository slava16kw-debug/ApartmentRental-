self.addEventListener('push', event => {
  event.waitUntil((async () => {
    const reminder = event.data?.json() || {};
    const badge = reminder.count > 0 ? self.navigator.setAppBadge?.(reminder.count) : self.navigator.clearAppBadge?.();
    await Promise.allSettled([
      badge,
      self.registration.showNotification('Rental Apart KW', {
        body: reminder.body || 'Откройте приложение, чтобы проверить напоминания.',
        icon: '/icons/rental-house-v2-192.png',
        badge: '/icons/rental-house-v2-32.png',
        tag: 'rental-reminder',
      }),
    ]);
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (windows.length) {
      await windows[0].focus();
      windows[0].postMessage({ type: 'rental-reminders' });
    } else await self.clients.openWindow('/?reminders=1');
  })());
});
