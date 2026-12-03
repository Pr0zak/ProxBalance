import { INNER_CARD } from '../utils/designTokens.js';
import MoreInfo from './MoreInfo.jsx';

export default function Toggle({ checked, onChange, color = 'green', className = 'ml-4', label }) {
  const colorClass = color === 'yellow' ? 'peer-checked:bg-yellow-600' : 'peer-checked:bg-green-600';

  return (
    <label className={`relative inline-flex items-center cursor-pointer shrink-0 py-2.5 -my-2.5 ${className}`}>
      <input
        type="checkbox"
        role="switch"
        aria-label={typeof label === 'string' ? label : undefined}
        checked={checked}
        onChange={onChange}
        className="sr-only peer"
      />
      <div className={`relative w-11 h-6 bg-slate-300 dark:bg-gray-600 peer-focus-visible:ring-4 peer-focus-visible:ring-blue-300 dark:peer-focus-visible:ring-blue-700 rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all border-pb-border dark:border-gray-600 ${colorClass}`}></div>
    </label>
  );
}

/**
 * One setting: label and help text on the left, its control on the right.
 * Built on INNER_CARD so settings read like the rest of the glass UI. Pass
 * `control` for a non-toggle control (number input, select, button).
 * Keep `description` to one short line saying what the option does; put the
 * how/why/edge cases in `detail`, which sits one tap away (MoreInfo).
 */
export function SettingRow({ label, description, detail, control, children, stackOnPhone = false }) {
  return (
    <div className={INNER_CARD}>
      {/* stackOnPhone: a wide control (number box + unit) goes under the text on
          phones, so the description isn't squeezed into a narrow column. */}
      <div className={stackOnPhone
        ? 'flex flex-col items-start gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4'
        : 'flex items-center justify-between gap-4'}>
        <div className="min-w-0">
          <div className="font-medium text-pb-text dark:text-white">{label}</div>
          {description && (detail
            ? <MoreInfo detail={detail} className="text-sm text-pb-text2 dark:text-gray-400">{description}</MoreInfo>
            : <div className="text-sm text-pb-text2 dark:text-gray-400">{description}</div>)}
        </div>
        {control}
      </div>
      {children}
    </div>
  );
}

export function ToggleRow({ label, description, detail, checked, onChange, color, children }) {
  return (
    <SettingRow
      label={label}
      description={description}
      detail={detail}
      control={<Toggle checked={checked} onChange={onChange} color={color} label={label} />}
    >
      {children}
    </SettingRow>
  );
}
