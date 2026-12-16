#!/usr/bin/env python3
"""Plot an offline compiler study and optionally measure saved U8 QR previews.
No device/API access. Requires numpy, Pillow, matplotlib; OpenCV only for previews.
Observed transition gaps are never relabelled or divided into presumed chips.
"""
from pathlib import Path
import argparse,json,os
import numpy as np

def summary(values):
    a=np.asarray(values,float);a=a[np.isfinite(a)]
    return None if not len(a) else dict(n=len(a),median=float(np.median(a)),p95=float(np.percentile(a,95)),min=float(a.min()),max=float(a.max()),cv=float(a.std()/max(abs(a.mean()),1e-12)))

def peaks(row):
    s=np.convolve(row,[.25,.5,.25],mode='same');out=[]
    for x in range(5,len(row)-5):
        if s[x]<max(70,s.max()*.4) or s[x]<s[x-1] or s[x]<=s[x+1]:continue
        if out and x-out[-1]<25:
            if s[x]>s[out[-1]]:out[-1]=x
        else:out.append(x)
    return out

def transitions(profile):
    lo,hi=np.percentile(profile,[10,90]);z=(profile-lo)/max(1,hi-lo)
    if hi-lo<20:return []
    state=z[0]>.5;out=[]
    for i in range(1,len(z)):
        if (state and z[i]<.35) or (not state and z[i]>.65):
            direction=-1 if state else 1;j=i-1
            while j>0 and direction*(z[j]-.5)>0:j-=1
            if z[j+1]!=z[j]:out.append(float(j+(.5-z[j])/(z[j+1]-z[j])))
            state=not state
    return out

def optical(file):
    import cv2
    from PIL import Image
    rgb=np.asarray(Image.open(file))[:,:,:3];im=rgb.max(2).astype(np.float32);h,w=im.shape
    lines=cv2.HoughLinesP(cv2.Canny(im.astype('uint8'),60,120),1,np.pi/1800,60,minLineLength=120,maxLineGap=10)
    slopes=[]
    for x1,y1,x2,y2 in [] if lines is None else lines[:,0]:
        if abs(y2-y1)>100 and abs((x2-x1)/(y2-y1))<.6:slopes.append((x2-x1)/(y2-y1))
    if len(slopes)<4:raise ValueError(f'Insufficient long intensity ridges: {file}')
    slope=float(np.median(slopes));candidates=[]
    for y in range(100,h-100,10):
        pp=peaks(im[y-2:y+3].mean(0));candidates.append((len(pp),-abs(y-120),y,pp))
    _,_,ref,seeds=max(candidates);ys=np.arange(h,dtype=float);rows=[];edges=[]
    for seed in seeds:
        ridge=seed+slope*(ys-ref);fit=None
        for iteration in range(3):
            xx=ridge[:,None]+np.arange(-10,11)[None,:]
            band=cv2.remap(im,xx.astype('float32'),np.broadcast_to(ys[:,None],xx.shape).astype('float32'),cv2.INTER_LINEAR,borderMode=cv2.BORDER_CONSTANT)
            weights=np.maximum(0,band-np.percentile(band,15,axis=1)[:,None]);den=weights.sum(1)
            center=(weights*xx).sum(1)/np.maximum(den,1e-9)
            valid=(den>500)&(band.max(1)>100)&(abs(center-ridge)<7)&(ridge>12)&(ridge<w-12)
            if valid.sum()<h*.35:break
            fit=np.polyfit(ys[valid]-h/2,center[valid],2);ridge=np.polyval(fit,ys-h/2)
        if fit is None or valid.sum()<h*.35:continue
        profile=np.max([cv2.remap(im,(ridge+offset).astype('float32')[None,:],ys.astype('float32')[None,:],cv2.INTER_LINEAR).reshape(-1) for offset in [-1,0,1]],axis=0)
        ee=transitions(profile);edges.extend(ee)
        residual=np.sqrt(np.mean((center[valid]-ridge[valid])**2))
        rows.append(dict(x_mid=float(fit[2]),slope_dx_dy=float(fit[1]),curvature_dx_dy2=float(2*fit[0]),visible_chord_sag_px=float(abs(fit[0])*np.ptp(ys[valid])**2/4),fit_rms_px=float(residual),transitions=len(ee)))
    density=np.zeros(h)
    for edge in edges:
        yy=np.arange(max(0,int(edge)-10),min(h,int(edge)+11));density[yy]+=np.exp(-.5*((yy-edge)/3)**2)
    bands=[]
    for y in range(20,h-20):
        if density[y]<max(5,density.max()*.2) or density[y]<density[y-1] or density[y]<=density[y+1]:continue
        if bands and y-bands[-1]<15:
            if density[y]>density[bands[-1]]:bands[-1]=y
        else:bands.append(y)
    central=[y for y in bands if 190<y<h-130]
    return dict(image=str(file),provenance='Saved max-RGB U8 intensity only; no decoded matrix, confidence, inferred pitch or geometric tile used',ridge_count=len(rows),orientation_dx_dy=slope,detected_normal_ridge_separation_px=summary(np.diff(sorted(r['x_mid'] for r in rows))/np.sqrt(1+slope*slope)),ridge_sag_px=summary([r['visible_chord_sag_px'] for r in rows]),ridge_fit_rms_px=summary([r['fit_rms_px'] for r in rows]),ridge_curvature_per_px=summary([r['curvature_dx_dy2'] for r in rows]),observed_transition_bands_y=central,observed_unlabelled_transition_gaps_px=np.diff(central).tolist(),preview_clip255_lit_fraction=float(np.mean(im[im>90]>=255)),caution='Transition gaps can span multiple unknown QR chip runs. No chip-pitch CV, physical velocity, transfer function or sensor-saturation claim follows from this U8 rectified/flipped preview. Ridge curvature can include rectification, flare, array placement and motion.')

def main():
    p=argparse.ArgumentParser();p.add_argument('--analysis',type=Path,required=True);p.add_argument('--out',type=Path,required=True);p.add_argument('--captures',nargs='*',type=Path,default=[]);args=p.parse_args();args.out.mkdir(parents=True,exist_ok=True)
    os.environ.setdefault('MPLCONFIGDIR',str(args.out/'mpl-cache'))
    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt
    data=json.loads(args.analysis.read_text());fig,ax=plt.subplots(figsize=(9,4.8),layout='constrained');labels=['Float LUT','Endpoint codes','Integer interpolation','20 µs held command\n(model)'];x=np.arange(4)
    for side,delta,color in [('L',-.18,'#2878b5'),('R',.18,'#d66a28')]:
        r=next(r for r in data['results'] if r['side']==side);e=r['activePointMaxAxisErrorV'];values=[e[k]['max']*1000 for k in ['float','endpointQuant','integer']]+[r['heldCommandCombinedMaxAxisErrorV']['20']['max']*1000]
        ax.bar(x+delta,values,.34,label=side,color=color)
        for xx,value in zip(x+delta,values):ax.text(xx,value*1.12,f'{value:.3g}',ha='center',va='bottom',fontsize=9)
    ax.set_yscale('log');ax.set_ylim(.01,150);ax.set_xticks(x,labels);ax.set_ylabel('Maximum per-axis command error (mV)');ax.set_title('Current exposed scan portions: numerical command error');ax.legend(title='Eye',ncols=2);ax.grid(axis='y',alpha=.2);ax.set_axisbelow(True)
    fig.text(.5,-.025,'Offline calibrated playback model. Intentional reversal/reset excluded. No measured mirror transfer function.',ha='center',fontsize=9)
    fig.savefig(args.out/'command-error-comparison.png',dpi=170,bbox_inches='tight');plt.close(fig)
    reports=[]
    for directory in args.captures:
        for side in ['left','right']:reports.append(optical(directory/(side+'.png')))
    if reports:(args.out/'optical-baseline.json').write_text(json.dumps(dict(measurements=reports),indent=2)+'\n')
    print(json.dumps({'figure':str(args.out/'command-error-comparison.png'),'opticalImages':len(reports)}))
if __name__=='__main__':main()
