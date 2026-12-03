// Pixel storage the GPU can read in place.
//
// The Text tab draws its text on the CPU and every frame hands it to the GPU.
// Copying it there each time cost a full-frame upload per title per frame
// (33 MB at 1080p) even when nothing changed. On a Mac the GPU can read host
// memory where it lies, but only memory that starts on a page boundary and
// fills whole pages -- which this allocator guarantees, so Metal wraps the
// pixels (metalWrapPixels) instead of copying them. Elsewhere it is plain
// std::allocator.
#pragma once

#include <algorithm>
#include <cstddef>
#include <cstdlib>
#include <limits>
#include <memory>
#include <new>
#include <vector>

#if defined(__APPLE__)
#include <unistd.h>
#endif

namespace rta {

#if defined(__APPLE__)
inline size_t pixelPageSize() {
  static const size_t page = size_t(getpagesize());
  return page;
}
#endif

template <class T>
struct PageAllocator {
  using value_type = T;
  PageAllocator() noexcept = default;
  template <class U>
  PageAllocator(const PageAllocator<U>&) noexcept {}

  T* allocate(size_t n) {
#if defined(__APPLE__)
    if (n > std::numeric_limits<size_t>::max() / sizeof(T) - pixelPageSize()) throw std::bad_alloc();
    const size_t page = pixelPageSize();
    // Whole pages: the GPU maps whole pages, so the bytes past the end must be ours.
    const size_t bytes = std::max<size_t>(page, (n * sizeof(T) + page - 1) / page * page);
    void* p = nullptr;
    if (posix_memalign(&p, page, bytes) != 0 || !p) throw std::bad_alloc();
    return static_cast<T*>(p);
#else
    return std::allocator<T>().allocate(n);
#endif
  }
  void deallocate(T* p, size_t n) noexcept {
#if defined(__APPLE__)
    (void)n;
    std::free(p);
#else
    std::allocator<T>().deallocate(p, n);
#endif
  }

  template <class U>
  bool operator==(const PageAllocator<U>&) const noexcept { return true; }
  template <class U>
  bool operator!=(const PageAllocator<U>&) const noexcept { return false; }
};

// Premultiplied RGBA floats, page-aligned on a Mac; a plain vector elsewhere.
#if defined(__APPLE__)
using PixelStore = std::vector<float, PageAllocator<float>>;
#else
using PixelStore = std::vector<float>;
#endif

}  // namespace rta
