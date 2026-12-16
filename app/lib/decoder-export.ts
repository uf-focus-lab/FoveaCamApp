import type { RingReadout } from './ring-code';
import { captureJsonReplacer, type CaptureArtifact, type PreviewCapture } from './capture-preview';

const xml = (value: string) => value.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]!));

/** A standalone equal-cell figure; confidence remains full precision in JSON. */
export function decoderSvg(readout: RingReadout, title: string): string {
  const rows=readout.grid?.rows??[],cols=Math.max(0,...rows.map(r=>r.confidences.length));
  const cell=12,pad=24,width=Math.max(320,cols*cell+pad*2),height=Math.max(100,rows.length*cell+104);
  const x0=(width-cols*cell)/2,y0=44;
  const cells=rows.flatMap((r,y)=>r.confidences.map((v,x)=>{
    if(r.valid?.[x]===false)return `<rect x="${x0+x*cell}" y="${y0+y*cell}" width="${cell}" height="${cell}" fill="url(#excluded)"><title>Unknown: half or less visible, or no observed sample support</title></rect>`;
    const gray=Math.round(Math.max(0,Math.min(1,Number.isFinite(v)?v:0))*255);
    return `<rect x="${x0+x*cell}" y="${y0+y*cell}" width="${cell}" height="${cell}" fill="rgb(${gray},${gray},${gray})" stroke="#888" stroke-width="0.25"><title>${xml(`row ${y}, column ${x}: ${v}`)}</title></rect>`;
  })).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img"><title>${xml(title)}</title><defs><pattern id="excluded" width="6" height="6" patternUnits="userSpaceOnUse"><rect width="6" height="6" fill="#c8cdd3"/><path d="M0 0L6 6" stroke="#8793a0" stroke-width="1"/></pattern></defs><rect width="100%" height="100%" fill="#eee"/><text x="${width/2}" y="24" text-anchor="middle" font-family="sans-serif" font-size="14">${xml(title)} · ${rows.length} × ${cols}</text>${cells}<text x="${width/2}" y="${height-30}" text-anchor="middle" font-family="sans-serif" font-size="12">Raw light confidence: 0 black · 1 white · hatched: excluded</text><text x="${width/2}" y="${height-12}" text-anchor="middle" font-family="sans-serif" font-size="10">${xml(readout.grid?.aligned?'Common inferred clock; camera-intersecting cells':'Independent inferred phases; visible arcs')}</text></svg>`;
}

/** Called synchronously next to displayed-frame copying, before any await. */
export function snapshotDecoderArtifacts(
  readouts: Partial<Record<'L'|'R', RingReadout|null>>,
  capture?: PreviewCapture,
): CaptureArtifact[] {
  const artifacts:CaptureArtifact[]=[];
  for(const [side,name] of [['L','left'],['R','right']] as const){
    const current=readouts[side];
    if(!current?.grid?.rows.length)continue;
    // Detach all arrays, row paths, geometry and source-profile provenance.
    const { psf: _psf, ...decoder } = current;
    const readout:RingReadout=JSON.parse(JSON.stringify(decoder,captureJsonReplacer));
    const document={schema:'foveacam.decoder.v1',eye:side,values:'raw light whiteness confidence, not payload bits or probability',
      decoderFrame:readout.source??null,previewFrame:capture?.frames[name].meta??null,
      aligned:readout.grid!.aligned??false,excludedCells:'null matrix entries and false validity entries lack a visible majority or observed sample support; never measured black',matrix:readout.grid!.rows.map(r=>r.confidences.map((v,i)=>r.valid?.[i]===false?null:v)),validity:readout.grid!.rows.map(r=>r.confidences.map((_,i)=>r.valid?.[i]!==false)),readout};
    artifacts.push({name:`${name}.decoder.svg`,content:decoderSvg(readout,`${side} decoder confidence grid`)});
    artifacts.push({name:`${name}.decoder.json`,content:JSON.stringify(document,captureJsonReplacer,2)});
  }
  return artifacts;
}
