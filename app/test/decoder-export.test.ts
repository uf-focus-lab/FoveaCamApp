import { describe, expect, it } from 'vitest';
import { decoderSvg, snapshotDecoderArtifacts } from '@lib/decoder-export';
import { stagePreviewResources, type PreviewCapture } from '@lib/capture-preview';
import type { RingReadout } from '@lib/ring-code';

const readout = ():RingReadout => ({ok:false,circle:null,source:{role:'L',seq:17,deviceTimestamp:123456789,scanMode:'triangle',width:2,height:2,profileRevision:4,profile:{scan_amp:4}},grid:{status:'ambiguous',aligned:true,quality:.87,geometry:{kind:'linear',domain:'camera-intersections',width:2,height:2,boundaries:[0,1,2]},rows:[{confidences:[.12345678912345678,1],pitches:[9,10],minChipPx:9,quality:.87,path:[{x:1.25,y:2.75}]}]}});
function preview():PreviewCapture {
  const frame=()=>({data:new Uint8Array(16).buffer,shape:[2,2],channels:4,dtype:'U8' as const,pixelFormat:'RGBA8' as const,meta:{frame:{seq:21}}});
  return {frames:{left:frame(),center:frame(),right:frame()}};
}
describe('decoder snapshot artifacts',()=>{
  it('freezes full precision matrix, geometry, provenance and displayed-frame mismatch',()=>{
    const source=readout(),capture=preview();
    const artifacts=snapshotDecoderArtifacts({L:source},capture);
    source.grid!.rows[0].confidences[0]=0;
    expect(artifacts.map(a=>a.name)).toEqual(['left.decoder.svg','left.decoder.json']);
    const json=JSON.parse(artifacts[1].content);
    expect(json.matrix[0][0]).toBe(.12345678912345678);
    expect(json.decoderFrame).toMatchObject({seq:17,profileRevision:4});
    expect(json.previewFrame.frame.seq).toBe(21);
    expect(json.readout.grid.geometry.boundaries).toEqual([0,1,2]);
    expect(json.readout.grid.rows[0].path).toEqual([{x:1.25,y:2.75}]);
  });
  it('exports excluded cells as null plus a validity mask and hatched SVG rather than measured black',()=>{
    const source=readout();source.grid!.rows[0].valid=[false,true];source.grid!.rows[0].visibleFractions=[.5,.76];
    const artifacts=snapshotDecoderArtifacts({L:source});
    const json=JSON.parse(artifacts[1].content);
    expect(json.matrix).toEqual([[null,1]]);
    expect(json.validity).toEqual([[false,true]]);
    expect(json.readout.grid.rows[0].visibleFractions).toEqual([.5,.76]);
    expect(json.readout.grid.rows[0].confidences[0]).toBe(.12345678912345678);
    expect(artifacts[0].content).toContain('fill="url(#excluded)"');
    expect(artifacts[0].content).toContain('hatched: excluded');
  });
  it('preserves native bigint clocks and typed camera metadata without rounding',()=>{
    const capture=preview();
    capture.frames.left.meta={frame:{deviceTimestamp:1844674407370955161n,systemTimestamp:9007199254740993n},shm:{seq:9007199254740995n},H:new Float64Array([1,.12345678912345678])};
    const source=readout();source.source!.seqExact="9007199254740995";source.source!.deviceTimestampExact="1844674407370955161";
    const json=JSON.parse(snapshotDecoderArtifacts({L:source},capture)[1].content);
    expect(json.previewFrame.frame.deviceTimestamp).toBe("1844674407370955161");
    expect(json.previewFrame.shm.seq).toBe("9007199254740995");
    expect(json.previewFrame.H).toEqual({type:"Float64Array",values:[1,.12345678912345678]});
    expect(json.decoderFrame.deviceTimestampExact).toBe("1844674407370955161");
  });
  it('exports both eyes only when provided, and escapes standalone SVG text',()=>{
    expect(snapshotDecoderArtifacts({})).toEqual([]);
    expect(snapshotDecoderArtifacts({L:readout(),R:readout()})).toHaveLength(4);
    const svg=decoderSvg(readout(),'<script>alert("x")</script> & grid');
    expect(svg).toContain('&lt;script&gt;');
    expect(svg).not.toContain('<script>');
    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svg).toContain('0 black · 1 white');
  });
  it('stages artifacts atomically alongside owned frames without replacing a prior preview on invalid input',()=>{
    const capture=preview();capture.artifacts=snapshotDecoderArtifacts({L:readout()},capture);
    const store=new Map<string,any>();
    stagePreviewResources(store,capture,f=>f.data.slice(0));
    expect(store.get('left.decoder.json').artifact).toContain('foveacam.decoder.v1');
    const held=store.get('left');
    for(const name of ['../bad.svg','/tmp/bad.svg','left.json','left.decoder.svg/other']){
      expect(()=>stagePreviewResources(store,{...capture,artifacts:[{name,content:'bad'}]},f=>f.data)).toThrow('Invalid capture artifact');
      expect(store.get('left')).toBe(held);
    }
  });
});
