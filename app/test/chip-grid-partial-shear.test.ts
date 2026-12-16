import { expect, it } from 'vitest';
import { gunzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { readLinearGrid } from '@orchestrator/chip-grid-reader';
import { chipCellHasConfidence, prepareObservedChipCells, type ChipGridReadout } from '@lib/chip-grid';
import { chipGridSourceCellFootprint, clipChipGridFootprint, polygonArea } from '@lib/chip-grid-geometry';

function finderAgreement(result:ChipGridReadout){
 let best=0;
 for(const offsets of [[[0,0],[0,14],[14,0]],[[0,0],[14,0],[14,14]],[[0,14],[14,0],[14,14]],[[0,0],[0,14],[14,14]]])for(let r=0;r<=result.rows.length-21;r++)for(let c=0;c<=result.rows[0].confidences.length-21;c++){
  let correct=0;
  for(const [ro,co] of offsets)for(let y=0;y<7;y++)for(let x=0;x<7;x++){
   const white=!(x===0||x===6||y===0||y===6||(x>=2&&x<=4&&y>=2&&y<=4));
   correct+=result.rows[r+ro+y].valid?.[c+co+x]!==false&&(result.rows[r+ro+y].confidences[c+co+x]>.5)===white?1:0;
  }
  best=Math.max(best,correct);
 }
 return best;
}
it.each(['2359-left','2359-right','0003-left','0003-right'])('retains current intentionally sheared/clipped capture %s on its optical lattice',(name)=>{
 const eye=name.endsWith('left')?'left':'right';
 const data=gunzipSync(readFileSync(new URL(`./fixtures/chip-grid/${name}.gray.gz`,import.meta.url)));
 const start=performance.now(),result=readLinearGrid({data,width:1440,height:1080,channels:1});
 const traces=result.traceRows??result.rows,pitches=traces.flatMap(r=>r.pitches).sort((a,b)=>a-b);
 console.info(name,Math.round(performance.now()-start),result.rows.length,result.rows[0]?.confidences.length,pitches[Math.floor(pitches.length/2)],finderAgreement(result));
 expect(result.aligned).toBe(true);
 // Invisible padding never expands the displayed matrix. Minority tiles still
 // count as intersections and remain available at each retained outer edge.
 expect(result.rows[0].visibleFractions!.some(v=>v>0)).toBe(true);
 expect(result.rows.at(-1)!.visibleFractions!.some(v=>v>0)).toBe(true);
 expect(result.rows.some(row=>row.visibleFractions![0]>0)).toBe(true);
 expect(result.rows.some(row=>row.visibleFractions!.at(-1)!>0)).toBe(true);
 // Finder labels validate only these photographs; production accepts arbitrary grids.
 expect(finderAgreement(result)).toBe(147);
 expect(traces.some(row=>row.visibleFractions?.some(v=>v>0&&v<=.5))).toBe(true);
 expect(traces.some(row=>row.visibleFractions?.some((v,c)=>v>.5&&v<1&&row.valid?.[c]))).toBe(true);
 expect(traces.every(row=>row.valid!.every((valid,c)=>valid===(row.visibleFractions![c]>.5)))).toBe(true);
 // The photographed rows are almost horizontal even when LED ridges are tilted.
 const a=traces[Math.floor(traces.length*.25)],b=traces[Math.floor(traces.length*.75)],c=Math.floor(a.confidences.length/2);
 const at=(r:typeof a)=>{const u=r.sampling!.boundaries[c],i=Math.floor(u),f=u-i,p=r.path![i],q=r.path![i+1];return {x:p.x+(q.x-p.x)*f,y:p.y+(q.y-p.y)*f};};
 const p=at(a),q=at(b);
 expect(Math.abs((p.y-q.y)/(p.x-q.x))).toBeLessThan(.04);
 if(eye==='left')expect(pitches[Math.floor(pitches.length/2)]).toBeGreaterThan(30);
});
it('fits amplitudes exclusively from observed samples without converting missing camera data to black',()=>{
 const profile=Float64Array.from({length:50},(_,i)=>i<20||i>=40?0:1),observed=Uint8Array.from({length:50},(_,i)=>i>=22&&i<47?1:0);
 const row=prepareObservedChipCells(profile.length,[-10,0,20,40,60],.5,observed)!(profile);
 expect(row).not.toBeNull();expect(row.confidences[2]).toBeGreaterThan(.98);expect(row.confidences[3]).toBeLessThan(.02);
 // Changing entirely unobserved values cannot influence the fit.
 const poisoned=profile.map((v,i)=>observed[i]?v:1-v);
 expect(prepareObservedChipCells(poisoned.length,[-10,0,20,40,60],.5,observed)!(poisoned).confidences).toEqual(row.confidences);
});
it.each([.49,.5,.51])('keeps partial tile geometry at %s camera coverage with a strict majority threshold',(fraction)=>{
 const grid:ChipGridReadout={status:'ambiguous',quality:1,geometry:{kind:'linear',width:10,height:10,axis:{x:1,y:0},transverseSpacing:10,domain:'camera-intersections'},rows:[]};
 const row={confidences:[1],pitches:[10],minChipPx:10,quality:1,sampling:{boundaries:[-10*(1-fraction),10*fraction],sigma:.5},path:Array.from({length:11},(_,x)=>({x,y:5}))};
 grid.rows=[row];
 const polygon=chipGridSourceCellFootprint(grid,grid.rows,0,0,false)!;
 const coverage=polygonArea(clipChipGridFootprint(polygon,10,10))/polygonArea(polygon);
 expect(coverage).toBeCloseTo(fraction,10);expect(chipCellHasConfidence(coverage,new Uint8Array(11).fill(1),...row.sampling.boundaries as [number,number])).toBe(fraction>.5);
 expect(chipCellHasConfidence(coverage,new Uint8Array(11),...row.sampling.boundaries as [number,number])).toBe(false);
});

it.each([0,-.28])('preserves one global cell index across arbitrary binary payloads with transverse phase slope %s',(slope)=>{
 const width=550,height=420,rows=20,columns=36,pitch=10,spacing=18,margin=90;
 let state=0x162b3a4;
 const truth=Array.from({length:rows},()=>Array.from({length:columns},(_,c)=>{state^=state<<13;state^=state>>>17;state^=state<<5;return c===0||c===columns-1?1:(state>>>0)&1;}));
 const data=new Uint8Array(width*height);
 for(let y=0;y<height;y++)for(let x=0;x<width;x++){
  const row=Math.round((y-30)/spacing),offset=row*spacing,center=30+offset,col=Math.floor((x-margin-slope*offset)/pitch);
  if(row>=0&&row<rows&&col>=0&&col<columns)data[y*width+x]=Math.round(225*truth[row][col]*Math.exp(-((y-center)**2)/2));
 }
 const result=readLinearGrid({data,width,height,channels:1});
 expect(result.aligned).toBe(true);
 let best=0;
 for(let ro=0;ro<=result.rows.length-rows;ro++)for(let co=0;co<=result.rows[0].confidences.length-columns;co++){
  let correct=0;for(let r=0;r<rows;r++)for(let c=0;c<columns;c++)correct+=(result.rows[r+ro].confidences[c+co]>.5?1:0)===truth[r][c]?1:0;
  best=Math.max(best,correct/(rows*columns));
 }
 expect(best).toBeGreaterThan(.99);
 // The sheared case crosses almost ten cell pitches across the full strip;
 // independent per-row modulo-pitch phase choices cannot satisfy this check.
});
