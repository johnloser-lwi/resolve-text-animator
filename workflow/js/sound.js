// Sound for the panel's playback: the audio clips under the playing range,
// played from their media files at the right place, in step with the frames.
// Raw files: no Fairlight effects, clip volume or fades, only the panel's own
// gain; a retimed clip plays
// at its speed (pitch kept). Any file
// the panel cannot play (an offline drive, a codec Chromium lacks) is left
// out and said so.
/* global App, $ */
const Sound = {
    els: new Map(),     // file -> <audio>
    timers: [],
    clips: [],

    enabled() { return $('sound').checked; },

    // --- gain ---------------------------------------------------------------
    // The panel's own volume, in dB, kept per timeline (a quiet recording on
    // one must not make the next one loud). Above 0 a limiter follows it, so a
    // loud moment is held back rather than distorted.
    gain: 0,
    ctx: null,

    initGain() {
        const el = $('gain');
        el.oninput = () => this.setGain(Number(el.value), true);
        el.ondblclick = () => this.setGain(0, true);
        App.on('layers', () => this.loadGain());
        this.loadGain();
    },

    loadGain() {
        const uid = App.info ? App.info.uid : null;
        if (!uid || uid === this.gainOf) return;
        this.gainOf = uid;
        let v = 0;
        try { v = Number(localStorage.getItem('ta.gain.' + uid)) || 0; } catch { /* 0 dB */ }
        this.setGain(v);
    },

    setGain(db, keep) {
        this.gain = Math.max(-12, Math.min(30, Math.round(db) || 0));
        $('gain').value = this.gain;
        $('gainDb').textContent = (this.gain > 0 ? '+' : '') + this.gain + ' dB';
        if (keep && this.gainOf) { try { localStorage.setItem('ta.gain.' + this.gainOf, String(this.gain)); } catch { /* this session */ } }
        this.applyGain();
    },

    // Media elements go up to their own volume only, so the gain is Web Audio's.
    wire(el) {
        if (!this.ctx) {
            this.ctx = new AudioContext();
            this.amp = this.ctx.createGain();
            this.limit = this.ctx.createDynamicsCompressor();
            Object.entries({ threshold: -3, knee: 0, ratio: 20, attack: 0.002, release: 0.15 }).forEach(([k, v]) => { this.limit[k].value = v; });
            this.limit.connect(this.ctx.destination);
        }
        this.ctx.createMediaElementSource(el).connect(this.amp);
        this.applyGain();
    },

    applyGain() {
        if (!this.ctx) return;
        // (The limiter adds 1.71 dB of its own: Web Audio's make-up gain.)
        this.amp.gain.value = Math.pow(10, (this.gain - (this.gain > 0 ? 1.71 : 0)) / 20);
        const to = this.gain > 0 ? this.limit : this.ctx.destination;
        if (to === this.ampTo) return;
        this.amp.disconnect();
        this.amp.connect(to);
        this.ampTo = to;
    },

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
                this.wire(el);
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
        if (this.ctx && this.ctx.state === 'suspended') { try { await this.ctx.resume(); } catch { /* it starts with the first sound */ } }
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
