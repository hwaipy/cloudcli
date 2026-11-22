import { useLayoutEffect } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import { DeferredSessionView } from '@/modules/chat/transcript/DeferredSessionView';

afterEach(() => { cleanup();vi.useRealTimers();vi.unstubAllGlobals(); });
test('switch feedback commits before old session cleanup or target session rendering', async () => {
  vi.useFakeTimers();const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const unmount = vi.fn();const renderNext = vi.fn();const send = vi.fn();
  function Old() { useLayoutEffect(() => () => unmount(), []);return <input aria-label="Old composer" onKeyDown={send} />; }
  function Next() { renderNext();return <p>Next transcript</p>; }
  const view = render(<DeferredSessionView viewKey="old"><Old /></DeferredSessionView>);
  view.rerender(<DeferredSessionView viewKey="next"><Next /></DeferredSessionView>);
  expect(view.getByRole('progressbar')).toBeTruthy();expect(renderNext).not.toHaveBeenCalled();expect(unmount).not.toHaveBeenCalled();
  fireEvent.keyDown(view.getByLabelText('Old composer'), { key: 'Enter' });expect(send).not.toHaveBeenCalled();
  act(() => frames[0](0));expect(renderNext).not.toHaveBeenCalled();
  await act(async () => { vi.runOnlyPendingTimers(); });
  expect(view.getByText('Next transcript')).toBeTruthy();expect(view.queryByRole('progressbar')).toBeNull();expect(unmount).not.toHaveBeenCalled();
});
test('rapid navigation cancels obsolete session preparation', async () => {
  vi.useFakeTimers();const frames = new Map<number, FrameRequestCallback>();let next = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++next, callback); return next; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  const obsolete = vi.fn();function Obsolete() { obsolete();return <p>Wrong session</p>; }
  const view = render(<DeferredSessionView viewKey="a"><p>A</p></DeferredSessionView>);
  view.rerender(<DeferredSessionView viewKey="b"><Obsolete /></DeferredSessionView>);
  view.rerender(<DeferredSessionView viewKey="c"><p>C</p></DeferredSessionView>);
  await act(async () => { for (const callback of frames.values()) callback(0);vi.runOnlyPendingTimers(); });
  expect(obsolete).not.toHaveBeenCalled();expect(view.getByText('C')).toBeTruthy();
});

test('keeps two actual trees in memory and reuses their DOM when switching back',async()=>{
 vi.useFakeTimers();const frames:FrameRequestCallback[]=[];vi.stubGlobal('requestAnimationFrame',(callback:FrameRequestCallback)=>{frames.push(callback);return frames.length;});vi.stubGlobal('cancelAnimationFrame',vi.fn());
 const disposed=vi.fn();function View({name,isActive}:{name:string;isActive?:boolean}){useLayoutEffect(()=>()=>disposed(name),[name]);return <input aria-label={name} data-active={String(isActive)} defaultValue={name}/>;}
 const view=render(<DeferredSessionView viewKey="a"><View name="A"/></DeferredSessionView>);const original=view.getByLabelText('A');fireEvent.change(original,{target:{value:'unsent draft'}});
 view.rerender(<DeferredSessionView viewKey="b"><View name="B"/></DeferredSessionView>);await act(async()=>{frames.at(-1)!(0);vi.runOnlyPendingTimers();});
 expect(view.getByLabelText('A').getAttribute('data-active')).toBe('false');
 view.rerender(<DeferredSessionView viewKey="a"><View name="A"/></DeferredSessionView>);
 expect(view.getByLabelText('A')).toBe(original);expect((original as HTMLInputElement).value).toBe('unsent draft');expect(view.queryByRole('progressbar')).toBeNull();
 view.rerender(<DeferredSessionView viewKey="c"><View name="C"/></DeferredSessionView>);await act(async()=>{frames.at(-1)!(0);vi.runOnlyPendingTimers();});
 expect(view.queryByLabelText('B')).toBeNull();expect(disposed).toHaveBeenCalledWith('B');expect(view.getAllByRole('textbox',{hidden:true})).toHaveLength(2);
});
