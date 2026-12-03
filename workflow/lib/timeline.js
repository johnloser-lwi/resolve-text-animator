// The timeline side: which clips hold Text Animator nodes, where they sit,
// rendering frames, and placing new titles.
const { nativeImage } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runLua } = require('./fusion');
const ta = require('./ta');
const layoutgroup = require('./layoutgroup');
const schema = require('../js/schema');
const { log } = require('./log');

function listOf(x) {
    if (!x) return [];
    if (Array.isArray(x)) return x;
    if (typeof x === 'object') return Object.keys(x).map((k) => x[k]);
    return [];
}

function parseFps(s) {
    const n = parseFloat(String(s));
    return Number.isFinite(n) && n > 0 ? n : 24;
}

// Timecode <-> timeline frame. Drop-frame timecode (29.97 and 59.94 with
// drop frame on; Resolve writes it with ';' before the frames) skips frame
// numbers 0 and 1 (0-3 at 59.94) at the start of every minute but each tenth:
// counted without that, 01:00:00;00 would be frame 108000, not 107892, and an
// hour in the panel would sit four seconds from Resolve.
function dropOf(fps, drop) {
    return drop && Math.abs(fps - Math.round(fps)) > 0.001 ? Math.round(Math.round(fps) / 15) : 0;
}
function tcToFrame(tc, fps, drop) {
    const m = /^(\d+)[:;](\d+)[:;](\d+)([:;])(\d+)$/.exec(String(tc || '').trim());
    if (!m) return null;
    const r = Math.round(fps);
    const d = dropOf(fps, drop ?? m[4] === ';');
    const mins = +m[1] * 60 + +m[2];
    return ((+m[1] * 60 + +m[2]) * 60 + +m[3]) * r + +m[5] - d * (mins - Math.floor(mins / 10));
}
function frameToTc(f, fps, drop) {
    const r = Math.round(fps);
    const d = dropOf(fps, drop);
    if (d) {
        const per10 = r * 600 - d * 9, perMin = r * 60 - d;
        const tens = Math.floor(f / per10), rem = f % per10;
        f += d * 9 * tens + (rem > d ? d * Math.floor((rem - d) / perMin) : 0);
    }
    const fr = f % r, s = Math.floor(f / r) % 60, mi = Math.floor(f / (r * 60)) % 60, h = Math.floor(f / (r * 3600));
    const p = (x) => String(x).padStart(2, '0');
    return p(h) + ':' + p(mi) + ':' + p(s) + (d ? ';' : ':') + p(fr);
}

class Timeline {
    constructor(getResolve) {
        this.getResolve = getResolve;
        this.items = new Map();   // uid -> TimelineItem
        this.tools = new Map();   // uid -> [{ name }] Text Animator nodes in comp 1
        this.described = null;
    }

    async ctx() {
        const resolve = await this.getResolve();
        const pm = await resolve.GetProjectManager();
        const project = pm && await pm.GetCurrentProject();
        const tl = project && await project.GetCurrentTimeline();
        if (!tl) throw new Error('No timeline is open in Resolve.');
        return { resolve, project, tl };
    }

    // Resolve 21.2.1 or later. From there a script trims any clip to any
    // length (SetStart, SetEnd), the offset calls answer only for media, and
    // ExportFrame counts a title's frames from where the clip starts.
    async trimsFreely() {
        if (this.freeTrims === undefined) {
            const v = listOf(await (await this.getResolve()).GetVersion()).map(Number);
            const [a, b, c] = [v[0] || 0, v[1] || 0, v[2] || 0];
            this.freeTrims = a > 21 || (a === 21 && (b > 2 || (b === 2 && c >= 1)));
        }
        return this.freeTrims;
    }

    // The frame of its source or comp a clip starts on: how much of its head
    // is trimmed off. A title's or Fusion comp's is its comp's first frame
    // (the offset calls do not answer for those from 21.2.1).
    async leftOffset(it) {
        if ((await this.trimsFreely()) && !(await it.GetMediaPoolItem()) && Number(await it.GetFusionCompCount()) > 0) {
            return Number(await runLua(await it.GetFusionCompByIndex(1), 'return comp:GetAttrs().COMPN_GlobalStart'));
        }
        return Number(await it.GetLeftOffset());
    }

    // The frame number ExportFrame takes for timeline frame f of a clip.
    async exportOffset(it, start, f) {
        return f - start + ((await this.trimsFreely()) ? 0 : Number(await it.GetLeftOffset()));
    }

    // The timeline's frame rate and whether its timecode drops frames.
    async rate(tl) {
        if (!tl) ({ tl } = await this.ctx());
        const fps = parseFps(await tl.GetSetting('timelineFrameRate'));
        return { fps, drop: String(await tl.GetSetting('timelineDropFrameTimecode')) === '1' };
    }

    async info() {
        const { project, tl } = await this.ctx();
        const fps = parseFps(await tl.GetSetting('timelineFrameRate') || await project.GetSetting('timelineFrameRate'));
        const start = Number(await tl.GetStartFrame());
        const playhead = await this.headFrame(tl, fps);
        return {
            name: await tl.GetName(),
            uid: await tl.GetUniqueId(),
            fps,
            drop: (await this.rate(tl)).drop,
            start,
            end: Number(await tl.GetEndFrame()),
            width: Number(await tl.GetSetting('timelineResolutionWidth')) || 1920,
            height: Number(await tl.GetSetting('timelineResolutionHeight')) || 1080,
            playhead: playhead ?? start,
            tracks: Number(await tl.GetTrackCount('video')),
        };
    }

    // The Text Animator nodes in a clip's first comp, cached per clip.
    async toolsOf(item, uid, fresh) {
        if (!fresh && this.tools.has(uid)) return this.tools.get(uid);
        let tools = [];
        try {
            if (Number(await item.GetFusionCompCount()) > 0) {
                const comp = await item.GetFusionCompByIndex(1);
                if (comp) tools = await ta.listTools(comp);
            }
        } catch (e) {
            log('toolsOf failed', uid, String(e && e.message || e));
        }
        this.tools.set(uid, tools);
        return tools;
    }

    async describeItem(item, uid) {
        const [type, track] = listOf(await item.GetTrackTypeAndIndex());
        return {
            uid,
            name: await item.GetName(),
            track: Number(track),
            trackType: type,
            start: Number(await item.GetStart()),
            end: Number(await item.GetEnd()),
            leftOffset: await this.leftOffset(item),
        };
    }

    // Layers: one per Text Animator node in each clip.
    //   mode 'selection': the clips selected in the timeline
    //   mode 'playhead': every clip under the frame given
    //   mode 'uids': the clips with these ids (a refresh)
    async layers(mode, arg) {
        // A refresh that holds layers of Fusion layouts ("<clip>#<node>").
        const pre = [];
        if (mode === 'uids' && (arg || []).some((u) => String(u).includes('#'))) {
            const page = await this.page();
            const byClip = new Map();
            for (const u of arg.filter((x) => String(x).includes('#'))) {
                const [c, tool] = String(u).split('#');
                if (!byClip.has(c)) byClip.set(c, new Set());
                byClip.get(c).add(tool);
            }
            for (const [clipUid, tools] of byClip) {
                if (page === 'fusion') {
                    // The layouts those layers are in, read again (new layers and all).
                    const all = await this.fusionLayout(clipUid, '*');
                    const keep = all.groups.filter((g) => all.layers.some((l) => l.group === g && tools.has(l.tool)));
                    pre.push(...(keep.length ? (await this.fusionLayout(clipUid, keep)).layers : all.layers));
                } else {
                    try { pre.push(...(await this.editLayoutLayers(clipUid))); } catch { /* the clip went */ }
                }
            }
            arg = arg.filter((u) => !String(u).includes('#'));
            if (page === 'fusion' || !arg.length) return pre;
        }
        const { tl } = await this.ctx();
        let items = [];
        let titlesOnly = false;
        if (mode === 'selection') {
            // Several clips selected: Text Animator titles only. Layouts,
            // footage, other Fusion comps, audio and subtitles are left out
            // (one clip on its own may be a layout).
            // (Selected transitions come too, from 21.2.1.)
            const withTransitions = await this.trimsFreely();
            for (const it of listOf(await tl.GetSelectedClips())) {
                const [type] = listOf(await it.GetTrackTypeAndIndex());
                if (type === 'video' && !(withTransitions && (await it.GetType()) === 'transition')) items.push(it);
            }
            titlesOnly = items.length > 1;
        } else {
            const n = Number(await tl.GetTrackCount('video'));
            for (let t = 1; t <= n; t++) {
                for (const it of listOf(await tl.GetItemListInTrack('video', t))) {
                    if (mode === 'playhead') {
                        const s = Number(await it.GetStart()), e = Number(await it.GetEnd());
                        if (arg >= s && arg < e) items.push(it);
                    } else if (mode === 'uids') {
                        if (arg.includes(await it.GetUniqueId())) items.push(it);
                    }
                }
            }
        }
        const out = [];
        for (const it of items) {
            const uid = await it.GetUniqueId();
            this.items.set(uid, it);
            const tools = await this.toolsOf(it, uid, mode !== 'uids');
            if (!tools.length) continue;
            // A title's node sits in its title macro; a layout's in a layout
            // group, a hand-made comp's at the top.
            if (titlesOnly && !tools.every((t) => t.group && !String(t.group).startsWith(layoutgroup.PREFIX))) continue;
            const d = await this.describeItem(it, uid);
            if (d.trackType && d.trackType !== 'video') continue;
            // A Fusion layout's clip: its layers, the Fusion page's way.
            if (tools.some((t) => t.group && String(t.group).startsWith(layoutgroup.PREFIX))) {
                out.push(...(await this.editLayoutLayers(uid, d)));
                continue;
            }
            for (const t of tools) {
                const comp = await it.GetFusionCompByIndex(1);
                const values = await ta.read(comp, t.name);
                out.push(Object.assign({}, d, { key: uid + '#' + t.name, tool: t.name, values }));
            }
        }
        out.push(...pre);
        out.sort((a, b) => b.track - a.track || a.start - b.start);
        return out;
    }

    // A layout clip's layers for the Edit page: every layout in it, each
    // layer on a row of its own within the clip's track (track: the clip's
    // track x 100, plus its place across the clip's layouts), labelled
    // V<clip track>·L<n> (App.trackLabel).
    async editLayoutLayers(clipUid, d) {
        if (!d) d = await this.describeItem(await this.item(clipUid), clipUid);
        const r = await this.fusionLayout(clipUid, '*');
        const t0 = d.track * 100;
        return r.layers.map((l) => Object.assign(l, { clipTrack: d.track, base: t0 + l.base, track: t0 + l.track }));
    }

    // The selected clips' ids, for following Resolve's selection cheaply.
    async selectionIds() {
        const { tl } = await this.ctx();
        const ids = [];
        for (const it of listOf(await tl.GetSelectedClips())) ids.push(await it.GetUniqueId());
        return ids.sort();
    }

    async item(uid) {
        // A layer of a Fusion layout is "<clip uid>#<node>": its clip.
        uid = String(uid).split('#')[0];
        let it = this.items.get(uid);
        if (it) return it;
        await this.layers('uids', [uid]);
        it = this.items.get(uid);
        if (!it) throw new Error('That clip is no longer on the timeline.');
        return it;
    }

    async comp(uid) {
        const it = await this.item(uid);
        const comp = await it.GetFusionCompByIndex(1);
        if (!comp) throw new Error('The clip has no Fusion comp.');
        return comp;
    }

    async describe(uid, tool) {
        if (this.described) return this.described;
        this.described = await ta.describe(await this.comp(uid), tool);
        return this.described;
    }

    async write(key, values, undo, label) {
        const [uid, tool] = key.split('#');
        return ta.write(await this.comp(uid), tool, values, undo, label);
    }

    async counter(key, keys, settings) {
        const [uid, tool] = key.split('#');
        return ta.counter(await this.comp(uid), tool, keys, settings);
    }

    async uncounter(key, text) {
        const [uid, tool] = key.split('#');
        return ta.uncounter(await this.comp(uid), tool, text);
    }

    async read(key) {
        const [uid, tool] = key.split('#');
        return ta.read(await this.comp(uid), tool);
    }

    async options(key, input) {
        const [uid, tool] = key.split('#');
        return ta.options(await this.comp(uid), tool, input);
    }

    // A frame of the whole timeline (base64), at timeline frame f.
    async frame(f, maxDimension, format) {
        const { tl } = await this.ctx();
        const start = Number(await tl.GetStartFrame()), end = Number(await tl.GetEndFrame());
        // Past the last clip there is nothing to render; show the last frame.
        f = Math.max(start, Math.min(end - 1, f));
        const r = await tl.ExportFrame(f - start, {
            outputType: 'encodedString', encodedImageFormat: format || 'jpg', maxDimension: maxDimension || 960, quality: 88,
        });
        if (!r || !r.success) throw new Error('Resolve could not render the frame: ' + (r && r.error || 'no answer'));
        return { data: r.data, width: r.width, height: r.height, format: format || 'jpg' };
    }

    // Where a clip draws anything at frame f, from a render of that clip alone,
    // as fractions of the frame (x right, y down). Null when nothing shows.
    async bounds(uid, f, size) {
        const it = await this.item(uid);
        const s = Number(await it.GetStart()), e = Number(await it.GetEnd());
        if (f < s || f >= e) return null;
        const off = await this.exportOffset(it, s, f);
        const r = await it.ExportFrame(off, { outputType: 'encodedString', encodedImageFormat: 'png', maxDimension: size || 480 });
        if (!r || !r.success) return null;
        const img = nativeImage.createFromBuffer(Buffer.from(r.data, 'base64'));
        const { width: w, height: h } = img.getSize();
        const px = img.toBitmap();
        let x1 = w, y1 = h, x2 = -1, y2 = -1;
        for (let y = 0; y < h; y++) {
            const row = y * w * 4;
            for (let x = 0; x < w; x++) {
                const i = row + x * 4;
                if (px[i] > 10 || px[i + 1] > 10 || px[i + 2] > 10) {
                    if (x < x1) x1 = x;
                    if (x > x2) x2 = x;
                    if (y < y1) y1 = y;
                    if (y > y2) y2 = y;
                }
            }
        }
        if (x2 < 0) return null;
        return { x1: x1 / w, y1: y1 / h, x2: (x2 + 1) / w, y2: (y2 + 1) / h };
    }

    // Frames of several clips, each rendered alone and laid over the others
    // (lighten), on black: a layout's preview without the footage under it.
    // Returns JPEG data URLs, one per timeline frame asked for.
    // `size` is the long side, so a vertical (9:16) timeline comes out as
    // sharp as a landscape one.
    async composite(uids, frames, size) {
        const { tl } = await this.ctx();
        const tw = Number(await tl.GetSetting('timelineResolutionWidth') || 1920), th = Number(await tl.GetSetting('timelineResolutionHeight') || 1080);
        const L = size || 400;
        const W = tw >= th ? L : Math.round(L * tw / th);
        const H = tw >= th ? Math.round(L * th / tw) : L;
        const clips = [];
        for (const u of uids) {
            const it = await this.item(u);
            const s = Number(await it.GetStart());
            clips.push({ it, s, e: Number(await it.GetEnd()), lo: await this.exportOffset(it, s, s) });
        }
        const out = [];
        for (const f of frames) {
            const acc = Buffer.alloc(W * H * 4);
            for (let i = 3; i < acc.length; i += 4) acc[i] = 255;
            for (const c of clips) {
                if (f < c.s || f >= c.e) continue;
                const r = await c.it.ExportFrame(f - c.s + c.lo, { outputType: 'encodedString', encodedImageFormat: 'png', maxDimension: L });
                if (!r || !r.success) continue;
                let img = nativeImage.createFromBuffer(Buffer.from(r.data, 'base64'));
                const sz = img.getSize();
                if (sz.width !== W || sz.height !== H) img = img.resize({ width: W, height: H, quality: 'good' });
                const px = img.toBitmap();
                for (let i = 0; i < acc.length; i++) if (px[i] > acc[i]) acc[i] = px[i];
            }
            out.push('data:image/jpeg;base64,' + nativeImage.createFromBitmap(acc, { width: W, height: H }).toJPEG(82).toString('base64'));
        }
        return out;
    }

    // A layout reference: the frame at `f` without any Text Animator title --
    // the footage and other clips under the titles, each rendered alone and
    // laid over each other (lighten). Null when there is nothing but titles.
    async reference(f, size) {
        const { tl } = await this.ctx();
        const start = Number(await tl.GetStartFrame()), end = Number(await tl.GetEndFrame());
        f = Math.max(start, Math.min(end - 1, Math.round(f)));
        const uids = [];
        const n = Number(await tl.GetTrackCount('video'));
        for (let t = 1; t <= n; t++) {
            if (!(await tl.GetIsTrackEnabled('video', t))) continue;
            for (const it of listOf(await tl.GetItemListInTrack('video', t))) {
                const s = Number(await it.GetStart()), e = Number(await it.GetEnd());
                if (f < s || f >= e) continue;
                const uid = await it.GetUniqueId();
                this.items.set(uid, it);
                if ((await this.toolsOf(it, uid, false)).length) continue;   // a title of ours
                uids.push(uid);
            }
        }
        if (!uids.length) return { frame: f, data: null };
        const [data] = await this.composite(uids, [f], size || 1280);
        return { frame: f, data };
    }

    // The audio clips under [from, to): their media files and where in them
    // each clip starts, so the panel can play the sound alongside its frames.
    // Raw files only: no Fairlight effects or clip volume. A clip's place in
    // its file is its source frame over the file's rate (GetSourceStartTime
    // counts from the file's start timecode, hours into a camera file), and a
    // sped-up or slowed clip plays at its speed: source span over timeline span.
    async audioClips(from, to) {
        const { tl } = await this.ctx();
        const { fps } = await this.rate(tl);
        const out = [];
        const n = Number(await tl.GetTrackCount('audio'));
        for (let t = 1; t <= n; t++) {
            if (!(await tl.GetIsTrackEnabled('audio', t))) continue;
            for (const it of listOf(await tl.GetItemListInTrack('audio', t))) {
                const s = Number(await it.GetStart()), e = Number(await it.GetEnd());
                if (e <= from || s >= to) continue;
                const mpi = await it.GetMediaPoolItem();
                if (!mpi) continue;
                const file = await mpi.GetClipProperty('File Path');
                if (!file) continue;
                const mfps = parseFps(await mpi.GetClipProperty('FPS')) || fps;
                const sf = await it.GetSourceStartFrame(), ef = await it.GetSourceEndFrame();
                let sourceTime, rate = 1;
                if (sf != null && ef != null && Number.isFinite(Number(sf))) {
                    sourceTime = Number(sf) / mfps;
                    if (e > s) rate = ((Number(ef) - Number(sf)) / mfps) / ((e - s) / fps);
                } else {
                    sourceTime = Number(await it.GetSourceStartTime()) || 0;
                }
                if (!(rate > 0.0625)) continue;     // a freeze frame: no sound
                out.push({ track: t, file, start: s, end: e, sourceTime, rate: Math.min(16, rate) });
            }
        }
        return out;
    }

    // Where the timeline has something besides our titles: [[start, end), ...]
    // of every enabled video clip that is not a Text Animator title. The
    // reference only stands in where there is none.
    async footageSpans() {
        const { tl } = await this.ctx();
        const spans = [];
        const n = Number(await tl.GetTrackCount('video'));
        for (let t = 1; t <= n; t++) {
            if (!(await tl.GetIsTrackEnabled('video', t))) continue;
            for (const it of listOf(await tl.GetItemListInTrack('video', t))) {
                const uid = await it.GetUniqueId();
                this.items.set(uid, it);
                if ((await this.toolsOf(it, uid, false)).length) continue;
                spans.push([Number(await it.GetStart()), Number(await it.GetEnd())]);
            }
        }
        return spans;
    }

    // ignoreUid: one clip's uid, or a Set of them, that does not count.
    async trackFree(tl, track, start, end, ignoreUid) {
        for (const it of listOf(await tl.GetItemListInTrack('video', track))) {
            if (ignoreUid) {
                const id = await it.GetUniqueId();
                if (ignoreUid instanceof Set ? ignoreUid.has(id) : id === ignoreUid) continue;
            }
            const s = Number(await it.GetStart()), e = Number(await it.GetEnd());
            if (s < end && e > start) return false;
        }
        return true;
    }

    // The lowest track from `from` up that is free over [start, end); adds a
    // track when none is.
    async freeTrack(tl, from, start, end, ignoreUid) {
        const n = Number(await tl.GetTrackCount('video'));
        for (let t = Math.max(1, from); t <= n; t++) if (await this.trackFree(tl, t, start, end, ignoreUid)) return t;
        // (A track further up than the next: the ones between are made too.)
        const top = Math.max(n + 1, from);
        for (let t = n; t < top; t++) await tl.AddTrack('video');
        return top;
    }

    // A new Text Animator Title over [start, start + length), on the lowest
    // free track from `fromTrack` up.
    async addTitle(start, length, fromTrack) {
        const { tl } = await this.ctx();
        const track = await this.freeTrack(tl, fromTrack || 2, start, start + length);
        const uid = await this.insertTitle(length);
        await this.place(uid, track, start);
        return uid;
    }

    // A new Text Animator Title `length` frames long, past the end of the
    // timeline: inserted by In/Out marks (so nothing ripples); the user's marks
    // and playhead are put back. Returns its uid.
    async insertTitle(length) { return this.insertGenerator(length, 'title'); }

    // kind 'title': a Text Animator Title; 'comp': an empty Fusion
    // Composition (for a layout).
    async insertGenerator(length, kind) {
        const { tl } = await this.ctx();
        const tlStart = Number(await tl.GetStartFrame());
        const tcBefore = await tl.GetCurrentTimecode();
        const marks = await tl.GetMarkInOut();
        const end = Number(await tl.GetEndFrame());
        let item = null;
        try {
            await tl.SetMarkInOut(end - tlStart, end - tlStart + length - 1, 'all');
            item = await this.withLongTitles(() => (kind === 'comp' ? tl.InsertFusionCompositionIntoTimeline() : tl.InsertFusionTitleIntoTimeline(schema.TITLE_NAME)));
        } finally {
            await tl.ClearMarkInOut('all');
            const mv = marks && marks.video, ma = marks && marks.audio;
            if (mv && mv.in !== undefined && mv.out !== undefined) await tl.SetMarkInOut(mv.in, mv.out, 'video');
            if (ma && ma.in !== undefined && ma.out !== undefined) await tl.SetMarkInOut(ma.in, ma.out, 'audio');
            if (tcBefore) await tl.SetCurrentTimecode(tcBefore);
        }
        if (!item) throw new Error(kind === 'comp' ? 'Resolve would not insert a Fusion Composition.' : 'Resolve would not insert a "' + schema.TITLE_NAME + '". Is the title installed in Fusion Titles?');
        const uid = await item.GetUniqueId();
        this.items.set(uid, item);
        this.tools.delete(uid);
        return uid;
    }

    // Runs fn (an insert) with Resolve's Standard Generator Duration set to an
    // hour, then puts the user's preferences back. A title's nominal source
    // is that duration at the moment it is inserted, and scripting can only
    // trim a title within it (see span), so titles the panel makes can later
    // be made longer from the panel. Done with user-preference presets: the
    // user's current preferences are saved as one, a copy with the longer
    // duration is loaded for the insert, and the user's are loaded back; both
    // presets are then deleted. Should anything fail, the insert still runs
    // with the user's own setting.
    // Not needed from 21.2.1 (trimsFreely): the insert runs as it is.
    async withLongTitles(fn) {
        if (await this.trimsFreely()) return fn();
        const resolve = await this.getResolve();
        const MINE = 'Text Animator Layout - yours', LONG = 'Text Animator Layout - long titles';
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-prefs-'));
        const quiet = async (f) => { try { return await f(); } catch { return false; } };
        let swapped = false;
        try {
            await quiet(() => resolve.DeleteUserPreferencesPreset(MINE));
            await quiet(() => resolve.DeleteUserPreferencesPreset(LONG));
            if (!(await resolve.SaveUserPreferencesPreset(MINE))) throw new Error('could not save the preferences');
            const file = path.join(dir, 'prefs.xml');
            if (!(await resolve.ExportUserPreferencesPreset(MINE, file))) throw new Error('could not export the preferences');
            for (let t0 = Date.now(); !fs.existsSync(file) && Date.now() - t0 < 2000;) await new Promise((r) => setTimeout(r, 20));
            const xml = fs.readFileSync(file, 'utf8');
            if (!/<GeneratorDurationSecs>/.test(xml)) throw new Error('no generator duration in the preferences');
            const fps = parseFps(await (await this.ctx()).tl.GetSetting('timelineFrameRate')) || 24;
            const long = xml
                .replace(/<Name>[^<]*<\/Name>/, '<Name>' + LONG + '</Name>')
                .replace(/<GeneratorDurationType>[^<]*</, '<GeneratorDurationType>DURATION_IN_SECONDS<')
                .replace(/<GeneratorDurationSecs>[^<]*</, '<GeneratorDurationSecs>3600<')
                .replace(/<GeneratorDurationFrames>[^<]*</, '<GeneratorDurationFrames>' + Math.round(3600 * fps) + '<');
            fs.writeFileSync(path.join(dir, 'long.xml'), long);
            if (!(await resolve.ImportUserPreferencesPreset(path.join(dir, 'long.xml'), LONG))) throw new Error('could not import the longer setting');
            if (!(await resolve.LoadUserPreferencesPreset(LONG))) throw new Error('could not load the longer setting');
            swapped = true;
        } catch (e) {
            log('long titles: inserting with the usual generator duration --', String(e && e.message || e));
        }
        try {
            return await fn();
        } finally {
            if (swapped && !(await quiet(() => resolve.LoadUserPreferencesPreset(MINE)))) {
                log('long titles: COULD NOT put the preferences back; preset "' + MINE + '" holds them');
            } else {
                await quiet(() => resolve.DeleteUserPreferencesPreset(MINE));
            }
            await quiet(() => resolve.DeleteUserPreferencesPreset(LONG));
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp */ }
        }
    }

    // A clip to a track and start; a new one that cannot go there is deleted.
    async place(uid, track, start) {
        const { tl } = await this.ctx();
        const fps = parseFps(await tl.GetSetting('timelineFrameRate'));
        const item = await this.item(uid);
        if (track > Number(await tl.GetTrackCount('video'))) await tl.AddTrack('video');
        if (!(await item.SetPosition({ trackIndex: track, startFrame: start }))) {
            await tl.DeleteClips([item], false);
            this.items.delete(uid);
            throw new Error('Could not move the new title to V' + track + ' at ' + frameToTc(start, fps) + '.');
        }
    }

    // Where a clip is and how far its end can move by trimming: any length
    // from Resolve 21.2.1. Before that Resolve gives every title a nominal
    // source as long as the Standard Generator Duration (5 s by default) and
    // its scripting only trims within it: the right offset cannot go below 0
    // (main.js resize says so).
    async span(uid) {
        const it = await this.item(uid);
        const [, track] = listOf(await it.GetTrackTypeAndIndex());
        return { start: Number(await it.GetStart()), end: Number(await it.GetEnd()), track: Number(track),
            right: (await this.trimsFreely()) ? Infinity : Number(await it.GetRightOffset()) };
    }

    async isFree(track, start, end, ignoreUid) {
        const { tl } = await this.ctx();
        return this.trackFree(tl, track, start, end, ignoreUid);
    }

    // Moves a clip (start frame and/or track). A track that is taken over the
    // new span is refused rather than overwritten.
    // hop (Track up / down: +1 or -1): onto the next track that way. A Text
    // Animator title there (the only clip in the way, and one that fits where
    // this one is) trades tracks with it -- the order of a stack of titles;
    // anything else in the way is passed over for the next free track (a new
    // one above the top). Returns { swapped: <uid> } after a trade.
    async move(uid, startFrame, track, hop) {
        const { tl } = await this.ctx();
        const it = await this.item(uid);
        const s = Number(await it.GetStart()), e = Number(await it.GetEnd());
        const [, curTrack] = listOf(await it.GetTrackTypeAndIndex());
        const ns = startFrame ?? s;
        let nt = track ?? Number(curTrack);
        const count = Number(await tl.GetTrackCount('video'));
        // (Resolve answers a track past the top with an error, not an empty list.)
        const free = async (t) => t > count || this.trackFree(tl, t, ns, ns + (e - s), uid);
        if (hop) {
            if (!(await free(nt))) {
                const other = await this.swapPartner(tl, nt, ns, ns + (e - s), uid, Number(curTrack));
                if (other) {
                    await this.placeAll([{ uid, track: nt }, { uid: other, track: Number(curTrack) }]);
                    return { swapped: other };
                }
            }
            const first = nt;
            while (nt >= 1 && !(await free(nt))) nt += hop > 0 ? 1 : -1;
            if (nt < 1) throw new Error('V' + first + ' and every track below it have other clips there.');
        } else if (!(await free(nt))) throw new Error('V' + nt + ' is taken there.');
        while (nt > Number(await tl.GetTrackCount('video'))) await tl.AddTrack('video');
        const ok = await it.SetPosition({ trackIndex: nt, startFrame: ns });
        if (!ok) throw new Error('Resolve refused the move.');
        return true;
    }

    // The clip on `track` over [start, end) that a title on `from` can trade
    // places with: the only one there, a Text Animator title (not a layout),
    // with room on `from` once the title has left it. Else null.
    async swapPartner(tl, track, start, end, uid, from) {
        const inWay = [];
        for (const it of listOf(await tl.GetItemListInTrack('video', track))) {
            const id = await it.GetUniqueId();
            if (id === uid) continue;
            if (Number(await it.GetStart()) < end && Number(await it.GetEnd()) > start) inWay.push({ it, id });
        }
        if (inWay.length !== 1) return null;
        const { it, id } = inWay[0];
        this.items.set(id, it);
        const tools = await this.toolsOf(it, id, true);
        if (!tools.length || !tools.every((t) => t.group && !String(t.group).startsWith(layoutgroup.PREFIX))) return null;
        const os = Number(await it.GetStart()), oe = Number(await it.GetEnd());
        return (await this.trackFree(tl, from, os, oe, uid)) ? id : null;
    }

    // Puts clips at [{ uid, track, start? }] together. Each goes as soon as
    // its place is free; clips waiting on each other (two trading tracks)
    // wait on a spare track added above the top, taken away again after.
    // Refused, with nothing moved, when a clip not in the set is in the way.
    async placeAll(moves) {
        const { tl } = await this.ctx();
        const mine = new Set(moves.map((m) => String(m.uid)));
        const count0 = Number(await tl.GetTrackCount('video'));
        const todo = [];
        for (const m of moves) {
            const it = await this.item(m.uid);
            const s = Number(await it.GetStart()), e = Number(await it.GetEnd());
            const [, t] = listOf(await it.GetTrackTypeAndIndex());
            const x = { it, uid: String(m.uid), len: e - s, track: Math.round(m.track ?? Number(t)), start: Math.round(m.start ?? s) };
            if (x.track < 1) throw new Error('V1 is the lowest track.');
            if (x.track === Number(t) && x.start === s) continue;
            if (x.track <= count0 && !(await this.trackFree(tl, x.track, x.start, x.start + x.len, mine))) throw new Error('V' + x.track + ' is taken there.');
            todo.push(x);
        }
        const free = async (t, s, e, id) => t > Number(await tl.GetTrackCount('video')) || this.trackFree(tl, t, s, e, id);
        const spare = [];          // tracks added to wait on
        try {
            for (let guard = 0; todo.length && guard < 4 * moves.length + 4; guard++) {
                const ready = [];
                for (const x of todo) if (await free(x.track, x.start, x.start + x.len, x.uid)) ready.push(x);
                for (const x of ready) {
                    while (x.track > Number(await tl.GetTrackCount('video'))) await tl.AddTrack('video');
                    if (!(await x.it.SetPosition({ trackIndex: x.track, startFrame: x.start }))) throw new Error('Resolve refused the move.');
                    todo.splice(todo.indexOf(x), 1);
                }
                if (ready.length || !todo.length) continue;
                // Everyone waits on someone: the first steps onto a spare track.
                const x = todo[0];
                const [, t] = listOf(await x.it.GetTrackTypeAndIndex());
                if (spare.includes(Number(t))) throw new Error('Could not untangle those moves.');
                const s = Number(await x.it.GetStart());
                let st;
                for (const k of spare) if (await this.trackFree(tl, k, s, s + x.len, x.uid)) { st = k; break; }
                if (st === undefined) {
                    await tl.AddTrack('video');
                    st = Number(await tl.GetTrackCount('video'));
                    spare.push(st);
                }
                if (!(await x.it.SetPosition({ trackIndex: st, startFrame: s }))) throw new Error('Resolve refused the move.');
            }
            if (todo.length) throw new Error('Could not untangle those moves.');
        } finally {
            // The spare tracks, empty again, go (from the top down).
            for (const k of spare.sort((a, b) => b - a)) {
                try { if (!listOf(await tl.GetItemListInTrack('video', k)).length) await tl.DeleteTrack('video', k); } catch { /* left */ }
            }
        }
        return true;
    }

    // Stacks clips: in timeline order, each keeps its start and runs to where
    // the last one ends, the first on its own track (or the next one up that
    // is free) and each after it on the next free track above. Nothing moves
    // until every clip is known to have the room to get that long.
    async stack(uids) {
        const { tl } = await this.ctx();
        const spans = [];
        for (const uid of uids) spans.push(Object.assign({ uid }, await this.span(uid)));
        if (spans.length < 2) throw new Error('Select two titles or more to stack them.');
        spans.sort((a, b) => a.start - b.start || a.track - b.track);
        const end = Math.max(...spans.map((s) => s.end));
        const short = spans.filter((s) => end - s.end > s.right);
        if (short.length) {
            throw new Error('Resolve lets a script lengthen a title only up to the generator length it was made with, and ' +
                short.length + ' of these ' + (short.length > 1 ? 'are' : 'is') + ' too short to reach the end. Titles the panel makes have an hour of room.');
        }
        const mine = new Set(uids);
        const count = Number(await tl.GetTrackCount('video'));
        // Resolve answers a track past the top with an error, not an empty list.
        const free = async (t, s) => t > count || this.trackFree(tl, t, s, end, mine);
        const targets = [];
        for (let i = 0; i < spans.length; i++) {
            let t = i ? Math.max(targets[i - 1] + 1, 1) : spans[0].track;
            while (!(await free(t, spans[i].start))) t++;
            targets.push(t);
        }
        while (Number(await tl.GetTrackCount('video')) < Math.max(...targets)) await tl.AddTrack('video');
        // The highest first, so each lands on a track the others have left.
        for (let i = spans.length - 1; i >= 0; i--) if (targets[i] !== spans[i].track) await this.move(spans[i].uid, null, targets[i]);
        for (let i = spans.length - 1; i >= 0; i--) if (spans[i].end !== end) await this.setLength(spans[i].uid, end - spans[i].start);
        return spans.map((s, i) => ({ uid: s.uid, track: targets[i], start: s.start, end }));
    }

    // The subtitles to upgrade into titles: those selected in the timeline,
    // else those on enabled subtitle tracks that overlap the In/Out marks
    // (frames from the timeline's start; either mark alone runs to that end
    // of the timeline). Each is { uid, start, end, text }, in timeline order,
    // with `track` the lowest video track from V2 up that is free under all
    // of them, so they land on one track. `from` says which it used.
    async subtitles() {
        const { tl } = await this.ctx();
        const read = async (it) => ({
            uid: await it.GetUniqueId(),
            start: Number(await it.GetStart()),
            end: Number(await it.GetEnd()),
            // A line break in a subtitle is U+2028.
            text: String((await it.GetName()) || '').replace(/\r\n|[\u2028\u2029\r]/g, '\n'),
        });
        let from = 'selection';
        let subs = [];
        for (const it of listOf(await tl.GetSelectedClips())) {
            const [type] = listOf(await it.GetTrackTypeAndIndex());
            if (type === 'subtitle') subs.push(await read(it));
        }
        if (!subs.length) {
            from = 'marks';
            const m = (await tl.GetMarkInOut()) || {};
            const mv = (m.video && (m.video.in !== undefined || m.video.out !== undefined)) ? m.video : (m.audio || {});
            if (mv.in === undefined && mv.out === undefined) return { from: 'none', subs: [] };
            const t0 = Number(await tl.GetStartFrame());
            const lo = mv.in !== undefined ? t0 + Number(mv.in) : -Infinity;
            const hi = mv.out !== undefined ? t0 + Number(mv.out) + 1 : Infinity;   // Out is the last frame in
            const n = Number(await tl.GetTrackCount('subtitle'));
            for (let t = 1; t <= n; t++) {
                if (!(await tl.GetIsTrackEnabled('subtitle', t))) continue;
                for (const it of listOf(await tl.GetItemListInTrack('subtitle', t))) {
                    const s = Number(await it.GetStart()), e = Number(await it.GetEnd());
                    if (s < hi && e > lo) subs.push(await read(it));
                }
            }
        }
        subs = subs.filter((x) => x.end > x.start).sort((a, b) => a.start - b.start);
        const count = Number(await tl.GetTrackCount('video'));
        let track = 2;
        for (; track <= count; track++) {
            let ok = true;
            for (const x of subs) if (!(await this.trackFree(tl, track, x.start, x.end))) { ok = false; break; }
            if (ok) break;
        }
        return { from, subs, track };
    }

    // Changes a clip's length from its end.
    async setLength(uid, length) {
        const { tl } = await this.ctx();
        const it = await this.item(uid);
        const s = Number(await it.GetStart()), e = Number(await it.GetEnd());
        const [, track] = listOf(await it.GetTrackTypeAndIndex());
        if (length > e - s && !(await this.trackFree(tl, Number(track), e, s + length, uid))) throw new Error('Something is in the way on V' + track + '.');
        // (SetEnd overwrites what it runs over; the room was checked above.)
        const ok = (await this.trimsFreely()) ? await it.SetEnd(s + length)
            : await it.SetRightOffset(Number(await it.GetRightOffset()) - (length - (e - s)));
        if (!ok) throw new Error('Resolve refused the new length.');
        return true;
    }

    // A new start with the end where it is: Resolve's scripting cannot trim a
    // clip's head before 21.2.1, so the clip moves and its length makes up the
    // difference (kept since: keyframes stay with the clip's start).
    // Longer: move first (into the free space on the left), then lengthen back
    // over its own old span. Shorter: shorten first, then move.
    async trimStart(uid, newStart) {
        const it = await this.item(uid);
        const s = Number(await it.GetStart()), e = Number(await it.GetEnd());
        newStart = Math.round(Math.min(newStart, e - 1));
        if (newStart === s) return true;
        if (newStart < s) {
            await this.move(uid, newStart);
            await this.setLength(uid, e - newStart);
        } else {
            await this.setLength(uid, e - newStart);
            await this.move(uid, newStart);
        }
        return true;
    }

    // Changes a title's comp through a file: Resolve exports it, `edit(text)
    // -> text` changes the text, and Resolve imports it back. Used only to
    // take out an effect an older version of the panel put inside a title's
    // group: an imported comp leaves the Edit page inspector empty for that
    // title until the project is reopened (effects are built live now, see
    // ta.effects). Returns what edit returned.
    async swapComp(uid, edit) {
        const it = await this.item(uid);
        const before = listOf(await it.GetFusionCompNameList());
        if (!before.length) throw new Error('That clip has no Fusion comp.');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-fx-'));
        try {
            const src = path.join(dir, 'title.comp');
            await it.ExportFusionComp(src, 1);
            // The file can land a moment after the call returns.
            for (let t0 = Date.now(); !fs.existsSync(src) || fs.statSync(src).size < 100; ) {
                if (Date.now() - t0 > 3000) throw new Error('Resolve did not export the title\'s comp.');
                await new Promise((r) => setTimeout(r, 25));
            }
            const result = edit(fs.readFileSync(src, 'utf8'));
            const text = typeof result === 'string' ? result : result.text;
            const dst = path.join(dir, 'edited.comp');
            fs.writeFileSync(dst, text);
            if (!(await it.ImportFusionComp(dst))) throw new Error('Resolve did not take the edited comp.');
            // Resolve 21.2 replaces a title's only comp in place. Should it
            // add a version instead, switch to that one and drop the old.
            const after = listOf(await it.GetFusionCompNameList());
            const added = after.find((n) => !before.includes(n));
            if (added) {
                await it.LoadFusionCompByName(added);
                for (const n of before) await it.DeleteFusionCompByName(n);
                await it.RenameFusionCompByName(added, before[0]);
            }
            this.tools.delete(uid);
            return result;
        } finally {
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp */ }
        }
    }

    // A title's comp as text (to save its effect as a template).
    async compText(uid) {
        const it = await this.item(uid);
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-fx-'));
        try {
            const src = path.join(dir, 'title.comp');
            await it.ExportFusionComp(src, 1);
            for (let t0 = Date.now(); !fs.existsSync(src) || fs.statSync(src).size < 100; ) {
                if (Date.now() - t0 > 3000) throw new Error('Resolve did not export the title\'s comp.');
                await new Promise((r) => setTimeout(r, 25));
            }
            return fs.readFileSync(src, 'utf8');
        } finally {
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp */ }
        }
    }

    // ------------------------------------------------- Fusion layouts
    // (lib/layoutgroup.js: the group, its nodes and how they map.)

    async page() {
        const { resolve } = await this.ctx();
        return String(await resolve.GetCurrentPage() || '');
    }

    // The clip the Fusion page shows: the current video item.
    async fusionClip() {
        const { tl } = await this.ctx();
        const it = await tl.GetCurrentVideoItem();
        if (!it) return null;
        const uid = await it.GetUniqueId();
        this.items.set(uid, it);
        const d = await this.describeItem(it, uid);
        const comp = Number(await it.GetFusionCompCount()) ? await it.GetFusionCompByIndex(1) : null;
        return Object.assign(d, { comp });
    }

    // The layouts in a clip's comp (the Fusion page's clip by default):
    // { clip: { uid, name, start, end, leftOffset }, groups, group, layers }.
    // Which layouts: wants (group names; '*' every one); by default those
    // selected in Fusion's node view (a group, or a node in one), else every
    // one. Each layer carries its group, its place in that group's merge
    // (ltrack, 1 = bottom) and a track for the panel: the layouts stacked one
    // above another (base: the tracks below its layout's).
    async fusionLayout(clipUid, wants) {
        let clip;
        if (clipUid) {
            const it = await this.item(clipUid);
            clip = Object.assign(await this.describeItem(it, clipUid), { comp: await it.GetFusionCompByIndex(1) });
        } else {
            clip = await this.fusionClip();
        }
        if (!clip) return { clip: null, group: null, groups: [], layers: [] };
        const { comp, ...c } = clip;
        if (!comp) return { clip: c, group: null, groups: [], layers: [], noComp: true };
        // Is the clip showing a layout alone (Layout only, left on)? Then it is
        // ours to put back.
        let preview = { exists: false, layout: false };
        try { preview = await layoutgroup.previewState(comp); } catch { /* no switch */ }
        if (preview.layout) this.previewing = c.uid;
        let groups;
        if (wants === '*') groups = await layoutgroup.findAll(comp, null);
        else if (wants && wants.length) groups = await layoutgroup.findAll(comp, wants);
        else {
            const sel = await layoutgroup.selectedLayouts(comp);
            groups = await layoutgroup.findAll(comp, sel.length ? sel : null);
        }
        if (!groups.length) return { clip: c, group: null, groups: [], layers: [], preview };
        // Layers retimed in Fusion itself: the plugin is told their new start
        // and length, or their animation plays before they are on.
        const stale = layoutgroup.outOfStep(groups.flatMap((g) => (Array.isArray(g.layers) ? g.layers : [])));
        if (stale.length) {
            try { await layoutgroup.setRanges(comp, stale, 'Text Animator Layout: match timing to Fusion'); } catch { /* read-only comp: shown as it is */ }
        }
        const toTl = (cf) => cf + c.start - c.leftOffset;
        const layers = [];
        let base = 0;
        for (const g of groups) {
            const list = Array.isArray(g.layers) ? g.layers : [];
            for (const n of list) {
                const always = !(n.rs > -layoutgroup.FAR && n.re < layoutgroup.FAR);
                const cs = always ? c.leftOffset : n.rs, ce = always ? c.leftOffset + (c.end - c.start) : n.re + 1;
                const id = c.uid + '#' + n.tool;
                const ltrack = n.track || 1;
                layers.push({
                    key: id, uid: id, tool: n.tool, clip: c.uid, group: g.group, fusion: true,
                    groupIndex: groups.indexOf(g), groupCount: groups.length,
                    name: n.tool, ltrack, base, track: base + ltrack, trackType: 'video',
                    // (a layer may run past its clip, as Fusion allows: the
                    // rest shows once the clip is extended)
                    start: toTl(cs), end: toTl(ce), clipStart: c.start, clipEnd: c.end,
                    leftOffset: cs, off: n.pass,
                    values: await ta.read(comp, n.tool),
                });
            }
            base += Math.max(1, list.length);
        }
        layers.sort((a, b) => b.track - a.track);
        return { clip: c, group: groups[0].group, groups: groups.map((g) => g.group), layers, preview };
    }

    // Which layouts are selected in the Fusion page's node view, and its clip.
    async fusionWatch() {
        const clip = await this.fusionClip();
        if (!clip || !clip.comp) return { clip: clip ? clip.uid : null, selected: [] };
        return { clip: clip.uid, selected: await layoutgroup.selectedLayouts(clip.comp) };
    }

    async fusionCreate(dataDir) {
        if ((await this.page()) !== 'fusion') throw new Error('Open the Fusion page on the clip to put a layout in.');
        const clip = await this.fusionClip();
        if (!clip) throw new Error('The Fusion page shows no clip.');
        if (!clip.comp) throw new Error('That clip has no Fusion comp.');
        const info = await this.info();
        const name = await layoutgroup.create(clip.comp, { width: info.width, height: info.height }, dataDir);
        // A new layer spans the whole clip, timed from its first frame.
        const r = await this.fusionLayout(clip.uid, [name]);
        await this.fusionRanges(r.layers.map((l) => ({ uid: l.uid, start: r.clip.start, end: r.clip.end })), 'Text Animator Layout: new');
        return this.fusionLayout(clip.uid, [name]);
    }

    // [{ uid, start, end }] in timeline frames -> active ranges (and the
    // plugin's layer start and length), one undo step per clip.
    async fusionRanges(spans, label) {
        const byClip = new Map();
        for (const s of spans) {
            const [clipUid, tool] = String(s.uid).split('#');
            if (!byClip.has(clipUid)) byClip.set(clipUid, []);
            byClip.get(clipUid).push({ tool, s });
        }
        for (const [clipUid, list] of byClip) {
            const it = await this.item(clipUid);
            const d = await this.describeItem(it, clipUid);
            const toComp = (f) => f - d.start + d.leftOffset;
            // Past the clip's end is fine (Fusion keeps it; extending the clip
            // shows it). Not before the comp's first frame: the plugin reads a
            // negative layer start as none.
            const out = list.map(({ tool, s }) => {
                const a = Math.max(d.start - d.leftOffset, Math.round(s.start)), b = Math.round(s.end);
                if (b - a < 1) throw new Error('A layer needs at least one frame.');
                return { tool, cs: toComp(a), ce: toComp(b) };
            });
            await layoutgroup.setRanges(await it.GetFusionCompByIndex(1), out, label);
        }
        return true;
    }

    // A layer, and its own layout (r: that layout alone).
    async fusionSpan(uid) {
        const [clipUid, tool] = String(uid).split('#');
        const all = await this.fusionLayout(clipUid, '*');
        const found = all.layers.find((x) => x.tool === tool);
        if (!found) throw new Error('That layer is no longer in the layout.');
        const r = await this.fusionLayout(clipUid, [found.group]);
        return { l: r.layers.find((x) => x.tool === tool), r };
    }

    // Move: a new start keeps the length; a new track is a new place in the
    // stack (1 = bottom).
    async fusionMove(uid, start, track, base) {
        const { l, r } = await this.fusionSpan(uid);
        if (start != null && start !== l.start) {
            const len = l.end - l.start;
            const s = Math.max(r.clip.start - r.clip.leftOffset, Math.round(start));
            await this.fusionRanges([{ uid, start: s, end: s + len }], 'Text Animator Layout: move');
        }
        // (track is the panel's: the layouts stacked; within its own layout
        // the layer moves to that place, held to the layout's ends.)
        const want = track != null ? Math.round(track) - (base ?? 0) : null;
        if (want != null && want !== l.ltrack) {
            const bottomUp = r.layers.slice().sort((a, b) => a.ltrack - b.ltrack).map((x) => x.tool).filter((t) => t !== l.tool);
            const at = Math.max(0, Math.min(bottomUp.length, want - 1));
            bottomUp.splice(at, 0, l.tool);
            await layoutgroup.setOrder(await this.comp(r.clip.uid), r.group, bottomUp, 'Text Animator Layout: order');
        }
        return true;
    }

    async fusionResize(uid, start, length) {
        const { l } = await this.fusionSpan(uid);
        const s = start ?? l.start;
        const e = length != null ? l.start + length : l.end;
        if (e - s < 1) throw new Error('A layer needs at least one frame.');
        await this.fusionRanges([{ uid, start: s, end: e }], 'Text Animator Layout: ' + (start != null ? 'trim' : 'length'));
        return { uid };
    }

    // Stack: in time order, each keeps its start and runs to the last one's
    // end, and the stack follows time (the first at the bottom).
    async fusionStack(uids) {
        const all = [];
        for (const u of uids) all.push((await this.fusionSpan(u)).l);
        if (all.length < 2) throw new Error('Select two layers or more to stack them.');
        if (new Set(all.map((l) => l.group)).size > 1) throw new Error('Stack works within one layout: select layers of the same layout.');
        const { r } = await this.fusionSpan(uids[0]);
        all.sort((a, b) => a.start - b.start || a.track - b.track);
        const end = Math.max(...all.map((l) => l.end));
        await this.fusionRanges(all.map((l) => ({ uid: l.uid, start: l.start, end })), 'Text Animator Layout: stack');
        const chosen = new Set(all.map((l) => l.tool));
        const tracks = all.map((l) => l.track).sort((a, b) => a - b);
        const bottomUp = r.layers.slice().sort((a, b) => a.ltrack - b.ltrack).map((l) => l.tool);
        // The chosen layers take the places they had between them, in time order.
        const slots = bottomUp.map((t, i) => (chosen.has(t) ? i : -1)).filter((i) => i >= 0);
        slots.forEach((slot, k) => { bottomUp[slot] = all[k].tool; });
        void tracks;
        await layoutgroup.setOrder(await this.comp(r.clip.uid), r.group, bottomUp, 'Text Animator Layout: stack');
        return all.map((l) => ({ uid: l.uid, start: l.start, end }));
    }

    // The clip's output: a layout alone (group) or the comp (null); see
    // layoutgroup.preview. Remembered so it can be put back.
    // groups: the layouts to show, bottom first; null: the comp.
    async fusionPreview(clipUid, groups) {
        const r = await layoutgroup.preview(await this.comp(clipUid), groups);
        if (groups && groups.length) this.previewing = clipUid; else if (this.previewing === clipUid) this.previewing = null;
        return r;
    }

    async fusionEnable(uid, on) {
        const [clipUid, tool] = String(uid).split('#');
        return layoutgroup.setPass(await this.comp(clipUid), tool, !on);
    }

    async fusionBox(uid) {
        const [clipUid, tool] = String(uid).split('#');
        return layoutgroup.box(await this.comp(clipUid), tool);
    }

    async fusionGuard(clipUid) {
        if ((await this.page()) !== 'fusion') throw new Error('Adding or removing layers works on the Fusion page, with this clip showing.');
        const shown = await this.fusionClip();
        if (!shown || shown.uid !== clipUid) throw new Error('Show the layout\'s clip on the Fusion page to add or remove layers.');
    }

    // Takes Resolve to the Fusion page with this clip showing, and stays
    // there (Open in Fusion). The playhead stays if it is in the clip, else
    // goes to its start. The Fusion page shows the top clip at the playhead,
    // so a clip under another one there cannot be shown: { shown: false }.
    async openOnFusion(clipUid) {
        const { resolve, tl } = await this.ctx();
        const { fps, drop } = await this.rate(tl);
        const it = await this.item(clipUid);
        const s = Number(await it.GetStart()), e = Number(await it.GetEnd());
        const at = await this.playheadFrame().catch(() => null);
        if (at == null || at < s || at >= e) { try { await tl.SetCurrentTimecode(frameToTc(Math.min(e - 1, s + 1), fps, drop)); } catch { /* try anyway */ } }
        await resolve.OpenPage('fusion');
        let shown = null;
        for (let t0 = Date.now(); Date.now() - t0 < 4000; ) {
            shown = await this.fusionClip().catch(() => null);
            if (shown && shown.uid === clipUid) return { shown: true };
            await new Promise((r) => setTimeout(r, 100));
        }
        return { shown: false, covered: !!shown };
    }

    // Back to the Edit page (Back to Edit on the Fusion page).
    async openEdit() {
        const { resolve } = await this.ctx();
        await resolve.OpenPage('edit');
        for (let t0 = Date.now(); Date.now() - t0 < 3000; ) {
            if ((await this.page().catch(() => null)) === 'edit') return true;
            await new Promise((r) => setTimeout(r, 100));
        }
        return false;
    }

    // Runs fn where Fusion can build groups: the Fusion page showing this
    // clip. From another page the panel goes there (the playhead in the
    // clip), runs fn, and comes back, the page and playhead as they were.
    async onFusionPage(clipUid, fn) {
        const { resolve, tl } = await this.ctx();
        const page = await this.page();
        if (page === 'fusion') { await this.fusionGuard(clipUid); return fn(); }
        const { fps, drop } = await this.rate(tl);
        let tcBefore = null;
        try { tcBefore = await tl.GetCurrentTimecode(); } catch { /* none */ }
        const it = await this.item(clipUid);
        const s = Number(await it.GetStart()), e = Number(await it.GetEnd());
        const at = Math.min(e - 1, s + 1);
        // The panel locks itself meanwhile (main.js sends it on).
        if (this.pageHook) this.pageHook(true);
        try { await tl.SetCurrentTimecode(frameToTc(at, fps, drop)); } catch { /* try anyway */ }
        // The Fusion page shows the top clip under the playhead: clips above
        // this one there (stacked titles, split pieces) are turned off for
        // the visit and back on after.
        let covers = [];
        try {
            covers = await this.coversAt(tl, it, at);
            for (const c of covers) await c.SetClipEnabled(false);
            await resolve.OpenPage('fusion');
            let shown = null;
            for (let t0 = Date.now(); Date.now() - t0 < 4000; ) {
                shown = await this.fusionClip().catch(() => null);
                if (shown && shown.uid === clipUid) break;
                await new Promise((r) => setTimeout(r, 100));
            }
            if (!shown || shown.uid !== clipUid) throw new Error('The Fusion page would not show that clip (is another clip above it at its start?).');
            return await fn();
        } finally {
            try { await this.backFromFusion(resolve, tl, page, tcBefore); }
            finally {
                for (const c of covers) { try { await c.SetClipEnabled(true); } catch (err) { log('could not turn a clip back on', String(err)); } }
                if (this.pageHook) this.pageHook(false);
            }
        }
    }

    // The clips on tracks above `it`, turned on, at frame `at`.
    async coversAt(tl, it, at) {
        const [, track] = listOf(await it.GetTrackTypeAndIndex());
        const n = Number(await tl.GetTrackCount('video'));
        const out = [];
        for (let t = Number(track) + 1; t <= n; t++) {
            for (const c of listOf(await tl.GetItemListInTrack('video', t))) {
                if (Number(await c.GetStart()) <= at && at < Number(await c.GetEnd()) && (await c.GetClipEnabled()) !== false) out.push(c);
            }
        }
        return out;
    }

    async backFromFusion(resolve, tl, page, tcBefore) {
        await resolve.OpenPage(page || 'edit');
        // Right after the page switch a playhead move can be ignored: wait
        // for the page, then set it until it holds.
        for (let t0 = Date.now(); Date.now() - t0 < 2000; ) {
            if ((await this.page().catch(() => null)) === (page || 'edit')) break;
            await new Promise((r) => setTimeout(r, 50));
        }
        // Resolve can move it once more a moment after the switch, though it
        // read back right: it has to read right several times running.
        let held = 0;
        for (let t0 = Date.now(); tcBefore && held < 4 && Date.now() - t0 < 4000; ) {
            if ((await tl.GetCurrentTimecode().catch(() => null)) === tcBefore) held++;
            else { held = 0; try { await tl.SetCurrentTimecode(tcBefore); } catch { /* try again */ } }
            await new Promise((r) => setTimeout(r, 150));
        }
        if (tcBefore && held < 4) log('fusion page: the playhead did not stay at', tcBefore);
    }

    // A new layout clip: a Fusion Composition over [start, start + length) on
    // the lowest free track from fromTrack up, a Text Animator Layout built in
    // it (on the Fusion page, back after), its first layer with these values.
    // Returns its layers for the Edit page.
    async addLayoutClip(start, length, fromTrack, values, dataDir) {
        const { tl } = await this.ctx();
        const track = await this.freeTrack(tl, fromTrack || 2, start, start + length);
        const uid = await this.insertGenerator(length, 'comp');
        await this.place(uid, track, start);
        const info = await this.info();
        await this.onFusionPage(uid, async () => {
            const it = await this.item(uid);
            await layoutgroup.create(await it.GetFusionCompByIndex(1), { width: info.width, height: info.height }, dataDir);
        });
        const r = await this.fusionLayout(uid, '*');
        await this.fusionRanges(r.layers.map((l) => ({ uid: l.uid, start: r.clip.start, end: r.clip.end })), 'Text Animator Layout: new');
        if (values && Object.keys(values).length && r.layers[0]) await this.write(r.layers[0].uid, values, 'both', 'Text Animator Layout: new layer');
        return this.editLayoutLayers(uid);
    }

    // New layers on top: [{ start, end, values }] (timeline frames). Returns
    // the new layers, read back.
    async fusionAdd(clipUid, specs, dataDir, group) {
        const r = await this.fusionLayout(clipUid, group ? [group] : '*');
        if (!r.group) throw new Error('This clip has no Text Animator Layout.');
        const comp = await this.comp(clipUid);
        const names = await layoutgroup.freeNames(comp, specs.length);
        await this.onFusionPage(clipUid, () => layoutgroup.rebuild(comp, r.group, { add: names.map((tool) => ({ tool })) }, dataDir));
        await this.fusionRanges(specs.map((s, i) => ({ uid: clipUid + '#' + names[i], start: s.start, end: s.end })), 'Text Animator Layout: new');
        for (const [i, s] of specs.entries()) {
            if (s.values && Object.keys(s.values).length) await this.write(clipUid + '#' + names[i], s.values, 'both', 'Text Animator Layout: new layer');
        }
        const after = await this.fusionLayout(clipUid);
        return names.map((n) => after.layers.find((l) => l.tool === n)).filter(Boolean);
    }

    async fusionRemove(uids, dataDir) {
        const byClip = new Map();
        for (const u of uids) {
            const [c, tool] = String(u).split('#');
            if (!byClip.has(c)) byClip.set(c, []);
            byClip.get(c).push(tool);
        }
        for (const [clipUid, tools] of byClip) {
            const all = await this.fusionLayout(clipUid, '*');
            // Each layout its own rebuild.
            const jobs = [];
            for (const g of all.groups) {
                const mine = all.layers.filter((l) => l.group === g);
                const out = mine.filter((l) => tools.includes(l.tool)).map((l) => l.tool);
                if (!out.length) continue;
                if (out.length >= mine.length) throw new Error('A layout keeps one layer at least; delete the group in Fusion to remove it all (' + g + ').');
                jobs.push([g, out]);
            }
            if (!jobs.length) continue;
            const comp = await this.comp(clipUid);
            await this.onFusionPage(clipUid, async () => {
                for (const [g, out] of jobs) await layoutgroup.rebuild(comp, g, { remove: out }, dataDir);
            });
        }
        return true;
    }

    // A frame of one clip alone (a Fusion layout's clip), as a JPEG.
    async clipFrame(uid, f, maxDimension) {
        const it = await this.item(uid);
        const s = Number(await it.GetStart()), e = Number(await it.GetEnd());
        f = Math.max(s, Math.min(e - 1, f));
        const off = await this.exportOffset(it, s, f);
        const r = await it.ExportFrame(off, { outputType: 'encodedString', encodedImageFormat: 'jpg', maxDimension: maxDimension || 960, quality: 88 });
        if (!r || !r.success) throw new Error('Resolve could not render the clip: ' + (r && r.error || 'no answer'));
        return { data: r.data, width: r.width, height: r.height, format: 'jpg' };
    }

    // Turns a clip on or off (it stays where it is).
    async setEnabled(uid, on) {
        const it = await this.item(uid);
        if (!(await it.SetClipEnabled(!!on))) throw new Error('Resolve would not turn the clip ' + (on ? 'on' : 'off') + '.');
        return true;
    }

    async remove(uids) {
        const { tl } = await this.ctx();
        const items = [];
        for (const u of uids) { try { items.push(await this.item(u)); } catch {} }
        if (!items.length) return false;
        const ok = await tl.DeleteClips(items, false);
        for (const u of uids) { this.items.delete(u); this.tools.delete(u); }
        return ok;
    }

    // Resolve's playhead, as an absolute timeline frame.
    // Resolve's playhead as a timeline frame. The Fusion page refuses the
    // timeline's timecode; there it is the shown comp's current frame, mapped
    // through its clip.
    async headFrame(tl, fps) {
        try {
            return tcToFrame(await tl.GetCurrentTimecode(), fps);   // (';' says drop frame)
        } catch (e) {
            const it = await tl.GetCurrentVideoItem();
            if (!it || !Number(await it.GetFusionCompCount())) return null;
            const comp = await it.GetFusionCompByIndex(1);
            const t = Number(await runLua(comp, 'return comp.CurrentTime'));
            return Math.round(t) + Number(await it.GetStart()) - (await this.leftOffset(it));
        }
    }

    async playheadFrame() {
        const { tl } = await this.ctx();
        const fps = parseFps(await tl.GetSetting('timelineFrameRate'));
        return this.headFrame(tl, fps);
    }

    async setPlayhead(f) {
        const { tl } = await this.ctx();
        const { fps, drop } = await this.rate(tl);
        try {
            return await tl.SetCurrentTimecode(frameToTc(f, fps, drop));
        } catch (e) {
            // The Fusion page: move the shown comp's current frame instead.
            const it = await tl.GetCurrentVideoItem();
            if (!it || !Number(await it.GetFusionCompCount())) throw e;
            const comp = await it.GetFusionCompByIndex(1);
            const c = f - Number(await it.GetStart()) + (await this.leftOffset(it));
            return runLua(comp, 'comp.CurrentTime = ARGS.c; return true', { c });
        }
    }

    // Resolve's viewer does not redraw when a title's comp changes under it
    // (an effect node bypassed, added, removed). Stepping the playhead one
    // frame away and back makes it render the frame again.
    async refreshViewer() {
        const { tl } = await this.ctx();
        const tc = await tl.GetCurrentTimecode();
        const { fps, drop } = await this.rate(tl);
        const f = tcToFrame(tc, fps, drop);
        const away = f + 1 < Number(await tl.GetEndFrame()) ? f + 1 : f - 1;
        await tl.SetCurrentTimecode(frameToTc(away, fps, drop));
        await new Promise((r) => setTimeout(r, 40));
        await tl.SetCurrentTimecode(tc);
    }
}

module.exports = { Timeline, tcToFrame, frameToTc, listOf };
