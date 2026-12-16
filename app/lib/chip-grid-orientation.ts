import type { ChipGridReadout, ChipGridRow } from './chip-grid';

/** Orient an aligned linear matrix in the coordinates of the sampled image.
 * Vertical traces become columns. Preserve the fitted trace geometry separately:
 * the sampler's arbitrary basis sign is not a display-space rotation. */
export function cameraOrientedGrid(grid:ChipGridReadout, sampleScale=1):ChipGridReadout {
  const axis=grid.geometry?.axis;
  if(!grid.aligned||grid.geometry?.kind!=='linear'||!axis||!grid.rows.length)return grid;
  const traceRows=grid.rows.map((row,sourceTrace)=>({...row,sourceTrace}));
  const vertical=Math.abs(axis.y)>Math.abs(axis.x);
  const rowReverse=vertical?axis.y<0:axis.x<0;
  const colReverse=vertical?axis.y>0:axis.x<0;
  if(!vertical){
    const rows=(rowReverse?[...traceRows].reverse():traceRows).map(r=>colReverse?{
      ...r,reversedCells:true,confidences:[...r.confidences].reverse(),valid:r.valid?[...r.valid].reverse():undefined,visibleFractions:r.visibleFractions?[...r.visibleFractions].reverse():undefined,
      pitches:[...r.pitches].reverse(),path:r.path?[...r.path].reverse():undefined,
    }:r);
    return {...grid,rows,traceRows,geometry:{...grid.geometry,matrixOrientation:'camera',transposed:false}};
  }
  const centers=traceRows.map(row=>{
    let distance=0;
    return row.pitches.map(pitch=>{
      const offset=((row.sourceRange?.[0]??0)-(row.sampling?.pathStart??Math.floor(row.sourceRange?.[0]??0)))+(distance+pitch/2)/sampleScale;
      distance+=pitch;
      if (row.sampling?.sweepStep && row.path) {
        const u = Math.max(0, Math.min(row.path.length-1, offset / row.sampling.sweepStep));
        const i = Math.floor(u), a = row.path[i], b = row.path[i+1] ?? a;
        return { x: a.x + (b.x-a.x)*(u-i), y: a.y + (b.y-a.y)*(u-i) };
      }
      return row.path?.[Math.max(0,Math.min(row.path.length-1,Math.round(offset)))];
    });
  });
  const columns=Array.from({length:traceRows.length},(_,i)=>i);
  if(colReverse)columns.reverse();
  const indices=Array.from({length:traceRows[0].confidences.length},(_,i)=>i);
  if(rowReverse)indices.reverse();
  const spacing=grid.geometry.transverseSpacing??0;
  const rows:ChipGridRow[]=indices.map(sourceColumn=>({
    sourceColumn,
    confidences:columns.map(i=>traceRows[i].confidences[sourceColumn]),
    valid:columns.map(i=>traceRows[i].valid?.[sourceColumn]!==false),
    visibleFractions:traceRows.some(r=>r.visibleFractions)?columns.map(i=>traceRows[i].visibleFractions?.[sourceColumn]??1):undefined,
    pitches:columns.map(()=>spacing),minChipPx:spacing,quality:grid.quality,
    clipped:traceRows.some(r=>r.valid?.[sourceColumn]===false),unknownEnds:false,
    path:columns.map(i=>centers[i][sourceColumn]).filter((p):p is {x:number;y:number}=>!!p),
  }));
  return {...grid,rows,traceRows,geometry:{...grid.geometry,matrixOrientation:'camera',transposed:true,traceOrder:columns}};
}

export type ChipGridMeasurement = Pick<ChipGridRow, "confidences" | "quality">;

/** Publish fresh optical measurements on the same fitted camera lattice.
 * Paths, sampling masks and boundaries remain tied to their original fit. */
export function measureCameraGrid(layout: ChipGridReadout, measurements: ChipGridMeasurement[]): ChipGridReadout {
  const traceRows = layout.traceRows!.map((row, i) => ({ ...row, ...measurements[i] }));
  const quality = Math.min(...measurements.map(row => row.quality));
  const order = layout.geometry?.traceOrder;
  const rows = layout.rows.map(row => {
    if (layout.geometry?.transposed && order) {
      return { ...row, quality,
        confidences: order.map(trace => traceRows[trace].confidences[row.sourceColumn!]) };
    }
    const source = traceRows[row.sourceTrace!];
    return row.reversedCells ? { ...row, quality: source.quality,
      confidences: [...source.confidences].reverse() } : source;
  });
  return { ...layout, rows, traceRows, quality };
}
