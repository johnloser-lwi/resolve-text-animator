// OFX host glue. Everything interesting lives in segmentation/animator/
// compositor; this file only fetches images, reads parameters, and maps OFX
// coordinates into the flat local space the core code works in.
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <atomic>
#include <chrono>
#include <map>
#include <mutex>
#include <vector>

#include "ofxsImageEffect.h"
#include "ofxsMultiThread.h"

#include "animator.h"
#include "button_row.h"
#include "click_mode.h"
#include "param_registry.h"
#include "preset.h"
#include "preset_io.h"
#include "clip_time.h"
#include "compositor.h"
#include "edit_block.h"
#include "cuda_compositor.h"
#include "metal_compositor.h"
#include "diagnostics.h"
#include "interact/overlay.h"
#include "lru_budget.h"
#include "segmentation.h"
#include "text_engine.h"
#include "warning_state.h"

#define kPluginName "Text Animator"
#define kPluginGrouping "Text"
#define kPluginIdentifier "com.johnlwi.TextAnimator"
// Optional second input whose alpha replaces the source's for detection only.
// Not called "Mask", and not declared one, because it never masks the output.
#define kDetectionMaskClip "DetectionMask"
#define kPluginDescription                                                         \
  "Reveals rendered text one character, word or line at a time by detecting "      \
  "glyphs directly from the alpha channel. Apply to a title clip on its own "      \
  "track; no text metadata is required."

namespace {

// ChoiceParam is the one param type without a return-value getter.
// Plain integer lists, as the Merge At / Split Before fields hold them.
// Anything that is not a digit separates, so commas, spaces and a half-typed
// entry all behave, and a malformed field never throws mid-render.
std::vector<int> parseIndexList(const std::string& in) {
  std::vector<int> out;
  int v = 0;
  bool has = false;
  for (size_t i = 0; i <= in.size(); ++i) {
    const char c = i < in.size() ? in[i] : ',';
    if (c >= '0' && c <= '9') {
      v = v * 10 + (c - '0');
      has = true;
    } else {
      if (has) out.push_back(v);
      v = 0;
      has = false;
    }
  }
  return out;
}

// Link groups: "3 7 12; 5 9". Each ';' ends a group. A group of one is dropped
// here -- it names nothing to join -- so the half-typed state the overlay goes
// through between the first click and the second never reaches detection and
// never invalidates the analysis cache.
std::vector<std::vector<int>> parseLinkGroups(const std::string& in) {
  std::vector<std::vector<int>> out;
  std::string cur;
  for (size_t i = 0; i <= in.size(); ++i) {
    const char c = i < in.size() ? in[i] : ';';
    if (c == ';') {
      std::vector<int> g = parseIndexList(cur);
      if (g.size() >= 2) out.push_back(std::move(g));
      cur.clear();
    } else {
      cur += c;
    }
  }
  return out;
}

std::string formatIndexList(const std::vector<int>& v) {
  std::string out;
  char buf[16];
  for (size_t i = 0; i < v.size(); ++i) {
    std::snprintf(buf, sizeof(buf), "%d", v[i]);
    if (i) out += ", ";
    out += buf;
  }
  return out;
}

int choiceAt(OFX::ChoiceParam* p, double t, int lo, int hi) {
  int v = 0;
  p->getValueAtTime(t, v);
  return std::clamp(v, lo, hi);
}

// Single funnel for adding parameters to the page.
//
// Every parameter declares that it invalidates the whole cache, which is what
// MultiTransform does and for the same measured reason: Resolve keeps a
// per-frame verdict about an effect and will happily keep serving frames it
// rendered earlier. Its notes describe the symptom precisely -- "edits applied
// while the playhead sat outside the range appeared to do nothing at all, and
// only a manual cache purge fixed it".
//
// The OFX default, eCacheInvalidateValueChange, means "invalidate only the
// frames this parameter's keyframe covers". That is right for a keyframed
// effect and wrong here: nothing in this plugin is ever keyframed, the
// parameters are constants the animator interprets against the render time, so
// every parameter affects every frame.
//
// Every parameter here declares that it invalidates the whole cache.
//
// Nothing in this plugin is ever keyframed: the parameters are constants the
// animator interprets against the render time, so *every* parameter affects
// *every* frame. The OFX default, eCacheInvalidateValueChange, only invalidates
// the range a parameter's own keyframe covers, which gives a caching host no
// reason to discard anything -- so it keeps replaying frames rendered before
// the edit. Resolve tolerates that; Fusion does not, and Fusion is right.
//
// This was removed once after project loading broke, but that was never
// isolated -- it was eliminated by assumption while bisecting four changes at
// once, and MultiTransform ships it without trouble. If loading breaks again,
// this is the first suspect and the next step is narrowing it to the handful of
// parameters that genuinely need it.
// Parameter kind, deduced from the descriptor type so the registry cannot
// disagree with what was actually defined.
inline int kindOf(OFX::DoubleParamDescriptor*) { return rta::kPKDouble; }
inline int kindOf(OFX::IntParamDescriptor*) { return rta::kPKInt; }
inline int kindOf(OFX::BooleanParamDescriptor*) { return rta::kPKBool; }
inline int kindOf(OFX::ChoiceParamDescriptor*) { return rta::kPKChoice; }
inline int kindOf(OFX::RGBAParamDescriptor*) { return rta::kPKRGBA; }
inline int kindOf(OFX::StringParamDescriptor*) { return rta::kPKString; }
// Anything else -- groups, pages, push buttons -- holds nothing worth storing.
inline int kindOf(...) { return rta::kPKNone; }

// The toggle group a control belongs to (kLayout), once that group has been
// defined in this describe; null for one that is in no group. Defined below,
// after the layout table.
const OFX::GroupParamDescriptor* groupFor(const std::string& name);

template <class T>
void addParam(OFX::PageParamDescriptor* page, T* p) {
  p->setCacheInvalidation(OFX::eCacheInvalidateValueAll);
  rta::registerParam(p->getName(), kindOf(p));
  if (const OFX::GroupParamDescriptor* g = groupFor(p->getName())) p->setParent(*g);
  page->addChild(*p);
}

// For parameters that change nothing about the rendered image -- the overlay
// toggle, the status line. Purging every cached frame because someone opened
// the curve editor would be a stall for no reason.
template <class T>
void addParamUI(OFX::PageParamDescriptor* page, T* p) {
  // Registered too: a UI-only control still describes how the effect looks, and
  // a preset that restored everything except the overlay toggles would be a
  // surprise. Push buttons deduce to kPKNone and drop out on their own.
  rta::registerParam(p->getName(), kindOf(p));
  if (const OFX::GroupParamDescriptor* g = groupFor(p->getName())) p->setParent(*g);
  page->addChild(*p);
}

// ------------------------------------------------------------ Inspector tabs
//
// Resolve draws no OFX pages, so the tabs are its button row (button_row.h; the
// how and why are in Multi Transform's docs/handoff-inspector-tabs.md). Picking
// a tab hides every control that is not on it. Two rows, because more than five
// 56 px buttons do not fit the Inspector's width. Anywhere but Resolve the two
// rows are one Section dropdown.
//
// The ids are what the host stores. Never change one.
enum Section { kSecText = 0, kSecIn, kSecOut, kSecOrder, kSecDetect, kSecSpacing, kSecRender,
               kSecPresets, kSecCount, kSecFirstMore = kSecSpacing };
const char* const kParamTabsMain = "inspectorTabs";
const char* const kParamTabsMore = "inspectorTabsMore";
const char* const kTabsHint = "Which controls the Inspector shows. Changes nothing in the picture.";
const std::vector<rta::TabSpec> kTabsMain = {
    {"text", "Text"}, {"in", "In"}, {"out", "Out"}, {"order", "Order"}, {"detect", "Detect"}};
const std::vector<rta::TabSpec> kTabsMore = {
    {"spacing", "Spacing"}, {"render", "Render"}, {"presets", "Presets"}};
const std::vector<rta::TabSpec> kTabsAll = [] {
  std::vector<rta::TabSpec> v = kTabsMain;
  v.insert(v.end(), kTabsMore.begin(), kTabsMore.end());
  return v;
}();

// Toggle groups: Resolve's own collapsible groups, with the twirl-down
// triangle. Resolve does the folding; the plugin only hides a whole group, with
// everything else, when its tab is not showing.
//
// EVERY control below the tab bar is in one, on every tab, because of how the
// Edit page draws them (measured, Resolve 21.2):
//
//  - A hidden group still leaves its separator line behind. Hidden groups that
//    sit next to each other leave ONE line between them -- but any ordinary
//    control between two groups, even a hidden one, splits them, and each run
//    then leaves a line of its own, 4 px below the last. With a few ungrouped
//    controls per tab that stacked up to five lines under the tab bar.
//  - A visible group draws a line above its heading and one after its last
//    row, and two groups side by side share one.
//
// With nothing but groups below the tab bar, the hidden ones above a tab's
// controls form a single run whose line is the first visible group's own, and
// the same below: one line in each place, on every tab.
//
// Grouping also keeps push buttons where they are defined. Outside a group the
// Edit page lifts every push button to the top of the effect.
struct ToggleGroup {
  const char* name;
  const char* title;
};
const ToggleGroup kToggleGroups[] = {
    {"presetFiles", "Preset Files"},
    {"textMain", "Text"},
    {"textLayout", "Layout"},
    {"textBulletGroup", "Bullets"},
    {"textOutlineGroup", "Outline"},
    {"textShadowGroup", "Shadow"},
    {"textBackgroundGroup", "Background"},
    {"textStyling", "Character Styling"},
    {"inSetup", "Setup"},
    {"inTiming", "Timing"},
    {"inMotion", "Motion"},
    {"inEasing", "Easing"},
    {"outSetup", "Setup"},
    {"outTiming", "Timing"},
    {"outMotion", "Motion"},
    {"orderMain", "Order"},
    {"orderLinks", "Links"},
    {"orderSequence", "Sequence"},
    {"orderRange", "Reveal Range"},
    {"orderOut", "Out Order"},
    {"detectMain", "Detection"},
    {"detectOverrides", "Overrides"},
    {"spacingTracking", "Tracking"},
    {"spacingLines", "Line Spacing"},
    {"renderBlur", "Motion Blur"},
};
constexpr int kToggleGroupCount = int(sizeof(kToggleGroups) / sizeof(kToggleGroups[0]));

// The groups' descriptors during describeInContext, so a control defined after
// its group can be put in it (attachToGroup, from addParam). Reset at the start
// of every describe: the descriptors belong to that one call.
OFX::GroupParamDescriptor* gGroupDesc[kToggleGroupCount] = {};

void defineToggleGroup(OFX::ImageEffectDescriptor& desc, OFX::PageParamDescriptor* page,
                       const char* name, const char* title) {
  OFX::GroupParamDescriptor* g = desc.defineGroupParam(name);
  g->setLabels(title, title, title);
  g->setOpen(true);
  page->addChild(*g);
  for (int i = 0; i < kToggleGroupCount; ++i)
    if (std::strcmp(kToggleGroups[i].name, name) == 0) gGroupDesc[i] = g;
}

// Which tab and which group every control below the tab bar is on, in
// definition order. The controls above the bar (the status line, Show
// Detection, Show Timeline) are on every tab and so are not listed. The two
// retired controls are, because they still need a group (see above); they are
// hidden on every tab. describeInContext defines the same controls in the same
// order -- keep the two in step.
struct LayoutEntry {
  const char* name;
  Section section;
  const char* group;  // a kToggleGroups name, or null
};
const LayoutEntry kLayout[] = {
    // Presets: defined first, shown last (see describeInContext)
    {"presetFiles", kSecPresets, nullptr},
    {"savePreset", kSecPresets, "presetFiles"},
    {"loadPreset", kSecPresets, "presetFiles"},
    {"macroLayout", kSecPresets, "presetFiles"},
    // Text
    {"textMain", kSecText, nullptr},
    {"textEnable", kSecText, "textMain"},
    {"textBlend", kSecText, "textMain"},
    {"textString", kSecText, "textMain"},
    {"textFont", kSecText, "textMain"},
    {"textStyle", kSecText, "textMain"},
    {"textFontName", kSecText, "textMain"},
    {"textStyleName", kSecText, "textMain"},
    {"textSize", kSecText, "textMain"},
    {"textColor", kSecText, "textMain"},
    {"textTracking", kSecText, "textMain"},
    {"textLineSpacing", kSecText, "textMain"},
    {"textParagraphSpacing", kSecText, "textMain"},
    {"textLayout", kSecText, nullptr},
    {"textCenter", kSecText, "textLayout"},
    {"textAnchorH", kSecText, "textLayout"},
    {"textAnchorV", kSecText, "textLayout"},
    {"textJustify", kSecText, "textLayout"},
    {"textWrap", kSecText, "textLayout"},
    {"textBulletGroup", kSecText, nullptr},
    {"textBullets", kSecText, "textBulletGroup"},
    {"textBulletType", kSecText, "textBulletGroup"},
    {"textBulletText", kSecText, "textBulletGroup"},
    {"textBulletImage", kSecText, "textBulletGroup"},
    {"textBulletStart", kSecText, "textBulletGroup"},
    {"textBulletSize", kSecText, "textBulletGroup"},
    {"textBulletOwnColor", kSecText, "textBulletGroup"},
    {"textBulletColor", kSecText, "textBulletGroup"},
    {"textBulletGap", kSecText, "textBulletGroup"},
    {"textBulletIndent", kSecText, "textBulletGroup"},
    {"textBulletOffset", kSecText, "textBulletGroup"},
    {"textBulletSkipFirst", kSecText, "textBulletGroup"},
    {"textOutlineGroup", kSecText, nullptr},
    {"textOutline", kSecText, "textOutlineGroup"},
    {"textOutlineColor", kSecText, "textOutlineGroup"},
    {"textOutlineWidth", kSecText, "textOutlineGroup"},
    {"textShadowGroup", kSecText, nullptr},
    {"textShadow", kSecText, "textShadowGroup"},
    {"textShadowColor", kSecText, "textShadowGroup"},
    {"textShadowOffset", kSecText, "textShadowGroup"},
    {"textShadowSoftness", kSecText, "textShadowGroup"},
    {"textBackgroundGroup", kSecText, nullptr},
    {"textBackground", kSecText, "textBackgroundGroup"},
    {"textBackgroundColor", kSecText, "textBackgroundGroup"},
    {"textBackgroundPadding", kSecText, "textBackgroundGroup"},
    {"textBackgroundRadius", kSecText, "textBackgroundGroup"},
    {"textBackgroundShape", kSecText, "textBackgroundGroup"},
    {"textStyling", kSecText, nullptr},
    {"charPick", kSecText, "textStyling"},
    {"charFirst", kSecText, "textStyling"},
    {"charLast", kSecText, "textStyling"},
    {"charSelection", kSecText, "textStyling"},
    {"charSelectAll", kSecText, "textStyling"},
    {"charSelectNone", kSecText, "textStyling"},
    {"charFont", kSecText, "textStyling"},
    {"charStyle", kSecText, "textStyling"},
    {"charSize", kSecText, "textStyling"},
    {"charColor", kSecText, "textStyling"},
    {"charTracking", kSecText, "textStyling"},
    {"charBaseline", kSecText, "textStyling"},
    {"charClear", kSecText, "textStyling"},
    {"charClearAll", kSecText, "textStyling"},
    {"textStyles", kSecText, "textStyling"},
    // In
    {"inSetup", kSecIn, nullptr},
    {"enableIn", kSecIn, "inSetup"},
    {"groupMode", kSecIn, "inSetup"},
    {"animation", kSecIn, "inSetup"},
    {"fadeIn", kSecIn, "inSetup"},
    {"inTiming", kSecIn, nullptr},
    {"setStartToPlayhead", kSecIn, "inTiming"},
    {"startTime", kSecIn, "inTiming"},
    {"duration", kSecIn, "inTiming"},
    {"stagger", kSecIn, "inTiming"},
    {"staggerByLength", kSecIn, "inTiming"},
    {"inMotion", kSecIn, nullptr},
    {"distanceUnits", kSecIn, "inMotion"},
    {"slideDistance", kSecIn, "inMotion"},
    {"slideAngle", kSecIn, "inMotion"},
    {"startScale", kSecIn, "inMotion"},
    {"startRotation", kSecIn, "inMotion"},
    {"startBlur", kSecIn, "inMotion"},
    {"startBlurSamples", kSecIn, "inMotion"},
    {"inEasing", kSecIn, nullptr},
    {"easing", kSecIn, "inEasing"},
    {"springBounce", kSecIn, "inEasing"},
    {"showCurveEditor", kSecIn, "inEasing"},
    {"easeX1", kSecIn, "inEasing"},
    {"easeY1", kSecIn, "inEasing"},
    {"easeX2", kSecIn, "inEasing"},
    {"easeY2", kSecIn, "inEasing"},
    // Out
    {"outSetup", kSecOut, nullptr},
    {"enableOut", kSecOut, "outSetup"},
    {"linkOut", kSecOut, "outSetup"},
    {"mirrorOut", kSecOut, "outSetup"},
    {"outGroupMode", kSecOut, "outSetup"},
    {"outAnimation", kSecOut, "outSetup"},
    {"outFade", kSecOut, "outSetup"},
    {"outTiming", kSecOut, nullptr},
    {"setOutEndToPlayhead", kSecOut, "outTiming"},
    {"outOffset", kSecOut, "outTiming"},
    {"clipLengthOverride", kSecOut, "outTiming"},
    {"outDuration", kSecOut, "outTiming"},
    {"outStagger", kSecOut, "outTiming"},
    {"outMotion", kSecOut, nullptr},
    {"outSlideDistance", kSecOut, "outMotion"},
    {"outSlideAngle", kSecOut, "outMotion"},
    {"outStartScale", kSecOut, "outMotion"},
    {"outStartRotation", kSecOut, "outMotion"},
    {"outStartBlur", kSecOut, "outMotion"},
    {"outEasing", kSecOut, "outMotion"},
    {"outSpringBounce", kSecOut, "outMotion"},
    // Order
    {"orderMain", kSecOrder, nullptr},
    {"order", kSecOrder, "orderMain"},
    {"lineOrder", kSecOrder, "orderMain"},
    {"randomSeed", kSecOrder, "orderMain"},
    {"manualOrder", kSecOrder, "orderMain"},
    {"orderPick", kSecOrder, "orderMain"},
    {"orderLinks", kSecOrder, nullptr},
    {"linkGroups", kSecOrder, "orderLinks"},
    {"linkMode", kSecOrder, "orderLinks"},
    {"orderSequence", kSecOrder, nullptr},
    {"sequence", kSecOrder, "orderSequence"},
    {"sequencePick", kSecOrder, "orderSequence"},
    {"orderRange", kSecOrder, nullptr},
    {"revealStart", kSecOrder, "orderRange"},
    {"singleElement", kSecOrder, "orderRange"},
    {"revealEnd", kSecOrder, "orderRange"},
    {"isolate", kSecOrder, "orderRange"},
    {"orderOut", kSecOrder, nullptr},
    {"outOrder", kSecOrder, "orderOut"},
    {"outLineOrder", kSecOrder, "orderOut"},
    {"outRandomSeed", kSecOrder, "orderOut"},
    // Detect
    {"detectMain", kSecDetect, nullptr},
    {"alphaThreshold", kSecDetect, "detectMain"},
    {"minBlobArea", kSecDetect, "detectMain"},
    {"wordGapSensitivity", kSecDetect, "detectMain"},
    {"characterGap", kSecDetect, "detectMain"},
    {"charPadding", kSecDetect, "detectMain"},
    {"minMarkArea", kSecDetect, "detectMain"},
    {"bridgeRadius", kSecDetect, "detectMain"},
    {"autoSlant", kSecDetect, "detectMain"},
    {"italicSlant", kSecDetect, "detectMain"},
    {"referenceText", kSecDetect, "detectMain"},
    {"detectOverrides", kSecDetect, nullptr},
    {"mergeAt", kSecDetect, "detectOverrides"},
    {"splitBefore", kSecDetect, "detectOverrides"},
    {"clearOverrides", kSecDetect, "detectOverrides"},
    // Spacing
    {"spacingTracking", kSecSpacing, nullptr},
    {"tracking", kSecSpacing, "spacingTracking"},
    {"trackAnchor", kSecSpacing, "spacingTracking"},
    {"spacingLines", kSecSpacing, nullptr},
    {"lineSpacing", kSecSpacing, "spacingLines"},
    {"lineAnchor", kSecSpacing, "spacingLines"},
    // Render
    {"renderBlur", kSecRender, nullptr},
    {"motionBlur", kSecRender, "renderBlur"},
    {"shutterAngle", kSecRender, "renderBlur"},
    {"blurSamples", kSecRender, "renderBlur"},
    {"adaptiveSamples", kSecRender, "renderBlur"},
    {"pixelsPerSample", kSecRender, "renderBlur"},
};
constexpr int kLayoutCount = int(sizeof(kLayout) / sizeof(kLayout[0]));

const OFX::GroupParamDescriptor* groupFor(const std::string& name) {
  for (const LayoutEntry& e : kLayout) {
    if (name != e.name) continue;
    if (!e.group) return nullptr;
    for (int i = 0; i < kToggleGroupCount; ++i)
      if (std::strcmp(kToggleGroups[i].name, e.group) == 0) return gGroupDesc[i];
    return nullptr;
  }
  return nullptr;
}

// OFX images are bottom-up: y=0 is the bottom row. The core code is top-down
// (line 0 is the top line, +y slides downward). Converting here, at the single
// boundary, is what keeps "animate the first line first" and "90 degrees rises
// from below" meaning the same thing in Resolve as in the test harness.
rta::RectI toLocal(const OfxRectI& r, const OfxRectI& region) {
  return rta::RectI{r.x1 - region.x1, region.y2 - r.y2, r.x2 - region.x1, region.y2 - r.y1};
}

// Builds a top-down view whose (0,0) is the top-left of `region`, so src and
// dst share one coordinate space even when the host hands back differently
// placed buffers. The flip is a negative row stride, so no pixels are moved.
rta::ImageView makeView(OFX::Image* img, const OfxRectI& region) {
  rta::ImageView v;
  if (!img) return v;
  void* base = img->getPixelAddress(region.x1, region.y2 - 1);  // topmost row
  if (!base) return v;
  v.data = static_cast<float*>(base);
  v.width = region.x2 - region.x1;
  v.height = region.y2 - region.y1;
  v.rowStride = -std::ptrdiff_t(img->getRowBytes()) / std::ptrdiff_t(sizeof(float));
  return v;
}

#if RTA_WITH_METAL
// makeView for a Metal render. The host hands the image over as an
// id<MTLBuffer>, not an address -- getPixelAddress on it computes nonsense -- so
// the view is that buffer plus the float offset of the region's top-left pixel,
// with the same negative stride that flips OFX's bottom-up rows.
rta::MetalImage makeMetalImage(OFX::Image* img, const OfxRectI& region) {
  rta::MetalImage m;
  if (!img || !img->getPixelData()) return m;
  const OfxRectI b = img->getBounds();
  if (region.x1 < b.x1 || region.y1 < b.y1 || region.x2 > b.x2 || region.y2 > b.y2 ||
      region.x2 <= region.x1 || region.y2 <= region.y1)
    return m;
  const std::ptrdiff_t rowFloats = std::ptrdiff_t(img->getRowBytes()) / std::ptrdiff_t(sizeof(float));
  m.buffer = img->getPixelData();
  m.width = region.x2 - region.x1;
  m.height = region.y2 - region.y1;
  m.offset = int64_t(region.y2 - 1 - b.y1) * rowFloats + int64_t(region.x1 - b.x1) * 4;
  m.rowStride = -rowFloats;
  return m;
}
#endif

// Re-labelling every frame would be wasteful while scrubbing a static title,
// so keep the last result and reuse it when the input and settings match.
// Held by shared_ptr so a cache hit costs a refcount bump. Copying the whole
// Segmentation per frame would mean memcpy'ing the label image -- 8 MB at
// 1080p, 33 MB at UHD -- on every single render, while holding the mutex.
struct AnalysisCache {
  std::mutex mutex;
  uint64_t hash = 0;
  int width = 0, height = 0;
  rta::DetectParams base;  // detection settings other than the grouping mode

  // One segmentation per grouping mode, because the entrance and the exit may
  // group differently -- words in, characters out. At most two are ever filled.
  std::shared_ptr<const rta::Segmentation> byMode[rta::kGroupModeCount];

  // The Text tab's drawn text. Kept across a change of detection settings --
  // it does not depend on them -- but dropped with everything else when the
  // budget evicts this instance (evict).
  std::shared_ptr<const rta::TextRaster> textRaster;

  // The device copy and the blur tiles are not held here any more: they live in
  // the shared per-device store (cuda_compositor.h), which bounds them by what
  // renders at once instead of by how many instances the host keeps.
  void invalidate() {
    for (auto& s : byMode) s.reset();
  }

  void evict() {
    invalidate();
    textRaster.reset();
  }

  size_t bytes() const {
    size_t b = 0;
    for (const auto& s : byMode) {
      if (!s) continue;
      b += s->labelImage.size() * sizeof(int32_t) + s->labelToGroup.size() * sizeof(int) +
           (s->groups.size() + s->linkMembers.size()) * sizeof(rta::Group);
    }
    if (textRaster)
      b += (textRaster->glyphs.size() + textRaster->under.size()) * sizeof(float) +
           textRaster->labels.size() * sizeof(int32_t);
    return b;
  }
};

// Every instance's analyses, kept under one budget.
//
// The host keeps an instance for every use of the effect, for the whole
// session, and each held a label image per grouping mode -- 8 MB at 1080p, 33 MB
// at UHD -- until it was destroyed. Over a long timeline that is gigabytes held
// for titles long finished. Now, over the budget, the analyses of instances
// that have not rendered for a few seconds are dropped; one that comes back
// detects again, once.
constexpr size_t kAnalysisBudget = size_t(1) << 30;
constexpr double kRecentSeconds = 3.0;

double steadySeconds() {
  using namespace std::chrono;
  return duration<double>(steady_clock::now().time_since_epoch()).count();
}

struct AnalysisRegistry {
  std::mutex mutex;
  rta::LruBudget budget;
  std::map<const void*, AnalysisCache*> caches;
};

AnalysisRegistry& analysisRegistry() {
  static AnalysisRegistry r;
  return r;
}

// For the readout. An atomic, so the viewer, drawing on the host's UI thread,
// never queues behind a render for the registry's lock.
std::atomic<size_t> gAnalysisBytes{0};

// Called after a render has taken what it needs from `mine`, never while
// holding its lock. Another instance's cache is only ever try-locked: one that
// is busy is rendering, so it is not idle, and skipping it cannot deadlock.
void retainAnalysis(AnalysisCache* mine, size_t bytes) {
  AnalysisRegistry& r = analysisRegistry();
  const double now = steadySeconds();
  std::lock_guard<std::mutex> lock(r.mutex);
  r.caches[mine] = mine;
  r.budget.touch(mine, bytes, now);
  for (const void* v : r.budget.victims(kAnalysisBudget, now, kRecentSeconds, mine)) {
    auto it = r.caches.find(v);
    if (it == r.caches.end()) continue;
    std::unique_lock<std::mutex> other(it->second->mutex, std::try_to_lock);
    if (!other.owns_lock()) continue;
    it->second->evict();
    r.budget.remove(v);
  }
  gAnalysisBytes.store(r.budget.total());
}

void releaseAnalysis(AnalysisCache* mine) {
  AnalysisRegistry& r = analysisRegistry();
  std::lock_guard<std::mutex> lock(r.mutex);
  r.caches.erase(mine);
  r.budget.remove(mine);
  gAnalysisBytes.store(r.budget.total());
}

}  // namespace

size_t rta::hostAnalysisBytes() { return gAnalysisBytes.load(); }

namespace {

// Detection settings compare equal ignoring the grouping mode, which is what
// decides whether the cached label image can be reused across modes.
bool sameBase(const rta::DetectParams& a, const rta::DetectParams& b) {
  rta::DetectParams x = a, y = b;
  x.mode = y.mode = rta::GroupMode::Word;
  return x == y;
}

class TextAnimatorPlugin : public OFX::ImageEffect {
 public:
  explicit TextAnimatorPlugin(OfxImageEffectHandle handle) : OFX::ImageEffect(handle) {
    _dstClip = fetchClip(kOfxImageEffectOutputClipName);
    _srcClip = fetchClip(kOfxImageEffectSimpleSourceClipName);
    if (getContext() == OFX::eContextGeneral) _maskClip = fetchClip(kDetectionMaskClip);

    _groupMode = fetchChoiceParam("groupMode");
    _animation = fetchChoiceParam("animation");
    _fadeIn = fetchBooleanParam("fadeIn");
    _easing = fetchChoiceParam("easing");
    _springBounce = fetchDoubleParam("springBounce");
    _order = fetchChoiceParam("order");
    _manualOrder = fetchStringParam("manualOrder");
    _revealStart = fetchIntParam("revealStart");
    _revealEnd = fetchIntParam("revealEnd");
    _singleElement = fetchBooleanParam("singleElement");
    _isolate = fetchBooleanParam("isolate");
    _orderPick = fetchBooleanParam("orderPick");
    _lineOrder = fetchChoiceParam("lineOrder");
    _randomSeed = fetchIntParam("randomSeed");
    _startTime = fetchDoubleParam("startTime");
    _duration = fetchDoubleParam("duration");
    _stagger = fetchDoubleParam("stagger");
    _staggerByLength = fetchBooleanParam("staggerByLength");
    _slideDistance = fetchDoubleParam("slideDistance");
    _slideAngle = fetchDoubleParam("slideAngle");
    _startScale = fetchDoubleParam("startScale");
    _startRotation = fetchDoubleParam("startRotation");
    _startBlur = fetchDoubleParam("startBlur");
    _motionBlur = fetchBooleanParam("motionBlur");
    _shutterAngle = fetchDoubleParam("shutterAngle");
    _blurSamples = fetchIntParam("blurSamples");
    _adaptiveSamples = fetchBooleanParam("adaptiveSamples");
    _pixelsPerSample = fetchDoubleParam("pixelsPerSample");
    _startBlurSamples = fetchIntParam("startBlurSamples");
    _distanceUnits = fetchChoiceParam("distanceUnits");

    _enableIn = fetchBooleanParam("enableIn");
    _enableOut = fetchBooleanParam("enableOut");
    _outOffset = fetchDoubleParam("outOffset");
    _linkOut = fetchBooleanParam("linkOut");
    _mirrorOut = fetchBooleanParam("mirrorOut");
    _clipLengthOverride = fetchDoubleParam("clipLengthOverride");

    _outGroupMode = fetchChoiceParam("outGroupMode");
    _outAnimation = fetchChoiceParam("outAnimation");
    _outFade = fetchBooleanParam("outFade");
    _outEasing = fetchChoiceParam("outEasing");
    _outSpringBounce = fetchDoubleParam("outSpringBounce");
    _outOrder = fetchChoiceParam("outOrder");
    _outLineOrder = fetchChoiceParam("outLineOrder");
    _outRandomSeed = fetchIntParam("outRandomSeed");
    _outDuration = fetchDoubleParam("outDuration");
    _outStagger = fetchDoubleParam("outStagger");
    _outSlideDistance = fetchDoubleParam("outSlideDistance");
    _outSlideAngle = fetchDoubleParam("outSlideAngle");
    _outStartScale = fetchDoubleParam("outStartScale");
    _outStartRotation = fetchDoubleParam("outStartRotation");
    _outStartBlur = fetchDoubleParam("outStartBlur");
    _easeX1 = fetchDoubleParam("easeX1");
    _easeY1 = fetchDoubleParam("easeY1");
    _easeX2 = fetchDoubleParam("easeX2");
    _easeY2 = fetchDoubleParam("easeY2");

    _alphaThreshold = fetchDoubleParam("alphaThreshold");
    _minBlobArea = fetchIntParam("minBlobArea");
    _wordGapSensitivity = fetchDoubleParam("wordGapSensitivity");
    _autoSlant = fetchBooleanParam("autoSlant");
    _referenceText = fetchStringParam("referenceText");
    _mergeAt = fetchStringParam("mergeAt");
    _linkGroups = fetchStringParam("linkGroups");
    _sequence = fetchStringParam("sequence");
    _splitBefore = fetchStringParam("splitBefore");
    _clearOverrides = fetchPushButtonParam("clearOverrides");
    _italicSlant = fetchDoubleParam("italicSlant");
    _bridgeRadius = fetchIntParam("bridgeRadius");
    _charPadding = fetchDoubleParam("charPadding");
    _tracking = fetchDoubleParam("tracking");
    _lineSpacing = fetchDoubleParam("lineSpacing");
    _trackAnchor = fetchChoiceParam("trackAnchor");
    _lineAnchor = fetchChoiceParam("lineAnchor");
    _minMarkArea = fetchDoubleParam("minMarkArea");
    // The legacy pixel padding exists to keep old projects grouping the way they
    // were saved, and for nothing else. Showing it beside the relative control it
    // replaces just poses a question with no good answer, so it appears only when
    // a project actually carries a value in it. Decided once, on load, so that
    // dragging it to 0 does not make the row vanish from under the mouse.
    try {
      _showLegacyPad = _bridgeRadius->getValue() != 0;
    } catch (...) {
    }
    _maxLetterGap = fetchDoubleParam("characterGap");
    _showDiagnostics = fetchBooleanParam("showDiagnostics");
    _hostWarning = fetchStringParam("hostWarning");
    updateHostWarning();

    // Text tab.
    _textEnable = fetchBooleanParam("textEnable");
    _textBlend = fetchChoiceParam("textBlend");
    _textString = fetchStringParam("textString");
    _textFont = fetchChoiceParam("textFont");
    _textStyle = fetchChoiceParam("textStyle");
    _textFontName = fetchStringParam("textFontName");
    _textStyleName = fetchStringParam("textStyleName");
    _textSize = fetchDoubleParam("textSize");
    _textColor = fetchRGBAParam("textColor");
    _textTracking = fetchDoubleParam("textTracking");
    _textLineSpacing = fetchDoubleParam("textLineSpacing");
    _textParagraphSpacing = fetchDoubleParam("textParagraphSpacing");
    _textCenter = fetchDouble2DParam("textCenter");
    _textAnchorH = fetchChoiceParam("textAnchorH");
    _textAnchorV = fetchChoiceParam("textAnchorV");
    _textJustify = fetchChoiceParam("textJustify");
    _textWrap = fetchDoubleParam("textWrap");
    _textBullets = fetchBooleanParam("textBullets");
    _textBulletType = fetchChoiceParam("textBulletType");
    _textBulletText = fetchStringParam("textBulletText");
    _textBulletImage = fetchStringParam("textBulletImage");
    _textBulletStart = fetchIntParam("textBulletStart");
    _textBulletSize = fetchDoubleParam("textBulletSize");
    _textBulletOwnColor = fetchBooleanParam("textBulletOwnColor");
    _textBulletColor = fetchRGBAParam("textBulletColor");
    _textBulletGap = fetchDoubleParam("textBulletGap");
    _textBulletIndent = fetchDoubleParam("textBulletIndent");
    _textBulletOffset = fetchDouble2DParam("textBulletOffset");
    _textBulletSkipFirst = fetchBooleanParam("textBulletSkipFirst");
    _textOutline = fetchBooleanParam("textOutline");
    _textOutlineColor = fetchRGBAParam("textOutlineColor");
    _textOutlineWidth = fetchDoubleParam("textOutlineWidth");
    _textShadow = fetchBooleanParam("textShadow");
    _textShadowColor = fetchRGBAParam("textShadowColor");
    _textShadowOffset = fetchDouble2DParam("textShadowOffset");
    _textShadowSoftness = fetchDoubleParam("textShadowSoftness");
    _textBackground = fetchBooleanParam("textBackground");
    _textBackgroundColor = fetchRGBAParam("textBackgroundColor");
    _textBackgroundPadding = fetchDoubleParam("textBackgroundPadding");
    _textBackgroundRadius = fetchDoubleParam("textBackgroundRadius");
    _textBackgroundShape = fetchChoiceParam("textBackgroundShape");
    _textStyles = fetchStringParam("textStyles");
    _charPick = fetchBooleanParam("charPick");
    _charFirst = fetchIntParam("charFirst");
    _charLast = fetchIntParam("charLast");
    _charSelection = fetchStringParam("charSelection");
    _charFont = fetchChoiceParam("charFont");
    _charStyle = fetchStringParam("charStyle");
    _charSize = fetchDoubleParam("charSize");
    _charColor = fetchRGBAParam("charColor");
    _charTracking = fetchDoubleParam("charTracking");
    _charBaseline = fetchDoubleParam("charBaseline");
    _macroLayout = paramExists("macroLayout") ? fetchBooleanParam("macroLayout") : nullptr;
    _layerStart = paramExists("layerStart") ? fetchDoubleParam("layerStart") : nullptr;
    _layerLength = paramExists("layerLength") ? fetchDoubleParam("layerLength") : nullptr;
    _layoutMeasure = paramExists("layoutMeasure") ? fetchIntParam("layoutMeasure") : nullptr;
    _layoutBox = paramExists("layoutBox") ? fetchStringParam("layoutBox") : nullptr;
    // The same lists the descriptor was given: both come from one scan.
    _families = rta::fontFamilies();
    if (_families.empty()) _families.push_back("(no fonts found)");  // as described
    _styleOptions = rta::fontStyles(rta::defaultFontFamily());
    try {
      _textString->getValue(_lastText);
      // The Style list was described for the default font; this project's may
      // be another. The saved choice was made against ITS list, so point the
      // list there and the saved position means what it meant.
      setStyleOptions(textFamily());
    } catch (...) {
    }

    // Inspector tabs. Every lookup by name happens here: the support library
    // caches parameter handles in an unlocked map, and a first fetch during a
    // render can crash Fusion. After this, the visibility pass only reads.
    for (int i = 0; i < kLayoutCount; ++i) {
      _layoutParams[i] = paramExists(kLayout[i].name) ? getParam(kLayout[i].name) : nullptr;
      _layoutSecret[i] = -1;  // not yet set by us; the first pass sets every one
    }
    // Resolve builds a new instance every time a clip is selected, and remembers
    // the tab within a session even though it is not saved. Starting on In
    // regardless would light one button and show another tab's controls.
    const int sec = readSection();
    if (sec >= 0) _section = sec;
    // Also hides Clear Overrides on a project saved with none, End At with One
    // Element Per Clip on, and so on -- not only the other tabs.
    syncVisibility();
  }

  ~TextAnimatorPlugin() override {
    rta::clearWarningState(this);
    rta::clearAnalysisState(this);
    releaseAnalysis(&_cache);
#if RTA_WITH_CUDA
    rta::forgetStencil(this);
#endif
#if RTA_WITH_METAL
    rta::metalForgetStencil(this);
#endif
  }

  void render(const OFX::RenderArguments& args) override;

  bool isIdentity(const OFX::IsIdentityArguments&, OFX::Clip*&, double&) override {
    // Never a pass-through, at any time.
    //
    // Answering per frame is the trap MultiTransform documents: outside its own
    // animation an effect looks like the identity, so it declares itself a
    // pass-through on exactly those frames -- and the host caches that verdict
    // per frame. Move the animation to cover one of them and the host stays
    // convinced nothing happens there, so the edit appears to do nothing until
    // the cache is purged by hand.
    //
    // This plugin is never a pass-through anyway: even fully settled it has
    // recomposited the title from its own segmentation. Saying so at every time
    // leaves no per-frame verdict to go stale.
    return false;
  }

  // The frame that counts as clip time 0. Used by both render and the capture
  // buttons -- and it is essential that it is the SAME function for both.
  //
  // Resolve reports no usable clip start (every route describes the available
  // media, so it moves with the head handle), and that turns out not to matter:
  // if a button captures the playhead through this same mapping, whatever error
  // is in the origin cancels out against the identical error at render time.
  // The animation then begins exactly where the playhead was parked, however
  // the clip is trimmed. This is how MultiTransform sidesteps the same gap.
  double originAt(double) {
    // The clip BOUNDARY is frame 0, and here it already is.
    //
    // MultiTransform subtracts t1 from the render time because its host hands
    // out absolute timeline frames (~108000), so the subtraction is what maps
    // the boundary to zero. Measured here, Resolve hands this plugin
    // clip-relative time already: args.time never goes below 0 and never
    // negative, whatever the Inspector labels the frame. The boundary is
    // therefore already 0 and the correct offset is none.
    //
    // Subtracting anything -- t1, an anchor parameter, a learned value -- moves
    // the animation off the clip's first frame by exactly that amount. t1 was
    // the worst of them: eleven different values on one clip, sliding across
    // the range its head had been extended by.
    //
    // t1 straight from the host, with no state of any kind.
    //
    // This is deliberately the version that trims correctly. t1 moves with the
    // clip, so shortening it -- or moving it along the timeline -- re-anchors
    // the animation immediately. Its one failure is extending the head, where
    // t1 starts including the unused handle and the reveal begins early; that
    // residue is what Start (frames) offsets and what the timing indicator
    // flags.
    //
    // The alternative, a running minimum of render times, has the mirror-image
    // fault and a worse one: it follows an extension but can never follow a
    // shorter trim, because it only ever falls. And every attempt to let it
    // re-learn -- on bounds change, on t2 change -- reset it to the frame being
    // rendered, pinning clip time to 0 so the entrance never started at all.
    // Three separate versions broke that way. Being wrong only when the head is
    // extended is a much smaller fault than not animating.
    // A layer in a Fusion layout group: the panel says where it starts.
    if (_layerStart) {
      const double ls = _layerStart->getValue();
      if (ls >= 0.0) return ls;
    }
    double start = 0.0, length = 0.0;
    if (rta::getClipRange(this, start, length)) return start;
    return 0.0;
  }

  // The clip length measured from `origin` to the end the host reports, or
  // the override when set. One function for render and for the Set End
  // button, so the two cannot disagree about where the clip ends.
  bool clipLengthAt(double origin, double time, double* outLength) {
    double length = 0.0;
    bool have = false;
    double b1 = 0.0, b2 = 0.0;
    if (rta::getClipBounds(this, b1, b2) && b2 > origin) {
      length = b2 - origin;
      have = true;
    }
    // A layer in a Fusion layout group runs as long as the panel says.
    if (_layerLength) {
      const double ll = _layerLength->getValue();
      if (ll > 0.0) {
        length = ll;
        have = true;
      }
    }
    const double lengthOverride = _clipLengthOverride->getValueAtTime(time);
    if (lengthOverride > 0.0) {
      length = lengthOverride;
      have = true;
    }
    *outLength = length;
    return have;
  }


  // Feed a render time into the running minimum. Must happen before originAt()
  // is consulted for that same frame, or the clip's first frame would be
  // measured against an origin that does not yet include it.
  void observeRenderTime(double time) {
    double rawT1 = 0.0, rawT2 = 0.0;
    bool haveBounds = true;
    try {
      timeLineGetBounds(rawT1, rawT2);
    } catch (...) {
      haveBounds = false;
    }

    std::lock_guard<std::mutex> lock(_seenMutex);

    // Deliberately NOT reset whenever the reported bounds change. Those values
    // jitter constantly while a clip is dragged -- dozens of distinct values in
    // a single session -- and resetting on each one pinned the origin to the
    // frame being rendered, making clip time permanently 0. Frame 0 of an
    // entrance is zero opacity, so the text simply sat invisible until the
    // bounds happened to settle.
    //
    // Monotonically decreasing. Nothing here ever raises it.
    //
    // Re-learning on a bounds change was tried and reverted: it set the anchor
    // to the frame being rendered, and the bounds do change -- t2 was measured
    // flipping between 0 and 119 on one clip, t1 across eleven values. Each
    // flip pinned clip time back to 0, which is an entrance's first frame, so
    // nothing was drawn and the reveal never started. That was the intended fix
    // for a head-trim offset and it cost far more than it bought.
    //
    // A value that can only fall cannot move the animation backwards, and the
    // lowest frame the host ever asks for is the clip's first frame. The
    // residual head-trim offset on Fusion clips is handled by Start (frames),
    // and flagged by the timing indicator rather than guessed at.
    if (time < _seenEarliest) _seenEarliest = time;
    _seenT1 = rawT1;
    _seenT2 = rawT2;
  }

  // ------------------------------------------------------- what is visible
  //
  // The one place any control is shown or hidden. A control is visible when it
  // is on the current tab, its toggle group (if any) is open, and its own rule
  // allows it. One pass, because separate passes for the tab and for a rule
  // would each overwrite the other's answer.

  // The selected tab, or -1 if none can be read. Each button row holds the id of
  // its lit button, or "" when the other row has it; the fallback Choice holds
  // the section number itself.
  int readSection() const {
    if (!rta::TabRowIsButtons(this, kParamTabsMain))
      return rta::GetTabRow(this, kParamTabsMain, kTabsAll);
    const int m = rta::GetTabRow(this, kParamTabsMain, kTabsMain);
    if (m >= 0) return m;
    const int r = rta::GetTabRow(this, kParamTabsMore, kTabsMore);
    return r >= 0 ? kSecFirstMore + r : -1;
  }

  // Folding a toggle group open or shut is Resolve's own business; this only
  // hides a whole group, with everything else, when its tab is not showing.
  void syncVisibility() {
    // The controls' own rules.
    //
    // Clear Overrides is hidden while there is nothing to clear, matching the
    // overlay's: a control that cannot do anything still invites a click and
    // still costs a row of the panel. End At only means something when the clip
    // introduces a run of elements; with one per clip it IS Start At, so showing
    // it invites the two to disagree.
    bool noOverrides = false, oneElement = false, textOn = false, macro = false;
    bool springIn = false, springOut = false;
    int bulletType = 0;
    bool bulletsOn = false, bulletOwnColor = false;
    try {
      std::string m, sp;
      _mergeAt->getValue(m);
      _splitBefore->getValue(sp);
      noOverrides = parseIndexList(m).empty() && parseIndexList(sp).empty();
      oneElement = _singleElement->getValue();
      textOn = _textEnable->getValue();
      macro = _macroLayout && _macroLayout->getValue();
      int e = 0;
      _easing->getValue(e);
      springIn = e == int(rta::Easing::Spring);
      _outEasing->getValue(e);
      springOut = e == int(rta::Easing::Spring);
      bulletsOn = _textBullets->getValue();
      _textBulletType->getValue(bulletType);
      bulletOwnColor = _textBulletOwnColor->getValue();
    } catch (...) {
    }
    for (int i = 0; i < kLayoutCount; ++i) {
      OFX::Param* p = _layoutParams[i];
      if (!p) continue;
      const char* name = kLayout[i].name;
      // In a macro every tab is shown at once: the macro's pages sort them.
      bool hidden = !macro && kLayout[i].section != _section;
      if (!hidden) {
        if (std::strcmp(name, "clearOverrides") == 0) hidden = noOverrides;
        else if (std::strcmp(name, "revealEnd") == 0) hidden = oneElement;
        // A spring's bounce, only while that stage's easing is Spring
        else if (std::strcmp(name, "springBounce") == 0) hidden = !springIn;
        else if (std::strcmp(name, "outSpringBounce") == 0) hidden = !springOut;
        else if (std::strcmp(name, "bridgeRadius") == 0) hidden = !_showLegacyPad;
        // Bullets: off, only their switch; then only what the chosen bullet uses.
        else if (std::strncmp(name, "textBullet", 10) == 0 && std::strcmp(name, "textBulletGroup") != 0 &&
                 !bulletsOn)
          hidden = true;
        else if (std::strcmp(name, "textBulletText") == 0)
          hidden = bulletType != int(rta::BulletType::CustomText);
        else if (std::strcmp(name, "textBulletImage") == 0)
          hidden = bulletType != int(rta::BulletType::Image);
        else if (std::strcmp(name, "textBulletStart") == 0)
          hidden = !(bulletType >= int(rta::BulletType::NumberDot) && bulletType <= int(rta::BulletType::CustomText));
        else if (std::strcmp(name, "textBulletColor") == 0) hidden = !bulletOwnColor;
        // Retired: defined so old projects load, never shown.
        else if (std::strcmp(name, "startBlurSamples") == 0 || std::strcmp(name, "minBlobArea") == 0)
          hidden = true;
        // Retired for Viewer Clicks and Selected Characters: the per-mode
        // switches, and the selection as a single run.
        else if (std::strcmp(name, "charPick") == 0 || std::strcmp(name, "charFirst") == 0 ||
                 std::strcmp(name, "charLast") == 0 || std::strcmp(name, "orderPick") == 0 ||
                 std::strcmp(name, "linkMode") == 0 || std::strcmp(name, "sequencePick") == 0)
          hidden = true;
        // Storage, never shown: names behind the font lists, and the styling.
        else if (std::strcmp(name, "textFontName") == 0 || std::strcmp(name, "textStyleName") == 0 ||
                 std::strcmp(name, "textStyles") == 0 || std::strcmp(name, "macroLayout") == 0)
          hidden = true;
        // With the Text tab off, its switch is all there is to see on it.
        else if (!macro && kLayout[i].section == kSecText && !textOn &&
                 std::strcmp(name, "textEnable") != 0 && std::strcmp(name, "textMain") != 0)
          hidden = true;
      }
      // Each setIsSecret is a round trip to the host, so only what changed.
      if (_layoutSecret[i] != signed(hidden)) {
        try {
          p->setIsSecret(hidden);
          _layoutSecret[i] = hidden;
        } catch (...) {
        }
      }
    }
  }

  // --- Text tab ------------------------------------------------------------

  // The family the text uses. The stored name wins: it is what the project
  // means, whatever this machine's list of fonts happens to be. Only a project
  // that never picked a font falls back to the list's position.
  std::string textFamily() const {
    std::string name;
    try {
      _textFontName->getValue(name);
    } catch (...) {
    }
    if (!name.empty()) return name;
    int idx = 0;
    try {
      _textFont->getValue(idx);
    } catch (...) {
    }
    return idx >= 0 && size_t(idx) < _families.size() ? _families[size_t(idx)]
                                                       : rta::defaultFontFamily();
  }

  std::string textStyle() const {
    std::string name;
    try {
      _textStyleName->getValue(name);
    } catch (...) {
    }
    if (!name.empty()) return name;
    int idx = 0;
    try {
      _textStyle->getValue(idx);
    } catch (...) {
    }
    return idx >= 0 && size_t(idx) < _styleOptions.size() ? _styleOptions[size_t(idx)]
                                                          : std::string();
  }

  // Points the Style list at a family's own styles, as Text+ does when the
  // font changes.
  void setStyleOptions(const std::string& family) {
    std::vector<std::string> styles = rta::fontStyles(family);
    if (styles.empty()) styles.push_back("Regular");
    if (styles == _styleOptions) return;
    try {
      _textStyle->resetOptions();
      for (const std::string& st : styles) _textStyle->appendOption(st);
      _styleOptions = styles;
    } catch (...) {
    }
  }

  // A font picked from the list: store its name, and keep the style if the new
  // font has one of that name, or take its regular one.
  void fontPicked() {
    int idx = 0;
    _textFont->getValue(idx);
    if (idx < 0 || size_t(idx) >= _families.size()) return;
    const std::string family = _families[size_t(idx)];
    const std::string before = textStyle();
    setStyleOptions(family);
    int pick = 0;
    for (size_t i = 0; i < _styleOptions.size(); ++i)
      if (lowerAscii(_styleOptions[i]) == lowerAscii(before)) pick = int(i);
    _internalEdit = true;
    rta::beginEdit(this, "Choose font");
    _textFontName->setValue(family);
    _textStyle->setValue(pick);
    _textStyleName->setValue(_styleOptions.empty() ? std::string() : _styleOptions[size_t(pick)]);
    rta::endEdit(this);
    _internalEdit = false;
  }

  void stylePicked() {
    int idx = 0;
    _textStyle->getValue(idx);
    if (idx < 0 || size_t(idx) >= _styleOptions.size()) return;
    rta::beginEdit(this, "Choose style");
    _textStyleName->setValue(_styleOptions[size_t(idx)]);
    rta::endEdit(this);
  }

  static std::string lowerAscii(std::string s) {
    for (char& c : s) c = char(std::tolower(static_cast<unsigned char>(c)));
    return s;
  }

  rta::TextSettings readTextSettings(double t) const {
    rta::TextSettings s;
    _textString->getValueAtTime(t, s.text);
    s.family = textFamily();
    s.style = textStyle();
    s.size = float(_textSize->getValueAtTime(t));
    double r = 0, g = 0, b = 0, a = 0;
    _textColor->getValueAtTime(t, r, g, b, a);
    s.color = rta::TextColor{float(r), float(g), float(b), float(a)};
    s.tracking = float(_textTracking->getValueAtTime(t));
    s.lineSpacing = float(_textLineSpacing->getValueAtTime(t));
    s.paragraphSpacing = float(_textParagraphSpacing->getValueAtTime(t));
    double cx = 0.5, cy = 0.5;
    _textCenter->getValueAtTime(t, cx, cy);
    s.centerX = float(cx);
    s.centerY = float(cy);
    s.anchorH = rta::HAlign(choiceAt(_textAnchorH, t, 0, 2));
    s.anchorV = rta::VAnchor(choiceAt(_textAnchorV, t, 0, 2));
    s.justify = rta::HAlign(choiceAt(_textJustify, t, 0, 2));
    s.wrapWidth = float(_textWrap->getValueAtTime(t));
    s.bullets = _textBullets->getValueAtTime(t);
    if (s.bullets) {
      s.bulletType = rta::BulletType(choiceAt(_textBulletType, t, 0, rta::kBulletTypeCount - 1));
      _textBulletText->getValueAtTime(t, s.bulletCustom);
      _textBulletImage->getValueAtTime(t, s.bulletImage);
      s.bulletStart = _textBulletStart->getValueAtTime(t);
      s.bulletSize = float(_textBulletSize->getValueAtTime(t));
      s.bulletOwnColor = _textBulletOwnColor->getValueAtTime(t);
      _textBulletColor->getValueAtTime(t, r, g, b, a);
      s.bulletColor = rta::TextColor{float(r), float(g), float(b), float(a)};
      s.bulletGap = float(_textBulletGap->getValueAtTime(t));
      s.bulletIndent = float(_textBulletIndent->getValueAtTime(t));
      double bx = 0, by = 0;
      _textBulletOffset->getValueAtTime(t, bx, by);
      s.bulletOffsetX = float(bx);
      s.bulletOffsetY = float(by);
      s.bulletSkipFirst = _textBulletSkipFirst->getValueAtTime(t);
    }
    s.outline = _textOutline->getValueAtTime(t);
    _textOutlineColor->getValueAtTime(t, r, g, b, a);
    s.outlineColor = rta::TextColor{float(r), float(g), float(b), float(a)};
    s.outlineWidth = float(_textOutlineWidth->getValueAtTime(t));
    s.shadow = _textShadow->getValueAtTime(t);
    _textShadowColor->getValueAtTime(t, r, g, b, a);
    s.shadowColor = rta::TextColor{float(r), float(g), float(b), float(a)};
    double sx = 0, sy = 0;
    _textShadowOffset->getValueAtTime(t, sx, sy);
    s.shadowX = float(sx);
    s.shadowY = float(sy);
    s.shadowSoftness = float(_textShadowSoftness->getValueAtTime(t));
    s.background = _textBackground->getValueAtTime(t);
    _textBackgroundColor->getValueAtTime(t, r, g, b, a);
    s.backgroundColor = rta::TextColor{float(r), float(g), float(b), float(a)};
    s.backgroundPadding = float(_textBackgroundPadding->getValueAtTime(t));
    s.backgroundRadius = float(_textBackgroundRadius->getValueAtTime(t));
    s.backgroundPerLine = choiceAt(_textBackgroundShape, t, 0, 1) == 0;
    std::string enc;
    _textStyles->getValueAtTime(t, enc);
    s.styles = rta::decodeStyles(enc, rta::decodeUtf8(s.text).size());
    return s;
  }

  // ---- character styling
  //
  // Text+'s model: the selection is a run of characters, the controls show its
  // styling, and changing a control changes it for the selection only. What is
  // stored is per character, against positions in the text, so it follows the
  // text through edits (textEdited) and does not depend on the layout.

  // The selected characters' positions in the text, with the spaces inside a
  // run of consecutive ones (selectionTextPositions). Empty if nothing is
  // selected.
  std::vector<int> selectionPositions(std::string* text) const {
    std::string t, sel;
    _textString->getValue(t);
    _charSelection->getValue(sel);
    if (text) *text = t;
    return rta::selectionTextPositions(t, rta::parseCharSelection(sel));
  }

  std::vector<rta::CharStyle> currentStyles(const std::string& text) const {
    std::string enc;
    _textStyles->getValue(enc);
    return rta::decodeStyles(enc, rta::decodeUtf8(text).size());
  }

  void writeStyles(const std::vector<rta::CharStyle>& st, const char* what) {
    const std::string enc = rta::encodeStyles(st);
    std::string before;
    _textStyles->getValue(before);
    if (enc == before) return;
    rta::beginEdit(this, what);
    _textStyles->setValue(enc);
    rta::endEdit(this);
  }

  // One styling control changed with characters selected: that attribute, and
  // only that one, for those characters.
  void applyCharControl(const std::string& name) {
    std::string text;
    const std::vector<int> pos = selectionPositions(&text);
    if (pos.empty()) return;
    std::vector<rta::CharStyle> st = currentStyles(text);
    using CS = rta::CharStyle;
    for (int i : pos) {
      if (i < 0 || size_t(i) >= st.size()) continue;
      CS& c = st[size_t(i)];
      if (name == "charFont") {
        int idx = 0;
        _charFont->getValue(idx);
        if (idx <= 0 || size_t(idx - 1) >= _families.size()) {
          c.set &= ~uint32_t(CS::kFamily);
        } else {
          c.set |= CS::kFamily;
          c.family = _families[size_t(idx - 1)];
        }
      } else if (name == "charStyle") {
        std::string v;
        _charStyle->getValue(v);
        if (v.empty()) {
          c.set &= ~uint32_t(CS::kStyle);
        } else {
          c.set |= CS::kStyle;
          c.style = v;
        }
      } else if (name == "charSize") {
        c.set |= CS::kSize;
        c.size = float(_charSize->getValue());
      } else if (name == "charColor") {
        double r = 1, g = 1, b = 1, a = 1;
        _charColor->getValue(r, g, b, a);
        c.set |= CS::kColor;
        c.color = rta::TextColor{float(r), float(g), float(b), float(a)};
      } else if (name == "charTracking") {
        c.set |= CS::kTracking;
        c.tracking = float(_charTracking->getValue());
      } else if (name == "charBaseline") {
        c.set |= CS::kBaseline;
        c.baseline = float(_charBaseline->getValue());
      }
    }
    writeStyles(st, "Style characters");
  }

  void clearSelectedStyling() {
    std::string text;
    const std::vector<int> pos = selectionPositions(&text);
    if (pos.empty()) return;
    std::vector<rta::CharStyle> st = currentStyles(text);
    for (int i : pos)
      if (i >= 0 && size_t(i) < st.size()) st[size_t(i)] = rta::CharStyle();
    writeStyles(st, "Clear character styling");
    syncCharUI();
  }

  // Shows the selection's styling in the controls -- its first character's,
  // and the text's own wherever that character changes nothing. These writes
  // must not be taken for edits to apply, which _syncingCharUI (and the change
  // reason) make sure of.
  void syncCharUI() {
    rta::CharStyle c;
    std::string text;
    const std::vector<int> pos = selectionPositions(&text);
    if (!pos.empty()) {
      const std::vector<rta::CharStyle> st = currentStyles(text);
      if (pos[0] >= 0 && size_t(pos[0]) < st.size()) c = st[size_t(pos[0])];
    }
    using CS = rta::CharStyle;
    int fontIdx = 0;
    if (c.set & CS::kFamily)
      for (size_t i = 0; i < _families.size(); ++i)
        if (_families[i] == c.family) fontIdx = int(i) + 1;
    double r = 1, g = 1, b = 1, a = 1;
    if (c.set & CS::kColor) {
      r = c.color.r;
      g = c.color.g;
      b = c.color.b;
      a = c.color.a;
    } else {
      _textColor->getValue(r, g, b, a);
    }
    _syncingCharUI = true;
    rta::beginEdit(this, "Show selection styling");
    try {
      int curFont = 0;
      _charFont->getValue(curFont);
      if (curFont != fontIdx) _charFont->setValue(fontIdx);
      std::string curStyle;
      _charStyle->getValue(curStyle);
      const std::string style = (c.set & CS::kStyle) ? c.style : std::string();
      if (curStyle != style) _charStyle->setValue(style);
      const double size = (c.set & CS::kSize) ? c.size : 1.0;
      if (_charSize->getValue() != size) _charSize->setValue(size);
      double cr = 0, cg = 0, cb = 0, ca = 0;
      _charColor->getValue(cr, cg, cb, ca);
      if (cr != r || cg != g || cb != b || ca != a) _charColor->setValue(r, g, b, a);
      const double tr = (c.set & CS::kTracking) ? c.tracking : 0.0;
      if (_charTracking->getValue() != tr) _charTracking->setValue(tr);
      const double bl = (c.set & CS::kBaseline) ? c.baseline : 0.0;
      if (_charBaseline->getValue() != bl) _charBaseline->setValue(bl);
    } catch (...) {
    }
    rta::endEdit(this);
    _syncingCharUI = false;
  }

  void setSelection(const std::vector<int>& chars, const char* what) {
    const std::string v = rta::formatCharSelection(chars);
    std::string cur;
    _charSelection->getValue(cur);
    if (cur != v) {
      rta::beginEdit(this, what);
      _charSelection->setValue(v);
      rta::endEdit(this);
    }
    syncCharUI();
  }

  // The text was edited: move the styling with the characters it belongs to.
  void textEdited() {
    std::string now;
    _textString->getValue(now);
    if (now == _lastText) return;
    // Keyed text (a counter) changes on its own from frame to frame: that is
    // not an edit, and re-mapping the styling to every value would scramble it.
    if (_textString->getNumKeys() > 0) {
      _lastText = now;
      return;
    }
    std::string enc;
    _textStyles->getValue(enc);
    if (!enc.empty()) {
      const std::vector<rta::CharStyle> st =
          rta::decodeStyles(enc, rta::decodeUtf8(_lastText).size());
      writeStyles(rta::remapStyles(_lastText, now, st), "Keep styling with the text");
    }
    _lastText = now;
  }

  // --- presets -------------------------------------------------------------
  //
  // Driven entirely by the registry, so every parameter is covered including
  // ones added later, and there is no second list to forget to update.

  bool captureParam(const rta::ParamEntry& e, rta::PresetValue* v) const {
    try {
      v->kind = e.kind;
      switch (e.kind) {
        case rta::kPKDouble:
          v->n[0] = fetchDoubleParam(e.name)->getValue();
          v->count = 1;
          return true;
        case rta::kPKInt:
          v->n[0] = double(fetchIntParam(e.name)->getValue());
          v->count = 1;
          return true;
        case rta::kPKChoice: {
          int c = 0;
          fetchChoiceParam(e.name)->getValue(c);
          v->n[0] = double(c);
          v->count = 1;
          return true;
        }
        case rta::kPKBool:
          v->b = fetchBooleanParam(e.name)->getValue();
          return true;
        case rta::kPKRGBA: {
          double r = 0, g = 0, b = 0, a = 0;
          fetchRGBAParam(e.name)->getValue(r, g, b, a);
          v->n[0] = r; v->n[1] = g; v->n[2] = b; v->n[3] = a;
          v->count = 4;
          return true;
        }
        case rta::kPKString:
          fetchStringParam(e.name)->getValue(v->s);
          return true;
        default:
          return false;
      }
    } catch (...) {
      return false;  // a parameter this build no longer has
    }
  }

  void applyParam(const rta::ParamEntry& e, const rta::PresetValue& v) {
    if (v.kind != e.kind) return;  // type changed between builds: leave the default
    try {
      switch (e.kind) {
        case rta::kPKDouble: fetchDoubleParam(e.name)->setValue(v.n[0]); break;
        case rta::kPKInt: fetchIntParam(e.name)->setValue(int(v.n[0])); break;
        case rta::kPKChoice: fetchChoiceParam(e.name)->setValue(int(v.n[0])); break;
        case rta::kPKBool: fetchBooleanParam(e.name)->setValue(v.b); break;
        case rta::kPKRGBA:
          if (v.count == 4) fetchRGBAParam(e.name)->setValue(v.n[0], v.n[1], v.n[2], v.n[3]);
          break;
        case rta::kPKString: fetchStringParam(e.name)->setValue(v.s); break;
        default: break;
      }
    } catch (...) {
    }
  }

  void savePreset() {
    rta::PresetFile file;
    file.name = rta::stemOf("");
    for (const rta::ParamEntry& e : rta::paramRegistry()) {
      rta::PresetValue v;
      if (captureParam(e, &v)) file.params[e.name] = v;
    }

    const std::string path = rta::askSavePath("preset");
    if (path.empty()) return;  // cancelled, which is not a failure
    file.name = rta::stemOf(path);
    rta::writeFile(path, rta::writePreset(file));
  }

  void loadPreset() {
    const std::string path = rta::askOpenPath();
    if (path.empty()) return;

    std::string text;
    if (!rta::readFile(path, &text)) return;

    rta::PresetFile file;
    // Strict: a malformed file changes nothing. Half a preset applied is worse
    // than none, because the half that landed is invisible.
    if (!rta::readPreset(text, &file)) return;

    // One edit block for the whole preset, so it is a single undo step and the
    // per-parameter reactions do not fire once per value.
    _applyingPreset = true;
    rta::beginEdit(this, "Load preset");
    for (const rta::ParamEntry& e : rta::paramRegistry()) {
      const auto it = file.params.find(e.name);
      // A parameter absent from the file keeps its current value rather than
      // being reset, so an older preset does not silently clear newer controls.
      if (it != file.params.end()) applyParam(e, it->second);
    }
    rta::endEdit(this);
    _applyingPreset = false;
    // The preset brought its own text and styling together; nothing to move.
    try {
      _textString->getValue(_lastText);
      setStyleOptions(textFamily());
    } catch (...) {
    }
    syncVisibility();
  }

  // The box the settled text fills (fill, outline, shadow, background box;
  // no animation), as fractions of the frame from its top left:
  // "<tick> x1 y1 x2 y2", or "<tick>" alone when nothing is drawn. Asked for
  // by the layout panel in Fusion, where a node cannot be rendered alone to
  // find it; tick is the layoutMeasure value that asked, so the panel knows
  // the answer is fresh.
  void measureLayout(double t) {
    if (!_layoutBox || !_layoutMeasure) return;
    const std::string tick = std::to_string(_layoutMeasure->getValue());
    std::string box;
    try {
    if (_textEnable->getValueAtTime(t)) {
      // The frame: the size it was last rendered at, else the project's.
      // (A clip's region of definition cannot be asked for here, outside a
      // render: Fusion fails the call.)
      int w = _lastFrameW.load(), h = _lastFrameH.load();
      if (w <= 0 || h <= 0) {
        const OfxPointD ps = getProjectSize();
        w = int(std::lround(ps.x));
        h = int(std::lround(ps.y));
      }
      if (w > 0 && h > 0) {
        const rta::TextSettings ts = readTextSettings(t);
        std::shared_ptr<const rta::TextRaster> r;
        {
          std::lock_guard<std::mutex> lock(_cache.mutex);
          const uint64_t want = rta::textRasterKey(ts, w, h);
          if (!_cache.textRaster || _cache.textRaster->key != want) _cache.textRaster = rta::renderText(ts, w, h);
          r = _cache.textRaster;
        }
        int x1 = r->width, y1 = r->height, x2 = -1, y2 = -1;
        const bool under = !r->under.empty();
        for (int y = 0; y < r->height; ++y) {
          const size_t row = size_t(y) * size_t(r->width) * 4;
          for (int x = 0; x < r->width; ++x) {
            const size_t i = row + size_t(x) * 4 + 3;
            if (r->glyphs[i] > 0.004f || (under && r->under[i] > 0.004f)) {
              x1 = std::min(x1, x);
              x2 = std::max(x2, x);
              y1 = std::min(y1, y);
              y2 = std::max(y2, y);
            }
          }
        }
        if (x2 >= 0) {
          char buf[96];
          std::snprintf(buf, sizeof buf, " %.5f %.5f %.5f %.5f", double(x1) / r->width, double(y1) / r->height,
                        double(x2 + 1) / r->width, double(y2 + 1) / r->height);
          box = buf;
        }
      } else {
        box = " ! no frame size";
      }
    }
    } catch (const std::exception& e) {
      box = std::string(" ! ") + e.what();
    } catch (...) {
      box = " ! failed";
    }
    _layoutBox->setValue(tick + box);
  }

  void changedParam(const OFX::InstanceChangedArgs& args, const std::string& name) override {
    if (name == "layoutMeasure") {
      measureLayout(args.time);
      return;
    }
    if (name == "layoutBox" || name == "layerStart" || name == "layerLength") return;
    // Tabs. Picking on one row clears the other, which calls back here at once
    // for that row with an empty value; GetTabRow says -1 for it and nothing
    // happens. The fallback Choice is one control and needs none of that.
    if (name == kParamTabsMain || name == kParamTabsMore) {
      int section = -1;
      if (!rta::TabRowIsButtons(this, kParamTabsMain)) {
        section = rta::GetTabRow(this, kParamTabsMain, kTabsAll);
      } else if (name == kParamTabsMain) {
        section = rta::GetTabRow(this, kParamTabsMain, kTabsMain);
        if (section >= 0) rta::ClearTabRow(this, kParamTabsMore);
      } else {
        const int i = rta::GetTabRow(this, kParamTabsMore, kTabsMore);
        if (i >= 0) {
          section = kSecFirstMore + i;
          rta::ClearTabRow(this, kParamTabsMain);
        }
      }
      if (section >= 0 && section != _section) {
        _section = section;
        syncVisibility();
      }
      return;
    }

    // While a preset is landing, the per-parameter reactions would fire once per
    // value and fight the values still being written.
    if (_applyingPreset) return;

    // ---- Text tab
    if (name == "textEnable" || name == "macroLayout") {
      syncVisibility();
      return;
    }
    if (name == "textFont") {
      if (!_internalEdit) fontPicked();
      return;
    }
    if (name == "textStyle") {
      if (!_internalEdit) stylePicked();
      return;
    }
    if (name == "textString") {
      textEdited();
      return;
    }
    if (name == "charSelection") {
      if (!_syncingCharUI) syncCharUI();
      return;
    }
    if (name == "charSelectAll") {
      std::string t;
      _textString->getValue(t);
      std::vector<int> all(rta::visibleToTextIndex(t).size());
      for (size_t i = 0; i < all.size(); ++i) all[i] = int(i);
      setSelection(all, "Select all characters");
      return;
    }
    if (name == "charSelectNone") {
      setSelection({}, "Select no characters");
      return;
    }
    if (name == "charClear") {
      clearSelectedStyling();
      return;
    }
    if (name == "charClearAll") {
      rta::beginEdit(this, "Clear all character styling");
      _textStyles->setValue("");
      rta::endEdit(this);
      syncCharUI();
      return;
    }
    if (name == "charFont" || name == "charStyle" || name == "charSize" || name == "charColor" ||
        name == "charTracking" || name == "charBaseline") {
      // Only the user's own change applies: the selection's values being shown
      // in these controls (syncCharUI) arrives here too.
      if (!_syncingCharUI && args.reason != OFX::eChangePluginEdit) applyCharControl(name);
      return;
    }

    if (name == "savePreset") {
      savePreset();
      return;
    }
    if (name == "loadPreset") {
      loadPreset();
      return;
    }

    // The two sample sliders used to be one value shown twice, because both
    // blurs were drawn from the same taps. Start Blur no longer samples, so
    // there is nothing left to keep in step.

    // The playhead buttons write the timing parameters directly -- Start
    // (frames) and End Offset -- which is what those parameters mean anyway.
    // args.time is the playhead in whatever units this host uses, and
    // originAt() is the same conversion render applies, so the frame written
    // is the frame the renderer will read back. Edit blocks because Fusion
    // ignores plugin-initiated writes without them.
    if (name == "setStartToPlayhead") {
      rta::beginEdit(this, "Set Start to Playhead");
      _startTime->setValue(args.time - originAt(args.time));
      rta::endEdit(this);
      return;
    }
    if (name == "setOutEndToPlayhead") {
      // Out Offset counts back from the end of the clip, so the playhead has
      // to be measured from that end -- which needs the clip length. Negative
      // is allowed, as the parameter itself allows it: a playhead past the end
      // is faithfully a negative offset.
      const double origin = originAt(args.time);
      double length = 0.0;
      if (!clipLengthAt(origin, args.time, &length)) return;  // no end to measure from
      rta::beginEdit(this, "Set End to Playhead");
      _outOffset->setValue(length - (args.time - origin));
      rta::endEdit(this);
      return;
    }

    if (name == "singleElement") {
      syncVisibility();
      return;
    }
    // Picking Spring shows its Bounce. No return: nothing else here reacts to it.
    if (name == "easing" || name == "outEasing") syncVisibility();
    // The bullet's own controls follow its switch, its type and Own Color.
    if (name == "textBullets" || name == "textBulletType" || name == "textBulletOwnColor") syncVisibility();
    if (name == rta::kParamClickMode) {
      // Picking an order that nothing reads would look broken, so the Order
      // mode switches Order to Manual with it; Order and Link work on the
      // units Show Detection draws, so they switch that on.
      const rta::ClickMode m = rta::readClickMode(this);
      if (m == rta::kClickOrder || m == rta::kClickLink) {
        rta::beginEdit(this, m == rta::kClickOrder ? "Set order by clicking" : "Link by clicking");
        if (m == rta::kClickOrder) {
          int o = 0;
          _order->getValue(o);
          if (o != int(rta::Order::Manual)) _order->setValue(int(rta::Order::Manual));
        }
        if (!_showDiagnostics->getValue()) _showDiagnostics->setValue(true);
        rta::endEdit(this);
      }
      redrawOverlays();
      return;
    }

    if (name == "clearOverrides") {
      rta::beginEdit(this, "Clear overrides");
      _mergeAt->setValue("");
      _splitBefore->setValue("");
      rta::endEdit(this);
      syncVisibility();
      return;
    }

    // Merge At and Split Before must never hold the same character.
    //
    // The two are opposite requests, so a character in both says nothing and the
    // automatic decision stands. The renderer already treats it that way, but
    // leaving the numbers in the fields shows an override that is not in force
    // and cannot be reasoned about -- so the pair is struck from BOTH lists as
    // soon as it appears, and what is on screen is exactly what is applied.
    if (!_cleaningLists && (name == "mergeAt" || name == "splitBefore")) {
      _cleaningLists = true;
      std::string ms, ss;
      _mergeAt->getValueAtTime(args.time, ms);
      _splitBefore->getValueAtTime(args.time, ss);

      std::vector<int> m = parseIndexList(ms), sp = parseIndexList(ss);
      std::vector<int> keepM, keepS;
      for (int v : m)
        if (std::find(sp.begin(), sp.end(), v) == sp.end()) keepM.push_back(v);
      for (int v : sp)
        if (std::find(m.begin(), m.end(), v) == m.end()) keepS.push_back(v);

      if (keepM.size() != m.size() || keepS.size() != sp.size()) {
        rta::beginEdit(this, "Cancel opposing overrides");
        _mergeAt->setValue(formatIndexList(keepM));
        _splitBefore->setValue(formatIndexList(keepS));
        rta::endEdit(this);
      }
      _cleaningLists = false;
      syncVisibility();
      return;
    }

    // Ticking Auto Italic copies the measured angle into the manual control, so
    // the number is visible instead of living only inside the analysis -- and so
    // that unticking it later leaves a sensible angle to refine by hand rather
    // than snapping back to zero.
    //
    // This happens HERE, on the user's click, and never from render. Changing a
    // parameter during render is not allowed by OFX, and a render-time write is
    // exactly what pinned a stale value into a project once already.
    if (name == "autoSlant" && _autoSlant->getValueAtTime(args.time)) {
      const rta::AnalysisState a = rta::analysisState(this);
      if (a.haveSlant) {
        rta::beginEdit(this, "Detected italic slant");
        _italicSlant->setValue(a.slantDegrees);
        rta::endEdit(this);
      }
      return;
    }

    // Nothing to capture. The clip boundary is already frame 0, so there is no
    // anchor to set -- and the buttons that used to write one are what pinned a
    // -10 into the clip and shifted every animation by the length of the head
    // extension. The controls are gone from the UI; the parameters remain
    // defined so existing projects still load, and are ignored.
  }

  // Warn when the host's clip bounds say the timing cannot be trusted.
  //
  // A negative t1 means the clip reaches back before its source start -- head
  // handle on a Fusion clip, which is the case where Resolve's render time
  // follows the composition rather than the trimmed clip and the reveal ends up
  // offset. A PNG or a plain still never reports this, and those work
  // correctly, so the sign of t1 separates the two cleanly.
  //
  // Written to the LABEL, not the value: Resolve draws only the label of a
  // string parameter, so a message left in the value would be invisible.
  void updateHostWarning() {
    double t1 = 0.0, t2 = 0.0;
    bool ok = true;
    try {
      timeLineGetBounds(t1, t2);
    } catch (...) {
      ok = false;
    }
    // Short. Resolve truncates a parameter label to roughly the left half of
    // the row -- the rest of the width goes to the value field -- so a sentence
    // here just renders as "(!) Source ...usion comp.". The explanation lives
    // in the tooltip, which has room.
    // Clip-too-short wins: it is the one the user can act on directly.
    const char* text = "Timing OK";
    if (!_fitOk.load(std::memory_order_relaxed))
      text = "(!) Clip too short";
    else if (ok && t1 < 0.0)
      text = "(!) Source offset";

    try {
      _hostWarning->setLabel(text);
      // The field itself is meaningless; greying it out stops it reading as
      // something to type into.
      _hostWarning->setEnabled(false);
    } catch (...) {
    }
  }

  void changedClip(const OFX::InstanceChangedArgs&, const std::string&) override {
    updateHostWarning();
  }

  void getClipPreferences(OFX::ClipPreferencesSetter& prefs) override {
    // Clip prefs are recomputed when the clip or its trim changes, which is
    // exactly when this needs re-checking.
    updateHostWarning();
    // Declare that the output changes over time even though no parameter is
    // animated.
    //
    // The animation is internal: driven by the render time, not by host
    // keyframes. Without this a host is entirely within its rights to render
    // one frame and reuse it for the whole clip, because as far as it can tell
    // nothing about the effect varies. Fusion does exactly that -- playback
    // shows a frozen image while the controls still update it live -- whereas
    // Resolve's Edit page happens to re-render regardless.
    prefs.setOutputFrameVarying(true);
  }

 private:
  OFX::Clip* _dstClip = nullptr;
  OFX::Clip* _srcClip = nullptr;
  OFX::Clip* _maskClip = nullptr;  // General context (Fusion) only

  OFX::ChoiceParam *_groupMode, *_animation, *_easing, *_order, *_lineOrder, *_distanceUnits;
  OFX::IntParam *_randomSeed, *_minBlobArea, *_bridgeRadius, *_blurSamples;
  OFX::IntParam* _startBlurSamples;
  bool _cleaningLists = false;
  bool _applyingPreset = false;
  OFX::DoubleParam *_startTime, *_duration, *_stagger, *_slideDistance, *_slideAngle, *_startScale;
  OFX::DoubleParam *_startRotation, *_startBlur, *_shutterAngle;
  OFX::DoubleParam *_easeX1, *_easeY1, *_easeX2, *_easeY2;
  OFX::DoubleParam *_alphaThreshold, *_wordGapSensitivity, *_italicSlant, *_maxLetterGap;
  OFX::DoubleParam *_charPadding, *_minMarkArea;
  OFX::DoubleParam *_tracking, *_lineSpacing;
  OFX::ChoiceParam *_trackAnchor, *_lineAnchor;
  OFX::BooleanParam* _autoSlant;
  OFX::StringParam *_mergeAt, *_splitBefore, *_referenceText, *_manualOrder, *_linkGroups, *_sequence;
  OFX::IntParam *_revealStart, *_revealEnd;
  OFX::BooleanParam *_singleElement, *_orderPick, *_isolate;
  OFX::PushButtonParam* _clearOverrides;
  OFX::BooleanParam *_showDiagnostics, *_motionBlur, *_adaptiveSamples, *_staggerByLength;
  OFX::BooleanParam *_fadeIn = nullptr, *_outFade = nullptr;
  OFX::DoubleParam* _pixelsPerSample;
  OFX::StringParam* _hostWarning;

  // Inspector tabs (kLayout). _layoutSecret is what this instance last told the
  // host for each control, -1 before the first pass.
  int _section = kSecIn;
  OFX::Param* _layoutParams[kLayoutCount] = {};
  signed char _layoutSecret[kLayoutCount] = {};
  bool _showLegacyPad = false;  // Character Padding (px): only in a project that set it

  // Text tab.
  OFX::BooleanParam *_textEnable = nullptr, *_textOutline = nullptr, *_textShadow = nullptr,
                    *_textBackground = nullptr, *_charPick = nullptr;
  OFX::ChoiceParam *_textBlend = nullptr, *_textFont = nullptr, *_textStyle = nullptr,
                   *_textAnchorH = nullptr, *_textAnchorV = nullptr, *_textJustify = nullptr,
                   *_textBackgroundShape = nullptr, *_charFont = nullptr;
  OFX::StringParam *_textString = nullptr, *_textFontName = nullptr, *_textStyleName = nullptr,
                   *_textStyles = nullptr, *_charStyle = nullptr;
  OFX::DoubleParam *_textSize = nullptr, *_textTracking = nullptr, *_textLineSpacing = nullptr, *_textParagraphSpacing = nullptr,
                   *_textWrap = nullptr, *_textOutlineWidth = nullptr,
                   *_textShadowSoftness = nullptr, *_textBackgroundPadding = nullptr,
                   *_textBackgroundRadius = nullptr, *_charSize = nullptr,
                   *_charTracking = nullptr, *_charBaseline = nullptr;
  OFX::RGBAParam *_textColor = nullptr, *_textOutlineColor = nullptr,
                 *_textShadowColor = nullptr, *_textBackgroundColor = nullptr,
                 *_charColor = nullptr;
  OFX::Double2DParam *_textCenter = nullptr, *_textShadowOffset = nullptr;
  OFX::IntParam *_charFirst = nullptr, *_charLast = nullptr;
  OFX::StringParam* _charSelection = nullptr;
  // Bullets.
  OFX::BooleanParam *_textBullets = nullptr, *_textBulletOwnColor = nullptr, *_textBulletSkipFirst = nullptr;
  OFX::ChoiceParam* _textBulletType = nullptr;
  OFX::StringParam *_textBulletText = nullptr, *_textBulletImage = nullptr;
  OFX::IntParam* _textBulletStart = nullptr;
  OFX::DoubleParam *_textBulletSize = nullptr, *_textBulletGap = nullptr, *_textBulletIndent = nullptr;
  OFX::RGBAParam* _textBulletColor = nullptr;
  OFX::Double2DParam* _textBulletOffset = nullptr;
  std::vector<std::string> _families;      // the Font list, as described
  std::vector<std::string> _styleOptions;  // what the Style list holds right now
  std::string _lastText;                   // the text before an edit, to move styling with it
  bool _syncingCharUI = false;
  bool _internalEdit = false;
  OFX::BooleanParam* _macroLayout = nullptr;  // inside a Fusion macro: show every tab
  // The layout panel's Fusion group: this node's layer, and its measured box.
  OFX::DoubleParam* _layerStart = nullptr;
  OFX::DoubleParam* _layerLength = nullptr;
  OFX::IntParam* _layoutMeasure = nullptr;
  OFX::StringParam* _layoutBox = nullptr;
  std::atomic<int> _lastFrameW{0}, _lastFrameH{0};  // the last text render's frame, for measureLayout

  // Exit stage.
  OFX::BooleanParam *_enableIn, *_enableOut, *_linkOut, *_mirrorOut;
  OFX::DoubleParam *_outOffset, *_clipLengthOverride;
  OFX::ChoiceParam *_outGroupMode, *_outAnimation, *_outEasing, *_outOrder, *_outLineOrder;
  OFX::DoubleParam *_springBounce = nullptr, *_outSpringBounce = nullptr;
  OFX::IntParam* _outRandomSeed;
  OFX::DoubleParam *_outDuration, *_outStagger, *_outSlideDistance, *_outSlideAngle;
  OFX::DoubleParam *_outStartScale, *_outStartRotation, *_outStartBlur;

  AnalysisCache _cache;

  // Lowest render time seen since the clip's reported bounds last changed --
  // i.e. the clip's first frame, which is the only place it can be learned.
  // Reset on a bounds change so re-trimming re-learns it.
  // Set by render, read by the indicator: does every animation fit the clip?
  std::atomic<bool> _fitOk{true};

  std::mutex _seenMutex;
  double _seenT1 = 1e300, _seenT2 = 1e300, _seenEarliest = 1e300;

  // Carried between the two halves of the diagnostic block only.
};

void TextAnimatorPlugin::render(const OFX::RenderArguments& args) {
  // FIRST STATEMENT, deliberately. The auto origin is the lowest frame the host
  // has asked for, and every one of the early returns below -- an unfetchable
  // image, an unsupported depth, a failed CUDA call, an empty segmentation --
  // would otherwise hide that frame from the running minimum. Miss the clip's
  // first frames that way and the origin stays at whatever it learned earlier,
  // which lands the animation at the clip's *previous* start.
  observeRenderTime(args.time);


  std::unique_ptr<OFX::Image> dst(_dstClip->fetchImage(args.time));
  if (!dst.get()) {
    return;
  }

  if (dst->getPixelDepth() != OFX::eBitDepthFloat ||
      dst->getPixelComponents() != OFX::ePixelComponentRGBA) {
    OFX::throwSuiteStatusException(kOfxStatErrUnsupported);
    return;
  }

  std::unique_ptr<OFX::Image> src(
      (_srcClip && _srcClip->isConnected()) ? _srcClip->fetchImage(args.time) : nullptr);

  const OfxRectI dstBounds = dst->getBounds();

  // When Resolve renders on the GPU the pixel pointers are CUDA device memory,
  // so nothing below may dereference them on the host.
  bool useCuda = false;
#if RTA_WITH_CUDA
  useCuda = args.isEnabledCudaRender && rta::cudaAvailable();
#endif
  // On a Mac they are Metal buffers instead, under the same rule.
  bool useMetal = false;
#if RTA_WITH_METAL
  useMetal = args.isEnabledMetalRender && args.pMetalCmdQ != nullptr;
#endif
  (void)useMetal;

  // Clear the whole render window first: anything we don't draw is transparent.
  {
    const rta::ImageView full = makeView(dst.get(), dstBounds);
    if (full.valid()) {
      const rta::RectI w = toLocal(args.renderWindow, dstBounds);
      const rta::RectI clip{std::max(0, w.x1), std::max(0, w.y1), std::min(full.width, w.x2),
                            std::min(full.height, w.y2)};
#if RTA_WITH_CUDA
      if (useCuda) {
        rta::cudaClearWindow(full.data, full.rowStride, full.width, full.height, clip,
                             args.pCudaStream);
      } else
#endif
#if RTA_WITH_METAL
      if (useMetal) {
        rta::metalClearWindow(makeMetalImage(dst.get(), dstBounds), clip, args.pMetalCmdQ);
      } else
#endif
      {
        for (int y = clip.y1; y < clip.y2; ++y) {
          if (clip.width() > 0)
            std::fill(full.at(clip.x1, y), full.at(clip.x1, y) + size_t(clip.width()) * 4, 0.0f);
        }
      }
    }
  }

  // ---------------------------------------------------------------- Text tab
  // On, the plugin draws its own text, and that -- not the input -- is the
  // picture every later step measures and moves. The input is then only needed
  // in Text Over Input, underneath.
  const bool textOn = _textEnable->getValueAtTime(args.time);
  const bool textOver = textOn && choiceAt(_textBlend, args.time, 0, 1) == 1;
  const bool srcUsable = src.get() && src->getPixelDepth() == OFX::eBitDepthFloat &&
                         src->getPixelComponents() == OFX::ePixelComponentRGBA;
  if (!textOn && !srcUsable) {
    return;
  }

  // Work in the region both images actually cover -- or with the Text tab, the
  // whole output, which the text is laid out to fit.
  OfxRectI common = dstBounds;
  if (!textOn) {
    const OfxRectI srcBounds = src->getBounds();
    common = OfxRectI{std::max(srcBounds.x1, dstBounds.x1), std::max(srcBounds.y1, dstBounds.y1),
                      std::min(srcBounds.x2, dstBounds.x2), std::min(srcBounds.y2, dstBounds.y2)};
  }
  if (common.x2 <= common.x1 || common.y2 <= common.y1) {
    return;
  }

  // The drawn text, kept with this instance's analyses and under the same
  // budget (retainAnalysis), and drawn again only when a setting changes.
  std::shared_ptr<const rta::TextRaster> textRaster;
  if (textOn) {
    const int tw = common.x2 - common.x1, th = common.y2 - common.y1;
    _lastFrameW = tw;
    _lastFrameH = th;
    const rta::TextSettings ts = readTextSettings(args.time);
    std::lock_guard<std::mutex> lock(_cache.mutex);
    const uint64_t want = rta::textRasterKey(ts, tw, th);
    if (!_cache.textRaster || _cache.textRaster->key != want)
      _cache.textRaster = rta::renderText(ts, tw, th);
    textRaster = _cache.textRaster;
  }

  const rta::ImageView srcView = textOn ? textRaster->glyphView() : makeView(src.get(), common);
  const rta::ImageView dstView = makeView(dst.get(), common);
  if (!srcView.valid() || !dstView.valid()) {
    return;
  }

  // ------------------------------------------------------------ parameters
  rta::DetectParams det;
  det.alphaThreshold = float(_alphaThreshold->getValueAtTime(args.time));
  // minBlobArea is retired -- despeckling is Min Mark Size, relative to letter
  // size. Deliberately not read, so the pixel value an existing project carries
  // cannot keep the old resolution dependence alive.
  det.wordGapSensitivity = float(_wordGapSensitivity->getValueAtTime(args.time));
  det.autoSlant = _autoSlant->getValueAtTime(args.time);
  det.italicSlant = float(_italicSlant->getValueAtTime(args.time));
  {
    std::string m, sp;
    _mergeAt->getValueAtTime(args.time, m);
    _splitBefore->getValueAtTime(args.time, sp);
    det.mergeAt = parseIndexList(m);
    det.splitBefore = parseIndexList(sp);
    _referenceText->getValueAtTime(args.time, det.referenceText);
    std::string lk;
    _linkGroups->getValueAtTime(args.time, lk);
    det.linkGroups = parseLinkGroups(lk);
  }
  det.autoSlant = _autoSlant->getValueAtTime(args.time);
  det.italicSlant = float(_italicSlant->getValueAtTime(args.time));
  det.bridgeRadius = std::max(0, _bridgeRadius->getValueAtTime(args.time));
  det.charPadding = float(std::max(0.0, _charPadding->getValueAtTime(args.time)));
  det.minMarkArea = float(std::max(0.0, _minMarkArea->getValueAtTime(args.time)));
  det.maxLetterGap = float(std::max(0.0, _maxLetterGap->getValueAtTime(args.time)));
  det.mode = rta::GroupMode(choiceAt(_groupMode, args.time, 0, rta::kGroupModeCount - 1));

  // Where the text sits. Deliberately NOT part of DetectParams: it changes the
  // picture, never the measurement, so it must not invalidate the analysis.
  rta::SpacingParams spacing;
  spacing.tracking = float(_tracking->getValueAtTime(args.time));
  spacing.lineSpacing = float(_lineSpacing->getValueAtTime(args.time));
  spacing.trackAnchor = rta::TrackAnchor(choiceAt(_trackAnchor, args.time, 0, 2));
  spacing.lineAnchor = rta::LineAnchor(choiceAt(_lineAnchor, args.time, 0, 2));

  rta::AnimParams anim;
  anim.enableIn = _enableIn->getValueAtTime(args.time);
  anim.enableOut = _enableOut->getValueAtTime(args.time);
  anim.startTime = _startTime->getValueAtTime(args.time);
  anim.outOffset = _outOffset->getValueAtTime(args.time);
  anim.motionBlur = _motionBlur->getValueAtTime(args.time);
  anim.shutterAngle = _shutterAngle->getValueAtTime(args.time);
  anim.blurSamples = _blurSamples->getValueAtTime(args.time);
  anim.adaptiveSamples = _adaptiveSamples->getValueAtTime(args.time);
  anim.pixelsPerSample = _pixelsPerSample->getValueAtTime(args.time);

  rta::StageSettings& in = anim.in;
  in.animation = rta::Animation(choiceAt(_animation, args.time, 0, 1));
  in.fade = _fadeIn->getValueAtTime(args.time);
  in.easing = rta::Easing(choiceAt(_easing, args.time, 0, 5));
  in.bezier.springBounce = float(_springBounce->getValueAtTime(args.time));
  in.bezier.x1 = float(_easeX1->getValueAtTime(args.time));
  in.bezier.y1 = float(_easeY1->getValueAtTime(args.time));
  in.bezier.x2 = float(_easeX2->getValueAtTime(args.time));
  in.bezier.y2 = float(_easeY2->getValueAtTime(args.time));
  in.order = rta::Order(choiceAt(_order, args.time, 0, 4));
  {
    std::string mo;
    _manualOrder->getValueAtTime(args.time, mo);
    in.manualOrder = parseIndexList(mo);
  }
  std::string seqText;
  _sequence->getValueAtTime(args.time, seqText);
  in.lineOrder = rta::LineOrder(choiceAt(_lineOrder, args.time, 0, 1));
  in.randomSeed = _randomSeed->getValueAtTime(args.time);
  in.duration = _duration->getValueAtTime(args.time);
  in.stagger = _stagger->getValueAtTime(args.time);
  in.staggerByLength = _staggerByLength->getValueAtTime(args.time);
  in.slideAngle = _slideAngle->getValueAtTime(args.time);
  in.startScale = _startScale->getValueAtTime(args.time);
  in.startRotation = _startRotation->getValueAtTime(args.time);

  // Slide distance and blur are lengths, so they are converted below once the
  // segmentation is known -- "% of text height" needs the measured glyphs.
  const int distanceUnits = choiceAt(_distanceUnits, args.time, 0, 2);
  const double rawSlideIn = _slideDistance->getValueAtTime(args.time);
  const double rawBlurIn = _startBlur->getValueAtTime(args.time);

  // The exit either copies the entrance -- optionally mirrored -- or stands on
  // its own set of controls.
  const bool linkOut = _linkOut->getValueAtTime(args.time);
  const bool mirrorOut = _mirrorOut->getValueAtTime(args.time);
  rta::GroupMode outMode = det.mode;
  double rawSlideOut = rawSlideIn, rawBlurOut = rawBlurIn;

  if (linkOut) {
    anim.out = rta::mirrorStage(in, mirrorOut);
  } else {
    rta::StageSettings& o = anim.out;
    outMode = rta::GroupMode(choiceAt(_outGroupMode, args.time, 0, rta::kGroupModeCount - 1));
    o.animation = rta::Animation(choiceAt(_outAnimation, args.time, 0, 1));
    o.fade = _outFade->getValueAtTime(args.time);
    o.easing = rta::Easing(choiceAt(_outEasing, args.time, 0, 5));
    o.bezier = in.bezier;  // the curve editor shapes a single custom curve
    o.bezier.springBounce = float(_outSpringBounce->getValueAtTime(args.time));
    o.order = rta::Order(choiceAt(_outOrder, args.time, 0, 4));
    o.manualOrder = in.manualOrder;  // one written sequence serves both stages
    o.lineOrder = rta::LineOrder(choiceAt(_outLineOrder, args.time, 0, 1));
    o.randomSeed = _outRandomSeed->getValueAtTime(args.time);
    o.duration = _outDuration->getValueAtTime(args.time);
    o.stagger = _outStagger->getValueAtTime(args.time);
    o.staggerByLength = in.staggerByLength;  // one switch governs both stages
    o.slideAngle = _outSlideAngle->getValueAtTime(args.time);
    o.startScale = _outStartScale->getValueAtTime(args.time);
    o.startRotation = _outStartRotation->getValueAtTime(args.time);
    rawSlideOut = _outSlideDistance->getValueAtTime(args.time);
    rawBlurOut = _outStartBlur->getValueAtTime(args.time);
  }

  // --------------------------------------------------------------- analysis
  // With a Detection Mask connected, ITS alpha is what gets measured, and
  // Source only supplies the pixels that move. Every unit then comes from the
  // mask's own shapes -- a bar drawn over a word is that word, whatever its
  // letters would have said -- and Source's alpha is never looked at.
  //
  // Each input arrives cropped to its own bounds, so the mask is read over the
  // part of it that overlaps the source region and placed back by the offset.
  // The rest of the mask has no source pixels under it to move.
  std::unique_ptr<OFX::Image> mask(
      (_maskClip && _maskClip->isConnected()) ? _maskClip->fetchImage(args.time) : nullptr);
  // The Text tab knows its characters; a mask has nothing to add there.
  const bool useMask = !textOn && mask.get() && mask->getPixelDepth() == OFX::eBitDepthFloat &&
                       mask->getPixelComponents() == OFX::ePixelComponentRGBA;
  rta::ImageView maskView;
  int maskX = 0, maskY = 0;  // its top-left within srcView, top-down
  if (useMask) {
    const OfxRectI mb = mask->getBounds();
    const OfxRectI overlap{std::max(mb.x1, common.x1), std::max(mb.y1, common.y1),
                           std::min(mb.x2, common.x2), std::min(mb.y2, common.y2)};
    if (overlap.x2 > overlap.x1 && overlap.y2 > overlap.y1) {
      maskView = makeView(mask.get(), overlap);
      maskX = overlap.x1 - common.x1;
      maskY = common.y2 - overlap.y2;
    }
  }
  // The picture detection measures and the fingerprint that says when to
  // measure it again. Source's, unless the mask replaces it.
  const rta::ImageView& measured = useMask ? maskView : srcView;
#if RTA_WITH_METAL
  // The same three regions as Metal buffers. Only read when useMetal.
  rta::MetalImage srcMetal, dstMetal, measuredMetal;
  std::shared_ptr<void> textUpload;  // this frame's copy of the drawn text
  if (useMetal) {
    if (textOn) {
      if (!rta::metalUploadImage(args.pMetalCmdQ, textRaster->glyphs.data(), textRaster->width,
                                 textRaster->height, &srcMetal, &textUpload))
        return;
    } else {
      srcMetal = makeMetalImage(src.get(), common);
    }
    dstMetal = makeMetalImage(dst.get(), common);
    if (!srcMetal.valid() || !dstMetal.valid()) return;
    if (textOn) {
      // Nothing to measure: the text says what it is.
    } else if (!useMask) {
      measuredMetal = srcMetal;
    } else if (maskView.valid()) {
      const OfxRectI mb = mask->getBounds();
      measuredMetal = makeMetalImage(
          mask.get(), OfxRectI{std::max(mb.x1, common.x1), std::max(mb.y1, common.y1),
                               std::min(mb.x2, common.x2), std::min(mb.y2, common.y2)});
    }
  }
  std::unique_ptr<rta::MetalLease> metalLease;
  if (useMetal) {
    metalLease.reset(new rta::MetalLease(args.pMetalCmdQ));
    if (!metalLease->valid()) return;
  }
#endif

#if RTA_WITH_CUDA
  // Device scratch for this render only -- the hash accumulator now, the blur
  // tiles later -- borrowed from the shared store and handed back on return.
  std::unique_ptr<rta::ScratchLease> lease;
  if (useCuda) {
    lease.reset(new rta::ScratchLease(args.pCudaStream));
    if (!lease->get()) return;
  }
#endif

  // Text tab: what goes UNDER the animated text -- its background, which never
  // moves, and in Text Over Input the clip itself. Run after the composite, or
  // on its own when there is no text to animate.
  auto textUnderlay = [&]() {
    if (!textOn) return;
    const bool haveUnder = !textRaster->under.empty();
    OfxRectI inB{0, 0, 0, 0};
    if (textOver && srcUsable) {
      const OfxRectI sb = src->getBounds();
      inB = OfxRectI{std::max(sb.x1, common.x1), std::max(sb.y1, common.y1),
                     std::min(sb.x2, common.x2), std::min(sb.y2, common.y2)};
    }
    const bool haveInput = inB.x2 > inB.x1 && inB.y2 > inB.y1;
    if (!haveUnder && !haveInput) return;
    const int inX = inB.x1 - common.x1, inY = common.y2 - inB.y2;  // top-down
    const rta::RectI win = toLocal(args.renderWindow, common);
    const int w = textRaster->width, h = textRaster->height;
#if RTA_WITH_METAL
    if (useMetal) {
      rta::MetalImage under, input;
      std::shared_ptr<void> hold;
      if (haveUnder &&
          !rta::metalUploadImage(args.pMetalCmdQ, textRaster->under.data(), w, h, &under, &hold))
        return;
      if (haveInput) input = makeMetalImage(src.get(), inB);
      rta::metalUnderlay(dstMetal, haveUnder ? &under : nullptr,
                         input.valid() ? &input : nullptr, inX, inY, win, args.pMetalCmdQ);
      return;
    }
#endif
#if RTA_WITH_CUDA
    if (useCuda) {
      const float* under =
          haveUnder ? rta::cudaUploadImage(textRaster->under.data(), w, h, 1, *lease->get(),
                                           args.pCudaStream)
                    : nullptr;
      const rta::ImageView in = haveInput ? makeView(src.get(), inB) : rta::ImageView{};
      rta::cudaUnderlay(dstView.data, dstView.rowStride, dstView.width, dstView.height, under,
                        std::ptrdiff_t(w) * 4, in.data, in.rowStride, inX, inY, in.width,
                        in.height, win, args.pCudaStream);
      return;
    }
#endif
    const rta::ImageView under{const_cast<float*>(textRaster->under.data()), w, h,
                               std::ptrdiff_t(w) * 4};
    const rta::ImageView in = haveInput ? makeView(src.get(), inB) : rta::ImageView{};
    rta::underlay(dstView, haveUnder ? &under : nullptr, in.valid() ? &in : nullptr, inX, inY, win);
  };

  uint64_t hash = 0;
  if (textOn) {
    hash = textRaster->key;  // the settings it was drawn from
  } else if (!measured.valid()) {
    hash = 0;  // a mask that misses the text entirely: nothing to fingerprint
  } else
#if RTA_WITH_CUDA
  if (useCuda) {
    bool ok = false;
    hash = rta::cudaHashAlpha(measured.data, measured.rowStride, measured.width, measured.height,
                              det.alphaThreshold, *lease->get(), args.pCudaStream, &ok);
    if (!ok) {
      return;
    }
  } else
#endif
#if RTA_WITH_METAL
  if (useMetal) {
    bool ok = false;
    hash = rta::metalHashAlpha(measuredMetal, det.alphaThreshold, args.pMetalCmdQ, &ok);
    if (!ok) {
      return;
    }
  } else
#endif
  {
    hash = rta::hashAlpha(measured, det.alphaThreshold);
  }
  if (useMask) {
    // Same shapes in a different place are different units, and switching
    // between mask and source must never reuse the other's analysis.
    for (const uint64_t v : {uint64_t(0x6d61736bu), uint64_t(uint32_t(maskX)),
                             uint64_t(uint32_t(maskY)), uint64_t(uint32_t(srcView.width)),
                             uint64_t(uint32_t(srcView.height))})
      hash = (hash ^ v) * 1099511628211ull;
  }

  std::shared_ptr<const rta::Segmentation> segIn, segOut, segChar;
  size_t cacheBytes = 0;
  {
    std::lock_guard<std::mutex> lock(_cache.mutex);
    if (_cache.hash != hash || _cache.width != srcView.width ||
        _cache.height != srcView.height || !sameBase(_cache.base, det)) {
      _cache.invalidate();
      _cache.hash = hash;
      _cache.width = srcView.width;
      _cache.height = srcView.height;
      _cache.base = det;
    }

    const bool needIn = !_cache.byMode[int(det.mode)];
    const bool needOut = anim.enableOut && !_cache.byMode[int(outMode)];
    // Closing up tracking moves letters WITHIN a word, so the compositor needs
    // characters even when the animation groups by word.
    // Object mode is already one unit per connected region -- the finest there
    // is -- so it needs no second segmentation, and asking for the character one
    // would be worse than useless: its units are numbered against a different
    // glyph assembly, so the two would not agree about which element is which.
    const bool needChar = spacing.needsPerCharacter() && det.mode != rta::GroupMode::Object &&
                          !_cache.byMode[int(rta::GroupMode::Character)];

    if ((needIn || needOut || needChar) && textOn) {
      // Exact: every pixel's character is known, so there is nothing to detect.
      auto build = [&](rta::GroupMode m) {
        rta::DetectParams d = det;
        d.mode = m;
        _cache.byMode[int(m)] =
            std::make_shared<const rta::Segmentation>(rta::segmentText(*textRaster, d));
      };
      if (needIn) build(det.mode);
      if (needOut) build(outMode);
      if (needChar) build(rta::GroupMode::Character);
    } else if (needIn || needOut || needChar) {
      // One readback serves both modes. This is the only full-frame transfer in
      // the plugin, and it happens per title change rather than per frame.
      // With a mask that is the mask's overlap instead -- usually far smaller --
      // and Source is not read back at all.
      std::vector<float> host;
      rta::ImageView hostView = measured;
#if RTA_WITH_CUDA
      if (useCuda && measured.valid()) {
        if (!rta::cudaDownload(host, measured.data, measured.rowStride, measured.width,
                               measured.height)) {
          return;
        }
        const std::ptrdiff_t absStride =
            measured.rowStride < 0 ? -measured.rowStride : measured.rowStride;
        hostView = rta::ImageView{host.data() + absStride * (measured.height - 1), measured.width,
                                  measured.height, -absStride};
      }
#endif
#if RTA_WITH_METAL
      if (useMetal && measured.valid()) {
        if (!rta::metalDownload(host, measuredMetal, args.pMetalCmdQ)) {
          return;
        }
        // The same layout cudaDownload leaves, so the same flip.
        const std::ptrdiff_t absStride = measuredMetal.rowStride < 0 ? -measuredMetal.rowStride
                                                                     : measuredMetal.rowStride;
        hostView = rta::ImageView{host.data() + absStride * (measured.height - 1), measured.width,
                                  measured.height, -absStride};
      }
#endif
      // Labels index Source's pixels, so the mask is measured in Source's frame.
      std::vector<float> placed;
      if (useMask) {
        placed = rta::placeAlpha(hostView, maskX, maskY, srcView.width, srcView.height);
        hostView = rta::ImageView{placed.data(), srcView.width, srcView.height,
                                  std::ptrdiff_t(srcView.width) * 4};
      }
      auto build = [&](rta::GroupMode m) {
        rta::DetectParams d = det;
        d.mode = m;
        _cache.byMode[int(m)] = std::make_shared<const rta::Segmentation>(segment(hostView, d));
      };
      if (needIn) build(det.mode);
      if (needOut) build(outMode);
      if (needChar) build(rta::GroupMode::Character);
    }

    segIn = _cache.byMode[int(det.mode)];
    if (anim.enableOut) segOut = _cache.byMode[int(outMode)];
    if (spacing.needsPerCharacter() && det.mode != rta::GroupMode::Object)
      segChar = _cache.byMode[int(rta::GroupMode::Character)];
    cacheBytes = _cache.bytes();
  }
  // This frame holds its own references now, so a sweep that drops this
  // cache's analyses -- or another's -- cannot pull them out from under it.
  retainAnalysis(&_cache, cacheBytes);
  if (!segIn || segIn->empty()) {
    if (useMask) {
      // An empty Source is self-explanatory; text that vanishes because the
      // mask beside it found nothing is not. Say so, and drop the boxes from
      // the last mask that did find something.
      rta::WarningState w;
      w.maskEmpty = true;
      rta::setWarningState(this, w);
      rta::clearAnalysisState(this);
    }
    // Text with nothing visible in it still has its background, and its clip.
    textUnderlay();
    return;
  }

  // ---------------------------------------------------------------- animate
  // Clip-relative frames. Trimming the clip's head re-anchors the animation to
  // the new first frame instead of stranding it at a fixed timeline position.
  //
  // No frame rate is involved: timing is authored in frames, which is why this
  // never has to ask the host for kOfxImageEffectPropFrameRate -- a property
  // Fusion does not publish, and which threw out of render when asked for.
  // getFrameRange() is likewise avoided: Resolve returns a 1000-minute sentinel
  // from it rather than the clip's extent. See clip_time.h.
  // Where animation frame 0 sits on the host's timeline.
  //
  // Preferred source is the manual anchor, because Resolve reports no usable
  // clip start: getFrameRange is a 1000-minute sentinel, getUnmappedFrameRange
  // is empty, getEffectDuration returns the available-media span, and
  // timeLineGetBounds t1 is the start minus the head handle. Measured on a clip
  // visibly running 1000..1149: t1 came back 967 and duration 184. Only the
  // playhead knows, so the button captures it.
  const double origin = originAt(args.time);
  const double frames = args.time - origin;

  {
    // Log the RAW bounds, not the clamped ones, or the clamp hides the very
    // thing being diagnosed. `earliest` is the lowest render time seen since
    // the bounds last changed: that, not anything the host reports, is the
    // clip's true first frame, and it is what the origin has to match.
    double rawT1 = 0.0, rawT2 = 0.0;
    bool rawOk = true;
    try {
      timeLineGetBounds(rawT1, rawT2);
    } catch (...) {
      rawOk = false;
    }

  }

  // The exit is anchored to the clip's END, so it needs the clip's length.
  // Length is measured from the anchor to that end: t2 is the one bound that
  // held still across trims. The override wins when the host reports nothing
  // usable; without either, the exit is skipped rather than guessed at.
  double clipLength = 0.0;
  const bool haveLength = clipLengthAt(origin, args.time, &clipLength);


  // The entrance and exit are evaluated TOGETHER when they share a grouping, so
  // an exit that begins before the entrance has settled blends with it instead
  // of cutting it off. With different group modes the two segmentations have
  // different groups and there is nothing to combine, so that case still picks
  // one stage per frame.
  const bool combined = anim.enableOut && outMode == det.mode && segOut && !segOut->empty();

  rta::Stage stage = rta::Stage::Settled;
  const rta::Segmentation* useSeg = segIn.get();
  const rta::StageSettings* useSet = &anim.in;
  double stageStart = anim.startTime;
  double rawSlide = rawSlideIn, rawBlur = rawBlurIn;

  // Each stage's span -- first unit starting to last unit settling -- which is
  // what the timeline overlay draws. Both are taken from their own grouping
  // and settings regardless of which stage this frame happens to be in.
  const std::vector<int> seqRank = rta::revealOrder(segIn->groups, segIn->lineCount, anim.in);
  const std::vector<double> seqDelay = rta::revealDelays(segIn->groups, seqRank, anim.in);
  const double inSpan = rta::stageSpan(rta::maxDelay(seqDelay), anim.in);
  double outSpan = 0.0;

  // The sequence: cues that hold the entrance at chosen elements until chosen
  // frames. Resolved to one number per group -- frames to add to its start --
  // and applied below by handing the evaluator a shifted time, so nothing the
  // compositor sees changes shape. No cues, all zeros, and every subtraction
  // below is of exactly 0.0.
  std::vector<rta::SequenceCue> seqDropped;
  const std::vector<rta::SequenceCue> seqCues =
      rta::validSequence(rta::parseSequence(seqText), &seqDropped);
  const std::vector<double> seqShift =
      rta::sequenceShifts(seqRank, seqDelay, anim.in, anim.startTime, seqCues);
  double inStartFrame = anim.startTime, inEndFrame = anim.startTime + inSpan;
  if (!seqCues.empty() && !seqShift.empty()) {
    double first = 1.0e300, last = -1.0e300;
    for (size_t i = 0; i < seqShift.size(); ++i) {
      const double st = anim.startTime + seqDelay[i] * anim.in.stagger + seqShift[i];
      first = std::min(first, st);
      last = std::max(last, st);
    }
    inStartFrame = first;
    inEndFrame = last + anim.in.duration;
  }

  double outSeqStart = 0.0;
  bool outUsable = false;
  if (anim.enableOut && haveLength && segOut && !segOut->empty()) {
    {
      const std::vector<int> rOut = rta::revealOrder(segOut->groups, segOut->lineCount, anim.out);
      outSpan = rta::stageSpan(
          rta::maxDelay(rta::revealDelays(segOut->groups, rOut, anim.out)), anim.out);
      outSeqStart = clipLength - anim.outOffset - outSpan;
    }
    outUsable = true;
  }

  if (!combined) {
    if (outUsable && frames >= outSeqStart) {
      stage = rta::Stage::Out;
      useSeg = segOut.get();
      useSet = &anim.out;
      stageStart = outSeqStart;
      rawSlide = rawSlideOut;
      rawBlur = rawBlurOut;
    }
    if (stage != rta::Stage::Out) stage = anim.enableIn ? rta::Stage::In : rta::Stage::Settled;
  } else {
    stage = anim.enableIn ? rta::Stage::In : rta::Stage::Settled;
  }


  // Lengths are authored as a ratio so the motion looks identical at 1080p and
  // 4K. renderScale only tracks proxy scale, not timeline resolution, so it
  // cannot do this on its own: at a 4K timeline it is still 1.0 while the frame
  // and the text have both doubled.
  double lengthScale = args.renderScale.x;  // Pixels: authored at full res
  if (distanceUnits == 0) {
    lengthScale = srcView.height / 100.0;  // % of frame height
  } else if (distanceUnits == 1) {
    // % of text height: also independent of font size. Median group height is
    // a robust stand-in -- a mean would be dragged around by one tall word.
    std::vector<int> heights;
    heights.reserve(useSeg->groups.size());
    for (const auto& g : useSeg->groups) heights.push_back(g.bbox.height());
    if (!heights.empty()) {
      std::nth_element(heights.begin(), heights.begin() + heights.size() / 2, heights.end());
      lengthScale = std::max(1, heights[heights.size() / 2]) / 100.0;
    }
  }
  rta::StageSettings active = *useSet;
  active.slideDistance = rawSlide * lengthScale;
  active.startBlur = rawBlur * lengthScale;
  // tapCount looks at both stages, so keep them in step with the scaling.
  anim.in.startBlur = rawBlurIn * lengthScale;
  anim.out.startBlur = rawBlurOut * lengthScale;

  const std::vector<int> rank = rta::revealOrder(useSeg->groups, useSeg->lineCount, active);
  const std::vector<double> delayIn = rta::revealDelays(useSeg->groups, rank, active);
  // Cues are written against the entrance's own grouping and order. A frame
  // drawing the exit in a grouping of its own has different units, and a shift
  // indexed by the entrance's would land on the wrong ones.
  const bool seqActive = !seqCues.empty() && useSeg == segIn.get() &&
                         stage != rta::Stage::Out && seqShift.size() == useSeg->groups.size();

  rta::StageSettings outActive = anim.out;
  outActive.slideDistance = rawSlideOut * lengthScale;
  outActive.startBlur = rawBlurOut * lengthScale;
  const bool useCombined = combined && outUsable;
  // Both stages share a grouping, so each group can be asked for both and take
  // whichever is further from settled.
  const std::vector<int> rankOut =
      useCombined ? rta::revealOrder(useSeg->groups, useSeg->lineCount, outActive)
                  : std::vector<int>();
  const std::vector<double> delayOut =
      useCombined ? rta::revealDelays(useSeg->groups, rankOut, outActive) : std::vector<double>();

  // Fills `out` with exactly `n` taps per group, through the same evaluator the
  // real render uses -- the measuring pass must not be a second implementation
  // that can drift from it.
  auto buildTaps = [&](int n, std::vector<rta::GroupTransform>& out) {
    rta::AnimParams q = anim;
    if (n <= 1) {
      // tapCount only answers 1 when nothing asks for supersampling.
      q.motionBlur = false;
      q.in.startBlur = 0.0;
      q.out.startBlur = 0.0;
    } else {
      q.blurSamples = n;
    }
    const int got = rta::tapCount(q);
    out.assign(useSeg->groups.size() * size_t(got), rta::GroupTransform());
    for (size_t i = 0; i < useSeg->groups.size(); ++i) {
      // Moving the clock back by the shift is the same as moving this group's
      // start forward by it. The exit's start goes back by the same amount in
      // the combined case, so the exit stays exactly where it was and only the
      // entrance moves.
      const double sh = seqActive ? seqShift[i] : 0.0;
      if (useCombined)
        rta::transformTapsCombined(delayIn[i], delayOut[i], frames - sh, anim.startTime,
                                   outSeqStart - sh, q, active, outActive,
                                   &out[i * size_t(got)]);
      else
        rta::transformTaps(stage, delayIn[i], frames - sh, stageStart, q, active,
                           &out[i * size_t(got)]);
    }
    return got;
  };

  int taps = rta::tapCount(anim);
  std::vector<rta::GroupTransform> transforms;

  if (taps > 1 && anim.adaptiveSamples) {
    // Two taps land exactly on the shutter's ends, which is all the measurement
    // needs: how far anything travels between them, and how wide the defocus is.
    std::vector<rta::GroupTransform> ends;
    buildTaps(2, ends);
    taps = rta::adaptiveTapCount(useSeg->groups, ends, taps, anim.pixelsPerSample);
    if (taps == 2)
      transforms.swap(ends);  // already have them
    else
      taps = buildTaps(taps, transforms);
  } else {
    taps = buildTaps(taps, transforms);
  }

  // Room check for the indicator, using the group count we just measured.
  {
    const double mdIn = rta::maxDelay(delayIn);
    const double mdOut = useCombined ? rta::maxDelay(delayOut) : mdIn;
    const double seqExtra = seqCues.empty() ? 0.0 : inEndFrame - (anim.startTime + inSpan);
    const rta::FitReport fit =
        rta::checkFit(mdIn, mdOut, anim, clipLength, haveLength, seqExtra);
    _fitOk.store(fit.ok(), std::memory_order_relaxed);

    // Publish for the overlay, which is where these are actually legible.
    double wt1 = 0.0, wt2 = 0.0;
    bool wok = true;
    try {
      timeLineGetBounds(wt1, wt2);
    } catch (...) {
      wok = false;
    }
    rta::WarningState w;
    w.sourceOffset = wok && wt1 < 0.0;
    w.clipTooShort = !fit.ok();
    w.referenceMismatch = useSeg->refStatus == rta::RefStatus::Failed;
    w.referenceMessage = useSeg->refMessage;
    if (!seqDropped.empty()) {
      // Named, not just counted: the user has to find it in a string to fix it.
      w.sequenceMessage = "cue " + rta::formatSequence({seqDropped.front()}) + " ignored" +
                          (seqDropped.size() > 1
                               ? " (and " + std::to_string(seqDropped.size() - 1) + " more)"
                               : std::string()) +
                          " - a later frame must start a later element";
    }
    rta::setWarningState(this, w);

    // Publish what detection measured, so the overlay can show it and ticking
    // Auto Italic can hand it to the manual control.
    rta::AnalysisState a;
    a.slantDegrees = useSeg->slantDegrees;
    a.haveSlant = true;
    a.width = useSeg->width;
    a.height = useSeg->height;
    // With links, the overlay gets the MEMBERS -- each dash of a linked dashed
    // line with its own box -- tagged with the link it is in. Hit-testing a
    // union box would catch whatever sits between the dashes too.
    const std::vector<rta::Group>& shown =
        useSeg->linkMembers.empty() ? useSeg->groups : useSeg->linkMembers;
    // Reveal position of each published unit, so a click in the sequencer can be
    // turned into an element number. Looked up by character index, because with
    // links the units published are the members and each takes its group's place.
    std::vector<int> rankOfChar;
    if (useSeg == segIn.get() && seqRank.size() == useSeg->groups.size()) {
      for (size_t gi = 0; gi < useSeg->groups.size(); ++gi) {
        for (int ci : useSeg->groups[gi].glyphIndices) {
          if (ci < 0) continue;
          if (size_t(ci) >= rankOfChar.size()) rankOfChar.resize(size_t(ci) + 1, -1);
          rankOfChar[size_t(ci)] = seqRank[gi];
        }
      }
    }
    a.units.reserve(shown.size());
    for (const rta::Group& g : shown) {
      rta::DetectedUnit u;
      u.x1 = g.bbox.x1;
      u.y1 = g.bbox.y1;
      u.x2 = g.bbox.x2;
      u.y2 = g.bbox.y2;
      u.sx1 = g.sx1;
      u.sx2 = g.sx2;
      u.glyphIndex = g.glyphIndex;
      u.glyphStarts = g.glyphStarts;
      u.glyphIndices = g.glyphIndices;
      u.linkGroup = g.linkId;
      u.rank = (g.glyphIndex >= 0 && size_t(g.glyphIndex) < rankOfChar.size())
                   ? rankOfChar[size_t(g.glyphIndex)]
                   : -1;
      a.units.push_back(std::move(u));
    }
    // Timing, for the overlay's timeline. Only what the overlay cannot know
    // on its own goes here: the origin render subtracts, the clip length, and
    // the two spans, which depend on the segmentation. Start, End Offset and
    // the playhead it reads live, so the strip keeps moving on frames the host
    // has cached and will never ask render for again.
    a.haveTiming = true;
    a.origin = origin;
    a.clipLength = clipLength;
    a.haveLength = haveLength;
    a.enableOut = anim.enableOut;
    a.outUsable = outUsable;
    a.inSpan = inSpan;
    a.outSpan = outSpan;
    a.sequenced = !seqCues.empty();
    a.inStartFrame = inStartFrame;
    a.inEndFrame = inEndFrame;
    // The Text tab's characters, for selecting them by clicking in the viewer.
    a.textOn = textOn;
    if (textOn) {
      a.textChars.reserve(textRaster->chars.size());
      for (const rta::LaidChar& c : textRaster->chars) {
        if (c.visibleIndex < 0) continue;
        rta::TextCharBox b;
        b.index = c.visibleIndex;
        if (c.box.empty()) {  // drew nothing: its advance and its em, for a target
          b.x1 = int(c.x);
          b.x2 = int(c.x + std::max(1.0f, c.advance));
          b.y1 = int(c.baseline - c.emPx * 0.7f);
          b.y2 = int(c.baseline);
        } else {
          b.x1 = c.box.x1;
          b.y1 = c.box.y1;
          b.x2 = c.box.x2;
          b.y2 = c.box.y2;
        }
        a.textChars.push_back(b);
      }
    }
    rta::setAnalysisState(this, a);
  }

  // --------------------------------------------------------- reveal range
  //
  // Which elements this clip introduces at all. Applied to the finished
  // transforms, after the animation has had its say, because it says what EXISTS
  // here rather than how anything moves -- so it composes with any Order,
  // including a hand-written one.
  {
    const int first = std::max(1, _revealStart->getValueAtTime(args.time));
    const int last = _singleElement->getValueAtTime(args.time)
                         ? first
                         : std::max(0, _revealEnd->getValueAtTime(args.time));
    // `rank` is the entrance order, so the numbers here mean the same thing the
    // reveal does -- including a hand-picked sequence.
    rta::applyRevealRange(rank, first, last, _isolate->getValueAtTime(args.time), taps,
                          &transforms);
  }

  // ------------------------------------------------------------- spacing
  //
  // The units the compositor draws are the animated groups as before, unless
  // tracking has to move letters inside a word -- then they are characters, each
  // still turning about its GROUP's centre so a word cannot burst apart.
  //
  // Leaving the default path on whole groups is not just thrift: a group is
  // sampled as one sprite, so the antialiased edges where its letters meet still
  // blend into each other. Split into characters, each samples only its own
  // pixels and those inner edges change. Worth it when the letters are moving
  // anyway, not worth paying for when nothing asked them to.
  const rta::Segmentation* unitSeg = useSeg;
  const float* pivotData = nullptr;
  std::vector<rta::GroupTransform> unitTaps;
  std::vector<float> pivots;
  std::vector<rta::GroupTransform> spacedTaps;

  if (spacing.any()) {
    if (spacing.needsPerCharacter() && segChar && !segChar->empty()) {
      unitSeg = segChar.get();
    }
    const std::vector<int> unitToGroup = rta::mapUnitsToGroups(*unitSeg, *useSeg);
    const std::vector<float> offsets = rta::spacingOffsets(*unitSeg, spacing);
    rta::applySpacing(*unitSeg, *useSeg, unitToGroup, offsets, transforms, taps, &spacedTaps,
                      &pivots);
    unitTaps.swap(spacedTaps);
    pivotData = pivots.data();
  }
  const std::vector<rta::GroupTransform>& compTaps = spacing.any() ? unitTaps : transforms;

  const rta::RectI window = toLocal(args.renderWindow, common);
  const bool diagnostics = _showDiagnostics->getValueAtTime(args.time);

#if RTA_WITH_CUDA
  if (useCuda) {
    // The device stencil of whichever segmentation this frame draws -- the two
    // stages may group differently, and spacing may swap the whole thing for
    // characters. The store uploads only when that is not what it already holds.
    const std::shared_ptr<const rta::Segmentation>& owning =
        unitSeg == segIn.get() ? segIn : unitSeg == segOut.get() ? segOut : segChar;
    const std::shared_ptr<const rta::CudaSegmentation> devSeg = rta::deviceStencil(this, owning);
    if (!devSeg) {
      return;
    }
    // The Text tab's text is on the host; the kernels read it from the device.
    const float* srcDev = srcView.data;
    if (textOn) {
      srcDev = rta::cudaUploadImage(textRaster->glyphs.data(), textRaster->width,
                                    textRaster->height, 0, *lease->get(), args.pCudaStream);
      if (!srcDev) return;
    }
    if (!rta::cudaCompositeGroups(dstView.data, dstView.rowStride, srcDev, srcView.rowStride,
                                  dstView.width, dstView.height, *devSeg, unitSeg->groups,
                                  compTaps, taps, window, *lease->get(), args.pCudaStream,
                                  pivotData)) {
      return;
    }
    textUnderlay();
    return;
  }
#endif
#if RTA_WITH_METAL
  if (useMetal) {
    // As the CUDA branch: the stencil of whichever segmentation this frame
    // draws, uploaded only when the store does not already hold it.
    const std::shared_ptr<const rta::Segmentation>& owning =
        unitSeg == segIn.get() ? segIn : unitSeg == segOut.get() ? segOut : segChar;
    const std::shared_ptr<const rta::MetalStencil> stencil =
        rta::metalStencil(this, owning, args.pMetalCmdQ);
    if (!stencil) {
      return;
    }
    rta::metalCompositeGroups(dstMetal, srcMetal, *stencil, unitSeg->groups, compTaps, taps,
                              window, *metalLease, args.pMetalCmdQ, pivotData);
    textUnderlay();
    return;
  }
#endif

  rta::compositeGroups(dstView, srcView, *unitSeg, compTaps, taps, window, pivotData);
  textUnderlay();

  // Show Detection deliberately draws NOTHING here. It is a viewer overlay
  // (interact/overlay.cpp), so it can be left on permanently without reaching
  // render cache, Deliver, or a round trip through Fusion.
  (void)diagnostics;
}

// ---------------------------------------------------------------- factory

mDeclarePluginFactory(TextAnimatorFactory, {}, {});

void TextAnimatorFactory::describe(OFX::ImageEffectDescriptor& desc) {
  desc.setLabels(kPluginName, kPluginName, kPluginName);
  desc.setPluginGrouping(kPluginGrouping);
  desc.setPluginDescription(kPluginDescription);

  desc.addSupportedContext(OFX::eContextFilter);
  desc.addSupportedContext(OFX::eContextGeneral);
  desc.addSupportedBitDepth(OFX::eBitDepthFloat);

  desc.setSingleInstance(false);
  desc.setHostFrameThreading(false);
  desc.setSupportsMultiResolution(false);
  // Mandatory: word grouping is a whole-image measurement. Given a tile, the
  // detector would find different words in each tile.
  desc.setSupportsTiles(false);
  desc.setTemporalClipAccess(false);
  desc.setRenderTwiceAlways(false);
  desc.setSupportsMultipleClipDepths(false);
  desc.setRenderThreadSafety(OFX::eRenderInstanceSafe);

#if RTA_WITH_CUDA
  // Without this Resolve pulls every frame back to system memory to run us,
  // which is what stops a CPU plugin from playing back in realtime.
  desc.setSupportsCudaRender(true);
  desc.setSupportsCudaStream(true);
#endif
#if RTA_WITH_METAL
  // The same, on a Mac: frames stay in Metal buffers and are composited there.
  // Only offered where a Metal device exists, so a machine without one still
  // gets the CPU path rather than buffers it cannot use.
  desc.setSupportsMetalRender(rta::metalAvailable());
#endif

  // Plugin-level property, so it belongs in describe() rather than
  // describeInContext() -- the host caches the descriptor and would not
  // necessarily pick it up from the per-context pass.
  rta::registerOverlay(desc);
}

void TextAnimatorFactory::describeInContext(OFX::ImageEffectDescriptor& desc,
                                            OFX::ContextEnum context) {
  OFX::ClipDescriptor* src = desc.defineClip(kOfxImageEffectSimpleSourceClipName);
  src->addSupportedComponent(OFX::ePixelComponentRGBA);
  src->setTemporalClipAccess(false);
  src->setSupportsTiles(false);
  src->setIsMask(false);

  if (context == OFX::eContextGeneral) {
    // Detection reads this input's alpha instead of Source's; the picture still
    // comes from Source. General context only, which is what Fusion uses -- the
    // Edit page has nowhere to connect a second input anyway.
    //
    // Deliberately NOT setIsMask: a host may treat a mask clip as an effect mask
    // and blend the output by it itself, which would cut the moving letters off
    // at the static bars. Optional, so with nothing connected the effect is
    // exactly what it was. RGBA only, like Shatter's map input, so the host
    // converts a single-channel mask and every path here reads alpha the same
    // way.
    OFX::ClipDescriptor* mask = desc.defineClip(kDetectionMaskClip);
    mask->setLabels("Detection Mask", "Mask", "Detection Mask");
    mask->addSupportedComponent(OFX::ePixelComponentRGBA);
    mask->setTemporalClipAccess(false);
    mask->setSupportsTiles(false);
    mask->setIsMask(false);
    mask->setOptional(true);
  }

  OFX::ClipDescriptor* dst = desc.defineClip(kOfxImageEffectOutputClipName);
  dst->addSupportedComponent(OFX::ePixelComponentRGBA);
  dst->setSupportsTiles(false);

  OFX::PageParamDescriptor* page = desc.definePageParam("Controls");
  for (auto& g : gGroupDesc) g = nullptr;  // this describe's groups, not the last one's
  // -------------------------------------- Pinned: above the tabs, on every tab
  {
    // Status line. Resolve draws a string parameter's label rather than its
    // value, so the text lives in the label and is rewritten at runtime.
    OFX::StringParamDescriptor* p = desc.defineStringParam("hostWarning");
    p->setStringType(OFX::eStringTypeLabel);
    p->setLabels("Timing OK", "Timing", "Timing");
    p->setHint(
        "(!) Source offset means this clip reaches back before its source start, "
        "so Resolve's render time follows the source rather than the trimmed "
        "clip and the reveal begins later than the clip's first frame.\n\n"
        "Fusion clips with a trimmed head do this; stills and PNGs do not.\n\n"
        "Fix it either by applying the effect inside the Fusion comp, or by "
        "lowering Start (frames) until the first word appears on the clip's "
        "first frame.");
    p->setDefault("");
    addParamUI(page, p);  // status only: never worth purging the cache for
  }
  {
    OFX::BooleanParamDescriptor* p = desc.defineBooleanParam("showDiagnostics");
    p->setLabels("Show Detection", "Show Detection", "Show Detection");
    p->setHint("Draws a coloured box around each detected unit over the static text.");
    p->setDefault(false);
    addParam(page, p);
  }
  {
    OFX::BooleanParamDescriptor* p = desc.defineBooleanParam("showTimeline");
    p->setLabels("Show Timeline", "Timeline", "Show Timeline");
    p->setHint(
        "Draws the entrance and the exit as two bars on a ruler of the clip, with the "
        "playhead over them, so an overlap between the two is a band you can see rather "
        "than four numbers to subtract. Drag a bar to move it: the In bar moves Start, "
        "the Out bar moves End Offset. Hold Shift for five-frame steps.");
    p->setDefault(false);
    addParamUI(page, p);
  }
  // What a click in the viewer does (click_mode.h). One choice rather than a
  // switch per mode, so two modes never both want the same click; above the
  // tabs, because the mode in force matters whichever tab is showing. In a
  // group of its own: the Edit page draws a button row with no label, and
  // bare, right over the tab bar, it read as a third row of tabs.
  {
    OFX::GroupParamDescriptor* g = desc.defineGroupParam("viewerClicks");
    g->setLabels("Viewer Clicks", "Viewer Clicks", "Viewer Clicks");
    g->setOpen(true);
    page->addChild(*g);
    const char* hint =
        "What a click in the viewer does. Off: nothing, except that with Show Detection on a "
        "drag across units merges them and Alt-click splits one. Select: pick characters to "
        "style -- click one, drag a box around several, Shift to add or take away. Order: "
        "click elements in the order they should reveal. Link: click elements, or drag a box, "
        "to make them one. Sequence: cue the clicked element to start at the playhead. Set "
        "the viewer's on-screen controls to \"Open FX Overlay\" to use them.";
    if (!(rta::HostHasButtonRow() &&
          rta::DefineButtonRow(desc, rta::kParamClickMode, hint, rta::clickModes(), 0,
                               "Viewer Clicks", "viewerClicks"))) {
      OFX::ChoiceParamDescriptor* c = desc.defineChoiceParam(rta::kParamClickMode);
      c->setLabels("Viewer Clicks", "Clicks", "Viewer Clicks");
      c->setHint(hint);
      for (const rta::TabSpec& t : rta::clickModes()) c->appendOption(t.label);
      c->setDefault(0);
      c->setAnimates(false);
      c->setEvaluateOnChange(false);
      c->setIsPersistant(false);
      c->setParent(*g);
      page->addChild(*c);
    }
  }
  // The tab bar. Everything above it shows on every tab; everything below
  // belongs to one tab (kLayout) and is hidden on the others at runtime.
  // Resolve lays the Inspector out in definition order, so this order is the
  // order on screen.
  rta::DefineTabBar(desc, page, {{kParamTabsMain, &kTabsMain}, {kParamTabsMore, &kTabsMore}},
                    kTabsHint);
  // --------------------------------------------------------------- Presets tab
  // Defined first though its tab is last: Resolve's Edit page keeps drawing a
  // group's separator line while the group is hidden, so every hidden group
  // leaves its line where it would have been. Those of the tabs defined BEFORE
  // the one showing all land on one spot, straight under the tab bar. With this
  // group first, that spot carries a line on every tab -- its own separator on
  // Presets, its leftover one on the rest -- and the others land on top of it.
  // Without it the In tab, defined first, was the one tab with no line there.
  // A group for the same reason as Overrides: ungrouped, the Edit page lifts
  // both buttons above the status line, side by side, on every tab they show on.
  defineToggleGroup(desc, page, "presetFiles", "Preset Files");
  {
    OFX::PushButtonParamDescriptor* p = desc.definePushButtonParam("savePreset");
    p->setLabels("Save Preset", "Save", "Save Preset");
    p->setHint("Writes every setting to a .tapreset file.");
    addParamUI(page, p);
  }
  {
    OFX::PushButtonParamDescriptor* p = desc.definePushButtonParam("loadPreset");
    p->setLabels("Load Preset", "Load", "Load Preset");
    p->setHint(
        "Applies a .tapreset file. Settings the file does not mention keep their current "
        "value, and a file that will not parse changes nothing at all.");
    addParamUI(page, p);
  }
  {
    // Set by a Fusion macro that wraps the effect (fusion/, made by
    // tools/make_title_macro.py). A macro's published controls follow the
    // inner node's hidden state, and the macro sorts them onto pages of its
    // own -- so inside one, nothing may be hidden for being on another tab, or
    // the macro's pages come up empty. Never shown; not in presets.
    OFX::BooleanParamDescriptor* p = desc.defineBooleanParam("macroLayout");
    p->setLabels("Macro Layout", "Macro Layout", "Macro Layout");
    p->setDefault(false);
    p->setAnimates(false);
    if (const OFX::GroupParamDescriptor* g = groupFor("macroLayout")) p->setParent(*g);
    page->addChild(*p);
  }
  // A node in the layout panel's Fusion group (Text Animator Layout) has no
  // clip of its own: the comp is the clip. The panel writes where its layer
  // starts and how long it runs, in comp frames, keeping them in step with
  // the node's active range; and asks for the box its settled text fills by
  // changing layoutMeasure, answered in layoutBox. Never shown; not in
  // presets (a preset carrying a start would shift a title it is loaded on).
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("layerStart");
    p->setLabels("Layer Start", "Layer Start", "Layer Start (layout)");
    p->setRange(-1.0, 10000000.0);
    p->setDefault(-1.0);
    p->setAnimates(false);
    p->setIsSecret(true);
    p->setCacheInvalidation(OFX::eCacheInvalidateValueAll);
    page->addChild(*p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("layerLength");
    p->setLabels("Layer Length", "Layer Length", "Layer Length (layout)");
    p->setRange(0.0, 10000000.0);
    p->setDefault(0.0);
    p->setAnimates(false);
    p->setIsSecret(true);
    p->setCacheInvalidation(OFX::eCacheInvalidateValueAll);
    page->addChild(*p);
  }
  {
    OFX::IntParamDescriptor* p = desc.defineIntParam("layoutMeasure");
    p->setLabels("Layout Measure", "Layout Measure", "Layout Measure");
    p->setDefault(0);
    p->setAnimates(false);
    p->setIsSecret(true);
    page->addChild(*p);
  }
  {
    OFX::StringParamDescriptor* p = desc.defineStringParam("layoutBox");
    p->setLabels("Layout Box", "Layout Box", "Layout Box");
    p->setDefault("");
    p->setAnimates(false);
    p->setIsSecret(true);
    page->addChild(*p);
  }

  // ------------------------------------------------------------------ Text tab
  //
  // Text the plugin sets itself. Off, the effect animates whatever its input
  // shows, as it always has; on, it draws this text and animates that, and the
  // input is replaced or sits underneath (Blend). Detection is not involved:
  // the plugin knows which character every pixel belongs to.
  std::vector<std::string> families = rta::fontFamilies();
  // A list with nothing in it is not a list a host has to cope with.
  if (families.empty()) families.push_back("(no fonts found)");
  const std::string defaultFamily = rta::defaultFontFamily();
  int defaultFamilyIndex = 0;
  for (size_t i = 0; i < families.size(); ++i)
    if (families[i] == defaultFamily) defaultFamilyIndex = int(i);

  defineToggleGroup(desc, page, "textMain", "Text");
  {
    OFX::BooleanParamDescriptor* p = desc.defineBooleanParam("textEnable");
    p->setLabels("Use This Text", "Use Text", "Use This Text");
    p->setHint(
        "Draw the text below and animate it, instead of animating what the input shows. "
        "Every character is known exactly, so detection has nothing to guess. Off, the "
        "effect works on its input as before.");
    p->setDefault(false);
    addParam(page, p);
  }
  {
    OFX::ChoiceParamDescriptor* p = desc.defineChoiceParam("textBlend");
    p->setLabels("Input", "Input", "Input");
    p->setHint(
        "What happens to the clip this effect is on. Replace: only the text is drawn. "
        "Text Over Input: the text is drawn over the clip, which stays as it is.");
    p->appendOption("Replace");
    p->appendOption("Text Over Input");
    p->setDefault(0);
    addParam(page, p);
  }
  {
    OFX::StringParamDescriptor* p = desc.defineStringParam("textString");
    p->setLabels("Text", "Text", "Text");
    p->setStringType(OFX::eStringTypeMultiLine);
    p->setHint("The text to draw. Line breaks start new lines.");
    p->setDefault("Text Animator");
    // Keyframes are what the layout panel's Counter writes (a held value per
    // frame); nothing animates it unless something keys it.
    p->setAnimates(true);
    addParam(page, p);
  }
  {
    OFX::ChoiceParamDescriptor* p = desc.defineChoiceParam("textFont");
    p->setLabels("Font", "Font", "Font");
    p->setHint("Any font installed on this computer.");
    for (const std::string& f : families) p->appendOption(f);
    p->setDefault(defaultFamilyIndex);
    p->setAnimates(false);
    addParamUI(page, p);  // the name below is what renders
  }
  {
    // The styles of the default family to start with; the list follows the
    // font chosen (syncFontUI).
    OFX::ChoiceParamDescriptor* p = desc.defineChoiceParam("textStyle");
    p->setLabels("Style", "Style", "Style");
    p->setHint("The styles the chosen font has.");
    for (const std::string& st : rta::fontStyles(defaultFamily)) p->appendOption(st);
    p->setDefault(0);
    p->setAnimates(false);
    addParamUI(page, p);
  }
  {
    // What the project stores: names, not list positions. The list of fonts
    // is this machine's; a project opened where it is different still names the
    // font it was made with.
    OFX::StringParamDescriptor* p = desc.defineStringParam("textFontName");
    p->setLabels("Font Name", "Font Name", "Font Name");
    p->setDefault("");
    p->setAnimates(false);
    addParam(page, p);
  }
  {
    OFX::StringParamDescriptor* p = desc.defineStringParam("textStyleName");
    p->setLabels("Style Name", "Style Name", "Style Name");
    p->setDefault("");
    p->setAnimates(false);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("textSize");
    p->setLabels("Size", "Size", "Size");
    p->setHint("Font size, as a fraction of the frame's height, so it looks the same at any resolution.");
    p->setRange(0.001, 5.0);
    p->setDisplayRange(0.01, 0.4);
    p->setDefault(0.1);
    addParam(page, p);
  }
  {
    OFX::RGBAParamDescriptor* p = desc.defineRGBAParam("textColor");
    p->setLabels("Color", "Color", "Color");
    p->setDefault(1.0, 1.0, 1.0, 1.0);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("textTracking");
    p->setLabels("Tracking", "Tracking", "Tracking");
    p->setHint("Extra space after every character, as a fraction of the font size.");
    p->setRange(-1.0, 5.0);
    p->setDisplayRange(-0.1, 0.5);
    p->setDefault(0.0);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("textLineSpacing");
    p->setLabels("Line Spacing", "Line Spacing", "Line Spacing");
    p->setHint("Distance between lines, as a multiple of the font's own.");
    p->setRange(0.1, 5.0);
    p->setDisplayRange(0.5, 2.5);
    p->setDefault(1.0);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("textParagraphSpacing");
    p->setLabels("Paragraph Spacing", "Paragraph Spacing", "Paragraph Spacing");
    p->setHint("Extra space where a line break starts a new line, as a fraction of the text size. "
               "Lines that only wrapped keep Line Spacing.");
    p->setRange(-2.0, 10.0);
    p->setDisplayRange(0.0, 2.0);
    p->setDefault(0.0);
    addParam(page, p);
  }

  defineToggleGroup(desc, page, "textLayout", "Layout");
  {
    OFX::Double2DParamDescriptor* p = desc.defineDouble2DParam("textCenter");
    p->setLabels("Center", "Center", "Center");
    p->setHint("Where the text sits: 0 to 1 across and up the frame. 0.5, 0.5 is the middle.");
    p->setDefault(0.5, 0.5);
    p->setDisplayRange(0.0, 0.0, 1.0, 1.0);
    addParam(page, p);
  }
  {
    OFX::ChoiceParamDescriptor* p = desc.defineChoiceParam("textAnchorH");
    p->setLabels("Horizontal Anchor", "H Anchor", "Horizontal Anchor");
    p->setHint("Which side of the text sits on the Center: its left edge, its middle or its right edge.");
    p->appendOption("Left");
    p->appendOption("Center");
    p->appendOption("Right");
    p->setDefault(1);
    addParam(page, p);
  }
  {
    OFX::ChoiceParamDescriptor* p = desc.defineChoiceParam("textAnchorV");
    p->setLabels("Vertical Anchor", "V Anchor", "Vertical Anchor");
    p->setHint("Which part of the text sits on the Center: its top, its middle or its bottom.");
    p->appendOption("Top");
    p->appendOption("Middle");
    p->appendOption("Bottom");
    p->setDefault(1);
    addParam(page, p);
  }
  {
    OFX::ChoiceParamDescriptor* p = desc.defineChoiceParam("textJustify");
    p->setLabels("Justify", "Justify", "Justify");
    p->setHint("How lines of different lengths line up with each other.");
    p->appendOption("Left");
    p->appendOption("Center");
    p->appendOption("Right");
    p->setDefault(1);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("textWrap");
    p->setLabels("Wrap Width", "Wrap", "Wrap Width");
    p->setHint("Wrap lines longer than this, as a fraction of the frame's width. 0 never wraps.");
    p->setRange(0.0, 1.0);
    p->setDisplayRange(0.0, 1.0);
    p->setDefault(0.0);
    addParam(page, p);
  }

  // Bullets: one before every line of the text -- every line break starts an
  // item, however many lines it wraps onto, and the wrapped lines line up with
  // the text. Each bullet belongs to its item's first character, so it
  // animates with its line, word or character.
  defineToggleGroup(desc, page, "textBulletGroup", "Bullets");
  {
    OFX::BooleanParamDescriptor* p = desc.defineBooleanParam("textBullets");
    p->setLabels("Bullets", "Bullets", "Bullets");
    p->setHint("A bullet before every line of the text. Wrapped lines line up with the text, not the bullet.");
    p->setDefault(false);
    addParam(page, p);
  }
  {
    OFX::ChoiceParamDescriptor* p = desc.defineChoiceParam("textBulletType");
    p->setLabels("Bullet", "Bullet", "Bullet");
    p->setHint("A shape, a numbering style, your own text (# is the item's number) or a picture file.");
    for (int k = 0; k < rta::kBulletTypeCount; ++k) p->appendOption(rta::bulletTypeName(rta::BulletType(k)));
    p->setDefault(0);
    addParam(page, p);
  }
  {
    OFX::StringParamDescriptor* p = desc.defineStringParam("textBulletText");
    p->setLabels("Custom Text", "Custom Text", "Custom Bullet Text");
    p->setHint("What each bullet says. # becomes the item's number: \"Step #:\" gives Step 1:, Step 2: ...");
    p->setDefault("#.");
    addParam(page, p);
  }
  {
    OFX::StringParamDescriptor* p = desc.defineStringParam("textBulletImage");
    p->setLabels("Image", "Image", "Bullet Image");
    p->setHint("A picture file (PNG with transparency works best), drawn as tall as the text's capitals.");
    p->setStringType(OFX::eStringTypeFilePath);
    p->setFilePathExists(true);
    p->setDefault("");
    addParam(page, p);
  }
  {
    OFX::IntParamDescriptor* p = desc.defineIntParam("textBulletStart");
    p->setLabels("Start Number", "Start", "Bullet Start Number");
    p->setHint("The first item's number. Letters and Roman numerals count the same way: 3 is c, iii.");
    p->setRange(-9999, 9999);
    p->setDisplayRange(0, 20);
    p->setDefault(1);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("textBulletSize");
    p->setLabels("Size", "Size", "Bullet Size");
    p->setHint("1 suits the text; 2 is twice as big.");
    p->setRange(0.05, 10.0);
    p->setDisplayRange(0.25, 3.0);
    p->setDefault(1.0);
    addParam(page, p);
  }
  {
    OFX::BooleanParamDescriptor* p = desc.defineBooleanParam("textBulletOwnColor");
    p->setLabels("Own Color", "Own Color", "Bullet Own Color");
    p->setHint("Off, bullets take the text's colour (and a picture keeps its own). On, they take the colour below; a picture is tinted with it.");
    p->setDefault(false);
    addParam(page, p);
  }
  {
    OFX::RGBAParamDescriptor* p = desc.defineRGBAParam("textBulletColor");
    p->setLabels("Bullet Color", "Color", "Bullet Color");
    p->setDefault(1.0, 0.8, 0.2, 1.0);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("textBulletGap");
    p->setLabels("Gap", "Gap", "Bullet Gap");
    p->setHint("Space between a bullet and its text, as a fraction of the font size.");
    p->setRange(-2.0, 10.0);
    p->setDisplayRange(0.0, 2.0);
    p->setDefault(0.5);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("textBulletIndent");
    p->setLabels("Indent", "Indent", "Bullet Indent");
    p->setHint("Space before the bullets, as a fraction of the font size: moves the list in from a heading or the edge.");
    p->setRange(-10.0, 20.0);
    p->setDisplayRange(0.0, 3.0);
    p->setDefault(0.0);
    addParam(page, p);
  }
  {
    OFX::Double2DParamDescriptor* p = desc.defineDouble2DParam("textBulletOffset");
    p->setLabels("Offset", "Offset", "Bullet Offset");
    p->setHint("Nudges the bullets across and up, as a fraction of the font size.");
    p->setDefault(0.0, 0.0);
    p->setDisplayRange(-0.5, -0.5, 0.5, 0.5);
    addParam(page, p);
  }
  {
    OFX::BooleanParamDescriptor* p = desc.defineBooleanParam("textBulletSkipFirst");
    p->setLabels("Skip First Line", "Skip First", "Bullet Skip First Line");
    p->setHint("No bullet on the first line, for a heading above the list. Numbering starts on the next line.");
    p->setDefault(false);
    addParam(page, p);
  }

  defineToggleGroup(desc, page, "textOutlineGroup", "Outline");
  {
    OFX::BooleanParamDescriptor* p = desc.defineBooleanParam("textOutline");
    p->setLabels("Outline", "Outline", "Outline");
    p->setDefault(false);
    addParam(page, p);
  }
  {
    OFX::RGBAParamDescriptor* p = desc.defineRGBAParam("textOutlineColor");
    p->setLabels("Outline Color", "Color", "Outline Color");
    p->setDefault(0.0, 0.0, 0.0, 1.0);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("textOutlineWidth");
    p->setLabels("Thickness", "Thickness", "Outline Thickness");
    p->setHint("As a fraction of the font size, outside the letters.");
    p->setRange(0.0, 1.0);
    p->setDisplayRange(0.0, 0.2);
    p->setDefault(0.04);
    addParam(page, p);
  }

  defineToggleGroup(desc, page, "textShadowGroup", "Shadow");
  {
    OFX::BooleanParamDescriptor* p = desc.defineBooleanParam("textShadow");
    p->setLabels("Drop Shadow", "Shadow", "Drop Shadow");
    p->setDefault(false);
    addParam(page, p);
  }
  {
    OFX::RGBAParamDescriptor* p = desc.defineRGBAParam("textShadowColor");
    p->setLabels("Shadow Color", "Color", "Shadow Color");
    p->setDefault(0.0, 0.0, 0.0, 0.6);
    addParam(page, p);
  }
  {
    OFX::Double2DParamDescriptor* p = desc.defineDouble2DParam("textShadowOffset");
    p->setLabels("Offset", "Offset", "Shadow Offset");
    p->setHint("How far the shadow falls, across and up, as a fraction of the font size.");
    p->setDefault(0.04, -0.04);
    p->setDisplayRange(-0.3, -0.3, 0.3, 0.3);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("textShadowSoftness");
    p->setLabels("Softness", "Softness", "Shadow Softness");
    p->setHint("Blur, as a fraction of the font size.");
    p->setRange(0.0, 2.0);
    p->setDisplayRange(0.0, 0.3);
    p->setDefault(0.04);
    addParam(page, p);
  }

  defineToggleGroup(desc, page, "textBackgroundGroup", "Background");
  {
    OFX::BooleanParamDescriptor* p = desc.defineBooleanParam("textBackground");
    p->setLabels("Background", "Background", "Background");
    p->setHint("A box behind the text. It stays still while the text animates.");
    p->setDefault(false);
    addParam(page, p);
  }
  {
    OFX::RGBAParamDescriptor* p = desc.defineRGBAParam("textBackgroundColor");
    p->setLabels("Background Color", "Color", "Background Color");
    p->setDefault(0.0, 0.0, 0.0, 0.6);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("textBackgroundPadding");
    p->setLabels("Padding", "Padding", "Background Padding");
    p->setHint("Space between the text and the edge of the box, as a fraction of the font size.");
    p->setRange(0.0, 5.0);
    p->setDisplayRange(0.0, 1.0);
    p->setDefault(0.25);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("textBackgroundRadius");
    p->setLabels("Corner Radius", "Radius", "Background Corner Radius");
    p->setRange(0.0, 5.0);
    p->setDisplayRange(0.0, 0.5);
    p->setDefault(0.1);
    addParam(page, p);
  }
  {
    OFX::ChoiceParamDescriptor* p = desc.defineChoiceParam("textBackgroundShape");
    p->setLabels("Shape", "Shape", "Background Shape");
    p->appendOption("A Box Per Line");
    p->appendOption("One Box Around All");
    p->setDefault(0);
    addParam(page, p);
  }

  // Character styling, the way Text+ does it: select characters -- by clicking
  // them in the viewer, or by number -- and the controls below show and change
  // just those. What changed is stored per character in textStyles, against
  // positions in the text, and follows the text when it is edited.
  defineToggleGroup(desc, page, "textStyling", "Character Styling");
  {
    OFX::BooleanParamDescriptor* p = desc.defineBooleanParam("charPick");
    p->setLabels("Select By Clicking", "Select", "Select Characters By Clicking");
    p->setHint(
        "Click a character in the viewer to select it; Shift-click or drag to select a run. "
        "Set the viewer's on-screen controls to \"Open FX Overlay\" to see the selection.");
    p->setDefault(false);
    p->setAnimates(false);
    addParamUI(page, p);
  }
  {
    OFX::IntParamDescriptor* p = desc.defineIntParam("charFirst");
    p->setLabels("First Character", "First", "First Selected Character");
    p->setHint(
        "The selection's first character, counted from 0 without spaces -- the numbers Show "
        "Detection paints.");
    p->setRange(0, 100000);
    p->setDisplayRange(0, 40);
    p->setDefault(0);
    p->setAnimates(false);
    addParamUI(page, p);
  }
  {
    OFX::IntParamDescriptor* p = desc.defineIntParam("charLast");
    p->setLabels("Last Character", "Last", "Last Selected Character");
    p->setHint("The selection's last character. Below First, nothing is selected.");
    p->setRange(-1, 100000);
    p->setDisplayRange(-1, 40);
    p->setDefault(-1);
    p->setAnimates(false);
    addParamUI(page, p);
  }
  {
    // The selection itself. Select By Clicking, First and Last above are
    // retired (hidden): a run from First to Last could not hold "these three
    // words but not the one between", and a string can, and is saved with the
    // project.
    OFX::StringParamDescriptor* p = desc.defineStringParam("charSelection");
    p->setLabels("Selected Characters", "Selection", "Selected Characters");
    p->setHint(
        "The characters the controls below style, by number -- the numbers Show Detection "
        "paints, counted from 0 without spaces: \"0-4, 7, 9-12\". Set Viewer Clicks to Select "
        "to pick them in the viewer: click one, drag a box around several, hold Shift to add "
        "to the selection or take a character out. Saved with the project.");
    p->setDefault("");
    p->setAnimates(false);
    addParamUI(page, p);
  }
  {
    OFX::PushButtonParamDescriptor* p = desc.definePushButtonParam("charSelectAll");
    p->setLabels("Select All", "Select All", "Select All Characters");
    addParamUI(page, p);
  }
  {
    OFX::PushButtonParamDescriptor* p = desc.definePushButtonParam("charSelectNone");
    p->setLabels("Select None", "Select None", "Clear the Selection");
    addParamUI(page, p);
  }
  {
    OFX::ChoiceParamDescriptor* p = desc.defineChoiceParam("charFont");
    p->setLabels("Font", "Font", "Selected Characters' Font");
    p->setHint("The selected characters' font. Text Font follows the font above.");
    p->appendOption("Text Font");
    for (const std::string& f : families) p->appendOption(f);
    p->setDefault(0);
    p->setAnimates(false);
    addParamUI(page, p);
  }
  {
    OFX::StringParamDescriptor* p = desc.defineStringParam("charStyle");
    p->setLabels("Style", "Style", "Selected Characters' Style");
    p->setHint(
        "The selected characters' style, by name -- Bold, Italic, Light... Empty uses the text's "
        "own style, or the regular one of a different font.");
    p->setDefault("");
    p->setAnimates(false);
    addParamUI(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("charSize");
    p->setLabels("Size", "Size", "Selected Characters' Size");
    p->setHint("A multiple of the text's size: 2 is twice as big.");
    p->setRange(0.01, 20.0);
    p->setDisplayRange(0.25, 3.0);
    p->setDefault(1.0);
    p->setAnimates(false);
    addParamUI(page, p);
  }
  {
    OFX::RGBAParamDescriptor* p = desc.defineRGBAParam("charColor");
    p->setLabels("Color", "Color", "Selected Characters' Color");
    p->setDefault(1.0, 1.0, 1.0, 1.0);
    p->setAnimates(false);
    addParamUI(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("charTracking");
    p->setLabels("Tracking", "Tracking", "Selected Characters' Tracking");
    p->setHint("Extra space after each selected character, added to the text's own.");
    p->setRange(-1.0, 5.0);
    p->setDisplayRange(-0.1, 0.5);
    p->setDefault(0.0);
    p->setAnimates(false);
    addParamUI(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("charBaseline");
    p->setLabels("Baseline Shift", "Baseline", "Selected Characters' Baseline Shift");
    p->setHint("Raise or lower the selected characters, as a fraction of their size.");
    p->setRange(-5.0, 5.0);
    p->setDisplayRange(-0.5, 0.5);
    p->setDefault(0.0);
    p->setAnimates(false);
    addParamUI(page, p);
  }
  {
    OFX::PushButtonParamDescriptor* p = desc.definePushButtonParam("charClear");
    p->setLabels("Clear Selected Styling", "Clear", "Clear the Selected Characters' Styling");
    addParamUI(page, p);
  }
  {
    OFX::PushButtonParamDescriptor* p = desc.definePushButtonParam("charClearAll");
    p->setLabels("Clear All Styling", "Clear All", "Clear All Character Styling");
    addParamUI(page, p);
  }
  {
    // The styling itself: runs of characters and what each changes. Never shown.
    OFX::StringParamDescriptor* p = desc.defineStringParam("textStyles");
    p->setLabels("Character Styles", "Styles", "Character Styles");
    p->setDefault("");
    p->setAnimates(false);
    addParam(page, p);
  }

  // -------------------------------------------------------------------- In tab
  defineToggleGroup(desc, page, "inSetup", "Setup");
  {
    OFX::BooleanParamDescriptor* p = desc.defineBooleanParam("enableIn");
    p->setLabels("In Animation", "In", "Enable In Animation");
    p->setHint("Animate the text on. With both In and Out off the text simply sits there.");
    p->setDefault(true);
    addParam(page, p);
  }
  {
    OFX::ChoiceParamDescriptor* p = desc.defineChoiceParam("groupMode");
    p->setLabels("Animate By", "Animate By", "Animate By");
    p->setHint(
        "What counts as one animated unit, detected from pixel gaps. Object reads the frame "
        "as SHAPES rather than as type: one connected region of alpha is one element, with "
        "no letters, words or lines assumed anywhere. Use it for logos, icons and any PNG of "
        "loose parts -- and reach for Character Padding when two nearly-touching parts should "
        "move as one. Line is a row as drawn, so a wrapped line is several; Paragraph is "
        "what the line breaks separate, however many rows it wraps onto (text from the "
        "Text tab; read from an input's pixels it is the same as Line).");
    p->appendOption("Character");
    p->appendOption("Word");
    p->appendOption("Line");
    p->appendOption("Object");
    p->appendOption("Paragraph");  // added later: saved projects keep their numbers
    p->setDefault(1);
    addParam(page, p);
  }
  {
    OFX::ChoiceParamDescriptor* p = desc.defineChoiceParam("animation");
    p->setLabels("Animation", "Animation", "Animation");
    p->appendOption("Fade");
    p->appendOption("Slide + Fade");
    p->setDefault(1);
    addParam(page, p);
  }
  {
    OFX::BooleanParamDescriptor* p = desc.defineBooleanParam("fadeIn");
    p->setLabels("Fade", "Fade", "Fade In");
    p->setHint(
        "Fade each unit in with its movement. Off: a unit is fully opaque from its first "
        "frame -- it pops on, still sliding, scaling or blurring as set.");
    p->setDefault(true);
    addParam(page, p);
  }
  defineToggleGroup(desc, page, "inTiming", "Timing");
  {
    OFX::PushButtonParamDescriptor* p = desc.definePushButtonParam("setStartToPlayhead");
    p->setLabels("Set Start to Playhead", "Set Start", "Set Start to Playhead");
    p->setHint(
        "Park the playhead where the entrance should begin and click: Start (frames) is set "
        "to that frame. Works the same on the Edit page and inside a Fusion comp.");
    addParamUI(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("startTime");
    p->setLabels("Start (frames)", "Start", "Start Time");
    p->setHint("Frames from the clip's first frame before the first unit appears.");
    p->setRange(-100000.0, 100000.0);
    p->setDisplayRange(0.0, 120.0);
    p->setDefault(0.0);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("duration");
    p->setLabels("Duration (frames)", "Duration", "Duration");
    p->setHint("How many frames a single unit takes to animate in.");
    p->setRange(0.01, 100000.0);
    p->setDisplayRange(1.0, 60.0);
    p->setDefault(12.0);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("stagger");
    p->setLabels("Stagger (frames)", "Stagger", "Stagger");
    p->setHint(
        "Frames between one unit starting and the next. Fractional values are "
        "allowed and are often what reads best.");
    p->setRange(0.0, 100000.0);
    p->setDisplayRange(0.0, 15.0);
    p->setDefault(2.0);
    addParam(page, p);
  }
  {
    OFX::BooleanParamDescriptor* p = desc.defineBooleanParam("staggerByLength");
    p->setLabels("Stagger by Length", "By Length", "Stagger by Word Length");
    p->setHint(
        "Spend the stagger per character instead of per unit, so a long word holds the screen "
        "longer before the next one starts. Matches how Resolve's Follower behaves. No effect "
        "in Character mode, where every unit is one character already.");
    p->setDefault(false);
    addParam(page, p);
  }
  defineToggleGroup(desc, page, "inMotion", "Motion");
  {
    OFX::ChoiceParamDescriptor* p = desc.defineChoiceParam("distanceUnits");
    p->setLabels("Distance Units", "Units", "Distance Units");
    p->setHint(
        "What Slide Distance and Start Blur are measured against. The two "
        "percentage modes keep the motion looking identical at 1080p and 4K; "
        "Pixels does not.");
    p->appendOption("% of Frame Height");
    p->appendOption("% of Text Height");
    p->appendOption("Pixels");
    p->setDefault(0);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("slideDistance");
    p->setLabels("Slide Distance", "Distance", "Slide Distance");
    p->setHint("How far a unit travels, in the chosen Distance Units.");
    p->setRange(-10000.0, 10000.0);
    p->setDisplayRange(0.0, 30.0);
    p->setDefault(4.0);  // ~40px at 1080p, the old pixel default
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("slideAngle");
    p->setLabels("Slide Angle", "Angle", "Slide Angle");
    p->setHint("Direction the unit travels from. 90 rises from below.");
    p->setRange(-360.0, 360.0);
    p->setDisplayRange(0.0, 360.0);
    p->setDefault(90.0);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("startScale");
    p->setLabels("Start Scale", "Start Scale", "Start Scale");
    p->setRange(0.01, 10.0);
    p->setDisplayRange(0.2, 2.0);
    p->setDefault(1.0);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("startRotation");
    p->setLabels("Start Rotation", "Rotation", "Start Rotation");
    p->setHint("Degrees each unit is rotated by before it settles. Rotation is about its own centre.");
    p->setRange(-3600.0, 3600.0);
    p->setDisplayRange(-180.0, 180.0);
    p->setDefault(0.0);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("startBlur");
    p->setLabels("Start Blur", "Blur", "Start Blur");
    p->setHint(
        "Defocus radius at the start of a unit's animation, sharpening as it "
        "settles. Measured in the chosen Distance Units.");
    p->setRange(0.0, 500.0);
    p->setDisplayRange(0.0, 5.0);
    p->setDefault(0.0);
    addParam(page, p);
  }
  {
    // Retired. Start Blur is a separable blur of the finished sprite now, so it
    // has no taps to spend and no sample count to tune -- its cost does not
    // depend on the radius at all. Kept defined so an existing project loads,
    // hidden because there is nothing left for it to do.
    OFX::IntParamDescriptor* p = desc.defineIntParam("startBlurSamples");
    p->setLabels("Blur Samples", "Samples", "Start Blur Samples (retired)");
    p->setHint("Retired. Start Blur no longer samples, so it needs no sample count.");
    p->setRange(2, 64);
    p->setDisplayRange(2, 32);
    p->setDefault(8);
    p->setIsSecret(true);
    addParam(page, p);
  }
  defineToggleGroup(desc, page, "inEasing", "Easing");
  {
    OFX::ChoiceParamDescriptor* p = desc.defineChoiceParam("easing");
    p->setLabels("Easing", "Easing", "Easing");
    p->appendOption("Linear");
    p->appendOption("Smoothstep");
    p->appendOption("Cubic Out");
    p->appendOption("Back Out");
    p->appendOption("Custom (curve editor)");
    p->appendOption("Spring");
    p->setDefault(2);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("springBounce");
    p->setLabels("Bounce", "Bounce", "Spring Bounce");
    p->setHint("Spring only. How far the first swing carries past the end, as a fraction of the way "
        "travelled: 0.25 overshoots by a quarter, swings back by a quarter of that, and so on, "
        "coming to rest by the end of the Duration. 0 arrives without passing it. Higher "
        "bounces wobble more times in the same Duration.");
    p->setRange(0.0, 0.95);
    p->setDisplayRange(0.0, 0.8);
    p->setDefault(0.25);
    addParam(page, p);
  }
  {
    OFX::BooleanParamDescriptor* p = desc.defineBooleanParam("showCurveEditor");
    p->setLabels("Show Curve Editor", "Curve Editor", "Show Curve Editor");
    p->setHint(
        "Draws the easing curve over the viewer. Set the Viewer's on-screen-control "
        "dropdown to \"Open FX Overlay\" to see it, then drag the two handles.");
    p->setDefault(false);
    addParamUI(page, p);
  }
  // The bezier control points. They are driven by dragging the on-screen
  // handles, but stay visible as numbers so a curve can be typed in or copied
  // between clips.
  {
    static const char* names[4] = {"easeX1", "easeY1", "easeX2", "easeY2"};
    static const char* labels[4] = {"Curve X1", "Curve Y1", "Curve X2", "Curve Y2"};
    static const double defs[4] = {0.25, 0.1, 0.25, 1.0};  // ~ CSS "ease"
    for (int i = 0; i < 4; ++i) {
      OFX::DoubleParamDescriptor* p = desc.defineDoubleParam(names[i]);
      p->setLabels(labels[i], labels[i], labels[i]);
      // x is bounded to 0..1 or the curve stops being a function of time; y is
      // free so handles can be pulled past the rails for overshoot.
      if (i % 2 == 0)
        p->setRange(0.0, 1.0);
      else
        p->setRange(-10.0, 10.0);
      p->setDisplayRange(i % 2 == 0 ? 0.0 : -1.0, i % 2 == 0 ? 1.0 : 2.0);
      p->setDefault(defs[i]);
      addParam(page, p);
    }
  }

  defineToggleGroup(desc, page, "outSetup", "Setup");
  // ------------------------------------------------------------------- Out tab
  {
    OFX::BooleanParamDescriptor* p = desc.defineBooleanParam("enableOut");
    p->setLabels("Out Animation", "Out", "Enable Out Animation");
    p->setHint("Animate the text off, anchored to the end of the clip.");
    p->setDefault(false);
    addParam(page, p);
  }
  {
    OFX::BooleanParamDescriptor* p = desc.defineBooleanParam("linkOut");
    p->setLabels("Link to In", "Link", "Link Out to In");
    p->setHint("Reuse the In settings for the Out animation. Untick for an independent set.");
    p->setDefault(true);
    addParam(page, p);
  }
  {
    OFX::BooleanParamDescriptor* p = desc.defineBooleanParam("mirrorOut");
    p->setLabels("Mirror", "Mirror", "Mirror Out");
    p->setHint(
        "Linked only. On, the text retreats the way it came: an entrance "
        "rising from below sinks back down. Off, it continues in the "
        "direction of travel and carries on upward.");
    p->setDefault(true);
    addParam(page, p);
  }
  // Used only when Link is off.
  {
    OFX::ChoiceParamDescriptor* p = desc.defineChoiceParam("outGroupMode");
    p->setLabels("Out Animate By", "Out By", "Out Animate By");
    p->setHint("Unlinked only. The Out stage may group differently from the In stage.");
    p->appendOption("Character");
    p->appendOption("Word");
    p->appendOption("Line");
    p->appendOption("Object");
    p->appendOption("Paragraph");
    p->setDefault(1);
    addParam(page, p);
  }
  {
    OFX::ChoiceParamDescriptor* p = desc.defineChoiceParam("outAnimation");
    p->setLabels("Out Animation Type", "Out Type", "Out Animation Type");
    p->appendOption("Fade");
    p->appendOption("Slide + Fade");
    p->setDefault(1);
    addParam(page, p);
  }
  {
    OFX::BooleanParamDescriptor* p = desc.defineBooleanParam("outFade");
    p->setLabels("Out Fade", "Out Fade", "Fade Out");
    p->setHint(
        "Fade each unit out with its movement. Off: a unit stays fully opaque until its last "
        "frame, then is gone. With Link to In, the entrance's Fade decides.");
    p->setDefault(true);
    addParam(page, p);
  }
  defineToggleGroup(desc, page, "outTiming", "Timing");
  {
    OFX::PushButtonParamDescriptor* p = desc.definePushButtonParam("setOutEndToPlayhead");
    p->setLabels("Set End to Playhead", "Set End", "Set Out End to Playhead");
    p->setHint("Park the playhead where the exit should finish and click.");
    // A push button holds no value, so it has no cache invalidation to set --
    // the parameter it writes carries that instead.
    addParamUI(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("outOffset");
    p->setLabels("End Offset (frames)", "End Offset", "Out End Offset");
    p->setHint(
        "Frames before the END of the clip at which the out animation "
        "finishes. 30 means it is fully gone 30 frames before the clip ends. "
        "Anchored to the end, so it stays put when the clip is trimmed.");
    p->setRange(-100000.0, 100000.0);
    p->setDisplayRange(0.0, 120.0);
    p->setDefault(0.0);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("clipLengthOverride");
    p->setLabels("Clip Length Override", "Clip Length", "Clip Length Override");
    p->setHint(
        "0 = ask the host. Set this only if the host does not report a clip "
        "length, in which case the Out animation has no end to anchor to and "
        "is skipped.");
    p->setRange(0.0, 1000000.0);
    p->setDisplayRange(0.0, 600.0);
    p->setDefault(0.0);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("outDuration");
    p->setLabels("Out Duration (frames)", "Out Duration", "Out Duration");
    p->setRange(0.01, 100000.0);
    p->setDisplayRange(1.0, 60.0);
    p->setDefault(12.0);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("outStagger");
    p->setLabels("Out Stagger (frames)", "Out Stagger", "Out Stagger");
    p->setRange(0.0, 100000.0);
    p->setDisplayRange(0.0, 15.0);
    p->setDefault(2.0);
    addParam(page, p);
  }
  defineToggleGroup(desc, page, "outMotion", "Motion");
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("outSlideDistance");
    p->setLabels("Out Slide Distance", "Out Distance", "Out Slide Distance");
    p->setHint("In the same Distance Units as the In stage.");
    p->setRange(-10000.0, 10000.0);
    p->setDisplayRange(0.0, 30.0);
    p->setDefault(4.0);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("outSlideAngle");
    p->setLabels("Out Slide Angle", "Out Angle", "Out Slide Angle");
    p->setHint("Direction the unit departs towards. 90 sinks downward.");
    p->setRange(-360.0, 360.0);
    p->setDisplayRange(0.0, 360.0);
    p->setDefault(90.0);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("outStartScale");
    p->setLabels("Out End Scale", "Out Scale", "Out End Scale");
    p->setRange(0.01, 10.0);
    p->setDisplayRange(0.2, 2.0);
    p->setDefault(1.0);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("outStartRotation");
    p->setLabels("Out End Rotation", "Out Rotation", "Out End Rotation");
    p->setRange(-3600.0, 3600.0);
    p->setDisplayRange(-180.0, 180.0);
    p->setDefault(0.0);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("outStartBlur");
    p->setLabels("Out End Blur", "Out Blur", "Out End Blur");
    p->setRange(0.0, 500.0);
    p->setDisplayRange(0.0, 5.0);
    p->setDefault(0.0);
    addParam(page, p);
  }
  {
    OFX::ChoiceParamDescriptor* p = desc.defineChoiceParam("outEasing");
    p->setLabels("Out Easing", "Out Easing", "Out Easing");
    p->appendOption("Linear");
    p->appendOption("Smoothstep");
    p->appendOption("Cubic Out");
    p->appendOption("Back Out");
    p->appendOption("Custom (curve editor)");
    p->appendOption("Spring");
    p->setDefault(2);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("outSpringBounce");
    p->setLabels("Out Bounce", "Out Bounce", "Out Spring Bounce");
    p->setHint("Spring only. How far the first swing carries past the end, as a fraction of the way "
        "travelled: 0.25 overshoots by a quarter, swings back by a quarter of that, and so on, "
        "coming to rest by the end of the Duration. 0 arrives without passing it. Higher "
        "bounces wobble more times in the same Duration.");
    p->setRange(0.0, 0.95);
    p->setDisplayRange(0.0, 0.8);
    p->setDefault(0.25);
    addParam(page, p);
  }

  defineToggleGroup(desc, page, "orderMain", "Order");
  // -------------------- Order tab: everything about the order things reveal in
  {
    OFX::ChoiceParamDescriptor* p = desc.defineChoiceParam("order");
    p->setLabels("Order", "Order", "Order");
    p->setHint("The sequence elements reveal in. Manual reads it from Manual Order below.");
    p->appendOption("Forward");
    p->appendOption("Reverse");
    p->appendOption("Center Out");
    p->appendOption("Random");
    p->appendOption("Manual");
    p->setDefault(0);
    addParam(page, p);
  }
  {
    OFX::ChoiceParamDescriptor* p = desc.defineChoiceParam("lineOrder");
    p->setLabels("Line Order", "Line Order", "Line Order");
    p->setHint(
        "Which line reveals first. Words still read left to right within each "
        "line, unlike Order > Reverse which reverses those too.");
    p->appendOption("Top to Bottom");
    p->appendOption("Bottom to Top");
    p->setDefault(0);
    addParam(page, p);
  }
  {
    OFX::IntParamDescriptor* p = desc.defineIntParam("randomSeed");
    p->setLabels("Random Seed", "Seed", "Random Seed");
    p->setRange(0, 9999);
    p->setDisplayRange(0, 100);
    p->setDefault(0);
    addParam(page, p);
  }
  {
    OFX::StringParamDescriptor* p = desc.defineStringParam("manualOrder");
    p->setLabels("Manual Order", "Manual Order", "Manual Reveal Order");
    p->setHint(
        "The reveal sequence written out, e.g. \"12, 0, 30\". Only used when Order is Manual. "
        "The numbers are the ones Show Detection paints, so naming any character of a word "
        "selects that word. The list need not be complete: what you name goes first, in the "
        "order you name it, and everything else follows in normal reading order.");
    p->setDefault("");
    addParam(page, p);
  }
  {
    OFX::BooleanParamDescriptor* p = desc.defineBooleanParam("orderPick");
    p->setLabels("Set Order By Clicking", "Pick Order", "Set Order By Clicking");
    p->setHint(
        "Turns the viewer into an order picker: click the elements in the sequence you want "
        "them to reveal, and each one takes the next number. Click a numbered element again "
        "to take it back out. Needs Show Detection on, and switches Order to Manual for you. "
        "Anything you never click follows in normal reading order, so a sequence usually "
        "means clicking one or two things rather than all of them.");
    p->setDefault(false);
    addParam(page, p);
  }
  defineToggleGroup(desc, page, "orderLinks", "Links");
  {
    OFX::StringParamDescriptor* p = desc.defineStringParam("linkGroups");
    p->setLabels("Link Elements", "Links", "Link Elements");
    p->setHint(
        "Units that are ONE element, wherever they sit: \"3 7 12; 5 9\" joins three units "
        "into one and two into another. Each ; ends a group; the numbers are the ones Show "
        "Detection paints, and naming any character of a unit claims the whole unit. Unlike "
        "Merge At, which only joins neighbours, a link can take the first and third dash of "
        "a dashed line, or a label and its arrow. Linked units move, turn and scale as one. "
        "Easier to write by clicking: see Link By Clicking.");
    p->setDefault("");
    addParam(page, p);
  }
  {
    OFX::BooleanParamDescriptor* p = desc.defineBooleanParam("linkMode");
    p->setLabels("Link By Clicking", "Link Mode", "Link By Clicking");
    p->setHint(
        "Turns the viewer into a linker. Click an element to start a group, click more to "
        "add them, drag a box to add everything inside it; click a linked element to take "
        "it out again; click empty space to finish the group so the next click starts a "
        "new one. Needs Show Detection on.");
    p->setDefault(false);
    addParamUI(page, p);
  }
  defineToggleGroup(desc, page, "orderSequence", "Sequence");
  {
    OFX::StringParamDescriptor* p = desc.defineStringParam("sequence");
    p->setLabels("Sequence", "Sequence", "Sequence");
    p->setHint(
        "Cues: on this frame, this element starts. \"0:1, 60:3\" starts element 1 at frame "
        "0 and element 3 at frame 60 -- element 2 follows element 1 by the normal stagger, "
        "then everything holds until 60. Frames are clip frames, the same as Start (frames); "
        "elements are numbered in reveal order, the same as Start At Element. A later frame "
        "must name a later element; a cue that does not is ignored and flagged over the "
        "viewer. What a cut does on the Edit page, for a Fusion comp where there is nothing "
        "to cut. Empty leaves the reveal exactly as it is. Easier by clicking: see Sequence "
        "By Clicking.");
    p->setDefault("");
    addParam(page, p);
  }
  {
    OFX::BooleanParamDescriptor* p = desc.defineBooleanParam("sequencePick");
    p->setLabels("Sequence By Clicking", "Sequencer", "Sequence By Clicking");
    p->setHint(
        "Turns the viewer into a sequencer. Park the playhead, click an element, and it is "
        "cued to start on that frame. Click a cued element at another frame to move its cue "
        "there; click it on its own frame to remove it. A click that would put elements out "
        "of order is refused, with the reason shown, and nothing is written. Elements are "
        "numbered in reveal order.");
    p->setDefault(false);
    addParamUI(page, p);
  }
  defineToggleGroup(desc, page, "orderRange", "Reveal Range");
  {
    OFX::IntParamDescriptor* p = desc.defineIntParam("revealStart");
    p->setLabels("Start At Element", "Start At", "Start At Element");
    p->setHint(
        "The first element this clip introduces, counting from 1 in reading order -- "
        "characters, words or lines, whichever Animate By is set to. Everything before it is "
        "already on screen and still, so you can cut and carry on: 1 and 1 on the first clip, "
        "2 and 2 on the next, and the graphic builds up one element per cut.");
    p->setRange(1, 10000);
    p->setDisplayRange(1, 40);
    p->setDefault(1);
    addParam(page, p);
  }
  {
    OFX::BooleanParamDescriptor* p = desc.defineBooleanParam("singleElement");
    p->setLabels("One Element Per Clip", "One Per Clip", "One Element Per Clip");
    p->setHint(
        "Introduce exactly one element on this clip, the one named by Start At. End At "
        "follows it and is hidden, so stepping through a build is one number per cut instead "
        "of two kept in step by hand.");
    p->setDefault(false);
    addParam(page, p);
  }
  {
    OFX::IntParamDescriptor* p = desc.defineIntParam("revealEnd");
    p->setLabels("End At Element", "End At", "End At Element");
    p->setHint(
        "The last element this clip introduces. Anything after it has not appeared yet. "
        "0 means carry on to the end, which is what you want until you start cutting.");
    p->setRange(0, 10000);
    p->setDisplayRange(0, 40);
    p->setDefault(0);
    addParam(page, p);
  }
  {
    OFX::BooleanParamDescriptor* p = desc.defineBooleanParam("isolate");
    p->setLabels("Isolate", "Isolate", "Isolate Range");
    p->setHint(
        "Shows only the elements in the range, hiding the earlier ones instead of leaving "
        "them settled on screen. For judging one element's animation on its own -- turn it "
        "off to build a graphic up across cuts, where the point is that the elements from "
        "earlier clips are still standing there.");
    p->setDefault(false);
    addParam(page, p);
  }
  defineToggleGroup(desc, page, "orderOut", "Out Order");
  {
    OFX::ChoiceParamDescriptor* p = desc.defineChoiceParam("outOrder");
    p->setLabels("Out Order", "Out Order", "Out Order");
    p->appendOption("Forward");
    p->appendOption("Reverse");
    p->appendOption("Center Out");
    p->appendOption("Random");
    p->appendOption("Manual");
    p->setDefault(0);
    addParam(page, p);
  }
  {
    OFX::ChoiceParamDescriptor* p = desc.defineChoiceParam("outLineOrder");
    p->setLabels("Out Line Order", "Out Lines", "Out Line Order");
    p->appendOption("Top to Bottom");
    p->appendOption("Bottom to Top");
    p->setDefault(0);
    addParam(page, p);
  }
  {
    OFX::IntParamDescriptor* p = desc.defineIntParam("outRandomSeed");
    p->setLabels("Out Random Seed", "Out Seed", "Out Random Seed");
    p->setRange(0, 9999);
    p->setDisplayRange(0, 100);
    p->setDefault(0);
    addParam(page, p);
  }

  defineToggleGroup(desc, page, "detectMain", "Detection");
  // ---------------------------------------------------------------- Detect tab
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("alphaThreshold");
    p->setLabels("Alpha Threshold", "Alpha", "Alpha Threshold");
    p->setHint("Alpha above this counts as text. Raise it if a soft shadow is bridging glyphs.");
    p->setRange(0.0, 1.0);
    p->setDisplayRange(0.0, 1.0);
    p->setDefault(0.15);
    addParam(page, p);
  }
  {
    // Retired in favour of Min Mark Size, and no longer read. Still defined so
    // a project saved with it loads without complaint; hidden so it cannot be
    // mistaken for a live control.
    OFX::IntParamDescriptor* p = desc.defineIntParam("minBlobArea");
    p->setLabels("Min Blob Area", "Min Area", "Min Blob Area (retired)");
    p->setHint("Retired. Despeckling is now Min Mark Size, measured against letter size.");
    p->setRange(1, 10000);
    p->setDisplayRange(1, 64);
    p->setDefault(4);
    p->setIsSecret(true);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("wordGapSensitivity");
    p->setLabels("Word Gap", "Word Gap", "Word Gap Sensitivity");
    p->setHint("Lower splits words more eagerly, higher merges them. Adjust if a font mis-splits.");
    p->setRange(0.05, 10.0);
    p->setDisplayRange(0.3, 3.0);
    p->setDefault(1.0);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("characterGap");
    p->setLabels("Character Gap", "Char Gap", "Character Gap");
    p->setHint(
        "The widest gap between two characters that still keeps them in the same word, as "
        "a fraction of letter height; anything wider starts a new word. Relative, so it "
        "survives a change of proxy or timeline resolution -- a pixel value would not. A "
        "word space is about 0.25 to 0.35 in most typefaces. Overrides Word Gap entirely, "
        "and never fuses characters, so Character mode and Split Before still work. "
        "0 leaves word breaks to the measured gaps.");
    p->setRange(0.0, 4.0);
    p->setDisplayRange(0.0, 1.2);
    p->setDefault(0.0);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("charPadding");
    p->setLabels("Character Padding", "Char Padding", "Character Padding");
    p->setHint(
        "Grows every mark before the characters are found, so strokes that nearly touch "
        "become one character. For script faces whose hairline joins break a cursive word "
        "into fragments. Measured as a FRACTION OF LETTER HEIGHT, so it means the same "
        "thing in proxy as at full resolution -- a pixel value does not, and half "
        "resolution regroups the whole frame. Note this FUSES what it joins, so pushing it "
        "far enough to weld whole words also destroys the characters inside them -- use "
        "Character Gap for word grouping instead.");
    p->setRange(0.0, 1.0);
    p->setDisplayRange(0.0, 0.3);
    p->setDefault(0.0);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("minMarkArea");
    p->setLabels("Min Mark Size", "Min Mark", "Minimum Mark Size");
    p->setHint(
        "Discards specks smaller than this share of a letter's area, so the same setting "
        "throws away the same specks at any render resolution -- a pixel count does not, "
        "and proxy renders lose marks the full-resolution frame keeps. The default matches "
        "what the old 4-pixel despeckle came to on a title of ordinary size.");
    p->setRange(0.0, 0.2);
    p->setDisplayRange(0.0, 0.004);
    p->setDefault(0.0005);
    addParam(page, p);
  }
  {
    // Kept and still honoured: a project saved before Character Padding became
    // relative carries a pixel value, and OFX gives no way to tell that save
    // from a fresh instance -- an absent parameter restores to its default
    // either way. The two are added, so an old comp opens unchanged while new
    // work uses the relative control above.
    OFX::IntParamDescriptor* p = desc.defineIntParam("bridgeRadius");
    p->setLabels("Character Padding (px)", "Char Pad px", "Character Padding, pixels");
    p->setHint(
        "The older pixel-based Character Padding, kept so existing projects keep the "
        "grouping they were saved with. It is ADDED to Character Padding above. Pixels do "
        "not survive a change of resolution, so leave this at 0 for new work.");
    p->setRange(0, 128);
    p->setDisplayRange(0, 40);
    p->setDefault(0);
    addParam(page, p);
  }
  {
    OFX::BooleanParamDescriptor* p = desc.defineBooleanParam("autoSlant");
    p->setLabels("Auto Italic", "Auto Italic", "Auto Italic Slant");
    p->setHint(
        "Measure the italic slant from the image and group letters as if the text were "
        "upright. Turn off to set the angle by hand.");
    p->setDefault(true);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("italicSlant");
    p->setLabels("Italic Slant", "Slant", "Italic Slant");
    p->setHint(
        "Degrees the letters lean right. Only used when Auto Italic is off. Letters are "
        "measured as though standing upright; nothing moves on screen.");
    p->setRange(-45.0, 45.0);
    p->setDisplayRange(-30.0, 30.0);
    p->setDefault(0.0);
    addParam(page, p);
  }
  {
    OFX::StringParamDescriptor* p = desc.defineStringParam("referenceText");
    p->setLabels("Reference Text", "Ref Text", "Reference Text");
    p->setHint(
        "The words the title actually says. Leave EMPTY for automatic detection -- nothing "
        "about detection changes while it is. Filled in, it takes over: characters that "
        "broke into several marks (a quote mark is the usual one) are joined back together "
        "until the count matches, and words are cut at the spaces you typed instead of by "
        "measured gaps. Type the text as it appears; line breaks are found from the picture, "
        "so spaces are all that is needed. Punctuation counts as characters. If the text and "
        "the picture disagree, a warning appears over the viewer and automatic detection is "
        "used -- this happens when letters RUN TOGETHER, since an 'ff' ligature or a script "
        "face is a single mark that cannot be told apart, and no count can undo that.");
    p->setDefault("");
    addParam(page, p);
  }
  // In a group so that Clear Overrides stays here: the Edit page lifts a push
  // button that is in no group up to the top of the effect.
  defineToggleGroup(desc, page, "detectOverrides", "Overrides");
  {
    OFX::StringParamDescriptor* p = desc.defineStringParam("mergeAt");
    p->setLabels("Merge At", "Merge At", "Merge At Character");
    p->setHint(
        "Character indices to join to whatever precedes them, e.g. \"9, 14\". Show Detection "
        "prints the index of each unit's first character; merging at that number folds the "
        "unit into the one before it. Numbers never shift, so corrections can be made one at "
        "a time.");
    p->setDefault("");
    addParam(page, p);
  }
  {
    OFX::StringParamDescriptor* p = desc.defineStringParam("splitBefore");
    p->setLabels("Split Before", "Split", "Split Before Character");
    p->setHint(
        "Character indices that must start a new unit, e.g. \"12, 30\". Set Group Mode to "
        "Character to read the index of any letter, then switch back.");
    p->setDefault("");
    addParam(page, p);
  }
  {
    OFX::PushButtonParamDescriptor* p = desc.definePushButtonParam("clearOverrides");
    p->setLabels("Clear Overrides", "Clear", "Clear Overrides");
    p->setHint("Empties Merge At and Split Before, returning every unit to automatic grouping.");
    // A push button holds no value, so there is nothing for it to invalidate --
    // the parameters it writes carry that.
    addParamUI(page, p);
  }

  defineToggleGroup(desc, page, "spacingTracking", "Tracking");
  // --------------------------------------------------------------- Spacing tab
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("tracking");
    p->setLabels("Tracking Offset", "Tracking", "Tracking Offset");
    p->setHint(
        "Moves every letter closer together or further apart, as a fraction of letter "
        "height. Detection needs the letters separated; open the tracking in your title "
        "tool until they are, then take the same amount back here and the picture returns "
        "to the spacing you wanted while the pixels being measured stay easy to measure. "
        "This is the only cure for letters that RUN TOGETHER, which no setting can undo -- "
        "one mark cannot be split into two characters. Negative closes up.");
    p->setRange(-1.0, 1.0);
    p->setDisplayRange(-0.3, 0.3);
    p->setDefault(0.0);
    addParam(page, p);
  }
  {
    OFX::ChoiceParamDescriptor* p = desc.defineChoiceParam("trackAnchor");
    p->setLabels("Tracking Anchor", "Track Anchor", "Tracking Anchor");
    p->setHint(
        "What stays put as the letters close up, WITHIN EACH LINE -- so a centred title "
        "stays centred and a left-aligned one keeps its left edge.");
    p->appendOption("Left");
    p->appendOption("Centre");
    p->appendOption("Right");
    p->setDefault(1);
    addParam(page, p);
  }
  defineToggleGroup(desc, page, "spacingLines", "Line Spacing");
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("lineSpacing");
    p->setLabels("Line Spacing Offset", "Line Spacing", "Line Spacing Offset");
    p->setHint(
        "Moves whole lines closer together or further apart, as a fraction of letter "
        "height. The vertical counterpart of Tracking Offset, for when opening the leading "
        "was what made the lines detect cleanly. Negative closes up.");
    p->setRange(-2.0, 2.0);
    p->setDisplayRange(-0.5, 0.5);
    p->setDefault(0.0);
    addParam(page, p);
  }
  {
    OFX::ChoiceParamDescriptor* p = desc.defineChoiceParam("lineAnchor");
    p->setLabels("Line Anchor", "Line Anchor", "Line Spacing Anchor");
    p->setHint("Which line stays put as the lines close up, across the text block.");
    p->appendOption("Top");
    p->appendOption("Middle");
    p->appendOption("Bottom");
    p->setDefault(1);
    addParam(page, p);
  }

  defineToggleGroup(desc, page, "renderBlur", "Motion Blur");
  // ---------------------------------------------------------------- Render tab
  {
    OFX::BooleanParamDescriptor* p = desc.defineBooleanParam("motionBlur");
    p->setLabels("Motion Blur", "Motion Blur", "Motion Blur");
    p->setHint(
        "Supersamples each unit's transform across the open shutter, so "
        "movement, scaling and rotation all blur.");
    p->setDefault(false);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("shutterAngle");
    p->setLabels("Shutter Angle", "Shutter", "Shutter Angle");
    p->setHint("Degrees of a frame the shutter is open. 180 matches a normal cine shutter.");
    p->setRange(0.0, 360.0);
    p->setDisplayRange(0.0, 360.0);
    p->setDefault(180.0);
    addParam(page, p);
  }
  {
    OFX::IntParamDescriptor* p = desc.defineIntParam("blurSamples");
    p->setLabels("Samples", "Samples", "Blur Samples");
    p->setHint("Taps used for motion blur and start blur. Higher is smoother but slower.");
    p->setRange(2, 64);
    p->setDisplayRange(2, 32);
    p->setDefault(8);
    addParam(page, p);
  }
  {
    OFX::BooleanParamDescriptor* p = desc.defineBooleanParam("adaptiveSamples");
    p->setLabels("Adaptive Samples", "Adaptive", "Adaptive Samples");
    p->setHint(
        "Spend taps in proportion to how much the frame actually smears, so Samples becomes "
        "an upper bound rather than a fixed cost. A settled title costs one tap however high "
        "Samples is set.");
    p->setDefault(true);
    addParam(page, p);
  }
  {
    OFX::DoubleParamDescriptor* p = desc.defineDoubleParam("pixelsPerSample");
    p->setLabels("Sample Density", "Density", "Pixels Per Sample");
    p->setHint(
        "Pixels of smear each adaptive tap covers. Lower is smoother and slower. Ignored "
        "when Adaptive Samples is off.");
    p->setRange(0.25, 16.0);
    p->setDisplayRange(0.5, 8.0);
    p->setDefault(2.0);
    addParam(page, p);
  }
}

OFX::ImageEffect* TextAnimatorFactory::createInstance(OfxImageEffectHandle handle,
                                                      OFX::ContextEnum) {
  return new TextAnimatorPlugin(handle);
}

}  // namespace

void OFX::Plugin::getPluginIDs(OFX::PluginFactoryArray& ids) {
  static TextAnimatorFactory factory(kPluginIdentifier, 1, 0);
  ids.push_back(&factory);
}
