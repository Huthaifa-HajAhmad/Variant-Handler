import { useCallback, useRef, useState } from 'react';

/** Messages a user can act on (build mismatch, suggestions) stay up longer. */
const ACTIONABLE_ALERT_MS = 30_000;
const DEFAULT_ALERT_MS = 3_000;
/** Matches the banner's fade-out animation, so the text clears after it fades. */
const FADE_OUT_MS = 300;

/** The side panel's notice banner: shows a message, then fades it out. */
export function useAlert() {
  const [alertMsg, setAlertMsg] = useState('');
  const [alertVisible, setAlertVisible] = useState(false);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const fadeOut = useCallback(() => {
    setAlertVisible(false);
    if (clearTimerRef.current) clearTimeout(clearTimerRef.current);
    clearTimerRef.current = setTimeout(() => setAlertMsg(''), FADE_OUT_MS);
  }, []);

  const triggerAlert = useCallback(
    (msg: string, durationMs?: number) => {
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
      if (clearTimerRef.current) clearTimeout(clearTimerRef.current);
      setAlertMsg(msg);
      setAlertVisible(true);
      const isActionable = msg.includes('mismatch') || msg.includes('Did you mean:');
      hideTimerRef.current = setTimeout(fadeOut, durationMs ?? (isActionable ? ACTIONABLE_ALERT_MS : DEFAULT_ALERT_MS));
    },
    [fadeOut],
  );

  return { alertMsg, alertVisible, triggerAlert, clearAlertMessage: fadeOut };
}
