// Every slider in the window: hold Cmd (Ctrl on Windows) to drag it slowly, as
// in Resolve. The browser's own drag has one speed, so the drag is done here:
// a press on the track jumps there, one on the handle (or with Cmd held) does
// not, and the handle then follows the pointer, at a tenth of the speed while
// Cmd is down (pressed before or during the drag).
const Sliders = {
    SLOW: 0.1,
    THUMB: 16,      // the handle's width, as the system draws it

    init() {
        const mac = /^Mac/.test(navigator.platform);
        this.slow = (e) => (mac ? e.metaKey : e.ctrlKey);
        // (The press itself goes on to the slider's own listeners.)
        window.addEventListener('mousedown', (e) => { if (e.button === 0 && this.is(e.target)) e.preventDefault(); }, true);
        window.addEventListener('pointerdown', (e) => { if (e.button === 0 && e.isPrimary && this.is(e.target)) this.start(e.target, e); }, true);
    },

    is: (el) => el instanceof HTMLInputElement && el.type === 'range' && !el.disabled,

    start(el, e) {
        const lo = +el.min, hi = +el.max, from = el.value;
        const box = el.getBoundingClientRect();
        const room = Math.max(1, box.width - this.THUMB);
        const per = (hi - lo) / room;
        const clamp = (v) => Math.max(lo, Math.min(hi, v));
        const handle = box.left + this.THUMB / 2 + (+el.value - lo) / per;
        let at = +el.value, x = e.clientX, moved = false;
        const set = () => {
            const was = el.value;
            el.value = clamp(at);
            if (el.value === was) return;
            moved = true;
            el.dispatchEvent(new Event('input', { bubbles: true }));
        };
        const move = (m) => {
            const slow = this.slow(m);
            at += (m.clientX - x) * per * (slow ? this.SLOW : 1);
            // Past an end, coming back slowly starts from the end.
            if (slow) at = clamp(at);
            x = m.clientX;
            set();
        };
        const end = () => {
            el.removeEventListener('pointermove', move);
            el.removeEventListener('pointerup', end);
            el.removeEventListener('pointercancel', end);
            el.removeEventListener('lostpointercapture', end);
            // As the browser does it: only when it was moved.
            if (moved) el.dispatchEvent(new Event('change', { bubbles: true }));
        };
        el.focus({ preventScroll: true });
        el.setPointerCapture(e.pointerId);
        el.addEventListener('pointermove', move);
        el.addEventListener('pointerup', end);
        el.addEventListener('pointercancel', end);
        el.addEventListener('lostpointercapture', end);
        // After the slider's own pointerdown listeners.
        if (!this.slow(e) && Math.abs(e.clientX - handle) > this.THUMB / 2 + 1) {
            at = lo + (e.clientX - box.left - this.THUMB / 2) * per;
            setTimeout(set);
        }
    },
};
Sliders.init();
