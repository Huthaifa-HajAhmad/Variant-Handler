import { useState } from 'react';

/**
 * Copies text to the clipboard and remembers which item was copied for 1.5 s,
 * so the matching button can show a "copied" tick.
 */
export function useCopyFeedback(triggerAlert: (msg: string) => void) {
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const handleCopyValue = async (text: string, id: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 1500);
    } catch {
      triggerAlert('Copy failed — clipboard access denied.');
    }
  };

  return { copiedId, handleCopyValue };
}
