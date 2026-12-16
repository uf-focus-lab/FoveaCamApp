#include "../firmware/include/TrajectoryTiming.h"
#include <cassert>
#include <iostream>

int main() {
  using namespace TrajectoryTiming;
  Accumulator a(600000000);
  a.begin(false,10);a.applied(20);a.complete(1);
  a.begin(false,30);a.complete(2);
  assert(a.stats.armedEvaluations==2&&a.stats.armedCommits==1);
  assert(a.stats.evaluations==0&&a.stats.intervals.count==0&&a.stats.age.count==0);
  // Actual playback starts after an arbitrary armed gap. It must not count
  // the idle pre-position interval as scan cadence.
  a.begin(true,0xfffffff0);a.applied(0xfffffff8);a.complete(9000000);
  a.begin(true,5);a.applied(12);a.complete(9000001);
  assert(a.stats.commits==2&&a.stats.intervals.count==1);
  assert(a.stats.intervals.min==20&&a.stats.age.count==2&&a.stats.age.max==8);
  a.begin(true,100);a.complete(9000002);
  assert(a.stats.unchanged==1&&a.stats.intervals.count==1);
  // More than one DWT wrap between changing positions is ambiguous, not a
  // fabricated short interval; the next normal commit measures normally.
  a.begin(true,200);a.applied(210);a.complete(17000000);
  assert(a.stats.longIntervals==1&&a.stats.intervals.count==1);
  a.begin(true,260);a.applied(280);a.complete(17000001);
  assert(a.stats.intervals.count==2&&a.stats.intervals.max==70);
  Distribution d;
  for(uint32_t v:{0u,256u,257u,1024u,65536u,4194304u,4194305u,0xffffffffu})d.add(v);
  assert(d.count==8&&d.min==0&&d.max==0xffffffffu);
  assert(d.bins[0]==2&&d.bins[1]==1&&d.bins[2]==1&&d.bins[8]==1&&d.bins[14]==1&&d.bins[15]==2);
  uint32_t total=0;for(auto count:d.bins)total+=count;assert(total==d.count);
  std::cout<<"trajectory timing active/armed/no-op, DWT wrap, long gaps and histograms: OK\n";
}
