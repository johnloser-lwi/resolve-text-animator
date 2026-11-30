// Prints the plugin's easing curves as JSON, to check the layout panel's JS
// copy (workflow/js/easing.js) against them:  easingdump > easing.json
#include <cstdio>

#include "animator.h"

int main() {
  struct Case { int type; rta::BezierEasing b; };
  const Case cases[] = {
      {0, {}}, {1, {}}, {2, {}}, {3, {}},
      {4, {0.25f, 0.1f, 0.25f, 1.0f, 0.25f}}, {4, {0.7f, -0.6f, 0.3f, 1.6f, 0.25f}}, {4, {0.0f, 1.4f, 1.0f, 1.0f, 0.25f}},
      {5, {0.25f, 0.1f, 0.25f, 1.0f, 0.0f}}, {5, {0.25f, 0.1f, 0.25f, 1.0f, 0.22f}}, {5, {0.25f, 0.1f, 0.25f, 1.0f, 0.6f}},
  };
  std::printf("[");
  bool first = true;
  for (const Case& c : cases) {
    std::printf("%s{\"type\":%d,\"b\":{\"x1\":%.9g,\"y1\":%.9g,\"x2\":%.9g,\"y2\":%.9g,\"bounce\":%.9g},\"v\":[", first ? "" : ",",
                c.type, c.b.x1, c.b.y1, c.b.x2, c.b.y2, c.b.springBounce);
    first = false;
    for (int i = 0; i <= 200; ++i)
      std::printf("%s%.9g", i ? "," : "", rta::applyEasing(float(i) / 200.0f, rta::Easing(c.type), c.b));
    std::printf("]}");
  }
  std::printf("]\n");
  return 0;
}
