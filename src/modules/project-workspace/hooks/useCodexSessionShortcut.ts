import { useEffect, useLayoutEffect, useRef } from 'react';

import type { Project } from '@/shared/types';

/** Workspace reuses its ordinary new-session flow for desktop commands and focused browser shortcuts. */
export function useCodexSessionShortcut(projects:Project[],loading:boolean,onCreate:(project:Project)=>void) {
  const latest=useRef({projects,loading,onCreate});
  useLayoutEffect(()=>{latest.current={projects,loading,onCreate};},[projects,loading,onCreate]);
  // A key pressed before the initial catalog arrives must remain actionable after login/loading.
  const pending=useRef(false);
  const invoke=useRef(()=>{});
  useEffect(()=>{
    const bridge=(window as Window & {cloudcliDesktopCommands?:{consumePending:()=>Promise<boolean>;onNewCodexSession:(callback:()=>void)=>()=>void}}).cloudcliDesktopCommands;
    const focused=()=>document.visibilityState==='visible'&&document.hasFocus();
    const run=()=>{
      if(!focused()){pending.current=false;return;}
      const current=latest.current;
      if(current.loading){pending.current=true;return;}
      pending.current=false;
      const matches=current.projects.filter(project=>project.displayName?.trim().toLowerCase()==='codex');
      if(matches.length!==1){window.alert(matches.length?'存在多个 Codex 项目，请先明确目标后端。':'未找到 Codex 项目，请先创建或恢复该项目。');return;}
      current.onCreate(matches[0]);
    };
    invoke.current=run;let disposed=false;
    const off=bridge?.onNewCodexSession(run);
    if(bridge)void bridge.consumePending().then(value=>{if(value&&!disposed)run();}).catch(()=>{});
    const clearPending=()=>{if(!focused())pending.current=false;};
    const keydown=(event:KeyboardEvent)=>{if(!bridge&&focused()&&event.metaKey&&event.altKey&&!event.ctrlKey&&!event.shiftKey&&event.code==='KeyO'){event.preventDefault();if(!event.repeat)run();}};
    window.addEventListener('keydown',keydown);
    window.addEventListener('blur',clearPending);
    document.addEventListener('visibilitychange',clearPending);
    return()=>{disposed=true;off?.();window.removeEventListener('keydown',keydown);window.removeEventListener('blur',clearPending);document.removeEventListener('visibilitychange',clearPending);};
  },[]);
  useEffect(()=>{if(!loading&&pending.current)invoke.current();},[loading,projects]);
}
