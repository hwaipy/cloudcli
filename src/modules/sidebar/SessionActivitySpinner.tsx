import { useEffect, useRef } from 'react';
import { Loader2 } from 'lucide-react';

// One clock services every mounted row; CSS rotation otherwise keeps the compositor awake at display refresh rate.
const targets = new Set<SVGSVGElement>();
let timer: ReturnType<typeof setInterval> | undefined;
function stop() { if(timer)clearInterval(timer);timer=undefined; }
function update() {
  const angle = Math.floor(performance.now() / 100) % 12 * 30;
  for(const target of targets)target.style.transform=`rotate(${angle}deg)`;
}
function resume() {
  stop();
  if(document.visibilityState==='hidden'||window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)return;
  update();timer=setInterval(update,100);
}
/** Sidebar session rows and recent conversations retain a running indicator without continuous CSS compositing. */
export function SessionActivitySpinner({className='h-3 w-3',goal=false}:{className?:string;goal?:boolean}) {
  const ref=useRef<SVGSVGElement>(null);
  useEffect(()=>{
    const node=ref.current;if(!node)return;
    targets.add(node);
    if(targets.size===1){document.addEventListener('visibilitychange',resume);resume();}
    return()=>{targets.delete(node);if(!targets.size){stop();document.removeEventListener('visibilitychange',resume);}};
  },[]);
  // Pin the SVG viewport to its wrapper: sidebar button styles otherwise force
  // nested SVGs to 16px while this wrapper is only 12px, offsetting its center.
  // Keep the familiar spinner marker; explicitly disable its CSS animation in favor of the shared clock.
  return <span className={`relative inline-flex shrink-0 ${className}`}><Loader2 ref={ref} className={`${className} animate-spin`} style={{animation:'none',width:'100%',height:'100%',transformOrigin:'50% 50%',transformBox:'view-box'}} aria-hidden="true" data-goal={goal || undefined} />{goal && <span aria-hidden="true" data-goal-ring className="pointer-events-none absolute -inset-px rounded-full border border-current opacity-30" />}</span>;
}
