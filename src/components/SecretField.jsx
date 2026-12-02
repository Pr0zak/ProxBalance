import { Lock } from './Icons.jsx';
import TextField from './TextField.jsx';
import { INPUT_FIELD, BTN_SECONDARY, TAP_TARGET, statusBadge } from '../utils/designTokens.js';

const { useState, useEffect, useRef } = React;

/** What the server sends instead of a stored secret (proxbalance/secret_fields.py). */
export const SECRET_MASK = '***';
const BTN = `${TAP_TARGET} ${BTN_SECONDARY} !px-3 !py-1.5 !gap-1.5 text-xs`;

/**
 * A field for a credential the server never sends back.
 *
 * A stored secret arrives as '***'. Showing that in a password box looks like
 * a short value and invites typing after it, which would save "***abc" as the
 * new secret. Instead a saved secret shows "Saved · hidden" with Replace;
 * Replace opens an empty box, and leaving it empty (or Cancel) keeps the
 * saved one by sending '***' back, which the server keeps as is.
 *
 * Give `onCommit` (called on blur or Enter, like TextField) or `onChange`
 * (called on every keystroke, for fields that stage edits).
 */
export default function SecretField({ value, onCommit, onChange, id, placeholder, type = 'password', className = INPUT_FIELD, label }) {
  const v = value ?? '';
  const isMasked = v === SECRET_MASK;
  // Remember that a secret is stored, even while a replacement is being typed.
  const stored = useRef(isMasked);
  if (isMasked) stored.current = true;
  const [replacing, setReplacing] = useState(false);
  // Back to the mask from outside (saved, discarded): close the box. Not when
  // the user just emptied it, which also sends the mask.
  const emptied = useRef(false);
  useEffect(() => {
    if (isMasked && !emptied.current) setReplacing(false);
    emptied.current = false;
  }, [isMasked]);
  const send = (next) => { if (next === v) return; if (onChange) onChange(next); else if (onCommit) onCommit(next); };

  if (isMasked && !replacing) {
    return (
      <div className="flex items-center gap-2 flex-wrap min-h-[38px]">
        <span className={statusBadge('green')}><Lock size={12} /> Saved · hidden</span>
        <button type="button" onClick={() => setReplacing(true)} className={BTN}
          aria-label={label ? `Replace ${label}` : 'Replace'}>Replace</button>
      </div>
    );
  }
  // Emptying the box while a secret is stored means "keep it".
  const keepIfEmpty = (next) => {
    if (next === '' && stored.current) { emptied.current = v !== SECRET_MASK; return SECRET_MASK; }
    return next;
  };
  const shown = isMasked ? '' : v;
  return (
    <div className="flex items-center gap-2">
      {onChange ? (
        <input id={id} type={type} value={shown} autoFocus={replacing} autoComplete="new-password"
          aria-label={label} placeholder={placeholder} className={`${className} flex-1 min-w-0`}
          onChange={(e) => send(keepIfEmpty(e.target.value))} />
      ) : (
        <TextField id={id} type={type} value={shown} autoFocus={replacing} autoComplete="new-password"
          aria-label={label} placeholder={placeholder} className={`${className} flex-1 min-w-0`}
          onCommit={(next) => send(keepIfEmpty(next))} />
      )}
      {stored.current && (
        <button type="button" className={BTN} title="Keep the saved secret"
          onClick={() => { emptied.current = false; send(SECRET_MASK); setReplacing(false); }}>Cancel</button>
      )}
    </div>
  );
}
