#include "text_engine.h"

#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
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
#elif defined(__APPLE__)
  dirs.push_back("/System/Library/Fonts");
  dirs.push_back("/Library/Fonts");
  const std::string home = env("HOME");
  if (!home.empty()) dirs.push_back(home + "/Library/Fonts");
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

std::vector<FontFace> scanAll() {
  namespace fs = std::filesystem;
  std::vector<FontFace> faces;
  for (const std::string& d : fontDirectories()) {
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
        if (ext != ".ttf" && ext != ".otf" && ext != ".ttc" && ext != ".otc") continue;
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
  std::string key;
};

std::mutex& fontMutex() {
  static std::mutex m;
  return m;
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
  if (!in) return nullptr;
  f->data.assign(std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>());
  const int offset = stbtt_GetFontOffsetForIndex(f->data.data(), face.index);
  if (offset < 0 || !stbtt_InitFont(&f->info, f->data.data(), offset)) return nullptr;
  stbtt_GetFontVMetrics(&f->info, &f->ascent, &f->descent, &f->lineGap);
  std::lock_guard<std::mutex> lock(fontMutex());
  auto& slot = (*cache)[key];
  if (!slot) slot = f;
  return slot;
}

// Where to look for a character the chosen font does not have.
std::vector<std::string> fallbackFamilies() {
#if defined(_WIN32)
  return {"Segoe UI", "Segoe UI Symbol", "Microsoft YaHei", "Yu Gothic", "Malgun Gothic",
          "Arial Unicode MS"};
#elif defined(__APPLE__)
  return {"Helvetica Neue", "Apple Symbols", "Arial Unicode MS", "PingFang SC", "Hiragino Sans",
          "Apple SD Gothic Neo"};
#else
  return {"DejaVu Sans", "Noto Sans", "Noto Sans CJK SC"};
#endif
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

const std::vector<FontFace>& installedFonts() {
  // Belt and braces for the same reason as in scanAll: an empty list is a Font
  // dropdown with nothing in it, an exception here is a host that will not start.
  static const std::vector<FontFace>* faces = [] {
    try {
      return new std::vector<FontFace>(scanAll());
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
#if defined(_WIN32)
  const char* prefs[] = {"Arial", "Segoe UI", "Calibri"};
#elif defined(__APPLE__)
  const char* prefs[] = {"Helvetica Neue", "Helvetica", "Arial"};
#else
  const char* prefs[] = {"DejaVu Sans", "Liberation Sans", "Noto Sans"};
#endif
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
  // Typed inside a styled run -- the characters either side of the edit share a
  // style -- the new characters take it, as they would in any editor.
  const size_t insFrom = pre, insTo = b.size() - suf;
  if (insTo > insFrom && pre > 0) {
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

// =========================================================== public: drawing

uint64_t textRasterKey(const TextSettings& s, int width, int height) {
  uint64_t key = s.hash();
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
    it.advance = float(adv) * it.scale + it.tracking * it.emPx;
  }

  // ------------------------------------------------------------ break lines
  std::vector<std::vector<int>> lines;
  {
    std::vector<int> hard;
    auto flushHard = [&]() {
      const float wrapPx = s.wrapWidth > 0.0f ? s.wrapWidth * W : 0.0f;
      if (wrapPx <= 0.0f) {
        lines.push_back(hard);
        return;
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
        if (w + it.advance > wrapPx && lastSpace >= 0 && inkBeforeSpace) {
          std::vector<int> head(cur.begin(), cur.begin() + lastSpace);
          std::vector<int> tail(cur.begin() + lastSpace + 1, cur.end());
          lines.push_back(head);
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
    };
    for (size_t i = 0; i < items.size(); ++i) {
      if (items[i].lineBreak) {
        flushHard();
        hard.clear();
      } else {
        hard.push_back(int(i));
      }
    }
    flushHard();
  }

  // ------------------------------------------------- measure and place lines
  struct LineInfo {
    float width = 0.0f, asc = 0.0f, desc = 0.0f, gap = 0.0f, baseline = 0.0f;
    bool ink = false;
  };
  std::vector<LineInfo> li(lines.size());
  for (size_t l = 0; l < lines.size(); ++l) {
    float x = 0.0f, inkEnd = 0.0f;
    const Item* prev = nullptr;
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
      const float sc = stbtt_ScaleForMappingEmToPixels(&baseFont->info, baseEm);
      li[l].asc = float(baseFont->ascent) * sc;
      li[l].desc = -float(baseFont->descent) * sc;
      li[l].gap = float(baseFont->lineGap) * sc;
    }
  }
  float y = 0.0f;
  for (size_t l = 0; l < li.size(); ++l) {
    if (l == 0)
      y = li[l].asc;
    else
      y += s.lineSpacing * (li[l - 1].desc + li[l - 1].gap + li[l].asc);
    li[l].baseline = y;
  }
  const float blockH = li.empty() ? 0.0f : li.back().baseline + li.back().desc;
  float blockW = 0.0f;
  for (const LineInfo& l : li) blockW = std::max(blockW, l.width);

  const float cx = s.centerX * W;
  const float cy = (1.0f - s.centerY) * H;
  const float bx = s.anchorH == HAlign::Left ? cx : s.anchorH == HAlign::Right ? cx - blockW : cx - blockW * 0.5f;
  const float by = s.anchorV == VAnchor::Top ? cy : s.anchorV == VAnchor::Bottom ? cy - blockH : cy - blockH * 0.5f;

  // ------------------------------------------------------- the laid-out chars
  int visible = 0, word = -1;
  bool inWord = false;
  std::vector<int> charLine(items.size(), -1);
  for (size_t l = 0; l < lines.size(); ++l)
    for (int idx : lines[l]) charLine[size_t(idx)] = int(l);
  // Reading order is text order; lines only change where each code point sits.
  for (size_t i = 0; i < items.size(); ++i) {
    const Item& it = items[i];
    LaidChar c;
    c.textIndex = int(i);
    c.cp = it.cp;
    c.emPx = it.emPx;
    c.color = it.color;
    c.advance = it.advance;
    const int l = charLine[i];
    if (it.space || l < 0) {
      inWord = false;
      c.line = l < 0 ? 0 : l;
      r.chars.push_back(c);
      continue;
    }
    if (!inWord || (!r.chars.empty() && r.chars.back().line != l)) ++word;
    inWord = true;
    const float off = s.justify == HAlign::Left ? 0.0f
                      : s.justify == HAlign::Right ? blockW - li[size_t(l)].width
                                                   : (blockW - li[size_t(l)].width) * 0.5f;
    c.line = l;
    c.word = word;
    c.visibleIndex = visible++;
    c.x = bx + off + it.x;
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
      const float off = s.justify == HAlign::Left ? 0.0f
                        : s.justify == HAlign::Right ? blockW - li[l].width
                                                     : (blockW - li[l].width) * 0.5f;
      const float x1 = bx + off, x2 = x1 + li[l].width;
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

  for (LaidChar& c : r.chars) {
    if (c.visibleIndex < 0) continue;
    const Item& it = items[size_t(c.textIndex)];
    if (!it.font) continue;
    const int ox = int(std::lround(c.x)), oy = int(std::lround(c.baseline));
    const int label = c.visibleIndex + 1;
    RectI ink;

    // Fill.
    const std::shared_ptr<const GlyphBitmap> fill = glyphBitmap(*it.font, it.glyph, it.scale, 0);
    const float fa = c.color.a;
    for (int j = 0; j < fill->h; ++j) {
      const int py = oy + fill->y + j;
      if (py < 0 || py >= r.height) continue;
      for (int i = 0; i < fill->w; ++i) {
        const int px = ox + fill->x + i;
        if (px < 0 || px >= r.width) continue;
        const float cov = fill->pixels[size_t(j) * fill->w + i] / 255.0f;
        if (cov <= 0.0f) continue;
        const size_t p = size_t(py) * r.width + px;
        const float a = cov * fa;
        float* d = &fillRGBA[p * 4];
        const float ia = 1.0f - a;
        d[0] = c.color.r * a + d[0] * ia;
        d[1] = c.color.g * a + d[1] * ia;
        d[2] = c.color.b * a + d[2] * ia;
        d[3] = a + d[3] * ia;
        claim(p, a, label);
        ink.unionWith(RectI{px, py, px + 1, py + 1});
      }
    }

    // Outline, from a distance field, so it is round at every corner and as
    // thick everywhere as it says.
    std::shared_ptr<const GlyphBitmap> sdf;
    const float outlinePx = s.outline ? std::max(0.0f, s.outlineWidth) * c.emPx : 0.0f;
    int pad = 0;
    if (s.outline && outlinePx >= 0.25f) {
      pad = int(std::ceil(outlinePx)) + 2;
      sdf = glyphBitmap(*it.font, it.glyph, it.scale, pad);
    }
    const float distScale = sdf ? 220.0f / float(pad) : 1.0f;
    auto outlineAt = [&](int px, int py) -> float {  // 0..1 outline coverage at a pixel
      if (!sdf) return 0.0f;
      const int i = px - (ox + sdf->x), j = py - (oy + sdf->y);
      if (i < 0 || j < 0 || i >= sdf->w || j >= sdf->h) return 0.0f;
      const float v = float(sdf->pixels[size_t(j) * sdf->w + i]);
      const float outside = (220.0f - v) / distScale;  // pixels outside the glyph edge
      return std::clamp(outlinePx - outside + 0.5f, 0.0f, 1.0f);
    };
    if (sdf) {
      for (int j = 0; j < sdf->h; ++j) {
        const int py = oy + sdf->y + j;
        if (py < 0 || py >= r.height) continue;
        for (int i = 0; i < sdf->w; ++i) {
          const int px = ox + sdf->x + i;
          if (px < 0 || px >= r.width) continue;
          const float a = outlineAt(px, py);
          if (a <= 0.0f) continue;
          const size_t p = size_t(py) * r.width + px;
          outlineA[p] = a + outlineA[p] * (1.0f - a);
          claim(p, a * s.outlineColor.a, label);
          ink.unionWith(RectI{px, py, px + 1, py + 1});
        }
      }
    }

    // Shadow: the character's fill and outline together, blurred and offset.
    if (s.shadow && s.shadowColor.a > 0.0f) {
      RectI src{ox + fill->x, oy + fill->y, ox + fill->x + fill->w, oy + fill->y + fill->h};
      if (sdf) src.unionWith(RectI{ox + sdf->x, oy + sdf->y, ox + sdf->x + sdf->w, oy + sdf->y + sdf->h});
      if (!src.empty()) {
        const float soft = std::max(0.0f, s.shadowSoftness) * c.emPx;
        const int margin = int(std::ceil(soft)) + 1;
        const int tw = src.width() + 2 * margin, th = src.height() + 2 * margin;
        std::vector<float> tile(size_t(tw) * size_t(th), 0.0f);
        for (int j = 0; j < th; ++j)
          for (int i = 0; i < tw; ++i) {
            const int px = src.x1 - margin + i, py = src.y1 - margin + j;
            float a = 0.0f;
            const int fi = px - (ox + fill->x), fj = py - (oy + fill->y);
            if (fi >= 0 && fj >= 0 && fi < fill->w && fj < fill->h)
              a = fill->pixels[size_t(fj) * fill->w + fi] / 255.0f;
            a = std::max(a, outlineAt(px, py));
            tile[size_t(j) * tw + i] = a;
          }
        blurTile(tile, tw, th, soft);
        const int dx = int(std::lround(s.shadowX * c.emPx));
        const int dy = int(std::lround(-s.shadowY * c.emPx));
        for (int j = 0; j < th; ++j) {
          const int py = src.y1 - margin + j + dy;
          if (py < 0 || py >= r.height) continue;
          for (int i = 0; i < tw; ++i) {
            const int px = src.x1 - margin + i + dx;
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
    }
    c.box = ink;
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
  std::map<int, int> lineOf;
  for (const LaidChar* c : vis) lineOf.emplace(c->line, 0);
  {
    int n = 0;
    for (auto& kv : lineOf) kv.second = n++;
  }
  const size_t nLines = lineOf.size();
  std::vector<std::vector<int>> lineChars(nLines);  // visible indices, in order
  for (size_t v = 0; v < vis.size(); ++v) lineChars[size_t(lineOf[vis[v]->line])].push_back(int(v));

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

  applyLinks(seg, params.linkGroups, nLines);

  seg.labelToGroup.assign(vis.size() + 1, -1);
  for (size_t gi = 0; gi < seg.groups.size(); ++gi)
    for (int l : seg.groups[gi].labels)
      if (l >= 0 && size_t(l) < seg.labelToGroup.size()) seg.labelToGroup[size_t(l)] = int(gi);
  return seg;
}

}  // namespace rta
