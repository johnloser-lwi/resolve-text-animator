#include "text_engine.h"

#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cwctype>
#include <filesystem>
#include <fstream>
#include <map>
#include <mutex>
#include <set>
#include <sstream>
#include <unordered_map>

// Static, so its symbols stay inside this file: the host may load other
// plugins that carry their own copy.
#define STBTT_STATIC
#define STB_TRUETYPE_IMPLEMENTATION
#include "stb_truetype.h"
// Image bullets: PNG, JPEG and the like, static for the same reason.
#define STB_IMAGE_STATIC
#define STB_IMAGE_IMPLEMENTATION
#include "stb_image.h"

namespace rta {
namespace {

// ================================================================== text utils

void appendUtf8(std::string& out, uint32_t cp) {
  if (cp < 0x80) {
    out += char(cp);
  } else if (cp < 0x800) {
    out += char(0xC0 | (cp >> 6));
    out += char(0x80 | (cp & 0x3F));
  } else if (cp < 0x10000) {
    out += char(0xE0 | (cp >> 12));
    out += char(0x80 | ((cp >> 6) & 0x3F));
    out += char(0x80 | (cp & 0x3F));
  } else {
    out += char(0xF0 | (cp >> 18));
    out += char(0x80 | ((cp >> 12) & 0x3F));
    out += char(0x80 | ((cp >> 6) & 0x3F));
    out += char(0x80 | (cp & 0x3F));
  }
}

bool isLineBreak(uint32_t cp) { return cp == '\n' || cp == 0x2028 || cp == 0x2029; }

std::string lower(std::string s) {
  for (char& c : s) c = char(std::tolower(static_cast<unsigned char>(c)));
  return s;
}

// =================================================================== fonts

uint16_t be16(const unsigned char* p) { return uint16_t((p[0] << 8) | p[1]); }
uint32_t be32(const unsigned char* p) {
  return (uint32_t(p[0]) << 24) | (uint32_t(p[1]) << 16) | (uint32_t(p[2]) << 8) | uint32_t(p[3]);
}

bool readAt(std::ifstream& f, uint64_t off, std::vector<unsigned char>& buf, size_t n) {
  buf.resize(n);
  f.clear();
  f.seekg(std::streamoff(off));
  if (!f) return false;
  f.read(reinterpret_cast<char*>(buf.data()), std::streamsize(n));
  return size_t(f.gcount()) == n;
}

// A name-table string as UTF-8. Platforms 0 and 3 store UTF-16BE; platform 1
// (Mac) stores an 8-bit encoding that is ASCII for every name worth listing.
std::string nameString(const unsigned char* p, size_t len, int platform) {
  std::string out;
  if (platform == 1) {
    for (size_t i = 0; i < len; ++i) out += p[i] < 0x80 ? char(p[i]) : '?';
    return out;
  }
  for (size_t i = 0; i + 1 < len; i += 2) {
    uint32_t cp = be16(p + i);
    if (cp >= 0xD800 && cp < 0xDC00 && i + 3 < len) {
      const uint32_t lo = be16(p + i + 2);
      if (lo >= 0xDC00 && lo < 0xE000) {
        cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
        i += 2;
      }
    }
    appendUtf8(out, cp);
  }
  return out;
}

// The best string for one name ID: English on Windows' platform first, as every
// font tool does, then any Unicode string, then the Mac one.
std::string pickName(const std::vector<unsigned char>& table, int nameId) {
  if (table.size() < 6) return {};
  const int count = be16(&table[2]);
  const size_t strings = be16(&table[4]);
  int bestScore = -1;
  std::string best;
  for (int i = 0; i < count; ++i) {
    const size_t r = 6 + size_t(i) * 12;
    if (r + 12 > table.size()) break;
    const int platform = be16(&table[r]);
    const int encoding = be16(&table[r + 2]);
    const int language = be16(&table[r + 4]);
    const int id = be16(&table[r + 6]);
    const size_t len = be16(&table[r + 8]);
    const size_t off = strings + be16(&table[r + 10]);
    if (id != nameId || off + len > table.size()) continue;
    int score = -1;
    if (platform == 3 && (encoding == 1 || encoding == 10)) score = language == 0x409 ? 4 : 3;
    else if (platform == 0) score = 2;
    else if (platform == 1 && encoding == 0 && language == 0) score = 1;
    if (score > bestScore) {
      const std::string s = nameString(&table[off], len, platform);
      if (s.empty()) continue;
      bestScore = score;
      best = s;
    }
  }
  return best;
}

// The faces in one font file, from the name table alone. Faces with no outline
// table (bitmap-only, colour-only) are skipped: there is nothing to draw.
void scanFile(const std::string& path, std::vector<FontFace>& out) {
  std::ifstream f(path, std::ios::binary);
  if (!f) return;
  std::vector<unsigned char> buf;
  if (!readAt(f, 0, buf, 12)) return;
  std::vector<uint32_t> offsets;
  if (be32(&buf[0]) == 0x74746366u) {  // 'ttcf'
    const uint32_t n = std::min<uint32_t>(be32(&buf[8]), 64);
    std::vector<unsigned char> o;
    if (!readAt(f, 12, o, size_t(n) * 4)) return;
    for (uint32_t i = 0; i < n; ++i) offsets.push_back(be32(&o[size_t(i) * 4]));
  } else {
    offsets.push_back(0);
  }
  for (size_t fi = 0; fi < offsets.size(); ++fi) {
    std::vector<unsigned char> head;
    if (!readAt(f, offsets[fi], head, 12)) continue;
    const int numTables = std::min<int>(be16(&head[4]), 128);
    std::vector<unsigned char> dir;
    if (!readAt(f, offsets[fi] + 12, dir, size_t(numTables) * 16)) continue;
    uint32_t nameOff = 0, nameLen = 0;
    bool outlines = false;
    for (int t = 0; t < numTables; ++t) {
      const unsigned char* r = &dir[size_t(t) * 16];
      const uint32_t tag = be32(r);
      if (tag == 0x6E616D65u) {  // 'name'
        nameOff = be32(r + 8);
        nameLen = be32(r + 12);
      }
      if (tag == 0x676C7966u || tag == 0x43464620u) outlines = true;  // 'glyf', 'CFF '
    }
    if (!outlines || nameLen == 0 || nameLen > (1u << 20)) continue;
    std::vector<unsigned char> table;
    if (!readAt(f, nameOff, table, nameLen)) continue;
    FontFace face;
    face.family = pickName(table, 16);
    if (face.family.empty()) face.family = pickName(table, 1);
    face.style = pickName(table, 17);
    if (face.style.empty()) face.style = pickName(table, 2);
    if (face.style.empty()) face.style = "Regular";
    // Names starting with a dot are the system's private UI faces on macOS.
    if (face.family.empty() || face.family[0] == '.' || face.family == "LastResort") continue;
    face.path = path;
    face.index = int(fi);
    out.push_back(face);
  }
}

std::vector<std::string> fontDirectories() {
  std::vector<std::string> dirs;
  auto env = [](const char* k) -> std::string {
    const char* v = std::getenv(k);
    return v ? std::string(v) : std::string();
  };
#if defined(_WIN32)
  const std::string win = env("WINDIR");
  dirs.push_back((win.empty() ? std::string("C:\\Windows") : win) + "\\Fonts");
  const std::string local = env("LOCALAPPDATA");
  if (!local.empty()) dirs.push_back(local + "\\Microsoft\\Windows\\Fonts");
  // Adobe Fonts activated from Creative Cloud: plain font files, no
  // extension, kept here rather than installed.
  const std::string roaming = env("APPDATA");
  if (!roaming.empty()) dirs.push_back(roaming + "\\Adobe\\CoreSync\\plugins\\livetype\\r");
#elif defined(__APPLE__)
  dirs.push_back("/System/Library/Fonts");
  dirs.push_back("/Library/Fonts");
  const std::string home = env("HOME");
  if (!home.empty()) {
    dirs.push_back(home + "/Library/Fonts");
    // Adobe Fonts activated from Creative Cloud: hidden .otf files that the
    // Creative Cloud app hands to the system itself, never installed in a
    // font folder. (.e holds encrypted copies, .t previews; neither is used.)
    dirs.push_back(home + "/Library/Application Support/Adobe/CoreSync/plugins/livetype/.r");
  }
#else
  dirs.push_back("/usr/share/fonts");
  dirs.push_back("/usr/local/share/fonts");
  const std::string home = env("HOME");
  if (!home.empty()) {
    dirs.push_back(home + "/.fonts");
    dirs.push_back(home + "/.local/share/fonts");
  }
#endif
  return dirs;
}

bool isRegularStyle(const std::string& style) {
  const std::string s = lower(style);
  return s == "regular" || s == "roman" || s == "book" || s == "normal" || s == "plain" ||
         s == "standard";
}

// TrueType, OpenType (CFF), Apple 'true' or a collection.
bool hasFontSignature(const std::string& path) {
  std::ifstream f(path, std::ios::binary);
  std::vector<unsigned char> b;
  if (!f || !readAt(f, 0, b, 4)) return false;
  const uint32_t tag = be32(&b[0]);
  return tag == 0x00010000u || tag == 0x4F54544Fu || tag == 0x74727565u || tag == 0x74746366u;
}

std::vector<FontFace> scanAll(const std::vector<std::string>& directories) {
  namespace fs = std::filesystem;
  std::vector<FontFace> faces;
  for (const std::string& d : directories) {
    std::error_code ec;
    if (!fs::is_directory(d, ec)) continue;
    fs::recursive_directory_iterator it(d, fs::directory_options::skip_permission_denied, ec), end;
    for (; !ec && it != end; it.increment(ec)) {
      // This runs while the host describes the plugin, so nothing here may
      // throw out: on Windows a path outside the system code page throws when
      // made a std::string, and that would take the host down at launch. Such a
      // font is skipped instead.
      try {
        if (it.depth() > 4) {
          it.disable_recursion_pending();
          continue;
        }
        std::error_code fe;
        if (!it->is_regular_file(fe)) continue;
        const std::string ext = lower(it->path().extension().string());
        if (ext.empty()) {
          // (Adobe's font files on Windows have no extension: a font is known
          // by its first four bytes.)
          if (!hasFontSignature(it->path().string())) continue;
        } else if (ext != ".ttf" && ext != ".otf" && ext != ".ttc" && ext != ".otc") {
          continue;
        }
        scanFile(it->path().string(), faces);
      } catch (...) {
      }
    }
  }
  std::sort(faces.begin(), faces.end(), [](const FontFace& a, const FontFace& b) {
    const std::string fa = lower(a.family), fb = lower(b.family);
    if (fa != fb) return fa < fb;
    const bool ra = isRegularStyle(a.style), rb = isRegularStyle(b.style);
    if (ra != rb) return ra;
    return lower(a.style) < lower(b.style);
  });
  // One face per family and style; the first file found wins.
  std::vector<FontFace> unique;
  for (const FontFace& f : faces)
    if (unique.empty() || lower(unique.back().family) != lower(f.family) ||
        lower(unique.back().style) != lower(f.style))
      unique.push_back(f);
  return unique;
}

// -------------------------------------------------------------- loading

struct LoadedFont {
  std::vector<unsigned char> data;
  stbtt_fontinfo info{};
  int ascent = 0, descent = 0, lineGap = 0;  // font units
  int xHeight = 0, capHeight = 0;            // font units, measured from x and H
  std::string key;
};

std::mutex& fontMutex() {
  static std::mutex m;
  return m;
}

// Files asked for and not there (missingFiles).
std::set<std::string>& missing() {
  static auto* s = new std::set<std::string>();
  return *s;
}
void noteMissing(const std::string& path) {
  std::lock_guard<std::mutex> lock(fontMutex());
  missing().insert(path);
}

std::shared_ptr<const LoadedFont> loadFace(const FontFace& face) {
  const std::string key = face.path + "#" + std::to_string(face.index);
  static auto* cache = new std::map<std::string, std::shared_ptr<const LoadedFont>>();
  {
    std::lock_guard<std::mutex> lock(fontMutex());
    auto it = cache->find(key);
    if (it != cache->end()) return it->second;
  }
  auto f = std::make_shared<LoadedFont>();
  f->key = key;
  std::ifstream in(face.path, std::ios::binary);
  if (!in) {
    noteMissing(face.path);
    return nullptr;
  }
  f->data.assign(std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>());
  const int offset = stbtt_GetFontOffsetForIndex(f->data.data(), face.index);
  if (offset < 0 || !stbtt_InitFont(&f->info, f->data.data(), offset)) return nullptr;
  stbtt_GetFontVMetrics(&f->info, &f->ascent, &f->descent, &f->lineGap);
  {
    int x0 = 0, y0 = 0, x1 = 0, y1 = 0;
    f->xHeight = stbtt_GetCodepointBox(&f->info, 'x', &x0, &y0, &x1, &y1) && y1 > 0 ? y1 : f->ascent / 2;
    f->capHeight = stbtt_GetCodepointBox(&f->info, 'H', &x0, &y0, &x1, &y1) && y1 > 0 ? y1 : f->ascent * 7 / 10;
  }
  std::lock_guard<std::mutex> lock(fontMutex());
  auto& slot = (*cache)[key];
  if (!slot) slot = f;
  return slot;
}

// Whose fonts these are: this machine's -- or, for a host given its list
// (setInstalledFonts), the machine the list came from.
enum class FontHost { Windows, Mac, Other };
FontHost fontHost() {
#if defined(_WIN32)
  return FontHost::Windows;
#elif defined(__APPLE__)
  return FontHost::Mac;
#else
  for (const FontFace& f : installedFonts()) {
    if (f.path.compare(0, 8, "/System/") == 0) return FontHost::Mac;
    if (f.path.size() > 1 && f.path[1] == ':') return FontHost::Windows;
  }
  return FontHost::Other;
#endif
}

// Where to look for a character the chosen font does not have.
std::vector<std::string> fallbackFamilies() {
  switch (fontHost()) {
    case FontHost::Windows:
      return {"Segoe UI", "Segoe UI Symbol", "Microsoft YaHei", "Yu Gothic", "Malgun Gothic",
              "Arial Unicode MS"};
    case FontHost::Mac:
      return {"Helvetica Neue", "Apple Symbols", "Arial Unicode MS", "PingFang SC", "Hiragino Sans",
              "Apple SD Gothic Neo"};
    default:
      return {"DejaVu Sans", "Noto Sans", "Noto Sans CJK SC"};
  }
}

// ==================================================================== glyph cache
//
// Rasterising is cheap; the distance field behind an outline is not -- stb
// measures every pixel against every edge, which for a large glyph is tens of
// milliseconds. Both are kept, keyed by everything they depend on, so animating
// a colour or a shadow redraws nothing but the composite.

struct GlyphBitmap {
  int x = 0, y = 0, w = 0, h = 0;  // offset from the glyph origin, size
  std::vector<unsigned char> pixels;
};

struct GlyphKey {
  const LoadedFont* font;
  int glyph;
  uint32_t scaleBits;
  int pad;  // 0: coverage; >0: distance field with this padding
  bool operator==(const GlyphKey& o) const {
    return font == o.font && glyph == o.glyph && scaleBits == o.scaleBits && pad == o.pad;
  }
};
struct GlyphKeyHash {
  size_t operator()(const GlyphKey& k) const {
    return std::hash<const void*>()(k.font) ^ (size_t(k.glyph) * 0x9E3779B1u) ^
           (size_t(k.scaleBits) << 1) ^ (size_t(k.pad) << 7);
  }
};

constexpr size_t kGlyphCacheBudget = size_t(96) << 20;

struct GlyphCache {
  std::mutex mutex;
  std::unordered_map<GlyphKey, std::shared_ptr<const GlyphBitmap>, GlyphKeyHash> map;
  size_t bytes = 0;
};
GlyphCache& glyphCache() {
  static auto* c = new GlyphCache();
  return *c;
}

uint32_t floatBits(float f) {
  uint32_t u;
  std::memcpy(&u, &f, 4);
  return u;
}

// Fonts stay loaded for the life of the process, so their addresses are stable
// cache keys.
std::shared_ptr<const GlyphBitmap> glyphBitmap(const LoadedFont& font, int glyph, float scale,
                                               int pad) {
  const GlyphKey key{&font, glyph, floatBits(scale), pad};
  GlyphCache& c = glyphCache();
  {
    std::lock_guard<std::mutex> lock(c.mutex);
    auto it = c.map.find(key);
    if (it != c.map.end()) return it->second;
  }
  auto bm = std::make_shared<GlyphBitmap>();
  if (pad == 0) {
    int x0 = 0, y0 = 0, x1 = 0, y1 = 0;
    stbtt_GetGlyphBitmapBox(&font.info, glyph, scale, scale, &x0, &y0, &x1, &y1);
    bm->x = x0;
    bm->y = y0;
    bm->w = std::max(0, x1 - x0);
    bm->h = std::max(0, y1 - y0);
    if (bm->w > 0 && bm->h > 0) {
      bm->pixels.assign(size_t(bm->w) * size_t(bm->h), 0);
      stbtt_MakeGlyphBitmap(&font.info, bm->pixels.data(), bm->w, bm->h, bm->w, scale, scale,
                            glyph);
    }
  } else {
    // Outside distances only matter: 0 at the outline's far edge, the edge of the
    // glyph at kOnEdge. The scale spends the 8 bits on exactly that range.
    const unsigned char kOnEdge = 220;
    const float distScale = float(kOnEdge) / float(pad);
    int w = 0, h = 0, xo = 0, yo = 0;
    unsigned char* sdf =
        stbtt_GetGlyphSDF(&font.info, scale, glyph, pad, kOnEdge, distScale, &w, &h, &xo, &yo);
    if (sdf) {
      bm->x = xo;
      bm->y = yo;
      bm->w = w;
      bm->h = h;
      bm->pixels.assign(sdf, sdf + size_t(w) * size_t(h));
      stbtt_FreeSDF(sdf, nullptr);
    }
  }
  std::lock_guard<std::mutex> lock(c.mutex);
  if (c.bytes > kGlyphCacheBudget) {  // crude, but bounded: start over
    c.map.clear();
    c.bytes = 0;
  }
  auto& slot = c.map[key];
  if (!slot) {
    slot = bm;
    c.bytes += bm->pixels.size() + sizeof(GlyphBitmap);
  }
  return slot;
}

// ================================================================= layout

struct Item {
  uint32_t cp = 0;
  int textIndex = 0;
  bool space = false;
  bool lineBreak = false;
  float emPx = 0.0f;
  TextColor color;
  float tracking = 0.0f;  // em
  float baseline = 0.0f;  // em, up
  std::shared_ptr<const LoadedFont> font;
  int glyph = 0;
  float scale = 0.0f;
  float advance = 0.0f;
  float x = 0.0f;  // within its line
};

std::shared_ptr<const LoadedFont> fontFor(const std::string& family, const std::string& style) {
  const FontFace* f = findFace(family, style);
  return f ? loadFace(*f) : nullptr;
}

// Box blur, three passes of the same width, in place over a w x h float tile.
void blurTile(std::vector<float>& a, int w, int h, float radius) {
  const int r = int(std::lround(radius / 3.0f));
  if (r <= 0 || w <= 0 || h <= 0) return;
  std::vector<float> tmp(a.size());
  auto pass = [&](const std::vector<float>& in, std::vector<float>& out, bool horiz) {
    const int n = horiz ? w : h, lines = horiz ? h : w;
    const float inv = 1.0f / float(2 * r + 1);
    for (int l = 0; l < lines; ++l) {
      auto at = [&](int i) -> float {
        if (i < 0 || i >= n) return 0.0f;
        return horiz ? in[size_t(l) * w + i] : in[size_t(i) * w + l];
      };
      float sum = 0.0f;
      for (int i = -r; i <= r; ++i) sum += at(i);
      for (int i = 0; i < n; ++i) {
        (horiz ? out[size_t(l) * w + i] : out[size_t(i) * w + l]) = sum * inv;
        sum += at(i + r + 1) - at(i - r);
      }
    }
  };
  for (int k = 0; k < 3; ++k) {
    pass(a, tmp, true);
    pass(tmp, a, false);
  }
}

// Signed distance from p to a rounded rectangle (negative inside).
float roundedBoxDistance(float px, float py, float cx, float cy, float hw, float hh, float r) {
  const float qx = std::fabs(px - cx) - (hw - r);
  const float qy = std::fabs(py - cy) - (hh - r);
  const float ox = std::max(qx, 0.0f), oy = std::max(qy, 0.0f);
  return std::sqrt(ox * ox + oy * oy) + std::min(std::max(qx, qy), 0.0f) - r;
}

void fnv(uint64_t& h, const void* p, size_t n) {
  const unsigned char* b = static_cast<const unsigned char*>(p);
  for (size_t i = 0; i < n; ++i) h = (h ^ b[i]) * 1099511628211ull;
}
template <class T>
void fnvv(uint64_t& h, const T& v) {
  fnv(h, &v, sizeof(v));
}
void fnvs(uint64_t& h, const std::string& s) {
  fnv(h, s.data(), s.size());
  fnvv(h, uint64_t(s.size()));
}

std::string escape(const std::string& s) {
  std::string out;
  for (char c : s) {
    if (c == '%' || c == ';' || c == '|' || c == '=' || c == ':') {
      char buf[4];
      std::snprintf(buf, sizeof(buf), "%%%02X", static_cast<unsigned char>(c));
      out += buf;
    } else {
      out += c;
    }
  }
  return out;
}

std::string unescape(const std::string& s) {
  std::string out;
  for (size_t i = 0; i < s.size(); ++i) {
    if (s[i] == '%' && i + 2 < s.size()) {
      out += char(std::strtol(s.substr(i + 1, 2).c_str(), nullptr, 16));
      i += 2;
    } else {
      out += s[i];
    }
  }
  return out;
}

std::string fmt(float v) {
  char buf[32];
  std::snprintf(buf, sizeof(buf), "%.6g", double(v));
  return buf;
}

}  // namespace

// ============================================================ public: fonts

namespace {
// The list setInstalledFonts gave, if any.
std::vector<FontFace>*& givenFonts() {
  static std::vector<FontFace>* f = nullptr;
  return f;
}
}  // namespace

void setInstalledFonts(std::vector<FontFace> faces) {
  // (Never freed: findFace hands out pointers into it.)
  givenFonts() = new std::vector<FontFace>(std::move(faces));
}

std::vector<FontFace> scanFonts(const std::vector<std::string>& directories) {
  return scanAll(directories);
}

std::vector<std::string> missingFiles() {
  std::lock_guard<std::mutex> lock(fontMutex());
  std::vector<std::string> out(missing().begin(), missing().end());
  missing().clear();
  return out;
}

const std::vector<FontFace>& installedFonts() {
  if (givenFonts()) return *givenFonts();
  // Belt and braces for the same reason as in scanAll: an empty list is a Font
  // dropdown with nothing in it, an exception here is a host that will not start.
  static const std::vector<FontFace>* faces = [] {
    try {
      return new std::vector<FontFace>(scanAll(fontDirectories()));
    } catch (...) {
      return new std::vector<FontFace>();
    }
  }();
  return *faces;
}

std::vector<std::string> fontFamilies() {
  std::vector<std::string> out;
  for (const FontFace& f : installedFonts())
    if (out.empty() || out.back() != f.family) out.push_back(f.family);
  return out;
}

std::vector<std::string> fontStyles(const std::string& family) {
  std::vector<std::string> out;
  const std::string want = lower(family);
  for (const FontFace& f : installedFonts())
    if (lower(f.family) == want) out.push_back(f.style);
  return out;
}

std::string defaultFontFamily() {
  std::vector<const char*> prefs;
  switch (fontHost()) {
    case FontHost::Windows: prefs = {"Arial", "Segoe UI", "Calibri"}; break;
    case FontHost::Mac: prefs = {"Helvetica Neue", "Helvetica", "Arial"}; break;
    default: prefs = {"DejaVu Sans", "Liberation Sans", "Noto Sans"}; break;
  }
  const std::vector<std::string> fams = fontFamilies();
  for (const char* p : prefs)
    for (const std::string& f : fams)
      if (lower(f) == lower(p)) return f;
  return fams.empty() ? std::string() : fams.front();
}

const FontFace* findFace(const std::string& family, const std::string& style) {
  const std::vector<FontFace>& all = installedFonts();
  auto pick = [&](const std::string& fam) -> const FontFace* {
    const std::string lf = lower(fam), ls = lower(style);
    const FontFace* first = nullptr;
    const FontFace* regular = nullptr;
    const FontFace* medium = nullptr;  // a family with no regular face (Futura) reads as Medium
    for (const FontFace& f : all) {
      if (lower(f.family) != lf) continue;
      if (!first) first = &f;
      if (!ls.empty() && lower(f.style) == ls) return &f;
      if (!regular && isRegularStyle(f.style)) regular = &f;
      if (!medium && lower(f.style) == "medium") medium = &f;
    }
    return regular ? regular : medium ? medium : first;
  };
  if (const FontFace* f = pick(family)) return f;
  if (const FontFace* f = pick(defaultFontFamily())) return f;
  return all.empty() ? nullptr : &all.front();
}

// ========================================================== public: styling

bool CharStyle::operator==(const CharStyle& o) const {
  if (set != o.set) return false;
  if ((set & kFamily) && family != o.family) return false;
  if ((set & kStyle) && style != o.style) return false;
  if ((set & kSize) && size != o.size) return false;
  if ((set & kColor) && !(color == o.color)) return false;
  if ((set & kTracking) && tracking != o.tracking) return false;
  if ((set & kBaseline) && baseline != o.baseline) return false;
  return true;
}

std::vector<uint32_t> decodeUtf8(const std::string& s) {
  std::vector<uint32_t> out;
  size_t i = 0;
  while (i < s.size()) {
    const unsigned char c = static_cast<unsigned char>(s[i]);
    int n = 0;
    uint32_t cp = 0;
    if (c < 0x80) {
      cp = c;
    } else if ((c & 0xE0) == 0xC0) {
      cp = c & 0x1F;
      n = 1;
    } else if ((c & 0xF0) == 0xE0) {
      cp = c & 0x0F;
      n = 2;
    } else if ((c & 0xF8) == 0xF0) {
      cp = c & 0x07;
      n = 3;
    } else {
      out.push_back(0xFFFD);
      ++i;
      continue;
    }
    bool ok = true;
    for (int k = 1; k <= n; ++k) {
      if (i + size_t(k) >= s.size()) {
        ok = false;
        break;
      }
      const unsigned char cc = static_cast<unsigned char>(s[i + size_t(k)]);
      if ((cc & 0xC0) != 0x80) {
        ok = false;
        break;
      }
      cp = (cp << 6) | (cc & 0x3F);
    }
    if (!ok) {
      out.push_back(0xFFFD);
      ++i;
      continue;
    }
    // "\r\n" is one break; a lone "\r" is a break too.
    if (cp == '\r') {
      if (i + 1 < s.size() && s[i + 1] == '\n') {
        ++i;
        continue;
      }
      cp = '\n';
    }
    out.push_back(cp);
    i += size_t(n) + 1;
  }
  return out;
}

bool isSpaceCodepoint(uint32_t cp) {
  return cp == ' ' || cp == '\t' || cp == '\n' || cp == '\r' || cp == 0xA0 || cp == 0x2028 ||
         cp == 0x2029 || cp == 0x200B || cp == 0x3000 || (cp >= 0x2000 && cp <= 0x200A) ||
         cp < 0x20 || cp == 0x7F;
}

std::vector<int> visibleToTextIndex(const std::string& text) {
  const std::vector<uint32_t> cps = decodeUtf8(text);
  std::vector<int> out;
  for (size_t i = 0; i < cps.size(); ++i)
    if (!isSpaceCodepoint(cps[i])) out.push_back(int(i));
  return out;
}

std::vector<int> parseCharSelection(const std::string& s) {
  std::vector<int> out;
  size_t i = 0;
  const size_t n = s.size();
  const auto number = [&](int* v) {
    if (i >= n || s[i] < '0' || s[i] > '9') return false;
    long x = 0;
    while (i < n && s[i] >= '0' && s[i] <= '9') {
      x = std::min(x * 10 + (s[i] - '0'), 1000000L);
      ++i;
    }
    *v = int(x);
    return true;
  };
  while (i < n) {
    int a = 0;
    if (!number(&a)) {
      ++i;
      continue;
    }
    size_t j = i;
    while (j < n && s[j] == ' ') ++j;
    int b = a;
    if (j < n && s[j] == '-') {
      i = j + 1;
      while (i < n && s[i] == ' ') ++i;
      if (!number(&b)) b = a;
    }
    if (b < a) std::swap(a, b);
    // A typo like 0-999999 must not allocate the world.
    b = std::min(b, a + 100000);
    for (int k = a; k <= b; ++k) out.push_back(k);
  }
  std::sort(out.begin(), out.end());
  out.erase(std::unique(out.begin(), out.end()), out.end());
  return out;
}

std::string formatCharSelection(std::vector<int> chars) {
  std::sort(chars.begin(), chars.end());
  chars.erase(std::unique(chars.begin(), chars.end()), chars.end());
  std::string out;
  char buf[32];
  for (size_t i = 0; i < chars.size();) {
    size_t j = i;
    while (j + 1 < chars.size() && chars[j + 1] == chars[j] + 1) ++j;
    if (!out.empty()) out += ", ";
    if (j - i >= 2) {
      std::snprintf(buf, sizeof(buf), "%d-%d", chars[i], chars[j]);
      out += buf;
      i = j + 1;
    } else {
      std::snprintf(buf, sizeof(buf), "%d", chars[i]);
      out += buf;
      ++i;
    }
  }
  return out;
}

std::vector<int> selectionTextPositions(const std::string& text, const std::vector<int>& chars) {
  const std::vector<int> vis = visibleToTextIndex(text);
  std::vector<int> sel;
  for (int c : chars)
    if (c >= 0 && size_t(c) < vis.size()) sel.push_back(c);
  std::sort(sel.begin(), sel.end());
  sel.erase(std::unique(sel.begin(), sel.end()), sel.end());
  std::vector<int> out;
  for (size_t i = 0; i < sel.size(); ++i) {
    const int pos = vis[size_t(sel[i])];
    // Consecutive with the previous pick: the spaces between come too.
    if (i > 0 && sel[i] == sel[i - 1] + 1)
      for (int k = vis[size_t(sel[i - 1])] + 1; k < pos; ++k) out.push_back(k);
    out.push_back(pos);
  }
  return out;
}

std::vector<CharStyle> decodeStyles(const std::string& encoded, size_t count) {
  std::vector<CharStyle> out(count);
  std::stringstream runs(encoded);
  std::string run;
  while (std::getline(runs, run, ';')) {
    const size_t colon = run.find(':');
    if (colon == std::string::npos) continue;
    int from = 0, to = -1;
    if (std::sscanf(run.substr(0, colon).c_str(), "%d-%d", &from, &to) != 2) continue;
    CharStyle st;
    std::stringstream fields(run.substr(colon + 1));
    std::string field;
    while (std::getline(fields, field, '|')) {
      const size_t eq = field.find('=');
      if (eq == std::string::npos) continue;
      const std::string k = field.substr(0, eq), v = unescape(field.substr(eq + 1));
      if (k == "font") {
        st.family = v;
        st.set |= CharStyle::kFamily;
      } else if (k == "style") {
        st.style = v;
        st.set |= CharStyle::kStyle;
      } else if (k == "size") {
        st.size = std::strtof(v.c_str(), nullptr);
        st.set |= CharStyle::kSize;
      } else if (k == "color") {
        TextColor c;
        if (std::sscanf(v.c_str(), "%f %f %f %f", &c.r, &c.g, &c.b, &c.a) == 4) {
          st.color = c;
          st.set |= CharStyle::kColor;
        }
      } else if (k == "track") {
        st.tracking = std::strtof(v.c_str(), nullptr);
        st.set |= CharStyle::kTracking;
      } else if (k == "base") {
        st.baseline = std::strtof(v.c_str(), nullptr);
        st.set |= CharStyle::kBaseline;
      }
    }
    if (st.set == 0) continue;
    for (int i = std::max(0, from); i <= to && size_t(i) < count; ++i) out[size_t(i)] = st;
  }
  return out;
}

std::string encodeStyles(const std::vector<CharStyle>& styles) {
  std::string out;
  size_t i = 0;
  while (i < styles.size()) {
    size_t j = i;
    while (j + 1 < styles.size() && styles[j + 1] == styles[i]) ++j;
    const CharStyle& st = styles[i];
    if (st.set != 0) {
      std::vector<std::string> f;
      if (st.set & CharStyle::kFamily) f.push_back("font=" + escape(st.family));
      if (st.set & CharStyle::kStyle) f.push_back("style=" + escape(st.style));
      if (st.set & CharStyle::kSize) f.push_back("size=" + fmt(st.size));
      if (st.set & CharStyle::kColor)
        f.push_back("color=" + fmt(st.color.r) + " " + fmt(st.color.g) + " " + fmt(st.color.b) +
                    " " + fmt(st.color.a));
      if (st.set & CharStyle::kTracking) f.push_back("track=" + fmt(st.tracking));
      if (st.set & CharStyle::kBaseline) f.push_back("base=" + fmt(st.baseline));
      if (!out.empty()) out += ";";
      out += std::to_string(i) + "-" + std::to_string(j) + ":";
      for (size_t k = 0; k < f.size(); ++k) out += (k ? "|" : "") + f[k];
    }
    i = j + 1;
  }
  return out;
}

std::vector<CharStyle> remapStyles(const std::string& before, const std::string& after,
                                   const std::vector<CharStyle>& styles) {
  const std::vector<uint32_t> a = decodeUtf8(before), b = decodeUtf8(after);
  std::vector<CharStyle> old = styles;
  old.resize(a.size());
  size_t pre = 0;
  while (pre < a.size() && pre < b.size() && a[pre] == b[pre]) ++pre;
  size_t suf = 0;
  while (suf < a.size() - pre && suf < b.size() - pre &&
         a[a.size() - 1 - suf] == b[b.size() - 1 - suf])
    ++suf;
  std::vector<CharStyle> out(b.size());
  for (size_t i = 0; i < pre; ++i) out[i] = old[i];
  for (size_t i = 0; i < suf; ++i) out[b.size() - 1 - i] = old[a.size() - 1 - i];
  // Typed over characters (some were replaced): the new ones take the first
  // replaced character's style, as typing over a selection does in an editor.
  // Typed inside a styled run -- the characters either side of the edit share a
  // style -- the new characters take it, as they would in any editor.
  const size_t insFrom = pre, insTo = b.size() - suf;
  if (insTo > insFrom && a.size() - suf > pre) {
    for (size_t i = insFrom; i < insTo; ++i) out[i] = old[pre];
  } else if (insTo > insFrom && pre > 0) {
    const CharStyle& left = old[pre - 1];
    const bool inside = suf == 0 ? true : old[a.size() - suf] == left;
    if (inside)
      for (size_t i = insFrom; i < insTo; ++i) out[i] = left;
  }
  return out;
}

uint64_t TextSettings::hash() const {
  uint64_t h = 1469598103934665603ull;
  fnvs(h, text);
  fnvs(h, family);
  fnvs(h, style);
  fnvv(h, size);
  fnvv(h, color);
  fnvv(h, tracking);
  fnvv(h, lineSpacing);
  fnvv(h, paragraphSpacing);
  fnvv(h, centerX);
  fnvv(h, centerY);
  fnvv(h, anchorH);
  fnvv(h, anchorV);
  fnvv(h, justify);
  fnvv(h, wrapWidth);
  fnvv(h, outline);
  fnvv(h, outlineColor);
  fnvv(h, outlineWidth);
  fnvv(h, shadow);
  fnvv(h, shadowColor);
  fnvv(h, shadowX);
  fnvv(h, shadowY);
  fnvv(h, shadowSoftness);
  fnvv(h, background);
  fnvv(h, backgroundColor);
  fnvv(h, backgroundPadding);
  fnvv(h, backgroundRadius);
  fnvv(h, backgroundPerLine);
  fnvv(h, bullets);
  if (bullets) {
    fnvv(h, bulletType);
    fnvs(h, bulletCustom);
    fnvs(h, bulletImage);
    fnvv(h, bulletStart);
    fnvv(h, bulletSize);
    fnvv(h, bulletOwnColor);
    fnvv(h, bulletColor);
    fnvv(h, bulletIndent);
    fnvv(h, bulletGap);
    fnvv(h, bulletOffsetX);
    fnvv(h, bulletOffsetY);
    fnvv(h, bulletSkipFirst);
  }
  for (const CharStyle& st : styles) {
    fnvv(h, st.set);
    if (st.set & CharStyle::kFamily) fnvs(h, st.family);
    if (st.set & CharStyle::kStyle) fnvs(h, st.style);
    fnvv(h, st.size);
    fnvv(h, st.color);
    fnvv(h, st.tracking);
    fnvv(h, st.baseline);
  }
  return h;
}

// ================================================================= marks
//
// Everything the text draws -- a character, a bullet shape, a bullet picture --
// is a Mark: coverage, an outline round it and (for a picture) its own colours,
// relative to an anchor. One compositing path (renderText's put) gives each
// the text's fill, outline and shadow, so a bullet is styled like its text.

namespace {

struct Mark {
  int x = 0, y = 0, w = 0, h = 0;  // relative to the anchor, pixels, y down
  std::vector<float> fill;         // w*h coverage, 0..1
  std::vector<float> outline;      // w*h outline coverage (under the fill too), or empty
  std::vector<float> rgb;          // w*h*3 colour premultiplied by fill, or empty: one colour
  bool empty() const { return w <= 0 || h <= 0; }
};

// The ink a mark puts down, relative to its anchor; empty if none.
RectI markInk(const Mark& m) {
  RectI r;
  for (int j = 0; j < m.h; ++j)
    for (int i = 0; i < m.w; ++i)
      if (m.fill[size_t(j) * m.w + i] > 1.0f / 255.0f) r.unionWith(RectI{m.x + i, m.y + j, m.x + i + 1, m.y + j + 1});
  return r;
}

// A glyph as a mark, anchored at its pen origin on the baseline. The outline
// comes from a distance field, so it is round at every corner and as thick
// everywhere as it says; none when outlinePx is under a quarter pixel.
Mark glyphMark(const LoadedFont& font, int glyph, float scale, float outlinePx) {
  Mark m;
  const std::shared_ptr<const GlyphBitmap> fill = glyphBitmap(font, glyph, scale, 0);
  std::shared_ptr<const GlyphBitmap> sdf;
  int pad = 0;
  if (outlinePx >= 0.25f) {
    pad = int(std::ceil(outlinePx)) + 2;
    sdf = glyphBitmap(font, glyph, scale, pad);
  }
  RectI r{fill->x, fill->y, fill->x + fill->w, fill->y + fill->h};
  if (sdf) r.unionWith(RectI{sdf->x, sdf->y, sdf->x + sdf->w, sdf->y + sdf->h});
  if (r.empty()) return m;
  m.x = r.x1;
  m.y = r.y1;
  m.w = r.width();
  m.h = r.height();
  m.fill.assign(size_t(m.w) * m.h, 0.0f);
  for (int j = 0; j < fill->h; ++j)
    for (int i = 0; i < fill->w; ++i)
      m.fill[size_t(fill->y + j - m.y) * m.w + (fill->x + i - m.x)] = fill->pixels[size_t(j) * fill->w + i] / 255.0f;
  if (sdf) {
    m.outline.assign(size_t(m.w) * m.h, 0.0f);
    const float distScale = 220.0f / float(pad);
    for (int j = 0; j < sdf->h; ++j)
      for (int i = 0; i < sdf->w; ++i) {
        const float v = float(sdf->pixels[size_t(j) * sdf->w + i]);
        const float outside = (220.0f - v) / distScale;  // pixels outside the glyph edge
        m.outline[size_t(sdf->y + j - m.y) * m.w + (sdf->x + i - m.x)] =
            std::clamp(outlinePx - outside + 0.5f, 0.0f, 1.0f);
      }
  }
  return m;
}

// ---- bullet shapes, as signed distances (pixels, negative inside)

using Pt = std::pair<float, float>;

float sdSegment(float px, float py, Pt a, Pt b) {
  const float pax = px - a.first, pay = py - a.second;
  const float bax = b.first - a.first, bay = b.second - a.second;
  const float h = std::clamp((pax * bax + pay * bay) / std::max(1e-6f, bax * bax + bay * bay), 0.0f, 1.0f);
  return std::hypot(pax - bax * h, pay - bay * h);
}

float sdPolygon(float px, float py, const std::vector<Pt>& v) {
  float d = 1e30f, sgn = 1.0f;
  const size_t n = v.size();
  for (size_t i = 0, j = n - 1; i < n; j = i, ++i) {
    d = std::min(d, sdSegment(px, py, v[j], v[i]));
    const float xi = v[i].first, yi = v[i].second, xj = v[j].first, yj = v[j].second;
    if ((yi > py) != (yj > py) && px < (xj - xi) * (py - yi) / (yj - yi) + xi) sgn = -sgn;
  }
  return sgn * d;
}

float sdPolyline(float px, float py, const std::vector<Pt>& v) {
  float d = 1e30f;
  for (size_t i = 1; i < v.size(); ++i) d = std::min(d, sdSegment(px, py, v[i - 1], v[i]));
  return d;
}

float sdBox(float px, float py, float hw, float hh) {
  const float qx = std::fabs(px) - hw, qy = std::fabs(py) - hh;
  return std::hypot(std::max(qx, 0.0f), std::max(qy, 0.0f)) + std::min(std::max(qx, qy), 0.0f);
}

std::vector<Pt> diamondPts(float r) { return {{0.0f, -r}, {r, 0.0f}, {0.0f, r}, {-r, 0.0f}}; }

// A shape's distance at (x, y) from its centre, for a unit u: the text's
// x-height times the bullet's size. Proportions are chosen so the shapes look
// alike in weight next to each other and next to lowercase letters.
float shapeDistance(BulletType t, float x, float y, float u) {
  const float stroke = std::max(0.9f, 0.1f * u);  // hollow shapes' line
  switch (t) {
    case BulletType::Disc:
      return std::hypot(x, y) - 0.3f * u;
    case BulletType::Circle:
      return std::fabs(std::hypot(x, y) - (0.32f * u - stroke * 0.5f)) - stroke * 0.5f;
    case BulletType::Square:
      return sdBox(x, y, 0.26f * u, 0.26f * u);
    case BulletType::HollowSquare: {
      const float a = 0.29f * u - stroke * 0.5f;
      return std::fabs(sdBox(x, y, a, a)) - stroke * 0.5f;
    }
    case BulletType::Diamond:
      return sdPolygon(x, y, diamondPts(0.36f * u));
    case BulletType::HollowDiamond: {
      const float r = 0.4f * u - stroke * 0.5f * 1.41421356f;
      return std::fabs(sdPolygon(x, y, diamondPts(r))) - stroke * 0.5f;
    }
    case BulletType::Triangle:
      return sdPolygon(x, y, {{-0.24f * u, -0.3f * u}, {0.3f * u, 0.0f}, {-0.24f * u, 0.3f * u}});
    case BulletType::Star: {
      std::vector<Pt> v;
      for (int k = 0; k < 10; ++k) {
        const float a = -1.5707963f + float(k) * 0.62831853f;
        const float r = (k % 2 ? 0.17f : 0.42f) * u;
        v.push_back({r * std::cos(a), r * std::sin(a) + 0.03f * u});
      }
      return sdPolygon(x, y, v);
    }
    case BulletType::Check:
      return sdPolyline(x, y, {{-0.32f * u, 0.02f * u}, {-0.08f * u, 0.27f * u}, {0.36f * u, -0.3f * u}}) -
             0.075f * u;
    case BulletType::Arrow: {
      const float shaft = sdSegment(x, y, {-0.42f * u, 0.0f}, {0.1f * u, 0.0f}) - 0.06f * u;
      const float head = sdPolygon(x, y, {{0.02f * u, -0.25f * u}, {0.42f * u, 0.0f}, {0.02f * u, 0.25f * u}});
      return std::min(shaft, head);
    }
    case BulletType::Chevron:
      return sdPolyline(x, y, {{-0.12f * u, -0.27f * u}, {0.15f * u, 0.0f}, {-0.12f * u, 0.27f * u}}) - 0.07f * u;
    case BulletType::Dash:
      return sdBox(x, y, 0.36f * u, 0.065f * u);
    default:
      return 1e30f;
  }
}

// A shape as a mark, anchored at its centre.
Mark shapeMark(BulletType t, float u, float outlinePx) {
  Mark m;
  const int half = int(std::ceil(0.6f * u + std::max(0.0f, outlinePx))) + 2;
  m.x = m.y = -half;
  m.w = m.h = 2 * half;
  const size_t n = size_t(m.w) * m.h;
  m.fill.assign(n, 0.0f);
  const bool out = outlinePx >= 0.25f;
  if (out) m.outline.assign(n, 0.0f);
  for (int j = 0; j < m.h; ++j)
    for (int i = 0; i < m.w; ++i) {
      const float d = shapeDistance(t, float(m.x + i) + 0.5f, float(m.y + j) + 0.5f, u);
      m.fill[size_t(j) * m.w + i] = std::clamp(0.5f - d, 0.0f, 1.0f);
      if (out) m.outline[size_t(j) * m.w + i] = std::clamp(outlinePx - d + 0.5f, 0.0f, 1.0f);
    }
  return m;
}

// ---- bullet pictures

struct LoadedImage {
  int w = 0, h = 0;
  std::vector<float> rgba;  // straight (not premultiplied), 0..1, top-down
};

// A picture file, decoded once and kept until the file changes. Null if it
// cannot be read.
std::shared_ptr<const LoadedImage> loadImage(const std::string& path) {
  if (path.empty()) return nullptr;
  std::error_code ec;
  const auto stamp = std::filesystem::last_write_time(std::filesystem::u8path(path), ec);
  if (ec) {
    noteMissing(path);
    return nullptr;
  }
  const std::string key = path + "#" + std::to_string(static_cast<long long>(stamp.time_since_epoch().count()));
  static auto* cache = new std::map<std::string, std::shared_ptr<const LoadedImage>>();
  static std::mutex m;
  {
    std::lock_guard<std::mutex> lock(m);
    auto it = cache->find(key);
    if (it != cache->end()) return it->second;
  }
  std::ifstream in(std::filesystem::u8path(path), std::ios::binary);
  if (!in) return nullptr;
  std::vector<unsigned char> bytes((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
  int w = 0, h = 0, n = 0;
  unsigned char* px = stbi_load_from_memory(bytes.data(), int(bytes.size()), &w, &h, &n, 4);
  std::shared_ptr<LoadedImage> img;
  if (px && w > 0 && h > 0) {
    img = std::make_shared<LoadedImage>();
    img->w = w;
    img->h = h;
    img->rgba.resize(size_t(w) * h * 4);
    for (size_t k = 0; k < img->rgba.size(); ++k) img->rgba[k] = px[k] / 255.0f;
  }
  if (px) stbi_image_free(px);
  std::lock_guard<std::mutex> lock(m);
  if (cache->size() > 32) cache->clear();
  (*cache)[key] = img;
  return img;
}

// A picture as a mark heightPx tall, anchored at its centre. Its own colours,
// or none (tint) to take the bullet's colour. The outline grows from its
// alpha by a distance transform.
Mark imageMark(const LoadedImage& img, float heightPx, float outlinePx, bool tint) {
  Mark m;
  const float sc = std::max(1.0f, heightPx) / float(img.h);
  const int W = std::max(1, int(std::lround(img.w * sc))), H = std::max(1, int(std::lround(img.h * sc)));
  const bool out = outlinePx >= 0.25f;
  const int pad = out ? int(std::ceil(outlinePx)) + 1 : 0;
  m.w = W + 2 * pad;
  m.h = H + 2 * pad;
  m.x = -(W / 2) - pad;
  m.y = -(H / 2) - pad;
  const size_t n = size_t(m.w) * m.h;
  m.fill.assign(n, 0.0f);
  if (!tint) m.rgb.assign(n * 3, 0.0f);
  // Each output pixel averages a grid of bilinear samples across its footprint.
  const int ss = std::clamp(int(std::ceil(1.0f / sc)), 1, 8);
  auto at = [&](int x, int y, int c) {
    x = std::clamp(x, 0, img.w - 1);
    y = std::clamp(y, 0, img.h - 1);
    return img.rgba[(size_t(y) * img.w + x) * 4 + c];
  };
  for (int j = 0; j < H; ++j)
    for (int i = 0; i < W; ++i) {
      float acc[4] = {0, 0, 0, 0};
      for (int b = 0; b < ss; ++b)
        for (int a = 0; a < ss; ++a) {
          const float sx = (float(i) + (a + 0.5f) / ss) / sc - 0.5f, sy = (float(j) + (b + 0.5f) / ss) / sc - 0.5f;
          const int x0 = int(std::floor(sx)), y0 = int(std::floor(sy));
          const float fx = sx - x0, fy = sy - y0;
          for (int c = 0; c < 4; ++c) {
            // premultiply before filtering, so transparent pixels lend no colour
            auto pm = [&](int x, int y) { return c == 3 ? at(x, y, 3) : at(x, y, c) * at(x, y, 3); };
            const float v = (pm(x0, y0) * (1 - fx) + pm(x0 + 1, y0) * fx) * (1 - fy) +
                            (pm(x0, y0 + 1) * (1 - fx) + pm(x0 + 1, y0 + 1) * fx) * fy;
            acc[c] += v;
          }
        }
      const float k = 1.0f / float(ss * ss);
      const size_t p = size_t(j + pad) * m.w + (i + pad);
      m.fill[p] = std::clamp(acc[3] * k, 0.0f, 1.0f);
      if (!tint)
        for (int c = 0; c < 3; ++c) m.rgb[p * 3 + c] = acc[c] * k;
    }
  if (out) {
    // Chamfer distance (3-4) from the opaque half of the picture, two passes.
    const float inf = 1e9f;
    std::vector<float> d(n, inf);
    for (size_t p = 0; p < n; ++p)
      if (m.fill[p] >= 0.5f) d[p] = 0.0f;
    auto relax = [&](int x, int y, int dx, int dy, float w) {
      const int X = x + dx, Y = y + dy;
      if (X < 0 || Y < 0 || X >= m.w || Y >= m.h) return;
      float& t = d[size_t(y) * m.w + x];
      t = std::min(t, d[size_t(Y) * m.w + X] + w);
    };
    for (int y = 0; y < m.h; ++y)
      for (int x = 0; x < m.w; ++x) {
        relax(x, y, -1, 0, 1.0f);
        relax(x, y, 0, -1, 1.0f);
        relax(x, y, -1, -1, 1.41421356f);
        relax(x, y, 1, -1, 1.41421356f);
      }
    for (int y = m.h - 1; y >= 0; --y)
      for (int x = m.w - 1; x >= 0; --x) {
        relax(x, y, 1, 0, 1.0f);
        relax(x, y, 0, 1, 1.0f);
        relax(x, y, 1, 1, 1.41421356f);
        relax(x, y, -1, 1, 1.41421356f);
      }
    m.outline.assign(n, 0.0f);
    for (size_t p = 0; p < n; ++p)
      m.outline[p] = std::max(m.fill[p], std::clamp(outlinePx - d[p] + 0.5f, 0.0f, 1.0f));
  }
  return m;
}

std::string romanNumeral(int n) {
  if (n <= 0 || n >= 4000) return std::to_string(n);
  static const int v[] = {1000, 900, 500, 400, 100, 90, 50, 40, 10, 9, 5, 4, 1};
  static const char* s[] = {"m", "cm", "d", "cd", "c", "xc", "l", "xl", "x", "ix", "v", "iv", "i"};
  std::string out;
  for (int k = 0; k < 13; ++k)
    while (n >= v[k]) {
      out += s[k];
      n -= v[k];
    }
  return out;
}

// 1 a, 26 z, 27 aa: the way lists run on past z.
std::string letterNumeral(int n) {
  if (n <= 0) return std::to_string(n);
  std::string out;
  while (n > 0) {
    --n;
    out.insert(out.begin(), char('a' + n % 26));
    n /= 26;
  }
  return out;
}

std::string upper(std::string s) {
  for (char& c : s) c = char(std::toupper(static_cast<unsigned char>(c)));
  return s;
}

}  // namespace

const char* bulletTypeName(BulletType t) {
  switch (t) {
    case BulletType::Disc: return "Dot";
    case BulletType::Circle: return "Circle";
    case BulletType::Square: return "Square";
    case BulletType::HollowSquare: return "Hollow Square";
    case BulletType::Diamond: return "Diamond";
    case BulletType::HollowDiamond: return "Hollow Diamond";
    case BulletType::Triangle: return "Triangle";
    case BulletType::Star: return "Star";
    case BulletType::Check: return "Check";
    case BulletType::Arrow: return "Arrow";
    case BulletType::Chevron: return "Chevron";
    case BulletType::Dash: return "Dash";
    case BulletType::NumberDot: return "1.";
    case BulletType::NumberParen: return "1)";
    case BulletType::NumberRound: return "(1)";
    case BulletType::NumberSquare: return "[1]";
    case BulletType::LowerDot: return "a.";
    case BulletType::LowerParen: return "a)";
    case BulletType::UpperDot: return "A.";
    case BulletType::RomanLower: return "i.";
    case BulletType::RomanUpper: return "I.";
    case BulletType::CustomText: return "Custom Text";
    case BulletType::Image: return "Image";
  }
  return "Dot";
}

bool bulletIsText(BulletType t) { return t >= BulletType::NumberDot && t <= BulletType::CustomText; }

std::string bulletLabel(BulletType t, const std::string& custom, int n) {
  const std::string num = std::to_string(n);
  switch (t) {
    case BulletType::NumberDot: return num + ".";
    case BulletType::NumberParen: return num + ")";
    case BulletType::NumberRound: return "(" + num + ")";
    case BulletType::NumberSquare: return "[" + num + "]";
    case BulletType::LowerDot: return letterNumeral(n) + ".";
    case BulletType::LowerParen: return letterNumeral(n) + ")";
    case BulletType::UpperDot: return upper(letterNumeral(n)) + ".";
    case BulletType::RomanLower: return romanNumeral(n) + ".";
    case BulletType::RomanUpper: return upper(romanNumeral(n)) + ".";
    case BulletType::CustomText: {
      std::string out;
      for (char c : custom) {
        if (c == '#') out += num;
        else out += c;
      }
      return out;
    }
    default: return std::string();
  }
}

// =========================================================== public: drawing

uint64_t textRasterKey(const TextSettings& s, int width, int height) {
  uint64_t key = s.hash();
  if (s.bullets && s.bulletType == BulletType::Image) {
    // The picture, not just its name: a file saved again draws again.
    fnvs(key, s.bulletImage);
    std::error_code ec;
    const auto stamp = std::filesystem::last_write_time(std::filesystem::u8path(s.bulletImage), ec);
    if (!ec) fnvv(key, static_cast<long long>(stamp.time_since_epoch().count()));
  }
  fnvv(key, width);
  fnvv(key, height);
  return key;
}

std::shared_ptr<const TextRaster> renderText(const TextSettings& s, int width, int height) {
  auto out = std::make_shared<TextRaster>();
  TextRaster& r = *out;
  r.width = std::max(0, width);
  r.height = std::max(0, height);
  r.key = textRasterKey(s, width, height);
  const size_t npx = size_t(r.width) * size_t(r.height);
  r.glyphs.assign(npx * 4, 0.0f);
  r.labels.assign(npx, 0);
  if (npx == 0) return out;

  const float H = float(r.height), W = float(r.width);
  const float baseEm = std::max(0.0005f, s.size) * H;

  // ------------------------------------------------ resolve every code point
  const std::vector<uint32_t> cps = decodeUtf8(s.text);
  const std::shared_ptr<const LoadedFont> baseFont = fontFor(s.family, s.style);
  std::vector<Item> items(cps.size());
  std::map<std::string, std::shared_ptr<const LoadedFont>> faceMemo;
  auto memoFont = [&](const std::string& fam, const std::string& sty) {
    const std::string k = fam + "\n" + sty;
    auto it = faceMemo.find(k);
    if (it != faceMemo.end()) return it->second;
    auto f = fontFor(fam, sty);
    faceMemo[k] = f;
    return f;
  };
  for (size_t i = 0; i < cps.size(); ++i) {
    Item& it = items[i];
    it.cp = cps[i];
    it.textIndex = int(i);
    it.lineBreak = isLineBreak(cps[i]);
    it.space = isSpaceCodepoint(cps[i]);
    const CharStyle st = i < s.styles.size() ? s.styles[i] : CharStyle();
    const bool famSet = (st.set & CharStyle::kFamily) != 0;
    const std::string fam = famSet ? st.family : s.family;
    const std::string sty = (st.set & CharStyle::kStyle) ? st.style : (famSet ? "" : s.style);
    it.font = (fam == s.family && sty == s.style) ? baseFont : memoFont(fam, sty);
    it.emPx = baseEm * ((st.set & CharStyle::kSize) ? std::max(0.01f, st.size) : 1.0f);
    it.color = (st.set & CharStyle::kColor) ? st.color : s.color;
    it.tracking = s.tracking + ((st.set & CharStyle::kTracking) ? st.tracking : 0.0f);
    it.baseline = (st.set & CharStyle::kBaseline) ? st.baseline : 0.0f;
    if (!it.font) continue;
    it.glyph = stbtt_FindGlyphIndex(&it.font->info, int(it.cp));
    if (it.glyph == 0 && !it.space) {
      // Not in this font: the first fallback that has it.
      for (const std::string& fb : fallbackFamilies()) {
        auto f = memoFont(fb, "");
        if (!f) continue;
        const int g = stbtt_FindGlyphIndex(&f->info, int(it.cp));
        if (g != 0) {
          it.font = f;
          it.glyph = g;
          break;
        }
      }
    }
    it.scale = stbtt_ScaleForMappingEmToPixels(&it.font->info, it.emPx);
    if (it.lineBreak) continue;
    int adv = 0, lsb = 0;
    stbtt_GetGlyphHMetrics(&it.font->info, it.glyph, &adv, &lsb);
    // A figure space is as wide as a digit and a punctuation space as a full
    // stop, by definition -- what keeps a padded number the same width while it
    // counts. A font without them gets the width of the glyph they stand for.
    if (it.glyph == 0 && (it.cp == 0x2007 || it.cp == 0x2008)) {
      const int stand = stbtt_FindGlyphIndex(&it.font->info, it.cp == 0x2007 ? '0' : '.');
      if (stand) stbtt_GetGlyphHMetrics(&it.font->info, stand, &adv, &lsb);
    }
    it.advance = float(adv) * it.scale + it.tracking * it.emPx;
  }

  // ------------------------------------------------------------ paragraphs
  //
  // What the line breaks separate. Each is wrapped on its own, takes one
  // bullet, and is one line to the animation however many it wraps onto.
  std::vector<std::vector<int>> paras(1);
  for (size_t i = 0; i < items.size(); ++i) {
    if (items[i].lineBreak)
      paras.emplace_back();
    else
      paras.back().push_back(int(i));
  }
  const size_t nPara = paras.size();
  auto firstInk = [&](size_t p) -> int {  // the paragraph's first visible character, or -1
    for (int idx : paras[p])
      if (!items[size_t(idx)].space) return idx;
    return -1;
  };

  // --------------------------------------------------------------- bullets
  //
  // Built before the lines are broken: the widest bullet decides how far in
  // the text starts, and so how much room it has to wrap in.
  struct Bullet {
    std::vector<Mark> marks;  // relative to the anchor
    bool text = false;        // anchored on the baseline at the pen; else at its centre
    RectI ink;                // relative to the anchor
    float emPx = 0.0f;
  };
  std::vector<int> bulletOf(nPara, -1);
  std::vector<Bullet> bullets;
  float maxBulletW = 0.0f;
  const float bulletEm = baseEm * std::max(0.01f, s.bulletSize);
  const float baseScale = baseFont ? stbtt_ScaleForMappingEmToPixels(&baseFont->info, baseEm) : 0.0f;
  if (s.bullets && baseFont) {
    const float outlinePx = s.outline ? std::max(0.0f, s.outlineWidth) * bulletEm : 0.0f;
    const float xh = float(baseFont->xHeight) * baseScale;
    const float capH = float(baseFont->capHeight) * baseScale;
    std::shared_ptr<const LoadedImage> image;
    if (s.bulletType == BulletType::Image) image = loadImage(s.bulletImage);
    auto makeBullet = [&](int number) {
      Bullet b;
      b.emPx = bulletEm;
      BulletType t = s.bulletType;
      std::string label = bulletLabel(t, s.bulletCustom, number);
      if (bulletIsText(t) && label.empty()) t = BulletType::Disc;  // custom text left empty
      if (t == BulletType::Image && !image) t = BulletType::Disc;  // no picture to show
      if (t == BulletType::Image) {
        b.marks.push_back(imageMark(*image, capH * std::max(0.01f, s.bulletSize), outlinePx, s.bulletOwnColor));
      } else if (bulletIsText(t)) {
        b.text = true;
        float pen = 0.0f;
        int prevGlyph = 0;
        const LoadedFont* prevFont = nullptr;
        for (uint32_t cp : decodeUtf8(label)) {
          std::shared_ptr<const LoadedFont> f = baseFont;
          int g = stbtt_FindGlyphIndex(&f->info, int(cp));
          if (g == 0 && !isSpaceCodepoint(cp))
            for (const std::string& fb : fallbackFamilies()) {
              auto ff = memoFont(fb, "");
              if (!ff) continue;
              const int gg = stbtt_FindGlyphIndex(&ff->info, int(cp));
              if (gg != 0) {
                f = ff;
                g = gg;
                break;
              }
            }
          const float sc = stbtt_ScaleForMappingEmToPixels(&f->info, bulletEm);
          if (prevFont == f.get() && prevGlyph && g)
            pen += float(stbtt_GetGlyphKernAdvance(&f->info, prevGlyph, g)) * sc;
          if (!isSpaceCodepoint(cp)) {
            Mark m = glyphMark(*f, g, sc, outlinePx);
            m.x += int(std::lround(pen));
            if (!m.empty()) b.marks.push_back(std::move(m));
          }
          int adv = 0, lsb = 0;
          stbtt_GetGlyphHMetrics(&f->info, g, &adv, &lsb);
          pen += float(adv) * sc + s.tracking * bulletEm;
          prevFont = f.get();
          prevGlyph = g;
        }
      } else {
        b.marks.push_back(shapeMark(t, xh * std::max(0.01f, s.bulletSize), outlinePx));
      }
      for (const Mark& m : b.marks) b.ink.unionWith(markInk(m));
      return b;
    };
    int firstPara = -1;
    for (size_t p = 0; p < nPara && firstPara < 0; ++p)
      if (firstInk(p) >= 0) firstPara = int(p);
    int number = s.bulletStart;
    for (size_t p = 0; p < nPara; ++p) {
      if (firstInk(p) < 0) continue;                         // an empty line
      if (s.bulletSkipFirst && int(p) == firstPara) continue;  // the heading
      Bullet b = makeBullet(number++);
      if (b.ink.empty()) continue;
      maxBulletW = std::max(maxBulletW, float(b.ink.width()));
      bulletOf[p] = int(bullets.size());
      bullets.push_back(std::move(b));
    }
  }
  const float indentPx = s.bulletIndent * baseEm;
  const float gapPx = s.bulletGap * baseEm;
  // Where a paragraph's text starts. Left-justified, every line of a bulleted
  // paragraph starts at the same place past the widest bullet (a hanging
  // indent; numbers line up on their right). Centred or right, the bullet
  // sits just before its first line, which carries it as it is justified.
  auto textLead = [&](size_t p, bool firstRow) -> float {
    if (bulletOf[p] < 0) return 0.0f;
    if (s.justify == HAlign::Left) return indentPx + maxBulletW + gapPx;
    if (!firstRow) return 0.0f;
    return indentPx + float(bullets[size_t(bulletOf[p])].ink.width()) + gapPx;
  };

  // ------------------------------------------------------------ break lines
  std::vector<std::vector<int>> lines;
  std::vector<int> linePara;
  const float wrapPx = s.wrapWidth > 0.0f ? s.wrapWidth * W : 0.0f;
  for (size_t p = 0; p < nPara; ++p) {
    const std::vector<int>& hard = paras[p];
    const float avail = wrapPx > 0.0f ? std::max(wrapPx * 0.1f, wrapPx - textLead(p, true)) : 0.0f;
    if (avail <= 0.0f) {
      lines.push_back(hard);
      linePara.push_back(int(p));
      continue;
    }
    std::vector<int> cur;
    float w = 0.0f;
    int lastSpace = -1;
    bool inkBeforeSpace = false;
    for (int idx : hard) {
      const Item& it = items[size_t(idx)];
      if (it.space) {
        if (!cur.empty()) inkBeforeSpace = true;
        cur.push_back(idx);
        w += it.advance;
        lastSpace = int(cur.size()) - 1;
        continue;
      }
      if (w + it.advance > avail && lastSpace >= 0 && inkBeforeSpace) {
        std::vector<int> head(cur.begin(), cur.begin() + lastSpace);
        std::vector<int> tail(cur.begin() + lastSpace + 1, cur.end());
        lines.push_back(head);
        linePara.push_back(int(p));
        cur = tail;
        w = 0.0f;
        for (int t : cur) w += items[size_t(t)].advance;
        lastSpace = -1;
        inkBeforeSpace = false;
      }
      cur.push_back(idx);
      w += it.advance;
    }
    lines.push_back(cur);
    linePara.push_back(int(p));
  }

  // ------------------------------------------------- measure and place lines
  struct LineInfo {
    float width = 0.0f, asc = 0.0f, desc = 0.0f, gap = 0.0f, baseline = 0.0f;
    float lead = 0.0f;    // where the text starts, past any bullet
    bool ink = false;
    bool firstRow = false;  // the first line of its paragraph
    int firstChar = -1;     // its first visible item
  };
  std::vector<LineInfo> li(lines.size());
  for (size_t l = 0; l < lines.size(); ++l) {
    float x = 0.0f, inkEnd = 0.0f;
    const Item* prev = nullptr;
    li[l].firstRow = l == 0 || linePara[l - 1] != linePara[l];
    li[l].lead = textLead(size_t(linePara[l]), li[l].firstRow);
    for (int idx : lines[l]) {
      Item& it = items[size_t(idx)];
      if (prev && prev->font && it.font && prev->font == it.font && prev->emPx == it.emPx &&
          prev->glyph && it.glyph)
        x += float(stbtt_GetGlyphKernAdvance(&it.font->info, prev->glyph, it.glyph)) * it.scale;
      it.x = x;
      x += it.advance;
      if (!it.space) {
        inkEnd = x - it.tracking * it.emPx;  // trailing tracking is not part of the line
        li[l].ink = true;
        if (li[l].firstChar < 0) li[l].firstChar = idx;
      }
      if (it.font) {
        li[l].asc = std::max(li[l].asc, float(it.font->ascent) * it.scale);
        li[l].desc = std::max(li[l].desc, -float(it.font->descent) * it.scale);
        li[l].gap = std::max(li[l].gap, float(it.font->lineGap) * it.scale);
      }
      prev = &it;
    }
    li[l].width = inkEnd;
    if (li[l].asc == 0.0f && baseFont) {  // an empty line still takes its height
      li[l].asc = float(baseFont->ascent) * baseScale;
      li[l].desc = -float(baseFont->descent) * baseScale;
      li[l].gap = float(baseFont->lineGap) * baseScale;
    }
  }
  float y = 0.0f;
  for (size_t l = 0; l < li.size(); ++l) {
    if (l == 0)
      y = li[l].asc;
    else
      y += s.lineSpacing * (li[l - 1].desc + li[l - 1].gap + li[l].asc);
    // Paragraph Spacing: before each paragraph that has something on it, past
    // the first. Never so negative that lines run backwards.
    if (l > 0 && li[l].firstRow && li[l].ink && s.paragraphSpacing != 0.0f)
      y = std::max(y + s.paragraphSpacing * baseEm, li[l - 1].baseline);
    li[l].baseline = y;
  }
  const float blockH = li.empty() ? 0.0f : li.back().baseline + li.back().desc;
  float blockW = 0.0f;
  for (const LineInfo& l : li) blockW = std::max(blockW, l.lead + l.width);

  const float cx = s.centerX * W;
  const float cy = (1.0f - s.centerY) * H;
  const float bx = s.anchorH == HAlign::Left ? cx : s.anchorH == HAlign::Right ? cx - blockW : cx - blockW * 0.5f;
  const float by = s.anchorV == VAnchor::Top ? cy : s.anchorV == VAnchor::Bottom ? cy - blockH : cy - blockH * 0.5f;
  // Where line l starts: its justification, bullet and text together.
  auto rowX = [&](size_t l) {
    const float full = li[l].lead + li[l].width;
    const float off = s.justify == HAlign::Left ? 0.0f
                      : s.justify == HAlign::Right ? blockW - full
                                                   : (blockW - full) * 0.5f;
    return bx + off;
  };

  // ------------------------------------------------------- the laid-out chars
  int visible = 0, word = -1;
  bool inWord = false;
  std::vector<int> charLine(items.size(), -1);
  for (size_t l = 0; l < lines.size(); ++l)
    for (int idx : lines[l]) charLine[size_t(idx)] = int(l);
  // Reading order is text order; lines only change where each code point sits.
  int paraNow = 0;
  for (size_t i = 0; i < items.size(); ++i) {
    const Item& it = items[i];
    LaidChar c;
    c.textIndex = int(i);
    c.cp = it.cp;
    c.emPx = it.emPx;
    c.color = it.color;
    c.advance = it.advance;
    const int l = charLine[i];
    c.para = paraNow;
    if (it.lineBreak) ++paraNow;
    if (it.space || l < 0) {
      inWord = false;
      c.line = l < 0 ? 0 : l;
      r.chars.push_back(c);
      continue;
    }
    if (!inWord || (!r.chars.empty() && r.chars.back().line != l)) ++word;
    inWord = true;
    c.line = l;
    c.word = word;
    c.visibleIndex = visible++;
    c.x = rowX(size_t(l)) + li[size_t(l)].lead + it.x;
    c.baseline = by + li[size_t(l)].baseline - it.baseline * it.emPx;
    r.chars.push_back(c);
  }
  {
    std::set<int> inkLines;
    for (const LaidChar& c : r.chars)
      if (c.visibleIndex >= 0) inkLines.insert(c.line);
    r.lineCount = int(inkLines.size());
    std::vector<float> hs;
    for (const LineInfo& l : li)
      if (l.ink) hs.push_back(l.asc + l.desc);
    if (!hs.empty()) {
      std::nth_element(hs.begin(), hs.begin() + hs.size() / 2, hs.end());
      r.letterHeight = hs[hs.size() / 2];
    } else {
      r.letterHeight = baseEm;
    }
  }

  // ----------------------------------------------------- where bullets sit
  //
  // Before the first line of its paragraph, past the indent; when
  // left-justified, right-aligned in a column as wide as the widest bullet.
  // Up and down: a number or text sits on the line's baseline; a shape or
  // picture is centred on the letters -- the middle of the x-height, or of the
  // capitals when the line has no lowercase letters.
  struct PlacedBullet {
    int bullet = -1;
    int ox = 0, oy = 0;  // anchor, frame pixels
    int owner = -1;      // the character it belongs to (an index into r.chars)
    size_t row = 0;      // its paragraph's first line
  };
  std::vector<PlacedBullet> placed;
  if (!bullets.empty()) {
    // The middle of the letters on line l, measured down from its baseline.
    auto letterMiddle = [&](size_t l) -> float {
      bool lower = false;
      const LoadedFont* f = nullptr;
      float sc = 0.0f;
      for (int idx : lines[l]) {
        const Item& it = items[size_t(idx)];
        if (it.space || !it.font) continue;
        if (!f) {
          f = it.font.get();
          sc = it.scale;
        }
        if (it.cp < 0x10000 && std::iswlower(wint_t(it.cp))) lower = true;
      }
      if (!f) {
        f = baseFont.get();
        sc = baseScale;
      }
      return -0.5f * float(lower ? f->xHeight : f->capHeight) * sc;
    };
    for (size_t l = 0; l < lines.size(); ++l) {
      const size_t p = size_t(linePara[l]);
      if (!li[l].firstRow || bulletOf[p] < 0) continue;
      const Bullet& b = bullets[size_t(bulletOf[p])];
      const float colW = s.justify == HAlign::Left ? maxBulletW : float(b.ink.width());
      const float left = rowX(l) + indentPx + (colW - float(b.ink.width())) + s.bulletOffsetX * baseEm;
      const float base = by + li[l].baseline;
      float ay = b.text ? base : base + letterMiddle(l) - 0.5f * float(b.ink.y1 + b.ink.y2);
      ay -= s.bulletOffsetY * baseEm;
      PlacedBullet pb;
      pb.bullet = bulletOf[p];
      pb.ox = int(std::lround(left - float(b.ink.x1)));
      pb.oy = int(std::lround(ay));
      pb.owner = firstInk(p);
      pb.row = l;
      placed.push_back(pb);
    }
  }
  auto bulletBox = [&](const PlacedBullet& pb) {  // in the frame
    RectI k = bullets[size_t(pb.bullet)].ink;
    k.x1 += pb.ox;
    k.x2 += pb.ox;
    k.y1 += pb.oy;
    k.y2 += pb.oy;
    return k;
  };

  // ------------------------------------------------------------- background
  if (s.background && s.backgroundColor.a > 0.0f) {
    std::vector<float> cov(npx, 0.0f);
    auto box = [&](float x1, float y1, float x2, float y2) {
      const float pad = s.backgroundPadding * baseEm;
      x1 -= pad;
      y1 -= pad;
      x2 += pad;
      y2 += pad;
      const float hw = (x2 - x1) * 0.5f, hh = (y2 - y1) * 0.5f;
      const float rad = std::min(std::max(0.0f, s.backgroundRadius * baseEm), std::min(hw, hh));
      const float mx = (x1 + x2) * 0.5f, my = (y1 + y2) * 0.5f;
      const int ix1 = std::max(0, int(std::floor(x1)) - 1), ix2 = std::min(r.width, int(std::ceil(x2)) + 1);
      const int iy1 = std::max(0, int(std::floor(y1)) - 1), iy2 = std::min(r.height, int(std::ceil(y2)) + 1);
      for (int yy = iy1; yy < iy2; ++yy)
        for (int xx = ix1; xx < ix2; ++xx) {
          const float d = roundedBoxDistance(float(xx) + 0.5f, float(yy) + 0.5f, mx, my, hw, hh, rad);
          const float a = std::clamp(0.5f - d, 0.0f, 1.0f);
          float& c = cov[size_t(yy) * r.width + xx];
          c = std::max(c, a);
        }
    };
    float ux1 = 1e30f, uy1 = 1e30f, ux2 = -1e30f, uy2 = -1e30f;
    for (size_t l = 0; l < li.size(); ++l) {
      if (!li[l].ink) continue;
      const float tx = rowX(l) + li[l].lead;
      float x1 = tx;
      const float x2 = tx + li[l].width;
      for (const PlacedBullet& pb : placed)  // a bulleted line's box takes in its bullet
        if (pb.row == l) x1 = std::min(x1, float(bulletBox(pb).x1));
      const float y1 = by + li[l].baseline - li[l].asc, y2 = by + li[l].baseline + li[l].desc;
      if (s.backgroundPerLine) {
        box(x1, y1, x2, y2);
      } else {
        ux1 = std::min(ux1, x1);
        uy1 = std::min(uy1, y1);
        ux2 = std::max(ux2, x2);
        uy2 = std::max(uy2, y2);
      }
    }
    if (!s.backgroundPerLine)
      for (const PlacedBullet& pb : placed) {
        const RectI k = bulletBox(pb);
        ux1 = std::min(ux1, float(k.x1));
        uy1 = std::min(uy1, float(k.y1));
        ux2 = std::max(ux2, float(k.x2));
        uy2 = std::max(uy2, float(k.y2));
      }
    if (!s.backgroundPerLine && ux2 > ux1) box(ux1, uy1, ux2, uy2);
    r.under.assign(npx * 4, 0.0f);
    const TextColor& bc = s.backgroundColor;
    for (size_t p = 0; p < npx; ++p) {
      const float a = cov[p] * bc.a;
      if (a <= 0.0f) continue;
      r.under[p * 4 + 0] = bc.r * a;
      r.under[p * 4 + 1] = bc.g * a;
      r.under[p * 4 + 2] = bc.b * a;
      r.under[p * 4 + 3] = a;
    }
  }

  // ------------------------------------------------------------------ glyphs
  //
  // Three layers -- shadows, outlines, fills -- each composited across all the
  // characters before the next goes on top, so a neighbour's shadow never falls
  // across a letter. Every pixel is then given to the character that put the
  // most into it, which is what the compositor moves it with.
  std::vector<float> fillRGBA(npx * 4, 0.0f);
  std::vector<float> outlineA, shadowA;
  if (s.outline) outlineA.assign(npx, 0.0f);
  if (s.shadow) shadowA.assign(npx, 0.0f);
  std::vector<float> best(npx, 0.0f);
  auto claim = [&](size_t p, float a, int label) {
    if (a > best[p]) {
      best[p] = a;
      r.labels[p] = label;
    }
  };

  // One mark at (ox, oy): its fill in `color` (or its own colours), its
  // outline and its shadow. Returns the pixels it touched.
  auto put = [&](const Mark& m, int ox, int oy, const TextColor& color, float emPx, int label) {
    RectI ink;
    if (m.empty()) return ink;
    for (int j = 0; j < m.h; ++j) {
      const int py = oy + m.y + j;
      if (py < 0 || py >= r.height) continue;
      for (int i = 0; i < m.w; ++i) {
        const int px = ox + m.x + i;
        if (px < 0 || px >= r.width) continue;
        const size_t k = size_t(j) * m.w + i;
        const size_t p = size_t(py) * r.width + px;
        const float cov = m.fill[k];
        if (cov > 0.0f) {
          const float a = cov * color.a, ia = 1.0f - a;
          float* d = &fillRGBA[p * 4];
          if (m.rgb.empty()) {
            d[0] = color.r * a + d[0] * ia;
            d[1] = color.g * a + d[1] * ia;
            d[2] = color.b * a + d[2] * ia;
          } else {
            d[0] = m.rgb[k * 3 + 0] * color.a + d[0] * ia;
            d[1] = m.rgb[k * 3 + 1] * color.a + d[1] * ia;
            d[2] = m.rgb[k * 3 + 2] * color.a + d[2] * ia;
          }
          d[3] = a + d[3] * ia;
          claim(p, a, label);
          ink.unionWith(RectI{px, py, px + 1, py + 1});
        }
        if (!m.outline.empty() && !outlineA.empty()) {
          const float a = m.outline[k];
          if (a > 0.0f) {
            outlineA[p] = a + outlineA[p] * (1.0f - a);
            claim(p, a * s.outlineColor.a, label);
            ink.unionWith(RectI{px, py, px + 1, py + 1});
          }
        }
      }
    }
    // Shadow: the fill and outline together, blurred and offset.
    if (s.shadow && s.shadowColor.a > 0.0f) {
      const float soft = std::max(0.0f, s.shadowSoftness) * emPx;
      const int margin = int(std::ceil(soft)) + 1;
      const int tw = m.w + 2 * margin, th = m.h + 2 * margin;
      std::vector<float> tile(size_t(tw) * size_t(th), 0.0f);
      for (int j = 0; j < m.h; ++j)
        for (int i = 0; i < m.w; ++i) {
          const size_t k = size_t(j) * m.w + i;
          float a = m.fill[k];
          if (!m.outline.empty() && !outlineA.empty()) a = std::max(a, m.outline[k]);
          tile[size_t(j + margin) * tw + (i + margin)] = a;
        }
      blurTile(tile, tw, th, soft);
      const int dx = int(std::lround(s.shadowX * emPx));
      const int dy = int(std::lround(-s.shadowY * emPx));
      for (int j = 0; j < th; ++j) {
        const int py = oy + m.y - margin + j + dy;
        if (py < 0 || py >= r.height) continue;
        for (int i = 0; i < tw; ++i) {
          const int px = ox + m.x - margin + i + dx;
          if (px < 0 || px >= r.width) continue;
          const float a = tile[size_t(j) * tw + i];
          if (a <= 0.0f) continue;
          const size_t p = size_t(py) * r.width + px;
          shadowA[p] = a + shadowA[p] * (1.0f - a);
          claim(p, a * s.shadowColor.a, label);
          ink.unionWith(RectI{px, py, px + 1, py + 1});
        }
      }
    }
    return ink;
  };

  for (LaidChar& c : r.chars) {
    if (c.visibleIndex < 0) continue;
    const Item& it = items[size_t(c.textIndex)];
    if (!it.font) continue;
    const float outlinePx = s.outline ? std::max(0.0f, s.outlineWidth) * c.emPx : 0.0f;
    const Mark m = glyphMark(*it.font, it.glyph, it.scale, outlinePx);
    c.box = put(m, int(std::lround(c.x)), int(std::lround(c.baseline)), c.color, c.emPx, c.visibleIndex + 1);
  }
  // Each bullet belongs to its paragraph's first character: drawn with its
  // number, it moves with whatever unit that character is in.
  for (const PlacedBullet& pb : placed) {
    if (pb.owner < 0) continue;
    LaidChar& owner = r.chars[size_t(pb.owner)];
    if (owner.visibleIndex < 0) continue;
    const Bullet& b = bullets[size_t(pb.bullet)];
    TextColor col = s.bulletOwnColor ? s.bulletColor : s.color;
    // A picture keeps its own colours (only its opacity follows the text's)
    // until Own Color tints it.
    if (s.bulletType == BulletType::Image && !s.bulletOwnColor) col = TextColor{1.0f, 1.0f, 1.0f, s.color.a};
    for (const Mark& m : b.marks) owner.box.unionWith(put(m, pb.ox, pb.oy, col, b.emPx, owner.visibleIndex + 1));
  }

  // Composite: fill over outline over shadow.
  for (size_t p = 0; p < npx; ++p) {
    float cr = 0.0f, cg = 0.0f, cb = 0.0f, ca = 0.0f;
    if (!shadowA.empty() && shadowA[p] > 0.0f) {
      const float a = shadowA[p] * s.shadowColor.a;
      cr = s.shadowColor.r * a;
      cg = s.shadowColor.g * a;
      cb = s.shadowColor.b * a;
      ca = a;
    }
    if (!outlineA.empty() && outlineA[p] > 0.0f) {
      const float a = outlineA[p] * s.outlineColor.a, ia = 1.0f - a;
      cr = s.outlineColor.r * a + cr * ia;
      cg = s.outlineColor.g * a + cg * ia;
      cb = s.outlineColor.b * a + cb * ia;
      ca = a + ca * ia;
    }
    const float* f = &fillRGBA[p * 4];
    const float ia = 1.0f - f[3];
    float* o = &r.glyphs[p * 4];
    o[0] = f[0] + cr * ia;
    o[1] = f[1] + cg * ia;
    o[2] = f[2] + cb * ia;
    o[3] = f[3] + ca * ia;
    // A pixel with nothing in it belongs to nobody, whatever touched it.
    if (o[3] < 1.0f / 1024.0f) r.labels[p] = 0;
  }
  return out;
}

// ===================================================== public: segmentation

Segmentation segmentText(const TextRaster& raster, const DetectParams& params) {
  Segmentation seg;
  seg.width = raster.width;
  seg.height = raster.height;
  seg.labelImage = raster.labels;
  seg.slantDegrees = 0.0f;
  seg.slantTan = 0.0f;
  seg.letterHeight = raster.letterHeight;

  // The visible characters, and the box each one's pixels actually cover.
  std::vector<const LaidChar*> vis;
  for (const LaidChar& c : raster.chars)
    if (c.visibleIndex >= 0) vis.push_back(&c);
  if (vis.empty()) return seg;
  std::vector<RectI> boxes(vis.size());
  for (int y = 0; y < raster.height; ++y) {
    const int32_t* row = &raster.labels[size_t(y) * raster.width];
    for (int x = 0; x < raster.width; ++x) {
      const int l = row[x];
      if (l > 0 && size_t(l) <= boxes.size()) boxes[size_t(l - 1)].unionWith(RectI{x, y, x + 1, y + 1});
    }
  }

  // Lines that have something visible on them, numbered densely, top to bottom.
  // A line is a row as drawn, so a paragraph that wraps onto three rows is
  // three lines -- in Line mode, Line Order and everywhere else. Paragraph mode
  // alone counts what the line breaks separate: there a line is a paragraph.
  const bool byPara = params.mode == GroupMode::Paragraph;
  auto lineKey = [&](const LaidChar* c) { return byPara ? c->para : c->line; };
  std::map<int, int> lineOf;
  for (const LaidChar* c : vis) lineOf.emplace(lineKey(c), 0);
  {
    int n = 0;
    for (auto& kv : lineOf) kv.second = n++;
  }
  const size_t nLines = lineOf.size();
  std::vector<std::vector<int>> lineChars(nLines);  // visible indices, in order
  for (size_t v = 0; v < vis.size(); ++v) lineChars[size_t(lineOf[lineKey(vis[v])])].push_back(int(v));

  // Unit boundaries within each line, by mode; then the overrides, which are
  // the same edits to the same set detection makes.
  std::vector<std::vector<int>> starts(nLines);
  for (size_t l = 0; l < nLines; ++l) {
    const std::vector<int>& lc = lineChars[l];
    for (size_t j = 1; j < lc.size(); ++j) {
      bool cut = false;
      switch (params.mode) {
        case GroupMode::Character:
        case GroupMode::Object:
          cut = true;
          break;
        case GroupMode::Word:
          cut = vis[size_t(lc[j])]->word != vis[size_t(lc[j - 1])]->word;
          break;
        case GroupMode::Line:
        case GroupMode::Paragraph:
          cut = false;
          break;
      }
      if (cut) starts[l].push_back(int(j));
    }
  }
  auto locate = [&](int ci, size_t* l, size_t* j) {
    for (size_t a = 0; a < nLines; ++a)
      for (size_t b = 0; b < lineChars[a].size(); ++b)
        if (lineChars[a][b] == ci) {
          *l = a;
          *j = b;
          return true;
        }
    return false;
  };
  for (int ci : params.mergeAt) {
    size_t l = 0, j = 0;
    if (!locate(ci, &l, &j) || j == 0) continue;
    auto& v = starts[l];
    v.erase(std::remove(v.begin(), v.end(), int(j)), v.end());
  }
  for (int ci : params.splitBefore) {
    size_t l = 0, j = 0;
    if (!locate(ci, &l, &j) || j == 0) continue;
    starts[l].push_back(int(j));
  }

  for (size_t l = 0; l < nLines; ++l) {
    const std::vector<int>& lc = lineChars[l];
    if (lc.empty()) continue;
    auto& v = starts[l];
    v.push_back(0);
    std::sort(v.begin(), v.end());
    v.erase(std::unique(v.begin(), v.end()), v.end());
    for (size_t k = 0; k < v.size(); ++k) {
      const size_t from = size_t(v[k]);
      const size_t to = k + 1 < v.size() ? size_t(v[k + 1]) : lc.size();
      Group g;
      for (size_t j = from; j < to; ++j) {
        const int ci = lc[j];
        g.bbox.unionWith(boxes[size_t(ci)]);
        g.labels.push_back(ci + 1);
        g.glyphIndices.push_back(ci);
        g.glyphStarts.push_back(boxes[size_t(ci)].empty() ? int(vis[size_t(ci)]->x)
                                                          : boxes[size_t(ci)].x1);
      }
      if (g.bbox.empty()) continue;  // nothing of it was drawn
      g.sx1 = float(g.bbox.x1);
      g.sx2 = float(g.bbox.x2);
      g.glyphCount = int(to - from);
      g.firstGlyph = int(from);
      g.glyphIndex = g.glyphIndices.front();
      g.line = int(l);
      seg.groups.push_back(std::move(g));
    }
  }
  {
    int line = -1, idx = 0;
    for (Group& g : seg.groups) {
      if (g.line != line) {
        line = g.line;
        idx = 0;
      }
      g.indexInLine = idx++;
    }
  }
  seg.lineCount = int(nLines);
  {
    // The rows they are drawn on (a group of a wrapped line sits on its first
    // character's row), for spacing.
    std::map<int, int> rowOf;
    for (const LaidChar* c : vis) rowOf.emplace(c->line, 0);
    int n = 0;
    for (auto& kv : rowOf) kv.second = n++;
    int row = -1, idx = 0;
    for (Group& g : seg.groups) {
      g.row = rowOf[vis[size_t(g.glyphIndex)]->line];
      if (g.row != row) {
        row = g.row;
        idx = 0;
      }
      g.indexInRow = idx++;
    }
    seg.rowCount = n;
  }

  applyLinks(seg, params.linkGroups, nLines);

  seg.labelToGroup.assign(vis.size() + 1, -1);
  for (size_t gi = 0; gi < seg.groups.size(); ++gi)
    for (int l : seg.groups[gi].labels)
      if (l >= 0 && size_t(l) < seg.labelToGroup.size()) seg.labelToGroup[size_t(l)] = int(gi);
  return seg;
}

}  // namespace rta
