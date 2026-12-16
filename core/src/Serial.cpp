// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include <chrono>
#include <cstddef>
#include <cstring>
#include <thread>

#include <napi.h>
#ifndef _WIN32
#include <sys/fcntl.h>
#include <sys/ioctl.h>
#include <termios.h>
#include <unistd.h>
#endif
#include "Serial.h"

#include <Aravis/Camera.h>
#include <Aravis/Frame.h>
#include <Aravis/Stream.h>
#include <COBS/RX.h>
#include <COBS/TX.h>
#include <Protocol/Packet.h>
#include <Threading/Guard.h>
#include <convert.h>
#include <pointer.h>

#include "napi-helper.h"

// Used by Protocol object constructor.

#ifndef _WIN32
SerialDescriptor SerialOpen(const Napi::CallbackInfo &info) noexcept {
  const auto env = info.Env();
  const auto path = convert<std::string>(info[0]);
  const speed_t baud = optionalArgument<uint32_t>(info[1], 115200);
  VERBOSE("Opening serial port %s (baudrate=%lu)", path.c_str(), baud);
  // Open serial port
  int fd = ::open(path.c_str(), O_RDWR | O_NOCTTY | O_CLOEXEC | O_NONBLOCK);
  if (fd < 0)
    JS_THROW(Error, "Failed to open serial port: " + path, -1);

  // Set exclusive access (macOS/BSD) to prevent interference from other
  // processes
#ifdef TIOCEXCL
  if (ioctl(fd, TIOCEXCL) == -1) {
    WARN("Failed to set exclusive access on serial port: %s",
         std::strerror(errno));
    // Not fatal - continue anyway
  }
#endif

  // Configure serial port
  struct termios tty;
  if (tcgetattr(fd, &tty) != 0) {
    ::close(fd);
    JS_THROW(Error, "Failed to get serial port attributes", -1);
  }
  // Set baud rate. The controller is a Teensy 4.0 USB CDC-ACM device
  // (480 Mbit/s high-speed USB): the line rate is a NO-OP on it — bytes move
  // at USB speed whatever is set here, so nothing host-side may assume a
  // real UART's per-byte time (115200 baud would be ~87 µs/byte; the real
  // per-packet cost is USB microframe + MCU loop latency, see
  // docs/spec/controller/serial-protocol.md#pipelining). It stays settable for a real
  // UART bridge. (Never 134: Teensy treats that line coding as "reboot into
  // the bootloader".) termios wants the B<rate> constant, not the integer —
  // on Linux B115200 != 115200 and cfset*speed(115200) fails with EINVAL.
  speed_t speed;
  switch (baud) {
  case 9600:
    speed = B9600;
    break;
  case 19200:
    speed = B19200;
    break;
  case 38400:
    speed = B38400;
    break;
  case 57600:
    speed = B57600;
    break;
  case 115200:
    speed = B115200;
    break;
  case 230400:
    speed = B230400;
    break;
  default:
    ::close(fd);
    JS_THROW(Error, "Unsupported baud rate: " + std::to_string(baud), -1);
  }
  cfsetispeed(&tty, speed);
  cfsetospeed(&tty, speed);
  // Configure 8N1 (8 data bits, no parity, 1 stop bit) by default
  tty.c_cflag &= ~PARENB; // No parity
  tty.c_cflag &= ~CSTOPB; // 1 stop bit
  tty.c_cflag &= ~CSIZE;
  tty.c_cflag |= CS8; // 8 data bits
  // Disable hardware flow control
  tty.c_cflag &= ~CRTSCTS;
  // Enable reading and ignore modem control lines
  tty.c_cflag |= CREAD | CLOCAL;
  // Disable canonical mode, echo, and signal chars
  // macOS can still consume VLNEXT (0x16) in noncanonical mode with
  // IEXTEN inherited. Every byte of the binary COBS stream must survive.
  tty.c_lflag &= ~(ICANON | ECHO | ECHOE | ECHONL | ISIG | IEXTEN);
  // Disable software flow control and special handling
  tty.c_iflag &= ~(IXON | IXOFF | IXANY);
  tty.c_iflag &= ~(IGNBRK | BRKINT | PARMRK | ISTRIP | INLCR | IGNCR | ICRNL);
  // Disable output processing
  tty.c_oflag &= ~OPOST;
  tty.c_oflag &= ~ONLCR;
  // Set read timeout to non-blocking
  tty.c_cc[VTIME] = 0;
  tty.c_cc[VMIN] = 0;
  // Apply settings
  if (tcsetattr(fd, TCSANOW, &tty) != 0) {
    ::close(fd);
    JS_THROW(Error, "Failed to set serial port attributes", -1);
  }
  // Flush any existing data
  tcflush(fd, TCIOFLUSH);
  // fd now ready for use
  return fd;
}

std::ptrdiff_t SerialWrite(SerialDescriptor fd, const void *data,
                           size_t bytes) {
  return ::write(fd, data, bytes);
}

bool SerialDrain(SerialDescriptor fd, int timeoutMs) {
  const auto deadline =
      std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
  do {
    int queued = 0;
    if (::ioctl(fd, TIOCOUTQ, &queued) != 0)
      return false;
    if (queued <= 0)
      return true;
    std::this_thread::sleep_for(std::chrono::milliseconds(1));
  } while (std::chrono::steady_clock::now() < deadline);
  return false;
}

void SerialClose(SerialDescriptor fd) {
#ifdef TIOCNXCL
  ioctl(fd, TIOCNXCL);
#endif
  ::close(fd);
}
#endif

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <algorithm>
#include <array>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <memory>
#include <thread>
#include <vector>
#include <windows.h>

namespace {
constexpr size_t kWindowsWriteCap = 256 * 1024;
struct WindowsSerial {
  HANDLE port = INVALID_HANDLE_VALUE;
  OVERLAPPED read{};
  OVERLAPPED write{};
  std::array<uint8_t, 256> input{};
  std::vector<uint8_t> output;
  size_t outputHead = 0;
  bool reading = false, writing = false, writeFailed = false;
  std::atomic<size_t> queued{0};

  ~WindowsSerial() {
    if (port != INVALID_HANDLE_VALUE) {
      // Cancellation is a request, not completion. Both OVERLAPPED structures
      // and their buffers stay alive until the kernel retires every operation.
      CancelIoEx(port, nullptr);
      DWORD ignored = 0;
      if (reading) GetOverlappedResult(port, &read, &ignored, TRUE);
      if (writing) GetOverlappedResult(port, &write, &ignored, TRUE);
      CloseHandle(port);
    }
    if (read.hEvent) CloseHandle(read.hEvent);
    if (write.hEvent) CloseHandle(write.hEvent);
  }

  // Never wait: progress a single outstanding write, retaining a partial
  // completion before any later frame is allowed to enter the transport.
  bool progress() {
    if (writeFailed) {
      errno = EIO;
      return false;
    }
    if (writing) {
      DWORD done = 0;
      if (!GetOverlappedResult(port, &write, &done, FALSE)) {
        if (GetLastError() == ERROR_IO_INCOMPLETE) {
          errno = EAGAIN;
          return false;
        }
        writing = false;
        writeFailed = true;
        errno = EIO;
        return false;
      }
      writing = false;
      if (done == 0) {
        writeFailed = true;
        errno = EIO;
        return false;
      }
      outputHead += done;
    }
    // Bounded by the buffer cap even if a driver completes short writes
    // synchronously. No waits or unbounded user-space queue on producer
    // threads.
    while (outputHead < output.size()) {
      ResetEvent(write.hEvent);
      write.Internal = write.InternalHigh = 0;
      if (!WriteFile(port, output.data() + outputHead,
                     static_cast<DWORD>(output.size() - outputHead), nullptr,
                     &write)) {
        if (GetLastError() == ERROR_IO_PENDING) {
          writing = true;
          queued.store(output.size() - outputHead, std::memory_order_release);
          errno = EAGAIN;
          return false;
        }
        writeFailed = true;
        errno = EIO;
        return false;
      }
      DWORD done = 0;
      if (!GetOverlappedResult(port, &write, &done, FALSE) || done == 0) {
        writeFailed = true;
        errno = EIO;
        return false;
      }
      outputHead += done;
    }
    output.clear();
    outputHead = 0;
    queued.store(0, std::memory_order_release);
    return true;
  }
};
WindowsSerial *transport(SerialDescriptor fd) {
  return reinterpret_cast<WindowsSerial *>(fd);
}
} // namespace

SerialDescriptor SerialOpen(const Napi::CallbackInfo &info) noexcept {
  const auto env = info.Env();
  try {
    auto path = convert<std::string>(info[0]);
    const auto baud = optionalArgument<uint32_t>(info[1], 115200);
    switch (baud) {
    case 9600:
    case 19200:
    case 38400:
    case 57600:
    case 115200:
    case 230400:
      break;
    default:
      JS_THROW(Error, "Unsupported baud rate: " + std::to_string(baud), -1);
    }
    // \\.\COM10 also works for COM1; use the device namespace consistently.
    if (path.rfind("\\\\.\\", 0) != 0) path = "\\\\.\\" + path;
    const int count = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS,
                                          path.c_str(), -1, nullptr, 0);
    if (!count) JS_THROW(Error, "Invalid UTF-8 serial port path", -1);
    std::wstring wide(static_cast<size_t>(count), L'\0');
    MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path.c_str(), -1,
                        wide.data(), count);
    auto state = std::make_unique<WindowsSerial>();
    state->port =
        CreateFileW(wide.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr,
                    OPEN_EXISTING, FILE_FLAG_OVERLAPPED, nullptr);
    if (state->port == INVALID_HANDLE_VALUE)
      JS_THROW(Error,
               "Failed to open serial port: " + path + " (Windows error " +
                   std::to_string(GetLastError()) + ")",
               -1);
    DCB dcb{};
    dcb.DCBlength = sizeof(dcb);
    if (!GetCommState(state->port, &dcb))
      JS_THROW(Error, "Failed to get serial port attributes", -1);
    dcb.BaudRate = baud;
    dcb.ByteSize = 8;
    dcb.Parity = NOPARITY;
    dcb.StopBits = ONESTOPBIT;
    dcb.fBinary = TRUE;
    dcb.fParity = FALSE;
    dcb.fOutxCtsFlow = dcb.fOutxDsrFlow = FALSE;
    dcb.fDtrControl = DTR_CONTROL_ENABLE;
    dcb.fDsrSensitivity = FALSE;
    dcb.fOutX = dcb.fInX = FALSE;
    dcb.fErrorChar = dcb.fNull = dcb.fAbortOnError = FALSE;
    dcb.fRtsControl = RTS_CONTROL_DISABLE;
    COMMTIMEOUTS timeouts{};
    // Return buffered bytes immediately; otherwise await the first byte for
    // at most one rx sweep tick. Write timeout is disabled: overlapped writes
    // never wait on producers and cancellation owns shutdown.
    timeouts.ReadIntervalTimeout = MAXDWORD;
    timeouts.ReadTotalTimeoutMultiplier = MAXDWORD;
    timeouts.ReadTotalTimeoutConstant = 50;
    if (!SetCommState(state->port, &dcb) ||
        !SetCommTimeouts(state->port, &timeouts) ||
        !SetupComm(state->port, 64 * 1024, 64 * 1024) ||
        !PurgeComm(state->port, PURGE_RXCLEAR | PURGE_TXCLEAR))
      JS_THROW(Error, "Failed to configure serial port", -1);
    state->read.hEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    state->write.hEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!state->read.hEvent || !state->write.hEvent)
      JS_THROW(Error, "Failed to create serial I/O events", -1);
    return reinterpret_cast<SerialDescriptor>(state.release());
  } catch (const std::exception &e) {
    JS_THROW(Error, e.what(), -1);
  } catch (...) {
    JS_THROW(Error, "Failed to open serial port", -1);
  }
}

std::ptrdiff_t SerialWrite(SerialDescriptor fd, const void *data,
                           size_t bytes) {
  auto *s = transport(fd);
  if (!s->progress()) return -1;
  if (bytes > kWindowsWriteCap) {
    errno = EMSGSIZE;
    return -1;
  }
  if (!bytes) return 0;
  const auto *first = static_cast<const uint8_t *>(data);
  s->output.assign(first, first + bytes);
  s->queued.store(bytes, std::memory_order_release);
  s->progress();
  if (s->writeFailed) return -1;
  // Accepted into owned storage (possibly still pending), framing intact.
  return static_cast<std::ptrdiff_t>(bytes);
}
void SerialProgress(SerialDescriptor fd) { transport(fd)->progress(); }
int SerialOutq(SerialDescriptor fd) {
  auto *s = transport(fd);
  COMSTAT stat{};
  DWORD errors = 0;
  if (!ClearCommError(s->port, &errors, &stat)) return -1;
  // Driver queue and current overlapped buffer can describe the same bytes.
  return static_cast<int>(std::max<size_t>(
      stat.cbOutQue, s->queued.load(std::memory_order_acquire)));
}
std::ptrdiff_t SerialRead(SerialDescriptor fd, void *data, size_t bytes,
                          int timeoutMs) {
  auto *s = transport(fd);
  if (!s->reading) {
    ResetEvent(s->read.hEvent);
    s->read.Internal = s->read.InternalHigh = 0;
    if (!ReadFile(s->port, s->input.data(),
                  static_cast<DWORD>(std::min(bytes, s->input.size())), nullptr,
                  &s->read)) {
      if (GetLastError() != ERROR_IO_PENDING) {
        errno = EIO;
        return -1;
      }
    }
    s->reading = true;
  }
  const auto ready =
      WaitForSingleObject(s->read.hEvent, static_cast<DWORD>(timeoutMs));
  if (ready == WAIT_TIMEOUT) {
    errno = EAGAIN;
    return -1;
  }
  if (ready != WAIT_OBJECT_0) {
    errno = EIO;
    return -1;
  }
  DWORD done = 0;
  if (!GetOverlappedResult(s->port, &s->read, &done, FALSE)) {
    s->reading = false;
    errno = EIO;
    return -1;
  }
  s->reading = false;
  std::memcpy(data, s->input.data(), done);
  return static_cast<std::ptrdiff_t>(done);
}
bool SerialDrain(SerialDescriptor fd, int timeoutMs) {
  const auto deadline =
      std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
  do {
    auto *s = transport(fd);
    s->progress();
    if (s->writeFailed) return false;
    const int queue = SerialOutq(fd);
    if (queue < 0) return false;
    if (queue == 0) return true;
    std::this_thread::sleep_for(std::chrono::milliseconds(1));
  } while (std::chrono::steady_clock::now() < deadline);
  return false;
}
void SerialCancel(SerialDescriptor fd) {
  CancelIoEx(transport(fd)->port, nullptr);
}
void SerialClose(SerialDescriptor fd) { delete transport(fd); }
#endif
