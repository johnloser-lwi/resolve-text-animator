# Text Animator parameters

Every parameter worth setting from a script, by tab. Names are the input
names `SetInput` / `GetInput` take on the Text Animator node. Choices are the
option's position from 0. Booleans are 0/1. Colours are four inputs,
`<name>Red/Green/Blue/Alpha`, 0-1 (the skill's `ta_set` takes a tuple).
Points are `{1: x, 2: y}` (they read back with a third entry, 0).

"Of the font size" means a multiple of the text's em; "% frame" means percent
of frame height.

Source of truth: `src/plugin.cpp`, `describeInContext`. If a name here is
refused by `SetInput` or reads back as None, the plugin changed: check there.

## Text

| Name | Type | Default | Range / options | What it does |
|---|---|---|---|---|
| `textEnable` | bool | 1 in the title | | Draw this text instead of animating the input. |
| `textBlend` | choice | 0 | 0 Replace, 1 Text Over Input | What happens to the clip under the effect. Titles: Replace. |
| `textString` | string | "Your Title" | `\n` for a new line | The text. |
| `textFontName` | string | "" (= default font) | installed family name | The font family. What renders. Set through `ta_set`. |
| `textStyleName` | string | "" (= regular) | the family's face name | Bold, Italic, Light, Condensed Bold... Set through `ta_set`. |
| `textSize` | double | 0.1 | 0.001-5, usually 0.03-0.3 | Fraction of frame height. 0.1 ≈ 108 px tall at 1080p. |
| `textColor` | RGBA | 1 1 1 1 | | Fill colour. |
| `textTracking` | double | 0 | -1 to 5, usually -0.05-0.3 | Extra space after each character, of the font size. |
| `textLineSpacing` | double | 1 | 0.1-5 | Multiple of the font's own line distance. |
| (keys on `textString`) | | | | The layout panel's Counter writes held keyframes on the Text, one per changed value; such a title "counts". Leave its text to the panel (its settings are in the node's `taCounter` data), or the keys are overwritten at one frame. |
| `textParagraphSpacing` | double | 0 | -2-10 | Extra space between lines the text breaks onto, in text sizes (0.5 = half a line). Wrapped lines keep Line Spacing; a blank line adds no second gap. |

### Layout

| Name | Type | Default | Range / options | What it does |
|---|---|---|---|---|
| `textCenter` | point | (0.5, 0.5) | 0-1 each | Where the text sits; x across, **y up** (0 bottom, 1 top). |
| `textAnchorH` | choice | 1 | 0 Left, 1 Center, 2 Right | Which side of the block sits on the Center. |
| `textAnchorV` | choice | 1 | 0 Top, 1 Middle, 2 Bottom | Which part of the block sits on the Center. |
| `textJustify` | choice | 1 | 0 Left, 1 Center, 2 Right | How lines line up with each other. |
| `textWrap` | double | 0 | 0-1 | Wrap width as a fraction of frame width; 0 never wraps. |

Lines are rows as drawn: a paragraph (what `\n` separates) that wraps onto
three rows is three lines -- three units when Animate By is Line, three steps
in Line Order. `groupMode` 4 (Paragraph) animates each paragraph as one unit,
wrapped rows and all.

### Bullets

A bullet before every line (paragraph). Wrapped lines line up with the text,
not the bullet. Each bullet is drawn with its line's first character, so it
animates with that line, word or character, and character numbers do not
change.

| Name | Type | Default | Range / options | What it does |
|---|---|---|---|---|
| `textBullets` | bool | 0 | | Bullets on. |
| `textBulletType` | choice | 0 | 0 Dot, 1 Circle, 2 Square, 3 Hollow Square, 4 Diamond, 5 Hollow Diamond, 6 Triangle, 7 Star, 8 Check, 9 Arrow, 10 Chevron, 11 Dash, 12 `1.`, 13 `1)`, 14 `(1)`, 15 `[1]`, 16 `a.`, 17 `a)`, 18 `A.`, 19 `i.`, 20 `I.`, 21 Custom Text, 22 Image | Shapes are drawn (the same in every font), sized from the x-height and centred on the letters; numbers and text sit on the baseline. |
| `textBulletText` | string | "#." | | Custom Text: what each bullet says; `#` becomes the item's number ("Step #:"). |
| `textBulletImage` | string | "" | a file path | Image: a picture (PNG with alpha is best), as tall as the capitals. A missing file draws a dot. |
| `textBulletStart` | int | 1 | | The first item's number (letters and Roman numerals count the same way). |
| `textBulletSize` | double | 1 | 0.05-10 | Multiplier. |
| `textBulletOwnColor` | bool | 0 | | Off: the text's colour (a picture keeps its own). On: `textBulletColor` (a picture is tinted). |
| `textBulletColor` | RGBA | 1 0.8 0.2 1 | | |
| `textBulletGap` | double | 0.5 | -2 to 10 | Between bullet and text, of the font size. |
| `textBulletIndent` | double | 0 | -10 to 20 | Before the bullets, of the font size. |
| `textBulletOffset` | point | (0, 0) | | Nudge, of the font size, x across and **y up**. |
| `textBulletSkipFirst` | bool | 0 | | No bullet on the first line (a heading); numbering starts on the next. |

Left-justified, the text of every bulleted line starts at one place past the
widest bullet (numbers line up on their right). Centred or right-justified,
each bullet sits just before its line's first row. Outline, shadow and
background apply to bullets too.

Title-safe: keep text inside about 0.05-0.95 across and 0.05-0.95 up. A left
lower third is Center (0.08, 0.15), anchors Left/Bottom, Justify Left.

### Outline, shadow, background

| Name | Type | Default | Range | What it does |
|---|---|---|---|---|
| `textOutline` | bool | 0 | | Outline on. |
| `textOutlineColor` | RGBA | 0 0 0 1 | | |
| `textOutlineWidth` | double | 0.04 | 0-1, usually 0.01-0.15 | Of the font size, outside the letters. |
| `textShadow` | bool | 0 | | Drop shadow on. |
| `textShadowColor` | RGBA | 0 0 0 0.6 | | |
| `textShadowOffset` | point | (0.04, -0.04) | about ±0.3 | Of the font size, x across and **y up** (negative falls below). |
| `textShadowSoftness` | double | 0.04 | 0-2, usually 0-0.3 | Blur, of the font size. 0.15+ is a soft glow-like shadow. |
| `textBackground` | bool | 0 | | A box behind the text. It never moves. |
| `textBackgroundColor` | RGBA | 0 0 0 0.6 | | |
| `textBackgroundPadding` | double | 0.25 | 0-5 | Of the font size. |
| `textBackgroundRadius` | double | 0.1 | 0-5 | Corner radius, of the font size. |
| `textBackgroundShape` | choice | 0 | 0 A Box Per Line, 1 One Box Around All | |

A glow is a shadow with offset (0, 0), high softness (0.2-0.4) and a bright
colour at alpha 0.8-1.

### Per-character styling: `textStyles`

A string of runs, `;` between runs:

```
<from>-<to>:<field>=<value>|<field>=<value>;<from>-<to>:...
```

- `from`, `to`: **code-point positions in `textString`, from 0, spaces and
  line breaks counted**, inclusive. ("Big Sale": B=0 … the space=3, S=4,
  e=7.) Non-ASCII characters are one position each (count with Python
  `str`, not bytes).
- Fields, any subset:
  - `font=<family>` — another family for these characters
  - `style=<face>` — "Bold", "Italic"...
  - `size=<k>` — multiple of the text's size (2 is twice as big)
  - `color=<r> <g> <b> <a>` — 0-1, space separated
  - `track=<em>` — added to the text's tracking
  - `base=<em>` — baseline shift, up, of the font size
- In a value, `% ; | = :` are written `%25 %3B %7C %3D %3A`.
- A run replaces whatever the previous runs said for those positions; to
  combine (bigger AND red) put both fields in one run. Unstyled characters
  need no run. Empty string = no styling.

Example: "SAVE 50% TODAY" with "50%" gold and 1.4× size:
`5-7:size=1.4|color=1 0.784 0.239 1` (the `%` is in the text, not a value,
so it needs no escaping).

Build it in Python rather than by hand:

```python
def style_runs(text, spans):
    # spans: [(substring_or_(start, end), {"size": 1.4, "color": (1, .78, .24, 1)}), ...]
    # Applied in order; a later span wins where they overlap.
    def esc(s):
        return "".join("%%%02X" % ord(c) if c in "%;|=:" else c for c in s)
    per = [None] * len(text)
    for what, f in spans:
        if isinstance(what, str):
            i = text.find(what)
            if i < 0:
                raise ValueError("not in text: " + what)
            a, b = i, i + len(what) - 1
        else:
            a, b = what
        fields = []
        for k in ("font", "style", "size", "color", "track", "base"):
            if k in f:
                v = f[k]
                if k == "color":
                    v = " ".join("%g" % x for x in (tuple(v) + (1.0,))[:4])
                elif isinstance(v, (int, float)):
                    v = "%g" % v
                else:
                    v = esc(v)
                fields.append("%s=%s" % (k, v))
        for p in range(a, b + 1):
            per[p] = "|".join(fields)
    runs, p = [], 0
    while p < len(per):
        q = p
        while q + 1 < len(per) and per[q + 1] == per[p]:
            q += 1
        if per[p]:
            runs.append("%d-%d:%s" % (p, q, per[p]))
        p = q + 1
    return ";".join(runs)
```

`charSelection` (what the Inspector's styling controls show) is cosmetic for
scripting; leave it, or set it to the styled characters' visible numbers so
the user sees their values in the Inspector.

## Animate In

| Name | Type | Default | Range / options | What it does |
|---|---|---|---|---|
| `enableIn` | bool | 1 | | Animate on. |
| `groupMode` | choice | 1 | 0 Character, 1 Word, 2 Line, 3 Object, 4 Paragraph | What moves as one unit. Line: a row as drawn (a wrapped paragraph is several). Paragraph: what a line break starts, however many rows it wraps onto -- Text tab text only; from an input's pixels it is the same as Line. |
| `animation` | choice | 1 | 0 Fade, 1 Slide + Fade | Fade only, or slide in while fading. |
| `fadeIn` | bool | 1 | | Fade with the movement. 0: each unit pops on fully opaque, still sliding / scaling / blurring as set (a hard typewriter: `groupMode` 0, `duration` 1, `fadeIn` 0). Titles made before this existed have no such input and fade. |
| `startTime` | double | 0 | frames | Frames from the clip's first frame before the first unit starts. |
| `duration` | double | 12 | 0.01+, usually 4-30 | Frames one unit takes. |
| `stagger` | double | 2 | 0+, usually 0-10, fractions fine | Frames between one unit starting and the next. 0 = all at once. |
| `staggerByLength` | bool | 0 | | Stagger per character, so long words hold longer (Word/Line modes). |
| `distanceUnits` | choice | 0 | 0 % of Frame Height, 1 % of Text Height, 2 Pixels | Unit for Slide Distance and Start Blur. |
| `slideDistance` | double | 4 | usually 0-30 | How far a unit travels. |
| `slideAngle` | double | 90 | degrees | Where it comes **from**, y down: 90 below, 270 above, 0 right, 180 left. |
| `startScale` | double | 1 | 0.01-10 | Scale it starts at: 0.3 grows in, 1.5 shrinks in. |
| `startRotation` | double | 0 | degrees | Rotation it starts at, about its own centre. |
| `startBlur` | double | 0 | 0-500, usually 0-5 | Defocus at the start, in Distance Units. |
| `easing` | choice | 2 | 0 Linear, 1 Smoothstep, 2 Cubic Out, 3 Back Out, 4 Custom, 5 Spring | Back Out overshoots once (a pop); Spring bounces and settles. |
| `springBounce` | double | 0.25 | 0-0.95 | Spring only: the first overshoot as a fraction of the travel (0.22 = 22% past). Settles by the end of `duration`, so give it 40-50 frames. |
| `easeX1`, `easeY1`, `easeX2`, `easeY2` | double | .25 .1 .25 1 | x 0-1, y -10-10 | Bezier for Custom easing, CSS cubic-bezier style. |

Units are counted in reading order. The entrance lasts
`startTime + duration + stagger × (units − 1)` frames.

## Animate Out

| Name | Type | Default | Range / options | What it does |
|---|---|---|---|---|
| `enableOut` | bool | 0 | | Animate off at the end of the clip. |
| `linkOut` | bool | 1 | | Reuse the In settings. Off = the `out*` values below. |
| `mirrorOut` | bool | 1 | | Linked only: leave the way it came (on) or carry on in the direction of travel (off). |
| `outOffset` | double | 0 | frames | Frames before the clip's END by which the exit has finished. |
| `outGroupMode` | choice | 1 | as groupMode | Unlinked only. |
| `outAnimation` | choice | 1 | 0 Fade, 1 Slide + Fade | Unlinked only. |
| `outFade` | bool | 1 | | Unlinked only. 0: units stay opaque until they are gone. |
| `outDuration` | double | 12 | frames | Per unit. Used linked too. |
| `outStagger` | double | 2 | frames | Between units. Used linked too. |
| `outSlideDistance` | double | 4 | | Unlinked only. |
| `outSlideAngle` | double | 90 | degrees | Unlinked only. Where it goes **to**, y down: 90 sinks. |
| `outStartScale` | double | 1 | | Unlinked only. Scale it ends at. |
| `outStartRotation` | double | 0 | degrees | Unlinked only. Rotation it ends at. |
| `outStartBlur` | double | 0 | | Unlinked only. Blur it ends at. |
| `outEasing` | choice | 2 | as easing | Unlinked only. |
| `outSpringBounce` | double | 0.25 | 0-0.95 | Out Spring only. Runs backwards: winds up before leaving. |
| `clipLengthOverride` | double | 0 | frames | Only if the host reports no clip length. Leave 0. |

## Order

| Name | Type | Default | Range / options | What it does |
|---|---|---|---|---|
| `order` | choice | 0 | 0 Forward, 1 Reverse, 2 Center Out, 3 Random, 4 Manual | Reveal order. |
| `lineOrder` | choice | 0 | 0 Top to Bottom, 1 Bottom to Top | Which line first; words keep reading order within a line. |
| `randomSeed` | int | 0 | 0-9999 | For Random. |
| `manualOrder` | string | "" | "12, 0, 30" | With Order Manual: these units first, in this order, the rest after. Numbers are visible characters from 0, spaces not counted; any character of a word names the word. |
| `linkGroups` | string | "" | "3 7 12; 5 9" | Units that move as ONE, wherever they are. Same numbering. |
| `sequence` | string | "" | "0:1, 60:3" | Cues: at clip frame 0 element 1 starts, at 60 element 3. Elements from 1 in reveal order. |
| `revealStart` | int | 1 | 1+ | First element this clip introduces (earlier ones already on screen). |
| `singleElement` | bool | 0 | | Introduce exactly the Start At element. |
| `revealEnd` | int | 0 | 0 = to the end | Last element this clip introduces. |
| `isolate` | bool | 0 | | Hide elements before the range instead of showing them settled. |
| `outOrder` | choice | 0 | as order | Exit order. Reverse = last in, first out. |
| `outLineOrder` | choice | 0 | as lineOrder | |
| `outRandomSeed` | int | 0 | | |

## Render

| Name | Type | Default | Range | What it does |
|---|---|---|---|---|
| `motionBlur` | bool | 0 | | Blur along the motion. Turn on for fast slides and spins. |
| `shutterAngle` | double | 180 | 0-360 | 180 is normal; 360 is long smears. |
| `blurSamples` | int | 8 | 2-64 | Upper bound on taps. |
| `adaptiveSamples` | bool | 1 | | Spend taps by how much the frame smears. |
| `pixelsPerSample` | double | 2 | 0.25-16 | Lower is smoother, slower. |

The Detect and Spacing tabs (`alphaThreshold`, `characterGap`, `tracking`,
`lineSpacing`, `mergeAt`, ...) are for animating text read from an input's
pixels. A title draws its own text and knows every character, so leave them.
`showDiagnostics` (Show Detection) paints unit boxes and numbers over the
picture — useful to the user for numbering, never leave it on as a look.

## Recipes

Starting points; adjust to the description, then look at the render.

| Description | Settings |
|---|---|
| Rise in word by word (the default) | groupMode 1, animation 1, slideAngle 90, slideDistance 4, duration 12, stagger 3, easing 2 |
| Typewriter | groupMode 0, animation 0, duration 1, stagger 2, easing 0 |
| Letters cascade from above | groupMode 0, animation 1, slideAngle 270, slideDistance 6, duration 10, stagger 1.5, easing 2 |
| Pop in | groupMode 1, animation 0, startScale 0.3, duration 10, stagger 3, easing 3 |
| Bouncy rise (springs up past its place and settles) | groupMode 0 or 1, animation 1, slideAngle 90, slideDistance 6, duration 45, stagger 3, easing 5, springBounce 0.22 |
| Never still (keeps drifting until it leaves) | a long-settling Spring (duration reaching the exit), or the title's own Transform zoom; avoid a hold where nothing moves |
| Soft focus pull | groupMode 1, animation 0, startBlur 2, startScale 1.1, duration 18, stagger 4, easing 1 |
| Whole title fades up together | groupMode 2, animation 1, slideDistance 2, stagger 0, duration 20, easing 1 |
| Line by line from the left | groupMode 2, animation 1, slideAngle 180, slideDistance 8, duration 14, stagger 6, easing 2 |
| Spin in | groupMode 0, animation 1, startRotation -90, startScale 0.5, slideDistance 3, duration 14, stagger 2, easing 3, motionBlur 1 |
| Random sparkle | groupMode 0, animation 0, order 3, startScale 1.6, duration 8, stagger 1, easing 2 |
| Center out | order 2 (with any of the above) |
| Fast / snappy | lower duration (6-8) and stagger (1-2); easing 2 or 3 |
| Slow / elegant | duration 20-30, stagger 4-8, easing 1, small slideDistance (1-2) |
| Add an exit | enableOut 1, linkOut 1, mirrorOut 1, outOffset 0, outDuration 10, outStagger 2; outOrder 1 for last-in first-out |
| Lower third | textCenter (0.08, 0.15), textAnchorH 0, textAnchorV 2, textJustify 0, textSize 0.05, textBackground 1, textBackgroundShape 1 |
| Big centred headline | textSize 0.14-0.2, textStyleName "Bold" (or the family's heaviest), textTracking 0.02 |
| Readable over footage | textShadow 1, textShadowColor (0,0,0,0.7), textShadowOffset (0.02,-0.02), textShadowSoftness 0.08 — or a background box |

## Fonts

Pass family and face names to `ta_set` as `textFontName` / `textStyleName`
(any case). It picks them in the Inspector's own Font and Style menus, so the
Inspector shows what renders, and raises with close matches for a name that
is not installed. `ta_options(tool, "textFont")` lists every family the plugin
sees; after a font is set, `ta_options(tool, "textStyle")` lists its faces.
Faces vary by family -- Futura has Bold and Medium but no Regular; Helvetica
Neue has Regular, Bold, Light, Condensed Bold...

On this repo's machine, `build/texttest --fonts` prints the same list with
every family's faces, without Resolve.
