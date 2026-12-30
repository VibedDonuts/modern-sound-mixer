// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// PipeWire / PulseAudio controller via Cvc.MixerControl (100% async).
// Supports master output, microphone input, recording detection, Bluetooth/card
// profiles, device alias/hidden/favorite overrides, EasyEffects virtual device
// filtering, async pactl per-app output routing, stereo L/R balance, optional
// per-app amplification, and opt-in popup-only peak monitoring.

const Cvc = imports.gi.Cvc;
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Gtk = imports.gi.Gtk;
const Signals = imports.signals;

const DESKTOP_SOUND_SCHEMA = 'org.cinnamon.desktop.sound';
const AMPLIFIED_VOLUME_KEY = 'allow-amplified-volume';

const DEFAULT_VOLUME_NORM = 65536;
const AMPLIFIED_FACTOR = 1.5;
const MAGNETIC_SNAP_DELTA = 0.025;
const MUTE_THRESHOLD = 0.005;

const RECONNECT_BACKOFF_SECONDS = [1, 2, 4, 8, 16, 30];
const CONNECTING_WATCHDOG_SECONDS = 10;

const PEAK_DECAY_STEP = 0.04;
const PEAK_EMIT_MIN_MS = 45;

const KNOWN_ICON_OVERRIDES = {
    spotify: 'spotify',
    firefox: 'firefox',
    virtualbox: 'virtualbox',
    vbox: 'virtualbox',
    chromium: 'chromium',
    vlc: 'vlc',
    banshee: 'banshee'
};

const GENERIC_STREAM_NAMES = [
    'audiostream',
    'playback',
    'alsa plug-in'
];

const IGNORED_RECORDING_APPS = [
    'pavucontrol',
    'pwvucontrol',
    'pulseaudio volume control',
    'pipewire volume control',
    'cinnamon-settings',
    'modern sound mixer'
];

function _capitalize(text) {
    if (!text)
        return '';
    if (text.length === 1)
        return text.toUpperCase();
    return text.charAt(0).toUpperCase() + text.slice(1);
}

function _safeHasIcon(iconTheme, iconName) {
    if (!iconTheme || !iconName || typeof iconName !== 'string')
        return false;
    try {
        return iconTheme.has_icon(iconName);
    } catch (e) {
        return false;
    }
}

function _normalizeDisplayName(raw) {
    let trimmed = (raw || '').trim();
    if (!trimmed)
        return '';
    if (/^vbox$/i.test(trimmed))
        return 'VirtualBox';
    trimmed = trimmed.replace(/\bVBox\b/g, 'VirtualBox');
    if (trimmed.length > 1 && trimmed.charAt(0) === trimmed.charAt(0).toLowerCase())
        trimmed = _capitalize(trimmed);
    return trimmed;
}

function _extractAppIdName(appId) {
    if (!appId || typeof appId !== 'string')
        return '';
    let trimmed = appId.trim();
    if (!trimmed)
        return '';
    let parts = trimmed.split('.').filter(Boolean);
    const genericSuffixes = ['client', 'desktop', 'app'];
    while (parts.length >= 2 && genericSuffixes.indexOf(parts[parts.length - 1].toLowerCase()) !== -1)
        parts.pop();
    let last = parts[parts.length - 1] || trimmed;
    last = last.replace(/[_-]+/g, ' ').trim();
    return _capitalize(last);
}

function _getDefaultIconTheme() {
    try {
        return Gtk.IconTheme.get_default();
    } catch (e) {
        return null;
    }
}

var volumeToIconName = function(fraction, isMuted, allowAmplified) {
    if (isMuted || fraction < MUTE_THRESHOLD)
        return 'xsi-audio-volume-muted-symbolic';
    if (allowAmplified && fraction > 1.005)
        return 'xsi-audio-volume-overamplified-symbolic';
    if (fraction < 0.34)
        return 'xsi-audio-volume-low-symbolic';
    if (fraction < 0.67)
        return 'xsi-audio-volume-medium-symbolic';
    return 'xsi-audio-volume-high-symbolic';
};

var micVolumeToIconName = function(fraction, isMuted) {
    if (isMuted || fraction < MUTE_THRESHOLD)
        return 'xsi-microphone-sensitivity-muted-symbolic';
    if (fraction < 0.34)
        return 'xsi-microphone-sensitivity-low-symbolic';
    if (fraction < 0.67)
        return 'xsi-microphone-sensitivity-medium-symbolic';
    return 'xsi-microphone-sensitivity-high-symbolic';
};

var resolveOutputIconName = function(description, iconName) {
    let hay = `${description || ''} ${iconName || ''}`.toLowerCase();
    if (hay.indexOf('headset') !== -1)
        return 'xsi-audio-headset-symbolic';
    if (hay.indexOf('headphone') !== -1)
        return 'xsi-audio-headphones-symbolic';
    if (hay.indexOf('hdmi') !== -1 || hay.indexOf('displayport') !== -1 || hay.indexOf('card') !== -1)
        return 'xsi-audio-card-symbolic';
    return 'xsi-audio-speakers-symbolic';
};

var buildDeviceKey = function(kind, origin, description) {
    let k = (kind || 'output').toLowerCase();
    let o = (origin || '').trim();
    let d = (description || '').trim();
    return `${k}:${o}::${d}`;
};

var isEasyEffectsVirtualDevice = function(description, origin, name) {
    let hay = `${description || ''} ${origin || ''} ${name || ''}`;
    return /easyeffects|ee_soe|ee_sie/i.test(hay);
};

var applyDeviceOverrides = function(rawDevices, overridesList, hideEasyEffectsVirtual) {
    let overrideMap = new Map();
    if (Array.isArray(overridesList)) {
        for (let i = 0; i < overridesList.length; i++) {
            let row = overridesList[i];
            if (row && typeof row.deviceKey === 'string' && row.deviceKey.trim())
                overrideMap.set(row.deviceKey.trim(), row);
        }
    }

    let result = [];
    let nonEasyCount = 0;
    for (let i = 0; i < rawDevices.length; i++) {
        let dev = rawDevices[i];
        if (!isEasyEffectsVirtualDevice(dev.rawLabel || dev.description, dev.origin, dev.name))
            nonEasyCount++;
    }

    for (let i = 0; i < rawDevices.length; i++) {
        let dev = rawDevices[i];
        let rawLabel = dev.rawLabel || dev.description || dev.origin || 'Audio Device';
        let key = dev.deviceKey || buildDeviceKey(dev.kind || 'output', dev.origin, rawLabel);
        let ov = overrideMap.get(key) || null;
        let isEasyVirtual = isEasyEffectsVirtualDevice(rawLabel, dev.origin, dev.name);

        if (hideEasyEffectsVirtual && isEasyVirtual && !(dev.isActive && nonEasyCount === 0))
            continue;

        let hidden = Boolean(ov && ov.hidden);
        if (hidden && !dev.isActive)
            continue;

        let alias = ov && typeof ov.alias === 'string' ? ov.alias.trim() : '';
        let displayLabel = alias || rawLabel;
        let favorite = Boolean(ov && ov.favorite);

        result.push(Object.assign({}, dev, {
            deviceKey: key,
            rawLabel: rawLabel,
            displayLabel: displayLabel,
            alias: alias,
            hidden: hidden,
            favorite: favorite,
            isEasyEffectsVirtual: isEasyVirtual
        }));
    }

    return result;
};

var resolveStreamMeta = function(stream) {
    let id = stream && typeof stream.get_id === 'function' ? stream.get_id() : (stream ? stream.id : -1);
    let rawName = stream && stream.name ? String(stream.name).trim() : '';
    let rawDesc = stream && stream.description ? String(stream.description).trim() : '';
    let rawAppId = stream && stream.application_id ? String(stream.application_id).trim() : '';
    let rawIcon = stream && stream.icon_name ? String(stream.icon_name).trim() : '';

    let isGenericName = !rawName || GENERIC_STREAM_NAMES.indexOf(rawName.toLowerCase()) !== -1;

    let displayName = '';
    if (rawName && !isGenericName)
        displayName = _normalizeDisplayName(rawName);
    else if (rawDesc)
        displayName = _normalizeDisplayName(rawDesc);
    else if (rawAppId)
        displayName = _normalizeDisplayName(_extractAppIdName(rawAppId));
    else if (rawName)
        displayName = _normalizeDisplayName(rawName);
    else
        displayName = 'Unknown Application';

    let iconTheme = _getDefaultIconTheme();
    let iconName = 'xsi-audio-x-generic-symbolic';
    let isGenericIcon = true;

    let lowerName = `${rawName} ${displayName} ${rawAppId}`.toLowerCase();
    let matchedOverride = null;
    for (let key in KNOWN_ICON_OVERRIDES) {
        if (Object.prototype.hasOwnProperty.call(KNOWN_ICON_OVERRIDES, key) && lowerName.indexOf(key) !== -1) {
            matchedOverride = KNOWN_ICON_OVERRIDES[key];
            break;
        }
    }

    let firstWord = rawName ? rawName.split(/\s+/)[0].toLowerCase().replace(/[^a-z0-9._-]/g, '') : '';
    let appIdSlug = rawAppId ? _extractAppIdName(rawAppId).toLowerCase().replace(/\s+/g, '-') : '';

    if (matchedOverride && _safeHasIcon(iconTheme, matchedOverride)) {
        iconName = matchedOverride;
        isGenericIcon = false;
    } else if (rawIcon && rawIcon.toLowerCase() !== 'audio' && _safeHasIcon(iconTheme, rawIcon)) {
        iconName = rawIcon;
        isGenericIcon = false;
    } else if (rawAppId && _safeHasIcon(iconTheme, rawAppId)) {
        iconName = rawAppId;
        isGenericIcon = false;
    } else if (appIdSlug && _safeHasIcon(iconTheme, appIdSlug)) {
        iconName = appIdSlug;
        isGenericIcon = false;
    } else if (firstWord && _safeHasIcon(iconTheme, firstWord)) {
        iconName = firstWord;
        isGenericIcon = false;
    }

    return {
        id: id,
        displayName: displayName,
        iconName: iconName,
        isGenericIcon: isGenericIcon
    };
};

function _extractDeviceProfiles(device) {
    if (!device)
        return { activeProfile: '', profiles: [] };

    try {
        if (typeof device.should_profiles_be_hidden === 'function' && device.should_profiles_be_hidden())
            return { activeProfile: '', profiles: [] };
    } catch (e) {
        return { activeProfile: '', profiles: [] };
    }

    let activeProfile = '';
    try {
        activeProfile = (typeof device.get_active_profile === 'function' ? device.get_active_profile() : '') || '';
    } catch (e) {
        activeProfile = '';
    }

    let rawProfiles = [];
    try {
        rawProfiles = (typeof device.get_profiles === 'function' ? device.get_profiles() : []) || [];
    } catch (e) {
        rawProfiles = [];
    }

    if (rawProfiles.length < 2)
        return { activeProfile: activeProfile, profiles: [] };

    let profiles = [];
    for (let i = 0; i < rawProfiles.length; i++) {
        let p = rawProfiles[i];
        if (!p || !p.profile)
            continue;
        profiles.push({
            id: p.profile,
            label: p.human_profile || p.profile,
            isActive: p.profile === activeProfile
        });
    }

    return {
        activeProfile: activeProfile,
        profiles: profiles.length > 1 ? profiles : []
    };
}

function _parsePactlSinkInputRouting(stdout) {
    // Returns Map<sinkInputIndex (number), sinkIndex (number)>
    let map = new Map();
    if (!stdout || typeof stdout !== 'string')
        return map;

    let trimmed = stdout.trim();
    if (!trimmed)
        return map;

    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
        try {
            let parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) {
                for (let i = 0; i < parsed.length; i++) {
                    let item = parsed[i];
                    if (item && typeof item.index === 'number' && typeof item.sink === 'number')
                        map.set(item.index, item.sink);
                }
                return map;
            }
        } catch (e) {
            // Fall through to plain-text parsing
        }
    }

    let currentIdx = -1;
    let lines = trimmed.split('\n');
    for (let i = 0; i < lines.length; i++) {
        let line = lines[i];
        let headerMatch = line.match(/^Sink Input #(\d+)/i);
        if (headerMatch) {
            currentIdx = parseInt(headerMatch[1], 10);
            continue;
        }
        if (currentIdx >= 0) {
            let sinkMatch = line.match(/^\s*Sink:\s*(\d+)/i);
            if (sinkMatch) {
                map.set(currentIdx, parseInt(sinkMatch[1], 10));
                currentIdx = -1;
            }
        }
    }
    return map;
}

var AudioController = class AudioController {
    constructor(options) {
        let opts = options || {};
        this._clientName = opts.clientName || 'Modern Sound Mixer';
        this._syncSystemOveramplification = opts.syncSystemOveramplification !== undefined
            ? Boolean(opts.syncSystemOveramplification)
            : true;
        this._localAllowAmplified = Boolean(opts.allowAmplifiedVolume);
        this._allowAppAmplified = Boolean(opts.allowAppAmplifiedVolume);
        this._magnetic100Snap = opts.magnetic100Snap !== undefined
            ? Boolean(opts.magnetic100Snap)
            : true;
        this._deviceOverrides = Array.isArray(opts.deviceOverrides) ? opts.deviceOverrides.slice() : [];
        this._hideEasyEffectsVirtual = opts.hideEasyEffectsVirtualDevices !== undefined
            ? Boolean(opts.hideEasyEffectsVirtualDevices)
            : true;

        this._control = null;
        this._controlSignalIds = [];
        this._soundSettings = null;
        this._soundSettingsSignalId = 0;

        this._defaultSink = null;
        this._defaultSinkSignalIds = [];
        this._activeOutputId = null;

        this._defaultSource = null;
        this._defaultSourceSignalIds = [];
        this._activeInputId = null;

        this._outputs = new Map();
        this._inputs = new Map();
        this._streams = new Map();
        this._recordingStreams = new Map();
        this._metaWatches = new Map();

        this._streamSinkIndexMap = new Map(); // sinkInput.index -> sink.index
        this._routingRefreshInFlight = false;
        this._pactlBin = GLib.find_program_in_path('pactl');
        this._cancellable = new Gio.Cancellable();
        this._procs = new Set();

        this._peakMonitoringActive = false;
        this._peakMonitors = new Map(); // key -> { stream, sigId, lastPeak, lastEmitMs, targetType, targetId }

        this._volumeNorm = DEFAULT_VOLUME_NORM;
        this._volumeMax = DEFAULT_VOLUME_NORM;
        this._appVolumeMax = DEFAULT_VOLUME_NORM;
        this._allowAmplified = false;

        this._stateName = 'CLOSED';
        this._destroyed = false;

        this._reconnectAttempt = 0;
        this._reconnectTimerId = 0;
        this._watchdogTimerId = 0;
    }

    start() {
        if (this._destroyed || this._control)
            return;

        try {
            this._soundSettings = new Gio.Settings({ schema_id: DESKTOP_SOUND_SCHEMA });
            this._soundSettingsSignalId = this._soundSettings.connect(
                'changed::' + AMPLIFIED_VOLUME_KEY,
                () => this._recomputeAmplification(true)
            );
        } catch (e) {
            this._soundSettings = null;
            this._soundSettingsSignalId = 0;
        }

        this._recomputeAmplification(false);
        this._createAndOpenControl();
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;

        this._peakMonitoringActive = false;
        this._stopAllPeakMonitors();
        this._cancelTimers();

        for (let proc of this._procs) {
            try {
                proc.force_exit();
            } catch (e) {
                // ignore
            }
        }
        this._procs.clear();

        if (this._cancellable) {
            try {
                this._cancellable.cancel();
            } catch (e) {
                // ignore
            }
            this._cancellable = null;
        }

        this._disconnectSoundSettings();
        this._teardownControl();

        this._clearAllMetaWatches();
        this._outputs.clear();
        this._inputs.clear();
        this._streams.clear();
        this._recordingStreams.clear();
        this._streamSinkIndexMap.clear();
    }

    updateOptions(partial) {
        if (!partial || this._destroyed)
            return;

        let devicesChanged = false;
        let ampChanged = false;

        if (partial.syncSystemOveramplification !== undefined) {
            this._syncSystemOveramplification = Boolean(partial.syncSystemOveramplification);
            ampChanged = true;
        }
        if (partial.allowAmplifiedVolume !== undefined) {
            this._localAllowAmplified = Boolean(partial.allowAmplifiedVolume);
            ampChanged = true;
        }
        if (partial.allowAppAmplifiedVolume !== undefined) {
            this._allowAppAmplified = Boolean(partial.allowAppAmplifiedVolume);
            ampChanged = true;
        }
        if (partial.magnetic100Snap !== undefined)
            this._magnetic100Snap = Boolean(partial.magnetic100Snap);
        if (partial.deviceOverrides !== undefined) {
            this._deviceOverrides = Array.isArray(partial.deviceOverrides) ? partial.deviceOverrides.slice() : [];
            devicesChanged = true;
        }
        if (partial.hideEasyEffectsVirtualDevices !== undefined) {
            this._hideEasyEffectsVirtual = Boolean(partial.hideEasyEffectsVirtualDevices);
            devicesChanged = true;
        }

        if (ampChanged)
            this._recomputeAmplification(true);

        if (devicesChanged) {
            this.emit('outputs-changed', this.getOutputDevices());
            this.emit('inputs-changed', this.getInputDevices());
            this.emit('master-changed', this.getMasterState());
            this.emit('mic-changed', this.getMicState());
        }
    }

    isReady() {
        return !this._destroyed && this._control !== null && this._stateName === 'READY';
    }

    getVolumeNorm() {
        return this._volumeNorm;
    }

    getVolumeMax() {
        return this._volumeMax;
    }

    getAppVolumeMax() {
        return this._appVolumeMax;
    }

    isAmplifiedAllowed() {
        return this._allowAmplified;
    }

    isAppAmplifiedAllowed() {
        return this._allowAppAmplified;
    }

    getMarkPosition() {
        if (this._allowAmplified && this._volumeMax > this._volumeNorm && this._volumeNorm > 0)
            return this._volumeNorm / this._volumeMax;
        return 0;
    }

    getAppMarkPosition() {
        if (this._allowAppAmplified && this._appVolumeMax > this._volumeNorm && this._volumeNorm > 0)
            return this._volumeNorm / this._appVolumeMax;
        return 0;
    }

    _ensurePactlBin() {
        if (!this._pactlBin)
            this._pactlBin = GLib.find_program_in_path('pactl');
        return this._pactlBin;
    }

    isRoutingAvailable() {
        return Boolean(this._ensurePactlBin());
    }

    getDefaultSink() {
        return this._defaultSink;
    }

    getDefaultSource() {
        return this._defaultSource;
    }

    // ------------------------------------------------------------------
    // Stereo L/R balance (Cvc.ChannelMap)
    // ------------------------------------------------------------------

    canAdjustBalance() {
        if (!this.isReady() || !this._defaultSink)
            return false;
        try {
            let cmap = typeof this._defaultSink.get_channel_map === 'function'
                ? this._defaultSink.get_channel_map()
                : this._defaultSink.channel_map;
            return Boolean(cmap && typeof cmap.can_balance === 'function' && cmap.can_balance());
        } catch (e) {
            return false;
        }
    }

    getOutputBalance() {
        if (!this.canAdjustBalance())
            return 0;
        try {
            let cmap = typeof this._defaultSink.get_channel_map === 'function'
                ? this._defaultSink.get_channel_map()
                : this._defaultSink.channel_map;
            let val = cmap.get_balance();
            return Math.max(-100, Math.min(100, Math.round(val * 100)));
        } catch (e) {
            return 0;
        }
    }

    setOutputBalance(percent) {
        if (!this.canAdjustBalance())
            return false;
        let clamped = Math.max(-100, Math.min(100, Number(percent) || 0));
        try {
            let cmap = typeof this._defaultSink.get_channel_map === 'function'
                ? this._defaultSink.get_channel_map()
                : this._defaultSink.channel_map;
            cmap.set_balance(clamped / 100);
            this._defaultSink.push_volume();
            return true;
        } catch (e) {
            return false;
        }
    }

    // ------------------------------------------------------------------
    // Master Output State & Controls
    // ------------------------------------------------------------------

    _getDisplayLabelForEntry(kind, entry) {
        if (!entry)
            return '';
        let key = buildDeviceKey(kind, entry.origin, entry.description);
        for (let i = 0; i < this._deviceOverrides.length; i++) {
            let ov = this._deviceOverrides[i];
            if (ov && ov.deviceKey === key && typeof ov.alias === 'string' && ov.alias.trim())
                return ov.alias.trim();
        }
        return entry.description || entry.origin || '';
    }

    getMasterState() {
        let sink = this._defaultSink;
        let activeDevice = this._getActiveOutputEntry();
        let available = this.isReady() && sink !== null;
        let volume = available ? sink.volume : 0;
        let norm = this._volumeNorm || DEFAULT_VOLUME_NORM;
        let maxVol = this._volumeMax || norm;
        let fraction = available && norm > 0 ? Math.max(0, Math.min(volume / norm, maxVol / norm)) : 0;
        let sliderValue = available && maxVol > 0 ? Math.max(0, Math.min(volume / maxVol, 1)) : 0;
        let percent = Math.round(fraction * 100);
        let isMuted = available ? Boolean(sink.is_muted) : true;
        let iconName = volumeToIconName(fraction, isMuted, this._allowAmplified);

        let deviceName = '';
        if (activeDevice)
            deviceName = this._getDisplayLabelForEntry('output', activeDevice);
        else if (sink)
            deviceName = sink.description || sink.name || '';

        return {
            available: available,
            volume: volume,
            volumeNorm: norm,
            volumeMax: maxVol,
            fraction: fraction,
            sliderValue: sliderValue,
            percent: percent,
            isMuted: isMuted,
            iconName: iconName,
            deviceName: deviceName
        };
    }

    getOutputDevices() {
        let rawList = [];
        for (let entry of this._outputs.values()) {
            let profInfo = _extractDeviceProfiles(entry.device);
            rawList.push({
                id: entry.id,
                kind: 'output',
                device: entry.device,
                rawLabel: entry.description,
                description: entry.description,
                origin: entry.origin,
                name: entry.name,
                isActive: entry.id === this._activeOutputId,
                iconName: entry.iconName,
                activeProfile: profInfo.activeProfile,
                profiles: profInfo.profiles
            });
        }
        let filtered = applyDeviceOverrides(rawList, this._deviceOverrides, this._hideEasyEffectsVirtual);
        filtered.sort((a, b) => {
            let da = (a.displayLabel || '').toLowerCase();
            let db = (b.displayLabel || '').toLowerCase();
            if (da < db) return -1;
            if (da > db) return 1;
            return a.id - b.id;
        });
        return filtered;
    }

    // ------------------------------------------------------------------
    // Microphone / Input State & Controls
    // ------------------------------------------------------------------

    getMicState() {
        let source = this._defaultSource;
        let activeDevice = this._getActiveInputEntry();
        let available = this.isReady() && source !== null;
        let volume = available ? source.volume : 0;
        let norm = this._volumeNorm || DEFAULT_VOLUME_NORM;
        let fraction = available && norm > 0 ? Math.max(0, Math.min(volume / norm, 1)) : 0;
        let percent = Math.round(fraction * 100);
        let isMuted = available ? Boolean(source.is_muted) : true;
        let iconName = micVolumeToIconName(fraction, isMuted);
        let recordingCount = this._recordingStreams.size;
        let isRecording = recordingCount > 0;

        let deviceName = '';
        if (activeDevice)
            deviceName = this._getDisplayLabelForEntry('input', activeDevice);
        else if (source)
            deviceName = source.description || source.name || '';

        return {
            available: available,
            volume: volume,
            volumeNorm: norm,
            fraction: fraction,
            sliderValue: fraction,
            percent: percent,
            isMuted: isMuted,
            iconName: iconName,
            deviceName: deviceName,
            isRecording: isRecording,
            recordingCount: recordingCount
        };
    }

    getInputDevices() {
        let rawList = [];
        for (let entry of this._inputs.values()) {
            rawList.push({
                id: entry.id,
                kind: 'input',
                device: entry.device,
                rawLabel: entry.description,
                description: entry.description,
                origin: entry.origin,
                name: entry.name,
                isActive: entry.id === this._activeInputId,
                iconName: 'xsi-audio-input-microphone-symbolic'
            });
        }
        let filtered = applyDeviceOverrides(rawList, this._deviceOverrides, this._hideEasyEffectsVirtual);
        filtered.sort((a, b) => {
            let da = (a.displayLabel || '').toLowerCase();
            let db = (b.displayLabel || '').toLowerCase();
            if (da < db) return -1;
            if (da > db) return 1;
            return a.id - b.id;
        });
        return filtered;
    }

    getAllDetectedDevices() {
        let list = [];
        for (let entry of this._outputs.values()) {
            list.push({
                deviceKey: buildDeviceKey('output', entry.origin, entry.description),
                kind: 'output',
                rawLabel: entry.description,
                origin: entry.origin,
                description: entry.description
            });
        }
        for (let entry of this._inputs.values()) {
            list.push({
                deviceKey: buildDeviceKey('input', entry.origin, entry.description),
                kind: 'input',
                rawLabel: entry.description,
                origin: entry.origin,
                description: entry.description
            });
        }
        list.sort((a, b) => {
            if (a.kind !== b.kind) return a.kind === 'output' ? -1 : 1;
            return a.rawLabel.toLowerCase().localeCompare(b.rawLabel.toLowerCase());
        });
        return list;
    }

    getAppStreams() {
        let list = [];
        for (let entry of this._streams.values()) {
            list.push(this._buildStreamSnapshot(entry));
        }
        list.sort((a, b) => {
            let na = (a.displayName || '').toLowerCase();
            let nb = (b.displayName || '').toLowerCase();
            if (na < nb) return -1;
            if (na > nb) return 1;
            return a.id - b.id;
        });
        return list;
    }

    // ------------------------------------------------------------------
    // Mutators: Master, Mic, Devices, Profiles, Streams
    // ------------------------------------------------------------------

    setMasterFraction(sliderValue) {
        if (!this.isReady() || !this._defaultSink)
            return;

        let clamped = Math.max(0, Math.min(1, Number(sliderValue) || 0));
        let norm = this._volumeNorm || DEFAULT_VOLUME_NORM;
        let maxVol = this._volumeMax || norm;

        if (clamped < MUTE_THRESHOLD) {
            this._defaultSink.volume = 0;
            this._defaultSink.push_volume();
            if (!this._defaultSink.is_muted)
                this._defaultSink.change_is_muted(true);
            return;
        }

        let targetFraction = (clamped * maxVol) / norm;
        if (this._magnetic100Snap && Math.abs(targetFraction - 1.0) <= MAGNETIC_SNAP_DELTA)
            targetFraction = 1.0;

        let targetVolume = Math.max(0, Math.min(Math.round(targetFraction * norm), maxVol));
        this._defaultSink.volume = targetVolume;
        this._defaultSink.push_volume();
        if (this._defaultSink.is_muted)
            this._defaultSink.change_is_muted(false);
    }

    stepMasterVolume(deltaPercent) {
        if (!this.isReady() || !this._defaultSink)
            return;

        let norm = this._volumeNorm || DEFAULT_VOLUME_NORM;
        let maxVol = this._volumeMax || norm;
        let current = this._defaultSink.is_muted ? 0 : this._defaultSink.volume;
        let stepUnits = (Number(deltaPercent) / 100) * norm;
        let next = Math.max(0, Math.min(Math.round(current + stepUnits), maxVol));

        if (this._magnetic100Snap) {
            let nextFraction = next / norm;
            if (Math.abs(nextFraction - 1.0) <= MAGNETIC_SNAP_DELTA)
                next = norm;
        }

        if (next <= Math.round(MUTE_THRESHOLD * norm)) {
            this._defaultSink.volume = 0;
            this._defaultSink.push_volume();
            if (!this._defaultSink.is_muted)
                this._defaultSink.change_is_muted(true);
            return;
        }

        this._defaultSink.volume = next;
        this._defaultSink.push_volume();
        if (deltaPercent > 0 && this._defaultSink.is_muted)
            this._defaultSink.change_is_muted(false);
    }

    toggleMasterMute() {
        if (!this.isReady() || !this._defaultSink)
            return;
        this.setMasterMuted(!this._defaultSink.is_muted);
    }

    setMasterMuted(muted) {
        if (!this.isReady() || !this._defaultSink)
            return;
        let wantMuted = Boolean(muted);
        if (Boolean(this._defaultSink.is_muted) !== wantMuted)
            this._defaultSink.change_is_muted(wantMuted);
    }

    setMicFraction(sliderValue) {
        if (!this.isReady() || !this._defaultSource)
            return;
        let norm = this._volumeNorm || DEFAULT_VOLUME_NORM;
        let clamped = Math.max(0, Math.min(1, Number(sliderValue) || 0));

        if (clamped < MUTE_THRESHOLD) {
            this._defaultSource.volume = 0;
            this._defaultSource.push_volume();
            if (!this._defaultSource.is_muted)
                this._defaultSource.change_is_muted(true);
            return;
        }

        let targetVolume = Math.max(0, Math.min(Math.round(clamped * norm), norm));
        this._defaultSource.volume = targetVolume;
        this._defaultSource.push_volume();
        if (this._defaultSource.is_muted)
            this._defaultSource.change_is_muted(false);
    }

    toggleMicMute() {
        if (!this.isReady() || !this._defaultSource)
            return;
        this.setMicMuted(!this._defaultSource.is_muted);
    }

    setMicMuted(muted) {
        if (!this.isReady() || !this._defaultSource)
            return;
        let wantMuted = Boolean(muted);
        if (Boolean(this._defaultSource.is_muted) !== wantMuted)
            this._defaultSource.change_is_muted(wantMuted);
    }

    selectOutputDevice(deviceId) {
        if (!this.isReady() || !this._control)
            return false;

        let entry = this._outputs.get(deviceId);
        let uiDevice = entry ? entry.device : null;
        if (!uiDevice) {
            try {
                uiDevice = this._control.lookup_output_id(deviceId);
            } catch (e) {
                uiDevice = null;
            }
        }
        if (!uiDevice)
            return false;

        try {
            this._control.change_output(uiDevice);
            return true;
        } catch (e) {
            global.logError(`modern-sound-mixer: failed to switch output ${deviceId}: ${e}`);
            return false;
        }
    }

    selectNextOutputDevice() {
        let devices = this.getOutputDevices();
        if (devices.length < 2)
            return { switched: false, device: null };

        let favorites = devices.filter(d => d.favorite);
        let pool = favorites.length >= 2 ? favorites : devices;

        let activeIndex = pool.findIndex(d => d.isActive);
        let nextIndex = activeIndex >= 0 ? (activeIndex + 1) % pool.length : 0;
        let target = pool[nextIndex];
        let ok = this.selectOutputDevice(target.id);
        return { switched: ok, device: ok ? target : null };
    }

    selectInputDevice(deviceId) {
        if (!this.isReady() || !this._control)
            return false;

        let entry = this._inputs.get(deviceId);
        let uiDevice = entry ? entry.device : null;
        if (!uiDevice) {
            try {
                uiDevice = this._control.lookup_input_id(deviceId);
            } catch (e) {
                uiDevice = null;
            }
        }
        if (!uiDevice)
            return false;

        try {
            this._control.change_input(uiDevice);
            return true;
        } catch (e) {
            global.logError(`modern-sound-mixer: failed to switch input ${deviceId}: ${e}`);
            return false;
        }
    }

    selectNextInputDevice() {
        let devices = this.getInputDevices();
        if (devices.length < 2)
            return { switched: false, device: null };

        let favorites = devices.filter(d => d.favorite);
        let pool = favorites.length >= 2 ? favorites : devices;

        let activeIndex = pool.findIndex(d => d.isActive);
        let nextIndex = activeIndex >= 0 ? (activeIndex + 1) % pool.length : 0;
        let target = pool[nextIndex];
        let ok = this.selectInputDevice(target.id);
        return { switched: ok, device: ok ? target : null };
    }

    selectDeviceProfile(deviceId, profileId) {
        if (!this.isReady() || !this._control || !profileId)
            return false;

        let entry = this._outputs.get(deviceId);
        let uiDevice = entry ? entry.device : null;
        if (!uiDevice) {
            try {
                uiDevice = this._control.lookup_output_id(deviceId);
            } catch (e) {
                uiDevice = null;
            }
        }
        if (!uiDevice)
            return false;

        try {
            this._control.change_profile_on_selected_device(uiDevice, profileId);
            this.emit('outputs-changed', this.getOutputDevices());
            return true;
        } catch (e) {
            global.logError(`modern-sound-mixer: failed to change profile on ${deviceId}: ${e}`);
            return false;
        }
    }

    setStreamFraction(streamId, sliderValue) {
        let entry = this._streams.get(streamId);
        if (!entry || !entry.stream || !this.isReady())
            return;

        let stream = entry.stream;
        let norm = this._volumeNorm || DEFAULT_VOLUME_NORM;
        let maxVol = this._appVolumeMax || norm;
        let clamped = Math.max(0, Math.min(1, Number(sliderValue) || 0));

        if (clamped <= MUTE_THRESHOLD) {
            stream.volume = 0;
            stream.push_volume();
            if (!stream.is_muted)
                stream.change_is_muted(true);
            return;
        }

        let targetFraction = (clamped * maxVol) / norm;
        if (this._allowAppAmplified && this._magnetic100Snap && Math.abs(targetFraction - 1.0) <= MAGNETIC_SNAP_DELTA)
            targetFraction = 1.0;

        let targetVolume = Math.max(0, Math.min(Math.round(targetFraction * norm), maxVol));
        stream.volume = targetVolume;
        stream.push_volume();
        if (stream.is_muted)
            stream.change_is_muted(false);
    }

    toggleStreamMute(streamId) {
        let entry = this._streams.get(streamId);
        if (!entry || !entry.stream || !this.isReady())
            return;
        this.setStreamMuted(streamId, !entry.stream.is_muted);
    }

    setStreamMuted(streamId, muted) {
        let entry = this._streams.get(streamId);
        if (!entry || !entry.stream || !this.isReady())
            return;
        let wantMuted = Boolean(muted);
        if (Boolean(entry.stream.is_muted) !== wantMuted)
            entry.stream.change_is_muted(wantMuted);
    }

    // ------------------------------------------------------------------
    // Async Per-App Output Routing (pactl move-sink-input)
    // ------------------------------------------------------------------

    _resolveSinkIndexForOutput(deviceId) {
        if (!this._control)
            return -1;
        let entry = this._outputs.get(deviceId);
        let uiDevice = entry ? entry.device : null;
        if (!uiDevice)
            return -1;

        try {
            let sinkStream = this._control.get_stream_from_device(uiDevice);
            if (sinkStream && typeof sinkStream.get_index === 'function')
                return sinkStream.get_index();
            if (sinkStream && typeof sinkStream.index === 'number')
                return sinkStream.index;
        } catch (e) {
            // fallback below
        }

        try {
            let targetStreamId = typeof uiDevice.get_stream_id === 'function'
                ? uiDevice.get_stream_id()
                : uiDevice.stream_id;
            let sinks = this._control.get_sinks() || [];
            for (let i = 0; i < sinks.length; i++) {
                let s = sinks[i];
                let sid = typeof s.get_id === 'function' ? s.get_id() : s.id;
                if (sid === targetStreamId)
                    return typeof s.get_index === 'function' ? s.get_index() : s.index;
            }
        } catch (e) {
            // ignore
        }
        return -1;
    }

    _resolveOutputIdForSinkIndex(sinkIndex) {
        if (typeof sinkIndex !== 'number' || sinkIndex < 0)
            return null;
        for (let [devId] of this._outputs.entries()) {
            if (this._resolveSinkIndexForOutput(devId) === sinkIndex)
                return devId;
        }
        return null;
    }

    refreshStreamRouting() {
        let pactlBin = this._ensurePactlBin();
        if (this._destroyed || !pactlBin || this._routingRefreshInFlight)
            return;
        this._routingRefreshInFlight = true;

        try {
            let proc = Gio.Subprocess.new(
                [pactlBin, '-f', 'json', 'list', 'sink-inputs'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            );
            this._procs.add(proc);
            proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
                this._procs.delete(p);
                if (this._destroyed) {
                    this._routingRefreshInFlight = false;
                    return;
                }
                try {
                    let [, stdout] = p.communicate_utf8_finish(res);
                    if (!p.get_successful()) {
                        this._refreshStreamRoutingPlainFallback();
                        return;
                    }
                    this._routingRefreshInFlight = false;
                    this._applyRoutingMap(_parsePactlSinkInputRouting(stdout));
                } catch (e) {
                    this._routingRefreshInFlight = false;
                    // ignore cancellation
                }
            });
        } catch (e) {
            this._routingRefreshInFlight = false;
        }
    }

    _refreshStreamRoutingPlainFallback() {
        let pactlBin = this._ensurePactlBin();
        if (this._destroyed || !pactlBin) {
            this._routingRefreshInFlight = false;
            return;
        }
        try {
            let proc = Gio.Subprocess.new(
                [pactlBin, 'list', 'sink-inputs'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            );
            this._procs.add(proc);
            proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
                this._procs.delete(p);
                this._routingRefreshInFlight = false;
                if (this._destroyed)
                    return;
                try {
                    let [, stdout] = p.communicate_utf8_finish(res);
                    if (p.get_successful())
                        this._applyRoutingMap(_parsePactlSinkInputRouting(stdout));
                } catch (e) {
                    // ignore
                }
            });
        } catch (e) {
            this._routingRefreshInFlight = false;
        }
    }

    _applyRoutingMap(nextMap) {
        if (this._destroyed)
            return;
        this._streamSinkIndexMap = nextMap;
        for (let entry of this._streams.values()) {
            this.emit('stream-updated', this._buildStreamSnapshot(entry));
        }
    }

    moveStreamToOutput(streamId, deviceId) {
        let pactlBin = this._ensurePactlBin();
        if (this._destroyed || !pactlBin || !this.isReady())
            return false;

        let entry = this._streams.get(streamId);
        if (!entry || !entry.stream)
            return false;

        let streamIndex = typeof entry.stream.get_index === 'function'
            ? entry.stream.get_index()
            : entry.stream.index;
        let sinkIndex = this._resolveSinkIndexForOutput(deviceId);
        if (streamIndex < 0 || sinkIndex < 0)
            return false;

        try {
            let proc = Gio.Subprocess.new(
                [pactlBin, 'move-sink-input', String(streamIndex), String(sinkIndex)],
                Gio.SubprocessFlags.STDERR_SILENCE
            );
            this._procs.add(proc);
            proc.wait_async(this._cancellable, (p, res) => {
                this._procs.delete(p);
                if (this._destroyed)
                    return;
                try {
                    p.wait_finish(res);
                    if (p.get_successful() && this._streams.get(streamId) === entry && entry.stream) {
                        this._streamSinkIndexMap.set(streamIndex, sinkIndex);
                        this.emit('stream-updated', this._buildStreamSnapshot(entry));
                    }
                    this.refreshStreamRouting();
                } catch (e) {
                    // ignore
                }
            });
            return true;
        } catch (e) {
            return false;
        }
    }

    // ------------------------------------------------------------------
    // Opt-In Peak Monitors (strictly popup-open only)
    // ------------------------------------------------------------------

    setPeakMonitoringEnabled(enabled) {
        let want = Boolean(enabled);
        if (want === this._peakMonitoringActive)
            return;

        this._peakMonitoringActive = want;
        if (!want) {
            this._stopAllPeakMonitors();
            return;
        }

        if (!this.isReady())
            return;

        for (let entry of this._streams.values()) {
            this._attachPeakMonitor('stream', entry.id, entry.stream);
        }
        if (this._defaultSource)
            this._attachPeakMonitor('mic', 'mic', this._defaultSource);
    }

    _attachPeakMonitor(targetType, targetId, stream) {
        if (this._destroyed || !this._peakMonitoringActive || !stream)
            return;
        if (typeof stream.create_monitor !== 'function')
            return;

        let key = `${targetType}:${targetId}`;
        if (this._peakMonitors.has(key))
            return;

        let monitorEntry = {
            stream: stream,
            sigId: 0,
            lastPeak: 0,
            lastEmitMs: 0,
            targetType: targetType,
            targetId: targetId
        };

        try {
            stream.create_monitor();
            monitorEntry.sigId = stream.connect('monitor-update', (s, value) => {
                if (this._destroyed || !this._peakMonitoringActive)
                    return;
                let v = Math.max(0, Math.min(1, Number(value) || 0));
                if (monitorEntry.lastPeak >= PEAK_DECAY_STEP && v < monitorEntry.lastPeak - PEAK_DECAY_STEP)
                    v = monitorEntry.lastPeak - PEAK_DECAY_STEP;
                monitorEntry.lastPeak = v;

                let nowMs = Math.floor(GLib.get_monotonic_time() / 1000);
                if (nowMs - monitorEntry.lastEmitMs < PEAK_EMIT_MIN_MS && v > 0.01)
                    return;
                monitorEntry.lastEmitMs = nowMs;
                this.emit('peak-updated', targetType, targetId, v);
            });
            this._peakMonitors.set(key, monitorEntry);
        } catch (e) {
            if (monitorEntry.sigId) {
                try { stream.disconnect(monitorEntry.sigId); } catch (err) {}
            }
            try { stream.remove_monitor(); } catch (err) {}
        }
    }

    _detachPeakMonitor(targetType, targetId) {
        let key = `${targetType}:${targetId}`;
        let entry = this._peakMonitors.get(key);
        if (!entry)
            return;
        this._peakMonitors.delete(key);

        if (entry.stream) {
            if (entry.sigId) {
                try { entry.stream.disconnect(entry.sigId); } catch (e) {}
            }
            try { entry.stream.remove_monitor(); } catch (e) {}
        }
    }

    _stopAllPeakMonitors() {
        let entries = Array.from(this._peakMonitors.values());
        this._peakMonitors.clear();
        for (let i = 0; i < entries.length; i++) {
            let entry = entries[i];
            if (entry.stream) {
                if (entry.sigId) {
                    try { entry.stream.disconnect(entry.sigId); } catch (e) {}
                }
                try { entry.stream.remove_monitor(); } catch (e) {}
            }
        }
    }

    // ------------------------------------------------------------------
    // Cvc.MixerControl Lifecycle & Reconnect
    // ------------------------------------------------------------------

    _createAndOpenControl() {
        if (this._destroyed)
            return;

        this._teardownControl();

        let control = new Cvc.MixerControl({ name: this._clientName });
        this._control = control;

        try {
            let norm = control.get_vol_max_norm();
            if (norm > 0)
                this._volumeNorm = norm;
        } catch (e) {
            this._volumeNorm = DEFAULT_VOLUME_NORM;
        }
        this._recomputeAmplification(false);

        const connectControl = (sig, handler) => {
            let id = control.connect(sig, handler);
            this._controlSignalIds.push([control, id]);
        };

        connectControl('state-changed', (ctrl, state) => this._onStateChanged(ctrl, state));
        connectControl('output-added', (ctrl, id) => this._onOutputAdded(ctrl, id));
        connectControl('output-removed', (ctrl, id) => this._onOutputRemoved(ctrl, id));
        connectControl('active-output-update', (ctrl, id) => this._onActiveOutputUpdate(ctrl, id));
        connectControl('default-sink-changed', () => this._syncDefaultSink());
        connectControl('input-added', (ctrl, id) => this._onInputAdded(ctrl, id));
        connectControl('input-removed', (ctrl, id) => this._onInputRemoved(ctrl, id));
        connectControl('active-input-update', (ctrl, id) => this._onActiveInputUpdate(ctrl, id));
        connectControl('default-source-changed', () => this._syncDefaultSource());
        connectControl('stream-added', (ctrl, id) => this._onStreamAdded(ctrl, id));
        connectControl('stream-removed', (ctrl, id) => this._onStreamRemoved(ctrl, id));

        this._setStateName('CONNECTING');
        this._startWatchdog();

        try {
            control.open();
        } catch (e) {
            global.logError(`modern-sound-mixer: Cvc.MixerControl.open() failed: ${e}`);
            this._handleFailedState();
        }
    }

    _teardownControl() {
        this._stopAllPeakMonitors();
        this._disconnectDefaultSink();
        this._disconnectDefaultSource();
        this._clearAllStreams();
        this._clearAllMetaWatches();
        this._recordingStreams.clear();
        this._outputs.clear();
        this._inputs.clear();
        this._activeOutputId = null;
        this._activeInputId = null;

        if (this._control) {
            for (let i = 0; i < this._controlSignalIds.length; i++) {
                let [obj, sigId] = this._controlSignalIds[i];
                try {
                    obj.disconnect(sigId);
                } catch (e) {
                    // ignore if already disconnected
                }
            }
            this._controlSignalIds = [];

            try {
                this._control.close();
            } catch (e) {
                // ignore close errors during teardown
            }
            this._control = null;
        }
    }

    _disconnectSoundSettings() {
        if (this._soundSettings && this._soundSettingsSignalId) {
            try {
                this._soundSettings.disconnect(this._soundSettingsSignalId);
            } catch (e) {
                // ignore
            }
        }
        this._soundSettingsSignalId = 0;
        this._soundSettings = null;
    }

    _cancelTimers() {
        if (this._reconnectTimerId) {
            GLib.Source.remove(this._reconnectTimerId);
            this._reconnectTimerId = 0;
        }
        if (this._watchdogTimerId) {
            GLib.Source.remove(this._watchdogTimerId);
            this._watchdogTimerId = 0;
        }
    }

    _startWatchdog() {
        if (this._watchdogTimerId) {
            GLib.Source.remove(this._watchdogTimerId);
            this._watchdogTimerId = 0;
        }
        this._watchdogTimerId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            CONNECTING_WATCHDOG_SECONDS,
            () => {
                this._watchdogTimerId = 0;
                if (!this._destroyed && this._stateName === 'CONNECTING') {
                    global.logWarning('modern-sound-mixer: audio control stuck CONNECTING, recreating');
                    this._scheduleReconnect();
                }
                return GLib.SOURCE_REMOVE;
            }
        );
    }

    _cancelWatchdog() {
        if (this._watchdogTimerId) {
            GLib.Source.remove(this._watchdogTimerId);
            this._watchdogTimerId = 0;
        }
    }

    _scheduleReconnect() {
        if (this._destroyed || this._reconnectTimerId)
            return;

        let idx = Math.min(this._reconnectAttempt, RECONNECT_BACKOFF_SECONDS.length - 1);
        let delay = RECONNECT_BACKOFF_SECONDS[idx];
        if (this._reconnectAttempt === RECONNECT_BACKOFF_SECONDS.length) {
            global.logWarning(`modern-sound-mixer: continuing reconnect retries every ${delay}s`);
        }
        this._reconnectAttempt += 1;

        this._reconnectTimerId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            delay,
            () => {
                this._reconnectTimerId = 0;
                if (!this._destroyed)
                    this._createAndOpenControl();
                return GLib.SOURCE_REMOVE;
            }
        );
    }

    _setStateName(name) {
        if (this._stateName === name)
            return;
        this._stateName = name;
        if (!this._destroyed)
            this.emit('state-changed', name);
    }

    _onStateChanged(control, state) {
        if (this._destroyed || control !== this._control)
            return;

        if (state === Cvc.MixerControlState.READY) {
            this._cancelWatchdog();
            if (this._reconnectTimerId) {
                GLib.Source.remove(this._reconnectTimerId);
                this._reconnectTimerId = 0;
            }
            this._reconnectAttempt = 0;

            try {
                let norm = control.get_vol_max_norm();
                if (norm > 0)
                    this._volumeNorm = norm;
            } catch (e) {
                // keep previous norm
            }
            this._recomputeAmplification(false);
            this._setStateName('READY');
            this._syncInitialState();
        } else if (state === Cvc.MixerControlState.CONNECTING) {
            this._setStateName('CONNECTING');
            this._startWatchdog();
        } else if (state === Cvc.MixerControlState.FAILED) {
            this._handleFailedState();
        } else if (state === Cvc.MixerControlState.CLOSED) {
            this._handleFailedState();
        }
    }

    _handleFailedState() {
        this._cancelWatchdog();
        this._stopAllPeakMonitors();
        this._disconnectDefaultSink();
        this._disconnectDefaultSource();
        this._clearAllStreams();
        this._clearAllMetaWatches();
        this._recordingStreams.clear();
        this._outputs.clear();
        this._inputs.clear();
        this._activeOutputId = null;
        this._activeInputId = null;

        this._setStateName('FAILED');
        this.emit('outputs-changed', []);
        this.emit('inputs-changed', []);
        this.emit('master-changed', this.getMasterState());
        this.emit('mic-changed', this.getMicState());
        this.emit('recording-state-changed', false, 0);
        this._scheduleReconnect();
    }

    _syncInitialState() {
        if (!this._control || this._destroyed)
            return;

        this._syncDefaultSink();
        this._syncDefaultSource();

        if (this._activeOutputId === null && this._defaultSink) {
            try {
                let dev = this._control.lookup_device_from_stream(this._defaultSink);
                if (dev) {
                    this._registerOutputDevice(dev);
                    this._activeOutputId = dev.get_id();
                }
            } catch (e) {
                // ignore
            }
        }

        if (this._activeInputId === null && this._defaultSource) {
            try {
                let dev = this._control.lookup_device_from_stream(this._defaultSource);
                if (dev) {
                    this._registerInputDevice(dev);
                    this._activeInputId = dev.get_id();
                }
            } catch (e) {
                // ignore
            }
        }

        try {
            let sinkInputs = this._control.get_sink_inputs() || [];
            for (let i = 0; i < sinkInputs.length; i++) {
                let s = sinkInputs[i];
                this._trackStream(s);
                if (s && s.is_virtual !== true && s.is_event_stream !== true) {
                    let sid = typeof s.get_id === 'function' ? s.get_id() : s.id;
                    if (!this._streams.has(sid))
                        this._watchStreamMeta(s, sid);
                }
            }
        } catch (e) {
            // ignore
        }

        try {
            let sourceOutputs = this._control.get_source_outputs() || [];
            for (let i = 0; i < sourceOutputs.length; i++) {
                let s = sourceOutputs[i];
                this._trackRecordingStream(s);
                if (s && s.is_virtual !== true && s.is_event_stream !== true) {
                    let sid = typeof s.get_id === 'function' ? s.get_id() : s.id;
                    this._watchStreamMeta(s, sid);
                }
            }
        } catch (e) {
            // ignore
        }

        this._clampStreamVolumes();
        this.emit('outputs-changed', this.getOutputDevices());
        this.emit('inputs-changed', this.getInputDevices());
        this.emit('master-changed', this.getMasterState());
        this.emit('mic-changed', this.getMicState());
        this.emit('recording-state-changed', this._recordingStreams.size > 0, this._recordingStreams.size);
        this.refreshStreamRouting();
    }

    _clampStreamVolumes() {
        let norm = this._volumeNorm || DEFAULT_VOLUME_NORM;
        if (!this._allowAmplified && this._defaultSink && this._defaultSink.volume > this._volumeMax) {
            this._defaultSink.volume = this._volumeMax;
            this._defaultSink.push_volume();
        }

        if (!this._allowAppAmplified) {
            for (let entry of this._streams.values()) {
                if (entry.stream && entry.stream.volume > norm) {
                    entry.stream.volume = norm;
                    entry.stream.push_volume();
                }
            }
        }
    }

    _recomputeAmplification(emitChanges) {
        let allowed = this._localAllowAmplified;
        if (this._syncSystemOveramplification && this._soundSettings) {
            try {
                allowed = this._soundSettings.get_boolean(AMPLIFIED_VOLUME_KEY);
            } catch (e) {
                allowed = false;
            }
        }

        let norm = this._volumeNorm || DEFAULT_VOLUME_NORM;
        let maxAmp = Math.round(norm * AMPLIFIED_FACTOR);
        if (this._control) {
            try {
                let ctrlMax = this._control.get_vol_max_amplified();
                if (ctrlMax > norm)
                    maxAmp = Math.min(maxAmp, ctrlMax);
            } catch (e) {
                // keep computed maxAmp
            }
        }

        this._allowAmplified = Boolean(allowed);
        this._volumeMax = this._allowAmplified ? maxAmp : norm;
        this._appVolumeMax = this._allowAppAmplified ? maxAmp : norm;

        this._clampStreamVolumes();

        if (emitChanges && !this._destroyed) {
            this.emit('amplification-changed', this._allowAmplified, this.getMarkPosition());
            this.emit('app-amplification-changed', this._allowAppAmplified, this.getAppMarkPosition());
            this.emit('master-changed', this.getMasterState());
            for (let entry of this._streams.values()) {
                this.emit('stream-updated', this._buildStreamSnapshot(entry));
            }
        }
    }

    _disconnectDefaultSink() {
        if (this._defaultSink) {
            for (let i = 0; i < this._defaultSinkSignalIds.length; i++) {
                let [obj, sigId] = this._defaultSinkSignalIds[i];
                try { obj.disconnect(sigId); } catch (e) {}
            }
        }
        this._defaultSinkSignalIds = [];
        this._defaultSink = null;
    }

    _syncDefaultSink() {
        if (!this._control || this._destroyed)
            return;

        let sink = null;
        try {
            sink = this._control.get_default_sink();
        } catch (e) {
            sink = null;
        }

        if (sink === this._defaultSink) {
            this.emit('master-changed', this.getMasterState());
            return;
        }

        this._disconnectDefaultSink();
        this._defaultSink = sink;

        if (sink) {
            if (!this._allowAmplified && sink.volume > this._volumeMax) {
                sink.volume = this._volumeMax;
                sink.push_volume();
            }
            let volId = sink.connect('notify::volume', () => {
                if (!this._destroyed)
                    this.emit('master-changed', this.getMasterState());
            });
            let muteId = sink.connect('notify::is-muted', () => {
                if (!this._destroyed)
                    this.emit('master-changed', this.getMasterState());
            });
            this._defaultSinkSignalIds.push([sink, volId], [sink, muteId]);
            try {
                let cmap = typeof sink.get_channel_map === 'function'
                    ? sink.get_channel_map()
                    : sink.channel_map;
                if (cmap && typeof cmap.connect === 'function') {
                    let balId = cmap.connect('volume-changed', () => {
                        if (!this._destroyed)
                            this.emit('balance-changed', this.getOutputBalance());
                    });
                    this._defaultSinkSignalIds.push([cmap, balId]);
                }
            } catch (e) {
                // ignore if channel map signal is unavailable
            }
        }

        if (!this._destroyed)
            this.emit('master-changed', this.getMasterState());
    }

    _disconnectDefaultSource() {
        this._detachPeakMonitor('mic', 'mic');
        if (this._defaultSource) {
            for (let i = 0; i < this._defaultSourceSignalIds.length; i++) {
                let [obj, sigId] = this._defaultSourceSignalIds[i];
                try { obj.disconnect(sigId); } catch (e) {}
            }
        }
        this._defaultSourceSignalIds = [];
        this._defaultSource = null;
    }

    _syncDefaultSource() {
        if (!this._control || this._destroyed)
            return;

        let source = null;
        try {
            source = this._control.get_default_source();
        } catch (e) {
            source = null;
        }

        if (source === this._defaultSource) {
            this.emit('mic-changed', this.getMicState());
            return;
        }

        this._disconnectDefaultSource();
        this._defaultSource = source;

        if (source) {
            let volId = source.connect('notify::volume', () => {
                if (!this._destroyed)
                    this.emit('mic-changed', this.getMicState());
            });
            let muteId = source.connect('notify::is-muted', () => {
                if (!this._destroyed)
                    this.emit('mic-changed', this.getMicState());
            });
            this._defaultSourceSignalIds.push([source, volId], [source, muteId]);

            if (this._peakMonitoringActive)
                this._attachPeakMonitor('mic', 'mic', source);
        }

        if (!this._destroyed)
            this.emit('mic-changed', this.getMicState());
    }

    _registerOutputDevice(device) {
        if (!device)
            return false;
        let id = device.get_id();
        let description = device.description || device.get_description() || 'Audio Output';
        let origin = device.origin || device.get_origin() || '';
        let rawIcon = device.icon_name || device.get_icon_name() || '';
        let iconName = resolveOutputIconName(`${description} ${origin}`, rawIcon);

        this._outputs.set(id, {
            id: id,
            device: device,
            description: description,
            origin: origin,
            name: description,
            iconName: iconName
        });
        return true;
    }

    _registerInputDevice(device) {
        if (!device)
            return false;
        let id = device.get_id();
        let description = device.description || device.get_description() || 'Microphone';
        let origin = device.origin || device.get_origin() || '';

        this._inputs.set(id, {
            id: id,
            device: device,
            description: description,
            origin: origin,
            name: description,
            iconName: 'xsi-audio-input-microphone-symbolic'
        });
        return true;
    }

    _getActiveOutputEntry() {
        if (this._activeOutputId === null)
            return null;
        return this._outputs.get(this._activeOutputId) || null;
    }

    _getActiveInputEntry() {
        if (this._activeInputId === null)
            return null;
        return this._inputs.get(this._activeInputId) || null;
    }

    _onOutputAdded(control, id) {
        if (this._destroyed || control !== this._control)
            return;
        let device = null;
        try {
            device = control.lookup_output_id(id);
        } catch (e) {
            device = null;
        }
        if (!this._registerOutputDevice(device))
            return;
        this.emit('outputs-changed', this.getOutputDevices());
    }

    _onOutputRemoved(control, id) {
        if (this._destroyed || control !== this._control)
            return;
        if (this._outputs.delete(id)) {
            if (this._activeOutputId === id)
                this._activeOutputId = null;
            this.emit('outputs-changed', this.getOutputDevices());
            this.emit('master-changed', this.getMasterState());
        }
    }

    _onActiveOutputUpdate(control, id) {
        if (this._destroyed || control !== this._control)
            return;
        this._activeOutputId = id;
        if (!this._outputs.has(id)) {
            try {
                let device = control.lookup_output_id(id);
                this._registerOutputDevice(device);
            } catch (e) {
                // ignore
            }
        }
        this._syncDefaultSink();
        this.emit('outputs-changed', this.getOutputDevices());
    }

    _onInputAdded(control, id) {
        if (this._destroyed || control !== this._control)
            return;
        let device = null;
        try {
            device = control.lookup_input_id(id);
        } catch (e) {
            device = null;
        }
        if (!this._registerInputDevice(device))
            return;
        this.emit('inputs-changed', this.getInputDevices());
    }

    _onInputRemoved(control, id) {
        if (this._destroyed || control !== this._control)
            return;
        if (this._inputs.delete(id)) {
            if (this._activeInputId === id)
                this._activeInputId = null;
            this.emit('inputs-changed', this.getInputDevices());
            this.emit('mic-changed', this.getMicState());
        }
    }

    _onActiveInputUpdate(control, id) {
        if (this._destroyed || control !== this._control)
            return;
        this._activeInputId = id;
        if (!this._inputs.has(id)) {
            try {
                let device = control.lookup_input_id(id);
                this._registerInputDevice(device);
            } catch (e) {
                // ignore
            }
        }
        this._syncDefaultSource();
        this.emit('inputs-changed', this.getInputDevices());
    }

    _shouldIncludeStream(stream) {
        if (!stream)
            return false;
        if (!(stream instanceof Cvc.MixerSinkInput))
            return false;
        if (stream.is_virtual === true)
            return false;
        if (stream.is_event_stream === true)
            return false;

        let appId = stream.application_id ? String(stream.application_id).trim() : '';
        if (appId === 'org.freedesktop.libcanberra')
            return false;

        let name = stream.name ? String(stream.name).trim() : '';
        if (name.toLowerCase() === 'muffin')
            return false;

        let desc = stream.description ? String(stream.description).trim() : '';
        if (!name && !desc && !appId)
            return false;

        return true;
    }

    _shouldIncludeRecordingStream(stream) {
        if (!stream)
            return false;
        if (!(stream instanceof Cvc.MixerSourceOutput))
            return false;
        if (stream.is_virtual === true)
            return false;
        if (stream.is_event_stream === true)
            return false;

        let name = (stream.name || '').toLowerCase();
        let desc = (stream.description || '').toLowerCase();
        let appId = (stream.application_id || '').toLowerCase();
        let hay = `${name} ${desc} ${appId}`;

        if (hay.indexOf('peak detect') !== -1 || hay.indexOf('monitor') !== -1)
            return false;
        for (let i = 0; i < IGNORED_RECORDING_APPS.length; i++) {
            if (hay.indexOf(IGNORED_RECORDING_APPS[i]) !== -1)
                return false;
        }
        return true;
    }

    _buildStreamSnapshot(entry) {
        let stream = entry.stream;
        let norm = this._volumeNorm || DEFAULT_VOLUME_NORM;
        let maxVol = this._appVolumeMax || norm;
        let volume = stream ? stream.volume : 0;
        let fraction = norm > 0 ? Math.max(0, Math.min(volume / norm, maxVol / norm)) : 0;
        let sliderValue = maxVol > 0 ? Math.max(0, Math.min(volume / maxVol, 1)) : 0;
        let percent = Math.round(fraction * 100);
        let isMuted = stream ? Boolean(stream.is_muted) : true;

        let streamIndex = stream && typeof stream.get_index === 'function'
            ? stream.get_index()
            : (stream ? stream.index : -1);
        let sinkIndex = this._streamSinkIndexMap.has(streamIndex)
            ? this._streamSinkIndexMap.get(streamIndex)
            : -1;
        let currentOutputId = this._resolveOutputIdForSinkIndex(sinkIndex);

        return {
            id: entry.id,
            stream: stream,
            streamIndex: streamIndex,
            sinkIndex: sinkIndex,
            currentOutputId: currentOutputId,
            displayName: entry.meta.displayName,
            iconName: entry.meta.iconName,
            isGenericIcon: entry.meta.isGenericIcon,
            fraction: fraction,
            sliderValue: sliderValue,
            percent: percent,
            isMuted: isMuted,
            allowAmplified: this._allowAppAmplified
        };
    }

    _trackStream(stream) {
        if (!this._shouldIncludeStream(stream))
            return;

        let id = stream.get_id();
        if (this._streams.has(id))
            return;

        let entry = {
            id: id,
            stream: stream,
            meta: resolveStreamMeta(stream),
            signalIds: []
        };

        const emitUpdate = (recomputeMeta) => {
            if (this._destroyed || !this._streams.has(id))
                return;
            if (recomputeMeta) {
                if (!this._shouldIncludeStream(stream)) {
                    this._untrackStream(id, true);
                    return;
                }
                entry.meta = resolveStreamMeta(stream);
            }
            this.emit('stream-updated', this._buildStreamSnapshot(entry));
        };

        const connectProp = (prop, recomputeMeta) => {
            let sigId = stream.connect(prop, () => emitUpdate(recomputeMeta));
            entry.signalIds.push([stream, sigId]);
        };

        connectProp('notify::volume', false);
        connectProp('notify::is-muted', false);
        connectProp('notify::name', true);
        connectProp('notify::description', true);
        connectProp('notify::icon-name', true);

        this._streams.set(id, entry);
        let norm = this._volumeNorm || DEFAULT_VOLUME_NORM;
        if (!this._allowAppAmplified && stream.volume > norm) {
            stream.volume = norm;
            stream.push_volume();
        }
        if (this._peakMonitoringActive)
            this._attachPeakMonitor('stream', id, stream);

        if (!this._destroyed)
            this.emit('stream-added', this._buildStreamSnapshot(entry));
        this.refreshStreamRouting();
    }

    _trackRecordingStream(stream) {
        if (!this._shouldIncludeRecordingStream(stream))
            return;
        let id = typeof stream.get_id === 'function' ? stream.get_id() : stream.id;
        if (this._recordingStreams.has(id))
            return;
        let prevCount = this._recordingStreams.size;
        this._recordingStreams.set(id, stream);
        if (!this._destroyed && this._recordingStreams.size !== prevCount) {
            this.emit('recording-state-changed', true, this._recordingStreams.size);
            this.emit('mic-changed', this.getMicState());
        }
    }

    _watchStreamMeta(stream, id) {
        if (!stream || this._metaWatches.has(id))
            return;
        let sigs = [];
        const props = ['notify::name', 'notify::description', 'notify::application-id'];
        for (let i = 0; i < props.length; i++) {
            try {
                let sigId = stream.connect(props[i], () => this._onStreamMetaChanged(stream, id));
                sigs.push([stream, sigId]);
            } catch (e) {
                // ignore if property is unsupported
            }
        }
        if (sigs.length > 0)
            this._metaWatches.set(id, sigs);
    }

    _unwatchStreamMeta(id) {
        let sigs = this._metaWatches.get(id);
        if (!sigs)
            return;
        for (let i = 0; i < sigs.length; i++) {
            let [obj, sigId] = sigs[i];
            try { obj.disconnect(sigId); } catch (e) {}
        }
        this._metaWatches.delete(id);
    }

    _clearAllMetaWatches() {
        let ids = Array.from(this._metaWatches.keys());
        for (let i = 0; i < ids.length; i++)
            this._unwatchStreamMeta(ids[i]);
    }

    _onStreamMetaChanged(stream, id) {
        if (this._destroyed || !stream)
            return;
        if (stream instanceof Cvc.MixerSinkInput) {
            if (!this._streams.has(id)) {
                this._trackStream(stream);
                if (this._streams.has(id))
                    this._unwatchStreamMeta(id);
            }
        } else if (stream instanceof Cvc.MixerSourceOutput) {
            let inc = this._shouldIncludeRecordingStream(stream);
            if (inc && !this._recordingStreams.has(id)) {
                this._trackRecordingStream(stream);
            } else if (!inc && this._recordingStreams.delete(id)) {
                this.emit('recording-state-changed', this._recordingStreams.size > 0, this._recordingStreams.size);
                this.emit('mic-changed', this.getMicState());
            }
        }
    }

    _untrackStream(id, emitSignal) {
        this._unwatchStreamMeta(id);
        this._detachPeakMonitor('stream', id);

        if (this._recordingStreams.delete(id) && emitSignal && !this._destroyed) {
            this.emit('recording-state-changed', this._recordingStreams.size > 0, this._recordingStreams.size);
            this.emit('mic-changed', this.getMicState());
        }

        let entry = this._streams.get(id);
        if (!entry)
            return;

        for (let i = 0; i < entry.signalIds.length; i++) {
            let [obj, sigId] = entry.signalIds[i];
            try { obj.disconnect(sigId); } catch (e) {}
        }
        entry.signalIds = [];
        this._streams.delete(id);

        if (emitSignal && !this._destroyed)
            this.emit('stream-removed', id);
    }

    _clearAllStreams() {
        let ids = Array.from(this._streams.keys());
        for (let i = 0; i < ids.length; i++) {
            this._untrackStream(ids[i], true);
        }
    }

    _onStreamAdded(control, id) {
        if (this._destroyed || control !== this._control)
            return;

        let stream = null;
        try {
            stream = control.lookup_stream_id(id);
        } catch (e) {
            stream = null;
        }
        if (!stream)
            return;

        if (stream instanceof Cvc.MixerSinkInput) {
            this._trackStream(stream);
            if (!this._streams.has(id) && stream.is_virtual !== true && stream.is_event_stream !== true)
                this._watchStreamMeta(stream, id);
        } else if (stream instanceof Cvc.MixerSourceOutput) {
            this._trackRecordingStream(stream);
            if (stream.is_virtual !== true && stream.is_event_stream !== true)
                this._watchStreamMeta(stream, id);
        }
    }

    _onStreamRemoved(control, id) {
        if (this._destroyed || control !== this._control)
            return;
        this._untrackStream(id, true);
    }
};

Signals.addSignalMethods(AudioController.prototype);
