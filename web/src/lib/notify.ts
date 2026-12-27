/** Desktop notifications for things that finish while the tab is in the background. */
export function askNotifyPermission() {
  try {
    if ('Notification' in window && Notification.permission === 'default') void Notification.requestPermission();
  } catch {
    /* unsupported */
  }
}

export function notify(title: string, body: string) {
  try {
    if (!document.hidden || !('Notification' in window) || Notification.permission !== 'granted') return;
    const n = new Notification(title, { body, icon: '/favicon.svg', tag: title });
    n.onclick = () => {
      window.focus();
      n.close();
    };
  } catch {
    /* unsupported */
  }
}
