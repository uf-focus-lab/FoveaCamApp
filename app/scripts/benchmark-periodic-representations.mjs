// Read-only host fit/compile/codec measurements; never creates a device.
// Run from repository root: node app/scripts/benchmark-periodic-representations.mjs
import { performance } from 'node:perf_hooks';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import crypto from 'node:crypto';
import { Protocol } from 'core/Controller';
import { compilePeriodic } from '../modules/mirror-link/periodic.ts';
const out=fileURLToPath(new URL('../.dist/periodic-error-analysis/',import.meta.url));mkdirSync(out,{recursive:true});
let check=0;
function measure(fn,batch=5){for(let i=0;i<10;i++)fn();const values=[];for(let r=0;r<41;r++){const start=performance.now();for(let j=0;j<batch;j++)fn();values.push((performance.now()-start)/batch);}values.sort((a,b)=>a-b);return {median_ms:values[20],p95_ms:values[38],batch,repeats:41};}
const P=100003,g=s=>40*(s+.12*s*s+.08*s**3+.03*Math.sin(3*s));
const voltsAt=({x,y})=>({left:{x:g(x),y:g(y)},right:{x:g(x),y:g(y)}});
const cases=[['saw',p=>({x:p<(P-1)/P?-1+2*p*P/(P-1):1-2*(p*P-(P-1)),y:0}),[P-1]],['triangle',p=>({x:p<.5?-1+4*p:3-4*p,y:0}),[Math.round(P/2)]],['ellipse',p=>({x:Math.cos(2*Math.PI*p),y:.5*Math.sin(2*Math.PI*p)}),[]]];
cases.push(['saw-terminal',p=>({x:-1+2*p,y:0}),[]]);
const compile=[];
for(const [name,offsetAt,knotsUs] of cases){const options={periodUs:P,offsetAt,voltsAt,authoring:name.startsWith('saw')?'sawtooth-exact':name==='ellipse'?'ellipse-h1':'triangle-piecewise',minSamples:128,maxSamples:1024,toleranceVolts:.003,knotsUs,...(name==='saw-terminal'?{terminalOffset:{x:1,y:0}}:{})};try{const answer=compilePeriodic(options);compile.push({name,...answer.metadata,...measure(()=>{check+=compilePeriodic(options).samples.length;})});}catch(e){compile.push({name,error:e.message});}}
function nativeWire(n,uniform){const width=uniform?8:20,max=uniform?30:12,objects=[],buffers=[];for(let start=0;start<n;start+=max){const count=Math.min(max,n-start),samples=[],b=Buffer.alloc(5+width*count);b[0]=uniform?8:1;b[1]=0;b.writeUInt16LE(start,2);b[4]=count;for(let j=0;j<count;j++){const ch=[10000+j,20000+j,30000+j,40000+j];if(uniform){samples.push({channels:ch});ch.forEach((v,k)=>b.writeUInt16LE(v,5+j*width+2*k));}else{samples.push({t_offset:Math.round((start+j)*P/n),left:ch,right:ch});b.writeUInt32LE(Math.round((start+j)*P/n),5+j*width);[...ch,...ch].forEach((v,k)=>b.writeUInt16LE(v,9+j*width+2*k));}}objects.push({op:uniform?'DATA_UNIFORM':'DATA',id:0,first_index:start,samples});buffers.push(b);}return {objects,buffers};}
const wire=[];
for(const n of [128,512,1024,2048])for(const uniform of [true,false]){if(!uniform&&n>1024)continue;const {objects,buffers}=nativeWire(n,uniform);wire.push({n,format:uniform?'compact-uniform':'legacy-timestamped',bytes_data_payload:buffers.reduce((n,b)=>n+b.length,0),chunks:buffers.length,
// Actual exported native object entry performs pack then unpack internally;
// buffer entry performs unpack only. Difference is not an encode benchmark.
native_pack_and_unpack:measure(()=>{for(const o of objects)check+=Protocol.Command.Trajectory(o).count;}),native_unpack:measure(()=>{for(const b of buffers)check+=Protocol.Command.Trajectory(b).count;})});}
// Proposed representations: CPU costs of fitting a scalar calibrated branch.
// Direct Chebyshev projection at roots, O(M*d); Fourier DFT O(M*H), no FFT claim.
const fit=[];for(const degree of [3,5,7,9,11]){const M=256;const project=()=>{const c=Array(degree+1).fill(0);for(let j=0;j<M;j++){const angle=Math.PI*(j+.5)/M,s=Math.cos(angle),v=g(s);for(let k=0;k<=degree;k++)c[k]+=v*Math.cos(k*angle)*(k?2:1)/M;}check+=c[0];return c;};const co=project();fit.push({method:'Chebyshev-direct-projection',degree,samples:M,...measure(project,20)});
const packed=Buffer.alloc(4*co.length);co.forEach((v,i)=>packed.writeFloatLE(v,4*i));fit.push({method:'proposed-coefficient-f32-wire-roundtrip',degree,bytes:packed.length,...measure(()=>{const b=Buffer.alloc(4*co.length);co.forEach((v,i)=>b.writeFloatLE(v,4*i));for(let i=0;i<co.length;i++)check+=b.readFloatLE(4*i);},100)});}
for(const H of [8,16,32,64]){fit.push({method:'analytic-saw-Fourier-coefficients',H,...measure(()=>{const co=new Float64Array(H);for(let k=1;k<=H;k++)co[k-1]=-2/(Math.PI*k);check+=co[0];},100)});const M=1024;fit.push({method:'calibrated-direct-Fourier-DFT',H,samples:M,...measure(()=>{const a=new Float64Array(H),b=new Float64Array(H);for(let j=0;j<M;j++){const p=j/M,v=g(2*p-1);for(let k=1;k<=H;k++){a[k-1]+=2*v*Math.cos(2*Math.PI*k*p)/M;b[k-1]+=2*v*Math.sin(2*Math.PI*k*p)/M;}}check+=a[0];},2)});}
const source=fileURLToPath(new URL('../modules/mirror-link/periodic.ts',import.meta.url));
const result={environment:{node:process.version,platform:process.platform,arch:process.arch,cpu:os.cpus()[0]?.model},source_sha256:crypto.createHash('sha256').update(readFileSync(source)).digest('hex'),compile,wire,fit,checksum:check,notes:['Host timings, not MCU timings. No device created or accessed.','Native object entry packs and then unpacks; buffer entry unpacks. No native encode-only API exposed.','All synthetic calibration; no actual calibration chain or USB/COBS transfer included.']};writeFileSync(out+'host-timings.json',JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result,null,2));
