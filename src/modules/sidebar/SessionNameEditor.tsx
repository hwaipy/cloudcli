import { useEffect, useRef } from 'react';

type SessionNameEditorProps = {
  value: string;
  onChange: (value: string) => void;
  onSave: () => void;
  onCancel: () => void;
};

/** Used by sidebar session rows to edit the title in its original position. */
export default function SessionNameEditor({ value, onChange, onSave, onCancel }: SessionNameEditorProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const finished = useRef(false);
  useEffect(() => {
    // Focus after the mobile menu has restored focus to its previous trigger.
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  const finish = (save: boolean) => {
    if (finished.current) return;
    finished.current = true;
    if (save) onSave();
    else onCancel();
  };
  return <input ref={inputRef} aria-label="重命名" value={value}
    className="-mx-2 min-w-0 flex-1 rounded-sm border-0 bg-transparent px-2 py-0.5 text-sm font-normal text-foreground outline-none ring-1 ring-primary/40 focus:ring-primary"
    autoComplete="off" enterKeyHint="done"
    onChange={event => onChange(event.target.value)}
    onClick={event => event.stopPropagation()}
    onBlur={() => finish(true)}
    onKeyDown={event => {
      event.stopPropagation();
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter' || event.key === 'Escape') {
        event.preventDefault();
        finish(event.key === 'Enter');
      }
    }} />;
}
