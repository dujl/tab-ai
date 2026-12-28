export function formatTitleBadge({ baseTitle, attentionCount, unreadCount }) {
  if (attentionCount > 0) return `(${attentionCount} 待处理) · ${baseTitle}`;
  if (unreadCount > 0) return `(${unreadCount} 新进展) · ${baseTitle}`;
  return baseTitle;
}

export function createNotifier({ read, save, baseTitle }) {
  const key = 'notifications';
  let prefs, context;
  try {
    prefs = JSON.parse(read(key));
  } catch {}
  let sound = prefs?.sound === true;
  let desktop = prefs?.desktop === true && globalThis.Notification?.permission === 'granted';
  const state = () => ({ desktop, sound });
  const persist = () => save(key, JSON.stringify(state()));
  function updateTitle(counts) {
    const title = formatTitleBadge({ baseTitle, ...counts });
    if (document.title !== title) document.title = title;
  }
  function enableAudio() {
    context ??= new (globalThis.AudioContext || globalThis.webkitAudioContext)();
    if (context.state === 'suspended') void context.resume().catch(() => {});
  }
  function playChime(kind) {
    if (!sound) return;
    try {
      enableAudio();
      const start = context.currentTime;
      const oscillator = context.createOscillator(),
        gain = context.createGain();
      oscillator.frequency.value = { attention: 740, done: 554, error: 330 }[kind] || 554;
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(0.055, start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.38);
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start(start);
      oscillator.stop(start + 0.4);
    } catch {}
  }
  function notify({ title, body, tag, kind, onClick }) {
    if (document.hidden || kind === 'attention') playChime(kind);
    if (!document.hidden || !desktop || globalThis.Notification?.permission !== 'granted') return;
    try {
      const notice = new Notification(title, { body, tag });
      notice.onclick = () => {
        window.focus();
        onClick?.();
      };
    } catch {
      // Some mobile browsers only support service-worker notifications.
    }
  }
  async function toggleDesktop() {
    if (desktop) desktop = false;
    else if (globalThis.Notification) {
      try {
        desktop =
          Notification.permission === 'granted' ||
          (Notification.permission !== 'denied' &&
            (await Notification.requestPermission()) === 'granted');
      } catch {}
    }
    persist();
    return desktop;
  }
  function toggleSound() {
    sound = !sound;
    if (sound) {
      try {
        enableAudio();
      } catch {}
    }
    persist();
    return sound;
  }
  return { state, updateTitle, playChime, notify, toggleDesktop, toggleSound };
}
