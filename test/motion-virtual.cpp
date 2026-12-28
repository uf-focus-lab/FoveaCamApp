// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The app's scans, tours and tracks, and the wire's and the host's faults, in
// virtual time (virtual/world.h): the real stream, link and firmware. Each
// scenario runs twice in processes of their own, each at addresses of its own;
// both must put the same bytes on the wire at the same times and report the
// same exposures. Each ends with the stream closed and the host dead, the
// mirrors at rest and their rail off. A known defect is `open`: it is counted
// apart, and fails the run once it is gone.
//
//   motion-virtual [name or prefix]...         runs and checks
//   motion-virtual --record <dir> [prefix]...  also keeps each wire transcript
//   motion-virtual --once ...                  runs each scenario once
//   JOBS=<processes at once>, SEED=<of the tracks' noise>, READ_US=<host time
//   a clock read costs>, SCANS=repeated has settled scans repeated,
//   DRIFT_PPM=<how much faster the controller's clock runs>,
//   VERBOSE=1 shows each scenario's whole output
#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <string>
#include <sys/wait.h>
#include <thread>
#include <unistd.h>
#include <vector>

#include "virtual/scenarios.h"

using namespace Virtual;

namespace {

struct Verdict {
  uint64_t wire = 0, notes = 0;
  double virtualS = 0, cpuS = 0;
  uint32_t failures = 1;
  bool ended = false;
};

uint64_t digest(const std::string &text) {
  uint64_t h = 1469598103934665603u;
  for (unsigned char c : text)
    h = (h ^ c) * 1099511628211u;
  return h;
}

Verdict runHere(const Scenario &s, const std::string &record) {
  const auto start = std::chrono::steady_clock::now();
  Verdict v;
  Report report;
  {
    Rig rig(s.options);
    s.run(rig, report);
    for (const std::string &wrong : rig.shutDown())
      report.expect(false, "%s", wrong.c_str());
    v.virtualS = double(rig.now()) / 1e9 - 1000;
    v.wire = digest(rig.world.wire);
    v.notes = digest(rig.notes);
    if (!record.empty()) {
      std::string file = s.name;
      std::replace(file.begin(), file.end(), '/', '_');
      std::ofstream(record + "/" + file + ".wire") << rig.world.wire;
      std::ofstream(record + "/" + file + ".notes") << rig.notes;
    }
  }
  v.failures = uint32_t(report.failures.size());
  v.ended = true;
  v.cpuS = std::chrono::duration<double>(std::chrono::steady_clock::now() - start).count();
  std::printf("%s %s: %s [%.1f s in %.0f ms]\n", s.open == !v.failures ? "FAIL" : s.open ? "open" : "pass", s.name.c_str(),
              report.text.c_str(), v.virtualS, v.cpuS * 1e3);
  for (const std::string &f : report.failures)
    std::printf("     %s\n", f.c_str());
  std::fflush(stdout);
  return v;
}

std::string self;

struct Run {
  const Scenario *scenario;
  std::string log;
  pid_t pid = -1;
  int fd = -1;
  Verdict verdict;
};

// The firmware's state is global: a run has a process of its own, loaded anew
// so that what depends on an address differs between two of them.
void start(Run &run, const std::string &record) {
  int fds[2];
  if (::pipe(fds))
    std::exit(1);
  std::fflush(stdout);
  run.pid = ::fork();
  if (!run.pid) {
    std::freopen(run.log.c_str(), "w", stdout);
    ::dup2(::fileno(stdout), ::fileno(stderr));
    const std::string fd = std::to_string(fds[1]);
    ::execl(self.c_str(), self.c_str(), "--here", run.scenario->name.c_str(), fd.c_str(), record.c_str(), nullptr);
    ::_exit(1);
  }
  ::close(fds[1]);
  run.fd = fds[0];
}

void finish(Run &run) {
  if (::read(run.fd, &run.verdict, sizeof run.verdict) != ssize_t(sizeof run.verdict))
    run.verdict = {};
  ::close(run.fd);
}

// The scenario's own lines of its output; all of it when VERBOSE.
void show(const Run &run) {
  std::ifstream in(run.log);
  bool own = false;
  for (std::string line; std::getline(in, line);) {
    own |= line.rfind("pass ", 0) == 0 || line.rfind("FAIL ", 0) == 0 ||
           line.rfind("open ", 0) == 0;
    if (own || std::getenv("VERBOSE"))
      std::printf("%s\n", line.c_str());
  }
  if (!own)
    std::printf("FAIL %s: it ended early, see %s\n", run.scenario->name.c_str(), run.log.c_str());
}

} // namespace

int main(int argc, char **argv) {
  self = std::filesystem::absolute(argv[0]).string();
  if (argc == 5 && !std::strcmp(argv[1], "--here")) {
    for (const Scenario &s : scenarios())
      if (s.name == argv[2]) {
        const Verdict v = runHere(s, argv[4]);
        return ::write(std::atoi(argv[3]), &v, sizeof v) == ssize_t(sizeof v) ? 0 : 1;
      }
    return 1;
  }
  std::vector<std::string> prefixes;
  std::string record;
  bool once = false;
  for (int i = 1; i < argc; i++) {
    if (!std::strcmp(argv[i], "--record") && i + 1 < argc)
      std::filesystem::create_directories(record = argv[++i]);
    else if (!std::strcmp(argv[i], "--once"))
      once = true;
    else
      prefixes.push_back(argv[i]);
  }
  const auto begin = std::chrono::steady_clock::now();
  const std::vector<Scenario> all = scenarios();
  char logs[] = "/tmp/motion-virtual-XXXXXX";
  if (!::mkdtemp(logs))
    return 1;
  // A scenario's whole name asks for it alone.
  const auto asksFor = [&](const std::string &p, const Scenario &s) {
    const bool named = std::any_of(all.begin(), all.end(), [&](const Scenario &o) { return o.name == p; });
    return named ? s.name == p : s.name.compare(0, p.size(), p) == 0;
  };
  for (const std::string &p : prefixes)
    if (std::none_of(all.begin(), all.end(), [&](const Scenario &s) { return asksFor(p, s); })) {
      std::printf("No scenario is named %s\n", p.c_str());
      return 1;
    }
  std::vector<Run> runs;
  for (const Scenario &s : all)
    if (prefixes.empty() ||
        std::any_of(prefixes.begin(), prefixes.end(), [&](const std::string &p) { return asksFor(p, s); }))
      for (int k = 0; k < (once ? 1 : 2); k++)
        runs.push_back({&s, std::string(logs) + "/" + std::to_string(runs.size())});
  const char *jobs = std::getenv("JOBS");
  const size_t most = jobs ? size_t(std::atoi(jobs)) : std::max(1u, std::thread::hardware_concurrency());
  size_t next = 0;
  for (size_t running = 0; next < runs.size() || running;) {
    for (; next < runs.size() && running < most; running++, next++)
      start(runs[next], !once && next % 2 ? "" : record);
    const pid_t done = ::wait(nullptr);
    for (Run &run : runs)
      if (run.pid == done)
        finish(run);
    running--;
  }
  size_t ran = 0, failed = 0, known = 0;
  double virtualS = 0;
  for (size_t i = 0; i < runs.size(); i += once ? 1 : 2, ran++) {
    const Verdict &v = runs[i].verdict;
    show(runs[i]);
    const bool same = once || (v.wire == runs[i + 1].verdict.wire && v.notes == runs[i + 1].verdict.notes);
    if (!same)
      std::printf("     its replay differs\n");
    const bool open = runs[i].scenario->open;
    if (open && !v.failures)
      std::printf("     it passes: no longer open\n");
    const bool wrong = !v.ended || open == !v.failures || !same;
    failed += wrong;
    known += open && !wrong;
    virtualS += v.virtualS;
  }
  std::printf("%zu scenarios: %zu pass, %zu failed, %zu open; %.1f s of the rig in %.1f s\n", ran, ran - failed - known,
              failed, known, virtualS,
              std::chrono::duration<double>(std::chrono::steady_clock::now() - begin).count());
  if (!failed)
    std::filesystem::remove_all(logs);
  return ran && !failed ? 0 : 1;
}
