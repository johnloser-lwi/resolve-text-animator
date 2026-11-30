---
name: text-animator-title
description: Style and animate Text Animator titles in DaVinci Resolve from a plain description, while the user stays on the Edit page. Use when the user wants a Text Animator Title (or any Fusion comp with the Text Animator node) restyled or reanimated — font, size, colour, outline, shadow, background box, bullets and numbered lists, position, per-word or per-character colour/size, and the in/out animation (fade, slide, scale, rotate, blur, timing, order, easing). Triggers on things like "make this title gold with a soft shadow", "animate it word by word rising from below", "lower third on the left", "make the word FREE red and bigger", "typewriter it", "faster", "add an exit".
---

# Text Animator Title

Text Animator is an OFX plugin (`ofx.com.johnlwi.TextAnimator`). Its **Text
Animator Title** is a Fusion title: a group holding a transparent Background
and the Text Animator node. Every look and every animation is a plain
parameter on that node, so a description becomes a set of `SetInput` calls,
and nothing is ever keyframed. This skill does that through the Resolve
scripting MCP (`run_script`, `get_image`) while the user stays on the Edit
page.

[reference.md](reference.md) lists every parameter: name, type, range,
options and what it does. Read it before choosing values.

## Ground rules

- **Do not change what the user is looking at.** No `OpenPage`, no
  `SetCurrentTimecode`, no selecting clips, no clicking the UI. Everything
  here goes through the comp object of the clip.
- **One undo step per request**: wrap the writes in
  `comp.StartUndo(...)` / `comp.EndUndo(True)`, so Cmd-Z in Resolve takes the
  whole change back.
- **Only change what was asked.** Read the current values first; a request
  for "a red outline" leaves the font, size and animation alone.
- **Never write** `textFont` or `textStyle` yourself (`ta_set` does it from the
  names), nor `macroLayout`, `clickMode`, the tab rows
  (`inspectorTabs`, `inspectorTabsMore`), `hostWarning`, and the retired
  `charPick`, `charFirst`, `charLast`, `orderPick`, `linkMode`,
  `sequencePick`, `startBlurSamples`, `minBlobArea`. Push buttons (Select
  All, Clear, Set Start to Playhead, Save/Load Preset) cannot be pressed
  from a script: write the values they would have written.
- `textEnable` must be 1 for the title to draw its own text. It already is
  in a Text Animator Title; turn it on only for a bare Text Animator node in
  a comp, and then set `textBlend` (0 Replace, 1 Text Over Input) as wanted.
- When both change, write `textString` **before** `textStyles`: changing the
  text re-maps the existing styles to the new text, and would scramble
  styles written for it in advance.
- The Edit page's **Open FX** version of the effect (dragged onto a clip from
  Effects › Open FX) is not reachable from scripting. If that is what the user
  has, say so: the title, or a Fusion comp with the node, can be driven; that
  one has to be set by hand.

## Step 1 — find the titles

The selected clips, or else the clip under the playhead; within each, every
Text Animator node (a title is a group, an older one a macro, and a Fusion
comp may hold more than one). Paste this at the top of every `run_script`
(the sandbox cannot import files, and has `resolve` but not `fusion` or
`bmd`):

```python
TA_ID = "ofx.com.johnlwi.TextAnimator"
COLORS = {"textColor", "textOutlineColor", "textShadowColor", "textBackgroundColor", "textBulletColor"}
POINTS = {"textCenter", "textShadowOffset", "textBulletOffset"}

def ta_targets():
    proj = resolve.GetProjectManager().GetCurrentProject()
    tl = proj.GetCurrentTimeline()
    items = list(tl.GetSelectedClips() or [])
    if not items:
        it = tl.GetCurrentVideoItem()
        items = [it] if it else []
    found = []
    for it in items:
        for i in range(1, (it.GetFusionCompCount() or 0) + 1):
            comp = it.GetFusionCompByIndex(i)
            for t in comp.GetToolList(False).values():
                if t.ID == TA_ID:
                    found.append((it, comp, t))
    return proj, tl, found

def ta_get(tool, name):
    if name in COLORS:
        return tuple(tool.GetInput(name + c) for c in ("Red", "Green", "Blue", "Alpha"))
    return tool.GetInput(name)

def ta_options(tool, name):
    # A choice input's options, in order (position = the value to set).
    for inp in tool.GetInputList().values():
        a = inp.GetAttrs()
        if a.get("INPS_ID") == name:
            d = a.get("INPST_ComboControl_String") or {}
            return [d[k] for k in sorted(d)]
    return []

def _pick(options, want, what):
    low = [o.lower() for o in options]
    if want.lower() in low:
        return low.index(want.lower())
    near = [o for o in options if want.lower() in o.lower()][:8]
    raise ValueError("%s %r not found; close: %s" % (what, want, near))

def ta_set_font(tool, family=None, style=None):
    # Through the Inspector's own Font and Style menus, so they show what
    # renders. The style name goes first: picking a font keeps the current
    # style when the new family has one of that name.
    if family is not None:
        idx = _pick(ta_options(tool, "textFont"), family, "font")
        if style:
            tool.SetInput("textStyleName", style)
        tool.SetInput("textFont", idx)
    if style:
        tool.SetInput("textStyle", _pick(ta_options(tool, "textStyle"), style,
                                         "style of " + str(tool.GetInput("textFontName"))))

def ta_set(comp, tool, values, undo="Text Animator styling"):
    # values: {param: value}. Colours take (r, g, b) or (r, g, b, a) in 0-1,
    # points (x, y). Fonts by name: textFontName / textStyleName, any case.
    # textString goes first and textStyles last, always. Raises ValueError for
    # a font or style that is not installed, listing close names.
    values = dict(values)
    family = values.pop("textFontName", None)
    style = values.pop("textStyleName", None)
    order = sorted(values, key=lambda k: (k != "textString", k == "textStyles"))
    comp.StartUndo(undo)
    try:
        if family is not None or style:
            ta_set_font(tool, family, style)
        for k in order:
            v = values[k]
            if k in COLORS:
                for c, x in zip(("Red", "Green", "Blue", "Alpha"), v):
                    tool.SetInput(k + c, float(x))
            elif k in POINTS:
                tool.SetInput(k, {1: float(v[0]), 2: float(v[1])})
            elif isinstance(v, bool):
                tool.SetInput(k, 1 if v else 0)
            else:
                tool.SetInput(k, v)
    finally:
        comp.EndUndo(True)
```

If nothing is found, tell the user what you looked at (selected clips, or the
clip under the playhead and its name) and ask them to select the title.
Several found: apply to all of them unless the user named one.

## Step 2 — read what is there

Before deciding anything, print the current values of the parameters the
request touches, plus the ones that set the timing (`textString`,
`groupMode`, `startTime`, `duration`, `stagger`, `enableOut`, `outOffset`,
`outDuration`, `outStagger`, `linkOut`) and the clip's `GetStart()`,
`GetEnd()` and `GetName()`. A point input reads back as a dict `{1: x, 2: y}`.

## Step 3 — turn the description into values

Use [reference.md](reference.md) for names and ranges and its recipes for
common looks. Things that trip people up:

- **Sizes are relative.** `textSize` is a fraction of frame height (0.1 is a
  tenth); outline, shadow, padding, radius and tracking are fractions of the
  font size. Slide Distance and Start Blur are in `distanceUnits` (default %
  of frame height).
- **Colours are 0-1 floats**, linear in what the plugin draws. Convert hex by
  dividing by 255 (`#FFC83D` → 1.0, 0.784, 0.239).
- **Slide Angle is where a unit comes FROM**, y down: 90 from below, 270 from
  above, 0 from the right, 180 from the left.
- **Fonts are names.** Pass `textFontName` (the family: "Helvetica Neue",
  "Futura") and `textStyleName` (the face: "Bold", "Condensed Medium") to
  `ta_set`; it sets them through the Inspector's Font and Style menus, so the
  Inspector shows what renders. A name that is not installed raises with the
  close matches — pick one of those, don't guess again blindly.
  `ta_options(tool, "textFont")` lists every family;
  `ta_options(tool, "textStyle")` the faces of the current one. Families
  differ in their faces: Futura has no "Regular", for one.
- **Choices are numbers** — the option's position from 0 (reference.md gives
  each list).
- **Per-character styling** is `textStyles`; reference.md explains the
  encoding. Its positions count every code point of `textString`, spaces and
  line breaks included — unlike Selected Characters, Manual Order and the
  numbers Show Detection paints, which skip them. To colour a word, find it
  in the text and write a run from its first to its last code point.

## Step 4 — apply, then look

Apply with `ta_set`. Then render and look, with `get_image` (source
`"timeline"`), at frames inside the clip — without moving the playhead:

- **Settled**: after the entrance has finished — the clip's first frame +
  `startTime` + `duration` + `stagger` × (units − 1), plus a few frames.
- **Mid-entrance**: about halfway through that span, to see the motion.
- **Exit**, if `enableOut`: a few frames before the end minus `outOffset`.

Timeline frame → timecode: the timeline starts at
`tl.GetStartTimecode()` (frame `tl.GetStartFrame()`), at
`proj.GetSetting("timelineFrameRate")` frames per second, non-drop.
`TimelineItem.GetStart()` / `GetEnd()` are timeline frames.

Look at the images. If something is off — text cut by the frame edge, a
fallback font, a colour that reads wrong, a style on the wrong letters, the
motion not what was described — fix it and render again. Show the user the
settled frame (and a mid-motion one when the animation changed).

## Step 5 — report

Say in a few lines what changed in their terms ("gold Futura Bold, soft drop
shadow; words rise from below, 4 frames apart"), what you could not do, and
that one Cmd-Z in Resolve undoes it. Offer the next tweak only if something
was left ambiguous.
