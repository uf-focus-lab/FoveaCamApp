import { describe,expect,it } from 'vitest';
import { readLinearGrid } from '@orchestrator/chip-grid-reader';
import { createRingKernel } from '@orchestrator/ring-kernel';
import { makeMat } from '@lib/mat';
import { snapshotDecoderArtifacts } from '@lib/decoder-export';

/** Actual camera-space truth: ten rows top-to-bottom, twelve columns left-to-
 * right. Horizontal and vertical optical strokes carry the SAME asymmetric
 * image, not a test-side rotation or sorting of decoder results. */
function fixture(vertical:boolean,flipX:boolean,flipY:boolean){
 const width=300,height=260,margin=30,spacing=20,pitch=18;
 const base=Array.from({length:10},(_,r)=>Array.from({length:12},(_,c)=>{
   if(r===0||r===9||c===0||c===11)return 1;
   let z=Math.imul(r+31,1597334677)^Math.imul(c+47,3812015801);z^=z>>>16;z=Math.imul(z,2246822507);return (z>>>24)&1;
 }));
 const truth=base.map((_,r)=>base[flipY?9-r:r].map((_,c)=>base[flipY?9-r:r][flipX?11-c:c]));
 const data=new Uint8Array(width*height);
 for(let y=0;y<height;y++)for(let x=0;x<width;x++){
   const along=vertical?y:x,across=vertical?x:y;
   const trace=Math.round((across-margin)/spacing),chip=Math.floor((along-margin)/pitch);
   const r=vertical?chip:trace,c=vertical?trace:chip;
   if(r<0||r>=10||c<0||c>=12)continue;
   data[y*width+x]=Math.round(225*truth[r][c]*Math.exp(-((across-margin-trace*spacing)**2)/2));
 }
 return {image:{data,width,height,channels:1},truth};
}
describe('camera-coordinate chip matrix',()=>{
 it.each([false,true].flatMap(vertical=>[false,true].flatMap(flipX=>[false,true].map(flipY=>({vertical,flipX,flipY})))))(
 'matches asymmetric camera rows/columns without sorting for %j',({vertical,flipX,flipY})=>{
   const {image,truth}=fixture(vertical,flipX,flipY),grid=readLinearGrid(image);
   expect(grid.aligned).toBe(true);
   expect(grid.geometry?.matrixOrientation).toBe('camera');
   let best=0;
   for(let ro=0;ro<=grid.rows.length-10;ro++)for(let co=0;co<=grid.rows[0].confidences.length-12;co++){
     let correct=0;
     for(let r=0;r<10;r++)for(let c=0;c<12;c++)correct+=grid.rows[ro+r].valid?.[co+c]!==false&&Number(grid.rows[ro+r].confidences[co+c]>.5)===truth[r][c]?1:0;
     best=Math.max(best,correct);
   }
   expect(best).toBe(120);
   // Image-coordinate order is direct, including any display-pipe pixel flips:
   // no sign or order correction is allowed in these assertions.
   const ys=grid.rows.map(r=>r.path!.reduce((n,p)=>n+p.y,0)/r.path!.length);
   expect(ys.every((y,i)=>i===0||y>ys[i-1])).toBe(true);
   expect(grid.rows.every(r=>r.path![0].x<r.path!.at(-1)!.x)).toBe(true);
   const artifacts=snapshotDecoderArtifacts({L:{ok:false,circle:null,grid}});
   const exported=JSON.parse(artifacts[1].content);
   expect(exported.matrix).toEqual(grid.rows.map(r=>r.confidences.map((v,c)=>r.valid?.[c]===false?null:v)));
   expect(exported.readout.grid.geometry.matrixOrientation).toBe('camera');
   expect(grid.rows.every(row=>row.valid!.every((v,c)=>v===(row.visibleFractions![c]>.5)))).toBe(true);
   expect(exported.readout.grid.rows.map((r:any)=>r.visibleFractions)).toEqual(grid.rows.map(r=>r.visibleFractions));
   expect(exported.readout.grid.traceRows.length).toBe(grid.traceRows!.length);
 });
});


it('pins linear representation through shared→unsupported→shared evidence and never retains geometry across a new profile/source',async()=>{
 const {image}=fixture(false,false,false);
 const unsupported={...image,data:Uint8Array.from(image.data,(v,i)=>Math.floor(i/image.width)<60?v:0)};
 const kernel=createRingKernel({enabled:true,roles:{L:{enabled:true,scanMode:'triangle',profileRevision:5}}});
 const outputs=[];
 for(const [i,input] of [image,unsupported,image].entries()){
   const result=await kernel.process({L:{mat:makeMat(input.data,[input.height,input.width],1),seq:i+1}});
   const readout=result!.values.L as import('@lib/ring-code').RingReadout;
   expect(readout.grid!.geometry!.matrixOrientation).toBe('camera');
   expect(readout.source!.seq).toBe(i+1);
   outputs.push(readout);
 }
 expect(outputs[0].grid!.rows.length).toBeGreaterThan(0);
 expect(outputs[1].grid!.rows).toEqual([]);
 expect(outputs[1].grid!.status).toBe('unresolved');
 expect(outputs[1].grid!.geometry!.axis).toBeUndefined();
 expect(outputs[1].grid!.traceRows).toBeUndefined();
 expect(snapshotDecoderArtifacts({L:outputs[1]})).toEqual([]);
 expect(outputs[2].grid!.rows.length).toBeGreaterThan(0);
 expect(outputs[2].grid!.rows.map(r=>r.confidences)).toEqual(outputs[0].grid!.rows.map(r=>r.confidences));
 kernel.setParams({roles:{L:{enabled:true,scanMode:'sawtooth',profileRevision:6}}});
 const changed=await kernel.process({L:{mat:makeMat(new Uint8Array(80*60),[60,80],1),seq:4}});
 const current=changed!.values.L as import('@lib/ring-code').RingReadout;
 expect(current.source).toMatchObject({seq:4,profileRevision:6,scanMode:'sawtooth',width:80,height:60});
 expect(current.grid!.rows).toEqual([]);
 expect(current.grid!.geometry).toMatchObject({matrixOrientation:'camera',width:80,height:60});
 expect(current.grid!.geometry!.axis).toBeUndefined();
 kernel.dispose();
});
