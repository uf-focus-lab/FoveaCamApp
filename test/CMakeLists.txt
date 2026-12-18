# =============================================================================
# Host tests and the firmware simulator
# =============================================================================
# License: MIT
# Author: Yuxuan Zhang (zhangyuxuan@ufl.edu)
# =============================================================================
cmake_minimum_required(VERSION 3.10)
project(tests)
set(PROJECT_HOME ${CMAKE_CURRENT_SOURCE_DIR})

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)
set(CMAKE_BUILD_TYPE Debug)
set(CMAKE_CXX_FLAGS_DEBUG "-g -DDEBUG")
set(CMAKE_CXX_FLAGS_RELEASE "-O3")

enable_testing()

include_directories(${PROJECT_HOME}/../lib/)
file(GLOB SHARED_LIB_SRCS ${PROJECT_HOME}/../lib/**/*.cpp)
add_library(fovea_shared STATIC ${SHARED_LIB_SRCS})

# The firmware translation units, compiled once for the host behind the HAL
# shim in fw-sim/shim. FOVEA_HOST_SIM gates the few host seams; PlatformIO
# never defines it.
set(FW_DIR ${PROJECT_HOME}/../firmware)
set(FIRMWARE_HOST_SOURCES
  ${PROJECT_HOME}/fw-sim/hal.cpp
  ${FW_DIR}/src/Firmware.cpp
  ${FW_DIR}/src/Protocol.cpp
  ${FW_DIR}/src/Dac.cpp
  ${FW_DIR}/src/Safety.cpp
  ${FW_DIR}/src/Capture.cpp
  ${FW_DIR}/src/Visit.cpp
  ${FW_DIR}/src/Trajectory.cpp
  ${FW_DIR}/src/TrajectoryTiming.cpp
  ${FW_DIR}/src/Global.cpp
  ${FW_DIR}/src/MEMS.cpp
)

function(add_firmware_host NAME)
  add_library(${NAME} STATIC ${FIRMWARE_HOST_SOURCES})
  target_include_directories(${NAME} BEFORE PUBLIC
    ${PROJECT_HOME}/fw-sim/shim
    ${FW_DIR}/include
  )
  target_compile_definitions(${NAME} PUBLIC FOVEA_HOST_SIM ${ARGN})
  # The simulated SPI transfers must finish within a 40 µs tick in paced tests.
  target_compile_options(${NAME} PRIVATE $<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-O2>)
  target_link_libraries(${NAME} PUBLIC fovea_shared)
endfunction()

add_firmware_host(firmware_host)
add_firmware_host(firmware_host_timing FOVEA_TRAJECTORY_TIMING)

# One executable per test file. Tests listed in FIRMWARE_TESTS link the host
# firmware; the rest link only the shared library.
file(GLOB TEST_SRCS ${PROJECT_HOME}/*.cpp)
list(FILTER TEST_SRCS EXCLUDE REGEX "/(conversions|led-strip-tracker)[.]cpp$")
set(FIRMWARE_TESTS paired-commit-state paired-commit-boundary cubic-trajectory
  terminal-trajectory rolling-trajectory trajectory-timing fw-trace)
foreach(SRC ${TEST_SRCS})
  get_filename_component(TEST_NAME ${SRC} NAME_WE)
  add_executable(${TEST_NAME} ${SRC})
  if(TEST_NAME STREQUAL "foreground-trajectory")
    target_link_libraries(${TEST_NAME} PRIVATE firmware_host_timing)
  elseif(TEST_NAME IN_LIST FIRMWARE_TESTS)
    target_link_libraries(${TEST_NAME} PRIVATE firmware_host)
  else()
    target_link_libraries(${TEST_NAME} PRIVATE fovea_shared)
  endif()
  add_test(NAME ${TEST_NAME} COMMAND ${TEST_NAME} WORKING_DIRECTORY ${PROJECT_HOME})
endforeach()
set_tests_properties(fw-sim-check PROPERTIES
  ENVIRONMENT FOVEA_FW_SIM_EXECUTABLE=$<TARGET_FILE:fovea-fw-sim>)

# fovea-fw-sim: the real firmware (setup and the Firmware service loop) on a
# pty, with a stdin control channel for strobe injection. See fw-sim/main.cpp.
add_executable(fovea-fw-sim ${PROJECT_HOME}/fw-sim/main.cpp)
target_link_libraries(fovea-fw-sim PRIVATE firmware_host)
add_dependencies(fw-sim-check fovea-fw-sim)
target_compile_options(fovea-fw-sim PRIVATE $<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-O2>)
if(NOT APPLE)
  target_link_libraries(fovea-fw-sim PRIVATE util)
endif()

# conversions: a normally linked executable, so a convert<> specialization the
# test references but nobody defines fails the link instead of segfaulting at
# the first call on the rig.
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
add_test(NAME conversions COMMAND conversions)

find_package(OpenCV QUIET COMPONENTS core imgproc imgcodecs video tracking)
if(OpenCV_FOUND)
  add_executable(led-strip-tracker led-strip-tracker.cpp)
  target_link_libraries(led-strip-tracker PRIVATE ${OpenCV_LIBS})
  add_test(NAME led-strip-tracker COMMAND led-strip-tracker)
  target_compile_options(led-strip-tracker PRIVATE $<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-O3>)
endif()
