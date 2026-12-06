// The Text tab: titles the plugin sets itself, instead of reading them from
// the input's pixels.
//
// Three things live here, all host-independent so the harness can drive them:
//
//  - Fonts. The installed fonts are found by reading the name table of every
//    font file in the system's font folders -- only that table, so listing a few
//    hundred files costs milliseconds -- and drawn with stb_truetype, the same
//    single-file family as stb_image. One implementation for Mac and Windows.
//
//  - Layout and drawing. Lines, wrapping, anchoring and justification; a fill,
//    outline and shadow per character, and a background box under the text.
//    The result is an RGBA image the compositor animates exactly as it would an
//    input title, plus a static layer for the background that does not move.
//
//  - Exact segmentation. The plugin knows which character every pixel belongs
//    to, so detection has nothing to guess: words come from the spaces, lines
//    from the layout, and the character numbers are the ones Show Detection
//    paints for any title.
//
// Character numbering. Overrides, Manual Order, links and the styling selection
// all name characters the way detection does: the VISIBLE characters, counted
// from zero in reading order, with spaces and line breaks not counted. Styling is
// stored against positions in the text itself instead, so that it can follow an
// edit (see remapStyles).
#pragma once

#include <cstdint>
#include <memory>
#include <string>
#include <vector>

#include "image_view.h"
#include "segmentation.h"

#include "pixel_store.h"

namespace rta {

// ------------------------------------------------------------------ fonts

struct FontFace {
  std::string family;  // typographic family, e.g. "Helvetica Neue"
  std::string style;   // e.g. "Bold Italic"
  std::string path;    // file
  int index = 0;       // face within a collection (.ttc)
};

// Every usable face installed, sorted by family then style. Scanned once, on
// first use; later calls return the same list.
const std::vector<FontFace>& installedFonts();

// For a host with no font folders of its own (the browser preview): the list
// to use instead of looking, what looking in given folders finds, and the
// font and picture files drawing wanted since the last call that were not there.
void setInstalledFonts(std::vector<FontFace> faces);
std::vector<FontFace> scanFonts(const std::vector<std::string>& directories);
std::vector<std::string> missingFiles();

// Family names, sorted, one each.
std::vector<std::string> fontFamilies();

// The styles a family has, in a stable order with the regular one first.
std::vector<std::string> fontStyles(const std::string& family);

// A family that exists on this machine, preferring the platform's usual sans.
std::string defaultFontFamily();

// The face for a family and style, falling back sensibly: an unknown style gets
// the family's regular face, an unknown family the default family. Null only if
// no font could be found at all.
const FontFace* findFace(const std::string& family, const std::string& style);

// --------------------------------------------------------------- styling

struct TextColor {
  float r = 1.0f, g = 1.0f, b = 1.0f, a = 1.0f;
  bool operator==(const TextColor& o) const {
    return r == o.r && g == o.g && b == o.b && a == o.a;
  }
};

// What one character changes from the text's own settings. Only the fields
// whose bit is in `set` mean anything; the rest are ignored.
struct CharStyle {
  enum : uint32_t {
    kFamily = 1u << 0,
    kStyle = 1u << 1,
    kSize = 1u << 2,       // multiplier on the text's size
    kColor = 1u << 3,
    kTracking = 1u << 4,   // added to the text's tracking, in em
    kBaseline = 1u << 5,   // shift up, in em
  };
  uint32_t set = 0;
  std::string family, style;
  float size = 1.0f;
  TextColor color;
  float tracking = 0.0f;
  float baseline = 0.0f;

  bool operator==(const CharStyle& o) const;
  bool operator!=(const CharStyle& o) const { return !(*this == o); }
};

// Per-character styling, one entry per code point of the text. Stored in the
// project as runs: "3-7:size=1.5|color=1 0 0 1;12-12:font=Georgia".
std::vector<CharStyle> decodeStyles(const std::string& encoded, size_t count);
std::string encodeStyles(const std::vector<CharStyle>& styles);

// The same styling after the text was edited from `before` to `after`.
// Characters kept on either side of the edit keep theirs; typing over
// characters gives the new ones the first replaced character's style; typing
// inside a styled run carries the run's style, as an editor does; deleted
// characters take theirs with them.
std::vector<CharStyle> remapStyles(const std::string& before, const std::string& after,
                                   const std::vector<CharStyle>& styles);

// Code points of a UTF-8 string. Invalid bytes become U+FFFD.
std::vector<uint32_t> decodeUtf8(const std::string& s);

// True for code points that draw nothing and are not counted as characters.
bool isSpaceCodepoint(uint32_t cp);

// Text positions (code point indices) of the visible characters, in order --
// entry n is where visible character n sits in the text.
std::vector<int> visibleToTextIndex(const std::string& text);

// A character selection as written in the Inspector: visible character numbers
// (the ones Show Detection paints, from 0), separated by commas or spaces, with
// a-b for a run -- "0-4, 7, 9-12". Parsing gives them sorted, each once, and
// ignores anything that is not a number or a run; formatting writes runs of
// three or more as a-b, so the two round-trip.
std::vector<int> parseCharSelection(const std::string& s);
std::string formatCharSelection(std::vector<int> chars);

// The text positions a selection styles: each selected character, plus the
// spaces inside a run of consecutive ones -- as an editor would select "a b"
// -- but not the spaces between two separate picks. Sorted.
std::vector<int> selectionTextPositions(const std::string& text, const std::vector<int>& chars);

// ---------------------------------------------------------------- settings

enum class HAlign { Left = 0, Center = 1, Right = 2 };
enum class VAnchor { Top = 0, Middle = 1, Bottom = 2 };

// What marks each item of a list, in the order the plugin's Bullet menu lists
// them (saved projects store the position, so add new ones at the end only).
//
// The shapes are drawn, not taken from a font: the same dot in every font, as
// crisp at any size, sized from the text's x-height and centred on its letters.
// Numbers, letters and custom text are type, in the text's font, set on the
// baseline. An image is a picture file, as tall as the text's capitals.
enum class BulletType {
  Disc = 0, Circle, Square, HollowSquare, Diamond, HollowDiamond, Triangle, Star,
  Check, Arrow, Chevron, Dash,
  NumberDot,     // 1.
  NumberParen,   // 1)
  NumberRound,   // (1)
  NumberSquare,  // [1]
  LowerDot,      // a.
  LowerParen,    // a)
  UpperDot,      // A.
  RomanLower,    // i.
  RomanUpper,    // I.
  CustomText,    // bulletCustom, with # as the item's number
  Image,         // bulletImage, a picture file
};
constexpr int kBulletTypeCount = int(BulletType::Image) + 1;
// The menu's names, one per BulletType.
const char* bulletTypeName(BulletType t);
// True for the types whose mark is type, numbered or not.
bool bulletIsText(BulletType t);
// The mark for item number n (counting from the first item's number), as
// text; empty for shapes and images.
std::string bulletLabel(BulletType t, const std::string& custom, int n);


struct TextSettings {
  std::string text;
  std::string family, style;
  float size = 0.1f;          // em, as a fraction of frame height
  TextColor color;
  float tracking = 0.0f;      // extra space after each character, em
  float lineSpacing = 1.0f;   // multiplier on the font's own line distance
  // Extra space where a line break starts a new paragraph, em; lines that only
  // wrapped keep Line Spacing. A blank line adds its own height but no second
  // gap, so "A, blank, B" gets one gap plus the blank line.
  float paragraphSpacing = 0.0f;

  float centerX = 0.5f, centerY = 0.5f;  // normalised, y UP (OFX convention)
  HAlign anchorH = HAlign::Center;       // which side of the block sits on the centre
  VAnchor anchorV = VAnchor::Middle;
  HAlign justify = HAlign::Center;       // lines within the block
  float wrapWidth = 0.0f;                // fraction of frame width; 0 never wraps

  bool outline = false;
  TextColor outlineColor{0.0f, 0.0f, 0.0f, 1.0f};
  float outlineWidth = 0.04f;  // em

  bool shadow = false;
  TextColor shadowColor{0.0f, 0.0f, 0.0f, 0.6f};
  float shadowX = 0.04f, shadowY = -0.04f;  // em, y UP
  float shadowSoftness = 0.04f;             // em

  bool background = false;
  TextColor backgroundColor{0.0f, 0.0f, 0.0f, 0.6f};
  float backgroundPadding = 0.25f;  // em
  float backgroundRadius = 0.1f;    // em
  bool backgroundPerLine = true;    // one box per line, or one round the block

  // A bullet before every line of the text (every paragraph: what a line
  // break starts, however many lines it wraps onto). Wrapped lines line up
  // with the text, not the bullet. A bullet is drawn with its item's first
  // character and belongs to it, so it animates with its line, word or
  // character, and character numbers do not change.
  bool bullets = false;
  BulletType bulletType = BulletType::Disc;
  std::string bulletCustom;          // CustomText: any text; # becomes the number
  std::string bulletImage;           // Image: a picture file's path
  int bulletStart = 1;               // the first item's number
  float bulletSize = 1.0f;           // multiplier
  bool bulletOwnColor = false;       // else the text's colour; an image keeps its own unless this tints it
  TextColor bulletColor;
  float bulletIndent = 0.0f;         // em, before the bullet
  float bulletGap = 0.5f;            // em, between the bullet and the text
  float bulletOffsetX = 0.0f, bulletOffsetY = 0.0f;  // em, y UP
  bool bulletSkipFirst = false;      // the first line is a heading: no bullet

  std::vector<CharStyle> styles;  // per code point; shorter means unstyled

  // Everything above, for cache keys.
  uint64_t hash() const;
};

// ------------------------------------------------------------------ result

// One code point as laid out.
struct LaidChar {
  int textIndex = 0;     // position in the text, in code points
  int visibleIndex = -1; // character number, or -1 for spaces and breaks
  uint32_t cp = 0;
  int line = 0;          // layout line, top to bottom, counting empty ones
  int para = 0;          // paragraph (what line breaks separate), wrapped lines included
  int word = -1;         // word number across the text, -1 for spaces
  float x = 0.0f;        // pen position, image pixels, top-down
  float baseline = 0.0f;
  float advance = 0.0f;
  float emPx = 0.0f;
  TextColor color;
  RectI box;             // ink as drawn, outline and shadow included; empty if none
};

struct TextRaster {
  int width = 0, height = 0;
  // Premultiplied RGBA, top-down, stride width * 4: fill, outline and shadow,
  // every pixel owned by one character.
  PixelStore glyphs;
  // The background: premultiplied RGBA, same layout, never animated. Empty when
  // there is none.
  PixelStore under;
  // Per pixel: the visible character it belongs to, plus one; 0 for none.
  std::vector<int32_t> labels;
  std::vector<LaidChar> chars;
  int lineCount = 0;      // lines with something visible on them
  float letterHeight = 0; // median line height, pixels
  uint64_t key = 0;       // TextSettings::hash combined with the size

  ImageView glyphView() const {
    return ImageView{const_cast<float*>(glyphs.data()), width, height, std::ptrdiff_t(width) * 4};
  }
};

// Lays out and draws the text into a width x height frame.
std::shared_ptr<const TextRaster> renderText(const TextSettings& s, int width, int height);

// The key renderText would give that drawing, without drawing it: a cached
// raster with this key is still the right one.
uint64_t textRasterKey(const TextSettings& s, int width, int height);

// The segmentation of a drawn text in the given mode, with the same overrides
// detection honours: merges and splits by character number, then links.
// Object mode is per character, the finest unit there is.
Segmentation segmentText(const TextRaster& raster, const DetectParams& params);

}  // namespace rta
