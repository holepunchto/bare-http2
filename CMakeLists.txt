cmake_minimum_required(VERSION 4.0)

find_package(cmake-bare REQUIRED PATHS node_modules/cmake-bare)
find_package(cmake-fetch REQUIRED PATHS node_modules/cmake-fetch)

project(bare_http2 C CXX)

fetch_package("github:holepunchto/libjstl#c425f86")

set(ENABLE_LIB_ONLY ON CACHE BOOL "" FORCE)
set(BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)
set(BUILD_STATIC_LIBS ON CACHE BOOL "" FORCE)

fetch_package("github:nghttp2/nghttp2#v1.68.0")

add_bare_module(bare_http2)

target_sources(
  ${bare_http2}
  PRIVATE
    binding.cc
)

target_link_libraries(
  ${bare_http2}
  PRIVATE
    jstl
    nghttp2
)
