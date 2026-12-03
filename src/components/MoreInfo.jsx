import { Info } from './Icons.jsx';

const { useState } = React;

/**
 * A short line with its detail one tap away.
 *
 * Shows `children` (the short version) followed by a small info button.
 * Tapping it reveals `detail` underneath in smaller, muted text; tapping
 * again hides it. Desktop also gets the detail as a hover title. Use it
 * wherever the full explanation would wrap to three or more lines on a
 * phone: say the fact in a few words, put the why and how behind the tap.
 *
 * Props:
 *   detail     string or node with the full explanation (required)
 *   className  classes for the wrapper (inherits text size/colour)
 *   label      accessible name for the button (default "More about this")
 *   as         wrapper element, 'div' (default) or 'span' for use inside a line
 */
export default function MoreInfo({ children, detail, className = '', label = 'More about this', as = 'div' }) {
  const [open, setOpen] = useState(false);
  const Wrap = as;
  const title = typeof detail === 'string' ? detail : undefined;
  return (
    <Wrap className={className}>
      {children}
      {/* Word joiner: the (i) button never wraps onto a line by itself. */}
      {'\u2060'}
      <button
        type="button"
        onClick={(e) => { e.stopPropagation(); setOpen(o => !o); }}
        aria-expanded={open}
        aria-label={label}
        title={title}
        className={`inline-flex align-middle px-4 py-3 -my-3 -mr-4 -ml-3 sm:p-1 sm:-my-1 sm:-mr-1 sm:ml-1 rounded-full transition-colors ${open ? 'text-blue-600 dark:text-blue-400' : 'text-pb-text2 dark:text-pb-text3-dark hover:text-pb-text dark:hover:text-gray-300'}`}
      >
        <Info size={13} />
      </button>
      {open && (
        <span className="block mt-1 text-[11px] leading-snug font-normal text-pb-text2 dark:text-gray-400 whitespace-pre-line">
          {detail}
        </span>
      )}
    </Wrap>
  );
}
