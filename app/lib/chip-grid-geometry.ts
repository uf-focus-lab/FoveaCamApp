import type { ChipGridReadout, ChipGridRow, GridPoint } from './chip-grid';
import type { DecoderCell } from './decoder-inspection';

const hasGeometry=(row:ChipGridRow,column:number)=>row.visibleFractions ? row.visibleFractions[column]>0 : row.valid?.[column]!==false;

function sourceCell(grid:ChipGridReadout,row:number,column:number):{trace:ChipGridRow;column:number}|null {
  const display=grid.rows[row];
  if(!display||column<0||column>=display.confidences.length||!hasGeometry(display,column))return null;
  if(grid.geometry?.transposed){
    const index=grid.geometry.traceOrder?.[column],cell=display.sourceColumn;
    const trace=index===undefined?undefined:grid.traceRows?.[index];
    return trace&&cell!==undefined&&hasGeometry(trace,cell)?{trace,column:cell}:null;
  }
  const trace=display.sourceTrace===undefined?display:grid.traceRows?.[display.sourceTrace];
  return trace?{trace,column:display.reversedCells?display.confidences.length-1-column:column}:null;
}
const interpolate=(path:GridPoint[],at:number,circular=false):GridPoint=>{
  const n=path.length;
  const index=circular?((at%n)+n)%n:Math.max(0,Math.min(n-1,at));
  const i=Math.floor(index),f=index-i,a=path[i],b=path[circular?(i+1)%n:Math.min(n-1,i+1)];
  return {x:a.x+(b.x-a.x)*f,y:a.y+(b.y-a.y)*f};
};
function segment(path:GridPoint[],start:number,end:number,circular=false){
  const points=[interpolate(path,start,circular)];
  for(let i=Math.floor(start)+1;i<end;i++)points.push(interpolate(path,i,circular));
  points.push(interpolate(path,end,circular));return points;
}

/** Cell span and the source sampling envelope used by its fitted amplitude.
 * The envelope includes the finite ±4σ longitudinal basis, not a lattice tile. */
export function chipGridCellRegion(grid:ChipGridReadout,row:number,column:number):{path:GridPoint[];support:GridPoint[];samplePixels?:GridPoint[]}|null {
  const cell=sourceCell(grid,row,column),sampling=cell?.trace.sampling;
  if(!cell||!sampling)return null;
  const a=sampling.boundaries[cell.column],b=sampling.boundaries[cell.column+1];
  if(!Number.isFinite(a)||!Number.isFinite(b)||b<=a)return null;
  const annular=grid.geometry?.sampling;
  if(annular){
    const {positions,path,lower,upper,circular}=annular,n=positions.length;
    if(!n||!path.length)return null;
    const position=(v:number)=>{
      const turns=Math.floor(v/n),local=((v%n)+n)%n,i=Math.floor(local),f=local-i;
      const x=positions[i],next=i+1<n?positions[i+1]:path.length;
      return turns*path.length+x+(next-x)*f;
    };
    const start=Math.floor(position(Math.max(sampling.inputRange?.[0]??-Infinity,Math.floor(a-4*sampling.sigma)))),end=Math.ceil(position(Math.min(sampling.inputRange?.[1]??Infinity,Math.ceil(b+4*sampling.sigma))-1));
    return {path:segment(path,position(a),position(b),circular),support:[...segment(lower,start,end,circular),...segment(upper,start,end,circular).reverse()]};
  }
  if(!cell.trace.path?.length)return null;
  const path=[...(sampling.before??[]),...cell.trace.path,...(sampling.after??[])];
  const origin=(sampling.pathStart??0)-(sampling.before?.length??0),start=a-origin,end=b-origin;
  const scale=cell.trace.pitches[cell.column]/(b-a);
  if (sampling.sweepStep && sampling.signedRadius !== undefined) {
    const boxes: GridPoint[] = [];
    const radius = sampling.signedRadius;
    for (let y = Math.ceil(.7*start+.3*end); y <= Math.floor(.3*start+.7*end); y++) {
      const x = Math.round(interpolate(path, y / sampling.sweepStep).x);
      for (let dx = -radius; dx <= radius; dx++) {
        if (x+dx >= 0 && x+dx < grid.geometry!.width && y >= 0 && y < grid.geometry!.height)
          boxes.push({x:x+dx,y});
      }
    }
    return { path: segment(path,start/sampling.sweepStep,end/sampling.sweepStep),
      support: sampleHull(boxes), samplePixels: boxes };
  }
  if (sampling.sweepStep) {
    // Direct optical support of the seven interpolated taps. Local level
    // estimation uses neighboring cells separately from these samples.
    const pitch = grid.geometry!.transverseSpacing! / scale;
    const boxes: GridPoint[] = [];
    for (let y = Math.ceil(.75*start+.25*end); y <= Math.floor(.25*start+.75*end); y++) {
      const x = interpolate(path, y / sampling.sweepStep).x / scale;
      if (y < 0 || y*scale >= grid.geometry!.height || x < .5*pitch ||
          x+.5*pitch >= Math.floor(grid.geometry!.width/scale)-1) continue;
      let last = -1;
      for (const f of [-.5,-.33,-.16,0,.16,.33,.5]) {
        const u = x + pitch*f;
        for (let j = Math.floor(u); j <= Math.ceil(u); j++) if (j > last) {
          boxes.push({ x: Math.floor(j*scale), y: Math.floor(y*scale) });
          last = j;
        }
      }
    }
    return { path: segment(path,start/sampling.sweepStep,end/sampling.sweepStep),
      support: sampleHull(boxes), samplePixels: boxes };
  }
  const support=segment(path,Math.floor(start-4*sampling.sigma),Math.ceil(end+4*sampling.sigma)-1);
  // Nearest-neighbor profile samples read one raster pixel at each ridge point.
  const boxes=support.flatMap(p=>[
    {x:Math.floor(Math.round(p.x/scale)*scale),y:Math.floor(Math.round(p.y/scale)*scale)},
  ]).filter(p=>p.x>=0&&p.y>=0&&p.x<(grid.geometry?.width??Infinity)&&p.y<(grid.geometry?.height??Infinity));
  return {path:segment(path,start,end), support:sampleHull(boxes), samplePixels:boxes};
}

function sampleHull(boxes: GridPoint[]) {
  const corners=boxes.flatMap(p=>[p,{x:p.x+1,y:p.y},{x:p.x+1,y:p.y+1},{x:p.x,y:p.y+1}]);
  corners.sort((a,b)=>a.x-b.x||a.y-b.y);
  const cross=(a:GridPoint,b:GridPoint,c:GridPoint)=>(b.x-a.x)*(c.y-a.y)-(b.y-a.y)*(c.x-a.x);
  const half=(points:GridPoint[])=>{const out:GridPoint[]=[];for(const point of points){while(out.length>1&&cross(out.at(-2)!,out.at(-1)!,point)<=0)out.pop();out.push(point);}return out;};
  const lower=half(corners),upper=half([...corners].reverse());
  return [...lower.slice(0,-1),...upper.slice(0,-1)];
}

export function clipChipGridFootprint(points:GridPoint[],width:number,height:number):GridPoint[] {
  let result=points;
  for(const [axis,bound,sign] of [['x',0,1],['x',width,-1],['y',0,1],['y',height,-1]] as const){
    const input=result;result=[];
    for(let i=0;i<input.length;i++){
      const a=input[i],b=input[(i+1)%input.length],insideA=sign*(a[axis]-bound)>=0,insideB=sign*(b[axis]-bound)>=0;
      if(insideA)result.push(a);
      if(insideA!==insideB){const t=(bound-a[axis])/(b[axis]-a[axis]);result.push({x:a.x+t*(b.x-a.x),y:a.y+t*(b.y-a.y)});}
    }
  }
  return result;
}
export function chipGridSourceCellFootprint(grid:ChipGridReadout,rows:ChipGridRow[],traceIndex:number,column:number,clipped=true):GridPoint[]|null {
  const row=rows[traceIndex],sampling=row?.sampling;
  if(!sampling||column<0||column>=row.confidences.length)return null;
  const a=sampling.boundaries[column],b=sampling.boundaries[column+1],annular=grid.geometry?.sampling;
  if(!Number.isFinite(a)||!Number.isFinite(b)||b<=a)return null;
  if(annular){
    const position=(v:number)=>{const n=annular.positions.length,turn=Math.floor(v/n),index=((v%n)+n)%n,i=Math.floor(index),f=index-i;return turn*annular.path.length+annular.positions[i]+((i+1<n?annular.positions[i+1]:annular.path.length)-annular.positions[i])*f;};
    const polygon=[...segment(annular.lower,position(a),position(b),annular.circular),...segment(annular.upper,position(a),position(b),annular.circular).reverse()];
    return clipped?clipChipGridFootprint(polygon,grid.geometry!.width,grid.geometry!.height):polygon;
  }
  if(!row.path?.length)return null;
  const point=(trace:ChipGridRow,edge:number)=>{
    const at=trace.sampling?.boundaries[edge];
    if(at===undefined||!trace.path?.length)return undefined;
    const offset=(at-(trace.sampling?.pathStart??0))/(trace.sampling?.sweepStep??1),path=trace.path;
    if(offset>=0&&offset<=path.length-1)return interpolate(path,offset);
    if(path.length<2)return undefined;
    const start=offset<0?0:path.length-2,p=path[start],q=path[start+1],f=offset-start;
    return {x:p.x+(q.x-p.x)*f,y:p.y+(q.y-p.y)*f};
  };
  const neighbor=(direction:number)=>{
    const other=rows[traceIndex+direction];
    return other&&(row.latticeRow===undefined||other.latticeRow===undefined||other.latticeRow===row.latticeRow+direction)?other:undefined;
  };
  const before=neighbor(-1),after=neighbor(1),axis=grid.geometry?.axis,spacing=grid.geometry?.transverseSpacing;
  const side=(edge:number,direction:number)=>{
    const p=point(row,edge);if(!p)return undefined;
    const adjacent=direction<0?before:after,opposite=direction<0?after:before;
    const q=adjacent?point(adjacent,edge):undefined,r=opposite?point(opposite,edge):undefined;
    if(q)return {x:(p.x+q.x)/2,y:(p.y+q.y)/2};
    if(r)return {x:p.x+(p.x-r.x)/2,y:p.y+(p.y-r.y)/2};
    if(axis&&spacing)return {x:p.x-direction*axis.y*spacing/2,y:p.y+direction*axis.x*spacing/2};
    return undefined;
  };
  const corners=[side(column,-1),side(column+1,-1),side(column+1,1),side(column,1)];
  if(corners.some(p=>!p))return null;
  return clipped?clipChipGridFootprint(corners as GridPoint[],grid.geometry?.width??Infinity,grid.geometry?.height??Infinity):corners as GridPoint[];
}

/** Inferred cell area, separate from the longitudinal amplitude fitting support. */
export function chipGridCellFootprint(grid:ChipGridReadout,row:number,column:number,clipped=true):GridPoint[]|null {
  const cell=sourceCell(grid,row,column);if(!cell)return null;
  const rows=grid.traceRows??grid.rows,index=rows.indexOf(cell.trace);
  return index<0?null:chipGridSourceCellFootprint(grid,rows,index,cell.column,clipped);
}

const decoderCellsByLayout = new WeakMap<NonNullable<ChipGridReadout["geometry"]>, DecoderCell[]>();

export function chipGridDecoderCell(grid: ChipGridReadout, row: number, column: number): DecoderCell | undefined {
  const polygon = chipGridCellFootprint(grid, row, column, false);
  if (!polygon || polygon.length < 3) return;
  return { row, column, center: polygonCentroid(polygon), polygon };
}

/** Camera-space geometry in the same row and column order as the matrix. */
export function chipGridDecoderCells(grid: ChipGridReadout): DecoderCell[] {
  const layout = grid.geometry?.kind === "linear" && grid.aligned && grid.traceRows ? grid.geometry : undefined;
  const cached = layout && decoderCellsByLayout.get(layout);
  if (cached) return cached;
  const cells: DecoderCell[] = [];
  for (const [row, trace] of grid.rows.entries()) {
    for (let column = 0; column < trace.confidences.length; column++) {
      const cell = chipGridDecoderCell(grid, row, column);
      if (cell) cells.push(cell);
    }
  }
  if (layout) decoderCellsByLayout.set(layout, cells);
  return cells;
}

function polygonCentroid(polygon: GridPoint[]): GridPoint {
  let area = 0, x = 0, y = 0;
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i], b = polygon[(i + 1) % polygon.length];
    const cross = a.x * b.y - b.x * a.y;
    area += cross;
    x += (a.x + b.x) * cross;
    y += (a.y + b.y) * cross;
  }
  return area ? { x: x / (3 * area), y: y / (3 * area) } : polygon[0];
}

/** Shared cell edges in source pixels; callers combine these into one SVG path. */
export function chipGridOverlayPaths(grid:ChipGridReadout):GridPoint[][] {
  const rows=grid.traceRows??grid.rows,edges=new Map<string,GridPoint[]>();
  const key=(p:GridPoint)=>`${p.x.toFixed(6)},${p.y.toFixed(6)}`;
  for(let r=0;r<rows.length;r++)for(let c=0;c<rows[r].confidences.length;c++){
    if(!hasGeometry(rows[r],c))continue;
    const polygon=chipGridSourceCellFootprint(grid,rows,r,c);
    if(!polygon||polygon.length<3)continue;
    for(let i=0;i<polygon.length;i++){
      const a=polygon[i],b=polygon[(i+1)%polygon.length],ak=key(a),bk=key(b);
      if(ak===bk)continue;
      const edge=ak<bk?`${ak}:${bk}`:`${bk}:${ak}`;
      if(!edges.has(edge))edges.set(edge,[a,b]);
    }
  }
  return [...edges.values()];
}

/** Area of a simple inferred or clipped cell polygon. */
export function polygonArea(points:GridPoint[]):number {
  return Math.abs(points.reduce((sum,p,i)=>{const q=points[(i+1)%points.length];return sum+p.x*q.y-p.y*q.x;},0))/2;
}
