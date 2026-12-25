// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Testing.createSource(id)                 frames arrive through pushFrame
// Testing.createSource(id, image, fps, hostClock?)  the same RGBA8/Mono8 image
//                                          every tick, stamped with tick counts
//                                          or with host time
// Testing.attachRaw(pipeId, image, fps)    a raw brick that offers the same Mono8 or
//                                          Mono16 image from its own thread
// Testing.pushFrame(id, { deviceTimestamp, width?, height?, buffer?,
//                         texture?, shift?, originX?, originY? })
// Testing.releaseSource(id)
// Testing.sourceStats(id)                  the source's metric block
// Testing.threadNames()                    the name of every live thread
// Testing.shortThreadName(id, limit)       a node id as a thread name
// Testing.feedFrame(pipeId, sourceFormat, fill)  convert + offer one frame

#include <chrono>
#include <condition_variable>
#include <cmath>
#include <algorithm>
#include <cstring>
#include <map>
#include <mutex>
#include <thread>
#include <vector>

#ifdef __APPLE__
#include <libproc.h>
#include <unistd.h>
#elif defined(__linux__)
#include <filesystem>
#include <fstream>
#endif

#include <Threading/FIFO.h>
#include <napi-helper.h>
#include <Vision.h>

#include "ClockCalibration.h"
#include "RawPipe.h"
#include "TestSource.h"

using namespace Napi;

namespace Arv::Testing {

namespace {

class PushStream : public ::Stream<ConvertedFrame::Ptr> {
public:
  using Ptr = std::shared_ptr<PushStream>;
  explicit PushStream(const std::string &id)
      : meter_(id, {}, {"frame"}, steadyNowMs()) {}
  PushStream(const std::string &id, cv::Mat image, PixelFormat format, double fps, bool hostClock, uint32_t exposureUs)
      : meter_(id, {}, {"frame"}, steadyNowMs()), image_(std::move(image)), format_(format), hostClock_(hostClock), exposureUs_(exposureUs),
        period_(std::chrono::duration_cast<std::chrono::steady_clock::duration>(
            std::chrono::duration<double>(1.0 / fps))) {}
  ~PushStream() {
    {
      std::scoped_lock lock(mutex_);
      stopping_ = true;
    }
    wake_.notify_all();
    fifo_.close();
    shutdown();
  }

  void push(ConvertedFrame::Ptr frame) { fifo_.write(frame); }
  Meter::Snapshot probe() const { return meter_.probe(steadyNowMs()); }

protected:
  Meter::ThreadMeter *dispatchMeter() override { return &meter_; }
  void start() override { next_ = std::chrono::steady_clock::now(); }
  void stop() override {}
  ConvertedFrame::Ptr iterate() override {
    if (image_.empty()) {
      try {
        auto pushed = fifo_.read();
        pushed->seq = ++seq_;
        return pushed;
      } catch (Threading::EOS &) {
        throw StopIteration();
      }
    }
    {
      std::unique_lock lock(mutex_);
      if (wake_.wait_until(lock, next_, [this] { return stopping_; }))
        throw StopIteration();
    }
    next_ += period_;
    if (hostClock_ && !shed_.keep(static_cast<uint64_t>(steadyNowNs()), demandHz()))
      return nullptr;
    auto cf = ConvertedFrame::create();
    cf->mat = image_;
    cf->seq = ++seq_;
    cf->format = format_;
    cf->arrivalNs = steadyNowNs();
    cf->systemTimestamp = static_cast<uint64_t>(cf->arrivalNs);
    cf->deviceTimestamp = hostClock_ ? cf->systemTimestamp : ++ticks_;
    cf->exposureUs = exposureUs_;
    meter_.emit("frame", steadyNowMs());
    return cf;
  }

private:
  Meter::ThreadMeter meter_;
  const cv::Mat image_;
  const PixelFormat format_ = RGBA8;
  const bool hostClock_ = false;
  const uint32_t exposureUs_ = 0;
  const std::chrono::steady_clock::duration period_{};
  std::chrono::steady_clock::time_point next_{};
  uint64_t ticks_ = 0;
  uint64_t seq_ = 0;
  Demand::Shed shed_;
  std::mutex mutex_;
  std::condition_variable wake_;
  bool stopping_ = false;
  Threading::FIFO<ConvertedFrame::Ptr> fifo_;
};

class RepeatingRawBrick : public RawFrameBrick {
public:
  RepeatingRawBrick(const Pipe::PipeSpec &spec, cv::Mat image, double fps)
      : RawFrameBrick(spec.id, "raw", {"test"}, spec),
        sink_(*Pipe::PipeHub::instance().sink(spec.id)), image_(std::move(image)), fps_(fps),
        meter_(spec.id, {"frame"}, {"shm"}, steadyNowMs()) {}
  ~RepeatingRawBrick() override { gate(false); }

  void gate(bool active) override {
    if (active == thread_.joinable())
      return;
    running_ = active;
    if (active)
      thread_ = std::thread([this] { run(); });
    else
      thread_.join();
  }
  Meter::Snapshot probe() const override { return meter_.probe(steadyNowMs()); }

private:
  void run() {
    set_thread_name(id.c_str());
    const auto period = std::chrono::duration_cast<std::chrono::steady_clock::duration>(
        std::chrono::duration<double>(1.0 / fps_));
    auto next = std::chrono::steady_clock::now();
    Pipe::FrameInfo info;
    info.width = static_cast<uint32_t>(image_.cols());
    info.height = static_cast<uint32_t>(image_.rows());
    info.channels = 1;
    info.stride = static_cast<uint32_t>(image_.step());
    info.bytesPerElement = static_cast<uint32_t>(image_.elemSize1());
    info.bytes = image_.bytes();
    while (running_) {
      meter_.ingest("frame", steadyNowMs());
      ShmRing::FrameMeta meta;
      meta.arrivalNs = steadyNowNs();
      meta.deviceTimestamp = meta.systemTimestamp = static_cast<uint64_t>(meta.arrivalNs);
      offerRaw(image_, ++seq_, info, meta, sink_, fanout(), &meter_);
      std::this_thread::sleep_until(next += period);
    }
  }

  Pipe::FrameSink &sink_;
  const Pixels image_;
  const double fps_;
  Meter::ThreadMeter meter_;
  uint64_t seq_ = 0;
  std::atomic<bool> running_{false};
  std::thread thread_;
};

std::mutex g_mutex;
struct TestSource {
  napi_env env;
  PushStream::Ptr stream;
};
auto &g_sources = *new std::map<std::string, TestSource>();

PushStream::Ptr lookup(const std::string &id) {
  std::scoped_lock lock(g_mutex);
  auto it = g_sources.find(id);
  return it != g_sources.end() ? it->second.stream : nullptr;
}

uint32_t optionalU32(const Napi::Object &o, const char *key, uint32_t fallback) {
  return o.Has(key) && o.Get(key).IsNumber()
             ? o.Get(key).As<Number>().Uint32Value()
             : fallback;
}

// A column profile that is locally unique over a disparity search window: a
// frame drawn with `shift` matches the unshifted one at disparity `shift`.
void drawTexture(cv::Mat &m, int shift) {
  for (int x = 0; x < m.cols; x++) {
    const double c = static_cast<double>(x + shift);
    double v = 128.0 + 60.0 * std::sin(c * 0.21) +
               40.0 * std::sin(c * 0.077 + 1.3) + 27.0 * std::sin(c * 0.53);
    const auto g = static_cast<uchar>(std::lround(std::clamp(v, 0.0, 255.0)));
    for (int y = 0; y < m.rows; y++)
      m.at<cv::Vec4b>(y, x) = {g, g, g, 255};
  }
}

FN(createSource) {
  auto env = info.Env();
  try {
    const auto id = info[0].As<String>().Utf8Value();
    PushStream::Ptr source;
    if (info.Length() > 1 && !info[1].IsUndefined()) {
      cv::Mat image = convert<cv::MatView>(info[1]).clone();
      const double fps = info[2].As<Number>().DoubleValue();
      JS_ASSERT(std::isfinite(fps) && fps > 0 && fps <= 10000, RangeError, "createSource: fps must be in (0, 10000]",
                env.Undefined());
      JS_ASSERT(image.type() == CV_8UC4 || image.type() == CV_8UC1, TypeError,
                "createSource: image must be RGBA8 or Mono8", env.Undefined());
      const PixelFormat format = image.type() == CV_8UC4 ? RGBA8 : Mono8;
      const bool hostClock = info.Length() > 3 && info[3].ToBoolean().Value();
      const uint32_t exposureUs = info.Length() > 4 && info[4].IsNumber() ? info[4].As<Number>().Uint32Value() : 0;
      source = std::make_shared<PushStream>(id, std::move(image), format, fps, hostClock, exposureUs);
    } else {
      source = std::make_shared<PushStream>(id);
    }
    std::scoped_lock lock(g_mutex);
    g_sources[id] = {env, std::move(source)};
    return Boolean::New(env, true);
  }
  JS_EXCEPT(env.Undefined())
}

FN(attachRaw) {
  auto env = info.Env();
  try {
    const auto &spec = Pipe::PipeHub::instance().publisher(info[0].As<String>().Utf8Value()).spec();
    cv::Mat image = convert<cv::MatView>(info[1]).clone();
    JS_ASSERT(image.type() == CV_8UC1 || image.type() == CV_16UC1, TypeError,
              "attachRaw: image must be Mono8 or Mono16", env.Undefined());
    Bricks::add(env, std::make_shared<RepeatingRawBrick>(spec, std::move(image),
                                                         info[2].As<Number>().DoubleValue()));
    return env.Undefined();
  }
  JS_EXCEPT(env.Undefined())
}

FN(pushFrame) {
  auto env = info.Env();
  try {
    auto source = lookup(info[0].As<String>().Utf8Value());
    if (!source)
      return Boolean::New(env, false);
    const auto o = info[1].As<Napi::Object>();
    const int w = static_cast<int>(std::max(1u, optionalU32(o, "width", 8)));
    const int h = static_cast<int>(std::max(1u, optionalU32(o, "height", 8)));
    auto cf = ConvertedFrame::create();
    cv::Mat image(h, w, CV_8UC4, cv::Scalar(0));
    if (o.Has("buffer") && o.Get("buffer").IsTypedArray()) {
      auto ta = o.Get("buffer").As<TypedArray>();
      const size_t need = image.total() * 4;
      JS_ASSERT(ta.TypedArrayType() == napi_uint8_array &&
                    ta.ByteLength() == need,
                TypeError, "pushFrame: buffer must be a Uint8Array of w*h*4",
                env.Undefined());
      std::memcpy(image.data,
                  static_cast<const uint8_t *>(ta.ArrayBuffer().Data()) +
                      ta.ByteOffset(),
                  need);
    }
    if (o.Has("texture") && o.Get("texture").ToBoolean().Value())
      drawTexture(image, o.Has("shift") && o.Get("shift").IsNumber()
                               ? o.Get("shift").As<Number>().Int32Value()
                               : 0);
    cf->mat = image;
    cf->format = RGBA8;
    cf->deviceTimestamp = convert<uint64_t>(o.Get("deviceTimestamp"));
    cf->systemTimestamp = cf->deviceTimestamp;
    cf->exposureUs = optionalU32(o, "exposureUs", 0);
    cf->originX = optionalU32(o, "originX", 0);
    cf->originY = optionalU32(o, "originY", 0);
    source->push(cf);
    return Boolean::New(env, true);
  }
  JS_EXCEPT(env.Undefined())
}

FN(releaseSource) {
  auto env = info.Env();
  try {
    PushStream::Ptr removed;
    {
      std::scoped_lock lock(g_mutex);
      auto it = g_sources.find(info[0].As<String>().Utf8Value());
      if (it != g_sources.end()) {
        removed = std::move(it->second.stream);
        g_sources.erase(it);
      }
    }
    return Boolean::New(env, removed != nullptr);
  }
  JS_EXCEPT(env.Undefined())
}

FN(sourceStats) {
  auto env = info.Env();
  try {
    const auto source = lookup(info[0].As<String>().Utf8Value());
    return source ? meterSnapshotToJs(env, source->probe()) : env.Null();
  }
  JS_EXCEPT(env.Undefined())
}

std::vector<std::string> threadNames() {
  std::vector<std::string> names;
#ifdef __APPLE__
  const pid_t pid = getpid();
  std::vector<uint64_t> threads(4096);
  const int bytes = proc_pidinfo(pid, PROC_PIDLISTTHREADS, 0, threads.data(),
                                 static_cast<int>(threads.size() * sizeof(uint64_t)));
  threads.resize(bytes > 0 ? static_cast<size_t>(bytes) / sizeof(uint64_t) : 0);
  for (const uint64_t thread : threads) {
    proc_threadinfo info{};
    if (proc_pidinfo(pid, PROC_PIDTHREADINFO, thread, &info, sizeof(info)) > 0)
      names.emplace_back(info.pth_name);
  }
#elif defined(__linux__)
  std::error_code gone;
  for (const auto &task : std::filesystem::directory_iterator("/proc/self/task", gone)) {
    std::string name;
    if (std::getline(std::ifstream(task.path() / "comm"), name))
      names.push_back(name);
  }
#endif
  return names;
}

FN(threadNamesJs) {
  auto env = info.Env();
  const auto names = threadNames();
  auto out = Array::New(env, names.size());
  for (uint32_t i = 0; i < names.size(); i++)
    out.Set(i, String::New(env, names[i]));
  return out;
}

FN(shortThreadName) {
  return String::New(info.Env(), short_thread_name(info[0].As<String>().Utf8Value(),
                                                   info[1].As<Number>().Uint32Value()));
}

FN(feedFrame) {
  auto env = info.Env();
  try {
    const auto pipeId = info[0].As<String>().Utf8Value();
    const auto srcName = info[1].As<String>().Utf8Value();
    const auto fill = static_cast<uint8_t>(info[2].As<Number>().Uint32Value());
    auto &hub = Pipe::PipeHub::instance();
    auto *sink = hub.sink(pipeId);
    JS_ASSERT(sink != nullptr, Error, "feedFrame: unknown pipe " + pipeId,
              env.Undefined());
    const auto &spec = hub.publisher(pipeId).spec();
    const PixelFormat src = convert<PixelFormat>(srcName);
    const PixelFormat dst = convert<PixelFormat>(spec.pixelFormat);
    cv::Mat raw(static_cast<int>(spec.height), static_cast<int>(spec.width),
                convert<cv::Format>(src), cv::Scalar::all(fill));
    cv::Mat out;
    convertFrame(raw, src, dst, out);
    if (static_cast<uint32_t>(out.cols) != spec.width ||
        static_cast<uint32_t>(out.rows) != spec.height)
      return Boolean::New(env, false);
    Pipe::FrameInfo fi;
    fi.width = static_cast<uint32_t>(out.cols);
    fi.height = static_cast<uint32_t>(out.rows);
    fi.channels = static_cast<uint32_t>(out.channels());
    fi.stride = static_cast<uint32_t>(out.step);
    fi.bytesPerElement = static_cast<uint32_t>(out.elemSize1());
    fi.bytes = out.total() * out.elemSize();
    ShmRing::FrameMeta meta;
    meta.tCapture = static_cast<double>(steadyNowMs());
    meta.deviceTimestamp = fill;
    meta.systemTimestamp = static_cast<uint64_t>(fill) * 1000;
    sink->offer(out.data, fi, meta);
    return Boolean::New(env, true);
  }
  JS_EXCEPT(env.Undefined())
}

} // namespace

FrameSource findSource(const std::string &id) { return lookup(id); }

void shutdown(napi_env env) {
  std::scoped_lock lock(g_mutex);
  std::erase_if(g_sources, [env](const auto &entry) {
    return entry.second.env == env;
  });
}

void exportTo(Env env, Napi::Object &exports) {
  auto t = Napi::Object::New(env);
  t.Set("createSource", Function::New<createSource>(env, "createSource"));
  t.Set("attachRaw", Function::New<attachRaw>(env, "attachRaw"));
  t.Set("pushFrame", Function::New<pushFrame>(env, "pushFrame"));
  t.Set("releaseSource", Function::New<releaseSource>(env, "releaseSource"));
  t.Set("sourceStats", Function::New<sourceStats>(env, "sourceStats"));
  t.Set("threadNames", Function::New<threadNamesJs>(env, "threadNames"));
  t.Set("shortThreadName", Function::New<shortThreadName>(env, "shortThreadName"));
  t.Set("feedFrame", Function::New<feedFrame>(env, "feedFrame"));
  exports.Set("Testing", t);
}

} // namespace Arv::Testing
