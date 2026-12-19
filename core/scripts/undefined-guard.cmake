# Fails the build when the addon at FILE leaves a project symbol unresolved.
# Addons link with dynamic_lookup (macOS) or allow undefined symbols (ELF), so
# a source file missing from the build links fine and crashes at its first
# call. Usage: cmake -DFILE=<addon> -P undefined-guard.cmake
find_program(NM nm REQUIRED)
execute_process(COMMAND ${NM} -u -C ${FILE} OUTPUT_VARIABLE undefined RESULT_VARIABLE status)
if(NOT status EQUAL 0)
  message(FATAL_ERROR "undefined-guard: nm failed on ${FILE}")
endif()
string(REGEX MATCHALL "[^\n]*(Motion::|convert<)[^\n]*" missing "${undefined}")
if(missing)
  file(REMOVE ${FILE})
  list(JOIN missing "\n  " lines)
  message(FATAL_ERROR "undefined-guard: ${FILE} leaves project symbols unresolved "
                      "(a source file is missing from the build; re-run cmake):\n  ${lines}")
endif()
