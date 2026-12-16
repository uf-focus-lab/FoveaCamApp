#include "../firmware/include/SerialService.h"
#include <COBS/RX.h>
#include <COBS/TX.h>
#include <cassert>
#include <iostream>
#include <vector>

struct Input {
  std::vector<uint8_t> bytes;
  size_t cursor = 0;
  int available() { return bytes.size() - cursor; }
  int read() { return cursor < bytes.size() ? bytes[cursor++] : -1; }
};
void append(Input &in, const std::vector<uint8_t> &payload) {
  COBS::TX tx;
  assert(tx.encode(payload));
  in.bytes.insert(in.bytes.end(), tx.data(), tx.data() + tx.size());
}
int main() {
  Input in;
  // Maximum supported COBS payload, with zeros inside and no delimiter lost
  // across four foreground passes. Subsequent small packets share the batch.
  std::vector<uint8_t> large(COBS::MaxPacketSize);
  for (size_t i=0;i<large.size();++i) large[i]=i;
  append(in,large);append(in,{4,0,8});append(in,{9,8,7});
  COBS::RX rx;
  std::vector<std::vector<uint8_t>> received;
  size_t passes=0;
  while(in.available()) {
    const auto work=SerialService::receive<true>(in,rx,[&](auto packet){received.push_back(packet);return true;});
    assert(work.bytes<=64&&work.packets<=1);++passes;
    // This is where playback/capture service runs; partial COBS state remains.
    if(passes<4) assert(received.empty());
  }
  assert(passes==6&&received.size()==3&&received[0]==large);
  assert((received[1]==std::vector<uint8_t>{4,0,8}));
  assert((received[2]==std::vector<uint8_t>{9,8,7}));
  // The A/B reference preserves the exact original snapshot-drain behavior.
  Input baseline;append(baseline,large);append(baseline,{4,0,8});
  COBS::RX old;
  const auto drained=SerialService::receive<false>(baseline,old,[](auto){return true;});
  assert(drained.bytes==baseline.bytes.size()&&drained.packets==2);
  Input idle;append(idle,large);append(idle,{4,0,8});COBS::RX idleDecoder;
  const auto idleWork=SerialService::receive<true>(idle,idleDecoder,[](auto){return true;},false);
  assert(idleWork.bytes==idle.bytes.size()&&idleWork.packets==2);
  // Corrupted/incomplete encoded bytes recover via the existing decoder; the
  // budget must neither flush partial input nor hide the following good frame.
  Input noisy;noisy.bytes={5,12,0,0};append(noisy,{2,3,4});
  COBS::RX decoder;unsigned good=0;
  while(noisy.available())SerialService::receive<true>(noisy,decoder,[&](auto p){assert((p==std::vector<uint8_t>{2,3,4}));++good;return true;});
  assert(good==1);
  // A state-changing suffix drains the same original availability snapshot,
  // even after a fragmented maximum-size command. A leading passive query
  // still yields, and bytes arriving during a handler never extend the drain.
  Input batch;append(batch,{1,2,3,4});append(batch,large);append(batch,{5,6,7,8});
  COBS::RX mixed;unsigned writes=0;
  auto first=SerialService::receive<true>(batch,mixed,[&](auto){return true;});
  assert(first.packets==1&&first.bytes==6);
  while(batch.available()){
    const auto work=SerialService::receive<true>(batch,mixed,[&](auto packet){++writes;if(writes==1)append(batch,{9,9,9,9});return false;});
    if(work.packets){assert(work.packets==2);break;}
  }
  assert(writes==2&&batch.available()==6); // newly arrived packet deferred
  const auto last=SerialService::receive<true>(batch,mixed,[](auto){return true;});assert(last.packets==1);
  for(auto property:{Protocol::SYS_INFO,Protocol::SYS_VERSION,Protocol::SYS_ENABLE,Protocol::SYS_TIMESTAMP,Protocol::CFG_LOG,Protocol::CFG_LPF,Protocol::CFG_BIAS}){
    Protocol::RawPacket query(Protocol::GET,property,1);query.finalize();assert(SerialService::passiveQuery(query));
  }
  Protocol::RawPacket capture(Protocol::SET,Protocol::CMD_CAPTURE,1);capture.finalize();assert(!SerialService::passiveQuery(capture));
  Protocol::RawPacket mutation(Protocol::SET,Protocol::SYS_ENABLE,1);mutation.finalize();assert(!SerialService::passiveQuery(mutation));
  std::cout<<"bounded RX partial/max frames, one handler, baseline and malformed recovery: OK\n";
}
