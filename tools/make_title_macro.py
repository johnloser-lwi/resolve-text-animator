#!/usr/bin/env python3
"""Writes fusion/Text Animator Title.setting: Text Animator as a Fusion Title.

    python3 tools/make_title_macro.py

The title is a group -- a transparent Background, which gives it the
timeline's frame size, into Text Animator with its Text tab on -- whose
controls are Text Animator's own, published on pages that follow the plugin's
tabs. A group rather than a macro, so that on the Fusion page it opens like
any group: the nodes inside can be selected, changed and added to. Installed in Fusion's Templates/Edit/Titles (install.sh does it), it is
in the Effects Library under Titles like any other, and drops on the timeline
as one clip.

PAGES below is the whole of it: to publish another control, add its parameter
name (the one in plugin.cpp's kLayout) to a page and run this again. A colour is
one entry and becomes the four inputs Fusion gives an RGBA parameter, linked
into one picker.
"""

import os

MACRO = "TextAnimatorTitle"
INNER = "TextAnimator1"
BACKGROUND = "Background1"

# (page, [(parameter, label)]) in the order they appear. A label of None takes
# the plugin's own. ("color", name, label) publishes an RGBA parameter.
PAGES = [
    ("Text", [
        ("textString", "Text"),
        ("textFont", "Font"),
        ("textStyle", "Style"),
        ("textSize", "Size"),
        ("color", "textColor", "Color"),
        ("textTracking", "Tracking"),
        ("textLineSpacing", "Line Spacing"),
        ("textParagraphSpacing", "Paragraph Spacing"),
        ("textCenter", "Center"),
        ("textAnchorH", "Horizontal Anchor"),
        ("textAnchorV", "Vertical Anchor"),
        ("textJustify", "Justify"),
        ("textWrap", "Wrap Width"),
        ("textBullets", "Bullets"),
        ("textBulletType", "Bullet"),
        ("textBulletText", "Custom Bullet Text"),
        ("textBulletImage", "Bullet Image"),
        ("textBulletStart", "Start Number"),
        ("textBulletSize", "Bullet Size"),
        ("textBulletOwnColor", "Bullet Own Color"),
        ("color", "textBulletColor", "Bullet Color"),
        ("textBulletGap", "Bullet Gap"),
        ("textBulletIndent", "Bullet Indent"),
        ("textBulletOffset", "Bullet Offset"),
        ("textBulletSkipFirst", "Skip First Line"),
        ("textOutline", "Outline"),
        ("color", "textOutlineColor", "Outline Color"),
        ("textOutlineWidth", "Outline Thickness"),
        ("textShadow", "Drop Shadow"),
        ("color", "textShadowColor", "Shadow Color"),
        ("textShadowOffset", "Shadow Offset"),
        ("textShadowSoftness", "Shadow Softness"),
        ("textBackground", "Background"),
        ("color", "textBackgroundColor", "Background Color"),
        ("textBackgroundPadding", "Background Padding"),
        ("textBackgroundRadius", "Corner Radius"),
        ("textBackgroundShape", "Background Shape"),
    ]),
    ("Styling", [
        ("clickMode", "Viewer Clicks"),
        ("charSelection", "Selected Characters"),
        ("charSelectAll", "Select All"),
        ("charSelectNone", "Select None"),
        ("charFont", "Font"),
        ("charStyle", "Style"),
        ("charSize", "Size"),
        ("color", "charColor", "Color"),
        ("charTracking", "Tracking"),
        ("charBaseline", "Baseline Shift"),
        ("charClear", "Clear Selected Styling"),
        ("charClearAll", "Clear All Styling"),
        ("showDiagnostics", "Show Detection"),
    ]),
    ("Anim In", [
        ("enableIn", "In Animation"),
        ("groupMode", "Animate By"),
        ("animation", "Animation"),
        ("fadeIn", "Fade"),
        ("setStartToPlayhead", "Set Start to Playhead"),
        ("startTime", "Start (frames)"),
        ("duration", "Duration (frames)"),
        ("stagger", "Stagger (frames)"),
        ("staggerByLength", "Stagger by Length"),
        ("distanceUnits", "Distance Units"),
        ("slideDistance", "Slide Distance"),
        ("slideAngle", "Slide Angle"),
        ("startScale", "Start Scale"),
        ("startRotation", "Start Rotation"),
        ("startBlur", "Start Blur"),
        ("easing", "Easing"),
        ("springBounce", "Bounce"),
        ("showCurveEditor", "Show Curve Editor"),
        ("easeX1", "Curve X1"),
        ("easeY1", "Curve Y1"),
        ("easeX2", "Curve X2"),
        ("easeY2", "Curve Y2"),
        ("showTimeline", "Show Timeline"),
    ]),
    ("Anim Out", [
        ("enableOut", "Out Animation"),
        ("linkOut", "Link to In"),
        ("mirrorOut", "Mirror"),
        ("outGroupMode", "Out Animate By"),
        ("outAnimation", "Out Animation Type"),
        ("outFade", "Out Fade"),
        ("setOutEndToPlayhead", "Set End to Playhead"),
        ("outOffset", "End Offset (frames)"),
        ("clipLengthOverride", "Clip Length Override"),
        ("outDuration", "Out Duration (frames)"),
        ("outStagger", "Out Stagger (frames)"),
        ("outSlideDistance", "Out Slide Distance"),
        ("outSlideAngle", "Out Slide Angle"),
        ("outStartScale", "Out End Scale"),
        ("outStartRotation", "Out End Rotation"),
        ("outStartBlur", "Out End Blur"),
        ("outEasing", "Out Easing"),
        ("outSpringBounce", "Out Bounce"),
    ]),
    ("Order", [
        ("order", "Order"),
        ("lineOrder", "Line Order"),
        ("randomSeed", "Random Seed"),
        ("manualOrder", "Manual Order"),
        ("linkGroups", "Link Elements"),
        ("sequence", "Sequence"),
        ("revealStart", "Start At Element"),
        ("singleElement", "One Element Per Clip"),
        ("revealEnd", "End At Element"),
        ("isolate", "Isolate"),
        ("outOrder", "Out Order"),
        ("outLineOrder", "Out Line Order"),
        ("outRandomSeed", "Out Random Seed"),
        ("mergeAt", "Merge At"),
        ("splitBefore", "Split Before"),
    ]),
    ("Render", [
        ("motionBlur", "Motion Blur"),
        ("shutterAngle", "Shutter Angle"),
        ("blurSamples", "Samples"),
        ("adaptiveSamples", "Adaptive Samples"),
        ("pixelsPerSample", "Sample Density"),
        ("tracking", "Tracking Offset"),
        ("trackAnchor", "Tracking Anchor"),
        ("lineSpacing", "Line Spacing Offset"),
        ("lineAnchor", "Line Anchor"),
    ]),
]

# What the title starts with, set on the inner node.
INNER_VALUES = {
    "textEnable": 1,
    "textBlend": 0,          # Replace: a title has no clip under it
    "textString": "Your Title",
    "macroLayout": 1,        # every control shown; the macro's pages do the sorting
}


def lua_string(s):
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n") + '"'


def instance_inputs():
    lines, n, group = [], 0, 0
    for page, controls in PAGES:
        for c in controls:
            if c[0] == "color":
                _, name, label = c
                group += 1
                for k, ch in enumerate(("Red", "Green", "Blue", "Alpha")):
                    n += 1
                    fields = [f'SourceOp = "{INNER}"', f'Source = "{name}{ch}"', f'Page = "{page}"',
                              f"ControlGroup = {group}"]
                    if k == 0:
                        fields.insert(2, f"Name = {lua_string(label)}")
                    lines.append(f"\t\t\t\tInput{n} = InstanceInput {{ " + ", ".join(fields) + ", },")
            else:
                name, label = c
                n += 1
                fields = [f'SourceOp = "{INNER}"', f'Source = "{name}"', f'Page = "{page}"']
                if label:
                    fields.insert(2, f"Name = {lua_string(label)}")
                lines.append(f"\t\t\t\tInput{n} = InstanceInput {{ " + ", ".join(fields) + ", },")
    return lines


def inner_inputs():
    out = [f'\t\t\t\t\t\tSource = Input {{ SourceOp = "{BACKGROUND}", Source = "Output", }},']
    for k, v in INNER_VALUES.items():
        val = lua_string(v) if isinstance(v, str) else str(v)
        out.append(f"\t\t\t\t\t\t{k} = Input {{ Value = {val}, }},")
    return out


def main():
    lines = [
        "{",
        "\tTools = ordered() {",
        f"\t\t{MACRO} = GroupOperator {{",
        "\t\t\tCtrlWZoom = false,",
        "\t\t\tInputs = ordered() {",
        *instance_inputs(),
        "\t\t\t},",
        "\t\t\tOutputs = {",
        f'\t\t\t\tMainOutput1 = InstanceOutput {{ SourceOp = "{INNER}", Source = "Output", }},',
        "\t\t\t},",
        "\t\t\tViewInfo = GroupInfo {",
        "\t\t\t\tPos = { 0, 0 },",
        "\t\t\t\tFlags = { Expanded = false, AllowPan = false, ConnectedSnap = true, AutoSnap = true, RemoveRouters = true },",
        "\t\t\t\tSize = { 286, 100, 143, 24 },",
        "\t\t\t\tDirection = \"Horizontal\",",
        "\t\t\t\tPipeStyle = \"Direct\",",
        "\t\t\t\tScale = 1,",
        "\t\t\t\tOffset = { 0, 0 }",
        "\t\t\t},",
        "\t\t\tTools = ordered() {",
        f"\t\t\t\t{BACKGROUND} = Background {{",
        "\t\t\t\t\tInputs = {",
        # The comp's own frame size, so the title matches the timeline.
        "\t\t\t\t\t\tUseFrameFormatSettings = Input { Value = 1, },",
        "\t\t\t\t\t\tWidth = Input { Value = 1920, },",
        "\t\t\t\t\t\tHeight = Input { Value = 1080, },",
        "\t\t\t\t\t\tTopLeftRed = Input { Value = 0, },",
        "\t\t\t\t\t\tTopLeftGreen = Input { Value = 0, },",
        "\t\t\t\t\t\tTopLeftBlue = Input { Value = 0, },",
        "\t\t\t\t\t\tTopLeftAlpha = Input { Value = 0, },",
        "\t\t\t\t\t},",
        "\t\t\t\t\tViewInfo = OperatorInfo { Pos = { -110, 0 } },",
        "\t\t\t\t},",
        f"\t\t\t\t{INNER} = ofx.com.johnlwi.TextAnimator {{",
        "\t\t\t\t\tInputs = {",
        *inner_inputs(),
        "\t\t\t\t\t},",
        "\t\t\t\t\tViewInfo = OperatorInfo { Pos = { 0, 0 } },",
        "\t\t\t\t},",
        "\t\t\t},",
        "\t\t},",
        "\t},",
        f'\tActiveTool = "{MACRO}"',
        "}",
        "",
    ]
    repo = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    out_dir = os.path.join(repo, "fusion")
    os.makedirs(out_dir, exist_ok=True)
    path = os.path.join(out_dir, "Text Animator Title.setting")
    with open(path, "w", newline="\n") as f:
        f.write("\n".join(lines))
    count = sum(4 if c[0] == "color" else 1 for _, cs in PAGES for c in cs)
    print(f"wrote {path}: {count} inputs on {len(PAGES)} pages")


if __name__ == "__main__":
    main()
