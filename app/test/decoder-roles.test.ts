import { expect, it } from 'vitest';
import { createRingKernel } from '@orchestrator/ring-kernel';
import { makeMat } from '@lib/mat';
it('gates work and records the frame and applied profile separately for each eye',()=>{
  const kernel=createRingKernel({enabled:true,roles:{L:{enabled:false,scanMode:'ring'},R:{enabled:true,scanMode:'sawtooth',profileRevision:7,profile:{scan_amp:2}}}});
  const mat=makeMat(new Uint8Array(80*60),[60,80],1);
  const output=kernel.process({L:{mat,seq:10},R:{mat,seq:21,deviceTimestamp:300}}) as any;
  expect(output.values.L).toBeUndefined();
  expect(output.values.R.grid.status).toBe('unresolved');
  expect(output.values.R.source).toMatchObject({role:'R',seq:21,deviceTimestamp:300,scanMode:'sawtooth',profileRevision:7,profile:{scan_amp:2}});
  kernel.setParams({roles:{L:{enabled:true,scanMode:'ring'},R:{enabled:false,scanMode:'triangle'}}});
  const next=kernel.process({L:{mat,seq:11},R:{mat,seq:22}}) as any;
  expect(next.values.R).toBeUndefined();
  expect(next.values.L.source.scanMode).toBe('ring');
  expect(next.values.L.grid).toBeUndefined();
  kernel.dispose();
});
