#include "overlay.h"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

#include "ofxDrawSuite.h"
#include "ofxsInteract.h"

#if defined(__APPLE__)
#include <CoreGraphics/CoreGraphics.h>
#elif defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#endif

#include "click_mode.h"
#include "clip_time.h"
#include "cuda_compositor.h"
#include "curve_widget.h"
#include "timeline_widget.h"
#include "draw_utils.h"
#include "edit_block.h"
#include "text_engine.h"
#include "warning_state.h"

namespace rta {
namespace {

// Same hues the harness uses for its diagnostic PNGs, so a box means the same
// colour in both places.
constexpr Colour kUnitPalette[8] = {
    {1.00f, 0.20f, 0.25f, 0.95f}, {0.20f, 0.85f, 1.00f, 0.95f},
    {1.00f, 0.85f, 0.15f, 0.95f}, {0.35f, 1.00f, 0.35f, 0.95f},
    {1.00f, 0.45f, 1.00f, 0.95f}, {0.55f, 0.55f, 1.00f, 0.95f},
    {1.00f, 0.60f, 0.20f, 0.95f}, {0.20f, 1.00f, 0.75f, 0.95f},
};

// Fetched once, optionally: a host without the draw suite gets no overlay
// rather than a plugin that fails to load.
OfxDrawSuiteV1* drawSuite() {
  static OfxDrawSuiteV1* suite = const_cast<OfxDrawSuiteV1*>(
      static_cast<const OfxDrawSuiteV1*>(OFX::fetchSuite(kOfxDrawSuite, 1, /*optional*/ true)));
  return suite;
}

// The draw context is only valid for the duration of one draw action, and the
// Support library's DrawArgs does not carry it. The shim below stashes it here
// immediately before delegating, and clears it straight after.
OfxDrawContextHandle gDrawContext = nullptr;

// Whether Shift or Alt is down right now, asked of the OS. The overlay also
// tracks them from the key events the host sends, but a host need not send
// those -- the viewer may not have keyboard focus when the mouse goes down in
// it -- and a modifier that silently does nothing is worse than none.
bool osShiftHeld() {
#if defined(__APPLE__)
  return (CGEventSourceFlagsState(kCGEventSourceStateCombinedSessionState) &
          kCGEventFlagMaskShift) != 0;
#elif defined(_WIN32)
  return (GetAsyncKeyState(VK_SHIFT) & 0x8000) != 0;
#else
  return false;
#endif
}

bool osAltHeld() {
#if defined(__APPLE__)
  return (CGEventSourceFlagsState(kCGEventSourceStateCombinedSessionState) &
          kCGEventFlagMaskAlternate) != 0;
#elif defined(_WIN32)
  return (GetAsyncKeyState(VK_MENU) & 0x8000) != 0;
#else
  return false;
#endif
}

double getD(OFX::ImageEffect* e, const char* name, double t) {
  return e->fetchDoubleParam(name)->getValueAtTime(t);
}

int getChoice(OFX::ImageEffect* e, const char* name) {
  int v = 0;
  e->fetchChoiceParam(name)->getValue(v);
  return v;
}

class CurveInteract : public OFX::OverlayInteract {
 public:
  CurveInteract(OfxInteractHandle handle, OFX::ImageEffect* effect)
      : OFX::OverlayInteract(handle), _effect(effect) {
    // Slaving makes the host redraw the overlay when a value changes, so edits
    // made in the Inspector show up immediately rather than on the next
    // viewer refresh. Purely an optimisation -- if it throws, the overlay still
    // works, it just redraws less eagerly.
    if (!_effect) return;
    try {
      addParamToSlaveTo(_effect->fetchChoiceParam("easing"));
      addParamToSlaveTo(_effect->fetchDoubleParam("springBounce"));
      addParamToSlaveTo(_effect->fetchDoubleParam("easeX1"));
      addParamToSlaveTo(_effect->fetchDoubleParam("easeY1"));
      addParamToSlaveTo(_effect->fetchDoubleParam("easeX2"));
      addParamToSlaveTo(_effect->fetchDoubleParam("easeY2"));
      addParamToSlaveTo(_effect->fetchBooleanParam("showCurveEditor"));
      // The slant guides have to follow their own controls, or dragging the
      // angle would leave the lines behind until something else forced a redraw.
      addParamToSlaveTo(_effect->fetchBooleanParam("showDiagnostics"));
      addParamToSlaveTo(_effect->fetchBooleanParam("autoSlant"));
      // Without this the mismatch warning is written during render but nothing
      // asks the overlay to redraw, so a wrong string looks like it was accepted
      // until the playhead happens to move.
      addParamToSlaveTo(_effect->fetchStringParam("referenceText"));
      // The order picker draws from these, so a click has to repaint the numbers
      // it just changed.
      // (Viewer Clicks itself is a raw button row the Support library cannot
      // fetch; the plugin asks for a redraw when it changes.)
      addParamToSlaveTo(_effect->fetchStringParam("manualOrder"));
      addParamToSlaveTo(_effect->fetchStringParam("linkGroups"));
      addParamToSlaveTo(_effect->fetchStringParam("sequence"));
      // The timeline draws from these; a drag on it writes them and has to see
      // the bar move.
      addParamToSlaveTo(_effect->fetchBooleanParam("showTimeline"));
      addParamToSlaveTo(_effect->fetchDoubleParam("startTime"));
      addParamToSlaveTo(_effect->fetchDoubleParam("outOffset"));
      addParamToSlaveTo(_effect->fetchDoubleParam("duration"));
      addParamToSlaveTo(_effect->fetchDoubleParam("stagger"));
      addParamToSlaveTo(_effect->fetchBooleanParam("enableOut"));
      addParamToSlaveTo(_effect->fetchDoubleParam("italicSlant"));
      // The Text tab's selection is drawn from these.
      addParamToSlaveTo(_effect->fetchBooleanParam("textEnable"));
      addParamToSlaveTo(_effect->fetchStringParam("charSelection"));
    } catch (...) {
    }
  }

  bool draw(const OFX::DrawArgs& args) override {
    OverlayContext c;
    if (!build(c, args.time, args.pixelScale, gDrawContext)) return false;

    // Warnings first, and independently of the curve editor: they are the whole
    // reason to look at the overlay when something is wrong.
    drawWarnings(c);
    drawMemory(c);
    drawSlant(c);
    drawUnits(c);
    drawCharSelection(c);
    drawLinks(c);
    drawSequencer(c);
    drawOrderPicker(c);
    drawClearButton(c);
    if (showTimeline(args.time)) {
      _timeline.layout(c);
      _timeline.draw(c);
    }

    if (!showCurve(args.time)) return true;
    _curve.layout(c);
    _curve.draw(c);
    return true;
  }

  // Red, large, top-left of the image. Resolve gives a plugin no colour control
  // in the Inspector, truncates the label and draws a value box beside it -- so
  // that is a poor place for an alert and this is a good one.
  void drawWarnings(const OverlayContext& c) {
    const WarningState w = warningState(_effect);
    if (!w.any()) return;

    const double x = c.rod.x1 + c.sx(24.0);
    double y = c.rod.y2 - c.sy(28.0);

    SetColour(c, Colour{1.0f, 0.25f, 0.25f, 1.0f});
    if (w.clipTooShort) {
      Text(c, "(!) CLIP TOO SHORT - the animation cannot finish. Make the clip longer.", x, y,
           kOfxDrawTextAlignmentLeft | kOfxDrawTextAlignmentTop);
      y -= c.sy(22.0);
    }
    if (w.sourceOffset) {
      Text(c, "(!) SOURCE OFFSET - reveal starts late. Lower Start (frames), or work in Fusion.",
           x, y, kOfxDrawTextAlignmentLeft | kOfxDrawTextAlignmentTop);
      y -= c.sy(22.0);
    }
    if (w.referenceMismatch) {
      // The reason is worth carrying through -- "does not match" alone leaves
      // the user counting letters to find out which line and by how much.
      Text(c,
           "(!) REFERENCE TEXT DOES NOT MATCH - " + w.referenceMessage +
               ". Using automatic detection.",
           x, y, kOfxDrawTextAlignmentLeft | kOfxDrawTextAlignmentTop);
      y -= c.sy(22.0);
    }
    if (!w.sequenceMessage.empty()) {
      Text(c, "(!) SEQUENCE - " + w.sequenceMessage + ".", x, y,
           kOfxDrawTextAlignmentLeft | kOfxDrawTextAlignmentTop);
      y -= c.sy(22.0);
    }
    if (w.maskEmpty) {
      Text(c,
           "(!) DETECTION MASK IS EMPTY - nothing in it is above Alpha Threshold over the text, "
           "so nothing is drawn.",
           x, y, kOfxDrawTextAlignmentLeft | kOfxDrawTextAlignmentTop);
    }
  }

  // What Text Animator holds, across every instance. Task Manager reports the
  // whole of Resolve as one number, plugins included, so this is the only way to
  // tell this plugin's share from everything else's. Shown with Show Detection,
  // and true at the moment it is drawn -- after a render, it says what is left.
  void drawMemory(const OverlayContext& c) {
    bool show = false;
    try {
      show = _effect->fetchBooleanParam("showDiagnostics")->getValueAtTime(c.time);
    } catch (...) {
    }
    if (!show) return;
    auto mb = [](size_t b) { return std::to_string((b + (size_t(1) << 19)) >> 20) + " MB"; };
    std::string line = "TEXT ANIMATOR, ALL INSTANCES:  RAM " + mb(hostAnalysisBytes());
#if RTA_WITH_CUDA || RTA_WITH_METAL
    const DeviceMemoryUse d = deviceMemoryUse();
    line += "   GPU " + mb(d.stencils + d.scratch) + " (stencils " + mb(d.stencils) +
            ", blur buffers " + mb(d.scratch) + " in " + std::to_string(d.scratchCount) + ")";
#endif
    SetColour(c, Colour{0.85f, 0.85f, 0.85f, 1.0f});
    Text(c, line, c.rod.x2 - c.sx(24.0), c.rod.y2 - c.sy(28.0),
         kOfxDrawTextAlignmentRight | kOfxDrawTextAlignmentTop);
  }

  // The italic angle, drawn as lines you can match against the letters. A number
  // in the Inspector says nothing about whether it fits the type; a line lying
  // along the stems says everything, which is the difference between adjusting
  // the angle and guessing at it.
  //
  // Shown with Show Detection, since that is already the detection-tuning mode.
  void drawSlant(const OverlayContext& c) {
    bool show = false;
    try {
      show = _effect->fetchBooleanParam("showDiagnostics")->getValueAtTime(c.time);
    } catch (...) {
      return;
    }
    if (!show) return;

    const WarningState w = warningState(_effect);
    const AnalysisState a = analysisState(_effect);
    if (!a.haveSlant) return;

    bool autoOn = true;
    try {
      autoOn = _effect->fetchBooleanParam("autoSlant")->getValueAtTime(c.time);
    } catch (...) {
    }

    // Positive degrees lean right, and +y is up in canonical space, so the top
    // of each guide moves right by height * tan(angle).
    const double rad = double(a.slantDegrees) * 3.14159265358979323846 / 180.0;
    const double h = c.rod.y2 - c.rod.y1;
    const double dx = std::tan(rad) * h;

    SetColour(c, Colour{0.20f, 0.85f, 1.0f, 0.55f});
    SetLineWidth(c, 1.0f);
    const int kLines = 9;
    for (int i = 1; i < kLines; ++i) {
      const double f = double(i) / double(kLines);
      const double x = c.rod.x1 + f * (c.rod.x2 - c.rod.x1);
      Line(c, x - dx * 0.5, c.rod.y1, x + dx * 0.5, c.rod.y2);
    }

    char buf[96];
    std::snprintf(buf, sizeof(buf), "ITALIC %.1f deg  %s", a.slantDegrees,
                  autoOn ? "(auto)" : "(manual)");
    SetColour(c, Colour{0.20f, 0.85f, 1.0f, 1.0f});
    // Below any warning text, so the two never sit on top of each other.
    const double y = c.rod.y2 - c.sy(w.any() ? 72.0 : 28.0);
    Text(c, buf, c.rod.x1 + c.sx(24.0), y,
         kOfxDrawTextAlignmentLeft | kOfxDrawTextAlignmentTop);
  }

  // Detected units, outlined and numbered, on the OVERLAY rather than burned
  // into the picture.
  //
  // The earlier version drew these into the rendered frame, on the reasoning that
  // the CPU and CUDA paths had to agree about the numbering. That reasoning was
  // wrong: the numbering is data, and the overlay reads the same published data
  // that the drag and Alt-click already use, so there is nothing to disagree
  // about. Drawing into the frame meant Show Detection could not simply be left
  // on -- it would reach render cache and Deliver. An overlay never does.
  void drawUnits(const OverlayContext& c) {
    bool show = false;
    try {
      show = _effect->fetchBooleanParam("showDiagnostics")->getValueAtTime(c.time);
    } catch (...) {
      return;
    }
    if (!show) return;

    const AnalysisState a = analysisState(_effect);
    if (a.units.empty() || a.width <= 0 || a.height <= 0) return;

    const double w = c.rod.x2 - c.rod.x1, h = c.rod.y2 - c.rod.y1;
    if (w <= 0.0 || h <= 0.0) return;
    const double sx = w / double(a.width), sy = h / double(a.height);
    const double yMid = double(a.height) / 2.0;
    const double slant = std::tan(double(a.slantDegrees) * 3.14159265358979323846 / 180.0);

    for (size_t i = 0; i < a.units.size(); ++i) {
      const DetectedUnit& u = a.units[i];
      const Colour col = kUnitPalette[i % 8];

      // Image y runs down, canonical y runs up.
      const double top = c.rod.y2 - double(u.y1) * sy;
      const double bot = c.rod.y2 - double(u.y2) * sy;
      // The lean, applied at each edge's own row, so the outline follows the type.
      const bool sheared = u.sx2 > u.sx1;
      const double l0 = sheared ? double(u.sx1) : double(u.x1);
      const double r0 = sheared ? double(u.sx2) : double(u.x2);
      const double shTop = sheared ? (double(u.y1) - yMid) * slant : 0.0;
      const double shBot = sheared ? (double(u.y2) - yMid) * slant : 0.0;

      const OfxPointD quad[5] = {
          {c.rod.x1 + (l0 - shTop) * sx, top}, {c.rod.x1 + (r0 - shTop) * sx, top},
          {c.rod.x1 + (r0 - shBot) * sx, bot}, {c.rod.x1 + (l0 - shBot) * sx, bot},
          {c.rod.x1 + (l0 - shTop) * sx, top},
      };
      SetColour(c, col);
      SetLineWidth(c, 1.0f);
      Polyline(c, quad, 5);

      // The character index this unit starts at -- the number the overrides name.
      char buf[16];
      std::snprintf(buf, sizeof(buf), "%d", u.glyphIndex);
      Text(c, buf, quad[0].x + c.sx(3.0), top + c.sy(14.0),
           kOfxDrawTextAlignmentLeft | kOfxDrawTextAlignmentTop);
    }
  }

  // Where the Clear Overrides button sits. Derived, not stored, so the drawing
  // and the hit test cannot fall out of step -- a stored rect would be stale on
  // the first click after a viewer resize.
  OfxRectD clearButtonRect(const OverlayContext& c) const {
    const double w = c.sx(190.0), h = c.sy(26.0);
    const double x = c.rod.x1 + c.sx(24.0);
    const double y = c.rod.y1 + c.sy(24.0);
    return OfxRectD{x, y, x + w, y + h};
  }

  int overrideCount(const OverlayContext& c) const {
    try {
      std::string m, sp;
      c.effect->fetchStringParam("mergeAt")->getValue(m);
      c.effect->fetchStringParam("splitBefore")->getValue(sp);
      return int(parseList(m).size() + parseList(sp).size());
    } catch (...) {
      return 0;
    }
  }

  // Only drawn when there is something to clear: a button that does nothing is
  // just something else covering the picture.
  void drawClearButton(const OverlayContext& c) {
    bool show = false;
    try {
      show = _effect->fetchBooleanParam("showDiagnostics")->getValueAtTime(c.time);
    } catch (...) {
      return;
    }
    if (!show) return;

    const int n = overrideCount(c);
    if (n <= 0) return;

    const OfxRectD r = clearButtonRect(c);
    Panel(c, r);
    char buf[64];
    std::snprintf(buf, sizeof(buf), "CLEAR OVERRIDES (%d)", n);
    SetColour(c, Colour{1.0f, 0.55f, 0.35f, 1.0f});
    Text(c, buf, r.x1 + c.sx(10.0), r.y2 - c.sy(7.0),
         kOfxDrawTextAlignmentLeft | kOfxDrawTextAlignmentTop);
  }

  bool clearOverrides(const OverlayContext& c) {
    try {
      beginEdit(c.effect, "Clear overrides");
      c.effect->fetchStringParam("mergeAt")->setValue("");
      c.effect->fetchStringParam("splitBefore")->setValue("");
      endEdit(c.effect);
      return true;
    } catch (...) {
      return false;
    }
  }

  // --- linking units into one element ---------------------------------------
  //
  // Merge At joins neighbours in reading order, and that is all it can say. A
  // link is a set: these units, wherever they are, are one element. Clicking
  // builds the set; the string it writes is readable in the Inspector and the
  // same one the renderer reads.

  bool linking(double /*time*/) const { return readClickMode(_effect) == kClickLink; }

  // Groups of one are kept here, unlike in the renderer's parser: a group that
  // has had its first click and not its second is a real state to draw.
  static std::vector<std::vector<int>> parseLinks(const std::string& in) {
    std::vector<std::vector<int>> out;
    std::string cur;
    for (size_t i = 0; i <= in.size(); ++i) {
      const char ch = i < in.size() ? in[i] : ';';
      if (ch == ';') {
        std::vector<int> g = parseList(cur);
        if (!g.empty()) out.push_back(std::move(g));
        cur.clear();
      } else {
        cur += ch;
      }
    }
    return out;
  }

  static std::string formatLinks(const std::vector<std::vector<int>>& groups) {
    std::string out;
    for (size_t i = 0; i < groups.size(); ++i) {
      if (i) out += "; ";
      out += formatList(groups[i]);
    }
    return out;
  }

  std::vector<std::vector<int>> linkList(const OverlayContext& c) const {
    try {
      std::string v;
      c.effect->fetchStringParam("linkGroups")->getValue(v);
      return parseLinks(v);
    } catch (...) {
      return {};
    }
  }

  void writeLinks(const OverlayContext& c, const std::vector<std::vector<int>>& groups,
                  const char* label) {
    try {
      beginEdit(c.effect, label);
      c.effect->fetchStringParam("linkGroups")->setValue(formatLinks(groups));
      endEdit(c.effect);
    } catch (...) {
    }
  }

  // Which group holds any character of this unit, or -1.
  static int linkOfUnit(const std::vector<std::vector<int>>& groups, const DetectedUnit& u) {
    for (size_t k = 0; k < groups.size(); ++k)
      for (int ci : groups[k])
        if (std::find(u.glyphIndices.begin(), u.glyphIndices.end(), ci) != u.glyphIndices.end())
          return int(k);
    return -1;
  }

  OfxRectD linkButtonRect(const OverlayContext& c) const {
    // Third in the stack above the overrides and order buttons.
    const double w = c.sx(190.0), h = c.sy(26.0);
    const double x = c.rod.x1 + c.sx(24.0);
    const double y = c.rod.y1 + c.sy(24.0) + 2.0 * (h + c.sy(8.0));
    return OfxRectD{x, y, x + w, y + h};
  }

  // Unit centre in canonical coordinates.
  static OfxPointD unitCentre(const OverlayContext& c, const AnalysisState& a,
                              const DetectedUnit& u) {
    const double w = c.rod.x2 - c.rod.x1, h = c.rod.y2 - c.rod.y1;
    OfxPointD p;
    p.x = c.rod.x1 + (double(u.x1) + double(u.x2)) * 0.5 / a.width * w;
    p.y = c.rod.y2 - (double(u.y1) + double(u.y2)) * 0.5 / a.height * h;
    return p;
  }

  void drawLinks(const OverlayContext& c) {
    if (!linking(c.time)) return;
    const AnalysisState a = analysisState(_effect);
    if (a.units.empty() || a.width <= 0 || a.height <= 0) return;
    const double w = c.rod.x2 - c.rod.x1, h = c.rod.y2 - c.rod.y1;
    if (w <= 0.0 || h <= 0.0) return;

    // Groups from the parameter, not from the published linkGroup tags: the tag
    // lags a render, and the string is what a click just changed.
    const std::vector<std::vector<int>> groups = linkList(c);

    // Members of each group in x order, so the chain runs along the line the
    // dashes make rather than zig-zagging in click order.
    std::vector<std::vector<const DetectedUnit*>> members(groups.size());
    for (const DetectedUnit& u : a.units) {
      const int k = linkOfUnit(groups, u);
      if (k >= 0) members[size_t(k)].push_back(&u);
    }
    for (size_t k = 0; k < members.size(); ++k) {
      std::sort(members[k].begin(), members[k].end(),
                [](const DetectedUnit* p, const DetectedUnit* q) { return p->x1 < q->x1; });
      const Colour col = kUnitPalette[k % 8];
      const bool active = int(k) == _activeLink;
      SetColour(c, col);
      SetLineWidth(c, active ? 3.0f : 2.0f);
      OfxPointD prev{0.0, 0.0};
      for (size_t i = 0; i < members[k].size(); ++i) {
        const DetectedUnit& u = *members[k][i];
        const double x1 = c.rod.x1 + double(u.x1) / a.width * w;
        const double x2 = c.rod.x1 + double(u.x2) / a.width * w;
        const double y1 = c.rod.y2 - double(u.y2) / a.height * h;
        const double y2 = c.rod.y2 - double(u.y1) / a.height * h;
        StrokeRect(c, x1, y1, x2, y2);
        const OfxPointD ctr = unitCentre(c, a, u);
        if (i > 0) Line(c, prev.x, prev.y, ctr.x, ctr.y);
        prev = ctr;
      }
    }

    if (_marquee) {
      SetColour(c, Colour{1.0f, 1.0f, 1.0f, 0.8f});
      SetLineWidth(c, 1.0f);
      StrokeRect(c, std::min(_marqueeA.x, _marqueeB.x), std::min(_marqueeA.y, _marqueeB.y),
                 std::max(_marqueeA.x, _marqueeB.x), std::max(_marqueeA.y, _marqueeB.y));
    }

    const OfxRectD r = linkButtonRect(c);
    Panel(c, r);
    char buf[64];
    std::snprintf(buf, sizeof(buf), "CLEAR LINKS (%d)", int(groups.size()));
    SetColour(c, Colour{0.55f, 0.85f, 1.0f, 1.0f});
    Text(c, buf, r.x1 + c.sx(10.0), r.y2 - c.sy(7.0),
         kOfxDrawTextAlignmentLeft | kOfxDrawTextAlignmentTop);
  }

  // Adds a unit to the active group, starting one if there is none; a unit
  // already in a group is taken out instead, so a misclick is undone by
  // repeating it.
  void toggleLink(const OverlayContext& c, const DetectedUnit& u) {
    std::vector<std::vector<int>> groups = linkList(c);
    const int k = linkOfUnit(groups, u);
    if (k >= 0) {
      std::vector<int>& g = groups[size_t(k)];
      g.erase(std::remove_if(g.begin(), g.end(),
                             [&](int ci) {
                               return std::find(u.glyphIndices.begin(), u.glyphIndices.end(),
                                                ci) != u.glyphIndices.end();
                             }),
              g.end());
      if (g.empty()) {
        groups.erase(groups.begin() + k);
        if (_activeLink == k) _activeLink = -1;
        else if (_activeLink > k) --_activeLink;
      }
      writeLinks(c, groups, "Unlink element");
      return;
    }
    if (_activeLink < 0 || size_t(_activeLink) >= groups.size()) {
      groups.push_back({u.glyphIndex});
      _activeLink = int(groups.size()) - 1;
    } else {
      groups[size_t(_activeLink)].push_back(u.glyphIndex);
    }
    writeLinks(c, groups, "Link element");
  }

  bool linkDown(const OverlayContext& c, const OfxPointD& p) {
    if (Contains(linkButtonRect(c), p)) {
      writeLinks(c, {}, "Clear links");
      _activeLink = -1;
      return true;
    }
    const AnalysisState a = analysisState(_effect);
    const int hit = unitAt(c, a, p);
    if (hit >= 0) {
      toggleLink(c, a.units[size_t(hit)]);
      return true;
    }
    // Empty space: a marquee starts here. Whether it was a drag or a click is
    // decided on release.
    _marquee = true;
    _marqueeA = _marqueeB = p;
    return true;
  }

  bool linkMotion(const OfxPointD& p) {
    if (!_marquee) return false;
    _marqueeB = p;
    return true;
  }

  bool linkUp(const OverlayContext& c, const OfxPointD& p) {
    if (!_marquee) return false;
    _marquee = false;
    _marqueeB = p;
    const double dx = std::fabs(_marqueeB.x - _marqueeA.x), dy = std::fabs(_marqueeB.y - _marqueeA.y);
    if (dx < c.sx(4.0) && dy < c.sy(4.0)) {
      // A click on nothing closes the group, so the next click starts another.
      _activeLink = -1;
      return true;
    }
    const AnalysisState a = analysisState(_effect);
    if (a.units.empty() || a.width <= 0 || a.height <= 0) return true;
    const OfxRectD r{std::min(_marqueeA.x, _marqueeB.x), std::min(_marqueeA.y, _marqueeB.y),
                     std::max(_marqueeA.x, _marqueeB.x), std::max(_marqueeA.y, _marqueeB.y)};
    std::vector<std::vector<int>> groups = linkList(c);
    std::vector<int> add;
    for (const DetectedUnit& u : a.units) {
      if (linkOfUnit(groups, u) >= 0) continue;  // already spoken for
      if (Contains(r, unitCentre(c, a, u))) add.push_back(u.glyphIndex);
    }
    if (add.empty()) return true;
    if (_activeLink < 0 || size_t(_activeLink) >= groups.size()) {
      groups.push_back(add);
      _activeLink = int(groups.size()) - 1;
    } else {
      std::vector<int>& g = groups[size_t(_activeLink)];
      g.insert(g.end(), add.begin(), add.end());
    }
    writeLinks(c, groups, "Link elements");
    return true;
  }

  // --- sequencer: cueing elements to frames ---------------------------------
  //
  // Park the playhead, click an element, and it is cued to start there. The
  // string this writes is the one the renderer reads, and the question "may
  // this cue exist" is put to the same function the renderer filters with, so
  // what the viewer accepts and what gets drawn cannot disagree.
  //
  // Stands alone -- it does not need Show Detection. The number that matters
  // here is an element's place in the REVEAL, not the character index Show
  // Detection paints, and two sets of numbers on every element would be noise.

  bool sequencing(double /*time*/) const { return readClickMode(_effect) == kClickSequence; }

  std::vector<SequenceCue> sequenceList(const OverlayContext& c) const {
    try {
      std::string v;
      c.effect->fetchStringParam("sequence")->getValue(v);
      return validSequence(parseSequence(v));
    } catch (...) {
      return {};
    }
  }

  void writeSequence(const OverlayContext& c, const std::vector<SequenceCue>& cues,
                     const char* label) {
    try {
      beginEdit(c.effect, label);
      c.effect->fetchStringParam("sequence")->setValue(formatSequence(cues));
      endEdit(c.effect);
    } catch (...) {
    }
  }

  OfxRectD sequenceButtonRect(const OverlayContext& c) const {
    // Fourth in the stack, above the link button.
    const double w = c.sx(190.0), h = c.sy(26.0);
    const double x = c.rod.x1 + c.sx(24.0);
    const double y = c.rod.y1 + c.sy(24.0) + 3.0 * (h + c.sy(8.0));
    return OfxRectD{x, y, x + w, y + h};
  }

  void drawSequencer(const OverlayContext& c) {
    if (!sequencing(c.time)) return;
    const AnalysisState a = analysisState(_effect);
    const double w = c.rod.x2 - c.rod.x1, h = c.rod.y2 - c.rod.y1;
    const std::vector<SequenceCue> cues = sequenceList(c);
    const Colour kCue{1.0f, 0.85f, 0.2f, 1.0f};

    if (a.width > 0 && a.height > 0 && w > 0.0 && h > 0.0) {
      for (const DetectedUnit& u : a.units) {
        if (u.rank < 0) continue;
        const int index = u.rank + 1;
        const SequenceCue* cue = nullptr;
        for (const SequenceCue& q : cues)
          if (q.index == index) cue = &q;

        const double x1 = c.rod.x1 + double(u.x1) / a.width * w;
        const double x2 = c.rod.x1 + double(u.x2) / a.width * w;
        const double y1 = c.rod.y2 - double(u.y2) / a.height * h;
        const double y2 = c.rod.y2 - double(u.y1) / a.height * h;

        SetColour(c, cue ? kCue : kUnitPalette[size_t(u.rank) % 8]);
        SetLineWidth(c, cue ? 3.0f : 1.0f);
        StrokeRect(c, x1, y1, x2, y2);

        // The reveal number above the box, where Show Detection puts its own.
        Text(c, std::to_string(index), x1 + c.sx(3.0), y2 + c.sy(14.0),
             kOfxDrawTextAlignmentLeft | kOfxDrawTextAlignmentTop);
        // And on a cued element, the frame it is held for, inside the box.
        if (cue)
          Text(c, "@" + FrameLabel(cue->frame), (x1 + x2) * 0.5, (y1 + y2) * 0.5,
               kOfxDrawTextAlignmentCenterH | kOfxDrawTextAlignmentCenterV);
      }
    }

    const OfxRectD r = sequenceButtonRect(c);
    Panel(c, r);
    char buf[64];
    std::snprintf(buf, sizeof(buf), "CLEAR SEQUENCE (%d)", int(cues.size()));
    SetColour(c, kCue);
    Text(c, buf, r.x1 + c.sx(10.0), r.y2 - c.sy(7.0),
         kOfxDrawTextAlignmentLeft | kOfxDrawTextAlignmentTop);

    // What a click would log, said before the click is made.
    const std::string status =
        a.haveTiming ? "SEQUENCE  frame " + FrameLabel(c.time - a.origin) +
                           "  -  click an element to start it here"
                     : std::string("SEQUENCE  -  no frame rendered yet");
    Text(c, status, r.x1, r.y2 + c.sy(22.0), kOfxDrawTextAlignmentLeft | kOfxDrawTextAlignmentTop);

    // The last refusal stays up until the next click, since a click that
    // changed nothing is otherwise indistinguishable from one that missed.
    if (!_seqMessage.empty()) {
      SetColour(c, Colour{1.0f, 0.25f, 0.25f, 1.0f});
      Text(c, "(!) NOT LOGGED - " + _seqMessage, r.x1, r.y2 + c.sy(44.0),
           kOfxDrawTextAlignmentLeft | kOfxDrawTextAlignmentTop);
    }
  }

  bool sequenceDown(const OverlayContext& c, const OfxPointD& p) {
    if (Contains(sequenceButtonRect(c), p)) {
      writeSequence(c, {}, "Clear sequence");
      _seqMessage.clear();
      return true;
    }
    const AnalysisState a = analysisState(_effect);
    const int hit = unitAt(c, a, p);
    if (hit < 0) return false;

    const DetectedUnit& u = a.units[size_t(hit)];
    if (!a.haveTiming || u.rank < 0) {
      _seqMessage = "this frame is not showing the entrance, so there is no element number";
      redraw();
      return true;
    }

    SequenceCue cue;
    cue.frame = std::floor(c.time - a.origin + 0.5);
    cue.index = u.rank + 1;

    std::vector<SequenceCue> cues = sequenceList(c);
    const auto mine = std::find_if(cues.begin(), cues.end(),
                                   [&](const SequenceCue& q) { return q.index == cue.index; });
    const bool moving = mine != cues.end();
    if (moving) {
      if (mine->frame == cue.frame) {
        // On its own frame: take the cue back out.
        cues.erase(mine);
        writeSequence(c, cues, "Remove cue");
        _seqMessage.clear();
        return true;
      }
      // Elsewhere: this is a move, so it is judged against the list WITHOUT
      // its old self -- otherwise it would always collide with where it was.
      cues.erase(mine);
    }

    std::string why;
    if (!cueAllowed(cues, cue, &why)) {
      _seqMessage = why;
      redraw();
      return true;  // refused: nothing is written
    }
    cues.push_back(cue);
    writeSequence(c, validSequence(cues), moving ? "Move cue" : "Add cue");
    _seqMessage.clear();
    return true;
  }

  // A refusal changes no parameter, so nothing would repaint the reason.
  void redraw() {
    try {
      requestRedraw();
    } catch (...) {
    }
  }

  // --- selecting the Text tab's characters ---------------------------------
  //
  // Text+'s way of styling part of a title: select characters on the picture,
  // then change them in the Inspector. A click selects one character; a box
  // dragged over the text selects every character it touches; Shift adds to the
  // selection (and Shift-click on a selected character takes it out). The
  // selection is a string of character numbers, Selected Characters, so it can
  // be typed, need not be one run, and is saved with the project.
  //
  // Nothing is written until the button comes up -- the box is drawn live and
  // the characters it would take are lit -- so a drag is one undo step.

  bool charPicking(double time) const {
    try {
      return readClickMode(_effect) == kClickSelect &&
             _effect->fetchBooleanParam("textEnable")->getValueAtTime(time);
    } catch (...) {
      return false;
    }
  }

  std::vector<int> charSelection() const {
    try {
      std::string s;
      _effect->fetchStringParam("charSelection")->getValue(s);
      return parseCharSelection(s);
    } catch (...) {
      return {};
    }
  }

  OfxRectD charRect(const OverlayContext& c, const AnalysisState& a, const TextCharBox& b) const {
    const double w = c.rod.x2 - c.rod.x1, h = c.rod.y2 - c.rod.y1;
    return OfxRectD{c.rod.x1 + double(b.x1) / a.width * w, c.rod.y2 - double(b.y2) / a.height * h,
                    c.rod.x1 + double(b.x2) / a.width * w, c.rod.y2 - double(b.y1) / a.height * h};
  }

  // The character under the point, or -1. With boxes that overlap -- a big
  // letter's shadow over its neighbour -- the smallest wins, as for units.
  int charAt(const OverlayContext& c, const AnalysisState& a, const OfxPointD& p) const {
    if (!a.textOn || a.width <= 0 || a.height <= 0) return -1;
    int best = -1;
    double bestArea = 0.0;
    for (const TextCharBox& b : a.textChars) {
      const OfxRectD r = charRect(c, a, b);
      if (!Contains(r, p)) continue;
      const double area = (r.x2 - r.x1) * (r.y2 - r.y1);
      if (best < 0 || area < bestArea) {
        best = b.index;
        bestArea = area;
      }
    }
    return best;
  }

  OfxRectD charBox() const {
    return OfxRectD{std::min(_charBoxA.x, _charBoxB.x), std::min(_charBoxA.y, _charBoxB.y),
                    std::max(_charBoxA.x, _charBoxB.x), std::max(_charBoxA.y, _charBoxB.y)};
  }

  // Moved far enough to be a box rather than a click: a few screen pixels.
  bool charBoxIsDrag(const OverlayContext& c) const {
    return std::fabs(_charBoxB.x - _charBoxA.x) >= c.sx(4.0) ||
           std::fabs(_charBoxB.y - _charBoxA.y) >= c.sy(4.0);
  }

  // What the selection would be if the button came up now.
  std::vector<int> pendingSelection(const OverlayContext& c, const AnalysisState& a) const {
    std::vector<int> sel = _charShift ? _charBase : std::vector<int>();
    if (charBoxIsDrag(c)) {
      const OfxRectD box = charBox();
      for (const TextCharBox& b : a.textChars) {
        const OfxRectD r = charRect(c, a, b);
        const bool touches = r.x1 <= box.x2 && r.x2 >= box.x1 && r.y1 <= box.y2 && r.y2 >= box.y1;
        if (touches) sel.push_back(b.index);
      }
    } else if (_charHit >= 0) {
      const auto it = std::find(sel.begin(), sel.end(), _charHit);
      if (_charShift && it != sel.end())
        sel.erase(it);  // Shift-click on a selected character takes it out
      else
        sel.push_back(_charHit);
    }
    // A plain click on nothing selects nothing; with Shift it leaves the
    // selection as it was.
    std::sort(sel.begin(), sel.end());
    sel.erase(std::unique(sel.begin(), sel.end()), sel.end());
    return sel;
  }

  void drawCharSelection(const OverlayContext& c) {
    const AnalysisState a = analysisState(_effect);
    if (!a.textOn || a.textChars.empty() || a.width <= 0 || a.height <= 0) return;
    const bool picking = charPicking(c.time);
    bool showing = picking;
    try {
      showing = showing || _effect->fetchBooleanParam("showDiagnostics")->getValueAtTime(c.time);
    } catch (...) {
    }
    if (!showing) return;
    const std::vector<int> sel = _charSelecting ? pendingSelection(c, a) : charSelection();
    for (const TextCharBox& b : a.textChars) {
      const OfxRectD r = charRect(c, a, b);
      if (std::binary_search(sel.begin(), sel.end(), b.index)) {
        SetColour(c, Colour{0.25f, 0.6f, 1.0f, 0.3f});
        FillRect(c, r.x1, r.y1, r.x2, r.y2);
        SetColour(c, Colour{0.35f, 0.7f, 1.0f, 1.0f});
        StrokeRect(c, r.x1, r.y1, r.x2, r.y2);
      } else if (picking) {
        // Faint, so it is clear what can be clicked without hiding the text.
        SetColour(c, Colour{1.0f, 1.0f, 1.0f, 0.25f});
        StrokeRect(c, r.x1, r.y1, r.x2, r.y2);
      }
    }
    if (_charSelecting && charBoxIsDrag(c)) {
      const OfxRectD box = charBox();
      SetColour(c, Colour{0.35f, 0.7f, 1.0f, 0.12f});
      FillRect(c, box.x1, box.y1, box.x2, box.y2);
      SetColour(c, Colour{0.6f, 0.85f, 1.0f, 0.9f});
      SetLineWidth(c, 1.0f);
      StrokeRect(c, box.x1, box.y1, box.x2, box.y2);
    }
  }

  // Claims every click while selecting, on a character or not: a click on
  // empty space clears the selection, and a box may start anywhere.
  bool charDown(const OverlayContext& c, const OfxPointD& p) {
    const AnalysisState a = analysisState(_effect);
    if (!a.textOn) return false;
    _charSelecting = true;
    _charShift = shiftHeld();
    _charBase = charSelection();
    _charHit = charAt(c, a, p);
    _charBoxA = _charBoxB = p;
    return true;
  }

  bool charMotion(const OfxPointD& p) {
    _charBoxB = p;
    return true;
  }

  void charUp(const OverlayContext& c, const OfxPointD& p) {
    if (!_charSelecting) return;
    _charBoxB = p;
    const AnalysisState a = analysisState(_effect);
    const std::vector<int> sel = pendingSelection(c, a);
    _charSelecting = false;
    if (sel == _charBase) return;
    try {
      beginEdit(c.effect, "Select characters");
      c.effect->fetchStringParam("charSelection")->setValue(formatCharSelection(sel));
      endEdit(c.effect);
    } catch (...) {
    }
  }

  // A drag cut short (focus lost) leaves the selection as it was.
  void charAbandon() { _charSelecting = false; }

  // --- picking the reveal order off the picture ----------------------------
  //
  // Typing "18, 0" means reading numbers off the viewer, holding them, and
  // typing them somewhere else. Clicking the elements in the order you want them
  // is the same statement without the transcription, and it is self-checking:
  // the number that appears is the position it will actually reveal in.

  bool orderPicking(double /*time*/) const { return readClickMode(_effect) == kClickOrder; }

  std::vector<int> orderList(const OverlayContext& c) const {
    try {
      std::string s;
      c.effect->fetchStringParam("manualOrder")->getValue(s);
      return parseList(s);
    } catch (...) {
      return {};
    }
  }

  OfxRectD orderButtonRect(const OverlayContext& c) const {
    // Above the overrides button, so the two never sit on top of one another
    // when both have something to say.
    const double w = c.sx(190.0), h = c.sy(26.0);
    const double x = c.rod.x1 + c.sx(24.0);
    const double y = c.rod.y1 + c.sy(24.0) + h + c.sy(8.0);
    return OfxRectD{x, y, x + w, y + h};
  }

  void drawOrderPicker(const OverlayContext& c) {
    if (!orderPicking(c.time)) return;
    const AnalysisState a = analysisState(_effect);
    if (a.units.empty() || a.width <= 0 || a.height <= 0) return;

    const double w = c.rod.x2 - c.rod.x1, h = c.rod.y2 - c.rod.y1;
    if (w <= 0.0 || h <= 0.0) return;
    const std::vector<int> order = orderList(c);

    for (const DetectedUnit& u : a.units) {
      const auto it = std::find(order.begin(), order.end(), u.glyphIndex);
      if (it == order.end()) continue;  // unclicked units keep reading order
      const int pos = int(it - order.begin()) + 1;

      // Centred in the unit and large, because this is the number being chosen,
      // not the character index which is merely how it is addressed.
      const double cx = c.rod.x1 + (double(u.x1) + double(u.x2)) * 0.5 / a.width * w;
      const double cy = c.rod.y2 - (double(u.y1) + double(u.y2)) * 0.5 / a.height * h;
      char buf[16];
      std::snprintf(buf, sizeof(buf), "%d", pos);
      SetColour(c, Colour{1.0f, 0.85f, 0.2f, 1.0f});
      Text(c, buf, cx, cy, kOfxDrawTextAlignmentCenterH | kOfxDrawTextAlignmentCenterV);
    }

    const OfxRectD r = orderButtonRect(c);
    Panel(c, r);
    char buf[64];
    std::snprintf(buf, sizeof(buf), "CLEAR ORDER (%d)", int(order.size()));
    SetColour(c, Colour{1.0f, 0.85f, 0.2f, 1.0f});
    Text(c, buf, r.x1 + c.sx(10.0), r.y2 - c.sy(7.0),
         kOfxDrawTextAlignmentLeft | kOfxDrawTextAlignmentTop);
  }

  // Click a unit to give it the next number; click a numbered one to take it
  // back out. Toggling rather than only appending means a misclick is undone by
  // repeating it, which is the same gesture rather than a trip to the Inspector.
  bool pickOrder(const OverlayContext& c, const OfxPointD& p) {
    if (Contains(orderButtonRect(c), p)) {
      try {
        beginEdit(c.effect, "Clear order");
        c.effect->fetchStringParam("manualOrder")->setValue("");
        endEdit(c.effect);
      } catch (...) {
      }
      return true;
    }

    const AnalysisState a = analysisState(_effect);
    const int hit = unitAt(c, a, p);
    if (hit < 0) return false;
    const int ci = a.units[size_t(hit)].glyphIndex;

    std::vector<int> order = orderList(c);
    const auto it = std::find(order.begin(), order.end(), ci);
    if (it != order.end())
      order.erase(it);
    else
      order.push_back(ci);
    try {
      beginEdit(c.effect, "Set reveal order");
      c.effect->fetchStringParam("manualOrder")->setValue(formatList(order));
      endEdit(c.effect);
    } catch (...) {
    }
    return true;
  }

  bool showTimeline(double time) {
    try {
      return _effect->fetchBooleanParam("showTimeline")->getValueAtTime(time);
    } catch (...) {
      return false;
    }
  }

  bool showCurve(double time) {
    try {
      return _effect->fetchBooleanParam("showCurveEditor")->getValueAtTime(time);
    } catch (...) {
      return false;
    }
  }

  // --- direct editing of the grouping -------------------------------------
  //
  // Drag across two or more units to join them; hold Alt and click inside one to
  // cut it at the nearest letter. Both write the same Merge/Split lists the
  // Inspector shows, so the two ways of working stay interchangeable and an edit
  // made here can be read, corrected or cleared by hand.
  //
  // Only active with Show Detection on, which is when the numbers are visible
  // and the user is thinking about grouping rather than animation.

  // Unit under a canonical point, or -1.
  int unitAt(const OverlayContext& c, const AnalysisState& a, const OfxPointD& p) const {
    if (a.width <= 0 || a.height <= 0) return -1;
    const double w = c.rod.x2 - c.rod.x1, h = c.rod.y2 - c.rod.y1;
    if (w <= 0.0 || h <= 0.0) return -1;
    // The SMALLEST box under the point wins, not the first. Boxes nest: a
    // drawing's outline box contains the boxes of everything drawn inside it,
    // and taking the first match meant the outline took every click, so the
    // thing inside could be named by number but never by clicking. Smallest
    // is the reading every editor uses -- click inside the small thing to get
    // it, click the big thing on its own ink outside the small one to get that.
    int best = -1;
    double bestArea = 0.0;
    for (size_t i = 0; i < a.units.size(); ++i) {
      const DetectedUnit& u = a.units[i];
      const double x1 = c.rod.x1 + double(u.x1) / a.width * w;
      const double x2 = c.rod.x1 + double(u.x2) / a.width * w;
      // Image y runs down, canonical y runs up.
      const double y1 = c.rod.y2 - double(u.y2) / a.height * h;
      const double y2 = c.rod.y2 - double(u.y1) / a.height * h;
      if (p.x < x1 || p.x > x2 || p.y < y1 || p.y > y2) continue;
      const double area = (x2 - x1) * (y2 - y1);
      if (best < 0 || area < bestArea) {
        best = int(i);
        bestArea = area;
      }
    }
    return best;
  }

  static std::vector<int> parseList(const std::string& in) {
    std::vector<int> out;
    int v = 0;
    bool has = false;
    for (size_t i = 0; i <= in.size(); ++i) {
      const char ch = i < in.size() ? in[i] : ',';
      if (ch >= '0' && ch <= '9') {
        v = v * 10 + (ch - '0');
        has = true;
      } else {
        if (has) out.push_back(v);
        v = 0;
        has = false;
      }
    }
    return out;
  }

  static std::string formatList(const std::vector<int>& v) {
    std::string out;
    char buf[16];
    for (size_t i = 0; i < v.size(); ++i) {
      std::snprintf(buf, sizeof(buf), "%d", v[i]);
      if (i) out += ", ";
      out += buf;
    }
    return out;
  }

  // Adds `value` to one list -- unless it is already in the OTHER, in which case
  // the two cancel and it is simply removed from there.
  //
  // Merging and splitting at the same character are opposite requests, so
  // holding both says nothing; the automatic decision is what that pair amounts
  // to. Cancelling as the edit is made keeps the fields honest, so they never
  // show two numbers that argue with each other and the same click always
  // undoes the last one.
  void toggleIndex(const OverlayContext& c, const char* addTo, const char* other, int value,
                   const char* label) {
    try {
      OFX::StringParam* pAdd = c.effect->fetchStringParam(addTo);
      OFX::StringParam* pOther = c.effect->fetchStringParam(other);
      std::string sAdd, sOther;
      pAdd->getValue(sAdd);
      pOther->getValue(sOther);

      std::vector<int> add = parseList(sAdd), opp = parseList(sOther);
      const auto hit = std::find(opp.begin(), opp.end(), value);

      beginEdit(c.effect, label);
      if (hit != opp.end()) {
        opp.erase(hit);
        pOther->setValue(formatList(opp));
      } else if (std::find(add.begin(), add.end(), value) == add.end()) {
        add.push_back(value);
        pAdd->setValue(formatList(add));
      }
      endEdit(c.effect);
    } catch (...) {
    }
  }

  bool editGrouping(const OverlayContext& c, const OfxPointD& p, bool alt, bool down) {
    const AnalysisState a = analysisState(_effect);
    if (a.units.empty()) return false;

    if (down && overrideCount(c) > 0 && Contains(clearButtonRect(c), p)) {
      clearOverrides(c);
      _dragUnit = -1;
      return true;
    }

    const int hit = unitAt(c, a, p);
    if (down) {
      _dragUnit = hit;
      if (hit < 0) return false;

      if (alt) {
        // Split at the letter boundary nearest the click. The cut is expressed
        // against the ORIGINAL unit that owns that letter, and its offset within
        // it -- a merged unit spans several originals, so its own letter count
        // would name the wrong place.
        const DetectedUnit& u = a.units[size_t(hit)];
        if (u.glyphStarts.size() < 2) return true;  // nothing to cut
        const double w = c.rod.x2 - c.rod.x1;
        const double px = (p.x - c.rod.x1) / w * a.width;
        size_t best = 1;
        double bestD = 1e30;
        for (size_t j = 1; j < u.glyphStarts.size(); ++j) {
          const double d = std::fabs(double(u.glyphStarts[j]) - px);
          if (d < bestD) {
            bestD = d;
            best = j;
          }
        }
        if (best < u.glyphIndices.size())
          toggleIndex(c, "splitBefore", "mergeAt", u.glyphIndices[best], "Split unit");
        _dragUnit = -1;
      }
      return true;
    }

    // Pen up: a drag that started on one unit and ended on another merges the
    // whole run between them.
    const int from = _dragUnit;
    _dragUnit = -1;
    if (from < 0 || hit < 0 || hit == from) return from >= 0;

    // Joining a run of units means removing the boundary that starts each one
    // after the first. Those are character indices, which do not move when the
    // merge is applied -- so a second drag on the same line still works.
    const int lo = std::min(from, hit), hi = std::max(from, hit);
    for (int i = lo + 1; i <= hi; ++i)
      toggleIndex(c, "mergeAt", "splitBefore", a.units[size_t(i)].glyphIndex, "Merge units");
    return true;
  }

  // Merging and splitting by hand has no mode of its own: it is what a click
  // does with Viewer Clicks off and the units on show.
  bool groupingMode(double time) {
    try {
      return readClickMode(_effect) == kClickOff &&
             _effect->fetchBooleanParam("showDiagnostics")->getValueAtTime(time);
    } catch (...) {
      return false;
    }
  }

  bool penDown(const OFX::PenArgs& args) override {
    OverlayContext c;
    if (!build(c, args.time, args.pixelScale, nullptr)) return false;
    // The timeline is a panel, so it takes any click inside it before the
    // picture's own modes get a look.
    if (showTimeline(args.time)) {
      c.shiftHeld = shiftHeld();
      _timeline.layout(c);
      if (_timeline.penDown(c, args.penPosition)) return true;
    }

    // Selecting characters to style comes first: with it on, a click on the
    // text means "this character", whatever else is switched on.
    if (charPicking(args.time) && charDown(c, args.penPosition)) return true;

    // Linking, then order picking, then grouping. All three claim a click on a
    // unit, and the one switched on is the one that gets it -- merging two
    // elements by accident while linking would be the worst of the outcomes.
    if (linking(args.time)) {
      if (linkDown(c, args.penPosition)) return true;
    } else if (sequencing(args.time)) {
      if (sequenceDown(c, args.penPosition)) return true;
    } else if (orderPicking(args.time)) {
      if (pickOrder(c, args.penPosition)) return true;
    } else if (groupingMode(args.time)) {
      // Alt is not carried on PenArgs, so it is tracked from key events.
      if (editGrouping(c, args.penPosition, altHeld(), /*down*/ true)) return true;
    }
    if (!showCurve(args.time)) return false;
    _curve.layout(c);
    return _curve.penDown(c, args.penPosition);
  }

  bool keyDown(const OFX::KeyArgs& args) override {
    if (args.keySymbol == kOfxKey_Alt_L || args.keySymbol == kOfxKey_Alt_R) _altDown = true;
    if (args.keySymbol == kOfxKey_Shift_L || args.keySymbol == kOfxKey_Shift_R) _shiftDown = true;
    return false;
  }

  bool keyUp(const OFX::KeyArgs& args) override {
    if (args.keySymbol == kOfxKey_Alt_L || args.keySymbol == kOfxKey_Alt_R) _altDown = false;
    if (args.keySymbol == kOfxKey_Shift_L || args.keySymbol == kOfxKey_Shift_R) _shiftDown = false;
    return false;
  }

  bool penMotion(const OFX::PenArgs& args) override {
    if (_charSelecting) return charMotion(args.penPosition);
    if (_marquee) return linkMotion(args.penPosition);
    if (_timeline.dragging()) {
      OverlayContext c;
      if (!build(c, args.time, args.pixelScale, nullptr)) return false;
      c.shiftHeld = shiftHeld();
      _timeline.layout(c);
      return _timeline.penMotion(c, args.penPosition);
    }
    if (!_curve.dragging()) return false;
    OverlayContext c;
    if (!build(c, args.time, args.pixelScale, nullptr) || !showCurve(args.time)) return false;
    _curve.layout(c);
    return _curve.penMotion(c, args.penPosition);
  }

  bool penUp(const OFX::PenArgs& args) override {
    OverlayContext c;
    if (!build(c, args.time, args.pixelScale, nullptr)) return false;
    if (_charSelecting) {
      charUp(c, args.penPosition);
      return true;
    }
    if (_timeline.dragging()) return _timeline.penUp(c, args.penPosition);
    if (_marquee) return linkUp(c, args.penPosition);
    if (_dragUnit >= 0 && groupingMode(args.time)) {
      if (editGrouping(c, args.penPosition, altHeld(), /*down*/ false)) return true;
    }
    return _curve.penUp(c, args.penPosition);
  }

  void loseFocus(const OFX::FocusArgs& args) override {
    // A drag released outside the viewer, or interrupted by a page switch,
    // never delivers its mouse-up. Without this the edit block it opened stays
    // open for the rest of the session and the host's parameter state is left
    // inconsistent.
    charAbandon();
    if (!_curve.dragging() && !_timeline.dragging()) return;
    OverlayContext c;
    if (build(c, args.time, args.pixelScale, nullptr)) {
      _curve.abandon(c);
      _timeline.abandon(c);
    }
  }

 private:
  // Snapshots parameters and viewport for one event. Never throws: an exception
  // escaping into the host mid-draw is far worse than a frame without overlay.
  bool build(OverlayContext& out, double time, const OfxPointD& pixelScale,
             OfxDrawContextHandle ctx) {
    try {
      if (!_effect || !drawSuite()) return false;

      OFX::Clip* src = _effect->fetchClip(kOfxImageEffectSimpleSourceClipName);
      if (!src || !src->isConnected()) return false;

      out.effect = _effect;
      out.draw = drawSuite();
      out.ctx = ctx;
      out.time = time;
      out.pixelScale = pixelScale;
      out.rod = src->getRegionOfDefinition(time);

      if (out.rod.x2 - out.rod.x1 <= 0.0 || out.rod.y2 - out.rod.y1 <= 0.0) return false;
      // A degenerate pixel scale collapses every screen-relative size to zero
      // and the overlay silently vanishes.
      if (out.pixelScale.x <= 0.0) out.pixelScale.x = 1.0;
      if (out.pixelScale.y <= 0.0) out.pixelScale.y = 1.0;

      AnimParams& a = out.anim;
      a.in.easing = Easing(std::clamp(getChoice(_effect, "easing"), 0, 5));
      a.in.bezier.springBounce = float(getD(_effect, "springBounce", time));
      a.in.bezier.x1 = float(getD(_effect, "easeX1", time));
      a.in.bezier.y1 = float(getD(_effect, "easeY1", time));
      a.in.bezier.x2 = float(getD(_effect, "easeX2", time));
      a.in.bezier.y2 = float(getD(_effect, "easeY2", time));
      a.startTime = getD(_effect, "startTime", time);
      a.in.duration = getD(_effect, "duration", time);

      // Playhead tracks the first group's progress -- that is the curve the
      // handles are shaping. Same clip-relative frame origin as the renderer,
      // or the dot would drift away from what is actually on screen.
      const double frames = toClipTime(_effect, time);
      out.progress = (frames - a.startTime) / std::max(1e-6, a.in.duration);
      out.hasProgress = out.progress >= 0.0 && out.progress <= 1.0;
      return true;
    } catch (...) {
      return false;
    }
  }

  OFX::ImageEffect* _effect = nullptr;
  CurveWidget _curve;
  TimelineWidget _timeline;
  int _activeLink = -1;  // group the next click adds to, or -1 for a new one
  std::string _seqMessage;  // why the last sequencer click was refused, if it was
  bool _marquee = false;
  OfxPointD _marqueeA{0.0, 0.0}, _marqueeB{0.0, 0.0};
  int _dragUnit = -1;   // unit a merge drag started on
  bool _altDown = false;
  bool _shiftDown = false;
  bool shiftHeld() const { return _shiftDown || osShiftHeld(); }
  bool altHeld() const { return _altDown || osAltHeld(); }
  // A character selection in progress, between pen down and up.
  bool _charSelecting = false;
  bool _charShift = false;        // Shift was held at pen down: add to the selection
  std::vector<int> _charBase;     // the selection at pen down
  int _charHit = -1;              // the character pen down landed on, or -1
  OfxPointD _charBoxA{0.0, 0.0}, _charBoxB{0.0, 0.0};
};

// Wraps the Support library's interact entry so the draw context, which only
// ever appears in the draw action's inArgs, can be captured on the way past.
// Everything else -- instance lifetime, pen dispatch, param slaving -- is left
// to the Support library.
class CurveOverlayDescriptor
    : public OFX::DefaultEffectOverlayDescriptor<CurveOverlayDescriptor, CurveInteract> {
 public:
  OfxPluginEntryPoint* getMainEntry() override { return &entry; }

 private:
  static OfxStatus entry(const char* action, const void* handle, OfxPropertySetHandle inArgs,
                         OfxPropertySetHandle outArgs) {
    const bool isDraw = std::strcmp(action, kOfxInteractActionDraw) == 0;
    if (isDraw && inArgs) {
      OFX::PropertySet p(inArgs);
      gDrawContext = static_cast<OfxDrawContextHandle>(
          p.propGetPointer(kOfxInteractPropDrawContext, 0, /*throwOnFailure*/ false));
    }

    const OfxStatus st = CurveOverlayDescriptor::overlayInteractMainEntry(action, handle, inArgs,
                                                                          outArgs);
    // The handle is only valid inside the draw action; holding it past that
    // would hand the widget a dangling context on the next pen event.
    if (isDraw) gDrawContext = nullptr;
    return st;
  }
};

}  // namespace

void registerOverlay(OFX::ImageEffectDescriptor& desc) {
  desc.setOverlayInteractDescriptor(new CurveOverlayDescriptor());
}

}  // namespace rta
