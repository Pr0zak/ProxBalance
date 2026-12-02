import { INPUT_FIELD } from '../utils/designTokens.js';

const { useState, useEffect, useRef } = React;

/**
 * Text input for fields that stage their value (the page's "Save changes"
 * bar sends it). It passes the text on as it is typed, and again on blur or
 * Enter. Don't give it an onCommit that saves to the server directly: that
 * would send a request per keystroke.
 *
 * Props:
 *   value    – controlled string value from parent
 *   onCommit – called with the new string when it differs from `value`
 *   ...rest  – passed through to <input> (type, placeholder, className, etc.)
 */
export default function TextField({ value, onCommit, className = INPUT_FIELD, type = 'text', ...props }) {
  const [localVal, setLocalVal] = useState(value ?? '');
  const committedRef = useRef(value ?? '');

  useEffect(() => {
    if ((value ?? '') !== committedRef.current) {
      committedRef.current = value ?? '';
      setLocalVal(value ?? '');
    }
  }, [value]);

  const commit = () => {
    if (localVal === committedRef.current) return;
    committedRef.current = localVal;
    onCommit(localVal);
  };

  return (
    <input
      {...props}
      type={type}
      value={localVal}
      // Passed on as typed (callers stage it; nothing is sent until Save), so
      // the page's "Save changes" bar appears at once.
      onChange={(e) => { setLocalVal(e.target.value); committedRef.current = e.target.value; onCommit(e.target.value); }}
      onBlur={commit}
      onKeyDown={(e) => { if (e.key === 'Enter') commit(); }}
      className={className}
    />
  );
}
