#!/usr/bin/env python3
"""Checks the Text Animator Layout panel (workflow/) against the plugin.

The panel lists the plugin's controls by hand (workflow/js/schema.js) and
resets animations to the plugin's defaults (ANIM_DEFAULTS in
workflow/js/quick.js). When the plugin changes, those must change with it, or
the panel quietly misses a control or resets to a stale value. This compares
them with src/plugin.cpp and fails with a list of what to fix.

    python3 tools/check_panel.py        exit 0: in step; 1: not, with the list

Run by build.sh and build.ps1 on every build.
"""
import importlib.util
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PLUGIN = ROOT / "src" / "plugin.cpp"
ENGINE_STAMP = ROOT / "tools" / "engine" / "stamp.py"
ENGINE_FROM = ROOT / "workflow" / "engine" / "built-from.txt"
SCHEMA = ROOT / "workflow" / "js" / "schema.js"
QUICK = ROOT / "workflow" / "js" / "quick.js"

# Plugin controls the panel leaves out on purpose. A new control that belongs
# here, rather than in the panel, is added here -- with its reason.
NOT_IN_PANEL = {
    # Presets tab: the plugin's own preset files and the macro switch
    "savePreset", "loadPreset", "macroLayout",
    # Push buttons: a script cannot press them
    "setStartToPlayhead", "setOutEndToPlayhead",
    # The font menus' stored names: the panel sets fonts by name (ta.js)
    "textFontName", "textStyleName",
    # Selected-characters styling: the panel writes textStyles itself
    "charPick", "charFirst", "charLast", "charSelection", "charSelectAll", "charSelectNone",
    "charFont", "charStyle", "charSize", "charColor", "charTracking", "charBaseline",
    "charClear", "charClearAll",
    # The viewer's curve overlay: the panel has its own curve editor
    "showCurveEditor",
    # Retired: kept so old projects load, never shown
    "startBlurSamples", "orderPick", "linkMode", "sequencePick",
    # Detect tab: finding letters in footage, not used by titles
    "alphaThreshold", "minBlobArea", "wordGapSensitivity", "characterGap", "charPadding",
    "minMarkArea", "bridgeRadius", "autoSlant", "italicSlant", "referenceText",
    "mergeAt", "splitBefore", "clearOverrides",
}

# The panel's composite controls and the plugin controls each one stands for.
COMPOSITE = {
    "font": {"textFont", "textStyle"},
    "inCurve": {"easing", "springBounce", "easeX1", "easeY1", "easeX2", "easeY2"},
    "outCurve": {"outEasing", "outSpringBounce"},
}


def plugin_params(src):
    """Names in kLayout that are controls (the entries that sit in a group)."""
    table = src[src.index("const LayoutEntry kLayout[] = {"):]
    table = table[:table.index("};")]
    names = []
    for name, group in re.findall(r'\{"(\w+)",\s*kSec\w+,\s*(nullptr|"\w+")\}', table):
        if group != "nullptr":
            names.append(name)
    return names


def plugin_defaults(src):
    """{name: default} for every control defined with a single default value."""
    out = {}
    for m in re.finditer(r'define(\w+)Param\("(\w+)"\)(.*?)addParam', src, re.S):
        d = re.search(r"setDefault\(([^,()]+)\);", m.group(3))
        if not d:
            continue
        v = d.group(1).strip()
        if v in ("true", "false"):
            out[m.group(2)] = 1.0 if v == "true" else 0.0
        elif v.startswith('"'):
            out[m.group(2)] = v.strip('"')
        else:
            try:
                out[m.group(2)] = float(v.rstrip("f"))
            except ValueError:
                pass
    # Controls made in a loop from a table: names[] beside defs[].
    for names, defs in re.findall(r'static const char\* names\[\d+\] = \{([^}]*)\};.*?'
                                  r'static const double defs\[\d+\] = \{([^}]*)\};', src, re.S):
        for n, d in zip(re.findall(r'"(\w+)"', names), defs.split(",")):
            out[n] = float(d.strip().rstrip("f"))
    return out


def panel_names(schema):
    names = set(re.findall(r"name: '(\w+)'", schema))
    extra = re.search(r"const EXTRA = \[([^\]]*)\]", schema)
    if extra:
        names |= set(re.findall(r"'(\w+)'", extra.group(1)))
    for composite, parts in COMPOSITE.items():
        if composite in names:
            names.discard(composite)
            names |= parts
    return names


def anim_defaults(quick):
    block = quick[quick.index("const ANIM_DEFAULTS = {"):]
    block = block[:block.index("};")]
    out = {}
    for k, v in re.findall(r"(\w+):\s*('[^']*'|-?[\d.]+)", block):
        out[k] = v.strip("'") if v.startswith("'") else float(v)
    return out


def engine_stale():
    """True if the preview engine was built from other sources than these."""
    spec = importlib.util.spec_from_file_location("engine_stamp", ENGINE_STAMP)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return not ENGINE_FROM.exists() or ENGINE_FROM.read_text().strip() != mod.stamp()


def main():
    src = PLUGIN.read_text(encoding="utf-8")
    plugin = plugin_params(src)
    panel = panel_names(SCHEMA.read_text(encoding="utf-8"))
    defaults = plugin_defaults(src)
    resets = anim_defaults(QUICK.read_text(encoding="utf-8"))
    problems = []

    missing = [n for n in plugin if n not in panel and n not in NOT_IN_PANEL]
    if missing:
        problems.append("The plugin has controls the panel does not know: " + ", ".join(missing) +
                        ".\n    Add each to workflow/js/schema.js, or to NOT_IN_PANEL in "
                        "tools/check_panel.py with the reason.")
    gone = sorted(n for n in panel if n not in plugin)
    if gone:
        problems.append("The panel lists controls the plugin no longer has: " + ", ".join(gone) +
                        ".\n    Rename or remove them in workflow/js/schema.js.")
    stale = sorted(n for n in NOT_IN_PANEL if n not in plugin)
    if stale:
        problems.append("NOT_IN_PANEL names controls the plugin no longer has: " + ", ".join(stale) + ".")

    for name, value in sorted(resets.items()):
        if name not in plugin:
            problems.append("Quick Effects resets '%s', which the plugin does not have." % name)
        elif name in defaults and defaults[name] != value:
            problems.append("Quick Effects resets %s to %r, but the plugin's default is %r "
                            "(ANIM_DEFAULTS in workflow/js/quick.js)." % (name, value, defaults[name]))

    if engine_stale():
        problems.append("The preview engine (workflow/engine) was built before the plugin's core last changed."
                        "\n    Run tools/engine/build.sh (needs Emscripten: brew install emscripten).")

    if problems:
        print("Text Animator Layout panel is out of step with the plugin:")
        for p in problems:
            print("  - " + p)
        return 1
    print("Panel in step with the plugin: %d controls, %d in the panel, %d left out on purpose, "
          "%d reset defaults match." % (len(plugin), len([n for n in plugin if n in panel]),
                                        len([n for n in plugin if n in NOT_IN_PANEL]), len(resets)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
