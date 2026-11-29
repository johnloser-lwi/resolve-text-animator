#pragma once

// What a click in the viewer does: one choice for the whole effect, so two
// modes can never both want the same click. On Resolve it is a row of
// exclusive buttons (button_row.h) above the tabs, beside Show Detection;
// anywhere else a Choice with the same options.
//
// The ids are what the host stores. Never change one.

#include <vector>

#include "button_row.h"

namespace rta {

enum ClickMode { kClickOff = 0, kClickSelect, kClickOrder, kClickLink, kClickSequence };

constexpr const char* kParamClickMode = "clickMode";

inline const std::vector<TabSpec>& clickModes() {
  static const std::vector<TabSpec> modes = {{"off", "Off"},
                                             {"select", "Select"},
                                             {"order", "Order"},
                                             {"link", "Link"},
                                             {"sequence", "Sequence"}};
  return modes;
}

// The current mode; Off when the row has nothing lit or cannot be read.
inline ClickMode readClickMode(const OFX::ImageEffect* effect) {
  const int m = GetTabRow(effect, kParamClickMode, clickModes());
  return m < 0 ? kClickOff : ClickMode(m);
}

}  // namespace rta
