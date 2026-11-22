import { useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import type { SessionHistoryProgress } from '@/shared/types';

/** ChatMessagesPane centers this indicator while the transcript is unavailable. */
export function SessionHistoryLoading({ progress }: { progress?: SessionHistoryProgress }) {
  const { t } = useTranslation('chat');
  const spinnerRef=useRef<SVGGElement>(null);
  // Navigation and history overlays share the document's animation clock, so
  // replacing an overlay cannot visibly restart the spinner at twelve o'clock.
  useLayoutEffect(()=>{for(const animation of spinnerRef.current?.getAnimations?.() ?? [])animation.startTime=0;},[]);
  const label = t(`historyLoad.${progress?.stage ?? 'reading'}`, {
    defaultValue: t('session.loading.sessionMessages'),
  });
  const circumference = 2 * Math.PI * 18;

  return (
    <div role="progressbar" aria-label={label}
      className="flex h-12 w-12 items-center justify-center text-primary/75">
      <svg aria-hidden viewBox="0 0 48 48" className="h-12 w-12 -rotate-90">
        <circle cx="24" cy="24" r="18" fill="none" stroke="currentColor" strokeWidth="3" className="opacity-15" />
        {/* Never toggle this animation: its phase survives every progress update. */}
        <g ref={spinnerRef} className="animate-spin" style={{ transformOrigin: '24px 24px' }}>
          <circle cx="24" cy="24" r="18" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round"
            strokeDasharray={circumference} strokeDashoffset={circumference * 0.75} className="opacity-50" />
        </g>
      </svg>
    </div>
  );
}
