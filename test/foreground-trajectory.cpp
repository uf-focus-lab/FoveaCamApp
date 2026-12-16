// Deterministic scheduling experiment: real playback, capture, protocol handlers
// and COBS decoder; byte/handler/service costs below are an explicit synthetic
// workload, not a claim about MCU/USB speed.
#include "../firmware/include/Board.h"
#include "../firmware/include/Firmware.h"
#include "../firmware/include/Safety.h"
#include "../firmware/include/Capture.h"
#include "../firmware/include/SerialService.h"
#include "../firmware/include/Dac.h"
#include "../firmware/include/Trajectory.h"
#include "../firmware/include/TrajectoryTiming.h"
#include "fw-sim/sim.h"
#include <COBS/TX.h>
#include <cassert>
#include <fcntl.h>
#include <iostream>
#include <unistd.h>
#include <vector>

namespace {
namespace Cmd=Packet::Command;
using Cmd::MirrorPosition;
constexpr uint64_t EPOCH=(1ULL<<32)-1000;
constexpr uint32_t PL=1003,PR=1379;
uint64_t clockNow=0,lastService=0,maxServiceGap=0;
unsigned triggerChecks=0;
int responseRead=-1;
bool checkPose=false;
MirrorPosition pos(uint16_t v){return {{v,uint16_t(65535-v),v,uint16_t(65535-v)}};}
uint16_t expected(uint64_t now,uint64_t epoch,uint32_t period,uint16_t a,uint16_t b){const uint64_t phase=now<epoch?0:(now-epoch)%period;return a+(uint64_t(b-a)*phase+period/2)/period;}
void service(){
 if(lastService)maxServiceGap=std::max(maxServiceGap,clockNow-lastService);
 lastService=clockNow;
 Sim::setManualClock(clockNow);Global::time.update();Firmware::tick();
 uint8_t discarded[4096];while(responseRead>=0&&read(responseRead,discarded,sizeof(discarded))>0){}
 clockNow+=10;Sim::setManualClock(clockNow); // specified model service cost
}
struct Input{
 std::vector<uint8_t> bytes;size_t cursor=0;
 int available(){return bytes.size()-cursor;}
 int read(){clockNow+=2;Sim::setManualClock(clockNow);return cursor<bytes.size()?bytes[cursor++]:-1;}
};
void append(Input &input,Protocol::RawPacket packet){COBS::TX tx;assert(tx.encode(packet.finalize()));input.bytes.insert(input.bytes.end(),tx.data(),tx.data()+tx.size());}
void ramp(uint8_t id,uint32_t period,uint8_t flags,uint16_t first,uint16_t last){
 const Cmd::TrajectorySample samples[]={{0,pos(first),pos(first)},{period,pos(last),pos(last)}};
 assert(!Trajectory::begin(id,2,period,flags));assert(!Trajectory::data(id,0,2,reinterpret_cast<const uint8_t*>(samples)));assert(!Trajectory::commit(id));
}
template<bool Bounded> uint64_t experiment(){
 clockNow=EPOCH-20;Sim::setManualClock(clockNow);Global::time.reset(clockNow);Global::system_enabled=true;Global::bias_voltage=32768;Safety::renew();
 ramp(0,PL,Cmd::Trajectory::LEFT_ONLY,1000,60000);ramp(1,PR,Cmd::Trajectory::RIGHT_ONLY,3000,50000);
 assert(!Trajectory::mark(0,0,PL/2,Cmd::CAM_L,20));assert(!Trajectory::mark(1,0,PR/2,Cmd::CAM_R,20));
 assert(!Trajectory::start(0,EPOCH,0));const auto window=TrajectoryTiming::snapshot().window;
 assert(!Trajectory::start(1,EPOCH+7,0));assert(TrajectoryTiming::snapshot().window==window);
 service(); // armed pre-position; neither START may reset its peer
 assert(TrajectoryTiming::snapshot().armedEvaluations==1);
 Input armed;append(armed,Protocol::RawPacket(Protocol::GET,Protocol::SYS_INFO,20));append(armed,Protocol::RawPacket(Protocol::GET,Protocol::SYS_INFO,21));COBS::RX armedRx;
 const auto armedWork=SerialService::receive<true>(armed,armedRx,[](auto p){Protocol::RawPacket raw(std::move(p));const bool passive=SerialService::passiveQuery(raw);Firmware::receive(std::move(raw));return passive;},Trajectory::running()||!Capture::idle());
 assert(armedWork.packets==1&&armed.available()>0);
 clockNow=EPOCH+100;lastService=0;maxServiceGap=0;checkPose=true;service();
 assert(!Trajectory::begin(2,12,10000,Cmd::Trajectory::LEFT_ONLY));
 Input traffic;
 for(unsigned n=0;n<256;n++)append(traffic,Protocol::RawPacket(Protocol::GET,Protocol::SYS_INFO,100+n));
 COBS::RX decoder;unsigned calls=0;
 while(traffic.available()){
  const auto work=SerialService::receive<Bounded>(traffic,decoder,[&](auto packet){Protocol::RawPacket raw(std::move(packet));const bool passive=SerialService::passiveQuery(raw);Firmware::receive(std::move(raw));++calls;clockNow+=7;Sim::setManualClock(clockNow);return passive;});
  if(Bounded)assert(work.bytes<=64&&work.packets<=1);
  service();
 }
 assert(calls==256);const uint64_t maximum=maxServiceGap;
 const auto measured=TrajectoryTiming::snapshot();assert(measured.evaluations>0&&measured.commits>0&&measured.age.count==measured.commits&&measured.busBursts==measured.commits);
 // STOP/disable behind a batch must reach their actual handlers, preserve HOLD
 // and cancel outstanding captures; no parser-state or camera identity reset.
 checkPose=false;Input teardown;
 for(uint8_t id:{0,1}){Protocol::RawPacket p(Protocol::SET,Protocol::CMD_TRAJECTORY,300+id);Cmd::TrajectoryRef ref{Cmd::Trajectory::STOP,id};p.setData(&ref,sizeof(ref));append(teardown,std::move(p));}
 while(teardown.available()){SerialService::receive<Bounded>(teardown,decoder,[&](auto p){Protocol::RawPacket raw(std::move(p));const bool passive=SerialService::passiveQuery(raw);Firmware::receive(std::move(raw));return passive;},Trajectory::running()||!Capture::idle());service();}
 assert(!Trajectory::running());
 if(Capture::idle())assert(Capture::start(Capture::Origin::PERIODIC,{0,0,0},Cmd::CAM_L,100));
 Input captureQueries;append(captureQueries,Protocol::RawPacket(Protocol::GET,Protocol::SYS_INFO,30));append(captureQueries,Protocol::RawPacket(Protocol::GET,Protocol::SYS_INFO,31));COBS::RX captureRx;
 const auto captureWork=SerialService::receive<true>(captureQueries,captureRx,[](auto p){Protocol::RawPacket raw(std::move(p));const bool passive=SerialService::passiveQuery(raw);Firmware::receive(std::move(raw));return passive;},Trajectory::running()||!Capture::idle());
 assert(captureWork.packets==1&&captureQueries.available()>0);
 Protocol::RawPacket disable(Protocol::SET,Protocol::SYS_ENABLE,302);const uint8_t off=0;disable.setData(&off,sizeof(off));disable.finalize();Firmware::receive(std::move(disable));
 assert(!Global::system_enabled&&Capture::idle());
 Input idle;for(unsigned i=0;i<128;i++)append(idle,Protocol::RawPacket(Protocol::GET,Protocol::SYS_INFO,400+i));COBS::RX idleRx;
 const auto idleWork=SerialService::receive<true>(idle,idleRx,[](auto p){Protocol::RawPacket raw(std::move(p));const bool passive=SerialService::passiveQuery(raw);Firmware::receive(std::move(raw));return passive;},Trajectory::running()||!Capture::idle());
 assert(idleWork.packets==128&&idle.available()==0);service();
 for(const auto &cam:Board::camera)assert(Sim::pinLevel(cam.trigger.number)==LOW);
 assert(TrajectoryTiming::snapshot().window==window); // freeze, not an eye reset
 for(uint8_t id:{0,1,2})assert(!Trajectory::remove(id));
 return maximum;
}
} // namespace
namespace Sim{
void onDacWord(uint8_t,const uint8_t*,size_t){}
void onPinWrite(unsigned pin,uint8_t value){
 if(!checkPose||value!=HIGH)return;
 if(pin==Board::camera[1].trigger.number||pin==Board::camera[2].trigger.number){
  MirrorPosition l,r;Dac::committed(l,r);const auto now=Global::time.now();
  assert(l.ch[0]==expected(now,EPOCH,PL,1000,60000));assert(r.ch[0]==expected(now,EPOCH+7,PR,3000,50000));++triggerChecks;
 }
}
}
int main(){
 Global::log_level=Packet::Config::Log::OFF;Board::init();Capture::init();int fds[2];assert(pipe(fds)==0);Sim::serialFd=fds[1];responseRead=fds[0];fcntl(fds[0],F_SETFL,O_NONBLOCK);
 const auto old=experiment<false>(),bounded=experiment<true>();
 assert(old>4800&&bounded<=29&&triggerChecks>0);
 std::cout<<"real firmware foreground workload model: max service gap unbounded="<<old<<" us, bounded="<<bounded<<" us; paired marker snapshots and STOP/disable: OK\n";
 // A suppressed report remains pending. Once INFO is enabled, exactly ten
 // tagged LOG packets drain while idle; they fit the existing COBS envelope
 // and all identify the same (latest) whole-run window.
 Global::log_level=Packet::Config::Log::INFO;
 for(unsigned i=0;i<15;i++)TrajectoryTiming::serviceReport();
 COBS::RX rx;uint8_t buffer[4096];ssize_t count;unsigned reports=0;
 const auto window=TrajectoryTiming::snapshot().window;
 while((count=read(fds[0],buffer,sizeof(buffer)))>0)for(ssize_t i=0;i<count;i++)if(rx.recv(buffer[i])){
  Protocol::RawPacket packet(rx.get());assert(packet.size()<=COBS::MaxPacketSize);
  if(packet.validate()==Protocol::header(Protocol::SYN,Protocol::LOG)){
   const std::string line(reinterpret_cast<const char*>(packet.data()),packet.dataSize());
   if(line.find("TT1 ")!=std::string::npos){assert(line.find("TT1 w="+std::to_string(window)+" ")!=std::string::npos);++reports;}
  }
 }
 assert(reports==10);
 close(fds[0]);close(fds[1]);
}
