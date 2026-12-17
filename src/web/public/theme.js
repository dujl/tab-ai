// Run before the stylesheets to apply a saved preference on the first paint.
(() => {
  const key = 'tab-ai-theme';
  const system = window.matchMedia('(prefers-color-scheme: dark)');
  const root = document.documentElement;
  let picker;
  let preference;
  function apply(value) {
    preference = value === 'light' || value === 'dark' ? value : 'system';
    root.dataset.theme = preference === 'system' ? (system.matches ? 'dark' : 'light') : preference;
    if (picker) {
      picker.value = preference;
      picker.title = '界面主题 · ' + picker.selectedOptions[0].text;
    }
  }
  function restore() {
    try {
      apply(localStorage.getItem(key));
    } catch {
      apply('system');
    }
  }
  restore();
  system.addEventListener('change', () => {
    if (preference === 'system') apply(preference);
  });
  window.addEventListener('storage', (event) => {
    if (event.key === key || event.key === null) restore();
  });
  document.addEventListener('DOMContentLoaded', () => {
    picker = document.createElement('select');
    picker.className = 'theme-picker';
    picker.setAttribute('aria-label', '界面主题');
    picker.append(
      new Option('跟随系统', 'system'),
      new Option('浅色', 'light'),
      new Option('深色', 'dark'),
    );
    apply(preference);
    picker.onchange = () => {
      apply(picker.value);
      try {
        localStorage.setItem(key, preference);
      } catch {
        picker.title = '当前浏览器禁止保存偏好，本页仍可切换主题';
      }
    };
    const label = document.createElement('label');
    label.className = 'theme-control';
    label.append(picker);
    const switcher = document.getElementById('switch-client');
    if (switcher) switcher.before(label);
    else document.querySelector('.appbar').append(label);
  });
})();
