#!/usr/bin/env python3
"""Plot one matched TT1 quiet/load pair per RX mode; no hardware/API access."""
import argparse,json,os
from pathlib import Path

def main():
    p=argparse.ArgumentParser();p.add_argument('--analysis',type=Path,required=True);p.add_argument('--out',type=Path,required=True);args=p.parse_args();args.out.mkdir(parents=True,exist_ok=True)
    os.environ.setdefault('MPLCONFIGDIR',str(args.out/'mpl-cache'))
    import numpy as np
    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt
    data=json.loads(args.analysis.read_text());rows={}
    for mode in ['unbounded','bounded']:
        for condition in ['quiet','load']:
            candidates=[w for w in data['selectedWindows'] if w.get('rx',{}).get('mode')==mode and w['condition']==condition and w['usable']]
            if len(candidates)!=1:raise ValueError(f'Expected one usable {mode}/{condition} window')
            rows[mode,condition]=candidates[0]
    fig,axes=plt.subplots(1,2,figsize=(10,4),layout='constrained');colors={'unbounded':'#a55035','bounded':'#267a9a'}
    x=np.arange(2)
    for mode,offset in [('unbounded',-.18),('bounded',.18)]:
        values=[rows[mode,c]['distributions']['apply_interval']['maxUs'] for c in ['quiet','load']]
        axes[0].bar(x+offset,values,.34,color=colors[mode],label=mode.title())
        for xx,value in zip(x+offset,values):axes[0].text(xx,value+3,f'{value:.3f}',ha='center',fontsize=9)
    axes[0].set_xticks(x,['Quiet','6,016 reads / 188 bursts']);axes[0].set_ylabel('Observed maximum APPLY gap (µs)');axes[0].set_ylim(0,195);axes[0].set_title('Cadence tail in matched ~20 s windows');axes[0].legend(fontsize=9)
    thresholds=[16384,32768,65536];x=np.arange(3)
    for mode,offset in [('unbounded',-.18),('bounded',.18)]:
        dist=rows[mode,'load']['distributions']['apply_interval'];tails=[next(t for t in dist['histogramUpperThresholdExceedances'] if t['upperInclusiveCycles']==threshold) for threshold in thresholds];values=[t['fractionAbove']*100 for t in tails]
        axes[1].bar(x+offset,values,.34,color=colors[mode])
        for xx,value,tail in zip(x+offset,values,tails):axes[1].text(xx,value+.003,f"{tail['countAbove']:,}",ha='center',fontsize=9)
    axes[1].set_xticks(x,['>27.307 µs','>54.613 µs','>109.227 µs']);axes[1].set_ylabel('Loaded intervals above threshold (%)');axes[1].set_ylim(0,.15);axes[1].set_title('Exact histogram exceedance counts labeled')
    for ax in axes:ax.grid(axis='y',alpha=.2);ax.set_axisbelow(True)
    fig.suptitle('v2 capture-loaded timing: unbounded versus bounded active reads',fontsize=12)
    fig.text(.5,-.035,'One quiet/load window per firmware image. Observed maxima are not hard bounds; physical optical smoothness was not measured.',ha='center',fontsize=9)
    for suffix in ['png','svg']:fig.savefig(args.out/f'v2-cadence-comparison.{suffix}',dpi=180,bbox_inches='tight')
    plt.close(fig);print(args.out/'v2-cadence-comparison.png')
if __name__=='__main__':main()
