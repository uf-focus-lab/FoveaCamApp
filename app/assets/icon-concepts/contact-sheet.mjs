import {readFile,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {Resvg} from '@resvg/resvg-js';
const dir=fileURLToPath(new URL('./',import.meta.url));
const concepts=[
  ['A','Iris','optics/A-iris.svg',96,832],
  ['B','Focus Gate','optics/B-focus-gate.svg',96,832],
  ['C','Triad','instrument/c-triad.svg',64,896],
  ['D','Prism','instrument/d-prism.svg',64,896],
  ['E','Foveal Matrix','symbol/e-focus-mosaic.svg',32,960],
  ['F','Duo Gate','symbol/f-duo-gate.svg',32,960],
];
let out=`<svg xmlns="http://www.w3.org/2000/svg" width="1440" height="1144" viewBox="0 0 1440 1144"><rect width="1440" height="1144" fill="#f4f4f2"/><style>text{font-family:Arial,sans-serif;fill:#242526} .name{font-size:23px;font-weight:600}.meta{font-size:15px;fill:#777a7b}</style><text x="48" y="50" font-size="28" font-weight="600">FoveaCam Duo — icon directions</text><text x="48" y="80" class="meta">Six distinct concepts · equal tile size · 32 px previews on light and dark</text>`;
for(let i=0;i<concepts.length;i++){
  const [letter,name,file,inset,width]=concepts[i];
  let source=await readFile(dir+file,'utf8');
  source=source.replace('viewBox="0 0 1024 1024"',`viewBox="${inset} ${inset} ${width} ${width}"`);
  const preview=(size)=>new Resvg(source,{fitTo:{mode:'width',value:size}}).render().asPng().toString('base64');
  const previews={240:preview(240),32:preview(32)};
  const x=48+(i%3)*464,y=110+Math.floor(i/3)*510;
  out+=`<rect x="${x}" y="${y}" width="416" height="480" rx="20" fill="white" stroke="#e4e5e2"/><text class="name" x="${x+24}" y="${y+37}">${letter} · ${name}</text>`;
  const put=(px,py,size)=>`<image x="${px}" y="${py}" width="${size}" height="${size}" href="data:image/png;base64,${previews[size]}"/>`;
  out+=put(x+88,y+66,240);
  out+=`<rect x="${x+120}" y="${y+338}" width="72" height="64" rx="10" fill="#eeeeeb"/><rect x="${x+224}" y="${y+338}" width="72" height="64" rx="10" fill="#25282a"/>`;
  out+=put(x+140,y+354,32)+put(x+244,y+354,32);
  out+=`<text class="meta" text-anchor="middle" x="${x+156}" y="${y+432}">light</text><text class="meta" text-anchor="middle" x="${x+260}" y="${y+432}">dark</text>`;
}
out+='</svg>';
await writeFile(dir+'comparison.svg',out);
await writeFile(dir+'comparison.png',new Resvg(out,{fitTo:{mode:'width',value:1440},font:{loadSystemFonts:true}}).render().asPng());
