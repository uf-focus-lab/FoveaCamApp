import {readFile,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {Resvg} from '@resvg/resvg-js';
const dir=fileURLToPath(new URL('./',import.meta.url));
for(const name of ['e-focus-mosaic','f-duo-gate']){
  const source=await readFile(`${dir}${name}.svg`,'utf8');
  for(const size of [128,1024]) await writeFile(`${dir}${name}-${size}.png`,new Resvg(source,{fitTo:{mode:'width',value:size}}).render().asPng());
}
