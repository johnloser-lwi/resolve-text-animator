#include "title.h"

namespace rta {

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

FramePlan planFrame(const TitleParams& p, const TitleSegments& segs, const TitleTime& time,
                    int frameHeight, double pixelScale) {
  FramePlan plan;
  const Segmentation* segIn = segs.in;
  const Segmentation* segOut = segs.out;
  AnimParams anim = p.anim;
  const double frames = time.frames;

  // The entrance and exit are evaluated TOGETHER when they share a grouping, so
  // an exit that begins before the entrance has settled blends with it instead
  // of cutting it off. With different group modes the two segmentations have
  // different groups and there is nothing to combine, so that case still picks
  // one stage per frame.
  const bool combined = anim.enableOut && p.outMode == p.det.mode && segOut && !segOut->empty();

  Stage stage = Stage::Settled;
  const Segmentation* useSeg = segIn;
  const StageSettings* useSet = &anim.in;
  double stageStart = anim.startTime;
  double rawSlide = p.rawSlideIn, rawBlur = p.rawBlurIn;

  // Each stage's span -- first unit starting to last unit settling -- which is
  // what the timeline overlay draws. Both are taken from their own grouping
  // and settings regardless of which stage this frame happens to be in.
  plan.seqRank = revealOrder(segIn->groups, segIn->lineCount, anim.in);
  const std::vector<double> seqDelay = revealDelays(segIn->groups, plan.seqRank, anim.in);
  plan.inSpan = stageSpan(maxDelay(seqDelay), anim.in);

  // The sequence: cues that hold the entrance at chosen elements until chosen
  // frames. Resolved to one number per group -- frames to add to its start --
  // and applied below by handing the evaluator a shifted time, so nothing the
  // compositor sees changes shape. No cues, all zeros, and every subtraction
  // below is of exactly 0.0.
  plan.seqCues = validSequence(parseSequence(p.sequence), &plan.seqDropped);
  const std::vector<double> seqShift =
      sequenceShifts(plan.seqRank, seqDelay, anim.in, anim.startTime, plan.seqCues);
  plan.inStartFrame = anim.startTime;
  plan.inEndFrame = anim.startTime + plan.inSpan;
  if (!plan.seqCues.empty() && !seqShift.empty()) {
    double first = 1.0e300, last = -1.0e300;
    for (size_t i = 0; i < seqShift.size(); ++i) {
      const double st = anim.startTime + seqDelay[i] * anim.in.stagger + seqShift[i];
      first = std::min(first, st);
      last = std::max(last, st);
    }
    plan.inStartFrame = first;
    plan.inEndFrame = last + anim.in.duration;
  }

  double outSeqStart = 0.0;
  if (anim.enableOut && time.haveLength && segOut && !segOut->empty()) {
    {
      const std::vector<int> rOut = revealOrder(segOut->groups, segOut->lineCount, anim.out);
      plan.outSpan = stageSpan(
          maxDelay(revealDelays(segOut->groups, rOut, anim.out)), anim.out);
      outSeqStart = time.clipLength - anim.outOffset - plan.outSpan;
    }
    plan.outUsable = true;
  }

  if (!combined) {
    if (plan.outUsable && frames >= outSeqStart) {
      stage = Stage::Out;
      useSeg = segOut;
      useSet = &anim.out;
      stageStart = outSeqStart;
      rawSlide = p.rawSlideOut;
      rawBlur = p.rawBlurOut;
    }
    if (stage != Stage::Out) stage = anim.enableIn ? Stage::In : Stage::Settled;
  } else {
    stage = anim.enableIn ? Stage::In : Stage::Settled;
  }


  // Lengths are authored as a ratio so the motion looks identical at 1080p and
  // 4K. renderScale only tracks proxy scale, not timeline resolution, so it
  // cannot do this on its own: at a 4K timeline it is still 1.0 while the frame
  // and the text have both doubled.
  double lengthScale = pixelScale;  // Pixels: authored at full res
  if (p.distanceUnits == 0) {
    lengthScale = frameHeight / 100.0;  // % of frame height
  } else if (p.distanceUnits == 1) {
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
  StageSettings active = *useSet;
  active.slideDistance = rawSlide * lengthScale;
  active.startBlur = rawBlur * lengthScale;
  // tapCount looks at both stages, so keep them in step with the scaling.
  anim.in.startBlur = p.rawBlurIn * lengthScale;
  anim.out.startBlur = p.rawBlurOut * lengthScale;

  const std::vector<int> rank = revealOrder(useSeg->groups, useSeg->lineCount, active);
  const std::vector<double> delayIn = revealDelays(useSeg->groups, rank, active);
  // Cues are written against the entrance's own grouping and order. A frame
  // drawing the exit in a grouping of its own has different units, and a shift
  // indexed by the entrance's would land on the wrong ones.
  const bool seqActive = !plan.seqCues.empty() && useSeg == segIn &&
                         stage != Stage::Out && seqShift.size() == useSeg->groups.size();

  StageSettings outActive = anim.out;
  outActive.slideDistance = p.rawSlideOut * lengthScale;
  outActive.startBlur = p.rawBlurOut * lengthScale;
  const bool useCombined = combined && plan.outUsable;
  // Both stages share a grouping, so each group can be asked for both and take
  // whichever is further from settled.
  const std::vector<int> rankOut =
      useCombined ? revealOrder(useSeg->groups, useSeg->lineCount, outActive)
                  : std::vector<int>();
  const std::vector<double> delayOut =
      useCombined ? revealDelays(useSeg->groups, rankOut, outActive) : std::vector<double>();

  // Fills `out` with exactly `n` taps per group, through the same evaluator the
  // real render uses -- the measuring pass must not be a second implementation
  // that can drift from it.
  auto buildTaps = [&](int n, std::vector<GroupTransform>& out) {
    AnimParams q = anim;
    if (n <= 1) {
      // tapCount only answers 1 when nothing asks for supersampling.
      q.motionBlur = false;
      q.in.startBlur = 0.0;
      q.out.startBlur = 0.0;
    } else {
      q.blurSamples = n;
    }
    const int got = tapCount(q);
    out.assign(useSeg->groups.size() * size_t(got), GroupTransform());
    for (size_t i = 0; i < useSeg->groups.size(); ++i) {
      // Moving the clock back by the shift is the same as moving this group's
      // start forward by it. The exit's start goes back by the same amount in
      // the combined case, so the exit stays exactly where it was and only the
      // entrance moves.
      const double sh = seqActive ? seqShift[i] : 0.0;
      if (useCombined)
        transformTapsCombined(delayIn[i], delayOut[i], frames - sh, anim.startTime,
                                   outSeqStart - sh, q, active, outActive,
                                   &out[i * size_t(got)]);
      else
        transformTaps(stage, delayIn[i], frames - sh, stageStart, q, active,
                           &out[i * size_t(got)]);
    }
    return got;
  };

  int taps = tapCount(anim);
  std::vector<GroupTransform>& transforms = plan.transforms;

  if (taps > 1 && anim.adaptiveSamples) {
    // Two taps land exactly on the shutter's ends, which is all the measurement
    // needs: how far anything travels between them, and how wide the defocus is.
    std::vector<GroupTransform> ends;
    buildTaps(2, ends);
    taps = adaptiveTapCount(useSeg->groups, ends, taps, anim.pixelsPerSample);
    if (taps == 2)
      transforms.swap(ends);  // already have them
    else
      taps = buildTaps(taps, transforms);
  } else {
    taps = buildTaps(taps, transforms);
  }

  // Room check for the indicator, using the group count we just measured.
  {
    const double mdIn = maxDelay(delayIn);
    const double mdOut = useCombined ? maxDelay(delayOut) : mdIn;
    const double seqExtra =
        plan.seqCues.empty() ? 0.0 : plan.inEndFrame - (anim.startTime + plan.inSpan);
    plan.fit = checkFit(mdIn, mdOut, anim, time.clipLength, time.haveLength, seqExtra);
  }

  // Reveal range: which elements this clip introduces at all. Applied to the
  // finished transforms, after the animation has had its say, because it says
  // what EXISTS here rather than how anything moves -- so it composes with any
  // Order, including a hand-written one. `rank` is the entrance order, so the
  // numbers here mean the same thing the reveal does -- including a hand-picked
  // sequence.
  applyRevealRange(rank, p.revealStart, p.revealEnd, p.isolate, taps, &transforms);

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
  plan.useSeg = useSeg;
  plan.unitSeg = useSeg;
  plan.taps = taps;
  if (p.spacing.any()) {
    if (p.spacing.needsPerCharacter() && segs.chars && !segs.chars->empty())
      plan.unitSeg = segs.chars;
    const std::vector<int> unitToGroup = mapUnitsToGroups(*plan.unitSeg, *useSeg);
    const std::vector<float> offsets = spacingOffsets(*plan.unitSeg, p.spacing);
    applySpacing(*plan.unitSeg, *useSeg, unitToGroup, offsets, transforms, taps, &plan.unitTaps,
                 &plan.pivots);
    plan.spaced = true;
  }
  return plan;
}

}  // namespace rta
