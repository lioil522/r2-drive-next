// Run before the app and styles load so the saved theme is applied on the first paint.
(() => {
  const key = 'r2-drive:theme';
  const system = window.matchMedia('(prefers-color-scheme: dark)');
  const valid = (value) => value === 'light' || value === 'dark';
  let preference;
  try { preference = localStorage.getItem(key); } catch { /* Storage may be disabled. */ }

  const apply = () => {
    const theme = valid(preference) ? preference : system.matches ? 'dark' : 'light';
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'dark' ? '#18231e' : '#ffffff');
    window.dispatchEvent(new Event('r2drive:theme-change'));
  };
  window.addEventListener('r2drive:toggle-theme', () => {
    preference = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem(key, preference); } catch { /* Keep the choice for this page. */ }
    apply();
  });
  window.addEventListener('storage', (event) => {
    if (event.key === key || event.key === null) { preference = event.newValue; apply(); }
  });
  system.addEventListener('change', () => { if (!valid(preference)) apply(); });
  apply();
})();
