// Headless unit test suite for Modern Sound Mixer (cjs / gjs compatible).
// Run with: cjs tests/run_tests.js  (or: gjs tests/run_tests.js)

const Gio = imports.gi.Gio;
const ByteArray = imports.byteArray;

const APP_DIR = 'files/modern-sound-mixer@atomicdonuts';

let passed = 0;
let failed = 0;

function assert(cond, msg) {
    if (!cond)
        throw new Error(msg || 'Assertion failed');
}

function assertEq(actual, expected, msg) {
    if (actual !== expected)
        throw new Error(`${msg || 'Mismatch'}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function test(name, fn) {
    try {
        fn();
        passed += 1;
        print(`PASS: ${name}`);
    } catch (e) {
        failed += 1;
        printerr(`FAIL: ${name} -> ${e && e.message ? e.message : e}`);
    }
}

function readSource(fileName) {
    const f = Gio.File.new_for_path(`${APP_DIR}/${fileName}`);
    const [, bytes] = f.load_contents(null);
    return ByteArray.toString(bytes);
}

function makeSignalsShim() {
    return {
        addSignalMethods(proto) {
            proto.connect = function(name, cb) {
                if (!this._sigMap) this._sigMap = new Map();
                if (!this._nextSig) this._nextSig = 1;
                const id = this._nextSig++;
                if (!this._sigMap.has(name)) this._sigMap.set(name, []);
                this._sigMap.get(name).push({ id, cb });
                return id;
            };
            proto.disconnect = function(id) {
                if (!this._sigMap) return;
                for (const [k, arr] of this._sigMap.entries()) {
                    this._sigMap.set(k, arr.filter(x => x.id !== id));
                }
            };
            proto.emit = function(name, ...args) {
                if (!this._sigMap || !this._sigMap.has(name)) return;
                for (const entry of this._sigMap.get(name).slice()) {
                    entry.cb(this, ...args);
                }
            };
        }
    };
}

function loadModule(fileName, mockImports, mockGlobal, exportsList) {
    const src = readSource(fileName);
    const exportCode = exportsList.map(k => `${k}: typeof ${k} !== 'undefined' ? ${k} : undefined`).join(', ');
    const fn = new Function('imports', 'global', `${src}\nreturn { ${exportCode} };`);
    return fn(mockImports, mockGlobal);
}

function makeAudioEnv(opts) {
    opts = opts || {};
    const timers = [];
    const logs = [];
    const spawned = [];
    let pactlPath = opts.pactlPath !== undefined ? opts.pactlPath : '/usr/bin/pactl';
    let nextTimerId = 1;

    const Signals = makeSignalsShim();

    class FakeMixerStream {
        constructor(props) { Object.assign(this, props); }
        get_id() { return this.id; }
        get_index() { return this.index; }
        push_volume() { this.pushed = (this.pushed || 0) + 1; }
        change_is_muted(m) { this.is_muted = Boolean(m); }
        get_channel_map() { return this.channel_map || null; }
        connect(sig, cb) {
            if (!this._cbs) this._cbs = {};
            const id = Math.floor(Math.random() * 1e9) + 1;
            this._cbs[id] = { sig, cb };
            return id;
        }
        disconnect(id) { if (this._cbs) delete this._cbs[id]; }
    }
    class FakeMixerSink extends FakeMixerStream {}
    class FakeMixerSinkInput extends FakeMixerStream {}
    class FakeMixerSourceOutput extends FakeMixerStream {}

    class FakeChannelMap {
        constructor() { this._cbs = []; this._bal = 0; }
        can_balance() { return true; }
        get_balance() { return this._bal; }
        set_balance(v) { this._bal = v; }
        connect(sig, cb) {
            const id = this._cbs.length + 1;
            this._cbs.push({ id, sig, cb });
            return id;
        }
        disconnect(id) { this._cbs = this._cbs.filter(x => x.id !== id); }
        emit(sig) {
            for (const item of this._cbs.slice()) {
                if (item.sig === sig) item.cb(this);
            }
        }
    }

    const fakeCvc = {
        MixerSink: FakeMixerSink,
        MixerSinkInput: FakeMixerSinkInput,
        MixerSourceOutput: FakeMixerSourceOutput,
        MixerControlState: { CLOSED: 0, CONNECTING: 1, READY: 2, FAILED: 3 },
        MixerControl: class FakeMixerControl {
            constructor() { this._sink = null; this._sinkInputs = []; }
            open() {}
            close() {}
            get_vol_max_norm() { return 65536; }
            get_vol_max_amplified() { return 98304; }
            get_default_sink() { return this._sink; }
            get_default_source() { return null; }
            get_sink_inputs() { return this._sinkInputs; }
            get_source_outputs() { return []; }
            get_stream_from_device(dev) { return dev && dev.stream ? dev.stream : null; }
            get_sinks() { return []; }
            lookup_device_from_stream() { return null; }
            connect() { return 1; }
            disconnect() {}
        }
    };

    const availableIcons = new Set(opts.icons || ['spotify', 'firefox', 'vlc']);
    const fakeImports = {
        signals: Signals,
        gi: {
            Cvc: fakeCvc,
            Gtk: {
                IconTheme: {
                    get_default() {
                        return { has_icon: (name) => availableIcons.has(name) };
                    }
                }
            },
            GLib: {
                PRIORITY_DEFAULT: 0,
                SOURCE_REMOVE: false,
                find_program_in_path(name) {
                    return name === 'pactl' ? pactlPath : null;
                },
                timeout_add_seconds(prio, sec, cb) {
                    const id = nextTimerId++;
                    timers.push({ id, sec, cb });
                    return id;
                },
                Source: {
                    remove(id) {
                        const idx = timers.findIndex(t => t.id === id);
                        if (idx !== -1) timers.splice(idx, 1);
                    }
                }
            },
            Gio: {
                Cancellable: class { cancel() {} },
                Settings: class {
                    connect() { return 1; }
                    disconnect() {}
                    get_boolean() { return Boolean(opts.sysAmp); }
                },
                SubprocessFlags: { STDOUT_PIPE: 1, STDERR_SILENCE: 2, STDOUT_SILENCE: 4 },
                Subprocess: {
                    new(argv) {
                        const proc = {
                            argv,
                            _ok: true,
                            _waitCb: null,
                            _commCb: null,
                            force_exit() {},
                            get_successful() { return this._ok; },
                            wait_async(canc, cb) { this._waitCb = cb; },
                            wait_finish() {},
                            communicate_utf8_async(input, canc, cb) { this._commCb = cb; },
                            communicate_utf8_finish() { return [true, '[]']; }
                        };
                        spawned.push(proc);
                        return proc;
                    }
                }
            }
        }
    };

    const fakeGlobal = {
        logError: (m) => logs.push(['error', m]),
        logWarning: (m) => logs.push(['warn', m])
    };

    const mod = loadModule('audioController.js', fakeImports, fakeGlobal, [
        'AudioController',
        'applyDeviceOverrides',
        'resolveStreamMeta'
    ]);

    return {
        mod,
        timers,
        logs,
        spawned,
        Cvc: fakeCvc,
        FakeMixerSink,
        FakeMixerSinkInput,
        FakeChannelMap,
        setPactlPath: (p) => { pactlPath = p; }
    };
}

// --- Tests ---

test('MSM BUG-01: startup READY clamps default sink & sink-inputs when over-amp disabled', () => {
    const env = makeAudioEnv({ sysAmp: false });
    const ctrl = new env.mod.AudioController({
        syncSystemOveramplification: false,
        allowAmplifiedVolume: false,
        allowAppAmplifiedVolume: false
    });
    const sink = new env.FakeMixerSink({ id: 1, index: 1, volume: 90000, is_muted: false });
    const sInput = new env.FakeMixerSinkInput({
        id: 2, index: 10, volume: 95000, is_muted: false,
        name: 'Firefox', application_id: 'firefox', is_virtual: false, is_event_stream: false
    });
    const fakeControl = new env.Cvc.MixerControl();
    fakeControl._sink = sink;
    fakeControl._sinkInputs = [sInput];
    ctrl._control = fakeControl;

    ctrl._onStateChanged(fakeControl, env.Cvc.MixerControlState.READY);

    assertEq(sink.volume, 65536, 'default sink must be clamped to norm');
    assert(sink.pushed >= 1, 'default sink push_volume must be called');
    assertEq(sInput.volume, 65536, 'sink input must be clamped to norm');
    assert(sInput.pushed >= 1, 'sink input push_volume must be called');
    ctrl.destroy();
});

test('MSM BUG-02: reconnect continues at max backoff (30s) after 6 attempts', () => {
    const env = makeAudioEnv();
    const ctrl = new env.mod.AudioController();
    const delays = [];
    for (let i = 0; i < 8; i++) {
        ctrl._scheduleReconnect();
        const t = env.timers.pop();
        assert(t, `attempt ${i + 1} must schedule a timer`);
        delays.push(t.sec);
        ctrl._reconnectTimerId = 0;
    }
    assertEq(delays.join(','), '1,2,4,8,16,30,30,30', 'backoff delays');
    ctrl.destroy();
});

test('MSM BUG-06: stale moveStreamToOutput callback does not resurrect removed stream', () => {
    const env = makeAudioEnv();
    const ctrl = new env.mod.AudioController();
    const fakeControl = new env.Cvc.MixerControl();
    ctrl._control = fakeControl;
    ctrl._stateName = 'READY';

    const sInput = new env.FakeMixerSinkInput({
        id: 42, index: 7, volume: 32768, is_muted: false,
        name: 'Spotify', application_id: 'com.spotify.Client', is_virtual: false, is_event_stream: false
    });
    ctrl._outputs.set(1, {
        id: 1, description: 'Speakers', origin: 'Card', name: 'Speakers',
        device: { stream: { get_index: () => 5 } }
    });
    ctrl._trackStream(sInput);

    let updatedAfterRemove = 0;
    let removed = false;
    ctrl.connect('stream-updated', () => {
        if (removed) updatedAfterRemove += 1;
    });

    const moveOk = ctrl.moveStreamToOutput(42, 1);
    assert(moveOk, 'moveStreamToOutput should spawn pactl');
    const moveProc = env.spawned.find(p => p.argv[1] === 'move-sink-input');
    assert(moveProc && moveProc._waitCb, 'move subprocess should be captured');

    // Simulate stream disappearing before pactl finishes
    removed = true;
    ctrl._onStreamRemoved(fakeControl, 42);
    moveProc._waitCb(moveProc, {});

    assertEq(updatedAfterRemove, 0, 'must not emit stream-updated for removed stream');
    ctrl.destroy();
});

test('MSM BUG-07: unexpected CLOSED state clears state and schedules reconnect', () => {
    const env = makeAudioEnv();
    const ctrl = new env.mod.AudioController();
    const fakeControl = new env.Cvc.MixerControl();
    ctrl._control = fakeControl;
    ctrl._stateName = 'READY';
    ctrl._outputs.set(1, { id: 1, description: 'Speakers', origin: '', name: 'Speakers', device: {} });

    ctrl._onStateChanged(fakeControl, env.Cvc.MixerControlState.CLOSED);

    assertEq(ctrl._stateName, 'FAILED', 'unexpected CLOSED should enter FAILED state');
    assertEq(ctrl._outputs.size, 0, 'outputs should be cleared');
    assert(env.timers.length === 1, 'reconnect timer must be scheduled');
    ctrl.destroy();
});

test('MSM BUG-09: isRoutingAvailable() reflects pactl presence and re-checks lazily', () => {
    const env = makeAudioEnv({ pactlPath: null });
    const ctrl = new env.mod.AudioController();
    assertEq(ctrl.isRoutingAvailable(), false, 'unavailable without pactl');
    env.setPactlPath('/usr/bin/pactl');
    assertEq(ctrl.isRoutingAvailable(), true, 'available after pactl installed');
    ctrl.destroy();
});

test('MSM BUG-15: .Client application ID derives clean name and icon override', () => {
    const env = makeAudioEnv({ icons: ['spotify'] });
    const meta = env.mod.resolveStreamMeta({
        get_id: () => 1,
        name: 'playback',
        description: '',
        application_id: 'com.spotify.Client',
        icon_name: 'audio'
    });
    assertEq(meta.displayName, 'Spotify', 'displayName should strip .Client');
    assertEq(meta.iconName, 'spotify', 'iconName should match override from application_id');
    assertEq(meta.isGenericIcon, false, 'should not be generic icon');
});

test('MSM BUG-17: external ChannelMap volume-changed emits balance-changed', () => {
    const env = makeAudioEnv();
    const ctrl = new env.mod.AudioController();
    const cmap = new env.FakeChannelMap();
    const sink = new env.FakeMixerSink({ id: 1, index: 1, volume: 65536, is_muted: false, channel_map: cmap });
    const fakeControl = new env.Cvc.MixerControl();
    fakeControl._sink = sink;
    ctrl._control = fakeControl;
    ctrl._stateName = 'READY';
    ctrl._syncDefaultSink();

    let emitted = null;
    ctrl.connect('balance-changed', (_c, val) => { emitted = val; });
    cmap.set_balance(-0.5);
    cmap.emit('volume-changed');

    assertEq(emitted, -50, 'balance-changed should emit rounded percent');
    ctrl.destroy();
});

test('MSM BUG-18: dead stepMicVolume() method is removed', () => {
    const env = makeAudioEnv();
    assertEq(env.mod.AudioController.prototype.stepMicVolume, undefined, 'stepMicVolume must be removed');
});

test('MSM BUG-03 (intentional behavior preserved): hides active EasyEffects sink when physical devices exist', () => {
    const env = makeAudioEnv();
    const raw = [
        { id: 1, kind: 'output', rawLabel: 'EasyEffects Sink', description: 'EasyEffects Sink', origin: '', name: 'ee_soe', isActive: true },
        { id: 2, kind: 'output', rawLabel: 'Speakers', description: 'Speakers', origin: 'Built-in', name: 'speakers', isActive: false }
    ];
    const hidden = env.mod.applyDeviceOverrides(raw, [], true);
    assertEq(hidden.length, 1, 'should hide virtual sink when physical exists');
    assertEq(hidden[0].id, 2, 'should keep physical sink');

    const onlyEasy = env.mod.applyDeviceOverrides([raw[0]], [], true);
    assertEq(onlyEasy.length, 1, 'should keep active virtual sink when it is the only device');
});

test('MSM BUG-10: Flatpak EasyEffects detection uses flatpak info without requiring preset dir', () => {
    const spawned = [];
    const Signals = makeSignalsShim();
    const mockImports = {
        signals: Signals,
        gi: {
            GLib: {
                PRIORITY_DEFAULT: 0,
                find_program_in_path: (name) => name === 'flatpak' ? '/usr/bin/flatpak' : null,
                get_home_dir: () => '/tmp/nonexistent-home',
                build_filenamev: (parts) => parts.join('/'),
                Variant: { new: () => ({}) },
                VariantType: { new: () => ({}) }
            },
            Gio: {
                Cancellable: class { cancel() {} },
                SubprocessFlags: { STDOUT_PIPE: 1, STDERR_SILENCE: 2, STDOUT_SILENCE: 4 },
                Subprocess: {
                    new(argv) {
                        const p = {
                            argv,
                            _waitCb: null,
                            force_exit() {},
                            get_successful: () => true,
                            wait_async(canc, cb) { this._waitCb = cb; },
                            wait_finish() {}
                        };
                        spawned.push(p);
                        return p;
                    }
                }
            }
        }
    };
    const mod = loadModule('easyEffectsController.js', mockImports, {}, ['EasyEffectsController']);
    const ee = new mod.EasyEffectsController();
    assertEq(spawned.length, 1, 'should probe flatpak info');
    assertEq(spawned[0].argv[1], 'info', 'should run flatpak info');
    spawned[0]._waitCb(spawned[0], {});
    assert(Array.isArray(ee._cliArgs) && ee._cliArgs[1] === 'run', '_cliArgs should be set even without preset dir');
    ee.destroy();
});

test('MSM BUG-14: MprisController selectPrevPlayer/selectNextPlayer wrap properly on missing owner', () => {
    const Signals = makeSignalsShim();
    const mockImports = {
        signals: Signals,
        misc: { mprisPlayer: { getMprisPlayerManager: () => null } }
    };
    const mod = loadModule('mprisController.js', mockImports, {}, ['MprisController']);
    const mc = new mod.MprisController();
    const makePlayer = (owner) => ({
        getOwner: () => owner,
        isReady: () => true,
        canControl: () => true,
        isPlaying: () => false
    });
    mc._playerSignals.set('p1', { player: makePlayer('p1'), ids: [] });
    mc._playerSignals.set('p2', { player: makePlayer('p2'), ids: [] });
    mc._playerSignals.set('p3', { player: makePlayer('p3'), ids: [] });

    mc._selectedOwner = 'missing';
    mc.selectPrevPlayer();
    assertEq(mc._selectedOwner, 'p3', 'selectPrevPlayer from missing owner should select last player');

    mc._selectedOwner = 'missing';
    mc.selectNextPlayer();
    assertEq(mc._selectedOwner, 'p1', 'selectNextPlayer from missing owner should select first player');
    mc.destroy();
});

print(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0)
    throw new Error(`${failed} test(s) failed`);
