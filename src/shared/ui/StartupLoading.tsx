import { useLayoutEffect, useRef } from 'react';

/** Auth and project-workspace share the same startup screen as the static HTML bootstrap. */
export function StartupLoading({ label }: { label: string }) {
  const spinner = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // Replacement screens share the document clock, preserving rotation phase.
    for (const animation of spinner.current?.getAnimations?.() ?? []) animation.startTime = 0;
  }, []);
  return <div data-startup-loading role="status" aria-label={label} className="startup-loading-screen">
    <div ref={spinner} className="startup-loading-spinner" aria-hidden="true" />
  </div>;
}
