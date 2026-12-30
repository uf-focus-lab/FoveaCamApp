# =============================================================================
# Host tests and the firmware simulator
# =============================================================================
# License: MIT
# Author: Yuxuan Zhang (zhangyuxuan@ufl.edu)
# =============================================================================
cmake_minimum_required(VERSION 3.19)
project(tests)
set(PROJECT_HOME ${CMAKE_CURRENT_SOURCE_DIR})

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)
set(CMAKE_BUILD_TYPE Debug)
set(CMAKE_CXX_FLAGS_DEBUG "-g -DDEBUG")
set(CMAKE_CXX_FLAGS_RELEASE "-O3")

enable_testing()

# The pinned Aravis and OpenCV that the core links (core/scripts/env.cjs).
if(NOT WIN32)
  find_program(NODE NAMES node REQUIRED)
  execute_process(COMMAND ${NODE} ${PROJECT_HOME}/../core/scripts/env.cjs
    OUTPUT_VARIABLE NATIVE_ENV OUTPUT_STRIP_TRAILING_WHITESPACE COMMAND_ERROR_IS_FATAL ANY)
  string(REPLACE "\n" ";" NATIVE_ENV "${NATIVE_ENV}")
  foreach(ENTRY ${NATIVE_ENV})
    string(REGEX MATCH "^([^=]+)=(.*)$" ENTRY "${ENTRY}")
    set(ENV{${CMAKE_MATCH_1}} "${CMAKE_MATCH_2}")
  endforeach()
  set(OpenCV_DIR $ENV{OpenCV_DIR} CACHE PATH "The pinned OpenCV" FORCE)
endif()

include_directories(${PROJECT_HOME}/../lib/)
file(GLOB SHARED_LIB_SRCS CONFIGURE_DEPENDS ${PROJECT_HOME}/../lib/**/*.cpp)
add_library(fovea_shared STATIC ${SHARED_LIB_SRCS})

# The wire protocol alone, so the firmware build never depends on the other
# shared libraries.
file(GLOB PROTOCOL_SRCS CONFIGURE_DEPENDS ${PROJECT_HOME}/../lib/Protocol/*.cpp)
add_library(fovea_protocol STATIC ${PROTOCOL_SRCS})

# The firmware translation units, compiled for the host behind the HAL shim in
# fw-sim/shim on a simulated clock. FOVEA_HOST_SIM gates the few host seams;
# PlatformIO never defines it.
set(FW_DIR ${PROJECT_HOME}/../firmware)
file(GLOB FIRMWARE_SRCS CONFIGURE_DEPENDS ${FW_DIR}/src/*.cpp)
add_library(firmware_host STATIC
  ${PROJECT_HOME}/fw-sim/hal.cpp
  ${PROJECT_HOME}/fw-sim/platform.cpp
  ${PROJECT_HOME}/fw-sim/store-medium.cpp
  ${FIRMWARE_SRCS})
target_include_directories(firmware_host BEFORE PUBLIC
  ${PROJECT_HOME}/fw-sim/shim
  ${FW_DIR}/include
)
target_compile_definitions(firmware_host PUBLIC FOVEA_HOST_SIM)
target_compile_options(firmware_host PRIVATE $<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-O2>)
target_link_libraries(firmware_host PUBLIC fovea_protocol)

# The planning kernel alone, for firmware tests that play what the host
# planner sends.
file(GLOB MOTION_SRCS CONFIGURE_DEPENDS ${PROJECT_HOME}/../lib/Motion/*.cpp)
add_library(fovea_motion STATIC ${MOTION_SRCS})
target_compile_options(fovea_motion PRIVATE $<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-O2>)

# The in-process bench every firmware test drives the firmware with.
add_library(firmware_bench STATIC ${PROJECT_HOME}/fw-sim/bench.cpp)
target_link_libraries(firmware_bench PUBLIC firmware_host)

# One executable per test file. fw-*.cpp and paired-commit-boundary run the
# firmware; serial-service needs only its headers; the rest link the shared
# libraries.
file(GLOB TEST_SRCS CONFIGURE_DEPENDS ${PROJECT_HOME}/*.cpp)
list(FILTER TEST_SRCS EXCLUDE REGEX "/(conversions|led-strip-tracker|vergence-pictures|target-detector|ref-count|stream-graph|stream-lifetime|motion-virtual|motion-units|exposure-join)[.]cpp$")
foreach(SRC ${TEST_SRCS})
  get_filename_component(TEST_NAME ${SRC} NAME_WE)
  add_executable(${TEST_NAME} ${SRC})
  if(TEST_NAME STREQUAL "fw-lifted")
    target_link_libraries(${TEST_NAME} PRIVATE firmware_bench fovea_motion)
    target_compile_options(${TEST_NAME} PRIVATE $<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-O2>)
  elseif(TEST_NAME MATCHES "^fw-" AND NOT TEST_NAME STREQUAL "fw-sim-check")
    target_link_libraries(${TEST_NAME} PRIVATE firmware_bench)
  elseif(TEST_NAME MATCHES "^motion-")
    target_link_libraries(${TEST_NAME} PRIVATE fovea_motion fovea_protocol)
    target_compile_options(${TEST_NAME} PRIVATE $<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-O2>)
  elseif(TEST_NAME STREQUAL "paired-commit-boundary" OR TEST_NAME STREQUAL "serial-service")
    target_link_libraries(${TEST_NAME} PRIVATE firmware_host)
  elseif(TEST_NAME STREQUAL "fw-sim-check" OR TEST_NAME STREQUAL "cobs" OR TEST_NAME STREQUAL "frame-crc")
    target_link_libraries(${TEST_NAME} PRIVATE fovea_protocol)
  else()
    target_link_libraries(${TEST_NAME} PRIVATE fovea_shared)
  endif()
  add_test(NAME ${TEST_NAME} COMMAND ${TEST_NAME} WORKING_DIRECTORY ${PROJECT_HOME})
endforeach()
set_tests_properties(fw-sim-check PROPERTIES
  ENVIRONMENT FOVEA_FW_SIM_EXECUTABLE=$<TARGET_FILE:fovea-fw-sim>)

# motion-virtual: the core's motion stream and serial link with the firmware on
# one virtual clock (virtual/world.h). virtual/napi.h stands in for the N-API
# names their headers mention. No ctest target: the gate runs it.
set(CORE_DIR ${PROJECT_HOME}/../core)
file(GLOB VIRTUAL_SRCS CONFIGURE_DEPENDS ${PROJECT_HOME}/virtual/*.cpp)
file(GLOB CORE_MOTION_SRCS CONFIGURE_DEPENDS ${CORE_DIR}/src/Motion?*.cpp)
add_library(core_motion STATIC ${CORE_MOTION_SRCS}
  ${CORE_DIR}/src/ControllerLink.cpp
  ${CORE_DIR}/src/ThreadMeter.cpp
  ${CORE_DIR}/lib/utils/debug.cpp)
target_include_directories(core_motion BEFORE PUBLIC
  ${PROJECT_HOME}/virtual ${CORE_DIR}/include ${CORE_DIR}/lib)
target_compile_options(core_motion PRIVATE $<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-O2>)
target_link_libraries(core_motion PUBLIC fovea_protocol fovea_motion)
add_executable(motion-virtual ${PROJECT_HOME}/motion-virtual.cpp ${VIRTUAL_SRCS})
target_compile_options(motion-virtual PRIVATE $<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-O2>)
target_link_libraries(motion-virtual PRIVATE core_motion firmware_host)
# motion-joint: those of its scenarios that hold the planner and the firmware to
# each other, each flown twice.
add_test(NAME motion-joint COMMAND motion-virtual
  103/ellipse-50hz-1 103/sawtooth-50hz-1 100/default 98/imm-tri250-liney-0
  107/centre 97/liney-starved300 wire/scan-segments-lost laps/stable-drift
  host/js-dead host/process-dead search/visits-on-trial-then-halt-L
  track/stamped-ahead halt/both-step1 servo/host-stale servo/host-stale-unseen)
set_tests_properties(motion-joint PROPERTIES RUN_SERIAL TRUE TIMEOUT 600)

# motion-units: the units of the core's motion stream, each on its own.
add_executable(motion-units ${PROJECT_HOME}/motion-units.cpp)
target_link_libraries(motion-units PRIVATE core_motion)
add_test(NAME motion-units COMMAND motion-units)

add_executable(exposure-join ${PROJECT_HOME}/exposure-join.cpp ${CORE_DIR}/src/ExposureJoin.cpp)
target_link_libraries(exposure-join PRIVATE core_motion)
add_test(NAME exposure-join COMMAND exposure-join ${PROJECT_HOME}/exposure-join.golden)

# fovea-fw-sim: the real firmware on a pty, paced to the wall clock, with a
# stdin control channel for strobe injection. See fw-sim/main.cpp.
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
add_executable(conversions
  ${PROJECT_HOME}/conversions.cpp
  ${CORE_DIR}/lib/Aravis/Conversions.cpp
  ${CORE_DIR}/lib/Aravis/Error.cpp
)
target_include_directories(conversions PRIVATE ${CORE_DIR}/lib)
target_link_libraries(conversions PRIVATE PkgConfig::ARAVIS)
add_test(NAME conversions COMMAND conversions)

# The stream graph and its lifetime rules, without Node.
file(GLOB GRAPH_SRCS CONFIGURE_DEPENDS ${CORE_DIR}/lib/Graph/*.cpp)
add_library(fovea_graph STATIC ${GRAPH_SRCS} ${CORE_DIR}/src/ShmWrite.cpp
  ${CORE_DIR}/src/ThreadMeter.cpp ${CORE_DIR}/lib/utils/debug.cpp)
target_include_directories(fovea_graph PUBLIC ${CORE_DIR}/include ${CORE_DIR}/lib)
target_compile_options(fovea_graph PUBLIC $<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-O1>)
foreach(TEST_NAME stream-graph stream-lifetime)
  add_executable(${TEST_NAME} ${TEST_NAME}.cpp)
  target_link_libraries(${TEST_NAME} PRIVATE fovea_graph)
  add_test(NAME ${TEST_NAME} COMMAND ${TEST_NAME})
  set_tests_properties(${TEST_NAME} PROPERTIES TIMEOUT 120)
endforeach()
# Its threads race for the processor: a second alone, minutes beside other tests.
set_tests_properties(stream-lifetime PROPERTIES RUN_SERIAL TRUE)

add_executable(ref-count ref-count.cpp ${CORE_DIR}/lib/utils/debug.cpp)
target_include_directories(ref-count PRIVATE ${CORE_DIR}/include ${CORE_DIR}/lib)
add_test(NAME ref-count COMMAND ref-count)

find_package(OpenCV QUIET COMPONENTS core imgproc imgcodecs video tracking)
if(OpenCV_FOUND)
  add_executable(led-strip-tracker led-strip-tracker.cpp)
  target_link_libraries(led-strip-tracker PRIVATE ${OpenCV_LIBS})
  add_test(NAME led-strip-tracker COMMAND led-strip-tracker)
  target_compile_options(led-strip-tracker PRIVATE $<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-O3>)
  add_executable(vergence-pictures vergence-pictures.cpp)
  target_link_libraries(vergence-pictures PRIVATE ${OpenCV_LIBS})
  target_compile_options(vergence-pictures PRIVATE $<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-O3>)
  add_test(NAME vergence-pictures COMMAND vergence-pictures)
endif()

# target-detector: against its numpy reference, which renders the frames.
find_package(OpenCV QUIET COMPONENTS core imgproc imgcodecs aruco)
find_program(PYTHON NAMES python3)
execute_process(COMMAND ${PYTHON} -c "import cv2, numpy" RESULT_VARIABLE NO_CV2 OUTPUT_QUIET ERROR_QUIET)
if(OpenCV_FOUND AND NO_CV2 EQUAL 0)
  add_executable(target-detector target-detector.cpp ${CORE_DIR}/src/TargetDetector.cpp)
  target_include_directories(target-detector PRIVATE ${CORE_DIR}/include)
  target_link_libraries(target-detector PRIVATE ${OpenCV_LIBS})
  target_compile_options(target-detector PRIVATE $<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-O2>)
  set(TARGET_CASES ${CMAKE_CURRENT_BINARY_DIR}/target-cases)
  add_test(NAME target-cases COMMAND ${PYTHON} ${PROJECT_HOME}/../scripts/target-detect.py cases ${TARGET_CASES})
  add_test(NAME target-detector COMMAND target-detector ${TARGET_CASES})
  set_tests_properties(target-cases PROPERTIES FIXTURES_SETUP target-cases)
  set_tests_properties(target-detector PROPERTIES FIXTURES_REQUIRED target-cases)
else()
  message(STATUS "target-detector needs OpenCV with aruco, and python3 with cv2 - skipped")
endif()
