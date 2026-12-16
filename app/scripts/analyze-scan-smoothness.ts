// Offline calibrated compiler study. Imports native Regression math only; never opens devices.
import fs from 'node:fs';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {compileEyeScanWaveform} from '../modules/mirror-link/independent-scan';
import {compilePeriodic} from '../modules/mirror-link/periodic';
import {scanDefinition, profileWindowMarkers, delayedProfileMarkers} from '../modules/mirror-link/scan-definition';
import {scanAngles} from '../modules/mirror-link/scan';
import {vergeToDistance} from '../lib/stereo';
import {channels,dac2volt,volt2dac} from '../lib/controller-codec';
const args=Object.fromEntries(process.argv.slice(2).reduce<string[][]>((pairs,value,index,all)=>index%2?pairs:[...pairs,[value,all[index+1]]],[]));
const out=args['--out'],store=args['--store'],snapshotPath=args['--snapshot'];
if(!out||!store||!snapshotPath)throw Error('Requires --snapshot SNAPSHOT_JSON --store FROZEN_STORE_DIR --out OUTPUT_DIR');
fs.mkdirSync(out,{recursive:true});
const require=createRequire(`${args['--project-root']}/package.json`),Regression=require('core/Regression');
const hash=(file:string)=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const controller=args['--controller-baseline']?JSON.parse(fs.readFileSync(args['--controller-baseline'],'utf8')):null;
const saved=JSON.parse(fs.readFileSync(snapshotPath,'utf8')).snapshot;
const records:Record<string,string>={};
for(const side of ['L','R']){
 const serial=String(saved.state.serials[side]);
 const matches=fs.readdirSync(`${store}/calibrate-extrinsic`).filter(name=>/^[a-f0-9]{32}\.json$/.test(name)).map(name=>JSON.parse(fs.readFileSync(`${store}/calibrate-extrinsic/${name}`,'utf8'))).filter(record=>record.inner?.kind==='extrinsic'&&record.outer?.associations?.some((a:any)=>a.cameraKey?.endsWith(`_${serial}`))).sort((a,b)=>Date.parse(b.outer.created)-Date.parse(a.outer.created));
 if(!matches.length)throw Error(`No frozen calibration record for ${side}`);
 records[side]=matches[0].id;
}
const models:any={},fits:any={},trim:any={};
const norm=(p:any)=>Math.hypot(p.x,p.y);
const sub=(a:any,b:any)=>({x:a.x-b.x,y:a.y-b.y});
const add=(a:any,b:any)=>({x:a.x+b.x,y:a.y+b.y});
const maxAbs=(p:any)=>Math.max(Math.abs(p.x),Math.abs(p.y));
const stats=(v:number[])=>{const s=[...v].sort((a,b)=>a-b);return{n:v.length,max:s.at(-1),p95:s[Math.floor(.95*(s.length-1))],median:s[Math.floor(.5*(s.length-1))],rms:Math.sqrt(v.reduce((a,b)=>a+b*b,0)/v.length)}};
const ss=saved.state,t=saved.telemetry,distance=vergeToDistance(ss.verge,ss.baseline),shift=ss.shift*Math.PI/180;
const anglePair=(offset:any)=>scanAngles(t.target_angle,offset,ss.baseline,distance,shift);
const base=anglePair({x:0,y:0});
for(const side of ['L','R']){
 const ds=JSON.parse(fs.readFileSync(`${store}/calibrate-extrinsic/${records[side]}.json`,'utf8')).inner.dataset;
 const A=ds.map((d:any)=>d.angle),V=ds.map((d:any)=>d.voltage),cfg={ply:[3,2,1,0],log:[],exp:[]};
 const av=new Regression(['x','y'],['x','y'],cfg).fit(A,V),va=new Regression(['x','y'],['x','y'],cfg).fit(V,A);models[side]=av;
 fits[side]={samples:ds.length,inSampleVoltageResidualV:stats(A.map((a:any,i:number)=>norm(sub(av.predict(a),V[i])))),inSampleAngleResidualRad:stats(V.map((v:any,i:number)=>norm(sub(va.predict(v),A[i]))))};
 let a=va.predict(t.volt[side]),inverseIterations=0,maxJacobianCondition=0;
 for(let step=0;step<8;step++){
  const v=av.predict(a),e=sub(t.volt[side],v),h=1e-7;
  if(norm(e)<1e-11)break;
  const dx=sub(av.predict({x:a.x+h,y:a.y}),v),dy=sub(av.predict({x:a.x,y:a.y+h}),v),det=dx.x*dy.y-dy.x*dx.y;
  const condition=Math.max(Math.abs(dx.x)+Math.abs(dy.x),Math.abs(dx.y)+Math.abs(dy.y))*Math.max(Math.abs(dy.y)+Math.abs(dy.x),Math.abs(dx.y)+Math.abs(dx.x))/Math.abs(det);
  if(!Number.isFinite(condition)||condition>1e10)throw Error('Ill-conditioned local static-calibration inverse');
  maxJacobianCondition=Math.max(maxJacobianCondition,condition);inverseIterations=step+1;
  a={x:a.x+h*(e.x*dy.y-e.y*dy.x)/det,y:a.y+h*(dx.x*e.y-dx.y*e.x)/det};
 }
 trim[side]=sub(a,side==='L'?base.l:base.r);
 fits[side].reconstructedCenterErrorV=norm(sub(av.predict(a),t.volt[side]));
 if(fits[side].reconstructedCenterErrorV>1e-8)throw Error('Static-calibration inverse failed to converge');
 fits[side].inverseIterations=inverseIterations;fits[side].maxJacobianCondition=maxJacobianCondition;
}
const volts=(offset:any)=>{const a=anglePair(offset);return{left:models.L.predict(add(a.l,trim.L)),right:models.R.predict(add(a.r,trim.R))}};
// Use an archived read-only bias when supplied; otherwise model the source's
// nominal 90 V default after its DAC-code round trip. No controller is queried.
const actualBias=controller?dac2volt(controller.bias):dac2volt(volt2dac(Number(args['--bias-volts']??90)));
if(!Number.isFinite(actualBias)||actualBias<0||actualBias>200)throw Error('Invalid archived controller bias');
const effectiveVoltageLimit=Math.max(0,Math.min(170,2*actualBias,2*(200-actualBias)));
const decode=(c:number[])=>({x:dac2volt(c[0])-dac2volt(c[1]),y:dac2volt(c[2])-dac2volt(c[3])});
const integerLerp=(a:number,b:number,elapsed:number,span:number)=>{const delta=b-a,step=Math.floor((Math.abs(delta)*elapsed+span/2)/span);return a+(delta<0?-step:step)};
const results:any=[];
for(const side of ['L','R'] as const){
 const p=ss.scan_profiles[side],wave=compileEyeScanWaveform(side,p,volts,{terminalEndpoint:true,uniform:true,voltageLimit:effectiveVoltageLimit}),samples=wave.samples,key=side==='L'?'left':'right',def=scanDefinition(p,0),P=wave.periodUs;
 const sign=p.scan_invert?-1:1;
 if(wave.compilation.saturated)throw Error('This comparison requires an unsaturated calibrated path');
 if(wave.compilation.backend!=='timestamped-lut')throw Error('This integer playback study expects timestamped LUTs; compact Q32 playback needs a separate model');
 const truth=(time:number)=>{const offset=def.offsetAt(time/P);return volts({x:offset.x*sign,y:offset.y*sign})[key]};
 const knots=def.triangleDurations?[def.triangleDurations[0]]:[];
 const markers=delayedProfileMarkers(p,profileWindowMarkers(p,0));
 const active=(time:number)=>markers.some(m=>((time-m.tOffsetUs+P*10)%P)<m.pulseUs);
 const inactivePrefix=[0];for(let time=0;time<P;time++)inactivePrefix.push(inactivePrefix[time]+(active(time)?0:1));
 const tableCodes=samples.map(s=>channels(s[key],actualBias,170));
 let index=0;
 const values=Array.from({length:P},(_,time)=>{
  while(index+1<samples.length&&samples[index+1].tOffsetUs<=time)index++;
  const a=samples[index],j=(index+1)%samples.length,b=samples[j],end=j?b.tOffsetUs:P,f=(time-a.tOffsetUs)/(end-a.tOffsetUs);
  const float={x:a[key].x+f*(b[key].x-a[key].x),y:a[key].y+f*(b[key].y-a[key].y)};
  const codes=tableCodes[index].map((v,k)=>v+f*(tableCodes[j][k]-v));
  const integer=tableCodes[index].map((v,k)=>integerLerp(v,tableCodes[j][k],time-a.tOffsetUs,end-a.tOffsetUs));
  return{truth:truth(time),float,endpointQuant:decode(codes),integer:decode(integer)};
 });
 const use=(time:number,dt=1)=>time+dt<P&&inactivePrefix[time+dt+1]===inactivePrefix[time]&&!knots.some(k=>time<=k&&time+dt>=k);
 const pointErrors:any={};
 for(const stage of ['float','endpointQuant','integer'] as const)pointErrors[stage]=stats(values.filter((_,time)=>use(time)).map(v=>maxAbs(sub(v[stage],v.truth))));
 const increments:any={};
 for(const dt of [1,10,20,40]){
  const useTimes=values.map((_,i)=>i).filter(i=>use(i,dt));
  const metrics:any={};
  for(const stage of ['float','endpointQuant','integer'] as const){
   let nearStationary=0;
   const errors=useTimes.flatMap(i=>{const desired=sub(values[i+dt].truth,values[i].truth),pred=sub(values[i+dt][stage],values[i][stage]);if(norm(desired)<1e-12){nearStationary++;return []}return [norm(sub(pred,desired))/norm(desired)*100]});
   metrics[stage]={...stats(errors),excludedNearStationary:nearStationary};
  }
  increments[dt]=metrics;
 }
 const jumps=[];
 for(let i=1;i<samples.length-1;i++){
  const time=samples[i].tOffsetUs;if(!use(time-1,2)||knots.some(k=>Math.abs(k-time)<2))continue;
  const a=samples[i-1],b=samples[i],c=samples[i+1];
  const before={x:(b[key].x-a[key].x)/(b.tOffsetUs-a.tOffsetUs),y:(b[key].y-a[key].y)/(b.tOffsetUs-a.tOffsetUs)};
  const after={x:(c[key].x-b[key].x)/(c.tOffsetUs-b.tOffsetUs),y:(c[key].y-b[key].y)/(c.tOffsetUs-b.tOffsetUs)};
  jumps.push(norm(sub(after,before))/norm(sub(values[time+1].truth,values[time].truth))*100);
 }
 const holds:any={};for(const dt of [10,20,40])holds[dt]=stats(values.map((v,i)=>use(i,dt)?maxAbs(sub(values[Math.floor(i/dt)*dt].integer,v.truth)):NaN).filter(Number.isFinite));
 if(pointErrors.float.max>wave.compilation.estimatedMaxErrorVolts+1e-9)throw Error('Dense interpolation error exceeds archived/compiler estimate');
 const archived=t.scan_eyes?.[side]?.compilation;
 if(archived&&(archived.sampleCount!==wave.compilation.sampleCount||Math.abs(archived.estimatedMaxErrorVolts-wave.compilation.estimatedMaxErrorVolts)>1e-9))throw Error('Reconstructed compiler metadata differs from archived run');
 const ranges:Record<string,number>={};for(const axis of ['x','y'] as const)ranges[axis]=Math.max(...samples.map(s=>s[key][axis]))-Math.min(...samples.map(s=>s[key][axis]));
 const activeSlope=stats(values.flatMap((v,i)=>use(i)?[maxAbs(sub(values[i+1].truth,v.truth))]:[]));
 results.push({side,profile:p,periodUs:P,rangeV:ranges,activeCommandSlopeMaxAxisVoltsPerUs:activeSlope,compilation:wave.compilation,activePointMaxAxisErrorV:pointErrors,activeFiniteDisplacementRelativeErrorPct:increments,regularKnotSlopeJumpPct:stats(jumps),heldCommandCombinedMaxAxisErrorV:holds});
 fs.writeFileSync(`${out}/${side}-compiled.json`,JSON.stringify({profile:p,samples,metadata:wave.compilation}));
}
fs.writeFileSync(`${out}/compiler-baseline.json`,JSON.stringify({provenance:{snapshotPath,store,records,inputSha256:{snapshot:hash(snapshotPath),calibrations:Object.fromEntries(Object.entries(records).map(([side,id])=>[side,hash(`${store}/calibrate-extrinsic/${id}.json`)])),compiler:hash(`${args['--project-root']}/app/modules/mirror-link/periodic.ts`)},controllerReadback:controller,mode:'Offline reconstruction of active-center A2V path; local Newton inverse matches saved voltage, no dynamic inverse; no hardware access',actualBias},fits,trim,results},null,2));
console.log(JSON.stringify(results,null,2));
