import type { RingReadout } from './ring-code';
/** Per-eye generations prevent a completed old worker tick from crossing a
 * profile/enable transition. Other eyes retain their current result. */
export class DecoderEpoch {
  private keys: Record<string,string> = {};
  private revisions: Record<string,number> = {};
  update(side: string, key: string): boolean {
    if(this.keys[side]===key)return false;
    this.keys[side]=key;this.revisions[side]=(this.revisions[side]??0)+1;
    return true;
  }
  revision(side: string): number { return this.revisions[side]??0; }
  accepts(side: string, readout: RingReadout|undefined, mode: string): boolean {
    return !!readout?.source && readout.source.role===side && readout.source.profileRevision===this.revision(side) && readout.source.scanMode===mode;
  }
  invalidate(side?: string): void {
    const sides=side===undefined?Object.keys(this.revisions):[side];
    for(const eye of sides){delete this.keys[eye];this.revisions[eye]=(this.revisions[eye]??0)+1;}
  }
}
