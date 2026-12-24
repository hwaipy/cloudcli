import {act,renderHook} from '@testing-library/react';
import {expect,test} from 'vitest';

import {useObservedGoalPresence,useObservedGoalStatus,updateObservedGoalMetadata} from '@/modules/chat/hooks/useObservedGoalStatus';

test('unknown polling keeps the confirmed Goal marker without pretending its current state is known',()=>{
 const view=renderHook(()=>({goal:useObservedGoalPresence('marker-fixture'),state:useObservedGoalStatus('marker-fixture')}));
 expect(view.result.current.goal).toBe(false);
 act(()=>updateObservedGoalMetadata('marker-fixture',{state:'active',checkedAt:1,stale:false}));
 expect(view.result.current.goal).toBe(true);
 act(()=>updateObservedGoalMetadata('marker-fixture',{state:'unknown',checkedAt:1,stale:true}));
 expect(view.result.current.goal).toBe(true);expect(view.result.current.state).toBe('');
 act(()=>updateObservedGoalMetadata('marker-fixture',{state:'none',checkedAt:2,stale:false}));
 expect(view.result.current.goal).toBe(false);
});
