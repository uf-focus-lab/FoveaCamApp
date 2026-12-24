// A camera's trigger mode changes only while its acquisition is stopped.
#include <iostream>
#include <stdexcept>
#include <string>

#include "../core/lib/Aravis/Acquisition.h"

static int failures = 0;
static void expect(const char *what, const std::string &got, const std::string &want) {
  if (got == want)
    return;
  failures++;
  std::cerr << what << ": got \"" << got << "\", want \"" << want << "\"\n";
}

int main() {
  Arv::Acquisition acquisition;
  std::string log;
  const auto command = [&](const char *name) { return [&log, name] { log += name; }; };
  const auto write = [&] {
    log.clear();
    acquisition.whileStopped(command("stop "), command("write "), command("start "));
    return log;
  };

  expect("not yet acquiring", write(), "write ");
  acquisition.start(command(""));
  expect("acquiring", write(), "stop write start ");

  log.clear();
  try {
    acquisition.whileStopped(
        command("stop "), [] { throw std::runtime_error("not writable"); }, command("start "));
    log += "no error";
  } catch (const std::runtime_error &e) {
    log += e.what();
  }
  expect("a write that fails", log, "stop start not writable");

  try {
    acquisition.stop([] { throw std::runtime_error("device gone"); });
  } catch (const std::runtime_error &) {
  }
  expect("stopped, although the stop command failed", write(), "write ");
  return failures;
}
