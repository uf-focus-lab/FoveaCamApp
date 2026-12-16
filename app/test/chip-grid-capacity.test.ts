import { describe, expect, it } from 'vitest';
import { readLinearGrid } from '@orchestrator/chip-grid-reader';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { stripFixture } from './fixtures/chip-grid/strip-capacity';

describe('optical strip capacity',()=>{
  it.each(['154441-left','154441-right','154425-left','154425-right'])('extends real capture %s to complete visible cells without losing QR content',(name)=>{
    const data=gunzipSync(readFileSync(new URL(`./fixtures/chip-grid/${name}.gray.gz`,import.meta.url)));
    expect(data.length).toBe(1440*1080);
    const start=performance.now();
    const result=readLinearGrid({data,width:1440,height:1080,channels:1});
    console.info(`${name} optical read: ${Math.round(performance.now()-start)} ms; ${result.rows.length} traces; ${result.rows[0]?.confidences.length} observed cells`);
    expect(result.rows.length).toBeGreaterThan(21);
    expect(result.status).toBe('ambiguous');
    expect(result.reason).toContain('Shared optical clock');
    expect(result.rows.every(row=>row.unknownEnds===false)).toBe(true);
    expect(new Set(result.rows.map(row=>row.confidences.length)).size).toBe(1);
    expect(result.rows[0].confidences.length).toBeGreaterThan(21);
    expect(result.rows.every(row=>row.confidences.every(v=>Number.isFinite(v)&&v>=0&&v<=1))).toBe(true);
    expect(result.rows.every(row=>row.path!.every(p=>Number.isFinite(p.x)&&Number.isFinite(p.y)))).toBe(true);
    // A strict majority of the physical tile may now supply confidence;
    // minority and fully hidden tiles retain matrix positions as unknown.
    expect((result.traceRows??result.rows).every(row=>row.valid!.every((valid,c)=>valid===(row.visibleFractions![c]>.5)))).toBe(true);
    // These three finder patterns are independently visible in the source
    // photographs. This labelled ground truth belongs only in validation.
    let best=0;
    for(let r=0;r<=result.rows.length-21;r++)for(let c=0;c<=result.rows[0].confidences.length-21;c++) {
      let correct=0;
      for(const [rowOffset,colOffset] of [[0,0],[0,14],[14,0]])for(let y=0;y<7;y++)for(let x=0;x<7;x++) {
        const white=x===0||x===6||y===0||y===6||(x>=2&&x<=4&&y>=2&&y<=4);
        correct+=result.rows[r+rowOffset+y].valid?.[c+colOffset+x]!==false&&(result.rows[r+rowOffset+y].confidences[c+colOffset+x]>.5)===white?1:0;
      }
      best=Math.max(best,correct);
    }
    expect(best).toBe(147);

  });
  it.each([128,256])('recovers %i LED traces on a common chip clock with known content',(count)=>{
    const {image,truth}=stripFixture(count);
    const start=performance.now(); const result=readLinearGrid(image);
    console.info(`${count}-LED optical read: ${Math.round(performance.now()-start)} ms; ${result.rows.length} traces`);
    expect(result.rows.length).toBeGreaterThan(count);
    expect(result.reason).toContain('Shared optical clock');
    const rows=result.rows;
    const length=rows[0].confidences.length;
    expect(length).toBeGreaterThan(64);
    expect(rows.every(row=>row.confidences.length===length)).toBe(true);
    // One row/column offset and direction must fit the ENTIRE known payload.
    // Extra visible cells belong to the dark padding, rather than shrinking
    // truth to whatever extent the implementation happened to return.
    let best=0;
    for(let ro=0;ro<=rows.length-count;ro++)for(let co=0;co<=length-64;co++) {
      let correct=0;
      for(let r=0;r<count;r++)for(let c=0;c<64;c++)
        correct+=(rows[r+ro].confidences[c+co]>.5?1:0)===truth[r][c]?1:0;
      best=Math.max(best,correct/(count*64));
    }
    expect(best).toBeGreaterThan(.97);
    console.info(`${count}-LED full-payload agreement: ${(best*100).toFixed(2)}%`);
    expect(rows.every(row=>row.pitches.filter(p=>p>8).length/row.pitches.length>.95)).toBe(true);
    const dark=rows.filter(row=>Math.max(...row.confidences)<.1);
    expect(dark.length).toBeGreaterThan(0);
  });
});
