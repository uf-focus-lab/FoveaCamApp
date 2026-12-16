# =============================================================================
# Build Recipe For Node.js core Addon Module
# =============================================================================
# License: MIT
# Author: Yuxuan Zhang (zhangyuxuan@ufl.edu)
# =============================================================================
cmake_minimum_required(VERSION 3.10)
project(tests)
set(PROJECT_HOME ${CMAKE_CURRENT_SOURCE_DIR})

# CMake Parameters and Variables
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)
set(CMAKE_BUILD_TYPE Debug)

set(SRC_DIR ${PROJECT_HOME})
# Get all the cpp files in the src directory
file(GLOB SRCS ${SRC_DIR}/*.cpp ${SRC_DIR}/**/*.cpp)
# fw-sim/ is a MULTI-file target (fovea-fw-sim, declared below), not part of
# the one-executable-per-file convention.
list(FILTER SRCS EXCLUDE REGEX "/fw-sim/")
# Tests with external dependencies have their own link targets.
list(FILTER SRCS EXCLUDE REGEX "/(conversions|led-strip-tracker)[.]cpp$")

# set(CMAKE_CXX_FLAGS "-Wall -Wno-ignored-qualifiers")
set(CMAKE_CXX_FLAGS_DEBUG "-g -DDEBUG")
set(CMAKE_CXX_FLAGS_RELEASE "-O3")

# header files and libraries
include_directories(
  ${PROJECT_HOME}/../lib/ # Shared lib
)

# Project Local Library
file(GLOB SHARED_LIB_SRCS ${PROJECT_HOME}/../lib/**/*.cpp)

# Build Targets
foreach(SRC ${SRCS})
  get_filename_component(TEST_NAME ${SRC} NAME_WE)
  add_executable(${TEST_NAME} ${SRC} ${SHARED_LIB_SRCS})
endforeach()

# Deterministic applied-state test uses the actual Streams implementation and
# a blocking DAC seam, with the same Arduino declarations as firmware simulation.
target_include_directories(paired-commit-state BEFORE PRIVATE
  ${PROJECT_HOME}/fw-sim/shim
  ${PROJECT_HOME}/../firmware/include
)
target_compile_definitions(paired-commit-state PRIVATE FOVEA_HOST_SIM)

target_include_directories(paired-commit-boundary BEFORE PRIVATE
  ${PROJECT_HOME}/fw-sim/shim
  ${PROJECT_HOME}/../firmware/include
)
target_compile_definitions(paired-commit-boundary PRIVATE FOVEA_HOST_SIM)
target_sources(paired-commit-boundary PRIVATE
  ${PROJECT_HOME}/fw-sim/hal.cpp
  ${PROJECT_HOME}/../firmware/src/MEMS.cpp
  ${PROJECT_HOME}/../firmware/src/Streams.cpp
  ${PROJECT_HOME}/../firmware/src/Global.cpp
)

foreach(target IN ITEMS terminal-trajectory rolling-trajectory)
  target_include_directories(${target} BEFORE PRIVATE
    ${PROJECT_HOME}/fw-sim/shim
    ${PROJECT_HOME}/../firmware/include
  )
  target_compile_definitions(${target} PRIVATE FOVEA_HOST_SIM)
  target_sources(${target} PRIVATE
    ${PROJECT_HOME}/fw-sim/hal.cpp
    ${PROJECT_HOME}/../firmware/src/Protocol.cpp
    ${PROJECT_HOME}/../firmware/src/MEMS.cpp
    ${PROJECT_HOME}/../firmware/src/Streams.cpp
    ${PROJECT_HOME}/../firmware/src/Visit.cpp
    ${PROJECT_HOME}/../firmware/src/Trajectory.cpp
    ${PROJECT_HOME}/../firmware/src/Capture.cpp
    ${PROJECT_HOME}/../firmware/src/Global.cpp
  )
endforeach()

target_include_directories(foreground-trajectory BEFORE PRIVATE
  ${PROJECT_HOME}/fw-sim/shim
  ${PROJECT_HOME}/../firmware/include
)
target_compile_definitions(foreground-trajectory PRIVATE FOVEA_HOST_SIM FOVEA_TRAJECTORY_TIMING)
target_sources(foreground-trajectory PRIVATE
  ${PROJECT_HOME}/fw-sim/hal.cpp
  ${PROJECT_HOME}/../firmware/src/Firmware.cpp
  ${PROJECT_HOME}/../firmware/src/Protocol.cpp
  ${PROJECT_HOME}/../firmware/src/MEMS.cpp
  ${PROJECT_HOME}/../firmware/src/Streams.cpp
  ${PROJECT_HOME}/../firmware/src/Trajectory.cpp
  ${PROJECT_HOME}/../firmware/src/Visit.cpp
  ${PROJECT_HOME}/../firmware/src/TrajectoryTiming.cpp
  ${PROJECT_HOME}/../firmware/src/Capture.cpp
  ${PROJECT_HOME}/../firmware/src/Global.cpp
)

target_include_directories(trajectory-timing BEFORE PRIVATE
  ${PROJECT_HOME}/fw-sim/shim
  ${PROJECT_HOME}/../firmware/include
)
target_compile_definitions(trajectory-timing PRIVATE FOVEA_HOST_SIM)

# ------------------------------------------------------------------------------
# fovea-fw-sim — firmware-in-the-loop simulator: the REAL firmware translation
# units compiled for the host behind the thin HAL shim in fw-sim/shim
# (Arduino/core_pins stand-ins). Firmware.cpp is NOT compiled — the sim's
# main.cpp provides the pump + a verbatim copy of its dispatch switch.
# Exceptions stay ON (host default): lib/crash.h's CRASH throws like it does
# in core; the firmware's extern crash() is declared by the shim <Arduino.h>
# and defined by firmware/src/Global.cpp. FOVEA_HOST_SIM gates the single
# host seam (the ARM `bkpt` in firmware/src/Protocol.cpp); PlatformIO never
# defines it, so the MCU build is unchanged.
# ------------------------------------------------------------------------------
set(FW_DIR ${PROJECT_HOME}/../firmware)
add_executable(fovea-fw-sim
  ${PROJECT_HOME}/fw-sim/main.cpp
  ${PROJECT_HOME}/fw-sim/hal.cpp
  ${FW_DIR}/src/Protocol.cpp
  ${FW_DIR}/src/Streams.cpp
  ${FW_DIR}/src/Capture.cpp
  ${FW_DIR}/src/Visit.cpp
  ${FW_DIR}/src/Trajectory.cpp
  ${FW_DIR}/src/TrajectoryTiming.cpp
  ${FW_DIR}/src/Global.cpp
  ${FW_DIR}/src/MEMS.cpp
  ${SHARED_LIB_SRCS}
)
target_include_directories(fovea-fw-sim BEFORE PRIVATE
  ${PROJECT_HOME}/fw-sim/shim
  ${FW_DIR}/include
)
target_compile_definitions(fovea-fw-sim PRIVATE FOVEA_HOST_SIM)
# The simulated SPI transfers must finish within a 40 µs tick in paced tests.
target_compile_options(fovea-fw-sim PRIVATE $<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-O2>)
if(NOT APPLE)
  # openpty lives in libutil on Linux; it is in libc on macOS (<util.h>).
  target_link_libraries(fovea-fw-sim util)
endif()

# ------------------------------------------------------------------------------
# conversions — link-time guard for core/lib/Aravis/Conversions.cpp. A normally
# linked executable (no dynamic undefined lookup, unlike the node addon), so a
# convert<> specialization the test references but nobody defines fails the
# LINK instead of segfaulting on first call at the rig.
# ------------------------------------------------------------------------------
find_package(PkgConfig REQUIRED)
pkg_check_modules(ARAVIS REQUIRED IMPORTED_TARGET aravis-0.8)
set(CORE_DIR ${PROJECT_HOME}/../core)
add_executable(conversions
  ${PROJECT_HOME}/conversions.cpp
  ${CORE_DIR}/lib/Aravis/Conversions.cpp
  ${CORE_DIR}/lib/Aravis/Error.cpp
)
target_include_directories(conversions PRIVATE ${CORE_DIR}/lib)
target_link_libraries(conversions PRIVATE PkgConfig::ARAVIS)

find_package(OpenCV QUIET COMPONENTS core imgproc imgcodecs video tracking)
if(OpenCV_FOUND)
  add_executable(led-strip-tracker led-strip-tracker.cpp)
  target_link_libraries(led-strip-tracker PRIVATE ${OpenCV_LIBS})
  target_compile_options(led-strip-tracker PRIVATE $<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-O3>)
endif()
