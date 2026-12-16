import { describe, expect, it } from "vitest";
import { pumpLatestFrames } from "@orchestrator/vision-pump";

describe("latest-frame decoder scheduling", () => {
  it("capture advances during slow decode; result credit bounds reads and next snapshot is latest", async () => {
    const latest = new Uint8Array([1]);
    let sequence = 1;
    let running = true;
    let pending = false;
    let reads = 0;
    let now = 0;
    const seen: number[] = [];
    const delays: number[] = [];
    let finish!: () => void;
    const slow = new Promise<void>((resolve) => { finish = resolve; });
    const pumping = pumpLatestFrames({
      running: () => running,
      ready: () => !pending,
      read: () => { reads++; return { seq: sequence, pixels: latest.slice() }; },
      hasFrame: () => true,
      process: async (snapshot) => {
        seen.push(snapshot.seq);
        if (seen.length === 1) {
          await slow;
          expect(snapshot.pixels[0]).toBe(1);
        } else running = false;
        pending = true;
      },
      tick: () => {},
      now: () => now,
      idleMs: 2,
      minIntervalMs: 100,
      delay: async (ms) => {
        delays.push(ms);
        now += ms;
        if (ms === 2) {
          expect(reads).toBe(1);
          latest[0] = ++sequence;
          if (sequence === 12) pending = false;
        }
      },
    });
    // No decoder permission is needed to publish while computation is suspended.
    for (sequence = 2; sequence <= 10; sequence++) latest[0] = sequence;
    sequence = 10;
    expect(reads).toBe(1);
    expect(seen).toEqual([1]);
    finish();
    await pumping;
    expect(seen).toEqual([1, 12]);
    expect(reads).toBe(2);
    expect(delays).toContain(100);
  });
});


it("a stalled eye cannot block its peer or capture publication, and each credit bounds its own reads",async()=>{
 let sequence=1;
 const latest=new Uint8Array([1]);
 let finishLeft!:()=>void;
 const blocked=new Promise<void>(r=>{finishLeft=r;});
 const leftSeen:number[]=[],rightSeen:number[]=[];
 let leftRun=true,rightRun=true,leftCredit=true,rightCredit=true;
 const common={hasFrame:()=>true,tick:()=>{},idleMs:2,minIntervalMs:100};
 const left=pumpLatestFrames({...common,running:()=>leftRun,ready:()=>leftCredit,
  read:()=>({seq:sequence,pixels:latest.slice()}),
  process:async frame=>{leftSeen.push(frame.seq);if(leftSeen.length===1){await blocked;expect(frame.pixels[0]).toBe(1);}else leftRun=false;leftCredit=false;},
  delay:async()=>{leftCredit=true;},
 });
 const right=pumpLatestFrames({...common,running:()=>rightRun,ready:()=>rightCredit,
  read:()=>({seq:sequence,pixels:latest.slice()}),
  process:async frame=>{rightSeen.push(frame.seq);rightCredit=false;if(rightSeen.length===3)rightRun=false;},
  delay:async()=>{latest[0]=++sequence;rightCredit=true;},
 });
 await right;
 expect(rightSeen).toEqual([1,2,3]);
 expect(sequence).toBe(4);
 expect(leftSeen).toEqual([1]);
 finishLeft();await left;
 expect(leftSeen).toEqual([1,4]);
});
