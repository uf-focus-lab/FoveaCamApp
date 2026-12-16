import {describe,it,expect} from 'vitest';
import {decodeChipProfile} from '@lib/chip-grid';
import {encodeFrame} from '@lib/ring-code';
import {readLinearGrid} from '@orchestrator/chip-grid-reader';

function trace(bits:number[],sigma=1.2,warp=.16){
 const edges=[8];for(let i=0;i<bits.length;i++)edges.push(edges[i]+9*(1+warp*Math.sin(i*.42)));
 const raw=Array.from({length:Math.ceil(edges.at(-1)!+8)},(_,i)=>{const k=edges.findIndex((e,j)=>j>0&&i<e)-1;return k>=0?bits[k]??0:0;});
 const y=raw.map((_,i)=>{let v=0,w=0;for(let j=-6;j<=6;j++){const a=Math.exp(-j*j/(2*sigma*sigma));v+=(raw[i+j]??0)*a;w+=a;}return v/w;});
 return {y,edges};
}
const bits=[0,1,0,1,1,0,1,0,0,1,0,1,1,1,0,1,0,1,0,0,1,0];
describe('preliminary optical chip grids',()=>{
 it('rejects constant/no evidence rather than inventing a matrix',()=>{
  expect(decodeChipProfile(new Float32Array(160)).status).toBe('unresolved');
  expect(readLinearGrid({data:new Uint8Array(160*80),width:160,height:80,channels:1}).rows).toEqual([]);
 });
 it('fits local pitch and corrects dark neighbors under Gaussian PSF bleed',()=>{
  const {y}=trace(bits,1.6);const result=decodeChipProfile(y,{sigma:1.6});
  expect(result.rows).toHaveLength(1);
  const row=result.rows[0];expect(row.quality).toBeGreaterThan(.7);
  expect(Math.max(...row.pitches)/Math.min(...row.pitches)).toBeGreaterThan(1.15);
  expect(row.confidences.filter(v=>v<.12).length).toBeGreaterThan(5);
  expect(row.confidences.filter(v=>v>.88).length).toBeGreaterThan(5);
 });
 it('retains all circular slots across rotations without a clock hint',()=>{
  const chips=Array.from(encodeFrame(new TextEncoder().encode('grid'))),pitch=8;
  const profile=chips.flatMap(v=>Array(pitch).fill(v));
  for(const rotation of [0,3,37,profile.length-5]) {
    const shifted=profile.map((_,i)=>profile[(i+rotation)%profile.length]);
    const result=decodeChipProfile(shifted,{circular:true,sigma:.5});
    expect(result.rows[0].confidences).toHaveLength(chips.length);
  }
 });
 it('keeps the protocol slot count under smoothly changing circular chip widths',()=>{
  const chips=Array.from(encodeFrame(new TextEncoder().encode('local')));
  const profile=chips.flatMap((v,i)=>Array(Math.round(10*(1+.13*Math.sin(i*.16)))).fill(v));
  for(const rotation of [13,95]) {
    const shifted=profile.map((_,i)=>profile[(i+rotation)%profile.length]);
    const result=decodeChipProfile(shifted,{circular:true,sigma:.5});
    expect(result.rows[0].confidences).toHaveLength(chips.length);
    expect(result.rows[0].quality).toBeGreaterThan(.7);
    expect(result.rows[0].confidences.every(v=>v<.15||v>.85)).toBe(true);
    const observed=result.rows[0].confidences;
    const agreement=Math.max(...chips.map((_,offset)=>observed.reduce((sum,v,i)=>sum+(Math.abs(v-chips[(i+offset)%chips.length])<.15?1:0),0)/chips.length));
    expect(agreement).toBeGreaterThan(.98);
  }
 });
 it('rejects spatially unresolvable chips',()=>{
  expect(decodeChipProfile(trace(bits).y,{sigma:8}).status).toBe('unresolved');
 });
 it('keeps camera grid unavailable rather than displaying two independently phased traces',()=>{
  const w=260,h=100,data=new Uint8Array(w*h),{y}=trace(bits,1.2,.08);
  for(let x=0;x<y.length;x++)for(let yy=0;yy<h;yy++)for(const center of [24,72]){
    const ridge=center+2*Math.sin(x/42),v=200*y[x]*Math.exp(-((yy-ridge)**2)/3);
    data[yy*w+x+15]=Math.max(data[yy*w+x+15],Math.round(v));
  }
  const result=readLinearGrid({data,width:w,height:h,channels:1});
  expect(result.rows).toEqual([]);expect(result.status).toBe('unresolved');
  expect(result.geometry?.matrixOrientation).toBe('camera');
  expect(result.reason).toContain('shared camera chip grid');
 });
 it('does not close a clock or manufacture black chips across unobserved camera spans',()=>{
  const profile=bits.flatMap(v=>Array(10).fill(v));
  for(const missing of [20,40,60]) {
    const valid=profile.map((_,i)=>i>=missing&&i<profile.length-20?1:0);
    const result=decodeChipProfile(profile,{valid,circular:true,pitch:profile.length/100,sigma:.5});
    expect(result.status).toBe('ambiguous');
    expect(result.rows.length).toBeGreaterThan(0);
    for(const row of result.rows) {
      expect(row.clipped).toBe(true);
      expect(row.sourceRange![0]).toBe(missing);
      expect(row.pitches.every(v=>Math.abs(v-10)<.01)).toBe(true);
      expect(row.confidences.every(v=>v<.1||v>.9)).toBe(true);
      expect(row.confidences.length).toBeLessThan(bits.length);
    }
  }
 });
 it('does not manufacture a shared camera matrix from one clipped curved trace',()=>{
  const w=220,h=70,data=new Uint8Array(w*h),{y}=trace(bits,1.2,.04);
  for(let x=0;x<w;x++)for(let yy=0;yy<h;yy++){
    const ridge=22+.0006*(x-110)**2;
    data[yy*w+x]=Math.round(220*(y[x+25]??0)*Math.exp(-((yy-ridge)**2)/3));
  }
  const result=readLinearGrid({data,width:w,height:h,channels:1});
  expect(result.rows).toEqual([]);
  expect(result.status).toBe('unresolved');
  expect(result.geometry?.matrixOrientation).toBe('camera');
  expect(result.geometry?.axis).toBeUndefined();
 });

 it('retains diagonal edge cells including visible majorities with explicit clipping masks',()=>{
  const width=260,height=260,data=new Uint8Array(width*height),a=Math.PI/4,c=Math.cos(a),s=Math.sin(a);
  const bit=(row:number,col:number)=>{let z=Math.imul(row+31,1597334677)^Math.imul(col+47,3812015801);z^=z>>>16;z=Math.imul(z,2246822507);return (z>>>24)&1;};
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
    const u=(x-130)*c+(y-130)*s,v=-(x-130)*s+(y-130)*c;
    const row=Math.round(v/12),col=Math.floor(u/10);
    data[y*width+x]=Math.round(220*bit(row,col)*Math.exp(-((v-row*12)**2)/2));
  }
  const result=readLinearGrid({data,width,height,channels:1});
  expect(result.aligned).toBe(true);
  expect(result.geometry?.domain).toBe('camera-intersections');
  expect(result.rows.length).toBeGreaterThan(10);
  expect(result.rows[0].confidences.length).toBeGreaterThan(10);
  expect(new Set(result.rows.map(r=>r.confidences.length)).size).toBe(1);
  const validCount=result.rows.reduce((n,r)=>n+r.valid!.filter(Boolean).length,0);
  expect(validCount).toBeGreaterThan(400);
  expect(result.rows.some(r=>r.valid!.some(v=>!v))).toBe(true);
  // Retained edge rows extend beyond the center rectangle and have different
  // visible column spans; only excluded cells are allowed outside the camera.
  const spans=result.rows.map(r=>[r.valid!.indexOf(true),r.valid!.lastIndexOf(true)]);
  expect(new Set(spans.map(v=>v.join(','))).size).toBeGreaterThan(5);
  expect((result.traceRows??result.rows).every(row=>row.valid!.every((valid,c)=>valid===(row.visibleFractions![c]>.5)))).toBe(true);
  expect((result.traceRows??result.rows).some(row=>row.visibleFractions!.some((v,c)=>v>.5&&v<1&&row.valid![c]))).toBe(true);
 });

});
