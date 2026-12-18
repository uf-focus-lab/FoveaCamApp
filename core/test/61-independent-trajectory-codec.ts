// Native wire compatibility for v2.3 per-eye lanes. No hardware required.
import assert from "node:assert/strict";
import { Protocol } from "core/Controller";

for (const [field, bit] of [["left_only", 2], ["right_only", 4]] as const) {
  const value = Protocol.Command.Trajectory({
    op: "BEGIN", id: 1, sample_count: 17, period: 123456,
    [field]: true, step: true,
  });
  assert.equal(value.flags, bit | 1);
  assert.equal(value[field], true);
  assert.equal(value.period, 123456);
  assert.equal(value.cubic, false);
  // Decode the actual nine-byte BEGIN layout (old synchronized wire unchanged).
  const bytes = Buffer.alloc(9);
  bytes[0] = 0; bytes[1] = 1;
  bytes.writeUInt16LE(17, 2); bytes.writeUInt32LE(123456, 4); bytes[8] = bit;
  const decoded = Protocol.Command.Trajectory(bytes);
  assert.equal(decoded[field], true);
  assert.equal(decoded.flags, bit);
}
assert.throws(() => Protocol.Command.Trajectory({op: "BEGIN", id: 0, sample_count: 1, period: 100}), /exactly one/);
assert.throws(() => Protocol.Command.Trajectory({op: "BEGIN", id: 0, sample_count: 1, period: 100, left_only: true, right_only: true}), /exactly one/);
console.log("independent trajectory native codec: OK");

const compact = Protocol.Command.Trajectory({op:"BEGIN_UNIFORM", id:2, sample_count:2048, period:100003, right_only:true});
assert.equal(compact.op, "BEGIN_UNIFORM");
assert.equal(compact.right_only, true);
const upload = Protocol.Command.Trajectory({op:"DATA_UNIFORM",id:2,first_index:2018,
  samples:Array.from({length:30},(_,i)=>({channels:[i,65535-i,1234,5678]}))});
assert.equal(upload.count,30);
assert.deepEqual(upload.samples?.[29], {channels:[29,65506,1234,5678]});
const packed = Buffer.alloc(13);
packed[0]=8; packed[1]=2; packed.writeUInt16LE(2047,2);packed[4]=1;
[0,65535,1234,5678].forEach((v,i)=>packed.writeUInt16LE(v,5+i*2));
assert.deepEqual(Protocol.Command.Trajectory(packed).samples,[{channels:[0,65535,1234,5678]}]);
assert.equal(Protocol.Command.Trajectory(packed.subarray(0,5)).count,1); // ACK
assert.throws(()=>Protocol.Command.Trajectory(packed.subarray(0,12)),/length/);
assert.throws(()=>Protocol.Command.Trajectory({op:"DATA_UNIFORM",id:0,first_index:0,samples:Array.from({length:31},()=>({channels:[0,0,0,0]}))}),/limit/);
console.log("compact uniform native codec: OK");

// The terminal endpoint uses the unchanged uint32 timestamped sample layout.
const terminalData = Protocol.Command.Trajectory({op:"DATA",id:0,first_index:0,
  samples:[{t_offset:0,left:[0,1,2,3],right:[4,5,6,7]},
           {t_offset:0xffffffff,left:[100,101,102,103],right:[104,105,106,107]}]});
assert.equal((terminalData.samples?.[1] as {t_offset:number}).t_offset,0xffffffff);
console.log("terminal endpoint native uint32 codec: OK");

const cubic = {
  op: "BEGIN", id: 0, sample_count: 2, period: 301, right_only: true, cubic: true,
} as const;
assert.equal(Protocol.Command.Trajectory(cubic).flags, 4 | 8);
const cubicAck = Protocol.Command.Trajectory(Buffer.from([0, 0, 2, 0, 45, 1, 0, 0, 12]));
assert.equal(cubicAck.cubic, true);
assert.equal(cubicAck.right_only, true);
assert.equal(cubicAck.period, 301);
assert.equal(Protocol.Limits.CUBIC_SAMPLES, 2048);
assert.throws(() => Protocol.Command.Trajectory({ ...cubic, sample_count: 2049 }), /record count/);
assert.throws(() => Protocol.Command.Trajectory({ ...cubic, sample_count: 2050 }), /record count/);
assert.throws(() => Protocol.Command.Trajectory({ ...cubic, period: 0 }), /period/);
assert.throws(() => Protocol.Command.Trajectory({ ...cubic, step: true }), /non-step/);
assert.throws(() => Protocol.Command.Trajectory({ ...cubic, op: "BEGIN_UNIFORM" }), /timestamped/);
console.log("cubic trajectory native codec: OK");

const visit = Protocol.Visit;
const status = new Uint8Array(56);
status[0] = 9;
assert.equal(visit.parseStatus(status.buffer, 9).closed, false);
status[1] = 4;
assert.throws(() => visit.parseStatus(status.buffer, 9), /Incompatible visit/);
assert.throws(() => visit.parseStatus(new ArrayBuffer(64), 9), /reply length/);
assert.throws(() => visit.data(1, 1, 0, new Uint32Array(8)), /visit chunk/);
const sample = new Uint32Array(9);
sample[8] = 65536;
assert.throws(() => visit.data(1, 1, 0, sample), /DAC code/);
const { TRIM_MAX_NS, TRIM_CLEAR_US, TRIM_SPAN_US, TRIM_MIN_PERIOD_US } = Protocol.Limits;
assert.equal(TRIM_MAX_NS, 300_000);
assert.equal(TRIM_MIN_PERIOD_US, 30_000);
assert.equal(TRIM_SPAN_US, 16_000);
assert.equal(TRIM_CLEAR_US, 18_000);
for (const delay_ns of [-TRIM_MAX_NS, 400, TRIM_MAX_NS]) {
  const trim = Protocol.Command.Trajectory({op: "TRIM", id: 1, cycle: 120000, delay_ns});
  assert.equal(trim.delay_ns, delay_ns);
  assert.equal(trim.cycle, 120000);
  assert.equal(trim.op, "TRIM");
}
