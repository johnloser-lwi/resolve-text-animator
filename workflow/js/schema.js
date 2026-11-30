// The Text Animator controls the panel shows, in the plugin's own tabs and
// groups (src/plugin.cpp kLayout). Labels, ranges and option lists are filled
// in at run time from a real node's inputs, so they always match the plugin
// that is installed; what is here is the structure and the panel's rules.
//
// Left out on purpose: the Detect and Presets tabs (they are for footage and
// for the plugin's own preset files), retired controls, storage, the tab rows,
// and push buttons (a script cannot press them).
//
// Loaded both by the main process (require) and by the window (<script>).
(function (root) {
    // kind: num | bool | choice | color | point | text | file | font | styles
    // showIf / enableIf: a function of the values (one layer's, or the first
    // selected layer's) deciding whether the control is shown / editable.
    const linked = (v) => !!v.linkOut;
    const bullets = (v) => !!v.textBullets;
    const PAGES = [
        {
            id: 'text', label: 'Text', groups: [
                {
                    id: 'textMain', label: 'Text', params: [
                        { name: 'textString', kind: 'text', lines: 3 },
                        { name: 'font', kind: 'font', label: 'Font' },
                        { name: 'textSize', kind: 'num' },
                        { name: 'textColor', kind: 'color', label: 'Color' },
                        { name: 'textTracking', kind: 'num' },
                        { name: 'textLineSpacing', kind: 'num' },
                        { name: 'textParagraphSpacing', kind: 'num' },
                    ],
                },
                {
                    id: 'textLayout', label: 'Layout', params: [
                        { name: 'textCenter', kind: 'point' },
                        { name: 'textAnchorH', kind: 'choice' },
                        { name: 'textAnchorV', kind: 'choice' },
                        { name: 'textJustify', kind: 'choice' },
                        { name: 'textWrap', kind: 'num' },
                    ],
                },
                {
                    // Bullet numbers here follow the plugin's Bullet menu
                    // (rta::BulletType): 12-20 are numbering styles, 21 custom
                    // text, 22 a picture.
                    id: 'textBulletGroup', label: 'Bullets', params: [
                        { name: 'textBullets', kind: 'bool' },
                        { name: 'textBulletType', kind: 'choice', enableIf: bullets },
                        { name: 'textBulletText', kind: 'text', lines: 1, showIf: (v) => v.textBulletType === 21, enableIf: bullets },
                        { name: 'textBulletImage', kind: 'file', showIf: (v) => v.textBulletType === 22, enableIf: bullets },
                        { name: 'textBulletStart', kind: 'num', showIf: (v) => v.textBulletType >= 12 && v.textBulletType <= 21, enableIf: bullets },
                        { name: 'textBulletSize', kind: 'num', enableIf: bullets },
                        { name: 'textBulletOwnColor', kind: 'bool', enableIf: bullets },
                        { name: 'textBulletColor', kind: 'color', label: 'Color', enableIf: (v) => bullets(v) && !!v.textBulletOwnColor },
                        { name: 'textBulletGap', kind: 'num', enableIf: bullets },
                        { name: 'textBulletIndent', kind: 'num', enableIf: bullets },
                        { name: 'textBulletOffset', kind: 'point', enableIf: bullets },
                        { name: 'textBulletSkipFirst', kind: 'bool', enableIf: bullets },
                    ],
                },
                {
                    id: 'textOutlineGroup', label: 'Outline', params: [
                        { name: 'textOutline', kind: 'bool' },
                        { name: 'textOutlineColor', kind: 'color', label: 'Color', enableIf: (v) => !!v.textOutline },
                        { name: 'textOutlineWidth', kind: 'num', enableIf: (v) => !!v.textOutline },
                    ],
                },
                {
                    id: 'textShadowGroup', label: 'Shadow', params: [
                        { name: 'textShadow', kind: 'bool' },
                        { name: 'textShadowColor', kind: 'color', label: 'Color', enableIf: (v) => !!v.textShadow },
                        { name: 'textShadowOffset', kind: 'point', enableIf: (v) => !!v.textShadow },
                        { name: 'textShadowSoftness', kind: 'num', enableIf: (v) => !!v.textShadow },
                    ],
                },
                {
                    id: 'textBackgroundGroup', label: 'Background', params: [
                        { name: 'textBackground', kind: 'bool' },
                        { name: 'textBackgroundColor', kind: 'color', label: 'Color', enableIf: (v) => !!v.textBackground },
                        { name: 'textBackgroundPadding', kind: 'num', enableIf: (v) => !!v.textBackground },
                        { name: 'textBackgroundRadius', kind: 'num', enableIf: (v) => !!v.textBackground },
                        { name: 'textBackgroundShape', kind: 'choice', enableIf: (v) => !!v.textBackground },
                    ],
                },
                {
                    id: 'textStyling', label: 'Character Styling', params: [
                        { name: 'textStyles', kind: 'styles', label: 'Characters' },
                    ],
                },
            ],
        },
        {
            id: 'in', label: 'Anim In', groups: [
                {
                    id: 'inSetup', label: 'Setup', params: [
                        { name: 'enableIn', kind: 'bool' },
                        { name: 'groupMode', kind: 'choice' },
                        { name: 'animation', kind: 'choice' },
                        // A title made before the plugin had Fade has no such
                        // input yet: def is what the plugin does without it.
                        { name: 'fadeIn', kind: 'bool', def: 1, label: 'Fade' },
                    ],
                },
                {
                    id: 'inTiming', label: 'Timing', params: [
                        { name: 'startTime', kind: 'num' },
                        { name: 'duration', kind: 'num' },
                        { name: 'stagger', kind: 'num' },
                        { name: 'staggerByLength', kind: 'bool' },
                    ],
                },
                {
                    id: 'inMotion', label: 'Motion', params: [
                        { name: 'distanceUnits', kind: 'choice' },
                        { name: 'slideDistance', kind: 'num' },
                        { name: 'slideAngle', kind: 'num' },
                        { name: 'startScale', kind: 'num' },
                        { name: 'startRotation', kind: 'num' },
                        { name: 'startBlur', kind: 'num' },
                    ],
                },
                { id: 'inEasing', label: 'Easing', params: [{ name: 'inCurve', kind: 'curve', stage: 'in' }] },
            ],
        },
        {
            id: 'out', label: 'Anim Out', groups: [
                {
                    id: 'outSetup', label: 'Setup', params: [
                        { name: 'enableOut', kind: 'bool' },
                        { name: 'linkOut', kind: 'bool' },
                        { name: 'mirrorOut', kind: 'bool', enableIf: linked },
                        { name: 'outGroupMode', kind: 'choice', enableIf: (v) => !linked(v) },
                        { name: 'outAnimation', kind: 'choice', enableIf: (v) => !linked(v) },
                        { name: 'outFade', kind: 'bool', def: 1, label: 'Out Fade', enableIf: (v) => !linked(v) },
                    ],
                },
                {
                    id: 'outTiming', label: 'Timing', params: [
                        { name: 'outOffset', kind: 'num' },
                        { name: 'clipLengthOverride', kind: 'num' },
                        { name: 'outDuration', kind: 'num', enableIf: (v) => !linked(v) },
                        { name: 'outStagger', kind: 'num', enableIf: (v) => !linked(v) },
                    ],
                },
                {
                    id: 'outMotion', label: 'Motion', params: [
                        { name: 'outSlideDistance', kind: 'num', enableIf: (v) => !linked(v) },
                        { name: 'outSlideAngle', kind: 'num', enableIf: (v) => !linked(v) },
                        { name: 'outStartScale', kind: 'num', enableIf: (v) => !linked(v) },
                        { name: 'outStartRotation', kind: 'num', enableIf: (v) => !linked(v) },
                        { name: 'outStartBlur', kind: 'num', enableIf: (v) => !linked(v) },
                    ],
                },
                { id: 'outEasingGroup', label: 'Easing', params: [{ name: 'outCurve', kind: 'curve', stage: 'out' }] },
            ],
        },
        {
            id: 'order', label: 'Order', groups: [
                {
                    id: 'orderMain', label: 'Order', params: [
                        { name: 'order', kind: 'choice' },
                        { name: 'lineOrder', kind: 'choice' },
                        { name: 'randomSeed', kind: 'num' },
                        { name: 'manualOrder', kind: 'text', lines: 1 },
                    ],
                },
                { id: 'orderLinks', label: 'Links', params: [{ name: 'linkGroups', kind: 'text', lines: 1 }] },
                { id: 'orderSequence', label: 'Sequence', params: [{ name: 'sequence', kind: 'text', lines: 1 }] },
                {
                    id: 'orderRange', label: 'Reveal Range', params: [
                        { name: 'revealStart', kind: 'num' },
                        { name: 'singleElement', kind: 'bool' },
                        { name: 'revealEnd', kind: 'num', showIf: (v) => !v.singleElement },
                        { name: 'isolate', kind: 'bool' },
                    ],
                },
                {
                    id: 'orderOut', label: 'Out Order', params: [
                        { name: 'outOrder', kind: 'choice', enableIf: (v) => !linked(v) },
                        { name: 'outLineOrder', kind: 'choice', enableIf: (v) => !linked(v) },
                        { name: 'outRandomSeed', kind: 'num', enableIf: (v) => !linked(v) },
                    ],
                },
            ],
        },
        {
            id: 'more', label: 'More', groups: [
                {
                    id: 'spacingTracking', label: 'Tracking', params: [
                        { name: 'tracking', kind: 'num' },
                        { name: 'trackAnchor', kind: 'choice' },
                    ],
                },
                {
                    id: 'spacingLines', label: 'Line Spacing', params: [
                        { name: 'lineSpacing', kind: 'num' },
                        { name: 'lineAnchor', kind: 'choice' },
                    ],
                },
                {
                    id: 'renderBlur', label: 'Motion Blur', params: [
                        { name: 'motionBlur', kind: 'bool' },
                        { name: 'shutterAngle', kind: 'num', enableIf: (v) => !!v.motionBlur },
                        { name: 'blurSamples', kind: 'num', enableIf: (v) => !!v.motionBlur },
                        { name: 'adaptiveSamples', kind: 'bool', enableIf: (v) => !!v.motionBlur },
                        { name: 'pixelsPerSample', kind: 'num', enableIf: (v) => !!v.motionBlur },
                    ],
                },
            ],
        },
    ];

    // Every Fusion input the panel reads and writes, per control. Colours are
    // four inputs; the font is the two menus (written by name, see ta.js).
    function inputsOf(p) {
        if (p.kind === 'color') return ['Red', 'Green', 'Blue', 'Alpha'].map((c) => p.name + c);
        if (p.kind === 'font') return ['textFont', 'textStyle'];
        if (p.kind === 'curve') return (p.stage === 'out' ? ['outEasing', 'outSpringBounce'] : ['easing', 'springBounce']).concat(['easeX1', 'easeY1', 'easeX2', 'easeY2']);
        return [p.name];
    }

    const PARAMS = [];
    for (const page of PAGES) for (const g of page.groups) for (const p of g.params) PARAMS.push(p);
    const INPUTS = [...new Set(PARAMS.flatMap(inputsOf))];
    // Inputs that a copy of a layer carries but the inspector does not show.
    const EXTRA = ['textEnable', 'textBlend'];

    const api = { PAGES, PARAMS, INPUTS: INPUTS.concat(EXTRA), inputsOf, TA_ID: 'ofx.com.johnlwi.TextAnimator', TITLE_NAME: 'Text Animator Title' };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.TA_SCHEMA = api;
})(this);
