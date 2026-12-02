import { INPUT_FIELD } from '../utils/designTokens.js';

const { useState, useEffect, useRef } = React;

/**
 * Number input that uses local state during editing. A valid number inside
 * the field's min and max is passed on as it is typed (so the page's "Save
 * changes" bar appears at once); on blur or Enter the number is clamped to
 * min/max and passed on. Prevents the snap-back issue where parseInt("") = NaN
 * resets the value before the user can type a new number.
 *
 * Every caller stages the value (nothing is sent to the server until Save),
 * so passing on partial numbers like "1" on the way to "15" is safe.
 *
 * Props:
 *   value     – controlled numeric value from parent
 *   onCommit  – called with the parsed number (only if valid)
 *   isFloat   – use parseFloat instead of parseInt (default false)
 *   ...rest   – passed through to <input> (min, max, step, className, etc.)
 */
export default function NumberField({ value, onCommit, isFloat, className = INPUT_FIELD, ...props }) {
  const [localVal, setLocalVal] = useState(String(value ?? ''));
  const committedRef = useRef(value);

  useEffect(() => {
    if (value !== committedRef.current) {
      committedRef.current = value;
      setLocalVal(String(value ?? ''));
    }
  }, [value]);

  const parse = (s) => (isFloat ? parseFloat(s) : parseInt(s, 10));
  const lo = parseFloat(props.min), hi = parseFloat(props.max);
  const inRange = (n) => (isNaN(lo) || n >= lo) && (isNaN(hi) || n <= hi);
  const finish = () => {
    let parsed = parse(localVal);
    if (!isNaN(parsed)) {
      // Keep the number inside the field's own min and max.
      if (!isNaN(lo)) parsed = Math.max(lo, parsed);
      if (!isNaN(hi)) parsed = Math.min(hi, parsed);
      setLocalVal(String(parsed));
      // Only commit real changes — tabbing through a field shouldn't save.
      if (parsed !== value) {
        committedRef.current = parsed;
        onCommit(parsed);
      }
    } else {
      setLocalVal(String(value ?? ''));
    }
  };

  return (
    <input
      {...props}
      type="number"
      value={localVal}
      onChange={(e) => {
        const s = e.target.value;
        setLocalVal(s);
        const n = parse(s);
        // Out of range waits for blur, which clamps it.
        if (!isNaN(n) && String(n) === s.trim() && inRange(n) && n !== value) {
          committedRef.current = n;
          onCommit(n);
        }
      }}
      onKeyDown={(e) => { if (e.key === 'Enter') finish(); props.onKeyDown?.(e); }}
      onBlur={finish}
      className={className}
    />
  );
}
