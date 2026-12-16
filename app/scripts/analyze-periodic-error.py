#!/usr/bin/env python3
"""Read-only numerical representation study. Requires numpy + matplotlib; no device I/O.
Run: python3 app/scripts/analyze-periodic-error.py
Output: app/.dist/periodic-error-analysis/{numerics.json,errors.png,alternatives.png}
"""
from pathlib import Path
import json, os, platform
import numpy as np
OUT = Path(__file__).resolve().parents[1] / '.dist/periodic-error-analysis'
OUT.mkdir(parents=True, exist_ok=True)
os.environ.setdefault('MPLCONFIGDIR', str(OUT / 'mpl-cache'))
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
P = 100003
PH = np.arange(2**18, dtype=float) / 2**18
HS = [8, 16, 32, 64]

def shape(name, p):
    if name == 'ellipse':
        return np.stack([np.cos(2*np.pi*p), .5*np.sin(2*np.pi*p)], -1), np.stack([-2*np.pi*np.sin(2*np.pi*p), np.pi*np.cos(2*np.pi*p)], -1)
    if name == 'saw':
        return (2*p-1)[...,None], np.full(p.shape+(1,), 2.)
    r = float(name[8:])/100 if name != 'triangle' else .5
    return np.where(p<r, -1+2*p/r, 1-2*(p-r)/(1-r))[...,None], np.where(p<r, 2/r, -2/(1-r))[...,None]

def coeff(name, H):
    a,b=np.zeros((H,2 if name=='ellipse' else 1)),np.zeros((H,2 if name=='ellipse' else 1))
    k=np.arange(1,H+1)
    if name=='ellipse': a[0,0]=1; b[0,1]=.5
    elif name=='saw': b[:,0]=-2/(np.pi*k)
    else:
        r=float(name[8:])/100 if name!='triangle' else .5
        a[:,0]=-(1-np.cos(2*np.pi*k*r))/(np.pi*k)**2/(r*(1-r))
        b[:,0]=np.sin(2*np.pi*k*r)/(np.pi*k)**2/(r*(1-r))
    return a,b

def evaluate(p,a,b,derivative=False):
    y=np.zeros((len(p),a.shape[1]))
    for k,(aa,bb) in enumerate(zip(a,b),1):
        angle=2*np.pi*k*p
        if derivative: y+=2*np.pi*k*(-np.sin(angle)[:,None]*aa+np.cos(angle)[:,None]*bb)
        else: y+=np.cos(angle)[:,None]*aa+np.sin(angle)[:,None]*bb
    return y

def fp32(p,a,b):
    # Model the benchmark's scalar float32 recurrence, no FMA; libm/platform
    # differences are not claimed to reproduce ARM sinf/cosf bit for bit.
    angle=np.float32(2*np.pi)*np.float32(p)
    c=np.cos(angle); s=np.sin(angle); ch=c.copy(); sh=s.copy()
    y=np.zeros((len(p),a.shape[1]),np.float32)
    for aa,bb in zip(a.astype('f'),b.astype('f')):
        y=np.float32(y+np.float32(ch[:,None]*aa+sh[:,None]*bb))
        nxt=np.float32(ch*c-sh*s); sh=np.float32(sh*c+ch*s); ch=nxt
    return y.astype(float)

def stats(err):
    e=np.linalg.norm(err,axis=-1) if err.ndim>1 else np.abs(err)
    return {'rms':float(np.sqrt(np.mean(e*e))), 'max':float(np.max(e))}

def active(name,p):
    if name.startswith('triangle'):
        r=float(name[8:])/100 if name!='triangle' else .5
        return ((p>=.1*r)&(p<=.9*r))|((p>=r+.1*(1-r))&(p<=r+.9*(1-r)))
    return (p>=.1)&(p<=.9)

rows=[]; traces={}
for name in ['ellipse','triangle','triangle90','triangle99','saw']:
    truth,dt=shape(name,PH); mask=active(name,PH)
    # Derivative is undefined at corners/reset. Remove these points in the
    # full regular-derivative metric; no impulse or finite reset speed claimed.
    regular=np.ones(len(PH),bool)
    if name!='ellipse': regular[0]=False
    if name.startswith('triangle'): regular &= abs(PH-(float(name[8:])/100 if name!='triangle' else .5)) > 1e-14
    speedscale=float(np.max(np.linalg.norm(dt,axis=-1)))
    for H in HS:
        a,b=coeff(name,H); pred=evaluate(PH,a,b); dp=evaluate(PH,a,b,True)
        row={'shape':name,'H':H,'position_full_pct':stats((pred-truth)/2*100), 'position_active_pct':stats((pred-truth)[mask]/2*100),
             'velocity_full_pct':stats((dp-dt)[regular]/speedscale*100), 'velocity_active_pct':stats((dp-dt)[mask]/speedscale*100),
             'velocity_active_local_speed_pct':stats((dp-dt)[mask]/np.linalg.norm(dt[mask],axis=-1)[:,None]*100),
             'speed_active_pct':stats((np.linalg.norm(dp,axis=-1)-np.linalg.norm(dt,axis=-1))[mask]/speedscale*100),
             'fp32_coeff_extra_pct':stats((evaluate(PH,a.astype('f').astype(float),b.astype('f').astype(float))-pred)/2*100),
             'fp32_recurrence_extra_pct':stats((fp32(PH,a,b)-pred)/2*100)}
        if name=='saw': row['overshoot_above_endpoint_pct_sweep']=float(max(0,np.max(pred)-1)/2*100)
        rows.append(row)
        if H in [8,64]: traces[name,H]=pred[:,0]

# Clearly synthetic calibrated voltage along one monotone angular branch.
# g' >= 40*(1-.24-.09)>0 on [-1,1]. This is NOT a measured mirror model.
def g(s): return 40*(s+.12*s*s+.08*s**3+.03*np.sin(3*s))
def gp(s): return 40*(1+.24*s+.24*s*s+.09*np.cos(3*s))
q=np.linspace(0,1,131073); s=2*q-1; truth=g(s); deriv=2*gp(s)

def pchip_slopes(x,y):
    h=np.diff(x); d=np.diff(y)/h; m=np.zeros(len(x))
    for i in range(1,len(x)-1):
        if d[i-1]*d[i]>0:
            w1=2*h[i]+h[i-1]; w2=h[i]+2*h[i-1]
            m[i]=(w1+w2)/(w1/d[i-1]+w2/d[i])
    for end,hi,hj,di,dj in [(0,h[0],h[1],d[0],d[1]),(-1,h[-1],h[-2],d[-1],d[-2])]:
        v=((2*hi+hj)*di-hi*dj)/(hi+hj)
        m[end]=0 if v*di<=0 else (3*di if di*dj<0 and abs(v)>3*abs(di) else v)
    return m

def hermite(x,y,m,t):
    i=np.clip(np.searchsorted(x,t,side='right')-1,0,len(x)-2); h=x[i+1]-x[i]; z=(t-x[i])/h
    A=2*y[i]-2*y[i+1]+h*(m[i]+m[i+1]); B=-3*y[i]+3*y[i+1]-h*(2*m[i]+m[i+1]); C=h*m[i]
    return ((A*z+B)*z+C)*z+y[i], (3*A*z*z+2*B*z+C)/h

def add_alt(method,n,pred,dp,bytes_,**extra):
    alternatives.append({'method':method,'order_or_knots':n,'max_error_V':stats(pred-truth)['max'],'rms_error_V':stats(pred-truth)['rms'],
                         'active_max_error_V':stats((pred-truth)[(q>=.1)&(q<=.9)])['max'],
                         'max_velocity_error_pct':stats((dp-deriv)/np.max(deriv)*100)['max'], 'active_max_velocity_error_pct':stats(((dp-deriv)/np.max(deriv)*100)[(q>=.1)&(q<=.9)])['max'], 'active_max_local_velocity_error_pct':stats(((dp-deriv)/np.abs(deriv)*100)[(q>=.1)&(q<=.9)])['max'], 'active_rms_velocity_error_pct':stats(((dp-deriv)/np.max(deriv)*100)[(q>=.1)&(q<=.9)])['rms'], 'payload_bytes_per_eye':bytes_,**extra})
alternatives=[]
for n in [8,16,32,64,128,256,512,1024,2048]:
    x=np.linspace(0,1,n); y=g(2*x-1); i=np.minimum(np.searchsorted(x,q,side='right')-1,n-2); i=np.maximum(i,0)
    pred=np.interp(q,x,y); dp=(y[i+1]-y[i])/(x[i+1]-x[i])
    add_alt('branch-uniform-linear-with-explicit-reset',n,pred,dp,8*n)
    if n<=128:
        pred,dp=hermite(x,y,pchip_slopes(x,y),q)
        add_alt('branch-PCHIP-with-explicit-reset',n,pred,dp,4*4*(n-1)*2+4*n)
for degree in [3,5,7,9,11]:
    nodes=np.cos(np.pi*(np.arange(256)+.5)/256)
    co=np.polynomial.chebyshev.chebfit(nodes,g(nodes),degree)
    pred=np.polynomial.chebyshev.chebval(s,co); dp=2*np.polynomial.chebyshev.chebval(s,np.polynomial.chebyshev.chebder(co))
    pred32=np.polynomial.chebyshev.chebval(s.astype('f'),co.astype('f')).astype(float)
    dacpair=(np.floor((90+pred32/2)*65535/200)-np.floor((90-pred32/2)*65535/200))*200/65535
    add_alt('branch-Chebyshev-with-explicit-reset',degree,pred,dp,4*2*(degree+1),minimum_derivative=float(np.min(dp)),fp32_coeff_and_evaluation_extra_V=stats(pred32-pred)['max'],fp32_total_max_error_V=stats(pred32-truth)['max'],fp32_plus_differential_DAC_max_error_V=stats(dacpair-truth)['max'],differential_DAC_increment_max_V=stats(dacpair-pred32)['max'])
# Adaptive midpoint refinement probes 1/4,1/2,3/4 then verifies dense domain.
for tol in [.01,.003,.001]:
    x=[0.,1.]
    for iteration in range(20):
        new=[]
        for lo,hi in zip(x[:-1],x[1:]):
            z=lo+(hi-lo)*np.array([.25,.5,.75]); err=abs(g(2*z-1)-np.interp(z,[lo,hi],g(2*np.array([lo,hi])-1)))
            if np.max(err)>tol:new.append((lo+hi)/2)
        if not new:break
        x=sorted(x+new)
    x=np.array(x); y=g(2*x-1); pred=np.interp(q,x,y); i=np.clip(np.searchsorted(x,q,side='right')-1,0,len(x)-2);dp=(y[i+1]-y[i])/(x[i+1]-x[i])
    add_alt('adaptive-linear-with-explicit-reset',len(x),pred,dp,12*len(x),probe_tolerance_V=tol)
# Isolate discontinuity and endpoint slope mismatch analytically, then Fourier
# fit only the smooth residual. g(s)=40*(s+.12s²+.08s³+.03sin(3s)).
# Remove cubic Hermite bridge; residual and its first derivative match at wrap.
end=np.array([g(-1),g(1)]); slope=2*np.array([gp(-1),gp(1)])
bridge,bderiv=hermite(np.array([0.,1.]),end,slope,q)
qp=np.arange(2**16)/2**16; br,_=hermite(np.array([0.,1.]),end,slope,qp); residual=g(2*qp-1)-br
fft=np.fft.rfft(residual)/len(residual)
for H in HS:
    a=(2*fft[1:H+1].real)[:,None]; b=(-2*fft[1:H+1].imag)[:,None]
    pred=bridge+fft[0].real+evaluate(q,a,b)[:,0];dp=bderiv+evaluate(q,a,b,True)[:,0]
    add_alt('explicit-cubic-reset-plus-residual-Fourier',H,pred,dp,4*2*(5+2*H))

# Timestamp rounding is not itself error when sample values are evaluated at
# actual rounded times. Compare correctly rounded vs ideal grid interpolation.
time_rows=[]
p=np.arange(P)/P
for n in [128,512,2048]:
    exact=np.arange(n+1)/n; rounded=np.floor(np.arange(n+1)*P/n+.5)/P
    val=lambda t: 40*np.sin(2*np.pi*t)
    yi=np.interp(p,exact,val(exact)); yr=np.interp(p,rounded,val(rounded))
    time_rows.append({'N':n,'extra_due_to_rounded_knots_V':stats(yr-yi),'rounded_LUT_error_V':stats(yr-val(p)), 'max_knot_time_shift_us':float(np.max(abs(rounded-exact))*P)})
# DAC truncation separately from interpolation on quantized samples.
x=np.arange(512+1)/512; v=lambda t:90+20*np.sin(2*np.pi*t)
codes=np.floor(v(x)*65535/200); ideal=np.interp(p,x,v(x)); quantized=np.interp(p,x,codes)*200/65535
# This floating nearest interpolation isolates final integer rounding from
# initial flooring; Q32 fraction error is bounded separately in the report.
rounded_codes=np.floor(np.interp(p,x,codes)+.5)*200/65535
dac={'lsb_V':200/65535,'initial_truncation_max_V':float(np.max(abs(codes*200/65535-v(x)))),
     'interpolated_quantization_vs_unquantized_V':stats(quantized-ideal),'rounded_integer_interpolation_extra_V':stats(rounded_codes-quantized)}
import time
def timing(fn):
    for _ in range(10):fn()
    v=[]
    for _ in range(41):
        t=time.perf_counter();fn();v.append((time.perf_counter()-t)*1000)
    return {'median_ms':float(np.median(v)), 'p95_ms':float(np.percentile(v,95))}
fit_timings=[]
for N in [1024,4096]:
    ft=np.arange(N)/N;fv=g(2*ft-1)
    fit_timings.append({'method':'numpy-rFFT-precomputed-calibrated-values','samples':N,**timing(lambda:np.fft.rfft(fv))})
for N in [16,32,128]:
    hx=np.linspace(0,1,N);hy=g(2*hx-1)
    fit_timings.append({'method':'python-PCHIP-slopes-precomputed-calibrated-values','samples':N,**timing(lambda:pchip_slopes(hx,hy))})
result={'fit_timings':fit_timings,'method':{'samples':len(PH),'period_us':P,'position_normalization':'100*Euclidean error / full major sweep 2; scalar sweep [-1,1]',
                 'active_window':'10%-90% of each continuous branch; ellipse phase .1-.9',
                 'velocity_normalization':'100*vector derivative error / maximum exact regular speed; derivatives at corners excluded',
                 'synthetic_calibration':'g(s)=40*(s+.12*s^2+.08*s^3+.03*sin(3*s)) V; not measured; per-eye byte assumptions in report',
                 'environment':{'python':platform.python_version(),'numpy':np.__version__}},
        'fourier':rows,'synthetic_alternatives':alternatives,'timestamp_rounding':time_rows,'DAC':dac,
        'one_us_reset':[{'period_us':period,'integer_us_max_error_pct_sweep':100/period,'continuous_max_sup_pct_sweep':100.,'continuous_rms_pct_sweep':100/np.sqrt(3*period)} for period in [10000,100003,2000000]]}
# Independent Parseval check for the saw position RMS.
for row in rows:
    if row['shape']=='saw':
        h=row['H']; expected=100*np.sqrt((np.pi**2/6-sum(1/k**2 for k in range(1,h+1)))/(2*np.pi**2))
        assert abs(row['position_full_pct']['rms']-expected)<2e-6
(OUT/'numerics.json').write_text(json.dumps(result,indent=2)+'\n')
fig,ax=plt.subplots(2,2,figsize=(11,7),layout='constrained')
for name,color in [('triangle','#1778aa'),('saw','#d85c35')]:
    rr=[r for r in rows if r['shape']==name]
    ax[0,0].loglog(HS,[r['position_full_pct']['rms'] for r in rr],'-o',label=name,color=color)
    ax[0,1].loglog(HS,[r['position_active_pct']['max'] for r in rr],'-o',label=name,color=color)
for h in [8,64]:
    ax[1,0].plot(PH[::128],traces['saw',h][::128],label=f'H={h}')
    ax[1,1].plot(PH[::128],traces['triangle',h][::128],label=f'H={h}')
ax[1,0].plot(PH[::128],shape('saw',PH[::128])[0][:,0],'k--',label='ideal')
ax[1,1].plot(PH[::128],shape('triangle',PH[::128])[0][:,0],'k--',label='ideal')
for a,title in zip(ax.flat,['Full-period RMS (% of full sweep)','Active-window max (% of full sweep)','Saw: reset cannot be uniformly approximated','Triangle: corners round, positions converge']):
    a.set_title(title);a.grid(alpha=.25);a.legend()
ax[0,0].set_xlabel('highest harmonic');ax[0,1].set_xlabel('highest harmonic')
ax[1,0].set_xlabel('phase');ax[1,1].set_xlabel('phase')
fig.savefig(OUT/'errors.png',dpi=160);plt.close(fig)
fig,ax=plt.subplots(figsize=(10,5),layout='constrained')
for method in sorted(set(r['method'] for r in alternatives)):
    rr=[r for r in alternatives if r['method']==method]
    ax.loglog([r['payload_bytes_per_eye'] for r in rr],[r['max_error_V'] for r in rr],'-o',label=method.replace('-with-explicit-reset',''))
ax.axhline(.003,color='k',linestyle='--',label='3 mV compiler target')
ax.set(xlabel='Proposed payload bytes / eye (metadata excluded)',ylabel='Maximum calibrated branch error (V)',title='Synthetic monotone calibration; reset represented separately')
ax.grid(alpha=.25);ax.legend(fontsize=8);fig.savefig(OUT/'alternatives.png',dpi=160)
print(json.dumps({'output':str(OUT),'fourier_rows':len(rows),'alternative_rows':len(alternatives)}))
