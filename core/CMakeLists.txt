# =============================================================================
# Build Recipe For Node.js core Addon Module
# =============================================================================
# License: MIT
# Author: Yuxuan Zhang (zhangyuxuan@ufl.edu)
# =============================================================================
cmake_minimum_required(VERSION 3.15)
project(core)
set(PROJECT_HOME ${CMAKE_CURRENT_SOURCE_DIR})
list(APPEND CMAKE_MODULE_PATH ${PROJECT_HOME}/scripts)

# CMake Parameters and Variables
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)
# Optimized-with-symbols, ALWAYS. BUILD_TYPE is Debug but CMAKE_CXX_FLAGS_DEBUG
# below forces -O2: at -O0 the recorder's vector copies run byte-by-byte
# (~82 fps writer vs ~1500 fps at -O2). `-g` stays: the crash handler's
# backtraces need symbols. `-DDEBUG` stays: it only gates the env-controlled
# VERBOSE logging.
if(WIN32)
  # vcpkg x64-windows and Electron use the release dynamic CRT. Keep symbols
  # without selecting debug CRT/OpenCV DLLs in a distributable addon.
  set(CMAKE_BUILD_TYPE RelWithDebInfo)
  set(CMAKE_MSVC_RUNTIME_LIBRARY MultiThreadedDLL)
  set(CMAKE_MAP_IMPORTED_CONFIG_DEBUG Release)
else()
  set(CMAKE_BUILD_TYPE Debug)
endif()

set(SRC_DIR ${PROJECT_HOME}/src)
set(INC_DIR ${PROJECT_HOME}/include)
# Get all the cpp files in the src directory
file(GLOB SRCS CONFIGURE_DEPENDS ${SRC_DIR}/*.cpp ${SRC_DIR}/**/*.cpp)

# set(CMAKE_CXX_FLAGS "-Wall -Wno-ignored-qualifiers")
if(MSVC)
  set(CMAKE_CXX_FLAGS_DEBUG "/O2 /Zi /DDEBUG /DNDEBUG")
  set(CMAKE_CXX_FLAGS_RELEASE "/O2 /Zi /DNDEBUG")
  set(CMAKE_CXX_FLAGS_RELWITHDEBINFO "/O2 /Zi /DNDEBUG")
  add_compile_options(/EHsc /utf-8 /Zc:__cplusplus /bigobj)
  add_compile_definitions(NOMINMAX WIN32_LEAN_AND_MEAN NOGDI _CRT_SECURE_NO_WARNINGS _ITERATOR_DEBUG_LEVEL=0)
else()
  set(CMAKE_CXX_FLAGS_DEBUG "-O2 -g -DDEBUG")
  set(CMAKE_CXX_FLAGS_RELEASE "-O3")
endif()
add_definitions(${CXX_FLAGS})
# When a Napi::Error can't be rethrown into JS (env terminating, or an
# exception already pending), node-addon-api otherwise throws AGAIN inside a
# noexcept frame -> libc++ "terminating due to uncaught exception of type
# Napi::Error" -> SIGABRT. This define turns exactly those unthrowable states
# into no-ops.
add_definitions(-DNODE_API_SWALLOW_UNTHROWABLE_EXCEPTIONS)

# Dependencies
find_package(NodeApiHeaders REQUIRED)
find_package(NodeAddonApi REQUIRED)
if(WIN32)
  if(NOT MSVC OR NOT CMAKE_SIZEOF_VOID_P EQUAL 8)
    message(FATAL_ERROR "Windows addons require the MSVC x64 toolchain and x64-windows vcpkg dependencies")
  endif()
  find_package(PkgConfig REQUIRED)
  pkg_check_modules(ARAVIS REQUIRED IMPORTED_TARGET aravis-0.8)
  pkg_check_modules(LibUSB REQUIRED IMPORTED_TARGET libusb-1.0)
  set(ARAVIS_LIBRARIES PkgConfig::ARAVIS)
  set(LibUSB_LIBRARIES PkgConfig::LibUSB)
else()
  find_package(LibUSB REQUIRED)
  find_package(Aravis REQUIRED)
endif()
# The compression brick uses system zlib (libz) for per-frame intra-frame
# compression — no new dependency (CMake ships
# FindZLIB; libz is present on every target platform).
find_package(ZLIB REQUIRED)
find_package(OpenCV REQUIRED COMPONENTS
  core        # cv::Mat and basic structures
  imgproc     # cv::cvtColor and image processing
  aruco       # ArUco marker detection (future)
  tracking    # KCF tracker (future)
  OPTIONAL_COMPONENTS
  ximgproc    # WLS disparity refine (stereo-throughput.md) — a contrib module;
              # a build without it still compiles, `wls` degrades to a no-op
)
if(";${OpenCV_LIBS};" MATCHES ";opencv_ximgproc;")
  add_definitions(-DHAVE_OPENCV_XIMGPROC_WLS)
  message(STATUS "OpenCV ximgproc found — stereo WLS refine enabled")
else()
  message(STATUS "OpenCV ximgproc NOT found — stereo WLS refine disabled")
endif()
# header files and libraries
include_directories(
  ${INC_DIR}      # project local include directory
  ${PROJECT_HOME}/lib/
  ${PROJECT_HOME}/assets/
  ${PROJECT_HOME}/../lib/ # Shared lib
  ${CMAKE_JS_INC}
  ${NodeApiHeaders_INCLUDE_DIRS}
  ${NodeAddonApi_INCLUDE_DIRS}
  ${OpenCV_INCLUDE_DIRS}
  ${ARAVIS_INCLUDE_DIRS}
  ${LibUSB_INCLUDE_DIRS}
  ${ZLIB_INCLUDE_DIRS}
)

# Library linkables
link_directories(
  ${OpenCV_LIBRARY_DIRS}
  ${ARAVIS_LIBRARY_DIRS}
  ${LibUSB_LIBRARY_DIRS}
)

# Project Local Library
file(GLOB LIB_SRCS CONFIGURE_DEPENDS ${PROJECT_HOME}/lib/**/*.cpp)
file(GLOB SHARED_LIB_SRCS CONFIGURE_DEPENDS ${PROJECT_HOME}/../lib/**/*.cpp)

# Build Targets
add_library(core SHARED
  addon.cpp
  ${CMAKE_JS_SRC} # cmake-js Windows Electron delay-load hook
  ${SRCS}
  ${LIB_SRCS}
  ${SHARED_LIB_SRCS}
)

add_library(fovea_shm_reader SHARED
  reader/ShmReaderAddon.cpp
  ${CMAKE_JS_SRC} # reader is independently loaded in Electron renderer
  ${SRC_DIR}/ShmRead.cpp   # shared libc-only read TU (also compiled into core)
)


set_target_properties(core PROPERTIES
  PREFIX ""
  SUFFIX ".node"
)

set_target_properties(fovea_shm_reader PROPERTIES
  PREFIX ""
  SUFFIX ".node"
)

# Embed run paths so Electron can resolve ARAVIS/GenICam deps. The rpath tokens
# are platform-specific: macOS uses @loader_path, ELF (Linux) uses $ORIGIN.
if(APPLE)
  set_target_properties(core fovea_shm_reader PROPERTIES
    MACOSX_RPATH ON
    BUILD_RPATH "@loader_path"
    INSTALL_RPATH "@loader_path"
    INSTALL_NAME_DIR "@rpath"
  )
elseif(UNIX)
  set_target_properties(core fovea_shm_reader PROPERTIES
    BUILD_RPATH "$ORIGIN"
    INSTALL_RPATH "$ORIGIN"
  )
endif()

# Link with libraries
target_link_libraries(core PRIVATE
  ${CMAKE_JS_LIB}
  ${OpenCV_LIBS}
  ${ARAVIS_LIBRARIES}
  ${LibUSB_LIBRARIES}
  ${ZLIB_LIBRARIES}
)

target_link_libraries(fovea_shm_reader PRIVATE
  ${CMAKE_JS_LIB}
)

if(NOT MSVC)
  foreach(addon core fovea_shm_reader)
    add_custom_command(TARGET ${addon} POST_BUILD
      COMMAND ${CMAKE_COMMAND} -DFILE=$<TARGET_FILE:${addon}> -P ${PROJECT_HOME}/scripts/undefined-guard.cmake
      VERBATIM)
  endforeach()
endif()

if(MSVC)
  target_link_options(core PRIVATE /DEBUG)
  target_link_options(fovea_shm_reader PRIVATE /DEBUG)
elseif(UNIX AND NOT APPLE)
  # openpty is test-only but remains linked into core on Linux.
  target_link_libraries(core PRIVATE util)
endif()
