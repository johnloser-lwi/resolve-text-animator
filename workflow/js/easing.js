// The plugin's easing curves (src/animator.cpp applyEasing), in JS, so the
// curve editor draws exactly what the render does. Keep the two in step;
// tools/easingdump.cpp prints the C++ side for a comparison.
(function (root) {
    const LINEAR = 0, SMOOTH = 1, CUBIC_OUT = 2, BACK_OUT = 3, CUSTOM = 4, SPRING = 5;
    const f32 = Math.fround;

    function bezierAt(t, p1, p2) {
        const u = 1 - t;
        return 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t;
    }
    function bezierSlope(t, p1, p2) {
        const u = 1 - t;
        return 3 * u * u * p1 + 6 * u * t * (p2 - p1) + 3 * t * t * (1 - p2);
    }
    // x(s) = t for the curve parameter s: Newton, then bisection as the net.
    function solveBezierParam(t, x1, x2) {
        let s = t;
        for (let i = 0; i < 8; i++) {
            const err = bezierAt(s, x1, x2) - t;
            if (Math.abs(err) < 1e-6) return s;
            const d = bezierSlope(s, x1, x2);
            if (Math.abs(d) < 1e-6) break;
            s -= err / d;
        }
        let lo = 0, hi = 1;
        s = t;
        for (let i = 0; i < 32; i++) {
            const x = bezierAt(s, x1, x2);
            if (Math.abs(x - t) < 1e-6) break;
            if (x < t) lo = s; else hi = s;
            s = 0.5 * (lo + hi);
        }
        return s;
    }

    function springRaw(t, z, w) {
        const wd = w * Math.sqrt(1 - z * z);
        return 1 - Math.exp(-z * w * t) * (Math.cos(wd * t) + z * w / wd * Math.sin(wd * t));
    }
    function springAt(t, bounce) {
        const b = Math.min(0.95, Math.max(0, bounce));
        let z = 0.999;
        if (b > 1e-4) {
            const l = Math.log(b);
            z = Math.min(0.999, -l / Math.sqrt(Math.PI * Math.PI + l * l));
        }
        const w = Math.log(500) / z;
        const end = springRaw(1, z, w);
        return springRaw(t, z, w) + (1 - end) * t * t * t;
    }

    // t: 0..1 progress; type: the Easing menu's index; b: { x1, y1, x2, y2, bounce }
    function ease(t, type, b) {
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        switch (type) {
            case LINEAR: return t;
            case SMOOTH: return t * t * (3 - 2 * t);
            case CUBIC_OUT: { const u = 1 - t; return 1 - u * u * u; }
            case BACK_OUT: { const c1 = 1.70158, c3 = c1 + 1, u = t - 1; return 1 + c3 * u * u * u + c1 * u * u; }
            case CUSTOM: {
                const x1 = Math.min(1, Math.max(0, b.x1)), x2 = Math.min(1, Math.max(0, b.x2));
                return bezierAt(solveBezierParam(t, x1, x2), b.y1, b.y2);
            }
            case SPRING: return springAt(t, b.bounce ?? 0.25);
        }
        return t;
    }

    // The exit runs the curve backwards (ease(1 - raw)); seen as "how far it
    // has left", that is 1 - ease(1 - t).
    function curveFor(stage) {
        return stage === 'out' ? (t, type, b) => 1 - ease(1 - t, type, b) : ease;
    }

    // Where a spring with this bounce first overshoots: [t, value].
    function springPeak(bounce) {
        let best = [0, 0];
        for (let i = 0; i <= 400; i++) {
            const t = i / 400, v = springAt(t, bounce);
            if (v > best[1]) best = [t, v];
        }
        return best;
    }

    const api = { ease, curveFor, springAt, springPeak, bezierAt, LINEAR, SMOOTH, CUBIC_OUT, BACK_OUT, CUSTOM, SPRING, f32 };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.TA_EASING = api;
})(this);
