// The Text tab's engine, outside any host: fonts, layout, drawing, styling and
// the exact segmentation.
//
//   texttest --fonts [filter]                 list installed families and styles
//   texttest out.png [options]                draw text over a checkerboard
//     --text "Hello\nWorld"   (\n is a line break)
//     --font "Helvetica Neue" --style Bold --size 0.12 --color r,g,b,a
//     --tracking 0.05 --linespacing 1.2 --paraspacing 0.5 --center 0.5,0.5
//     --anchor l|c|r --vanchor t|m|b --justify l|c|r --wrap 0.4
//     --outline 0.05 --outlinecolor 0,0,0,1
//     --shadow 0.04,-0.04 --shadowsoft 0.05 --shadowcolor 0,0,0,0.6
//     --bg --bgcolor 0.1,0.1,0.1,0.8 --bgpad 0.3 --bgradius 0.15 --bgblock
//     --styles "0-4:size=1.5|color=1 0.2 0.2 1"
//     --mode char|word|line|para --boxes          outline each unit, as Show Detection would
//     --strip N                                 N frames of the entrance, stacked
//     --size-px WxH                             frame size (default 1920x1080)
//     --time                                    report how long drawing took
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cctype>
#include <cstring>
#include <string>
#include <vector>

#define STB_IMAGE_WRITE_IMPLEMENTATION
#include "stb_image_write.h"

#include "animator.h"
#include "compositor.h"
#include "text_engine.h"

namespace {

rta::TextColor parseColor(const char* s) {
  rta::TextColor c;
  std::sscanf(s, "%f,%f,%f,%f", &c.r, &c.g, &c.b, &c.a);
  return c;
}

rta::HAlign parseH(const char* s) {
  return s[0] == 'l' ? rta::HAlign::Left : s[0] == 'r' ? rta::HAlign::Right : rta::HAlign::Center;
}
rta::VAnchor parseV(const char* s) {
  return s[0] == 't' ? rta::VAnchor::Top : s[0] == 'b' ? rta::VAnchor::Bottom : rta::VAnchor::Middle;
}

// Premultiplied float RGBA over a checkerboard, to 8-bit.
std::vector<unsigned char> toPixels(const std::vector<float>& img, int w, int h) {
  std::vector<unsigned char> out(size_t(w) * h * 3);
  for (int y = 0; y < h; ++y)
    for (int x = 0; x < w; ++x) {
      const size_t p = size_t(y) * w + x;
      const float bg = ((x / 24 + y / 24) & 1) ? 0.30f : 0.22f;
      for (int c = 0; c < 3; ++c) {
        const float v = img[p * 4 + c] + bg * (1.0f - img[p * 4 + 3]);
        out[p * 3 + c] = (unsigned char)std::min(255.0f, std::max(0.0f, v * 255.0f + 0.5f));
      }
    }
  return out;
}

void drawBox(std::vector<unsigned char>& px, int w, int h, const rta::RectI& b, int hue) {
  static const unsigned char pal[6][3] = {{255, 60, 70}, {60, 220, 255}, {255, 215, 40},
                                          {90, 255, 90}, {255, 120, 255}, {255, 160, 50}};
  const unsigned char* c = pal[hue % 6];
  auto put = [&](int x, int y) {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    for (int k = 0; k < 3; ++k) px[(size_t(y) * w + x) * 3 + k] = c[k];
  };
  for (int x = b.x1; x < b.x2; ++x) {
    put(x, b.y1);
    put(x, b.y2 - 1);
  }
  for (int y = b.y1; y < b.y2; ++y) {
    put(b.x1, y);
    put(b.x2 - 1, y);
  }
}

}  // namespace

int main(int argc, char** argv) {
  if (argc < 2) {
    std::fprintf(stderr, "usage: texttest --fonts [filter] | texttest out.png [options]\n");
    return 2;
  }
  if (!std::strcmp(argv[1], "--selftest")) {
    // Styling storage and how it follows an edit: the parts of character styling
    // that do not need a picture to check.
    int fails = 0;
    auto check = [&](bool ok, const char* what) {
      std::printf("%-58s %s\n", what, ok ? "ok" : "FAILED");
      if (!ok) ++fails;
    };
    using rta::CharStyle;
    auto styled = [](float size) {
      CharStyle s;
      s.set = CharStyle::kSize;
      s.size = size;
      return s;
    };
    auto sizes = [](const std::vector<CharStyle>& v) {
      std::string o;
      for (const CharStyle& s : v) o += (s.set & CharStyle::kSize) ? char('0' + int(s.size)) : '.';
      return o;
    };
    // "Hello world" with "llo" at size 2.
    std::vector<CharStyle> st(11);
    for (int i = 2; i <= 4; ++i) st[size_t(i)] = styled(2.0f);
    CharStyle fancy;
    fancy.set = CharStyle::kFamily | CharStyle::kStyle | CharStyle::kColor | CharStyle::kBaseline;
    fancy.family = "Odd;Name|With=Chars:%";
    fancy.style = "Bold Italic";
    fancy.color = rta::TextColor{0.25f, 0.5f, 1.0f, 0.75f};
    fancy.baseline = -0.125f;
    st[7] = fancy;
    const std::string enc = rta::encodeStyles(st);
    const auto dec = rta::decodeStyles(enc, 11);
    check(dec == st, "encode then decode gives the same styling back");
    check(rta::encodeStyles(rta::decodeStyles("", 5)).empty(), "no styling encodes to nothing");
    check(sizes(rta::remapStyles("Hello world", "Hello world!", st)) == "..222.......",
          "typing after the text keeps every style where it was");
    check(sizes(rta::remapStyles("Hello world", ">>Hello world", st)) == "....222......",
          "typing before the text moves the styles along with it");
    check(sizes(rta::remapStyles("Hello world", "Helxlo world", st)) == "..2222......",
          "typing inside a styled run takes the run's style");
    check(sizes(rta::remapStyles("Hello world", "Hello, world", st)) == "..222.......",
          "typing just after a styled run does not take its style");
    check(sizes(rta::remapStyles("Hello world", "Heo world", st)) == "..2......",
          "deleting styled characters takes their style with them");
    check(sizes(rta::remapStyles("Hello world", "Hello world", st)) == sizes(st),
          "no edit, no change");
    check(sizes(rta::remapStyles("Hello world", "HeXY world", st)) == "..22......",
          "typing over styled characters takes the first one's style");
    check(sizes(rta::remapStyles("Hello world", "Hello worLD!", st)) == "..222.......",
          "typing over plain characters stays plain");
    check(sizes(rta::remapStyles("Hello world", "Hello there", st)) == "..222......",
          "typing over plain characters just after a styled run stays plain");
    const auto vis = rta::visibleToTextIndex("A b\n c");
    check(vis == std::vector<int>({0, 2, 5}), "character numbers skip spaces and line breaks");
    const auto cps = rta::decodeUtf8("a\xC3\xA9\xE2\x82\xAC\xF0\x9F\x98\x80\r\nb");
    check(cps == std::vector<uint32_t>({'a', 0xE9, 0x20AC, 0x1F600, '\n', 'b'}),
          "UTF-8 decodes, and CRLF is one line break");
    check(rta::parseCharSelection("0-4, 7 9 - 11,2") ==
              std::vector<int>({0, 1, 2, 3, 4, 7, 9, 10, 11}),
          "a selection reads runs, commas and spaces, sorted and once each");
    check(rta::parseCharSelection("5-3, x, , -") == std::vector<int>({3, 4, 5}),
          "a backwards run is the same run, and junk is skipped");
    check(rta::parseCharSelection("").empty(), "an empty selection is nothing");
    check(rta::formatCharSelection({9, 0, 1, 2, 3, 7, 10, 11}) == "0-3, 7, 9-11",
          "runs of three or more are written a-b");
    check(rta::formatCharSelection({4, 5}) == "4, 5", "a pair is written as two numbers");
    check(rta::parseCharSelection(rta::formatCharSelection({1, 2, 3, 8})) ==
              std::vector<int>({1, 2, 3, 8}),
          "a selection round-trips");
    // "Ab cd e": visible 0 A, 1 b, 2 c, 3 d, 4 e at positions 0 1 3 4 6.
    check(rta::selectionTextPositions("Ab cd e", {1, 2}) == std::vector<int>({1, 2, 3}),
          "a run across a space takes the space");
    check(rta::selectionTextPositions("Ab cd e", {0, 4}) == std::vector<int>({0, 6}),
          "separate picks leave the spaces between alone");
    check(rta::selectionTextPositions("Ab cd e", {4, 99}) == std::vector<int>({6}),
          "numbers past the text are ignored");

    // Spring easing: settles exactly, overshoots by its Bounce, wobbles back.
    auto spring = [](float t, float bounce) {
      rta::BezierEasing b;
      b.springBounce = bounce;
      return rta::applyEasing(t, rta::Easing::Spring, b);
    };
    auto peakAndDip = [&](float bounce, float* peak, float* dip, float* step) {
      *peak = 0.0f;
      *dip = 2.0f;
      *step = 0.0f;
      bool passed = false;
      float prev = 0.0f;
      for (int i = 0; i <= 2000; ++i) {
        const float e = spring(i / 2000.0f, bounce);
        *step = std::max(*step, std::fabs(e - prev));
        prev = e;
        *peak = std::max(*peak, e);
        if (e > 1.0f) passed = true;
        if (passed && *peak > 1.0f && e < *dip) *dip = e;
      }
    };
    bool ends = true;
    for (float b : {0.0f, 0.1f, 0.25f, 0.5f, 0.8f, 0.95f})
      ends = ends && std::fabs(spring(0.0f, b)) < 1e-6f && std::fabs(spring(1.0f, b) - 1.0f) < 1e-5f;
    check(ends, "a spring starts on 0 and comes to rest exactly on 1");
    float peak, dip, step;
    peakAndDip(0.22f, &peak, &dip, &step);
    check(std::fabs(peak - 1.22f) < 0.01f, "Bounce 0.22 overshoots by 22%");
    check(step < 0.01f, "the curve is smooth (no jump between samples)");
    peakAndDip(0.0f, &peak, &dip, &step);
    check(peak < 1.0005f, "Bounce 0 arrives without passing the end");
    peakAndDip(0.5f, &peak, &dip, &step);
    check(std::fabs(peak - 1.5f) < 0.01f && dip < 0.8f,
          "Bounce 0.5 overshoots by half, then swings back short");
    // Fade: on, opacity follows the motion; off, a unit is opaque for as long
    // as it is drawn, and still not drawn before its entrance or after its exit.
    {
      rta::StageSettings in, out;
      in.duration = out.duration = 10.0;
      auto at = [&](double frame, bool fadeIn, bool fadeOut) {
        in.fade = fadeIn;
        out.fade = fadeOut;
        // entrance over frames 0..10, exit over 40..50
        return rta::transformCombined(0.0, 0.0, frame, 0.0, 40.0, in, out, true, true);
      };
      check(at(3, true, true).opacity < 0.95f, "with Fade, a unit mid-entrance is see-through");
      check(at(3, false, true).visible && at(3, false, true).opacity == 1.0f,
            "without Fade, a unit mid-entrance is opaque");
      check(std::fabs(at(3, false, true).offsetY) > 0.0f || in.slideDistance == 0.0,
            "without Fade, it still moves");
      check(!at(-1, false, true).visible, "without Fade, nothing shows before the entrance");
      check(at(45, true, false).opacity == 1.0f && at(45, true, true).opacity < 0.95f,
            "the exit's Fade is its own");
      check(!at(51, true, false).visible, "without Fade, nothing shows after the exit");
    }
    std::printf("%s\n", fails ? "SELFTEST FAILURES" : "all checks pass");
    return fails ? 1 : 0;
  }
  if (!std::strcmp(argv[1], "--fonts")) {
    const auto t0 = std::chrono::steady_clock::now();
    const auto& faces = rta::installedFonts();
    const double ms =
        std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
    const char* filter = argc > 2 ? argv[2] : nullptr;
    int shown = 0;
    for (const auto& f : faces) {
      if (filter && f.family.find(filter) == std::string::npos) continue;
      if (++shown <= 60) std::printf("%-36s %-24s %s#%d\n", f.family.c_str(), f.style.c_str(), f.path.c_str(), f.index);
    }
    std::printf("%zu faces in %zu families, scanned in %.0f ms; default family: %s\n", faces.size(),
                rta::fontFamilies().size(), ms, rta::defaultFontFamily().c_str());
    return 0;
  }

  rta::TextSettings s;
  s.text = "Text Animator";
  s.family = rta::defaultFontFamily();
  int W = 1920, H = 1080, strip = 0;
  bool boxes = false, timeIt = false;
  rta::GroupMode mode = rta::GroupMode::Word;
  std::string styles;
  for (int i = 2; i < argc; ++i) {
    auto next = [&]() -> const char* { return i + 1 < argc ? argv[++i] : ""; };
    const char* a = argv[i];
    if (!std::strcmp(a, "--text")) {
      std::string t = next(), u;
      for (size_t k = 0; k < t.size(); ++k) {
        if (t[k] == '\\' && k + 1 < t.size() && t[k + 1] == 'n') {
          u += '\n';
          ++k;
        } else {
          u += t[k];
        }
      }
      s.text = u;
    } else if (!std::strcmp(a, "--font")) s.family = next();
    else if (!std::strcmp(a, "--style")) s.style = next();
    else if (!std::strcmp(a, "--size")) s.size = float(std::atof(next()));
    else if (!std::strcmp(a, "--color")) s.color = parseColor(next());
    else if (!std::strcmp(a, "--tracking")) s.tracking = float(std::atof(next()));
    else if (!std::strcmp(a, "--linespacing")) s.lineSpacing = float(std::atof(next()));
    else if (!std::strcmp(a, "--paraspacing")) s.paragraphSpacing = float(std::atof(next()));
    else if (!std::strcmp(a, "--center")) std::sscanf(next(), "%f,%f", &s.centerX, &s.centerY);
    else if (!std::strcmp(a, "--anchor")) s.anchorH = parseH(next());
    else if (!std::strcmp(a, "--vanchor")) s.anchorV = parseV(next());
    else if (!std::strcmp(a, "--justify")) s.justify = parseH(next());
    else if (!std::strcmp(a, "--wrap")) s.wrapWidth = float(std::atof(next()));
    else if (!std::strcmp(a, "--outline")) {
      s.outline = true;
      s.outlineWidth = float(std::atof(next()));
    } else if (!std::strcmp(a, "--outlinecolor")) s.outlineColor = parseColor(next());
    else if (!std::strcmp(a, "--shadow")) {
      s.shadow = true;
      std::sscanf(next(), "%f,%f", &s.shadowX, &s.shadowY);
    } else if (!std::strcmp(a, "--shadowsoft")) s.shadowSoftness = float(std::atof(next()));
    else if (!std::strcmp(a, "--shadowcolor")) s.shadowColor = parseColor(next());
    else if (!std::strcmp(a, "--bg")) s.background = true;
    else if (!std::strcmp(a, "--bgcolor")) s.backgroundColor = parseColor(next());
    else if (!std::strcmp(a, "--bgpad")) s.backgroundPadding = float(std::atof(next()));
    else if (!std::strcmp(a, "--bgradius")) s.backgroundRadius = float(std::atof(next()));
    else if (!std::strcmp(a, "--bgblock")) s.backgroundPerLine = false;
    else if (!std::strcmp(a, "--styles")) styles = next();
    else if (!std::strcmp(a, "--bullet")) {  // a type number (BulletType), or its menu name
      s.bullets = true;
      const char* v = next();
      s.bulletType = rta::BulletType(0);
      for (int k = 0; k < rta::kBulletTypeCount; ++k)
        if (!std::strcmp(v, rta::bulletTypeName(rta::BulletType(k)))) s.bulletType = rta::BulletType(k);
      if (std::isdigit(static_cast<unsigned char>(v[0])) && !std::strchr(v, '.') && !std::strchr(v, ')'))
        s.bulletType = rta::BulletType(std::atoi(v));
    } else if (!std::strcmp(a, "--bullettext")) s.bulletCustom = next();
    else if (!std::strcmp(a, "--bulletimage")) s.bulletImage = next();
    else if (!std::strcmp(a, "--bulletstart")) s.bulletStart = std::atoi(next());
    else if (!std::strcmp(a, "--bulletsize")) s.bulletSize = float(std::atof(next()));
    else if (!std::strcmp(a, "--bulletcolor")) {
      s.bulletOwnColor = true;
      s.bulletColor = parseColor(next());
    } else if (!std::strcmp(a, "--bulletindent")) s.bulletIndent = float(std::atof(next()));
    else if (!std::strcmp(a, "--bulletgap")) s.bulletGap = float(std::atof(next()));
    else if (!std::strcmp(a, "--bulletoffset")) std::sscanf(next(), "%f,%f", &s.bulletOffsetX, &s.bulletOffsetY);
    else if (!std::strcmp(a, "--bulletskip")) s.bulletSkipFirst = true;
    else if (!std::strcmp(a, "--mode")) {
      const char* m = next();
      mode = !std::strcmp(m, "char") ? rta::GroupMode::Character
             : !std::strcmp(m, "line") ? rta::GroupMode::Line
             : !std::strcmp(m, "para") ? rta::GroupMode::Paragraph : rta::GroupMode::Word;
    } else if (!std::strcmp(a, "--boxes")) boxes = true;
    else if (!std::strcmp(a, "--strip")) strip = std::atoi(next());
    else if (!std::strcmp(a, "--size-px")) std::sscanf(next(), "%dx%d", &W, &H);
    else if (!std::strcmp(a, "--time")) timeIt = true;
  }
  s.styles = rta::decodeStyles(styles, rta::decodeUtf8(s.text).size());

  const auto t0 = std::chrono::steady_clock::now();
  const auto raster = rta::renderText(s, W, H);
  const double drawMs =
      std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
  const auto t1 = std::chrono::steady_clock::now();
  const auto raster2 = rta::renderText(s, W, H);  // glyphs now cached
  const double redrawMs =
      std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t1).count();
  (void)raster2;

  rta::DetectParams dp;
  dp.mode = mode;
  const rta::Segmentation seg = rta::segmentText(*raster, dp);
  std::printf("%dx%d  lines=%d  groups=%zu  letterHeight=%.1f\n", W, H, seg.lineCount,
              seg.groups.size(), raster->letterHeight);
  for (size_t g = 0; g < seg.groups.size() && g < 40; ++g) {
    const auto& gr = seg.groups[g];
    std::printf("  [%2zu] line=%d idx=%d first=%d  x=%d..%d y=%d..%d  chars=%d\n", g, gr.line,
                gr.indexInLine, gr.glyphIndex, gr.bbox.x1, gr.bbox.x2, gr.bbox.y1, gr.bbox.y2,
                gr.glyphCount);
  }
  if (timeIt) std::printf("draw %.1f ms (cold), %.1f ms (glyphs cached)\n", drawMs, redrawMs);

  // The picture: background, then the text, then the boxes if asked.
  std::vector<float> frame(size_t(W) * H * 4, 0.0f);
  auto over = [&](const auto& top) {
    for (size_t p = 0; p < size_t(W) * H; ++p) {
      const float ia = 1.0f - top[p * 4 + 3];
      for (int c = 0; c < 4; ++c) frame[p * 4 + c] = top[p * 4 + c] + frame[p * 4 + c] * ia;
    }
  };
  if (strip <= 0) {
    if (!raster->under.empty()) over(raster->under);
    over(raster->glyphs);
    std::vector<unsigned char> px = toPixels(frame, W, H);
    if (boxes)
      for (size_t g = 0; g < seg.groups.size(); ++g) drawBox(px, W, H, seg.groups[g].bbox, int(g));
    return stbi_write_png(argv[1], W, H, 3, px.data(), W * 3) ? 0 : 1;
  }

  // An entrance through the real compositor, N frames stacked.
  rta::AnimParams anim;
  anim.in.slideDistance = 0.05 * H;
  const std::vector<int> rank = rta::revealOrder(seg.groups, seg.lineCount, anim.in);
  const std::vector<double> delays = rta::revealDelays(seg.groups, rank, anim.in);
  const double span = rta::stageSpan(rta::maxDelay(delays), anim.in);
  const int taps = rta::tapCount(anim);
  std::vector<unsigned char> all;
  const rta::ImageView srcView = raster->glyphView();
  for (int f = 0; f < strip; ++f) {
    const double t = span * double(f) / double(std::max(1, strip - 1));
    std::vector<rta::GroupTransform> xf(seg.groups.size() * size_t(taps));
    for (size_t g = 0; g < seg.groups.size(); ++g)
      rta::transformTaps(rta::Stage::In, delays[g], t, anim.startTime, anim, anim.in, &xf[g * size_t(taps)]);
    std::fill(frame.begin(), frame.end(), 0.0f);
    if (!raster->under.empty()) frame.assign(raster->under.begin(), raster->under.end());
    std::vector<float> comp(size_t(W) * H * 4, 0.0f);
    rta::ImageView dst{comp.data(), W, H, std::ptrdiff_t(W) * 4};
    rta::compositeGroups(dst, srcView, seg, xf, taps, rta::RectI{0, 0, W, H});
    over(comp);
    const std::vector<unsigned char> px = toPixels(frame, W, H);
    all.insert(all.end(), px.begin(), px.end());
  }
  return stbi_write_png(argv[1], W, H * strip, 3, all.data(), W * 3) ? 0 : 1;
}
