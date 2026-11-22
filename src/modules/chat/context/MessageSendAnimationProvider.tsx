import type { ReactNode } from 'react';
import { useLayoutEffect } from 'react';

import { origins, ScopeContext } from "@/modules/chat/context/MessageSendAnimationContext";


/** Used by ChatMessagesPane to keep send effects within the currently viewed session. Adds no layout elements. */
export function MessageSendAnimationProvider({ scope, children }: { scope: string | null; children: ReactNode }) {
  useLayoutEffect(() => () => {
    // Leaving a session cancels sends still waiting for their visible row.
    for (let index = origins.length - 1; index >= 0; index -= 1) if (origins[index].scope === scope) origins.splice(index, 1);
  }, [scope]);
  return <ScopeContext.Provider value={scope}>{children}</ScopeContext.Provider>;
}
