let instruments = {};
let tempoMap = [];
let scheduledNotes = [];
let isPlaying = false;
let isSaving = false;
let audioContext = null;
let audioNeedsReset = false;
let totalBeats = 0;
let playbackStartBeat = 0;
let playbackStartTime = 0;
let playbackAnimationId = null;
let endTimeout = null;
let timelineTimeout = null;
let skipBeautify = false;

// Utility

function showError(msg) {
    const el = document.getElementById('error');
    el.textContent = msg;
    el.classList.add('visible');
}

function hideError() {
    document.getElementById('error').classList.remove('visible');
}

function showStatus(msg) {
    const el = document.getElementById('status');
    el.textContent = msg;
    el.classList.add('visible');
}

function hideStatus() {
    document.getElementById('status').classList.remove('visible');
}

function saveNotation(text) {
    try {
        localStorage.setItem('muselab.notation', text);
    } catch {}
}

function loadNotation() {
    try {
        return localStorage.getItem('muselab.notation');
    } catch {
        return null;
    }
}

function saveFileName(name) {
    try {
        localStorage.setItem('muselab.fileName', name);
    } catch {}
}

function loadFileName() {
    try {
        return localStorage.getItem('muselab.fileName');
    } catch {
        return null;
    }
}

function closePanels() {
    document.getElementById('savePanel').classList.remove('open');
    document.getElementById('guidePanel').classList.remove('open');
    document.getElementById('examplePanel').classList.remove('open');
}

function togglePanel(panelId) {
    const panel = document.getElementById(panelId);
    if (panel.classList.contains('open')) {
        panel.classList.remove('open');
        return;
    }
    closePanels();
    panel.classList.add('open');
}

// Notation

function beautifyNotation(text) {
    const lines = text.split('\n').map(l => l.replace(/^[ \t]+/, ''));
    let inTrack = false;
    let i = 0, j = 0;
    while (i < lines.length) {
        if (!lines[i].trim() || lines[i].startsWith('//')) {
            i++;
            continue;
        }
        if (!lines[i].startsWith('-')) {
            inTrack = lines[i].includes('.');
            i++;
            continue;
        }
        j = i;
        while (j < lines.length && lines[j].startsWith('-')) j++;
        if (inTrack) {
            const rows = lines.slice(i, j).map(l => l.substring(1).replace(/\|/g, ' | ').split(/\s+/).filter(t => t));
            const widths = [];
            rows.forEach(r => r.forEach((t, k) => widths[k] = Math.max(widths[k] ?? 0, t.length)));
            rows.forEach((r, k) => {
                if (!r.length) return;
                const tail = lines[i + k].match(/\s*$/)[0];
                lines[i + k] = '- ' + r.map((t, n) => t.padStart(widths[n])).join(' ') + tail;
            });
        }
        i = j;
    }
    return lines.join('\n');
}

function applyBeautify(text) {
    const el = document.getElementById('notation');
    const pretty = beautifyNotation(text);
    if (skipBeautify || pretty === text) return pretty;
    const isSpace = c => c === ' ' || c === '\t';
    const pos = el.selectionStart;
    const count = text.slice(0, pos).replace(/[ \t]/g, '').length;
    let p = 0;
    for (let n = count; n > 0; p++) if (!isSpace(pretty[p])) n--;
    if (isSpace(text[pos - 1])) while (isSpace(pretty[p])) p++;
    const scroll = el.scrollTop;
    if (document.activeElement === el) {
        let a = 0, b = 0;
        while (a < text.length && text[a] === pretty[a]) a++;
        while (b < Math.min(text.length, pretty.length) - a && text.at(-1 - b) === pretty.at(-1 - b)) b++;
        el.setSelectionRange(a, text.length - b);
        if (!document.execCommand('insertText', false, pretty.slice(a, pretty.length - b))) el.value = pretty;
    }
    else el.value = pretty;
    el.setSelectionRange(p, p);
    el.scrollTop = scroll;
    saveNotation(pretty);
    return pretty;
}

function parsePitch(pitchStr, key, isPerc) {
    if (isPerc) {
        if (!(pitchStr.toLowerCase() in percMap)) return null;
        return percMap[pitchStr.toLowerCase()];
    }
    const match = pitchStr.toLowerCase().match(/^([a-g][sf]?)(\d*)$/);
    if (!match) return null;
    const [, pitch, octave] = match;
    const midiPitch = (parseInt(octave || '4') + 1) * 12 + pitchMap[pitch];
    return midiPitch - 60 + key;
}

function buildEvents(track, start, slots, key) {
    let time = start;
    let lastEvent = null;
    let lastPitches = null;
    let lastOctave = '4';
    let pedalStart = null;
    const overlaps = e => e.time + e.duration > start;
    while (track.events.length && overlaps(track.events.at(-1))) {
        track.events.pop();
    }
    while (track.pedals.length && track.pedals.at(-1)[1] > start) {
        track.pedals.pop();
    }
    const bars = [];
    slots.forEach(slot => {
        if (slot.barBefore) bars.push(time);
        if (!/^\d*\.?\d+$/.test(slot.duration)) {
            showError(`Invalid duration "${slot.duration}" at beat ${time}`);
            return;
        }
        const duration = parseFloat(slot.duration);
        let pitches = slot.pitches;
        let positions = null;
        // Where this slot was written in the text (for jumping back from the roll)
        const srcPos = slot.pos?.pitches ?? slot.pos?.duration ?? slot.pos?.lyric ?? null;
        let tokenPos = slot.pos?.pitches ?? null;
        if (pitches.startsWith('[')) {
            if (pedalStart !== null) track.pedals.push([pedalStart, time]);
            pedalStart = time;
            pitches = pitches.slice(1) || '.';
            if (tokenPos !== null) tokenPos++;
        }
        if (pitches.endsWith(']')) {
            if (pedalStart !== null) track.pedals.push([pedalStart, time + duration]);
            pedalStart = null;
            pitches = pitches.slice(0, -1) || '.';
        }
        if (pitches === '-') {
            if (lastEvent) lastEvent.duration += duration;
            pitches = null;
        }
        else if (pitches === '=') {
            pitches = lastPitches;
            positions = lastPitches?.map(() => srcPos);
        }
        else if (pitches === '.') {
            pitches = null;
        }
        else {
            let prev = null;
            const tied = [];
            const parts = pitches.split('-');
            let partStart = tokenPos;
            const partPos = parts.map(n => {
                if (partStart === null) return srcPos;
                const p = partStart;
                partStart += n.length + 1;
                return p;
            });
            pitches = parts.map((n, i) => {
                if (n[0] === '(' && n.at(-1) === ')') {
                    n = n.slice(1, -1);
                    tied.push(i);
                }
                if (track.isPerc) return parsePitch(n, key, true);
                const octave = n.match(/\d+$/)?.[0];
                if (i === 0) {
                    if (octave) lastOctave = octave;
                    else n += lastOctave;
                }
                else if (!octave && prev !== null) {
                    let p = parsePitch(n + '0', key);
                    if (p !== null)  {
                        while (p <= prev) p += 12;
                    }
                    return prev = p;
                }
                return prev = parsePitch(n, key);
            });
            if (pitches.includes(null)) {
                showError(`Invalid pitch "${slot.pitches}" at beat ${time}`);
                pitches = null;
            }
            else {
                const kept = [], keptPos = [];
                pitches.forEach((p, i) => {
                    const held = tied.includes(i) && track.events.findLast(e =>
                        e.time >= start && e.pitches.includes(p) && Math.abs(e.time + e.duration - time) < 1e-9);
                    if (!held) {
                        kept.push(p);
                        keptPos.push(partPos[i]);
                        return;
                    }
                    const j = held.pitches.indexOf(p);
                    const heldPos = held.positions?.[j] ?? null;
                    held.pitches = held.pitches.filter((q, k) => k !== j);
                    held.positions = held.positions?.filter((q, k) => k !== j);
                    track.events.push({time: held.time, duration: held.duration + duration, pitches: [p], positions: [heldPos], lyric: null});
                });
                pitches = kept;
                positions = keptPos;
            }
        }
        const lyric = slot.lyric === '.' ? null : slot.lyric;
        if (duration > 0 && pitches?.length) {
            const event = {time, duration, pitches, positions, lyric};
            track.events.push(event);
            lastEvent = event;
            lastPitches = pitches;
        }
        time += duration;
    });
    if (slots.barEnd) bars.push(time);
    slots.bars = bars;
    if (pedalStart !== null) track.pedals.push([pedalStart, time]);
}

function pedalDuration(track, event, pitch) {
    let end = event.time + event.duration;
    const next = track.events.reduce((m, f) =>
        f.time > event.time + 1e-9 && f.pitches.includes(pitch) ? Math.min(m, f.time) : m, Infinity);
    for (const [a, b] of track.pedals) {
        if (event.time < b - 1e-9 && end > a + 1e-9) end = Math.max(end, Math.min(b, next));
    }
    return end - event.time;
}

function parseNotation(text) {
    text = applyBeautify(text);
    const lines = [];
    let lineOffset = 0;
    text.split('\n').forEach(l => {
        if (l.trim() && !l.trim().startsWith('//')) lines.push({line: l, linePos: lineOffset});
        lineOffset += l.length + 1;
    });
    const sections = {};
    let currentSection = null, currentTrack = null, currentStart = null, currentSlots = null;
    let lastLength = '32', lastTempo = '120', lastKey = 'c4';
    for (const {line, linePos} of lines) {
        if (!line.startsWith('-') && !line.includes('.')) {
            const [name, lengthStr, tempoStr, keyStr] = line.split(/[\s:]+/).filter(p => p);
            if (lengthStr !== undefined && !/^[1-9]\d*$/.test(lengthStr)) {
                showError(`Invalid length "${lengthStr}" in section "${name}"`);
                break;
            }
            if (tempoStr !== undefined && !/^[1-9]\d*$/.test(tempoStr)) {
                showError(`Invalid tempo "${tempoStr}" in section "${name}"`);
                break;
            }
            if (keyStr !== undefined && !/^[a-g][sf]?\d*$/i.test(keyStr)) {
                showError(`Invalid key "${keyStr}" in section "${name}"`);
                break;
            }
            const length = parseFloat(lastLength = lengthStr ?? lastLength);
            const tempo = parseFloat(lastTempo = tempoStr ?? lastTempo);
            const key = parsePitch(lastKey = keyStr ?? lastKey, 60);
            sections[name] = {length, tempo, key, tracks: {}};
            currentSection = name;
            currentTrack = null;
        } 
        else if (line.startsWith('-') && !currentTrack) {
            const [name, instStr, gainStr, panStr] = line.substring(1).split(/[\s:]+/).filter(p => p);
            if (!sections[currentSection]) {
                showError(`No section for track "${name}"`);
                break;
            }
            if (instStr !== undefined && !(instStr.toLowerCase() in instMap)) {
                showError(`Invalid instrument "${instStr}" for track "${name}"`);
                break;
            }
            if (gainStr !== undefined && !/^\d*\.?\d+s?$/.test(gainStr)) {
                showError(`Invalid gain "${gainStr}" for track "${name}"`);
                break;
            }
            if (panStr !== undefined && !/^-?\d*\.?\d+$/.test(panStr)) {
                showError(`Invalid pan "${panStr}" for track "${name}"`);
                break;
            }
            const inst = instMap[(instStr ?? 'apiano').toLowerCase()];
            const isPerc = inst === 128;
            const gain = parseFloat(gainStr ?? 1);
            const pan  = parseFloat(panStr ?? 0);
            const solo = /s$/i.test(gainStr ?? '');
            sections[currentSection].tracks[name] = {inst, isPerc, gain, pan, solo, events: [], pedals: [], blocks: []};
        } 
        else if (!line.startsWith('-')) {
            const [trackPath, startStr] = line.split(/[\s:]+/).filter(t => t);
            const [secName, trkName] = trackPath.split('.');
            if (!sections[secName]?.tracks[trkName]) {
                showError(`Track "${secName}.${trkName}" not found`);
                break;
            }
            if (startStr !== undefined && !/^-?\d*\.?\d+$/.test(startStr)) {
                showError(`Invalid start "${startStr}" for track "${secName}.${trkName}"`);
                break;
            }
            if (parseFloat(startStr) < 0 && secName === Object.keys(sections)[0]) {
                showError(`Negative start "${startStr}" not allowed in first section "${secName}"`);
                break;
            }
            currentSection = secName;
            currentTrack = trkName;
            currentStart = parseFloat(startStr ?? 0);
            currentSlots = [];
        } 
        else {
            const tokenMatches = [...line.substring(1).matchAll(/[^\s|]+/g)];
            const tokens = tokenMatches.map(m => m[0]);
            if (tokens.length === 0) continue;
            const section = sections[currentSection];
            const track = section.tracks[currentTrack];
            const first = tokens.map(t => t.replace(/[\[\]]/g, '')).find(t => t !== '.' && t !== '-' && t != '=') ?? tokens[0];
            let field;
            if (/^\d*\.?\d+$/.test(first)) {
                field = 'duration';
            } 
            else if (/^[a-g][sf]?\d$/i.test(first.split('-')[0]) || track.isPerc) {
                field = 'pitches';
            } 
            else {
                field = 'lyric';
            }
            if (currentSlots.length === 0) {
                const duration = '1';
                const pitches = track.isPerc ? 'b' : 'c4';
                const lyric = null;
                currentSlots = tokens.map(() => ({ duration, pitches, lyric, pos: {}}));
                track.blocks.push(currentSlots);
            }
            // Remember where "|" was written: before slot k, or after the last slot
            for (const bar of line.substring(1).matchAll(/\|/g)) {
                const k = tokenMatches.filter(m => m.index < bar.index).length;
                if (k < currentSlots.length) currentSlots[k].barBefore = true;
                else if (k === currentSlots.length) currentSlots.barEnd = true;
            }
            tokens.slice(0, currentSlots.length).forEach((t, i) => {
                currentSlots[i][field] = t;
                currentSlots[i].pos[field] = linePos + 1 + tokenMatches[i].index;
            });
            buildEvents(track, currentStart, currentSlots, section.key);
        }
    }
    for (const sec of Object.values(sections)) {
        const tracks = Object.values(sec.tracks);
        if (tracks.some(t => t.solo)) {
            tracks.forEach(t => { if (!t.solo) t.gain = 0; });
        }
    }
    return sections;
}

// Play

function updateRuler() {
    const ruler = document.getElementById('timelineRuler');
    if (totalBeats === 0) {
        ruler.style.display = 'none';
        drawRoll();
        return;
    }
    ruler.style.display = '';
    const percentage = (playbackStartBeat / totalBeats) * 100;
    ruler.style.left = `${percentage}%`;
    drawRoll();
}

function renderTimeline() {
    const notation = document.getElementById('notation').value;
    const sections = parseNotation(notation);
    lastSections = sections;
    const timelineSections = document.getElementById('timelineSections');
    timelineSections.innerHTML = '';
    if (Object.keys(sections).length === 0) {
        timelineSections.innerHTML = '<div class="timeline-empty">No sections</div>';
        totalBeats = 0;
        refreshRoll();
        updateRuler();
        return;
    }
    totalBeats = Object.values(sections).reduce((sum, section) => sum + section.length, 0);
    Object.entries(sections).forEach(([name, section]) => {
        const sectionDiv = document.createElement('div');
        sectionDiv.className = 'timeline-section';
        sectionDiv.style.width = `${(section.length / totalBeats) * 100}%`;
        const bg = document.createElement('div');
        bg.className = 'timeline-section-bg';
        sectionDiv.appendChild(bg);
        const label = document.createElement('div');
        label.className = 'timeline-section-label';
        label.textContent = name;
        sectionDiv.appendChild(label);
        const beats = document.createElement('div');
        beats.className = 'timeline-section-beats';
        beats.textContent = section.length;
        sectionDiv.appendChild(beats);
        timelineSections.appendChild(sectionDiv);
    });
    refreshRoll();
    updateRuler();
}

function handleTimelineClick(e) {
    const timeline = document.getElementById('timeline');
    const rect = timeline.getBoundingClientRect();
    const clickX = e.clientX - rect.left;
    const percentage = clickX / rect.width;
    playbackStartBeat = Math.max(0, Math.min(totalBeats, percentage * totalBeats));
    if (!isPlaying) revealRollBeat(playbackStartBeat);
    updateRuler();
}

function buildTempoMap(sections) {
    const map = [];
    let beat = 0;
    let sec = 0;
    Object.values(sections).forEach(section => {
        const secPerBeat = 60 / section.tempo;
        map.push({ startBeat: beat, startSec: sec, secPerBeat });
        beat += section.length;
        sec += section.length * secPerBeat;
    });
    return map;
}

function findSegment(value, field) {
    let seg = tempoMap[0];
    for (const s of tempoMap) {
        if (value >= s[field]) seg = s;
        else break;
    }
    return seg;
}

function beatToSec(beat) {
    const seg = findSegment(beat, 'startBeat');
    return seg.startSec + (beat - seg.startBeat) * seg.secPerBeat;
}

function secToBeat(sec) {
    const seg = findSegment(sec, 'startSec');
    return seg.startBeat + (sec - seg.startSec) / seg.secPerBeat;
}

function animateRuler() {
    if (!isPlaying || !audioContext) {
        return;
    }
    const elapsedTime = audioContext.currentTime - playbackStartTime;
    const currentSec = beatToSec(playbackStartBeat) + elapsedTime;
    const currentBeat = Math.min(secToBeat(currentSec), totalBeats);
    const ruler = document.getElementById('timelineRuler');
    const percentage = (currentBeat / totalBeats) * 100;
    ruler.style.left = `${percentage}%`;
    rollPlayBeat = currentBeat;
    if (rollOpen) {
        revealRollBeat(currentBeat);
        drawRoll();
    }
    playbackAnimationId = requestAnimationFrame(animateRuler);
}

async function loadInstrument(programNumber, panValue = 0, isPerc = false, progress = '') {
    const key = `${isPerc ? 'perc' : programNumber}_${panValue}`;
    if (instruments[key]) return;
    const panner = audioContext.createStereoPanner();
    panner.pan.value = panValue;
    panner.connect(audioContext.destination);
    let url;
    if (isPerc) {
        url = 'https://hikarimusic.github.io/MuseLab/Percussion/percussion-mp3.js';
    } 
    else {
        const instName = instNames[programNumber].toLowerCase().replace(/[^a-z0-9\s]/g, '').trim().split(/\s+/).join('_');
        url = `https://hikarimusic.github.io/MuseLab/FluidR3_GM/${instName}-mp3.js`;
    }
    try {
        instruments[key] = await Soundfont.instrument(audioContext, url, { destination: panner });
    } 
    catch (e) {
        console.warn(`Failed to load ${instNames[programNumber]}, using apiano`);
        instruments[key] = await Soundfont.instrument(audioContext, 'acoustic_grand_piano', { destination: panner });
    }
}

function prepareAudioContext() {
    if (audioContext && (audioNeedsReset || audioContext.state === 'closed')) {
        audioContext.close().catch(() => {});
        audioContext = null;
        instruments = {};
    }
    audioNeedsReset = false;
    if (!audioContext) {
        audioContext = new (window.AudioContext || window.webkitAudioContext)();
    }
    return audioContext.resume().catch(() => {});
}

async function play() {
    const notation = document.getElementById('notation').value;
    const sections = parseNotation(notation);
    if (Object.keys(sections).length === 0) {
        showError('No sections found');
        return;
    }
    const resumed = prepareAudioContext();
    await Promise.race([resumed, new Promise(r => setTimeout(r, 1000))]);
    if (audioContext.state !== 'running') {
        audioNeedsReset = true;
        showError('Audio was interrupted. Tap Play again.');
        return;
    }
    document.getElementById('playBtn').style.display = 'none';
    document.getElementById('stopBtn').style.display = 'flex';
    isPlaying = true;
    const needed = new Map();
    for (const section of Object.values(sections)) {
        for (const track of Object.values(section.tracks)) {
            const key = `${track.isPerc ? 'perc' : track.inst}_${track.pan}`;
            if (!needed.has(key)) needed.set(key, track);
        }
    }
    let loaded = 0;
    showStatus(`Loading instruments (0/${needed.size})`);
    await Promise.all([...needed.values()].map(async track => {
        await loadInstrument(track.inst, track.pan, track.isPerc || false);
        showStatus(`Loading instruments (${++loaded}/${needed.size})`);
    }));
    hideStatus();
    tempoMap = buildTempoMap(sections);
    const startSec = beatToSec(playbackStartBeat);
    let sectionBeatStart = 0;
    Object.values(sections).forEach(section => {
        Object.values(section.tracks).forEach(track => {
            const key = `${track.isPerc ? 'perc' : track.inst}_${track.pan}`;
            const instrument = instruments[key];
            if (!instrument) return;
            track.events.forEach(event => {
                const eventBeat = sectionBeatStart + event.time;
                if (eventBeat < playbackStartBeat) return;
                const eventSec = beatToSec(eventBeat);
                const delay = eventSec - startSec;
                const timeout = setTimeout(() => {
                    if (isPlaying) {
                        event.pitches.forEach(pitch => {
                            const duration = beatToSec(eventBeat + pedalDuration(track, event, pitch)) - eventSec;
                            instrument.play(pitch, audioContext.currentTime, { duration, gain: track.gain });
                        });
                    }
                }, delay * 1000);
                scheduledNotes.push(timeout);
            });
        });
        sectionBeatStart += section.length;
    });
    const endTime = beatToSec(sectionBeatStart) - startSec;
    endTimeout = setTimeout(() => {
        if (isPlaying) stop(true);
    }, endTime * 1000);
    playbackStartTime = audioContext.currentTime;
    animateRuler();
}

function stop(autoStop = false) {
    isPlaying = false;
    scheduledNotes.forEach(timeout => clearTimeout(timeout));
    scheduledNotes = [];
    if (endTimeout) {
        clearTimeout(endTimeout);
        endTimeout = null;
    }
    if (playbackAnimationId) {
        cancelAnimationFrame(playbackAnimationId);
        playbackAnimationId = null;
    }
    if (autoStop) {
        playbackStartBeat = 0;
    }
    rollPlayBeat = null;
    revealRollBeat(playbackStartBeat);
    updateRuler();
    document.getElementById('playBtn').style.display = 'flex';
    document.getElementById('stopBtn').style.display = 'none';
}

// Piano Roll

let rollRowHeight = 14;
const ROLL_FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Roboto', sans-serif";
const ROLL_COLORS = ['#4ec9b0', '#569cd6', '#ce9178', '#dcdcaa', '#c586c0', '#9cdcfe', '#f48771', '#b5cea8', '#d7ba7d', '#6a9fb5'];
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const BLACK_KEYS = new Set([1, 3, 6, 8, 10]);
let rollOpen = false;
let rollData = null;
let rollBeatWidth = 40;
let rollCentered = false;
let rollPlayBeat = null;
let rollFrame = null;
let percLabels = null;
let lastSections = {};

function noteLabel(pitch, isPerc) {
    if (isPerc) {
        if (!percLabels) {
            percLabels = {};
            Object.entries(percMap).forEach(([k, v]) => {
                if (!percLabels[v] || k.length < percLabels[v].length) percLabels[v] = k;
            });
        }
        return percLabels[pitch] ?? String(pitch);
    }
    return NOTE_NAMES[pitch % 12] + (Math.floor(pitch / 12) - 1);
}

function buildRollData(sections) {
    const notes = [];
    const bounds = [];
    const tracks = new Map();
    const bars = new Set();
    let offset = 0;
    let endBeat = 0;
    Object.entries(sections).forEach(([secName, section]) => {
        bounds.push({name: secName, start: offset, length: section.length});
        // Undo the section key so notes sit at the pitch written in the notation
        const shift = section.key - 60;
        const hasSolo = Object.values(section.tracks).some(t => t.solo);
        Object.entries(section.tracks).forEach(([trkName, track]) => {
            // Register every track first so its colour stays the same when soloing
            if (!tracks.has(trkName)) {
                tracks.set(trkName, {color: ROLL_COLORS[tracks.size % ROLL_COLORS.length], muted: true, shown: false});
            }
            const info = tracks.get(trkName);
            track.blocks.forEach(block => block.bars?.forEach(b => bars.add(Math.round((offset + b) * 1e6) / 1e6)));
            // When a section has a soloed track, hide every other track in it
            if (hasSolo && !track.solo) return;
            info.shown = true;
            const muted = track.gain === 0;
            if (!muted) info.muted = false;
            track.events.forEach(e => e.pitches.forEach((p, j) => {
                const pitch = track.isPerc ? p : p - shift;
                if (pitch < 0 || pitch > 127) return;
                const start = offset + e.time;
                endBeat = Math.max(endBeat, start + e.duration);
                notes.push({start, duration: e.duration, pitch, color: info.color, muted, pos: e.positions?.[j] ?? null,
                    isPerc: track.isPerc, label: noteLabel(pitch, track.isPerc)});
            }));
        });
        offset += section.length;
    });
    return {notes, bounds, tracks, bars: [...bars], endBeat: Math.max(offset, endBeat)};
}

function updateRollSize() {
    const spacer = document.getElementById('rollSpacer');
    const beats = rollData ? rollData.endBeat : 0;
    spacer.style.width = `${beats * rollBeatWidth + 40}px`;
    spacer.style.height = `${128 * rollRowHeight}px`;
}

function updateRollLegend() {
    const legend = document.getElementById('rollLegend');
    legend.innerHTML = '';
    if (!rollData || rollData.tracks.size < 2) return;
    rollData.tracks.forEach((info, name) => {
        if (!info.shown) return;
        const item = document.createElement('div');
        item.className = 'roll-legend-item' + (info.muted ? ' muted' : '');
        const swatch = document.createElement('div');
        swatch.className = 'roll-legend-swatch';
        swatch.style.background = info.color;
        const label = document.createElement('span');
        label.textContent = name;
        item.append(swatch, label);
        legend.appendChild(item);
    });
}

function refreshRoll() {
    if (!rollOpen) return;
    rollData = buildRollData(lastSections);
    updateRollSize();
    updateRollLegend();
    const scroller = document.getElementById('rollScroller');
    if (!rollCentered && rollData.notes.length) {
        const melodic = rollData.notes.filter(n => !n.isPerc);
        const pool = melodic.length ? melodic : rollData.notes;
        let lo = 127, hi = 0;
        pool.forEach(n => { lo = Math.min(lo, n.pitch); hi = Math.max(hi, n.pitch); });
        const mid = (lo + hi) / 2;
        scroller.scrollTop = (127.5 - mid) * rollRowHeight - scroller.clientHeight / 2;
        rollCentered = true;
    }
    drawRoll();
}

function revealRollBeat(beat) {
    if (!rollOpen) return;
    const scroller = document.getElementById('rollScroller');
    const x = beat * rollBeatWidth;
    const w = scroller.clientWidth;
    if (x < scroller.scrollLeft || x > scroller.scrollLeft + w * 0.85) {
        scroller.scrollLeft = x - w * 0.15;
    }
}

function scheduleRollDraw() {
    if (rollFrame) return;
    rollFrame = requestAnimationFrame(() => {
        rollFrame = null;
        drawRoll();
    });
}

function drawRoll() {
    if (!rollOpen) return;
    const scroller = document.getElementById('rollScroller');
    const canvas = document.getElementById('rollCanvas');
    const w = scroller.clientWidth, h = scroller.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        canvas.style.width = `${w}px`;
        canvas.style.height = `${h}px`;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const sx = scroller.scrollLeft, sy = scroller.scrollTop, bw = rollBeatWidth;
    const rowY = p => (127 - p) * rollRowHeight - sy;
    const beatX = b => b * bw - sx;
    const bounds = rollData ? rollData.bounds : [];

    // Key rows: black keys darker, white keys lighter; stronger line at each B/C boundary
    const pHi = Math.min(127, 127 - Math.floor(sy / rollRowHeight));
    const pLo = Math.max(0, 127 - Math.ceil((sy + h) / rollRowHeight));
    for (let p = pLo; p <= pHi; p++) {
        const y = rowY(p);
        ctx.fillStyle = BLACK_KEYS.has(p % 12) ? '#232326' : '#2c2c30';
        ctx.fillRect(0, y, w, rollRowHeight);
        ctx.fillStyle = p % 12 === 0 ? '#3e3e45' : '#1d1d20';
        ctx.fillRect(0, y + rollRowHeight - 1, w, 1);
    }

    // Grid: thin beat lines, thick lines where "|" is written, accent line at section heads
    const vLine = (x, color, width) => {
        if (x < -width || x > w + width) return;
        ctx.fillStyle = color;
        ctx.fillRect(Math.round(x - width / 2), 0, width, h);
    };
    bounds.forEach(sec => {
        const first = Math.max(1, Math.floor(sx / bw - sec.start));
        const last = Math.min(sec.length - 1, Math.ceil((sx + w) / bw - sec.start));
        for (let i = first; i <= last; i++) vLine(beatX(sec.start + i), '#36363c', 1);
    });
    if (rollData) rollData.bars.forEach(b => vLine(beatX(b), '#4c4c55', 2));
    bounds.forEach(sec => vLine(beatX(sec.start), 'rgba(86, 156, 214, 0.7)', 2));
    if (bounds.length) {
        const end = bounds.at(-1);
        vLine(beatX(end.start + end.length), 'rgba(86, 156, 214, 0.7)', 2);
    }

    // Notes
    if (rollData) {
        ctx.textBaseline = 'middle';
        const fontSize = Math.max(8, Math.min(13, Math.round(rollRowHeight * 0.7)));
        const showLabels = rollRowHeight >= 10;
        ctx.font = `600 ${fontSize}px ${ROLL_FONT}`;
        ctx.lineWidth = 1;
        rollData.notes.forEach(n => {
            const x = beatX(n.start);
            const nw = Math.max(3, n.duration * bw - 1);
            if (x + nw < 0 || x > w) return;
            const y = rowY(n.pitch);
            if (y + rollRowHeight < 0 || y > h) return;
            ctx.globalAlpha = n.muted ? 0.3 : 1;
            ctx.fillStyle = n.color;
            ctx.beginPath();
            const pad = rollRowHeight >= 8 ? 1.5 : 0.5;
            if (ctx.roundRect) ctx.roundRect(x + 0.5, y + pad, nw, rollRowHeight - 2 * pad, 2);
            else ctx.rect(x + 0.5, y + pad, nw, rollRowHeight - 2 * pad);
            ctx.fill();
            ctx.strokeStyle = 'rgba(0, 0, 0, 0.5)';
            ctx.stroke();
            if (showLabels && nw >= 14) {
                ctx.save();
                ctx.beginPath();
                ctx.rect(x + 1, y, nw - 2, rollRowHeight);
                ctx.clip();
                ctx.fillStyle = '#1a1a1a';
                ctx.fillText(n.label, x + 3, y + rollRowHeight / 2 + 0.5);
                ctx.restore();
            }
        });
        ctx.globalAlpha = 1;
    }

    // Playhead (current position while playing, start position otherwise)
    const px = Math.round(beatX(rollPlayBeat ?? playbackStartBeat));
    if (px >= -2 && px <= w + 2) {
        ctx.fillStyle = '#4ec9b0';
        ctx.shadowColor = 'rgba(78, 201, 176, 0.6)';
        ctx.shadowBlur = 8;
        ctx.fillRect(px - 1, 0, 2, h);
        ctx.shadowBlur = 0;
    }
}

function toggleRoll() {
    const textarea = document.getElementById('notation');
    if (!rollOpen) {
        clearTimeout(timelineTimeout);
        skipBeautify = false;
        renderTimeline();
    }
    rollOpen = !rollOpen;
    textarea.style.display = rollOpen ? 'none' : '';
    document.getElementById('roll').classList.toggle('visible', rollOpen);
    document.getElementById('rollBtn').classList.toggle('active', rollOpen);
    if (rollOpen) {
        refreshRoll();
        revealRollBeat(rollPlayBeat ?? playbackStartBeat);
    }
    else textarea.focus();
}

// Save

function writeLen(value, bytes) {
    const out = [];
    if (bytes < 0) {
        out.push(value & 0x7f);
        while ((value >>>= 7) > 0) out.unshift((value & 0x7f) | 0x80);
    }
    else {
        for (let i = bytes-1; i >= 0; i--) out.push((value >>> (8 * i)) & 0xff);
    }
    return out;
}

function encodeTrack(events) {
    events.sort((a, b) => a.tick - b.tick || a.order - b.order);
    const data = [];
    let lastTick = 0;
    events.forEach(e => {
        data.push(...writeLen(e.tick - lastTick, -1), ...e.bytes);
        lastTick = e.tick;
    });
    data.push(0x00, 0xff, 0x2f, 0x00);
    return [...new TextEncoder().encode('MTrk'), ...writeLen(data.length, 4), ...data];
}

function buildMidi() {
    const notation = document.getElementById('notation').value;
    const sections = parseNotation(notation);
    if (Object.keys(sections).length === 0) {
        showError('No sections found');
        return;
    }
    const PPQ = 480;
    const keySharps = [0, -5, 2, -3, 4, -1, -6, 1, -4, 3, -2, 5];
    const enc = new TextEncoder();
    const offsets = {};
    let offset = 0;
    Object.entries(sections).forEach(([name, section]) => {
        offsets[name] = offset;
        offset += section.length;
    });
    const groupMap = new Map();
    Object.entries(sections).forEach(([secName, section]) => {
        Object.entries(section.tracks).forEach(([trkName, track]) => {
            if (!groupMap.has(trkName)) {
                groupMap.set(trkName, {name: trkName, inst: track.inst, isPerc: track.isPerc, isMain: false, parts: []});
            }
            const group = groupMap.get(trkName);
            group.parts.push({secName, track});
            if (track.events.some(e => e.lyric)) group.isMain = true;
        });
    });
    const groups = [...groupMap.values()].sort((a, b) => b.isMain - a.isMain || a.inst - b.inst);
    const data = [];
    data.push(...enc.encode('MThd'), ...writeLen(6, 4),
        ...writeLen(1, 2),
        ...writeLen(groups.length + 1, 2),
        ...writeLen(PPQ, 2));
    const conductor = [];
    Object.entries(sections).forEach(([name, section]) => {
        const tick = Math.round(offsets[name] * PPQ);
        conductor.push({tick, order: 0, bytes: [0xff, 0x51, 0x03, ...writeLen(Math.round(60000000 / section.tempo), 3)]});
        const text = enc.encode(name);
        conductor.push({tick, order: 2, bytes: [0xff, 0x06, ...writeLen(text.length, -1), ...text]});
    });
    data.push(...encodeTrack(conductor));
    let nextChannel = 0;
    groups.forEach(group => {
        let ch = 9;
        if (!group.isPerc) {
            ch = nextChannel;
            nextChannel = (nextChannel + 1) % 16;
            if (nextChannel === 9) nextChannel = 10;
        }
        const text = enc.encode(group.name);
        const events = [{tick: 0, order: 0, bytes: [0xff, 0x03, ...writeLen(text.length, -1), ...text]}];
        let lastSf, lastInst;
        const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
        group.parts.forEach(({secName, track}) => {
            const tick = Math.round(offsets[secName] * PPQ);
            if (!track.isPerc) {
                const sf = keySharps[((sections[secName].key % 12) + 12) % 12];
                const inst = clamp(track.inst, 0, 127);
                if (sf !== lastSf) events.push({tick, order: 0, bytes: [0xff, 0x59, 0x02, sf & 0xff, 0x00]});
                if (inst !== lastInst) events.push({tick, order: 0, bytes: [0xc0 | ch, inst]});
                lastSf = sf;
                lastInst = inst;
            }
            events.push({tick, order: 0, bytes: [0xb0 | ch, 7, clamp(Math.round(track.gain * 100), 0, 127)]});
            events.push({tick, order: 0, bytes: [0xb0 | ch, 10, clamp(Math.round((track.pan + 1) * 63.5), 0, 127)]});
            track.pedals.forEach(([a, b]) => {
                events.push({tick: Math.round((offsets[secName] + a) * PPQ), order: 2, bytes: [0xb0 | ch, 64, 127]});
                events.push({tick: Math.round((offsets[secName] + b) * PPQ), order: 1, bytes: [0xb0 | ch, 64, 0]});
            });
            track.events.forEach(e => {
                const on = Math.round((offsets[secName] + e.time) * PPQ);
                const off = Math.round((offsets[secName] + e.time + e.duration) * PPQ);
                e.pitches.forEach(p => {
                    const pitch = clamp(p, 0, 127);
                    events.push({tick: on, order: 3, bytes: [0x90 | ch, pitch, 100]});
                    events.push({tick: off, order: 1, bytes: [0x80 | ch, pitch, 0]});
                });
                if (e.lyric) {
                    const text = enc.encode(e.lyric);
                    events.push({tick: on, order: 2, bytes: [0xff, 0x05, ...writeLen(text.length, -1), ...text]});
                }
            });
        });
        data.push(...encodeTrack(events));
    });
    return new Uint8Array(data);
}

function encodeWav(buffer) {
    const ch = buffer.numberOfChannels, sr = buffer.sampleRate, n = buffer.length;
    const bytes = n * ch * 2;
    const view = new DataView(new ArrayBuffer(44 + bytes));
    view.setUint32(0, 0x52494646, false);
    view.setUint32(4, 36 + bytes, true);
    view.setUint32(8, 0x57415645, false);
    view.setUint32(12, 0x666d7420, false);
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, ch, true);
    view.setUint32(24, sr, true);
    view.setUint32(28, sr * ch * 2, true);
    view.setUint16(32, ch * 2, true);
    view.setUint16(34, 16, true);
    view.setUint32(36, 0x64617461, false);
    view.setUint32(40, bytes, true);
    const chans = [];
    for (let c = 0; c < ch; c++) {
        chans.push(buffer.getChannelData(c));
    }
    let peak = 0;
    for (let i = 0; i < n; i++) {
        for (let c = 0; c < ch; c++) {
            const a = Math.abs(chans[c][i]);
            if (a > peak) peak = a;
        }
    }
    const scale = peak > 1 ? 1 / peak : 1;
    let o = 44;
    for (let i = 0; i < n; i++) {
        for (let c = 0; c < ch; c++) {
            const s = Math.max(-1, Math.min(1, chans[c][i] * scale));
            view.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
            o += 2;
        }
    }
    return new Uint8Array(view.buffer);
}

async function loadPlayer(ctx, players, programNumber, panValue = 0, isPerc = false, progress = '') {
    const key = `${isPerc ? 'perc' : programNumber}_${panValue}`;
    if (players[key]) return;
    const panner = ctx.createStereoPanner();
    panner.pan.value = panValue;
    panner.connect(ctx.destination);
    let url;
    if (isPerc) {
        url = 'https://hikarimusic.github.io/MuseLab/Percussion/percussion-mp3.js';
    } 
    else {
        const instName = instNames[programNumber].toLowerCase().replace(/[^a-z0-9\s]/g, '').trim().split(/\s+/).join('_');
        url = `https://hikarimusic.github.io/MuseLab/FluidR3_GM/${instName}-mp3.js`;
    }
    try {
        players[key] = await Soundfont.instrument(ctx, url, { destination: panner });
    } 
    catch (e) {
        console.warn(`Failed to load ${instNames[programNumber]}, using apiano`);
        players[key] = await Soundfont.instrument(ctx, 'acoustic_grand_piano', { destination: panner });
    }
}

async function buildAudio() {
    const notation = document.getElementById('notation').value;
    const sections = parseNotation(notation);
    if (Object.keys(sections).length === 0) {
        showError('No sections found');
        return;
    }
    const sampleRate = 44100, tail = 2, step = 1, margin = 0.1;
    tempoMap = buildTempoMap(sections);
    const beats = Object.values(sections).reduce((sum, section) => sum + section.length, 0);
    const seconds = beatToSec(beats) + tail;
    const ctx = new OfflineAudioContext(2, Math.ceil(seconds * sampleRate), sampleRate);
    const players = {};
    const needed = new Map();
    for (const section of Object.values(sections)) {
        for (const track of Object.values(section.tracks)) {
            const key = `${track.isPerc ? 'perc' : track.inst}_${track.pan}`;
            if (!needed.has(key)) needed.set(key, track);
        }
    }
    let loaded = 0;
    showStatus(`Loading instruments (0/${needed.size})`);
    await Promise.all([...needed.values()].map(async track => {
        await loadPlayer(ctx, players, track.inst, track.pan, track.isPerc || false);
        showStatus(`Loading instruments (${++loaded}/${needed.size})`);
    }));
    const jobs = [];
    let sectionBeatStart = 0;
    Object.values(sections).forEach(section => {
        Object.values(section.tracks).forEach(track => {
            const key = `${track.isPerc ? 'perc' : track.inst}_${track.pan}`;
            const player = players[key];
            if (!player) return;
            track.events.forEach(event => {
                const eventBeat = sectionBeatStart + event.time;
                const eventSec = beatToSec(eventBeat);
                event.pitches.forEach(pitch => {
                    const duration = beatToSec(eventBeat + pedalDuration(track, event, pitch)) - eventSec;
                    jobs.push({ player, pitch, start: eventSec, duration, gain: track.gain });
                });
            });
        });
        sectionBeatStart += section.length;
    });
    jobs.sort((a, b) => a.start - b.start);
    let next = 0;
    const scheduleBefore = t => {
        while (next < jobs.length && jobs[next].start < t) {
            const job = jobs[next++];
            job.player.play(job.pitch, job.start, { duration: job.duration, gain: job.gain });
        }
    };
    scheduleBefore(step + margin);
    for (let t = step; t < seconds; t += step) {
        ctx.suspend(t).then(() => {
            scheduleBefore(t + step + margin);
            showStatus(`Rendering ${Math.round(100 * t / seconds)}%`);
            ctx.resume();
        });
    }
    showStatus('Rendering 0%');
    const buffer = await ctx.startRendering();
    showStatus('Encoding WAV...');
    await new Promise(r => setTimeout(r, 0));
    return encodeWav(buffer);
}

function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function getFileName() {
    return document.getElementById('fileName').value.trim()
        .replace(/\.(mid|midi|wav|txt)$/i, '')
        .replace(/[\\/:*?"<>|]/g, '_');
}

function updateSaveLabels() {
    const name = getFileName();
    document.querySelectorAll('.save-option').forEach(btn => {
        btn.querySelector('.save-desc').textContent = `${name}.${btn.dataset.ext}`;
    });
}

async function save(format) {
    if (isSaving) return;
    const notation = document.getElementById('notation').value;
    if (!notation.trim()) {
        showError('Nothing to save');
        return;
    }
    const name = getFileName();
    if (!name) {
        showError('Invalid file name');
        return;
    }
    hideError();
    isSaving = true;
    const buttons = document.querySelectorAll('.save-option');
    buttons.forEach(b => b.classList.add('busy'));
    try {
        let data, type, ext;
        if (format === 'text') {
            data = notation;
            type = 'text/plain';
            ext = 'txt';
        }
        else if (format === 'midi') {
            data = buildMidi();
            type = 'audio/midi';
            ext = 'mid';
        }
        else if (format === 'wave') {
            data = await buildAudio();
            type = 'audio/wav';
            ext = 'wav';
        }
        if (!data) return;
        downloadBlob(new Blob([data], { type }), `${name}.${ext}`);
        showStatus(`Saved ${name}.${ext}`);
        setTimeout(hideStatus, 2000);
        closePanels();
    }
    catch (e) {
        hideStatus();
        showError(`Could not save ${format}: ${e.message}`);
    }
    finally {
        isSaving = false;
        buttons.forEach(b => b.classList.remove('busy'));
    }
}

// Guide

function populateGuide() {
    const addItem = (list, label, codes, num) => {
        const p = document.createElement('p');
        const shortcuts = codes.map(c => `<code>${c}</code>`).join(', ');
        p.innerHTML = `${label}: ${shortcuts} <span class="midi-num">(${num})</span>`;
        list.appendChild(p);
    };
    const invert = map => {
        const out = {};
        Object.entries(map).forEach(([k, v]) => (out[v] ??= []).push(k));
        return out;
    };
    const instList = document.getElementById('instrumentList');
    const instCodes = invert(instMap);
    Object.entries(instNames).forEach(([num, name]) => {
        addItem(instList, name, instCodes[num] ?? [], num);
    });
    const pitchList = document.getElementById('pitchList');
    for (let octave = 0; octave <= 8; octave++) {
        Object.entries(pitchMap).forEach(([pitch, offset]) => {
            const num = (octave + 1) * 12 + offset;
            if (num > 127) return;
            const label = pitch[0].toUpperCase() + pitch.slice(1).replace('s', '#').replace('f', 'b') + octave;
            addItem(pitchList, label, [pitch + octave], num);
        });
    }
    const percList = document.getElementById('percussionList');
    const percCodes = invert(percMap);
    Object.entries(percNames).forEach(([num, name]) => {
        addItem(percList, name, percCodes[num] ?? [], num);
    });
}

// Example

async function loadExample(filepath) {
    try {
        const response = await fetch(filepath);
        const content = await response.text();
        document.getElementById('notation').value = content;
        saveNotation(content);
        rollCentered = false;
        document.getElementById('rollScroller').scrollLeft = 0;
        renderTimeline();
        closePanels();
    } catch (error) {
        showError(`Could not load example: ${error.message}`);
    }
}

function loadExampleFromUrl() {
    const params = new URLSearchParams(location.search);
    const name = params.get('example');
    if (!name) return;
    const file = `examples/${name}.txt`;
    const item = document.querySelector(`#exampleList .example-item[data-file="${CSS.escape(file)}"]`);
    if (item) loadExample(file);
    else showError(`Example "${name}" not found`);
    params.delete('example');
    history.replaceState(null, '', location.pathname);
}

// Events

document.getElementById('timeline').addEventListener('click', handleTimelineClick);

document.getElementById('timeline').addEventListener('mousemove', (e) => {
    if (totalBeats === 0) return;
    const tip = document.getElementById('timelineHover');
    const sec = e.target.closest('.timeline-section');
    if (!sec) return;
    const rect = sec.getBoundingClientRect();
    const len = +sec.querySelector('.timeline-section-beats').textContent;
    const beat = Math.max(0, Math.min(len, (e.clientX - rect.left) / rect.width * len));
    tip.textContent = +beat.toFixed(1);
    tip.style.left = `${e.clientX}px`;
    tip.style.top = `${e.clientY}px`;
    tip.classList.add('visible');
});

document.getElementById('timeline').addEventListener('mouseleave', () => {
    document.getElementById('timelineHover').classList.remove('visible');
});

document.getElementById('notation').addEventListener('input', (e) => {
    saveNotation(e.target.value);
    skipBeautify = e.inputType === 'historyUndo' || e.inputType === 'historyRedo';
    if (skipBeautify) e.target.setSelectionRange(e.target.selectionEnd, e.target.selectionEnd);
    hideError();
    clearTimeout(timelineTimeout);
    timelineTimeout = setTimeout(renderTimeline, 500);
});

document.getElementById('playBtn').addEventListener('click', play);

document.getElementById('stopBtn').addEventListener('click', () => stop());

document.getElementById('rollBtn').addEventListener('click', toggleRoll);

const rollScroller = document.getElementById('rollScroller');

rollScroller.addEventListener('scroll', scheduleRollDraw);

new ResizeObserver(scheduleRollDraw).observe(rollScroller);

rollScroller.addEventListener('wheel', (e) => {
    if (e.altKey) {
        e.preventDefault();
        const delta = e.deltaY || e.deltaX;
        const my = e.clientY - rollScroller.getBoundingClientRect().top;
        const row = (my + rollScroller.scrollTop) / rollRowHeight;
        rollRowHeight = Math.max(4, Math.min(40, rollRowHeight * Math.exp(-delta * 0.002)));
        updateRollSize();
        rollScroller.scrollTop = row * rollRowHeight - my;
        drawRoll();
        return;
    }
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    const mx = e.clientX - rollScroller.getBoundingClientRect().left;
    const beat = (mx + rollScroller.scrollLeft) / rollBeatWidth;
    rollBeatWidth = Math.max(8, Math.min(240, rollBeatWidth * Math.exp(-e.deltaY * 0.002)));
    updateRollSize();
    rollScroller.scrollLeft = beat * rollBeatWidth - mx;
    drawRoll();
}, { passive: false });

let rollPinch = null;

function rollTouchInfo(touches) {
    const rect = rollScroller.getBoundingClientRect();
    const [a, b] = touches;
    return {
        spanX: Math.abs(a.clientX - b.clientX),
        spanY: Math.abs(a.clientY - b.clientY),
        midX: (a.clientX + b.clientX) / 2 - rect.left,
        midY: (a.clientY + b.clientY) / 2 - rect.top,
    };
}

rollScroller.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 2) return;
    const t = rollTouchInfo(e.touches);
    rollPinch = {
        ...t,
        beatWidth: rollBeatWidth,
        rowHeight: rollRowHeight,
        beat: (t.midX + rollScroller.scrollLeft) / rollBeatWidth,
        row: (t.midY + rollScroller.scrollTop) / rollRowHeight,
    };
}, { passive: true });

rollScroller.addEventListener('touchmove', (e) => {
    if (!rollPinch || e.touches.length !== 2) return;
    if (e.cancelable) e.preventDefault();
    const t = rollTouchInfo(e.touches);
    // Only zoom an axis when the fingers started far enough apart on it, so a
    // mostly-horizontal pinch doesn't jitter the row height (and vice versa)
    if (rollPinch.spanX > 40) {
        rollBeatWidth = Math.max(8, Math.min(240, rollPinch.beatWidth * t.spanX / rollPinch.spanX));
    }
    if (rollPinch.spanY > 40) {
        rollRowHeight = Math.max(4, Math.min(40, rollPinch.rowHeight * t.spanY / rollPinch.spanY));
    }
    updateRollSize();
    rollScroller.scrollLeft = rollPinch.beat * rollBeatWidth - t.midX;
    rollScroller.scrollTop = rollPinch.row * rollRowHeight - t.midY;
    drawRoll();
}, { passive: false });

const endRollPinch = (e) => {
    if (e.touches.length < 2) rollPinch = null;
};
rollScroller.addEventListener('touchend', endRollPinch);
rollScroller.addEventListener('touchcancel', endRollPinch);

// Stop Safari from zooming the whole page when pinching the roll
rollScroller.addEventListener('gesturestart', (e) => e.preventDefault());
rollScroller.addEventListener('gesturechange', (e) => e.preventDefault());

function rollNoteAt(clientX, clientY) {
    if (!rollData) return null;
    const rect = rollScroller.getBoundingClientRect();
    const y = clientY - rect.top;
    const x = clientX - rect.left + rollScroller.scrollLeft;
    const pitch = 127 - Math.floor((y + rollScroller.scrollTop) / rollRowHeight);
    const slop = 3;
    // Search backwards so the note drawn on top wins
    for (let i = rollData.notes.length - 1; i >= 0; i--) {
        const n = rollData.notes[i];
        if (n.pitch !== pitch) continue;
        const x0 = n.start * rollBeatWidth;
        const x1 = x0 + Math.max(3, n.duration * rollBeatWidth - 1);
        if (x >= x0 - slop && x <= x1 + slop) return n;
    }
    return null;
}

function jumpToNotation(pos) {
    toggleRoll();
    const el = document.getElementById('notation');
    pos = Math.max(0, Math.min(pos, el.value.length));
    // Blur then focus so the browser scrolls the caret into view
    el.blur();
    el.setSelectionRange(pos, pos);
    el.focus();
}

rollScroller.addEventListener('click', (e) => {
    const note = rollNoteAt(e.clientX, e.clientY);
    if (note && note.pos !== null) {
        jumpToNotation(note.pos);
        return;
    }
    if (isPlaying || totalBeats === 0) return;
    const x = e.clientX - rollScroller.getBoundingClientRect().left + rollScroller.scrollLeft;
    playbackStartBeat = Math.max(0, Math.min(totalBeats, Math.round(x / rollBeatWidth)));
    updateRuler();
});

document.getElementById('saveBtn').addEventListener('click', () => {
    togglePanel('savePanel');
});

document.getElementById('fileName').addEventListener('input', (e) => {
    saveFileName(e.target.value);
    updateSaveLabels();
    hideError();
});

document.querySelectorAll('.save-option').forEach(btn => {
    btn.addEventListener('click', () => save(btn.dataset.format));
});

document.getElementById('guideBtn').addEventListener('click', () => {
    togglePanel('guidePanel');
});

document.getElementById('exampleBtn').addEventListener('click', () => {
    togglePanel('examplePanel');
});

document.querySelectorAll('#exampleList .example-item').forEach(item => {
    item.addEventListener('click', () => {
        const filepath = item.getAttribute('data-file');
        loadExample(filepath);
    });
});

document.addEventListener('keydown', (e) => {
    const modifier = e.ctrlKey || e.metaKey;
    if (modifier && e.key === 'Enter') {
        e.preventDefault();
        if (isPlaying) stop();
        else play();
        return;
    }
    if (modifier && e.key === 's') {
        e.preventDefault();
        togglePanel('savePanel');
        return;
    }
    if (modifier && e.key === 'g') {
        e.preventDefault();
        togglePanel('guidePanel');
        return;
    }
    if (modifier && (e.key === "'" || e.code === 'Quote')) {
        e.preventDefault();
        toggleRoll();
        return;
    }
    if (modifier && e.key === 'e') {
        e.preventDefault();
        togglePanel('examplePanel');
        return;
    }
    if (e.key === 'Escape') {
        closePanels();
        return;
    }
});

document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
        if (isPlaying) stop();
        if (audioContext && audioContext.state === 'running') {
            audioContext.suspend().catch(() => {});
        }
    }
});

document.getElementById('notation').value = loadNotation() ?? `a1: 10 90 d4
- main: flute 1
- guitar: dguit .2
- bass: ebassp .5
- strings: strings1 .5
- drum1: perc .5
- drum2: perc .2

a1.main: 0
- | .25 .25 .25 .25 | .5 .5 .25 .5 .75 .5 .25 .25 .25 .25 | .5 .5 .25 .5 .75 1.5 |
- |  f5   e   d   c |  g  g   g  a   g  .   f   e   d   c |  d  d   d  e   e   . |
a1.guitar: 1
- |          1 .5 .5          .5 1 .5 |          1 .5 .5         .5 1 .5 |
- | a2-e-g-c-e  =  =  f2-c-f-a-c =  = | g2-d-g-b-d  =  = c3-e-g-c-e =  = |
a1.bass: 1
- |  1 1 1 1 | 1 1  1 1 |
- | a1 = f = | g = c2 = |
a1.strings: 1
- |        2        2 |        2        2 |
- | a2-a-c-e f2-f-a-c | g2-g-b-d c3-g-c-e |
a1.drum1: 1
- | 1 1 .5 .5 1 | 1 1 .5 .5 1 |
- | b s  b  b s | b s  b  b s |
a1.drum2: 1
- |  1 .5 .5 .5 .5 .5 .5 | .5 .5 .5 .5 .5 .5 .5 .5 |
- | c1  - ho  - ho  - ho |  - ho  - ho  - ho  - ho |
`;

document.getElementById('fileName').value = loadFileName() ?? 'composition';

renderTimeline();

updateSaveLabels();

populateGuide();

loadExampleFromUrl();