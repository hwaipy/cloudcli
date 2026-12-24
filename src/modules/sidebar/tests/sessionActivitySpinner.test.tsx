import { render, cleanup, act } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { SessionActivitySpinner } from '@/modules/sidebar/SessionActivitySpinner';

afterEach(()=>{cleanup();vi.useRealTimers();vi.restoreAllMocks();});
it('shares one low-frequency timer across rows and stops after the last row is removed',()=>{
  vi.useFakeTimers();
  const first=render(<SessionActivitySpinner/>),second=render(<SessionActivitySpinner/>);
  expect(vi.getTimerCount()).toBe(1);
  const svg=first.container.querySelector('svg')!;
  expect(svg.style.animation).toBe('none');
  act(()=>vi.advanceTimersByTime(100));expect(svg.style.transform).toMatch(/^rotate\(/);
  first.unmount();expect(vi.getTimerCount()).toBe(1);
  second.unmount();expect(vi.getTimerCount()).toBe(0);
});
it('pauses the clock while the document is hidden and resumes on return',()=>{
  vi.useFakeTimers();let visibility='visible';
  vi.spyOn(document,'visibilityState','get').mockImplementation(()=>visibility as DocumentVisibilityState);
  render(<SessionActivitySpinner/>);expect(vi.getTimerCount()).toBe(1);
  visibility='hidden';act(()=>document.dispatchEvent(new Event('visibilitychange')));expect(vi.getTimerCount()).toBe(0);
  visibility='visible';act(()=>document.dispatchEvent(new Event('visibilitychange')));expect(vi.getTimerCount()).toBe(1);
});
it('keeps a static running indicator for reduced motion',()=>{
  vi.useFakeTimers();vi.spyOn(window,'matchMedia').mockReturnValue({matches:true} as MediaQueryList);
  const view=render(<SessionActivitySpinner/>);expect(view.container.querySelector('svg')).toBeTruthy();expect(vi.getTimerCount()).toBe(0);
});

it('marks confirmed Goal work with a static faint outer ring without adding a timer or changing size',()=>{
 vi.useFakeTimers();
 const view=render(<SessionActivitySpinner/>);
 expect(view.container.querySelector('[data-goal]')).toBeNull();
 view.rerender(<SessionActivitySpinner goal/>);
 const svg=view.container.querySelector('svg')!;
 expect(svg.classList.contains('h-3')).toBe(true);
 expect(view.container.querySelector('[data-goal-ring]')).toBeTruthy();
 expect(svg.querySelector('circle[cx="12"][cy="12"]')).toBeNull();
 expect(view.container.querySelector('[data-goal-ring]')?.classList.contains('animate-spin')).toBe(false);
 expect(vi.getTimerCount()).toBe(1);
 view.rerender(<SessionActivitySpinner/>);
 expect(view.container.querySelector('[data-goal]')).toBeNull();
});
