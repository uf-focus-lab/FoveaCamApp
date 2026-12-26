#include <cmath>
#include <iostream>
#include <mutex>
#include <sstream>

#include <utils/ref-count.h>

#include "Camera.h"
#include "ClockCalibration.h" // ClockCalibrator (owner-thread calibration)
#include "Error.h"
#include "utils/debug.h"

namespace Arv {

static RefCount::Map<std::string, Camera> registry;

// Aravis keeps one device list per process, which an update rebuilds.
static std::mutex deviceList;

std::vector<Camera::Listed> Camera::devices() {
  std::scoped_lock lk(deviceList);
  // A search of the network waits 1 s for GigE cameras, also where there are none.
  arv_disable_interface("GigEVision");
  arv_update_device_list();
  std::vector<Listed> devices;
  for (unsigned int i = 0, count = arv_get_n_devices(); i < count; i++)
    if (const char *id = arv_get_device_id(i)) {
      // A USB device opens by its GUID, the physical id: an empty one would open any device without one.
      const char *serial = arv_get_device_serial_nbr(i), *guid = arv_get_device_physical_id(i);
      if (serial && *serial && guid && *guid)
        devices.push_back({id, serial});
    }
  return devices;
}

Camera::Ptr Camera::open(const std::string &id) { return registry.get(id); }

std::vector<Camera::Ptr> Camera::list() {
  std::vector<Camera::Ptr> cameras;
  for (const auto &[id, serial] : devices())
    try {
      cameras.push_back(open(id));
    } catch (const Error &e) {
      WARN("Could not connect to camera %s: %s", id.c_str(), e.what());
    }
  return cameras;
}

ArvCamera *checkCamera(ArvCamera *cam) {
  if (!ARV_IS_CAMERA(cam)) {
    g_clear_object(&cam);
    throw Error("Failed to create camera object");
  }
  return cam;
}

inline ArvCamera *initCamera(std::string id) {
  ArvCamera *cam = arv_camera_new(id.c_str(), &Error::error);
  Error::check("arv_camera_new");
  return checkCamera(cam);
}

static std::string readSerial(ArvCamera *cam) {
  const char *serial = arv_camera_get_device_serial_number(cam, &Error::error);
  Error::check("arv_camera_get_device_serial_number");
  return serial ? serial : "";
}

static inline std::string getTag(Camera *camera) {
  std::stringstream ss;
  try {
    ss << camera->get_vendor() << " " << camera->get_model() << " #"
       << camera->get_serial();
  } catch (...) {
    ss << "(ERROR)";
  }
  return ss.str();
}

Camera::Camera(std::string id)
    : Object(initCamera(id)), id(id), serial(readSerial(get())), tag(getTag(this)),
      // Device initialization complete → spawn the owner-thread clock
      // calibrator (initial latch pass + 30 s drift loop; unsupported models
      // fail the first pass once and the thread exits — dt stays 0).
      calibrator_(std::make_unique<ClockCalibrator>(*this)) {}

// Out-of-line: ~unique_ptr<ClockCalibrator> needs the complete type. The
// calibrator (declared last) is destroyed FIRST — stop + join before the
// device handle goes away.
Camera::~Camera() = default;

void Camera::refresh_frame_exposure() const noexcept {
  const auto applied = [this]() -> uint32_t {
    try {
      if (get_exposure_mode() != ARV_EXPOSURE_MODE_TIMED)
        return 0;
    } catch (...) {
    }
    try {
      if (get_exposure_auto() == ARV_AUTO_CONTINUOUS)
        return 0;
    } catch (...) {
    }
    try {
      const double us = get_exposure();
      return std::isfinite(us) && us > 0 ? static_cast<uint32_t>(std::lround(us)) : 0;
    } catch (...) {
      return 0;
    }
  };
  frame_exposure_us_.store(applied(), std::memory_order_release);
}

void Camera::start_acquisition() const {
  acquisition_.start([this] {
    arv_camera_start_acquisition(get(), &Error::error);
    Error::check("arv_camera_start_acquisition");
  });
}

void Camera::stop_acquisition() const {
  acquisition_.stop([this] {
    arv_camera_stop_acquisition(get(), &Error::error);
    Error::check("arv_camera_stop_acquisition");
  });
}

void Camera::while_stopped(const std::function<void()> &write) const {
  acquisition_.whileStopped([this] { execute_feature("AcquisitionStop"); }, write,
                            [this] { execute_feature("AcquisitionStart"); });
}

void Camera::set_trigger(const char *source) const {
  while_stopped([&] {
    arv_camera_set_trigger(get(), source, &Error::error);
    Error::check("arv_camera_set_trigger");
  });
}

void Camera::clear_triggers() const {
  while_stopped([this] {
    arv_camera_clear_triggers(get(), &Error::error);
    Error::check("arv_camera_clear_triggers");
  });
}

Frame::Ptr Camera::grab(uint64_t timeout) const {
  auto buffer = arv_camera_acquisition(get(), timeout, &Error::error);
  Error::check("arv_camera_acquisition");
  if (!ARV_IS_BUFFER(buffer)) {
    g_clear_object(&buffer);
    throw Error("Failed to acquire buffer");
  }
  // Owner-applied dt (unified-time): stamp with the camera's calibrated
  // clock offset — see Frame.h / ClockCalibration.h.
  auto frame = Frame::create(buffer, get_clock_offset_ns(), get_frame_exposure_us());
  /* Destroy the buffer */
  g_clear_object(&buffer);
  return frame;
}

} // namespace Arv
