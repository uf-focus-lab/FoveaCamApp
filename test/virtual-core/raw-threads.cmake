# Fails the build when a core source waits or runs work by a means that
# stepped.h and stepped-worker.h do not take over: it would run in real time.
# Usage: cmake -DCORE=<core> -DLIB=<lib> -P raw-threads.cmake
file(GLOB_RECURSE sources ${CORE}/src/*.cpp ${CORE}/src/*.h ${CORE}/include/*.h ${CORE}/lib/*.cpp ${CORE}/lib/*.h
  ${LIB}/*.h ${LIB}/*.cpp ${CORE}/addon.cpp)
set(raw "std::async|jthread|shared_mutex|shared_timed_mutex|[^_]timed_mutex|_semaphore|condition_variable_any|std::latch|std::barrier|uv_queue_work|napi_create_async_work|AsyncProgress|pthread_create|dispatch_async")
foreach(source ${sources})
  file(STRINGS ${source} lines REGEX "${raw}")
  foreach(line ${lines})
    string(APPEND found "\n  ${source}: ${line}")
  endforeach()
endforeach()
if(found)
  message(FATAL_ERROR "raw-threads: the virtual core does not take these over (test/virtual-core/stepped.h):${found}")
endif()
