import { expect,it } from 'vitest';
import { cameraOrientedGrid } from '@lib/chip-grid-orientation';
import { chipGridCellRegion, chipGridCellFootprint, chipGridOverlayPaths } from '@lib/chip-grid-geometry';
import type { ChipGridReadout } from '@lib/chip-grid';

const grid=():ChipGridReadout=>({status:'ambiguous',quality:1,aligned:true,geometry:{kind:'linear',width:40,height:40,axis:{x:0,y:1},domain:'camera-intersections'},rows:[0,1].map(r=>({confidences:[.2,.9],valid:[true,r===0],pitches:[4,6],minChipPx:4,quality:1,sampling:{boundaries:[2,6,12],sigma:.5,pathStart:2},path:Array.from({length:11},(_,i)=>({x:20-r*10,y:i+2}))}))});
it('maps transposed canonical columns back to the correct trace and rejects masks',()=>{
 const oriented=cameraOrientedGrid(grid());
 expect(chipGridCellRegion(oriented,0,0)?.path).toEqual([{x:10,y:2},{x:10,y:3},{x:10,y:4},{x:10,y:5},{x:10,y:6}]);
 expect(chipGridCellRegion(oriented,1,0)).toBeNull();
 expect(chipGridCellRegion(oriented,1,1)?.path.at(-1)).toEqual({x:20,y:12});
 expect(chipGridCellRegion(oriented,9,0)).toBeNull();
});
it('retains variable boundaries through negative-axis cell reversal',()=>{
 const input=grid();input.geometry!.axis={x:-1,y:0};
 const oriented=cameraOrientedGrid(input);
 expect(chipGridCellRegion(oriented,0,0)).toBeNull();
 expect(chipGridCellRegion(oriented,1,0)?.path[0]).toEqual({x:20,y:6});
});
it('wraps circular arc positions without joining across the circle interior',()=>{
 const input=grid();input.aligned=false;input.rows=[{...input.rows[0],confidences:[1],valid:[true],sampling:{boundaries:[3.5,4.5],sigma:0}}];
 input.geometry!.kind='annular';
 const path=[{x:10,y:0},{x:0,y:10},{x:-10,y:0},{x:0,y:-10}];
 input.geometry!.sampling={path,lower:path,upper:path,positions:[0,1,2,3],circular:true};
 expect(chipGridCellRegion(input,0,0)?.path).toEqual([{x:5,y:-5},{x:10,y:0},{x:5,y:5}]);
});

it('keeps outer-cell fit samples outside the displayed cell span',()=>{
 const input=grid();input.geometry!.axis={x:1,y:0};
 input.rows=[{...input.rows[0],sampling:{boundaries:[2,6,12],sigma:.5,pathStart:2,before:[{x:20,y:0},{x:20,y:1}],after:[{x:20,y:13}]}}];
 const region=chipGridCellRegion(input,0,0)!;
 expect(region.path[0].y).toBe(2);
 expect(region.samplePixels!.map(p=>p.y)).toEqual([0,1,2,3,4,5,6,7]);
});

it('clamps a clipped arc fit to observed samples with an exclusive end',()=>{
 const input=grid();input.aligned=false;input.rows=[{...input.rows[0],confidences:[1],valid:[true],sampling:{boundaries:[2,3],sigma:2,inputRange:[2,4]}}];
 const path=Array.from({length:8},(_,i)=>({x:i,y:0}));
 input.geometry!.sampling={path,lower:path,upper:path,positions:path.map((_,i)=>i),circular:false};
 expect(chipGridCellRegion(input,0,0)!.support).toEqual([{x:2,y:0},{x:3,y:0},{x:3,y:0},{x:2,y:0}]);
});

it('draws deduplicated cell boundaries and excludes masked cells',()=>{
 const input=grid();input.rows[0].valid=[true,false];
 const edges=chipGridOverlayPaths(input);
 expect(edges).toHaveLength(7);
 expect(edges.some(path=>path.every(p=>p.x===15)&&Math.min(path[0].y,path[1].y)===2&&Math.max(path[0].y,path[1].y)===6)).toBe(true);
 input.rows.forEach(row=>row.valid=[false,false]);
 expect(chipGridOverlayPaths(input)).toEqual([]);
});

it('maps transposed cells to trapezoids at exact curved source boundaries',()=>{
 const input=grid();
 input.rows=input.rows.map((row,latticeRow)=>({...row,latticeRow,path:row.path!.map((p,i)=>({...p,x:p.x+i*i*.01}))}));
 const oriented=cameraOrientedGrid(input);
 expect(chipGridCellFootprint(oriented,0,1)).toEqual([
   {x:25,y:2},{x:25.16,y:6},{x:15.16,y:6},{x:15,y:2},
 ]);
 expect(chipGridCellFootprint(oriented,1,0)).toBeNull();
});

it('does not join footprints over missing lattice rows',()=>{
 const input=grid();input.geometry!.transverseSpacing=10;
 input.rows[0].latticeRow=0;input.rows[1].latticeRow=2;
 input.rows[1].path=input.rows[1].path!.map(p=>({...p,x:0}));
 const polygons=input.rows.map((_,r)=>chipGridCellFootprint(input,r,0)!);
 expect(Math.min(...polygons[0].map(p=>p.x))).toBe(15);
 expect(Math.max(...polygons[1].map(p=>p.x))).toBe(5);
});

it('uses the archived camera traces for real transposed cell corners',async()=>{
 const {readFileSync}=await import('node:fs'),{gunzipSync}=await import('node:zlib');
 const {readLinearGrid}=await import('@orchestrator/chip-grid-reader');
 const result=readLinearGrid({data:gunzipSync(readFileSync(new URL('./fixtures/chip-grid/154425-left.gray.gz',import.meta.url))),width:1440,height:1080,channels:1});
 expect(result.geometry!.transposed).toBe(true);
 const traces=result.traceRows!,traceIndex=Math.floor(traces.length/2),trace=traces[traceIndex],previous=traces[traceIndex-1];
 const column=result.geometry!.traceOrder!.indexOf(traceIndex);
 const row=result.rows.findIndex(r=>r.sourceColumn!==undefined&&trace.valid?.[r.sourceColumn]!==false&&previous.valid?.[r.sourceColumn]!==false);
 const cell=result.rows[row].sourceColumn!,boundary=trace.sampling!.boundaries[cell];
 const at=(r:typeof trace)=>{const offset=r.sampling!.boundaries[cell]-r.sampling!.pathStart!,i=Math.floor(offset),f=offset-i,a=r.path![i],b=r.path![i+1];return {x:a.x+(b.x-a.x)*f,y:a.y+(b.y-a.y)*f};};
 const a=at(trace),b=at(previous),polygon=chipGridCellFootprint(result,row,column)!;
 expect(polygon[0]).toEqual({x:(a.x+b.x)/2,y:(a.y+b.y)/2});
 expect(polygon.every(p=>p.x>=0&&p.x<=1440&&p.y>=0&&p.y<=1080)).toBe(true);
});
