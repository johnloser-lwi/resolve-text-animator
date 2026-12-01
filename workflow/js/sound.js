// Sound for the panel's playback: the audio clips under the playing range,
// played from their media files at the right place, in step with the frames.
// Raw files: no Fairlight effects, clip volume or fades; a retimed clip plays
// at its speed (pitch kept). Any file
// the panel cannot play (an offline drive, a codec Chromium lacks) is left
// out and said so.
/* global App, $ */
const Sound = {
    els: new Map(),     // file -> <audio>
    timers: [],
    clips: [],

    enabled() { return $('sound').checked; },

    // Finds the clips under [lo, hi) and has their files ready to play.
    async prepare(lo, hi) {
        this.clips = [];
        if (!this.enabled()) return false;
        let clips = [];
        try { clips = await App.call('audioClips', { from: lo, to: hi }); } catch (e) { App.status(e.message, true); return false; }
        const missing = [];
        for (const c of clips) {
            let el = this.els.get(c.file);
            if (!el) {
                el = new Audio();
                el.preload = 'auto';
                el.src = 'file://' + c.file.split('/').map(encodeURIComponent).join('/');
                this.els.set(c.file, el);
            }
            const ok = await new Promise((res) => {
                if (el.readyState >= 3) return res(true);
                const done = (v) => { el.removeEventListener('canplay', yes); el.removeEventListener('error', no); clearTimeout(t); res(v); };
                const yes = () => done(true), no = () => done(false);
                el.addEventListener('canplay', yes);
                el.addEventListener('error', no);
                const t = setTimeout(() => done(el.readyState >= 2), 2500);
            });
            if (ok) this.clips.push(Object.assign({ el }, c));
            else missing.push(c.file.split('/').pop());
        }
        if (missing.length) App.status('No sound from ' + missing.join(', ') + ' (offline, or a format the panel cannot play)', true);
        return this.clips.length > 0;
    },

    // Plays the sound of timeline frame f onwards, starting now.
    start(f, fps) {
        this.stop();
        for (const c of this.clips) {
            const go = (from) => {
                const rate = c.rate || 1;
                c.el.playbackRate = rate;
                c.el.preservesPitch = true;
                c.el.currentTime = c.sourceTime + (from - c.start) / fps * rate;
                c.el.play().catch(() => {});
            };
            if (f >= c.start && f < c.end) go(f);
            else if (c.start > f) this.timers.push(setTimeout(() => go(c.start), (c.start - f) / fps * 1000));
            if (c.end > f) this.timers.push(setTimeout(() => c.el.pause(), (c.end - Math.max(f, c.start)) / fps * 1000 + (Math.max(0, c.start - f)) / fps * 1000));
        }
    },

    stop() {
        for (const t of this.timers) clearTimeout(t);
        this.timers = [];
        for (const c of this.clips) c.el.pause();
    },
};
