import { useSyncExternalStore } from 'react';
import { Moon, Sun } from 'lucide-react';

function subscribe(onChange: () => void) {
  window.addEventListener('r2drive:theme-change', onChange);
  return () => window.removeEventListener('r2drive:theme-change', onChange);
}

export default function ThemeToggle() {
  const theme = useSyncExternalStore(subscribe, () => document.documentElement.dataset.theme ?? 'light');
  const label = theme === 'dark' ? '切换到亮色模式' : '切换到暗色模式';
  return <button type="button" className="icon-button theme-toggle" title={label} aria-label={label} onClick={() => window.dispatchEvent(new Event('r2drive:toggle-theme'))}>
    {theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}
  </button>;
}
