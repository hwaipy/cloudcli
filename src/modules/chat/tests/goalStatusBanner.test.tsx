import {render,screen,waitFor,fireEvent,act} from '@testing-library/react';
import {afterEach,expect,test,vi} from 'vitest';

import {GoalStatusBanner} from '@/modules/chat/GoalStatusBanner';
import {api} from '@/shared/api';
import {ContextMenuProvider} from '@/shared/ui';
afterEach(()=>vi.restoreAllMocks());
test('blocked goal displays an explicit persistent state and exposes the latest explanation',async()=>{
 vi.spyOn(api.continuousTask,'get').mockResolvedValue(new Response(JSON.stringify({data:{goal:{status:'blocked',objective:'Complete the batch'},busy:false}})));
 render(<GoalStatusBanner sessionId="blocked-fixture" enabled running={false} latestReply="Reader requires approval"/>);
 await waitFor(()=>expect(screen.getByText('Goal · 需要处理')).toBeTruthy());
 fireEvent.click(screen.getByText('目标：Complete the batch'));
 expect(screen.getByText('最近助手回复：Reader requires approval')).toBeTruthy();expect(screen.getAllByText('Complete the batch')[0]).toBeTruthy();
});
test('active goal without a running turn is not falsely described as running',async()=>{
 vi.spyOn(api.continuousTask,'get').mockResolvedValue(new Response(JSON.stringify({data:{goal:{status:'active',objective:'Continue'},busy:false}})));
 render(<GoalStatusBanner sessionId="idle-fixture" enabled running={false} latestReply=""/>);
 await waitFor(()=>expect(screen.getByText('Goal · 等待继续')).toBeTruthy());
});

test('an initial Goal read failure does not imply a Goal exists',async()=>{
 const get=vi.spyOn(api.continuousTask,'get').mockResolvedValue(new Response(JSON.stringify({error:{message:'Backend unavailable'}}),{status:503}));
 const view=render(<GoalStatusBanner sessionId="unavailable-fixture" enabled running latestReply=""/>);
 await act(async()=>{});
 expect(get).toHaveBeenCalled();
 expect(view.container.textContent).toBe('');
});

for (const [status,busy,allowed,forbidden] of [
 ['active',true,'暂停','继续'],['active',false,'继续','尝试继续'],
 ['paused',false,'继续','暂停'],['blocked',false,'尝试继续','暂停'],
 ['budgetLimited',false,'刷新状态','继续'],['usageLimited',false,'尝试继续','暂停'],
] as const) test(`Goal FSM ${status} busy=${busy} exposes only valid controls`,async()=>{
 vi.spyOn(api.continuousTask,'get').mockImplementation(async()=>new Response(JSON.stringify({data:{goal:{status,objective:'Fixture'},busy}})));
 render(<GoalStatusBanner sessionId="fsm" enabled running={busy} latestReply=""/>);
 await waitFor(()=>expect(screen.getByRole('button',{name:allowed==='刷新状态'?'刷新 Goal 状态':allowed})).toBeTruthy());
 expect(screen.queryByRole('button',{name:forbidden})).toBeNull();
});
test('pause calls the native control once and keeps current-turn semantics visible',async()=>{
 let status='active';
 vi.spyOn(api.continuousTask,'get').mockImplementation(async()=>new Response(JSON.stringify({data:{goal:{status,objective:'Fixture'},busy:true}})));
 const action=vi.spyOn(api.continuousTask,'action').mockImplementation(async()=>{status='paused';return new Response(JSON.stringify({data:{goal:{status,objective:'Fixture'},busy:true}}));});
 render(<GoalStatusBanner sessionId="pause" enabled running latestReply=""/>);
 fireEvent.click(await screen.findByRole('button',{name:'暂停'}));
 await waitFor(()=>expect(screen.getByText('Goal · 暂停中（当前轮继续）')).toBeTruthy());
 expect(action).toHaveBeenCalledWith('pause','pause');
 expect(screen.queryByRole('button',{name:'继续'})).toBeNull();
});
test('failed resume preserves native state and requires refresh before further mutations',async()=>{
 vi.spyOn(api.continuousTask,'get').mockImplementation(async()=>new Response(JSON.stringify({data:{goal:{status:'paused',objective:'Fixture'},busy:false}})));
 vi.spyOn(api.continuousTask,'action').mockResolvedValue(new Response(JSON.stringify({error:{message:'Quota still unavailable'}}),{status:409}));
 render(<GoalStatusBanner sessionId="failure" enabled running={false} latestReply=""/>);
 fireEvent.click(await screen.findByRole('button',{name:'继续'}));
 await waitFor(()=>expect(screen.getByRole('alert').textContent).toContain('Quota still unavailable'));
 expect(screen.getByRole('button',{name:'继续'}).hasAttribute('disabled')).toBe(true);
 expect(screen.getByText('Goal · 已暂停')).toBeTruthy();
});

test('resume stays pending until native confirmation and cannot be clicked twice',async()=>{
 vi.spyOn(api.continuousTask,'get').mockImplementation(async()=>new Response(JSON.stringify({data:{goal:{status:'paused',objective:'Fixture'},busy:false}})));
 let release!:()=>void;
 const barrier=new Promise<void>(resolve=>{release=resolve;});
 const action=vi.spyOn(api.continuousTask,'action').mockImplementation(async()=>{await barrier;return new Response(JSON.stringify({data:{accepted:true}}));});
 render(<GoalStatusBanner sessionId="pending" enabled running={false} latestReply=""/>);
 const button=await screen.findByRole('button',{name:'继续'});
 fireEvent.click(button);fireEvent.click(button);
 expect(action).toHaveBeenCalledTimes(1);
 expect(screen.getByText('Goal · 继续中…')).toBeTruthy();
 expect(button.hasAttribute('disabled')).toBe(true);
 release();
 await waitFor(()=>expect(screen.getByText('Goal · 已暂停')).toBeTruthy());
});

test('archived read-only sessions cannot mutate their Goal',async()=>{
 vi.spyOn(api.continuousTask,'get').mockImplementation(async()=>new Response(JSON.stringify({data:{goal:{status:'paused',objective:'Fixture'},busy:false}})));
 render(<GoalStatusBanner sessionId="readonly" enabled running={false} latestReply="" readOnly/>);
 const button=await screen.findByRole('button',{name:'继续'});
 expect(button.hasAttribute('disabled')).toBe(true);
 expect(screen.getByRole('button',{name:'清除目标'}).hasAttribute('disabled')).toBe(true);
});

test('an active Goal with an interrupted last turn stays visible and can be resumed',async()=>{
 vi.spyOn(api.continuousTask,'get').mockImplementation(async()=>new Response(JSON.stringify({data:{goal:{status:'active',objective:'Unfinished batch'},busy:false}})));
 render(<GoalStatusBanner sessionId="interrupted" enabled running={false} interrupted latestReply=""/>);
 await screen.findByText('Goal · 已中断');
 expect(screen.getByRole('button',{name:'继续'}).hasAttribute('disabled')).toBe(false);
 expect(screen.getByText(/最近一轮被中断，目标仍保留/)).toBeTruthy();
});
test('a historical interruption cannot override a currently running Goal',async()=>{
 vi.spyOn(api.continuousTask,'get').mockImplementation(async()=>new Response(JSON.stringify({data:{goal:{status:'active',objective:'Batch'},busy:true}})));
 render(<GoalStatusBanner sessionId="resumed" enabled running interrupted latestReply=""/>);
 await screen.findByText('Goal · 运行中');
 expect(screen.queryByText('Goal · 已中断')).toBeNull();
});

test('a slow Goal query stays invisible until a Goal is confirmed',async()=>{
 let finish!:(value:Response)=>void;
 vi.spyOn(api.continuousTask,'get').mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));
 render(<GoalStatusBanner sessionId="slow" enabled running={false} latestReply=""/>);
 expect(screen.queryByRole('status')).toBeNull();
 finish(new Response(JSON.stringify({data:{goal:{status:'active',objective:'Batch'},busy:false}})));
 await screen.findByText('Goal · 等待继续');
 expect(screen.getByRole('button',{name:'继续'})).toBeTruthy();
});

test('a confirmed absent Goal does not display a card',async()=>{
 const get=vi.spyOn(api.continuousTask,'get').mockResolvedValue(new Response(JSON.stringify({data:{goal:null,busy:false}})));
 const view=render(<GoalStatusBanner sessionId="no-goal" enabled running={false} latestReply=""/>);
 await act(async()=>{});
 expect(get).toHaveBeenCalled();expect(view.container.textContent).toBe('');
});

test('confirmed Active metadata paints a Goal while the detailed native request remains pending',async()=>{
 const {updateObservedGoalMetadata}=await import('@/modules/chat/hooks/useObservedGoalStatus');
 updateObservedGoalMetadata('meta-confirmed',{state:'paused',checkedAt:Date.now(),stale:false});
 vi.spyOn(api.continuousTask,'get').mockImplementation(()=>new Promise(()=>{}));
 render(<GoalStatusBanner sessionId="meta-confirmed" enabled running={false} latestReply=""/>);
 expect(screen.getByText('Goal · 已暂停')).toBeTruthy();
 expect(screen.getByRole('button',{name:'继续'})).toBeTruthy();
});

test('unknown Active metadata does not fabricate a Goal or wait for native status',async()=>{
 const {updateObservedGoalMetadata}=await import('@/modules/chat/hooks/useObservedGoalStatus');
 updateObservedGoalMetadata('meta-unknown',{state:'unknown',checkedAt:null,stale:true});
 vi.spyOn(api.continuousTask,'get').mockImplementation(()=>new Promise(()=>{}));
 const view=render(<GoalStatusBanner sessionId="meta-unknown" enabled running={false} latestReply=""/>);
 expect(view.container.textContent).toBe('');
});

 test('completed Goals disappear without clearing native history or preventing ordinary chat',async()=>{
 const get=vi.spyOn(api.continuousTask,'get').mockResolvedValue(new Response(JSON.stringify({data:{goal:{status:'complete',objective:'Finished'},busy:false}})));
 const action=vi.spyOn(api.continuousTask,'action');
 const view=render(<GoalStatusBanner sessionId="complete-fixture" enabled running={false} latestReply="Goal completed"/>);
 await act(async()=>{});expect(get).toHaveBeenCalled();expect(view.container.textContent).toBe('');expect(action).not.toHaveBeenCalled();
 });

async function openGoalEditor(status='paused',busy=false) {
 vi.spyOn(api.continuousTask,'get').mockImplementation(async()=>new Response(JSON.stringify({data:{goal:{status,objective:'Original objective'},busy}})));
 const view=render(<ContextMenuProvider><GoalStatusBanner sessionId="editor-fixture" enabled running={busy} latestReply=""/></ContextMenuProvider>);
 await screen.findByText(`Goal · ${busy?'运行中':'已暂停'}`);
 fireEvent.click(screen.getByRole('button',{name:'更多 Goal 操作'}));
 fireEvent.click(await screen.findByText('编辑目标'));
 return view;
}
test('opening and canceling Goal editing preserves the original objective and running state',async()=>{
 const update=vi.spyOn(api.continuousTask,'update');const control=vi.spyOn(api.continuousTask,'action');
 await openGoalEditor('active',true);
 expect((screen.getByRole('textbox',{name:'目标与验收标准'}) as HTMLTextAreaElement).value).toBe('Original objective');
 fireEvent.change(screen.getByRole('textbox'),{target:{value:'Unsaved'}});fireEvent.click(screen.getByRole('button',{name:'取消'}));
 expect(screen.queryByRole('dialog')).toBeNull();expect(update).not.toHaveBeenCalled();expect(control).not.toHaveBeenCalled();
 expect(screen.getByText('Goal · 运行中')).toBeTruthy();
});
test('Goal save-and-resume is serialized and remains pending until the confirmed objective returns',async()=>{
 let finish!:(value:Response)=>void;const update=vi.spyOn(api.continuousTask,'update').mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));
 await openGoalEditor();fireEvent.change(screen.getByRole('textbox'),{target:{value:'New objective'}});
 fireEvent.click(screen.getByRole('button',{name:'保存并继续'}));fireEvent.click(screen.getByRole('button',{name:'保存并继续'}));
 expect(update).toHaveBeenCalledExactlyOnceWith('editor-fixture',{objective:'New objective',expectedObjective:'Original objective',resume:true});
 expect(screen.getByRole('button',{name:'保存'}).hasAttribute('disabled')).toBe(true);
 await act(async()=>finish(new Response(JSON.stringify({data:{goal:{objective:'New objective',status:'active'},busy:true}}))));
 await waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull());
});
test('Goal save errors retain the draft; resume failures distinguish a saved goal from execution',async()=>{
 vi.spyOn(api.continuousTask,'update').mockResolvedValueOnce(new Response(JSON.stringify({error:{message:'Conflict'}}),{status:409}))
 .mockResolvedValueOnce(new Response(JSON.stringify({data:{goal:{objective:'New objective',status:'paused'},busy:false,resumeError:'目标已保存，但未能继续：运行中'}})));
 await openGoalEditor();fireEvent.change(screen.getByRole('textbox'),{target:{value:'New objective'}});
 fireEvent.click(screen.getByRole('button',{name:'保存'}));await screen.findByText('Conflict');
 expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('New objective');
 fireEvent.click(screen.getByRole('button',{name:'保存并继续'}));await screen.findByText('目标已保存，但未能继续：运行中');
 expect(screen.getByRole('dialog')).toBeTruthy();
});
