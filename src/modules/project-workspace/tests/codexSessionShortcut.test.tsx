import { act, renderHook, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useCodexSessionShortcut } from '@/modules/project-workspace/hooks/useCodexSessionShortcut';
import type { Project } from '@/shared/types';
const project:Project={projectId:'codex',displayName:'Codex',fullPath:'/Codex'};
beforeEach(()=>{vi.spyOn(document,'hasFocus').mockReturnValue(true);});
afterEach(()=>{cleanup();Reflect.deleteProperty(window,'cloudcliDesktopCommands');vi.restoreAllMocks();});
it('focused browser shortcut opens the named project and ignores repeats',()=>{
 const create=vi.fn();renderHook(()=>useCodexSessionShortcut([project],false,create));
 const key=new KeyboardEvent('keydown',{code:'KeyO',metaKey:true,altKey:true,cancelable:true});act(()=>window.dispatchEvent(key));expect(key.defaultPrevented).toBe(true);expect(create).toHaveBeenCalledWith(project);
 act(()=>window.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyO',metaKey:true,altKey:true,repeat:true})));expect(create).toHaveBeenCalledTimes(1);
});
it('desktop command waits for catalog and does not double-handle DOM keys',async()=>{
 let callback=()=>{};const off=vi.fn(),create=vi.fn();Object.assign(window,{cloudcliDesktopCommands:{consumePending:async()=>true,onNewCodexSession:(cb:()=>void)=>{callback=cb;return off;}}});
 const view=renderHook(({loading})=>useCodexSessionShortcut(loading?[]:[project],loading,create),{initialProps:{loading:true}});
 await act(async()=>{});expect(create).not.toHaveBeenCalled();view.rerender({loading:false});expect(create).toHaveBeenCalledTimes(1);
 act(()=>window.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyO',metaKey:true,altKey:true})));expect(create).toHaveBeenCalledTimes(1);
 act(()=>callback());expect(create).toHaveBeenCalledTimes(2);view.unmount();expect(off).toHaveBeenCalled();
});
it('ambiguous projects are never silently sent to the wrong backend',()=>{
 const alert=vi.spyOn(window,'alert').mockImplementation(()=>{}),create=vi.fn();renderHook(()=>useCodexSessionShortcut([project,{...project,projectId:'other'}],false,create));
 act(()=>window.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyO',metaKey:true,altKey:true})));expect(create).not.toHaveBeenCalled();expect(alert).toHaveBeenCalled();
});

it('unfocused or hidden pages ignore the shortcut and clear queued loading intent',()=>{
 const create=vi.fn();const view=renderHook(({loading})=>useCodexSessionShortcut([project],loading,create),{initialProps:{loading:true}});
 act(()=>window.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyO',metaKey:true,altKey:true})));
 vi.mocked(document.hasFocus).mockReturnValue(false);act(()=>window.dispatchEvent(new Event('blur')));
 view.rerender({loading:false});expect(create).not.toHaveBeenCalled();
 const key=new KeyboardEvent('keydown',{code:'KeyO',metaKey:true,altKey:true,cancelable:true});act(()=>window.dispatchEvent(key));expect(key.defaultPrevented).toBe(false);
 vi.mocked(document.hasFocus).mockReturnValue(true);vi.spyOn(document,'visibilityState','get').mockReturnValue('hidden');
 act(()=>window.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyO',metaKey:true,altKey:true})));expect(create).not.toHaveBeenCalled();
});
