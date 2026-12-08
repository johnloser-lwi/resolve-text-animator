// The panel's preview engine: the plugin's own core (layout, segmentation,
// animation, CPU drawing) compiled for the browser. workflow/js/engine.js
// drives it; tools/engine/build.sh builds it into workflow/engine/.
//
// A layer is a set of controls by name, as the panel reads them from Fusion
// (colours as four inputs, points as "x,y"); src/title.h turns them into a
// frame exactly as the plugin does.
#include <algorithm>
#include <cstdio>
#include <cstdint>
#include <cstdlib>
#include <map>
#include <memory>
#include <string>
#include <unordered_map>
#include <vector>

#include <emscripten.h>

#include "animator.h"
#include "compositor.h"
#include "text_engine.h"
#include "title.h"

namespace {

struct Controls {
  std::unordered_map<std::string, std::string> v;

  const std::string* find(const std::string& k) const {
    auto it = v.find(k);
    return it == v.end() ? nullptr : &it->second;
  }
  double num(const std::string& k) const {
    const std::string* s = find(k);
    return s ? std::atof(s->c_str()) : 0.0;
  }
  // As OFX hands them over: Fusion's numbers are doubles, rounded for a whole one.
  int whole(const std::string& k) const {
    const double d = num(k);
    return int(d < 0 ? d - 0.5 : d + 0.5);
  }
  bool flag(const std::string& k) const { return whole(k) != 0; }
  int choice(const std::string& k, int last) const { return std::clamp(whole(k), 0, last); }
  std::string str(const std::string& k) const {
    const std::string* s = find(k);
    return s ? *s : std::string();
  }
  void point(const std::string& k, float* x, float* y) const {
    if (const std::string* s = find(k)) std::sscanf(s->c_str(), "%f,%f", x, y);
  }
  rta::TextColor color(const std::string& k) const {
    return rta::TextColor{float(num(k + "Red")), float(num(k + "Green")), float(num(k + "Blue")),
                          float(num(k + "Alpha"))};
  }
};

struct Layer {
  Controls c;
  rta::TextSettings text;
  rta::TitleParams params;
  bool textOn = true;
  std::shared_ptr<const rta::TextRaster> raster;
  std::shared_ptr<const rta::TextRaster> laid;  // ta_chars's, at its own size
  std::map<int, rta::Segmentation> segs;  // by group mode
};

std::map<int, Layer> layers;
int W = 0, H = 0;
std::vector<float> page, comp;
std::vector<uint8_t> out8;
std::string text;
int box[4];

std::string field(const char*& p, char end) {
  std::string s;
  while (*p && *p != end) s += *p++;
  if (*p) ++p;
  return s;
}

const rta::Segmentation* segOf(Layer& l, rta::GroupMode m) {
  auto it = l.segs.find(int(m));
  if (it == l.segs.end()) {
    rta::DetectParams d = l.params.det;
    d.mode = m;
    it = l.segs.emplace(int(m), rta::segmentText(*l.raster, d)).first;
  }
  return &it->second;
}

template <class Pixels>
void addBox(const Pixels& px) {
  for (int y = 0; y < H; ++y) {
    const float* row = px.data() + size_t(y) * W * 4;
    for (int x = 0; x < W; ++x) {
      if (row[x * 4 + 3] <= 8.0f / 255.0f) continue;
      box[0] = std::min(box[0], x);
      box[2] = std::max(box[2], x + 1);
      box[1] = std::min(box[1], y);
      box[3] = y + 1;
    }
  }
}

// Puts `src` (premultiplied) over the page.
template <class Pixels>
void over(const Pixels& src) {
  const size_t n = src.size();
  for (size_t p = 0; p < n; p += 4) {
    const float a = src[p + 3];
    if (a <= 0.0f) continue;
    for (int c = 0; c < 4; ++c) page[p + c] = src[p + c] + page[p + c] * (1.0f - a);
  }
}

}  // namespace

extern "C" {

// Fonts. The list is made once by looking in folders (the panel's main
// process, which can read them) and then given to the window's engine.
// One face a line: family, style, path, index, tab-separated.
EMSCRIPTEN_KEEPALIVE const char* ta_scan(const char* folders) {
  std::vector<std::string> dirs;
  for (const char* p = folders; *p;) dirs.push_back(field(p, '\n'));
  text.clear();
  for (const rta::FontFace& f : rta::scanFonts(dirs))
    text += f.family + "\t" + f.style + "\t" + f.path + "\t" + std::to_string(f.index) + "\n";
  return text.c_str();
}
EMSCRIPTEN_KEEPALIVE int ta_fonts(const char* list) {
  std::vector<rta::FontFace> faces;
  for (const char* p = list; *p;) {
    rta::FontFace f;
    f.family = field(p, '\t');
    f.style = field(p, '\t');
    f.path = field(p, '\t');
    f.index = std::atoi(field(p, '\n').c_str());
    faces.push_back(f);
  }
  const int n = int(faces.size());
  rta::setInstalledFonts(std::move(faces));
  return n;
}
// Files drawing wanted and did not have (fonts, bullet pictures), one a line.
EMSCRIPTEN_KEEPALIVE const char* ta_missing() {
  text.clear();
  for (const std::string& f : rta::missingFiles()) text += f + "\n";
  return text.c_str();
}
// The files arrived: what was drawn without them is drawn again.
EMSCRIPTEN_KEEPALIVE void ta_redraw() {
  for (auto& [id, l] : layers) {
    l.raster.reset();
    l.laid.reset();
    l.segs.clear();
  }
}

// Character styling after the text was edited (what the plugin does itself when
// its Text changes): `styles` for `before`, as it belongs to `after`.
EMSCRIPTEN_KEEPALIVE const char* ta_restyle(const char* before, const char* after, const char* styles) {
  text = rta::encodeStyles(
      rta::remapStyles(before, after, rta::decodeStyles(styles, rta::decodeUtf8(before).size())));
  return text.c_str();
}
EMSCRIPTEN_KEEPALIVE const char* ta_default_font() {
  text = rta::defaultFontFamily();
  return text.c_str();
}

// A layer's controls: name and value, separated by \x1f, ended by \x1e.
EMSCRIPTEN_KEEPALIVE void ta_layer(int id, const char* controls) {
  Layer& l = layers[id];
  l.c.v.clear();
  for (const char* p = controls; *p;) {
    const std::string k = field(p, '\x1f');
    l.c.v[k] = field(p, '\x1e');
  }
  l.textOn = l.c.flag("textEnable");
  l.text = rta::TextSettings();
  l.text.family = l.c.str("fontFamily");
  l.text.style = l.c.str("fontStyle");
  rta::readTextSettings(l.c, &l.text);
  l.params = rta::TitleParams();
  rta::readTitleParams(l.c, &l.params);
  l.segs.clear();
}
EMSCRIPTEN_KEEPALIVE void ta_forget(int id) { layers.erase(id); }

EMSCRIPTEN_KEEPALIVE void ta_begin(int w, int h) {
  W = w;
  H = h;
  page.assign(size_t(w) * h * 4, 0.0f);
  comp.resize(page.size());
}

// Draws a layer over what is there. `frames`: from the clip's start; `length`:
// the clip's, or under 0 if unknown; `pixelScale`: this picture's pixels per
// timeline pixel. Answers the box it drew in (x1, y1, x2, y2), or null.
EMSCRIPTEN_KEEPALIVE const int* ta_draw(int id, double frames, double length, double pixelScale) {
  auto it = layers.find(id);
  if (it == layers.end() || !it->second.textOn) return nullptr;
  Layer& l = it->second;
  if (!l.raster || l.raster->key != rta::textRasterKey(l.text, W, H)) {
    l.raster = rta::renderText(l.text, W, H);
    l.segs.clear();
  }
  box[0] = W;
  box[1] = H;
  box[2] = box[3] = 0;
  if (!l.raster->under.empty()) {
    over(l.raster->under);
    addBox(l.raster->under);
  }
  const rta::TitleParams& p = l.params;
  rta::TitleSegments segs;
  segs.in = segOf(l, p.det.mode);
  if (!segs.in->empty()) {
    if (p.anim.enableOut) segs.out = segOf(l, p.outMode);
    if (p.spacing.needsPerCharacter() && p.det.mode != rta::GroupMode::Object)
      segs.chars = segOf(l, rta::GroupMode::Character);
    rta::TitleTime when;
    when.frames = frames;
    when.clipLength = length;
    when.haveLength = length > 0.0;
    const double own = l.c.num("clipLengthOverride");
    if (own > 0.0) {
      when.clipLength = own;
      when.haveLength = true;
    }
    const rta::FramePlan plan = rta::planFrame(p, segs, when, H, pixelScale);
    const rta::ImageView dst{comp.data(), W, H, std::ptrdiff_t(W) * 4};
    rta::compositeGroups(dst, l.raster->glyphView(), *plan.unitSeg, plan.drawTaps(), plan.taps,
                         rta::RectI{0, 0, W, H}, plan.pivotData());
    over(comp);
    addBox(comp);
  }
  return box[2] > box[0] ? box : nullptr;
}

// Where a layer's characters sit at rest (as laid out, before any animation
// moves them) in a w x h frame: a count, then for each visible character its
// place in the text (code points), the pen's left and right, the baseline and
// the em size, as fractions of the frame (x right, y down). Lays the text out
// without drawing the title, and keeps it for the next ask.
EMSCRIPTEN_KEEPALIVE const float* ta_chars(int id, int w, int h) {
  static std::vector<float> at;
  auto it = layers.find(id);
  if (it == layers.end() || w <= 0 || h <= 0) return nullptr;
  Layer& l = it->second;
  if (!l.laid || l.laid->key != rta::textRasterKey(l.text, w, h)) l.laid = rta::renderText(l.text, w, h);
  at.assign(1, 0.0f);
  for (const rta::LaidChar& c : l.laid->chars) {
    if (c.visibleIndex < 0) continue;
    at.insert(at.end(), {float(c.textIndex), c.x / w, (c.x + c.advance) / w, c.baseline / h, c.emPx / h});
    at[0] += 1.0f;
  }
  return at.data();
}

// The page as straight-alpha RGBA, 8-bit.
EMSCRIPTEN_KEEPALIVE const uint8_t* ta_end() {
  out8.resize(page.size());
  for (size_t p = 0; p < page.size(); p += 4) {
    const float a = page[p + 3];
    if (a <= 0.0f) {
      out8[p] = out8[p + 1] = out8[p + 2] = out8[p + 3] = 0;
      continue;
    }
    const float k = 255.0f / a;
    for (int c = 0; c < 3; ++c)
      out8[p + c] = uint8_t(std::min(255.0f, std::max(0.0f, page[p + c] * k + 0.5f)));
    out8[p + 3] = uint8_t(std::min(255.0f, a * 255.0f + 0.5f));
  }
  return out8.data();
}

}  // extern "C"
