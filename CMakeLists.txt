cmake_minimum_required(VERSION 3.20)

# macOS: one universal binary, so the same bundle loads in Resolve on Apple
# silicon and on Intel. Both must be set before project(); other platforms
# ignore them, and -D on the command line still wins over these defaults.
set(CMAKE_OSX_ARCHITECTURES "arm64;x86_64" CACHE STRING "macOS architectures to build")
set(CMAKE_OSX_DEPLOYMENT_TARGET "11.0" CACHE STRING "Oldest macOS the plugin loads on")

project(ResolveTextAnimator VERSION 1.0 LANGUAGES CXX)
if(APPLE)
  enable_language(OBJCXX)  # the native preset dialogs, src/preset_io_mac.mm
endif()

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

if(NOT CMAKE_BUILD_TYPE AND NOT CMAKE_CONFIGURATION_TYPES)
  set(CMAKE_BUILD_TYPE Release)
endif()

set(OFX_ROOT ${CMAKE_CURRENT_SOURCE_DIR}/external/openfx)
if(NOT EXISTS ${OFX_ROOT}/Support/Library/ofxsCore.cpp)
  message(FATAL_ERROR "OpenFX SDK missing. Run: git clone --depth 1 "
                      "https://github.com/AcademySoftwareFoundation/openfx.git external/openfx")
endif()

# --------------------------------------------------------------- core library
# Host-independent: no OFX headers, so the same code runs in the test harness.
add_library(rta_core STATIC
  src/segmentation.cpp
  src/animator.cpp
  src/compositor.cpp
  src/diagnostics.cpp
  src/text_engine.cpp
  src/title.cpp
)
target_include_directories(rta_core PUBLIC src)
# stb_truetype, for the Text tab's fonts (text_engine.cpp).
target_include_directories(rta_core PRIVATE external/stb)
if(MSVC)
  target_compile_options(rta_core PRIVATE /W4 /fp:fast)
  target_compile_definitions(rta_core PRIVATE _CRT_SECURE_NO_WARNINGS)
endif()

# ------------------------------------------------------------------- OFX plugin
# The Support library is compiled straight into the plugin. Consuming the
# openfx repo's own CMake drags in OpenGL/CUDA options and example plugins.
add_library(TextAnimator SHARED
  src/plugin.cpp
    src/preset.cpp
    src/preset_io.cpp
  src/interact/overlay.cpp
  src/interact/curve_widget.cpp
  src/interact/timeline_widget.cpp
  ${OFX_ROOT}/Support/Library/ofxsCore.cpp
  ${OFX_ROOT}/Support/Library/ofxsImageEffect.cpp
  ${OFX_ROOT}/Support/Library/ofxsInteract.cpp
  ${OFX_ROOT}/Support/Library/ofxsLog.cpp
  ${OFX_ROOT}/Support/Library/ofxsMultiThread.cpp
  ${OFX_ROOT}/Support/Library/ofxsParams.cpp
  ${OFX_ROOT}/Support/Library/ofxsProperty.cpp
  ${OFX_ROOT}/Support/Library/ofxsPropertyValidation.cpp
)
target_link_libraries(TextAnimator PRIVATE rta_core)
target_include_directories(TextAnimator PRIVATE
  ${OFX_ROOT}/include
  ${OFX_ROOT}/Support/include
  ${OFX_ROOT}/Support/Plugins/include
  # ofxsSupportPrivate.h: the raw suites, for Resolve's button row (button_row.h),
  # a parameter type the support library has no class for.
  ${OFX_ROOT}/Support/Library
)
set_target_properties(TextAnimator PROPERTIES PREFIX "" SUFFIX ".ofx")

# The Inspector tab faces (scripts/make-tab-faces.py). Copied into the bundle
# below; listed as link dependencies so that changing only an image still
# rebuilds the bundle -- otherwise nothing in the build notices it changed.
file(GLOB RTA_TAB_FACES CONFIGURE_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/packaging/tab-faces/*.png")
set_property(TARGET TextAnimator APPEND PROPERTY LINK_DEPENDS ${RTA_TAB_FACES})

if(MSVC)
  # Static CRT: an OFX bundle is loaded by a host that will not have our
  # redistributables, and a missing VCRUNTIME dll fails as a silent no-load.
  set_property(TARGET TextAnimator rta_core PROPERTY
               MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
  target_compile_definitions(TextAnimator PRIVATE _CRT_SECURE_NO_WARNINGS NOMINMAX WIN32_LEAN_AND_MEAN)
endif()

if(APPLE)
  target_sources(TextAnimator PRIVATE src/preset_io_mac.mm)
  set_source_files_properties(src/preset_io_mac.mm PROPERTIES COMPILE_OPTIONS "-fobjc-arc")
  target_link_libraries(TextAnimator PRIVATE "-framework AppKit" "-framework UniformTypeIdentifiers"
    "-framework CoreGraphics")
endif()

# ------------------------------------------------------------------ Metal path
# The Mac's GPU render path, the counterpart of the CUDA one below. Its kernels
# are compiled at runtime from source held in the plugin, so the build needs no
# Metal toolchain -- the command line tools are enough, as for everything else.
# -DRTA_ENABLE_METAL=OFF builds the CPU-only plugin, to compare against.
option(RTA_ENABLE_METAL "Build the Metal render path on macOS" ON)
if(APPLE AND RTA_ENABLE_METAL)
  target_sources(TextAnimator PRIVATE src/metal_compositor.mm)
  set_source_files_properties(src/metal_compositor.mm PROPERTIES COMPILE_OPTIONS "-fobjc-arc")
  target_compile_definitions(TextAnimator PRIVATE RTA_WITH_METAL=1)
  target_link_libraries(TextAnimator PRIVATE "-framework Metal" "-framework Foundation")
  message(STATUS "Metal enabled")

  # CPU-vs-Metal parity harness, the counterpart of cudatest.
  add_executable(metaltest tools/metaltest.cpp src/metal_compositor.mm)
  target_link_libraries(metaltest PRIVATE rta_core "-framework Metal" "-framework Foundation")
  target_include_directories(metaltest PRIVATE external/stb)
  target_compile_definitions(metaltest PRIVATE RTA_WITH_METAL=1)
else()
  target_compile_definitions(TextAnimator PRIVATE RTA_WITH_METAL=0)
endif()

# ------------------------------------------------------------------- CUDA path
# Optional: without a CUDA toolkit the plugin still builds and runs on the CPU.
# Never on macOS, which has no CUDA; there the CPU path is the render path.
# -DRTA_ENABLE_CUDA=OFF builds that same CPU-only plugin on Windows, which is
# the way to rehearse the Mac render path without a Mac.
option(RTA_ENABLE_CUDA "Build the CUDA render path when a toolkit is found" ON)
if(RTA_ENABLE_CUDA AND NOT APPLE)
  include(CheckLanguage)
  check_language(CUDA)
endif()
if(RTA_ENABLE_CUDA AND NOT APPLE AND CMAKE_CUDA_COMPILER)
  # Must be set BEFORE enable_language: that call installs a default (75 here),
  # after which a "if(NOT DEFINED ...)" guard silently never fires and the
  # plugin ships PTX-only code that the driver has to JIT.
  # CUDA 13 dropped everything below Turing. 120 is Blackwell (RTX 50-series).
  set(CMAKE_CUDA_ARCHITECTURES 75 86 89 120 CACHE STRING "CUDA archs to build" FORCE)
  enable_language(CUDA)
  target_sources(TextAnimator PRIVATE src/cuda_compositor.cu)
  target_compile_definitions(TextAnimator PRIVATE RTA_WITH_CUDA=1)
  set_target_properties(TextAnimator PROPERTIES
    CUDA_ARCHITECTURES "${CMAKE_CUDA_ARCHITECTURES}"
    CUDA_SEPARABLE_COMPILATION OFF
    # Static runtime for the same reason as the CRT: a missing cudart DLL would
    # show up as the plugin silently not appearing in Resolve.
    CUDA_RUNTIME_LIBRARY Static
  )
  message(STATUS "CUDA enabled (archs: ${CMAKE_CUDA_ARCHITECTURES})")

  # CPU-vs-CUDA parity harness. The CPU compositor is the reference segtest
  # exercises; in Resolve every frame goes through the CUDA one instead.
  add_executable(cudatest tools/cudatest.cpp src/cuda_compositor.cu)
  target_link_libraries(cudatest PRIVATE rta_core)
  # cudatest.cpp is host code that includes cuda_runtime.h, so it needs the
  # toolkit headers that .cu files get for free.
  target_include_directories(cudatest PRIVATE external/stb
                             ${CMAKE_CUDA_TOOLKIT_INCLUDE_DIRECTORIES})
  target_compile_definitions(cudatest PRIVATE RTA_WITH_CUDA=1 _CRT_SECURE_NO_WARNINGS)
  set_target_properties(cudatest PROPERTIES
    CUDA_ARCHITECTURES "${CMAKE_CUDA_ARCHITECTURES}"
    CUDA_RUNTIME_LIBRARY Static)
  if(MSVC)
    set_property(TARGET cudatest PROPERTY MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
  endif()

  # The shared device store. storetest: budgets, trimming and the readout.
  # deadlocktest: that the store never hangs a host whose GPU work waits on its
  # UI thread, which it once did on the way into the Fusion page. Run by hand.
  foreach(t storetest deadlocktest)
    add_executable(${t} tools/${t}.cpp src/cuda_compositor.cu)
    target_link_libraries(${t} PRIVATE rta_core)
    target_include_directories(${t} PRIVATE ${CMAKE_CUDA_TOOLKIT_INCLUDE_DIRECTORIES})
    target_compile_definitions(${t} PRIVATE RTA_WITH_CUDA=1 _CRT_SECURE_NO_WARNINGS)
    set_target_properties(${t} PROPERTIES
      CUDA_ARCHITECTURES "${CMAKE_CUDA_ARCHITECTURES}"
      CUDA_RUNTIME_LIBRARY Static)
    if(MSVC)
      set_property(TARGET ${t} PROPERTY MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
    endif()
  endforeach()
else()
  target_compile_definitions(TextAnimator PRIVATE RTA_WITH_CUDA=0)
  message(STATUS "CUDA off or not found - building CPU-only")
endif()

# Assemble the .ofx.bundle next to the binary. The folder under Contents names
# the platform, and an OFX host only looks in the one that matches its own.
set(BUNDLE_ROOT ${CMAKE_BINARY_DIR}/bundle/TextAnimator.ofx.bundle)
if(APPLE)
  set(BUNDLE ${BUNDLE_ROOT}/Contents/MacOS)
elseif(WIN32)
  set(BUNDLE ${BUNDLE_ROOT}/Contents/Win64)
else()
  set(BUNDLE ${BUNDLE_ROOT}/Contents/Linux-x86-64)
endif()
add_custom_command(TARGET TextAnimator POST_BUILD
  COMMAND ${CMAKE_COMMAND} -E make_directory ${BUNDLE}
  COMMAND ${CMAKE_COMMAND} -E copy $<TARGET_FILE:TextAnimator> ${BUNDLE}/TextAnimator.ofx
  # The tab faces, where button_row.h's TabFacesDir() looks for them. Before the
  # signing step below: the bundle's signature covers Resources.
  COMMAND ${CMAKE_COMMAND} -E copy_directory
          ${CMAKE_CURRENT_SOURCE_DIR}/packaging/tab-faces ${BUNDLE_ROOT}/Contents/Resources/tab-faces
  COMMENT "Assembling TextAnimator.ofx.bundle"
)
if(APPLE)
  configure_file(mac/Info.plist.in ${CMAKE_BINARY_DIR}/Info.plist @ONLY)
  # Ad-hoc signed as a whole bundle after the copy. Apple silicon refuses to
  # load unsigned arm64 code, and the linker's own signature covers only the
  # binary, not the Info.plist beside it.
  add_custom_command(TARGET TextAnimator POST_BUILD
    COMMAND ${CMAKE_COMMAND} -E copy ${CMAKE_BINARY_DIR}/Info.plist ${BUNDLE_ROOT}/Contents/Info.plist
    COMMAND codesign --force --sign - ${BUNDLE_ROOT}
    COMMENT "Signing TextAnimator.ofx.bundle (ad hoc)"
  )
endif()

# ---------------------------------------------------------------- test harness
add_executable(segtest tools/segtest.cpp)
target_link_libraries(segtest PRIVATE rta_core)
target_include_directories(segtest PRIVATE external/stb)
if(MSVC)
  set_property(TARGET segtest PROPERTY MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
  target_compile_definitions(segtest PRIVATE _CRT_SECURE_NO_WARNINGS)
endif()

# The Text tab's engine on its own: fonts, layout, drawing, exact segmentation.
add_executable(texttest tools/texttest.cpp)
target_link_libraries(texttest PRIVATE rta_core)
target_include_directories(texttest PRIVATE external/stb)
if(MSVC)
  set_property(TARGET texttest PROPERTY MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
  target_compile_definitions(texttest PRIVATE _CRT_SECURE_NO_WARNINGS)
endif()

# The easing curves as JSON, to check the layout panel's copy of them.
add_executable(easingdump tools/easingdump.cpp)
target_link_libraries(easingdump PRIVATE rta_core)
if(MSVC)
  set_property(TARGET easingdump PROPERTY MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
endif()
