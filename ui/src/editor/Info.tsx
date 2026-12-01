// The ⓘ on a key or a value: a disclosure that opens the schema's text under it. The text sits on
// its own line of the surrounding flex row (styles.css .f-info), so it can't overflow a phone.
import { useState } from "preact/hooks";

export function Info({ text, label }: { text?: string; label: string }) {
  const [open, setOpen] = useState(false);
  if (!text) return null;
  return (
    <>
      <button type="button" class="f-i" aria-expanded={open} aria-label={`About ${label}`} title={`About ${label}`} onClick={() => setOpen(!open)}>
        ⓘ
      </button>
      {open && (
        <p class="f-info" role="note">
          {text}
        </p>
      )}
    </>
  );
}
