# core_virtual: every core source again, its clock, serial port and threads
# virtual, with the firmware in the same process.
# spec: docs/spec/orchestration/virtual-core.md
cmake_minimum_required(VERSION 3.24)
project(virtual_core)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_BUILD_TYPE Debug)
set(CMAKE_CXX_FLAGS_DEBUG "-O2 -g -DDEBUG")
set(CMAKE_FIND_PACKAGE_TARGETS_GLOBAL ON)
# The object libraries end in a shared one.
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

get_filename_component(ROOT ${CMAKE_CURRENT_SOURCE_DIR}/../.. ABSOLUTE)
set(HERE ${CMAKE_CURRENT_SOURCE_DIR})
add_subdirectory(${ROOT}/core core EXCLUDE_FROM_ALL)
get_target_property(CORE_SOURCES core SOURCES)
get_target_property(CORE_INCLUDES core INCLUDE_DIRECTORIES)
get_target_property(CORE_LINKS core LINK_LIBRARIES)
get_target_property(CORE_LINK_DIRS core LINK_DIRECTORIES)
get_directory_property(CORE_DEFINITIONS DIRECTORY ${ROOT}/core COMPILE_DEFINITIONS)
list(FILTER CORE_SOURCES EXCLUDE REGEX "(^addon|/src/Serial|/src/HostClock)[.]cpp$")

file(GLOB FIRMWARE_SOURCES CONFIGURE_DEPENDS ${ROOT}/firmware/src/*.cpp)
add_library(firmware OBJECT ${FIRMWARE_SOURCES}
  ${ROOT}/test/fw-sim/hal.cpp ${ROOT}/test/fw-sim/platform.cpp ${ROOT}/test/fw-sim/store-medium.cpp)
target_include_directories(firmware PRIVATE ${ROOT}/test/fw-sim/shim ${ROOT}/firmware/include ${ROOT}/lib)
target_compile_definitions(firmware PRIVATE FOVEA_HOST_SIM)

add_library(world OBJECT ${ROOT}/test/virtual/world.cpp)
target_include_directories(world PRIVATE ${HERE} ${CORE_INCLUDES} ${ROOT}/test/fw-sim/shim ${ROOT}/firmware/include)
target_compile_definitions(world PRIVATE FOVEA_HOST_SIM FOVEA_VIRTUAL_CORE ${CORE_DEFINITIONS})
target_compile_options(world PRIVATE -include ${HERE}/stepped.h)

add_library(core_virtual SHARED ${CORE_SOURCES} addon.cpp stepped.cpp
  $<TARGET_OBJECTS:firmware> $<TARGET_OBJECTS:world>)
set_target_properties(core_virtual PROPERTIES PREFIX "" SUFFIX ".node")
target_include_directories(core_virtual PRIVATE ${HERE} ${CORE_INCLUDES})
target_compile_definitions(core_virtual PRIVATE ${CORE_DEFINITIONS})
target_compile_options(core_virtual PRIVATE -include ${HERE}/stepped.h "SHELL:-include ${HERE}/stepped-worker.h")
target_link_directories(core_virtual PRIVATE ${CORE_LINK_DIRS})
target_link_libraries(core_virtual PRIVATE ${CORE_LINKS})

add_custom_command(TARGET core_virtual PRE_LINK
  COMMAND ${CMAKE_COMMAND} -DCORE=${ROOT}/core -DLIB=${ROOT}/lib -P ${HERE}/raw-threads.cmake
  VERBATIM)
add_custom_command(TARGET core_virtual POST_BUILD
  COMMAND ${CMAKE_COMMAND} -DFILE=$<TARGET_FILE:core_virtual> -P ${ROOT}/core/scripts/undefined-guard.cmake
  VERBATIM)
