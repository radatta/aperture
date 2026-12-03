import { NavLink } from 'react-router';
import { cx } from '../../lib/cx';

const TABS = [
  { to: '/fuel', label: 'Today', end: true },
  { to: '/fuel/body', label: 'Body', end: false },
] as const;

// Today and Body, on both Fuel pages. Real links (the URL is the state), the current one marked.
export function FuelTabs() {
  return (
    <nav aria-label="Fuel" className="flex gap-1 border-b border-line">
      {TABS.map((t) => (
        <NavLink
          key={t.to}
          to={t.to}
          end={t.end}
          className={({ isActive }) =>
            cx(
              '-mb-px flex min-h-11 items-center border-b-2 px-3 text-sm',
              isActive
                ? 'border-teal text-ink'
                : 'border-transparent text-ink-muted hover:text-ink',
            )
          }
        >
          {t.label}
        </NavLink>
      ))}
    </nav>
  );
}
