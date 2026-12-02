// One frame of a title, from its controls: which controls mean what, and how
// the entrance, exit, sequence, reveal range and spacing come together into
// the transforms the compositor draws. Host-independent, so the plugin
// (plugin.cpp) and the panel's browser preview (tools/engine) run the same
// code; each only brings a way to look a control up by name, and the pixels.
#pragma once

#include <algorithm>
#include <string>
#include <vector>

#include "animator.h"
#include "segmentation.h"
#include "text_engine.h"

namespace rta {

// Plain integer lists, as the Merge At / Split Before fields hold them.
// Anything that is not a digit separates, so commas, spaces and a half-typed
// entry all behave, and a malformed field never throws mid-render.
std::vector<int> parseIndexList(const std::string& in);

// Link groups: "3 7 12; 5 9". Each ';' ends a group. A group of one is dropped
// here -- it names nothing to join -- so the half-typed state the overlay goes
// through between the first click and the second never reaches detection and
// never invalidates the analysis cache.
std::vector<std::vector<int>> parseLinkGroups(const std::string& in);

// Everything the animation reads from the controls, apart from the text.
struct TitleParams {
  DetectParams det;        // det.mode is the entrance's Animate By
  SpacingParams spacing;
  AnimParams anim;         // lengths (slide, blur) still to be scaled: the raw* below
  GroupMode outMode = GroupMode::Word;
  int distanceUnits = 0;   // 0 % of frame height, 1 % of text height, 2 pixels
  double rawSlideIn = 0.0, rawBlurIn = 0.0;
  double rawSlideOut = 0.0, rawBlurOut = 0.0;
  std::string sequence;
  int revealStart = 1, revealEnd = 0;
  bool isolate = false;
};

// Reads the controls through `v`, which looks one up by its name:
//   double num(name)   int whole(name)   bool flag(name)   std::string str(name)
//   int choice(name, last)                    menu position, clamped to 0..last
//   void point(name, &x, &y)   TextColor color(name)
// Every control is read by the host's own type, so num is for doubles only.
template <class V>
void readTitleParams(const V& v, TitleParams* out) {
  TitleParams& p = *out;
  DetectParams& det = p.det;
  det.alphaThreshold = float(v.num("alphaThreshold"));
  // minBlobArea is retired -- despeckling is Min Mark Size, relative to letter
  // size. Deliberately not read, so the pixel value an existing project carries
  // cannot keep the old resolution dependence alive.
  det.wordGapSensitivity = float(v.num("wordGapSensitivity"));
  det.autoSlant = v.flag("autoSlant");
  det.italicSlant = float(v.num("italicSlant"));
  det.mergeAt = parseIndexList(v.str("mergeAt"));
  det.splitBefore = parseIndexList(v.str("splitBefore"));
  det.referenceText = v.str("referenceText");
  det.linkGroups = parseLinkGroups(v.str("linkGroups"));
  det.bridgeRadius = std::max(0, v.whole("bridgeRadius"));
  det.charPadding = float(std::max(0.0, v.num("charPadding")));
  det.minMarkArea = float(std::max(0.0, v.num("minMarkArea")));
  det.maxLetterGap = float(std::max(0.0, v.num("characterGap")));
  det.mode = GroupMode(v.choice("groupMode", kGroupModeCount - 1));

  // Where the text sits. Deliberately NOT part of DetectParams: it changes the
  // picture, never the measurement, so it must not invalidate the analysis.
  p.spacing.tracking = float(v.num("tracking"));
  p.spacing.lineSpacing = float(v.num("lineSpacing"));
  p.spacing.trackAnchor = TrackAnchor(v.choice("trackAnchor", 2));
  p.spacing.lineAnchor = LineAnchor(v.choice("lineAnchor", 2));

  AnimParams& anim = p.anim;
  anim.enableIn = v.flag("enableIn");
  anim.enableOut = v.flag("enableOut");
  anim.startTime = v.num("startTime");
  anim.outOffset = v.num("outOffset");
  anim.motionBlur = v.flag("motionBlur");
  anim.shutterAngle = v.num("shutterAngle");
  anim.blurSamples = v.whole("blurSamples");
  anim.adaptiveSamples = v.flag("adaptiveSamples");
  anim.pixelsPerSample = v.num("pixelsPerSample");

  StageSettings& in = anim.in;
  in.animation = Animation(v.choice("animation", 1));
  in.fade = v.flag("fadeIn");
  in.easing = Easing(v.choice("easing", 5));
  in.bezier.springBounce = float(v.num("springBounce"));
  in.bezier.x1 = float(v.num("easeX1"));
  in.bezier.y1 = float(v.num("easeY1"));
  in.bezier.x2 = float(v.num("easeX2"));
  in.bezier.y2 = float(v.num("easeY2"));
  in.order = Order(v.choice("order", 4));
  in.manualOrder = parseIndexList(v.str("manualOrder"));
  p.sequence = v.str("sequence");
  in.lineOrder = LineOrder(v.choice("lineOrder", 1));
  in.randomSeed = v.whole("randomSeed");
  in.duration = v.num("duration");
  in.stagger = v.num("stagger");
  in.staggerByLength = v.flag("staggerByLength");
  in.slideAngle = v.num("slideAngle");
  in.startScale = v.num("startScale");
  in.startRotation = v.num("startRotation");

  // Slide distance and blur are lengths, so they are converted (planFrame) once
  // the segmentation is known -- "% of text height" needs the measured glyphs.
  p.distanceUnits = v.choice("distanceUnits", 2);
  p.rawSlideIn = v.num("slideDistance");
  p.rawBlurIn = v.num("startBlur");

  // The exit either copies the entrance -- optionally mirrored -- or stands on
  // its own set of controls.
  p.outMode = det.mode;
  p.rawSlideOut = p.rawSlideIn;
  p.rawBlurOut = p.rawBlurIn;
  if (v.flag("linkOut")) {
    anim.out = mirrorStage(in, v.flag("mirrorOut"));
  } else {
    StageSettings& o = anim.out;
    p.outMode = GroupMode(v.choice("outGroupMode", kGroupModeCount - 1));
    o.animation = Animation(v.choice("outAnimation", 1));
    o.fade = v.flag("outFade");
    o.easing = Easing(v.choice("outEasing", 5));
    o.bezier = in.bezier;  // the curve editor shapes a single custom curve
    o.bezier.springBounce = float(v.num("outSpringBounce"));
    o.order = Order(v.choice("outOrder", 4));
    o.manualOrder = in.manualOrder;  // one written sequence serves both stages
    o.lineOrder = LineOrder(v.choice("outLineOrder", 1));
    o.randomSeed = v.whole("outRandomSeed");
    o.duration = v.num("outDuration");
    o.stagger = v.num("outStagger");
    o.staggerByLength = in.staggerByLength;  // one switch governs both stages
    o.slideAngle = v.num("outSlideAngle");
    o.startScale = v.num("outStartScale");
    o.startRotation = v.num("outStartRotation");
    p.rawSlideOut = v.num("outSlideDistance");
    p.rawBlurOut = v.num("outStartBlur");
  }

  p.revealStart = std::max(1, v.whole("revealStart"));
  p.revealEnd = v.flag("singleElement") ? p.revealStart : std::max(0, v.whole("revealEnd"));
  p.isolate = v.flag("isolate");
}

// The Text tab's settings. The font's family and style are the host's to fill
// in before this (a menu position or a name, depending on the host).
template <class V>
void readTextSettings(const V& v, TextSettings* out) {
  TextSettings& s = *out;
  s.text = v.str("textString");
  s.size = float(v.num("textSize"));
  s.color = v.color("textColor");
  s.tracking = float(v.num("textTracking"));
  s.lineSpacing = float(v.num("textLineSpacing"));
  s.paragraphSpacing = float(v.num("textParagraphSpacing"));
  v.point("textCenter", &s.centerX, &s.centerY);
  s.anchorH = HAlign(v.choice("textAnchorH", 2));
  s.anchorV = VAnchor(v.choice("textAnchorV", 2));
  s.justify = HAlign(v.choice("textJustify", 2));
  s.wrapWidth = float(v.num("textWrap"));
  s.bullets = v.flag("textBullets");
  if (s.bullets) {
    s.bulletType = BulletType(v.choice("textBulletType", kBulletTypeCount - 1));
    s.bulletCustom = v.str("textBulletText");
    s.bulletImage = v.str("textBulletImage");
    s.bulletStart = v.whole("textBulletStart");
    s.bulletSize = float(v.num("textBulletSize"));
    s.bulletOwnColor = v.flag("textBulletOwnColor");
    s.bulletColor = v.color("textBulletColor");
    s.bulletGap = float(v.num("textBulletGap"));
    s.bulletIndent = float(v.num("textBulletIndent"));
    v.point("textBulletOffset", &s.bulletOffsetX, &s.bulletOffsetY);
    s.bulletSkipFirst = v.flag("textBulletSkipFirst");
  }
  s.outline = v.flag("textOutline");
  s.outlineColor = v.color("textOutlineColor");
  s.outlineWidth = float(v.num("textOutlineWidth"));
  s.shadow = v.flag("textShadow");
  s.shadowColor = v.color("textShadowColor");
  v.point("textShadowOffset", &s.shadowX, &s.shadowY);
  s.shadowSoftness = float(v.num("textShadowSoftness"));
  s.background = v.flag("textBackground");
  s.backgroundColor = v.color("textBackgroundColor");
  s.backgroundPadding = float(v.num("textBackgroundPadding"));
  s.backgroundRadius = float(v.num("textBackgroundRadius"));
  s.backgroundPerLine = v.choice("textBackgroundShape", 1) == 0;
  s.styles = decodeStyles(v.str("textStyles"), decodeUtf8(s.text).size());
}

// The segmentations a frame may need. `out` only with the exit on; `chars`
// only when tracking moves letters (SpacingParams::needsPerCharacter).
struct TitleSegments {
  const Segmentation* in = nullptr;
  const Segmentation* out = nullptr;
  const Segmentation* chars = nullptr;
};

// Where the frame is: clip-relative, and how long the clip is, if known.
struct TitleTime {
  double frames = 0.0;
  double clipLength = 0.0;
  bool haveLength = false;
};

// One frame worked out: what to draw (unitSeg, taps(), pivots) and what the
// overlay reports about it.
struct FramePlan {
  const Segmentation* useSeg = nullptr;   // the stage's own units
  const Segmentation* unitSeg = nullptr;  // what is drawn: those, or characters
  int taps = 1;
  std::vector<GroupTransform> transforms;  // of useSeg, reveal range applied
  std::vector<GroupTransform> unitTaps;    // of unitSeg, when spacing moved it
  std::vector<float> pivots;
  bool spaced = false;
  const std::vector<GroupTransform>& drawTaps() const { return spaced ? unitTaps : transforms; }
  const float* pivotData() const { return spaced ? pivots.data() : nullptr; }

  std::vector<int> seqRank;
  std::vector<SequenceCue> seqCues, seqDropped;
  double inSpan = 0.0, outSpan = 0.0;
  double inStartFrame = 0.0, inEndFrame = 0.0;
  bool outUsable = false;
  FitReport fit;
};

// `frameHeight` is the picture's height in pixels; `pixelScale` turns authored
// pixels (Distance In: Pixels) into this picture's.
FramePlan planFrame(const TitleParams& p, const TitleSegments& segs, const TitleTime& time,
                    int frameHeight, double pixelScale);

}  // namespace rta
