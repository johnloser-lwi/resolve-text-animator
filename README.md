# Resolve Text Animator

An OFX plugin that reveals a title one character, word, or line at a time —
Premiere's Text Animator, for DaVinci Resolve.

It works with **no text metadata at all**. The plugin only ever sees rendered
RGBA pixels, and recovers the text structure by measuring pixel distances:
connected-component labeling finds glyphs, a horizontal projection profile finds
lines, and gap statistics find word boundaries. That means it works on any title
generator — Text+, Fusion, or a PNG you drop on the timeline.

## Status

Segmentation, animation and compositing are verified. Word, character and line
grouping are all correct on regular, all-caps, multi-line and script faces.

## Rendering

The plugin renders on the **GPU via CUDA** when Resolve offers it, falling back
to CPU otherwise.

This matters more than it sounds. Resolve's pipeline is GPU-resident, so a
CPU-only OFX plugin forces every frame down to system memory and back — at UHD
that is ~33 MB each way, per frame, stalling the pipeline. That readback, not
the arithmetic, is what stops a CPU plugin playing back in realtime.

Segmentation deliberately stays on the CPU: connected-component labeling with
union-find is a poor fit for GPUs, and it only runs on a cache miss. The result
is one readback per *title change* rather than one per frame. To detect that
change cheaply, the alpha fingerprint is reduced on-device, so the steady-state
per-frame cost off the GPU is an 8-byte readback.

On **macOS** the same pipeline runs on **Metal**: the fingerprint, the one
readback per title change, and the composite (masked resample, motion blur,
defocus) are Metal kernels working on Resolve's own buffers, so frames stay on
the GPU there too. The kernels are compiled from source inside the plugin on the
first render, so the build needs no Metal toolchain. `metaltest` checks them
against the CPU compositor; they agree bit for bit except where rotation brings
in the GPU's `sin`/`cos` (worst difference about 1e-4).

## Requirements

- DaVinci Resolve **Studio** (the free version does not load third-party OFX)
- **Windows:** x64, Visual Studio 18 Community (C++ toolset). Optional: CUDA
  toolkit (12.8+ for RTX 50-series); without it the plugin still builds and
  runs, CPU-only.
- **macOS:** 11 or later, Xcode command line tools (`xcode-select --install`),
  CMake 3.20+ (`brew install cmake`). Ninja is used if installed. The build is
  universal — Apple silicon and Intel.

## Build

Windows:

```powershell
git clone --depth 1 https://github.com/AcademySoftwareFoundation/openfx.git external/openfx
.\build.ps1
```

Produces `build\bundle\TextAnimator.ofx.bundle` and `build\segtest.exe`.

`build.ps1` uses the CMake and Ninja bundled with VS 18 rather than the system
CMake, which predates VS 18 and cannot generate for it.

`.\build.ps1 -NoCuda` builds the CPU-only plugin into `build-cpu\`, so the
CPU path can be tried in Resolve on its own.

macOS:

```bash
./build.sh
```

Fetches the OpenFX SDK at the same commit the Windows build uses, then produces
`build/bundle/TextAnimator.ofx.bundle` (ad-hoc signed — Apple silicon will not
load unsigned code), `build/segtest` and `build/metaltest`.
`-DRTA_ENABLE_METAL=OFF` builds the CPU-only plugin instead.

Both build scripts first run `tools/check_panel.py`, which compares the layout
panel (`workflow/`) with the plugin: every plugin control must be in the
panel's `js/schema.js` or listed as left out on purpose, and the defaults Quick
Effects resets to must be the plugin's. The panel's preview engine must be
built from the same core: after a change to it, run `tools/engine/build.sh`
(needs Emscripten, `brew install emscripten`; the result is kept in the
repository). A plugin change the panel has not
caught up with stops the build with a list of what to fix. On the Mac,
`build.sh` then installs the panel (`./install.sh --panel`; `--no-panel` skips
it), so the panel is never left behind the plugin; `install.ps1` installs it on
Windows.

## Install

Windows:

```powershell
.\install.ps1
```

Prompts for elevation, copies the bundle to
`C:\Program Files\Common Files\OFX\Plugins`, and reminds you to restart Resolve.
Re-run after each rebuild. Add `-NoCuda` to install the `build-cpu\` bundle.

macOS:

```bash
./install.sh
```

Copies the bundle to `/Library/OFX/Plugins`, asking for your password through
`sudo`. `--build` builds first; `--force` quits Resolve first. As on Windows,
Resolve only finds plugins at launch.

Presets live in `Documents/TextAnimator/Presets` on both platforms, and a
`.tapreset` file moves between them unchanged.

## Use

Put a **Text+ on its own track** with a transparent background, and drop
*OpenFX > Filters > Text > Text Animator* on it.

The title itself must be static — the plugin drives the reveal, so any animation
already on the Text+ will fight it.

Turn on **Show Detection** first. It draws a coloured box around every detected
unit over the dimmed static text, which tells you whether detection is right
independently of whether the timing is right. If words are mis-split, adjust
**Word Gap** (lower splits more eagerly, higher merges more).

### Detection Mask (Fusion)

In Fusion the node has a second, optional input, **Detection Mask**. Connect
something to it and detection measures *that* image's alpha instead of the
text's: every shape in the mask becomes an element, and the text pixels under it
move with it. The picture itself still comes from the main input.

This bypasses detection's guesswork entirely. Draw one bar over each word — or
over a whole line, or half a word — and that is exactly how the text is grouped,
however its letters are spaced. Use **Object** mode, so each separate shape is
one element; the other modes measure gaps between the shapes as if they were
letters.

- Text outside every shape is **not drawn**, even once settled. Make the shapes
  generous, or raise Character Padding, which grows them.
- Alpha Threshold applies to the mask. Other detection settings measure the
  shapes, so "% of text height" means the shapes' height.
- The mask may be cropped to its own region (Fusion crops inputs to their
  domain of definition); it is placed by its position, not assumed to fill the
  frame.
- A static mask is analysed once. An animated one is re-analysed whenever it
  changes, and its element numbers can change with it.
- With nothing connected the node behaves exactly as before. The Edit page has
  no second input, so this is Fusion only.

### Parameters

The Inspector is split into tabs, so only one part of the effect shows at a
time. On the Edit page they are two rows of buttons; on the Fusion page, Fusion's
own buttons; anywhere else, one **Section** dropdown. The tab is navigation only:
it is not saved, not undone and never re-renders. Above the tabs, on every tab:
the **Timing** status line, **Show Detection**, **Show Timeline** and **Viewer
Clicks**.

**Viewer Clicks** is one row of radio buttons that decides what a click in the
viewer does, so two modes never fight over the same click:

| Button | A click in the viewer... |
|---|---|
| **Off** | does nothing -- except that with Show Detection on, a drag across units merges them and Alt-click splits one, as before |
| **Select** | picks characters to style (Text tab): click one, drag a box around several, Shift to add to the selection or take a character out; a click on empty space clears it |
| **Order** | gives the clicked element the next place in the reveal (switches Order to Manual and Show Detection on) |
| **Link** | links the clicked elements, or those inside a dragged box, into one (switches Show Detection on) |
| **Sequence** | cues the clicked element to start at the playhead |

It starts at Off whenever a project opens. Use the viewer's **Open FX Overlay**
on-screen controls on the Edit page.

| Tab | Groups and controls |
|---|---|
| **Text** | **Text**: Use This Text, Input (Replace / Text Over Input), Text, Font, Style, Size, Color, Tracking, Line Spacing, Paragraph Spacing · **Layout**: Center, Horizontal and Vertical Anchor, Justify, Wrap Width · **Bullets**: on/off, Bullet (12 shapes, 9 numbering styles, Custom Text, Image), Custom Text, Image, Start Number, Size, Own Color and Color, Gap, Indent, Offset, Skip First Line · **Outline**: on/off, colour, thickness · **Shadow**: on/off, colour, offset, softness · **Background**: on/off, colour, padding, corner radius, a box per line or one round all · **Character Styling**: Selected Characters, Select All / None, and the selection's Font, Style, Size, Color, Tracking and Baseline Shift; Clear Selected / All Styling. Off, only the switch shows |
| **In** | **Setup**: In Animation, Animate By (Character / Word / Line / Object / Paragraph), Animation (Fade, Slide + Fade), Fade (off: each unit pops on fully opaque, still moving as set) · **Timing**: Set Start to Playhead, Start / Duration / Stagger (**frames**, from the clip's first frame; fractional stagger allowed), Stagger by Length · **Motion**: Distance Units (% of Frame Height, % of Text Height, Pixels), Slide Distance / Angle (90° rises from below), Start Scale / Rotation / Blur · **Easing**: Easing (Linear, Smoothstep, Cubic Out, Back Out, Custom, Spring), Bounce (Spring only), Show Curve Editor, Curve X1–Y2 |
| **Out** | **Setup**: Out Animation, Link to In, Mirror, Out Animate By, Out Animation Type, Out Fade · **Timing**: Set End to Playhead, End Offset (frames before the clip end at which it finishes), Clip Length Override, Out Duration / Stagger · **Motion**: Out Slide Distance / Angle, Out End Scale / Rotation / Blur, Out Easing, Out Bounce. All but the first three apply only with Link to In off |
| **Order** | **Order**: Order (Forward, Reverse, Center Out, Random, Manual), Line Order, Random Seed, Manual Order · **Links**: Link Elements · **Sequence**: Sequence · **Reveal Range**: Start At / End At Element, One Element Per Clip, Isolate · **Out Order**: the exit's own Order, Line Order and Random Seed |
| **Detect** | **Detection**: Alpha Threshold, Word Gap, Character Gap, Character Padding, Min Mark Size, Auto Italic, Italic Slant, Reference Text · **Overrides**: Merge At, Split Before, Clear Overrides |
| **Spacing** | **Tracking**: Offset, Anchor · **Line Spacing**: Offset, Anchor |
| **Render** | **Motion Blur**: Motion Blur, Shutter Angle (180° = normal cine shutter), Samples, Adaptive Samples, Sample Density |
| **Presets** | **Preset Files**: Save Preset, Load Preset |

Every section is one of Resolve's collapsible groups. They are on every tab,
not just In and Out, because of how the Edit page draws groups it has been told
to hide: see the comment on `kToggleGroups` in `src/plugin.cpp`.

Line Order flips which line goes first while words still read left-to-right
within each line — which `Order > Reverse` cannot express, since it reverses
those too.

### The Text tab

Off -- the default -- the effect animates whatever its input shows, exactly as
before. Tick **Use This Text** and it draws its own text instead, and animates
that. **Input** decides what happens to the clip it is on: **Replace** draws only
the text; **Text Over Input** draws it over the clip.

Because the plugin draws every character itself, nothing is detected: each
pixel already belongs to a known character, words come from the spaces and
lines from the layout. Show Detection's numbers, Manual Order, Merge At, Split
Before, links and the Sequence all work on these characters the same way they do
on a detected title.

Fonts are the ones installed on the machine, plus the Adobe Fonts activated in
Creative Cloud (which it keeps in its own folder, not a font folder). The list
is read when Resolve starts, so a font installed or activated later needs a
restart. The project stores the font's
**name**, not its place in the list, so it opens with the right font wherever
that font is installed. Size, Tracking, offsets and padding are fractions of the
frame or of the font size, so a title looks the same at 1080p, 4K and in proxy.
The background stays still while the text animates over it.

**Character styling** works as in Text+. Select characters -- set Viewer Clicks
to **Select** and click them in the viewer, drag a box over several, or hold
Shift to add and take away -- and the styling controls show the selection's
values; changing one changes it for the selection only. The selection is
**Selected Characters**, a list of the numbers Show Detection paints, counted
from 0 without spaces: `0-4, 7, 9-12`. It need not be one run, it can be typed
or corrected by hand, and it is saved with the project. Within a run the spaces
between the characters are styled too; between separate picks they are not. Styling is stored against positions in the text and follows the
characters when the text is edited: typing inside a styled run continues its
style, typing elsewhere does not.

**Lines** are the rows you see: a paragraph that wraps onto three rows is
three lines, three units when Animate By is Line and three steps in Line
Order. Animate By **Paragraph** moves each paragraph -- what a line break
starts -- as one unit, however many rows it wraps onto. Paragraph needs the
Text tab's own text: a title read from an input's pixels has no line breaks
to go by, and there Paragraph works as Line. **Paragraph Spacing** adds space between lines only where a
line break starts one, in text sizes: wrapped rows stay at Line Spacing. A
blank line keeps its own height and adds no second gap.

**Bullets** put a mark before every line. Wrapped rows line up with the text,
not the bullet: left-justified, every bulleted line's text starts at the same
place past the widest bullet, so numbers line up on their right; centred or
right-justified, the bullet sits just before its line's first row. The marks:

- **Shapes** -- Dot, Circle, Square, Hollow Square, Diamond, Hollow Diamond,
  Triangle, Star, Check, Arrow, Chevron, Dash. They are drawn, not taken from
  the font, so they look the same in every font. They are sized from the text's
  x-height and centred on its letters (on the capitals when a line has no
  lowercase).
- **Numbering** -- `1.` `1)` `(1)` `[1]` `a.` `a)` `A.` `i.` `I.`, from **Start
  Number**, in the text's font, on the baseline.
- **Custom Text** -- any text; `#` becomes the item's number (`Step #:`).
- **Image** -- a picture file (PNG with transparency is best), as tall as the
  capitals. It keeps its own colours unless **Own Color** tints it.

**Size**, **Own Color** (a colour of its own, separate from the text), **Gap**
(bullet to text), **Indent** (before the bullets), **Offset** and **Skip First
Line** (for a heading above the list; numbering starts below it) adjust them.
Outline, shadow and background apply to bullets as to the text. Each bullet is
drawn with its line's first character and belongs to it, so it animates with
its line, word or character, and character numbers do not change.

`build/texttest` draws text to a PNG outside Resolve (`texttest out.png --text
"Hello" --outline 0.05 --boxes`), lists the installed fonts (`--fonts`), and
checks the styling logic (`--selftest`). `--bullet <n or name>` and the other
`--bullet...` options draw bullets.

### Text Animator Title

The Text tab as a **Fusion Title**: in the Edit page's Effects Library under
**Titles**, it drops on the timeline as a clip of its own, like any title, with
no clip underneath. Inside is a transparent Background, which gives it the
timeline's frame size, into Text Animator with the Text tab on.

It is a Fusion **group**, not a macro: on the Fusion page it opens like any
group, so the nodes inside can be selected and changed, and others added
between them. Titles inserted before this change are macros and stay closed;
insert the title again to get the group.

Its Inspector has pages of its own -- **Text**, **Styling**, **Animate In**,
**Animate Out**, **Order** and **Render** -- holding Text Animator's controls.
Inside the title the plugin does not hide controls by tab (the title sets a
hidden `macroLayout` switch on it); the pages do that sorting instead. A title
preset with other starting settings -- a font, a look, an animation -- is the
same title with different values in the script's `INNER_VALUES`.

`fusion/Text Animator Title.setting` is generated by `tools/make_title_macro.py`
from one list of pages and controls: to publish another control, add its name
there and run the script. `install.sh` and `install.ps1` copy it into the user's
Fusion Titles folder.

### Styling a title by description (Claude skill)

`skills/text-animator-title/` is a Claude Code skill: describe the look and the
animation you want ("gold Futura Bold with a soft shadow, words rising from
below, the word FREE red") and Claude sets the Text Animator Title's
parameters through Resolve's scripting, renders frames to check them, and
fixes what is off -- while you stay on the Edit page. It works on the selected
titles, or the one under the playhead, and each request is one undo step.
`reference.md` beside it lists every parameter with its range and some recipes.

Install it by linking the folder into Claude's skills:

```bash
mkdir -p ~/.claude/skills
ln -s "$PWD/skills/text-animator-title" ~/.claude/skills/text-animator-title
```

It needs the DaVinci Resolve MCP server connected. The Edit page's Open FX
version of the effect cannot be reached by scripting; the title and Fusion
comps can.

### In and out animations

**In Animation** and **Out Animation** toggle independently. With both off the
text simply sits there, unanimated.

The exit is anchored to the **end** of the clip, not the start: `End Offset = 30`
means the text is fully gone 30 frames before the clip ends. Anchoring it to the
end is the point — it stays where you put it when the clip is trimmed or its
length changes.

**Link to In** (default on) makes the exit reuse the entrance's settings, and
**Mirror** decides how:

| Mirror | Behaviour |
|---|---|
| On (default) | The text **retreats the way it came** — an entrance rising from below sinks back down. |
| Off | The text **continues** in its direction of travel and carries on upward. |

Untick **Link to In** and the exit gets its own full set of controls, including
its own grouping — words in, characters out, if you like. The two stages are
segmented separately and a frame is only ever driven by one of them, which is
what makes differing group modes possible at all.

The exit is the entrance run backwards — eased at `1 - raw` rather than
`1 - eased(raw)` — so a Cubic Out entrance leaves on the mirrored profile rather
than an unrelated one.

Because the exit needs to know where the clip ends, it is skipped when the host
reports no usable clip length. **Clip Length Override** covers that case.

### Fusion clips shift the animation; still images do not

**Confirmed by comparison:** applied to a **PNG** on the timeline the reveal
starts exactly on the clip's first frame. Applied to a **Fusion clip** (Text+,
Fusion Title, Fusion Composition) and then head-trimmed, it starts somewhere
else — usually at the clip's *original* start, leaving the extended frames
looking dead.

The cause is in the host, not the animation. In Resolve an OFX plugin's render
time follows the clip's **source** position, not its timeline position — the
same caveat [Gyroflow hit](https://github.com/gyroflow/gyroflow-plugins/issues/25),
where a subclip with a non-zero start pulled data from the start of the source.
Their fix reads `GetClipProperty('Start')`, `GetLeftOffset()` and
`GetSourceStartFrame()`, all of which are Resolve's **scripting** API and
unreachable from OFX.

A Fusion clip makes it worse, because what the plugin sees is the *composition's*
own fixed range rather than the trimmed clip. Measured on one: `t2` sat constant
at **119** — a 0..119 range, i.e. 120 frames, Resolve's default Fusion clip
length — while `t1` returned **eleven different values** between −10 and 0,
tracking the head handle inside that comp. Trimming the head changes which part
of the comp is shown without moving the comp's own frame 0, so no bound the host
reports identifies the clip's first *visible* frame.

Two ways to live with it:

- **Apply the effect inside the Fusion comp** rather than to the Fusion clip on
  the Edit page. There the time base is the comp's own, with no Edit-page trim
  indirection in between. This is the recommended route for Fusion clips.
- **Use `Start (frames)` as a manual offset.** Decrease it if the reveal starts
  late (dead frames at the head), increase it if it is already partway in on the
  first frame. Nothing moves underneath it, so the value stays correct.

The frames are never skipped, which is worth knowing when diagnosing this: they
render, and they evaluate to "before the animation starts" — opacity 0, fully
offset. That is why the symptom reads as dead frames rather than wrong ones.

### Timing is in frames, measured from the clip start

**Start** is measured from the clip's own first frame, so `0` means "when the
clip starts", not timeline frame zero. Move or trim the clip and the animation
travels with it — trimming the head re-anchors the reveal to the new first frame
rather than stranding it at a fixed timeline position.

Timing is authored in **frames** rather than seconds. That suits compositing,
and it has a second benefit that matters more: nothing ever has to ask the host
for a frame rate. Fusion does not publish `kOfxImageEffectPropFrameRate` on its
clips, and the Support library *throws* when a property is missing — thrown out
of the render action that becomes `kOfxStatErrMissingHostFeature`, failing every
frame so the effect appears to do nothing at all. Working in frames removes the
dependency instead of guarding it. Motion blur benefits too: the shutter is
simply a fraction of `1.0`, with no conversion involved.

#### The origin only has to be consistent, not correct

Resolve reports no usable clip start — every route describes the *available
media*, so the answer moves with the unused head handle. Chasing a "correct"
start is the wrong problem.

What matters is that the **capture** and the **render** use the same mapping.
`Set Start to Playhead` stores `playhead − origin`; the renderer compares
`renderTime − origin` against it. Whatever error is in `origin` appears on both
sides and cancels, so the entrance begins exactly on the frame where the
playhead was parked — however the clip is trimmed. Re-click after trimming the
head, because the origin will have moved.

`Set End to Playhead` does the same for the exit, measured back from the clip
end.

#### The measurements behind that

**Resolve does not tell a plugin where a trimmed clip visually starts.** Every
route reports the *available media* instead, so the answer shifts by the length
of the unused head handle. Measured on Resolve Studio 21, on a clip visibly
running frames 1000→1149:

| Source | Reported | Correct? |
|---|---|---|
| `getFrameRange()` | 1000-minute sentinel | no |
| `getUnmappedFrameRange` | `[0, 0]` | no |
| `getEffectDuration()` | `184` (available span, not the 150 visible) | no |
| `timeLineGetBounds` t1 | `967` (start **minus** head handle) | no |
| `timeLineGetBounds` t2 | `1149` — held still across trims | **the end only** |

Drag the head back by one frame and t1 jumped 83 frames, because that is how
much unused media sat behind it. Only the end is anchored to the clip.

**t1 is nevertheless used unclamped, and that matters.** It is not the visible
start, but it is always at or before the earliest frame the host will ask for,
so clip time is never negative and the animation always plays. Clamping it to
zero — an earlier attempt here — breaks precisely that: Resolve really does
render **negative timeline frames** once a clip begins before the start of the
timeline (measured `args.time` down to −112 against `raw=[-463, 0]`), and a
clamped origin turns those into negative clip frames, where an entrance has not
started yet and draws nothing at all.

For an exact start, capture it instead of deriving it: park the playhead on the
clip's first frame and press **Set Start to Playhead**. That frame becomes
animation frame 0; re-press after re-trimming the head. Untick **Use Manual
Start** to go back to the automatic origin.

The exit needs no anchor either way: `origin + length == t2`, so it lands on the
same absolute frame whatever the origin is.

### Why distances are ratios

Lengths are authored as a ratio so the motion looks the same at 1080p and 4K.
OFX's `renderScale` cannot do this on its own — it tracks *proxy* scale, not
timeline resolution, so at a 4K timeline it is still 1.0 while the frame and the
text have both doubled. An absolute pixel distance therefore reads as half the
travel it did at 1080p.

*% of Text Height* additionally survives a font-size change, which *% of Frame
Height* does not. *Pixels* is kept for when you want an exact,
resolution-dependent value.

### Spring easing

**Spring** is a damped spring: the unit shoots past where it lands, swings back,
and settles, each swing smaller than the last. **Bounce** is how far the first
swing goes, as a fraction of the distance travelled -- 0.25 overshoots by a
quarter and comes back short by about a sixteenth; 0 arrives without passing it.
The spring comes to rest by the end of **Duration**, so a higher bounce wobbles
more times in the same time rather than running long; give a bouncy spring a
longer Duration than a curve would need (40-50 frames reads naturally at 60 fps).
Opacity follows the same curve but never passes 100%, so the fade finishes as the
unit first reaches its place. On the Out stage the spring runs backwards: the
unit winds up before it leaves. Each stage has its own Bounce.

### Curve editor

Set **Easing** to *Custom* and tick **Show Curve Editor**, then set the Viewer's
on-screen-control dropdown to **"Open FX Overlay"** — Resolve hides OFX overlays
until you do. A panel appears top-right of the image: drag the two handles to
shape the easing.

The curve is plotted through the *same evaluator the renderer uses*, so what you
see is exactly what the animation does. A faint diagonal shows linear for
reference, and a yellow dot marks where the current frame sits on the curve.

Handle **x** is clamped to 0..1, because outside it the bezier folds back and one
time would map to two values. **y** is deliberately not clamped — dragging past
the rails is what produces anticipation and overshoot, and the plot range grows
to keep those curves visible. `Curve X1..Y2` stay editable as numbers so a curve
can be typed in or copied between clips.

This lives in the viewer rather than the Inspector because Resolve's OFX host
supports neither parametric (curve) parameters nor custom parameter interacts.

### How the blurs work

Motion blur supersamples each unit's **transform** across the open shutter,
rather than smearing finished pixels along a velocity vector. That is what makes
rotation and scale blur correctly too — there is no single velocity that
describes a spinning glyph. Start Blur rides the same tap loop as a disc-shaped
jitter, so both blurs cost one pass, and `Samples` controls the quality of both.

Taps use a Vogel spiral rather than random offsets, so the blur is stable frame
to frame instead of shimmering.

### Known limits

- **Drop shadows and glows bridge glyphs.** Turn them off on the Text+ and add
  them after, or raise Alpha Threshold.
- **Tightly-joined script fonts** may need Bridge Radius 1–3.
- **Burned-in text** (over footage, no alpha) is not supported — hiding the
  original would require inpainting.

## Testing without Resolve

`segtest` runs the exact segmentation code the plugin uses on a PNG:

```bash
build\segtest.exe testdata\single.png out.png --mode word
```

Writes a diagnostic image with coloured boxes per detected unit. Add
`--strip 8` to render a contact sheet of the animation instead:

```bash
build\segtest.exe testdata\single.png strip.png --mode word --strip 8 --stagger 0.09 --dur 0.45 --slide 50
```

Options: `--mode char|word|line`, `--gap`, `--alpha`, `--bridge`, `--minarea`,
`--strip`, `--stagger`, `--dur`, `--slide`, `--angle`, `--easing`, `--order`,
`--lineorder`, `--rotate`, `--blur`, `--mblur`, `--shutter`, `--samples`, `--fps`,
`--mask m.png` (detect on that image's alpha, as with a Detection Mask) and
`--maskcrop` (hand the mask over cropped to its shapes, as Fusion would).

Note the harness renders with the **CPU** compositor. The CUDA kernels mirror it
but are a separate implementation, so a harness render is not proof the GPU path
agrees — check both when changing the sampling core.

Tune detection here, not in Resolve — the loop is seconds instead of a relaunch.

### Text Animator Layout (Workflow Integration panel)

A panel for laying out, styling and animating several titles at once, opened
from **Workspace › Workflow Integrations › Text Animator Layout** (DaVinci
Resolve Studio; Workflow Integrations are a Studio feature). `install.sh` and
`install.ps1` put it in place; Resolve finds it at launch.

- **Layers** are Text Animator Titles on the timeline, one per track. With
  *Follow selection* on, the panel loads whatever titles you select in the
  timeline. With several clips selected it takes the Text Animator Titles
  alone and leaves out everything else (footage, audio, other Fusion comps,
  and layout clips, which load only when selected on their own); *Load at Frame* loads every title under Resolve's playhead and
  grabs that frame as the reference.
- **The reference** is a frame from Resolve without the Text Animator titles
  (the footage and other clips under them), shown behind the stage to lay out
  against wherever you are in the timeline. It shows only on frames with
  nothing but titles: wherever there is real footage the stage shows that,
  still or playing, with nothing laid over it. *Grab Reference* takes it at
  Resolve's playhead; the switch beside it hides it, the slider fades it. It
  is remembered per timeline.
- **The stage** is Resolve's own render of the frame, footage underneath
  included, so it is exactly what the timeline shows. Click, Shift-click or
  drag a box to select; drag to move (Shift locks the axis, Alt turns off
  snapping -- see Snapping below); arrow keys
  nudge a pixel, Shift ten. Double-click a text (or press Enter with one
  selected) to edit it right there: Enter keeps it, Shift+Enter is a new
  line, Esc drops the typing; the bar over it picks its font and weight.
  The box shows each character with its own styling. Select part of the
  text and the bar turns to that part's character styling -- font, style,
  size (a slider and a number in the text's own Size units, ↺ back to the
  text's size), colour, tracking, baseline, ✕ to clear -- each change written as
  you make it (only the fields you change), with the picked characters lit
  while you work in the bar. A change goes to the title it was started on,
  whatever is selected by the time it ends, and while a colour picker is
  open the first click anywhere else only closes it (it selects nothing,
  and the text stays in editing). Double-click
  empty space for a new text there (in time, where + Text puts one). A
  selected title has a purple grip on its left and right sides; one that
  wraps also shows its Wrap Width as a column with dashed purple sides
  (placed by its anchor). Drag a side grip to set the wrap width there:
  the side opposite stays put (the position moves to keep it), and Alt
  moves both sides about the middle; Alt-click a grip (or No wrap on the
  selection bar) turns wrapping off. A side inside the text (a word longer
  than the wrap) takes only its grip, so the rest of the text still moves
  it. Over whatever is selected sits the selection bar, so the common
  changes need no trip to the side: align (one layer with the frame;
  several with each other, the frame or as a group) and distribute (three
  or more), font and style, size (drag Aa sideways, Shift for finer, or
  type it), colour, justify (one button: click for the next), Aa ✕ to
  clear the character styling of every selected title (shown when there
  is some), the
  entrance's look (or None) and speed, and the exit, written to every
  selected layer. ⋯ adds a row for how the entrance moves: by, direction,
  distance, Fade / Scale / Blur and easing. The bar stays inside the frame,
  folding onto more rows when it is narrow; it hides while text is edited,
  dragged or played, and the Bar switch over the stage turns it off. Drag a corner handle to scale the selection, text
  size and spacing together, from the opposite corner (Alt: from the centre);
  its edges snap to the other layers' borders and centres, the frame's centre
  and the safe areas, and to 100% (Cmd scales freely). The align buttons
  line the selected layers up *To selection* (with each other), *To frame*
  (each with the frame) or *As group* (the selection's box with the frame,
  every layer moved by the same amount, so they keep their places relative
  to each other); one layer always lines up with the frame. Distribute
  spaces the selection out between its outermost layers.
- **Overlays** (the stage toolbar's *Overlays* menu) are built-in grids to
  lay out against, not editable, any number at once, each in its colour:
  *Rule of thirds*, *Centre lines*, *Title & action safe*, and the safe zones
  of the short-form platforms -- *TikTok*, *Instagram Reels*, *Facebook
  Reels*, *YouTube Shorts*, *Meta Ads · Reels* and *Meta Ads · Stories*. A
  zone tints what the app covers and outlines what stays clear; a key shows
  which colour is which. The zones are made for 9:16: on a vertical
  timeline they fill the frame, on a 16:9 one they sit on the centre 9:16
  cut, top to bottom, to check the framing. The grids are in percentages,
  so they fit either. The platforms publish no single exact spec, so the
  margins are conservative current figures, listed with their sources at
  the top of `workflow/js/overlays.js` to change there.
- **Rulers and guides** (the *Guides* menu): *Rulers* puts rulers along the
  stage's top and left, in the timeline's pixels, with the pointer marked.
  Drag out of the top ruler for a horizontal guide, the left one for a
  vertical; drag a guide to move it, back onto a ruler (or off the frame)
  to remove it, double-click it to type its position in pixels. Guides are
  yours, kept per timeline; *Lock guides* leaves them alone, *Clear guides*
  removes them. A guide being dragged snaps to the frame, the overlays and
  the layers (Alt: not).
- **Snapping**, with *Snap* on: a moving or scaling layer snaps to the
  frame's edges and centre, the other layers, your guides and the lines of
  every overlay that shows (thirds, safe areas, the platforms' safe boxes).
  Alt turns it off for one drag. Vertical (9:16) timelines work throughout:
  the stage, the boxes, the renders and the previews follow the timeline's
  shape.
- **Quick Apply** (the first page of the right-hand column; the switch at its
  top flips between Quick Apply, Effects and the Inspector, or press ⌘1, ⌘2
  and ⌘3) does the common things in a click, for every selected layer, as one
  undo step each. Click a section's heading to hide or show it (remembered);
  Alt-click shows that section alone.
  - *Arrange*: align left, centre, right, top, middle, bottom, and distribute
    across or up and down, to the selection, to the frame, or as a group.
  - *Text*: Justify (lines lined up left, centred or right) and Anchor (which
    point of the text sits on its position; the text stays where it is).
  - *Looks*: eight ready entrances (Fade Up, Word Rise, Char Pop, Drop In,
    Slide In, Blur In, Spring Up, Typewriter), each with the exit reversing
    it; hover a tile to see it move. A look replaces the whole animation --
    rotation, scale, order, the exit and the rest go back to the plugin's
    defaults first -- keeping only when it plays (Start, End Offset). Tick
    *Keep my other settings* to change only what the look sets.
  - *In* and *Out*: animate by Char / Word / Line / Para / All (Para greyed out for a title that reads an input instead of its own text), a pad for the
    direction (the centre: no movement), Scale and Blur, Distance, Speed and
    four easings, with Curve… opening the full curve editor. The entrance
    can be switched On or Off (off, the text is there from the first frame).
    The exit can be Off, Reverse (back the way it came), Continue (on
    through) or Own.
  - *Counter*: a number in the text that counts, with text around it.
    *Counter…* asks for the text with `#` where the number goes (`$#M`,
    `Up #%`, `# subscribers`), From and To, decimals and the thousands
    separator, when it starts (the playhead) and how many frames it takes,
    the easing (Linear, Smooth, Snappy, Overshoot -- past the target and
    back -- or Spring), and *Fixed width*, which pads the number to its
    widest with figure spaces so centred text does not slide as digits are
    added. A graph shows the count, with the value at the playhead. It is
    written as held keyframes on the title's Text, one wherever the text
    changes; the plugin has no counter of its own and needs none. Click
    *Edit Counter…* to change it, *Remove* to leave the final value as plain
    text. A new counter starts from the last one made (From, To, format,
    length, easing, Fixed width), with the text and the number it counts to
    taken from the title's own text when there is a number in it. Character styling is kept by position, so it stays put only while
    the text keeps its length (Fixed width does that). In and Out animate on
    top; Animate By All or Paragraph suits a counter best, since a digit
    that appears mid-count appears already settled.
  - *Sequence*: cue the reveal by hand. Put the playhead where the next
    element should start -- on the panel's timing bar or in Resolve's
    timeline, whichever you move last -- and press *Next* (or N): element 1,
    then 2, then 3, each starting on its frame. *Back* (Shift+N) takes the last
    cue off, *Clear* all of them; a chip per cue jumps the playhead to it. The
    line under the buttons says what Next will do, or why it can't (the
    playhead has to be past the last cue, inside the clip). With several
    layers selected, each gets its own next element. It writes the Order
    tab's Sequence control, so Sequence By Clicking and the text field see
    the same cues. *Sequencer: click the text* is the plugin's Sequence By
    Clicking on the panel's stage, for as long as you want it: each element
    of the selected titles gets a box and its number in the reveal, and a
    click on one starts it at the playhead (a cued one is drawn in yellow
    with its frame). Click a cued element at another frame to move its cue,
    on its own frame to take it off; a click that would put elements out of
    order is refused and the reason shown. Nothing is dragged while it is
    on. Esc, the button again, or leaving Quick Apply turns it off. The
    boxes come from the preview engine, so a title that reads its input's
    pixels has none.
  Every button sets ordinary Text Animator controls, so the Inspector shows
  what changed. Fade off makes each unit pop on fully opaque (Typewriter uses
  that).
- **Effects** (the right column's third page) puts Fusion nodes after the
  selected titles, between the title's group and MediaOut, as a stack:
  - *+ Add Node* picks from every node Fusion has (built-ins, Fuses,
    ResolveFX and other OpenFX), searchable by name or category; it goes at
    the end of each selected title's stack.
  - Drag a node to reorder, the eye to bypass it, x to remove it; click it
    for its controls (from the node itself, Fusion's common ones under
    More). Controls edit every selected title with that node; the panel's
    Undo takes a whole drag back.
  - *Save as Template…* keeps the stack with its settings and a preview.
    Templates also come from nodes copied in Fusion (*Paste Nodes*). Click a
    template to put it on the selected titles (it replaces their stack),
    hover for its preview, x to delete it (Undo on the spot); *Remove
    Effect* clears the stack. *+ Text* and *Duplicate* carry the effect over.
  - A title says which template it carries. Changing it by hand (a
    control, bypass, adding, moving or removing a node) makes it
    *<template> (edited)*: no longer that template, so the template browser
    stops showing it as on. A stack built from nothing is *Custom*.
  Nodes are added, rewired and removed in the live comp, one small step at
  a time (`lib/ta.js`, `effects`), each a single Resolve undo step; the
  title's group is never touched. (Importing an edited copy of a title's
  comp leaves the Edit page inspector empty for that title until the
  project is reopened, and taking the group apart live crashed Resolve.)
  Controls are read and set only for ordinary settings, never image or mask
  inputs. An effect that an older version put inside the group is moved out
  after it the first time it is changed; reopen the project once to bring
  back that title's Edit page inspector. Templates live in
  `~/Library/Application Support/Text Animator Layout/effects`.
- **The inspector** has every Text Animator control on the plugin's own tabs.
  An edit applies to every selected layer; a control whose layers disagree
  is marked with a dot. Every colour has a hex field beside its picker: paste
  or type `#FFC83D`, `FFC83D` or `#FC3` (`#RRGGBBAA` sets the opacity too).
  *Character Styling* styles a run of characters: drag
  across them in its preview, then set size, colour, font, style, tracking or
  baseline. Size is absolute, on a slider and a number in the same units as
  the text's Size (the plugin keeps it as a multiple of that, so the panel
  converts); ↺ puts the characters back to the text's size. Each change applies as you make it, to the fields you changed
  (the picked characters keep the rest of their own styling), and the
  preview shows every character roughly as styled.
- **The curve editor** (Easing, on Anim In and Anim Out) draws the stage's
  easing with the plugin's own maths, with a dot where each frame lands, the
  speed, and a strip that plays the motion at the layer's duration. Pick a
  type, or a preset; drag Custom's two handles past 0 and 1 for anticipation
  and overshoot (Shift snaps), or drag Spring's handle to set its bounce.
  Grabbing a Smooth, Cubic Out or Back Out curve turns it into the Custom
  curve of exactly that shape, ready to bend. A `cubic-bezier()` can be pasted
  in, and *Save current* keeps your own presets. The exit is drawn as it plays,
  from still to gone; Anim In and Anim Out share the one Custom shape, as the
  plugin does. `tools/curvecheck/` shows the editor on its own and checks its
  maths against `tools/easingdump.cpp` (they agree to about 1e-6).
- **The timing bar** has a row per track, as in Resolve (V1 at the bottom,
  the rows sitting on the bar's bottom edge), each clip in its track's row with its entrance and exit shaded. Selecting works as on the
  stage: click a clip (Shift or Cmd to add or take away), click empty space
  for nothing, drag across empty space for a box selection. The grip above
  it resizes it (double-click: fit every track); with more tracks than fit,
  the wheel scrolls the rows. The view stays where you put it, as in
  Resolve: the *Zoom* slider below, a pinch or Cmd + wheel zoom about the
  playhead, a sideways swipe, Shift + wheel or a middle-button drag pans, and
  *Z* (or *Fit*) fits the loaded layers. The playhead can go anywhere on the
  timeline, before and after the layers (not before the timeline's start);
  hold *C* and it follows the pointer over the bar.
  Loading clips keeps the zoom and centres the view on them. *Start to Playhead* trims each selected clip
  to start at the panel's frame with its end kept; *End to Playhead* trims
  it to end there with its start kept. Moves, trims and track changes made
  here are each one step of the panel's Undo. Drag a
  clip to move it in time, its right edge to change its length, its left edge
  to change where it starts with its end staying put (the clip is moved and
  its length set to match; the entrance and any keyframes, timed from the
  start, move with it), the ruler to scrub. With several clips selected, dragging
  one, or one of its edges, does the same to all of them; hold Alt (Option) to
  stagger them instead: the clip under the pointer goes with it, the first stays
  (the last, if the first is the one dragged) and those between are spread out
  evenly. From Resolve 21.2.1 a title can be
  made any length. Before that, Resolve gives every title a nominal source as long as its Standard
  Generator Duration when it was inserted (5 s by default), and its
  scripting can only trim a title within that. So the panel inserts its
  titles (+ Text, Duplicate, Place Layout) with that preference set to an
  hour for the moment of the insert -- your preferences are saved as a
  preset, a copy with the longer duration is loaded, and yours are loaded
  back -- and they can be made up to an hour long here. A drag past the
  limit of an older title is refused with a note saying so: drag its edge in
  Resolve's own timeline instead, and the panel follows. A dashed line marks Resolve's own playhead, which is where Place
  Layout puts a layout's first animation. Space plays from the panel's frame
  (at full speed once a frame has been rendered). With *Sound* on (below
  the timing bar), the audio clips under the titles play too, from their media files (no Fairlight
  effects or clip volume; a sped-up or slowed clip plays at its speed). The
  slider beside it plays them louder or quieter, from -12 to +30 dB, for a
  quiet recording: only in the panel, kept per timeline, with a limiter above
  0 dB. With sound, the sound is the clock, so a frame Resolve is too slow to
  render is skipped rather than letting the picture fall behind. Timecode follows the
  timeline: drop-frame (`;`) on a 29.97 or 59.94 timeline with drop frame on.
- The editing commands sit in a menu bar beside **+ Text**: **Title**
  (Upgrade Subtitles…, Duplicate, Split, Delete), **Arrange** (Track ↑ / ↓,
  Stack) and **Layout** (Save Layout…, Place Layout…). A command that needs a
  selection is greyed out without one.
- **+ Text** adds a title at Resolve's playhead (in Design, at the design's
  own) on the lowest free track, styled like the selected layer, or the one last
  selected (kept between sessions); **Duplicate** copies the selection onto free tracks; **Track ↑ / ↓** move it a track up or down: onto a Text Animator
  title there it trades places with it (the order of a stack of titles);
  past any other clip in the way to the next free track (a new track above
  the top). Undo puts a trade back too. Titles are inserted past the end of the
  timeline and then moved into place, so nothing on the timeline ripples, and
  your In/Out marks and playhead are put back.
- **Upgrade Subtitles** turns subtitles into Text Animator titles with the
  same text (line breaks included) and timing, all on one free video track
  from V2 up: the subtitles selected in Resolve's timeline, or, with none
  selected, every subtitle on an enabled subtitle track that overlaps the In
  and Out marks. It first asks for the look: a saved layout (its top layer,
  for a layout of several) or the plugin's plain one, and offers the last
  choice first next time. Animation timing is in frames, so a layout made for
  a long clip may not finish coming in on a short caption: save one from a
  caption-length title for this. The subtitles are left as they are (turn their track off, or
  delete them, once the titles look right). The new titles are loaded and
  selected, ready for Stack or a layout.
- **Split** (Title menu) makes one title a title per character, word, line
  (the rows as drawn, wrapping included) or paragraph (the line breaks), each
  piece exactly where it was, with the original's look, animation and its
  own character styling, on the tracks above. The piece a paragraph starts
  with carries its bullet and number. The panel finds each piece by
  measuring: it renders the title alone with every other character made
  transparent (animation, outline, shadow and box off), then moves the new
  title onto that box. The original is turned off, not deleted. Each piece
  animates on its own from the clip's start, so a stagger across the
  original's words is not carried over. It takes a second or two per piece.
- **Stack** turns titles that follow one another (captions made into titles,
  say) into layers on top of each other: in timeline order, each keeps its
  start and runs to where the last one ends, the first on its own track and
  each after it on the next free track above. Then lay them out together, by
  hand or with *Apply to Selected* below. Undo puts them back. Before
  Resolve 21.2.1 a title only gets as long as the generator length it was made
  with (an hour for titles the panel makes).
- **Save Layout… / Place Layout…** save the selected layers (look, animation,
  position, timing and stacking) and place them again at any frame, on any
  timeline. Saving also records the layers coming in, each rendered alone on
  black, as a short preview: in the Place Layout picker, hovering a layout
  plays it, × deletes it on the spot (Undo brings it back until the picker
  closes), double-click or Enter places it so that its first animation starts at
  Resolve's playhead. **Apply to Selected** gives titles already on the
  timeline a layout instead: its layers and the selected titles pair up in
  the panel's layer order (top track first, then the earlier clip), and each
  title takes its layer's look, position and animation but keeps its own text
  and its place on the timeline. A one-layer layout styles only the first
  title; a four-layer layout on three titles leaves its fourth layer out.
  Layouts are JSON files in `~/Library/Application Support/Text
  Animator Layout/layouts` (`%APPDATA%\Text Animator Layout\layouts` on
  Windows).
- **Keep on Top** (top right) keeps the panel's window above Resolve's.
- **Sync** (beside *From Resolve* / *To Resolve*) keeps Resolve's playhead
  with the panel's, both ways: drag or step in the panel and Resolve's
  playhead follows (on the Fusion page, the comp's frame, so Fusion's own
  viewer shows it); move it in Resolve and the panel follows. While the panel
  plays, Resolve is left alone and catches up when it stops.
- **Footage** (beside the transport) off: Resolve renders only the titles
  for the stage -- each title clip alone, laid together on black -- and not
  the footage under them, which saves time when the footage is the heavy part
  (effects, big or RAW media). The text still updates and plays, and the
  grabbed reference stands in for the footage.
- **Design** (top left) is a mode for designing first and making titles after.
  Nothing is made in Resolve while you work: the stage is drawn in the window
  by the plugin's own code (compiled for the browser, `tools/engine`), so
  fonts, sizes, positions and animation change at once. A design belongs to the
  timeline open in Resolve and has its time, sound and reference, so titles can
  be placed roughly where they are wanted. The stage, the timing bar, Quick
  Effects, the Inspector, Split, Stack and saved layouts work as on the
  timeline, with an Undo of the design's own; effects and counters come after.
  **Place at Playhead** (with the Edit page open) makes the selected titles --
  or all of them -- Text Animator Titles in Resolve: the first starts at
  Resolve's playhead and the others keep their distance from it, each on its
  own track in the design or the next free one above (from V2 up). The design
  stays open and as it is, to change and place again somewhere else. It is
  kept per timeline; pressing *Design* again goes back to the timeline.
- **Fast** (beside the transport) draws the stage the same way for titles
  already in Resolve, over the reference or black: edits still go to Resolve,
  but nothing waits for its render. Footage, Fusion effects and other nodes
  are not shown. The picture is 960 pixels wide while something moves and
  full size (up to 1920) at rest.
- **Undo / Redo** in the panel (⌘Z, ⇧⌘Z) take back a whole edit on every layer
  it touched. Resolve's own undo keeps one step per title, so there the same
  edit to five layers takes five Cmd-Z.
- **Shortcuts** (Ctrl for ⌘ and Alt for ⌥ on Windows; not while text is being
  typed): T a new title, ⌘D duplicate, Delete or ⌫ delete (it asks first for
  titles in Resolve: Enter deletes, Esc does not), ⌥↑ / ⌥↓ a track (a layer, in
  a layout) up or down, ⌘A all, ⇧⌘A or Esc none, Enter edit the text, arrows
  nudge (Shift: ten pixels), Space play, , and . a frame back or on (Shift:
  ten), N / ⇧N Sequence's Next and Back, Z fit the timing bar, hold C to skim,
  ⌘Z / ⇧⌘Z undo and redo. Hold ⌘ (Ctrl on Windows) while dragging any slider
  to move it slowly.

**On the Fusion page.** The panel follows the page Resolve shows: the Edit
page works as above; on the Fusion page it works on a **Text Animator Layout**
group in the comp of the clip the page shows; on any other page it waits.
Controls that only make sense on one page (Load Selected and Load at Frame,
Upgrade Subtitles, Place, the reference and Footage, the Effects tab) appear
only there, and each page keeps its own Undo.

- *Create Text Animator Layout* puts the group in the comp and wires it in
  front of MediaOut (over what fed it, through a Merge called TAL_Over). Inside:
  a transparent source the frame's size, one Text Animator node per layer, and
  a MultiMerge stacking them, laid out the same way every time (the source on
  the left, the layers in one column with the top layer first, the merge on
  the right).
- **Several layouts** can share a comp: *+ New Layout* adds another group
  (with node names of its own, placed below and wired in over what was there).
  The panel loads the layouts selected in Fusion's node view (a group, or any
  node inside one) and follows that selection with *Follow selection* on;
  with nothing selected it keeps what it has, and on opening loads every
  layout. With more than one loaded each layer is labelled by its layout
  (A·L1, B·L2…), and every operation stays inside a layer's own layout:
  + Text goes into the selected layer's layout, *Layer ↑ / ↓* moves within
  it, Delete rebuilds each layout it touches, and Stack refuses layers of
  different layouts.
- A **layer** is a node. Its track is its place in the MultiMerge (L1 at the
  bottom; *Layer ↑ / ↓* reorder it), its time on the timing bar is the node's
  active range (the bar in Fusion's Keyframes view), and the plugin times its
  animation from that range's start (the hidden *layerStart* and
  *layerLength*, which the panel keeps in step). A range changed in Fusion
  itself (dragging the bar in the Keyframes view) does not reach the plugin,
  which would play the entrance before the node is on, so the text just
  appears: the panel puts the two back in step whenever it reads the layout
  (one undo step, *match timing to Fusion*). Until it does, such a layer
  renders with its old timing.
  A layer may start or end past its clip, as Fusion allows (the rest shows once
  the clip is extended): the timing bar lights only the clip's span on each
  layout row, so text running past it shows over the shading.
- Styling, Quick Apply, the Inspector, the stage, Counter, Split, Stack,
  Duplicate, Delete and Apply to Selected all work on layers as on titles.
  A layer's box comes from the plugin: the panel changes the hidden
  *layoutMeasure*, the plugin lays the text out and answers in *layoutBox*.
- **Layout only** (beside the transport, Fusion page) shows the loaded
  layouts alone on the stage, whatever the comp does after them (nodes that
  move, mask or hide the text). It puts a Switch called **TA_Preview** in
  front of MediaOut: input 0 the comp as it was, input 1 the layouts, stacked
  as the panel stacks them by a MultiMerge called **TA_PreviewMerge** (the
  first layout its background); both nodes are orange. It follows the
  layouts loaded: select another in the node view and the merge is rewired. Frames come from Resolve as ever
  (about 10 ms at 960 px), so it plays in real time. While it is on, the
  clip's real output is the layout alone (on the Edit page and in renders
  too), and a banner says so; unticking, leaving the Fusion page or closing
  the panel switches back to the comp. A panel that opens on a clip whose
  switch was left on a layout shows Layout only ticked, so unticking puts the
  comp back.
- **Effects** work as on titles, with a choice at the top of the Effects tab:
  *Selected Layers* puts a stack on each selected layer (between its node and
  the merge, in its row of the group), *Whole Layout* puts one stack after the
  merge, on the merged picture once: lighter than the same effect on every
  layer. Templates, Save as Template, bypass, reordering and every control
  work on both.
  *Move to Whole Layout* (Selected Layers) takes the selected layers' effect
  off them and puts it on the whole layout instead, nodes and settings as
  the first selected layer has them; the layers must be of one layout and
  carry the same effect, and an effect already on the whole layout is
  replaced (the panel asks first). Handy after Convert to Layout, which
  copies each title's effect onto its layer.
- Adding or removing layers rebuilds the group (Fusion scripting cannot put a
  node into an existing group): the panel saves it, edits the text, and builds
  it again where it was from that file, its links, order and ranges put back
  (adding or removing effect nodes does the same). Should Fusion not build
  it in time, the group is built again as it was.
  Fusion builds groups from a file only while the Fusion page shows that
  comp, so adding and removing need that page: from the Edit page the panel
  opens the Fusion page on that clip for a moment, does it, and comes back
  with the playhead where it was.

**Layouts on the Edit page.** Selecting a Fusion clip that holds a Text
Animator Layout loads its layers, not the clip: each on a row of its own
within the clip's track, labelled V<track>·L<n> (V2·A·L1 with several
layouts). Styling, timing, order, Stack and effect controls work there
without the Fusion page; adding or deleting layers, Duplicate, Split and
adding or removing effect nodes hop to it as above. Titles and layout clips
load together. Beside **+ Text** a choice says what it makes on the Edit
page: a *Title*, or a *Layout* (a layer in the selected layer's layout; with
none selected, a new Fusion Composition clip on a free track, without
rippling, holding a layout whose first layer spans the clip). The choice is
remembered. **Open in Fusion** (beside it, lit when a layout layer is
selected) takes Resolve to the Fusion page with that layout's clip showing,
and the panel follows; a new layout clip goes there by itself. On the Fusion
page, **← Back to Edit** returns to the Edit page with the layout's clip
loaded. Layouts are
edited best there. A clip with another clip above it at the playhead cannot
be shown by a script (the Fusion page shows the top one): the panel says
so, and the clip is picked in the Fusion page's own clip strip.

**Convert to Layout** (Layout menu, Edit page) turns the selected titles
into one layout clip, for working on them on the Fusion page: a layer each,
with the same look, animation, timing and effects, the higher track on top.
The clip spans the titles and goes on a free track from the lowest one up,
without rippling; the titles are turned off, not deleted (turn them back on,
or delete them, once the layout is right), and Resolve goes to the Fusion
page with the new clip. A title that counts (a counter) is left as it is:
remove its counter first.

While the panel works on Resolve (an effect going on, a hop to the Fusion
page, a split, a layout being placed, titles being converted to one) the whole window locks and says what
it is doing; Unlock anyway shows after 45 s, in case it is stuck.

How it talks to Resolve, for whoever changes it: the Workflow Integration
bridge hands back Fusion comps whose tools have no methods, so every read and
write of a Text Animator node runs as Lua inside the comp (`comp.Execute`),
which finishes after the call returns; results come back through
`comp:SetData` / `comp.GetData` (`workflow/lib/fusion.js`). Frames come from
`Timeline.ExportFrame`, a layer's box from `TimelineItem.ExportFrame` of that
clip alone. Design's and Fast's come from `workflow/engine/ta-engine.js`, the
plugin's core in WebAssembly; the main process lists the installed fonts with
it and hands the window the files it draws with. The panel logs to `~/Library/Logs/Text Animator Layout/panel.log`.

## Layout

| | |
|---|---|
| `src/segmentation.*` | mask → components → glyphs → lines → words |
| `src/animator.*` | ordering, stagger timing, easing → per-group transform |
| `src/compositor.*` | label-masked sprite extraction and compositing (CPU) |
| `src/cuda_compositor.*` | the same compositing as CUDA kernels, plus on-device hashing |
| `src/metal_compositor.*` | the same again as Metal kernels, for the Mac |
| `tools/metaltest.cpp` | CPU vs Metal parity (`metaltest in.png --blur 8 --mblur 1 --rotate 30`) |
| `src/diagnostics.*` | detection overlay |
| `src/plugin.cpp` | OFX glue: params, render dispatch |
| `src/preset_io*` | preset folder and the native Save/Load dialogs (Win32, AppKit) |
| `mac/` | the bundle's `Info.plist` template |
| `src/title.*` | the controls, read by name, to a frame: shared by the plugin and the panel's preview engine |
| `src/text_engine.*` | the Text tab: fonts, layout, drawing, character styling, exact segmentation |
| `tools/texttest.cpp` | the Text tab's engine outside Resolve |
| `fusion/` | the Text Animator Title, a Fusion title (a group); `tools/make_title_macro.py` writes it |
| `skills/` | the Claude skill that styles and animates a title from a description |
| `workflow/` | the Text Animator Layout panel, a Workflow Integration (Electron): `lib/` talks to Resolve, `js/` is the window |
| `tools/stagecheck/` | the panel's window against a stand-in for Resolve, to try the stage in a browser |
| `tools/engine/` | the panel's preview engine, built from the core into `workflow/engine/` |
| `tools/enginecheck/` | the preview engine against frames Resolve rendered of the same titles (`node tools/enginecheck/serve.js`); the frames go in `build/enginecheck/` |
| `tools/check_panel.py` | checks the panel against the plugin's controls and defaults; run by both build scripts |
| `tools/easingdump.cpp`, `tools/curvecheck/` | the plugin's easing curves as JSON, and a page that checks the panel's curve editor against them |
| `src/button_row.h` | Resolve's undocumented button row, used for the Inspector tabs (from Multi Transform) |
| `packaging/tab-faces/` | the tab buttons' face images, copied into the bundle; `scripts/make-tab-faces.py` draws them |
| `src/interact/` | viewer overlay: draw-suite wrappers and the curve editor |
| `tools/segtest.cpp` | standalone harness |

Everything except `plugin.cpp` is host-independent and operates on a plain float
RGBA view, which is what lets the harness share code with the plugin.
