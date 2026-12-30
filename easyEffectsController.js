// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// Event-driven EasyEffects integration (100% async, zero polling).
// Watches com.github.wwmm.easyeffects on session D-Bus and invokes
// the CLI asynchronously only when EasyEffects is actually running.

const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Signals = imports.signals;

const EASYEFFECTS_BUS_NAME = 'com.github.wwmm.easyeffects';

var EasyEffectsController = class EasyEffectsController {
    constructor() {
        this._destroyed = false;
        this._started = false;
        this._cancellable = new Gio.Cancellable();
        this._dbusSubId = 0;

        this._running = false;
        this._bypassed = false;
        this._activePreset = '';
        this._presets = [];

        this._cliArgs = null;
        this._presetDir = null;
        this._detectInFlight = false;
        this._procs = new Set();
        this._detectLauncher();
    }

    _detectLauncher() {
        if (this._destroyed || this._cliArgs || this._detectInFlight)
            return;

        let nativeBin = GLib.find_program_in_path('easyeffects');
        let home = GLib.get_home_dir();
        if (nativeBin) {
            this._cliArgs = [nativeBin];
            this._presetDir = GLib.build_filenamev([home, '.config', 'easyeffects', 'output']);
            return;
        }

        let flatpakBin = GLib.find_program_in_path('flatpak');
        if (!flatpakBin)
            return;

        let flatpakPresetDir = GLib.build_filenamev([
            home, '.var', 'app', EASYEFFECTS_BUS_NAME, 'config', 'easyeffects', 'output'
        ]);
        this._detectInFlight = true;
        try {
            let dir = Gio.File.new_for_path(flatpakPresetDir);
            dir.query_info_async(
                Gio.FILE_ATTRIBUTE_STANDARD_TYPE,
                Gio.FileQueryInfoFlags.NONE,
                GLib.PRIORITY_DEFAULT,
                this._cancellable,
                (file, res) => {
                    this._detectInFlight = false;
                    if (this._destroyed)
                        return;
                    try {
                        let info = file.query_info_finish(res);
                        if (info && info.get_file_type() === Gio.FileType.DIRECTORY) {
                            this._cliArgs = [flatpakBin, 'run', EASYEFFECTS_BUS_NAME];
                            this._presetDir = flatpakPresetDir;
                            if (this._running) {
                                this._emitState();
                                this.refresh();
                            }
                        }
                    } catch (e) {
                        // Not installed or cancelled
                    }
                }
            );
        } catch (e) {
            this._detectInFlight = false;
        }
    }

    start() {
        if (this._started || this._destroyed)
            return;
        this._started = true;

        try {
            this._dbusSubId = Gio.DBus.session.signal_subscribe(
                'org.freedesktop.DBus',
                'org.freedesktop.DBus',
                'NameOwnerChanged',
                '/org/freedesktop/DBus',
                EASYEFFECTS_BUS_NAME,
                Gio.DBusSignalFlags.NONE,
                (conn, sender, path, iface, sig, params) => {
                    if (this._destroyed)
                        return;
                    let [, oldOwner, newOwner] = params.deep_unpack();
                    let nowRunning = Boolean(newOwner);
                    if (nowRunning !== this._running || (nowRunning && !oldOwner)) {
                        this._setRunning(nowRunning);
                    }
                }
            );

            Gio.DBus.session.call(
                'org.freedesktop.DBus',
                '/org/freedesktop/DBus',
                'org.freedesktop.DBus',
                'NameHasOwner',
                GLib.Variant.new('(s)', [EASYEFFECTS_BUS_NAME]),
                GLib.VariantType.new('(b)'),
                Gio.DBusCallFlags.NONE,
                3000,
                this._cancellable,
                (conn, res) => {
                    if (this._destroyed)
                        return;
                    try {
                        let reply = conn.call_finish(res);
                        let [hasOwner] = reply.deep_unpack();
                        this._setRunning(Boolean(hasOwner));
                    } catch (e) {
                        // Ignore cancellation or lookup failures
                    }
                }
            );
        } catch (e) {
            // Session D-Bus unavailable (e.g., headless tests)
        }
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;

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

        if (this._dbusSubId) {
            try {
                Gio.DBus.session.signal_unsubscribe(this._dbusSubId);
            } catch (e) {
                // ignore
            }
            this._dbusSubId = 0;
        }
    }

    _setRunning(running) {
        this._running = Boolean(running);
        if (!this._running) {
            this._bypassed = false;
            this._activePreset = '';
            this._presets = [];
            this._emitState();
            return;
        }

        if (!this._cliArgs)
            this._detectLauncher();

        if (!this._activePreset) {
            try {
                let src = Gio.SettingsSchemaSource.get_default();
                let schema = src && src.lookup(EASYEFFECTS_BUS_NAME, true);
                if (schema) {
                    let keys = ['last-used-output-preset', 'last-loaded-output-preset'];
                    for (let i = 0; i < keys.length; i++) {
                        if (schema.has_key(keys[i])) {
                            let gs = new Gio.Settings({ schema_id: EASYEFFECTS_BUS_NAME });
                            let val = gs.get_string(keys[i]);
                            if (val)
                                this._activePreset = val;
                            break;
                        }
                    }
                }
            } catch (e) {
                // ignore missing schema or read errors
            }
        }

        this._emitState();
        this.refresh();
    }

    getState() {
        return {
            running: this._running,
            bypassed: this._bypassed,
            activePreset: this._activePreset,
            presets: this._presets.slice()
        };
    }

    refresh() {
        if (this._destroyed || !this._running)
            return;
        this._readPresetsAsync();
        this._readBypassAsync();
    }

    _readPresetsAsync() {
        if (!this._presetDir || this._destroyed)
            return;

        let dir = Gio.File.new_for_path(this._presetDir);
        dir.enumerate_children_async(
            Gio.FILE_ATTRIBUTE_STANDARD_NAME,
            Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT,
            this._cancellable,
            (file, res) => {
                if (this._destroyed)
                    return;
                try {
                    let enumerator = file.enumerate_children_finish(res);
                    this._collectPresetsPage(enumerator, []);
                } catch (e) {
                    // Directory may not exist yet if user has no saved presets
                    this._presets = [];
                    this._emitState();
                }
            }
        );
    }

    _collectPresetsPage(enumerator, acc) {
        if (this._destroyed) {
            try { enumerator.close_async(GLib.PRIORITY_DEFAULT, null, null); } catch (e) {}
            return;
        }

        enumerator.next_files_async(
            64,
            GLib.PRIORITY_DEFAULT,
            this._cancellable,
            (en, res) => {
                if (this._destroyed) {
                    try { en.close_async(GLib.PRIORITY_DEFAULT, null, null); } catch (e) {}
                    return;
                }
                try {
                    let infos = en.next_files_finish(res);
                    if (!infos || infos.length === 0) {
                        try { en.close_async(GLib.PRIORITY_DEFAULT, null, null); } catch (e) {}
                        acc.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
                        this._presets = acc;
                        this._emitState();
                        return;
                    }
                    for (let i = 0; i < infos.length; i++) {
                        let name = infos[i].get_name();
                        if (name && name.endsWith('.json'))
                            acc.push(name.slice(0, -5));
                    }
                    this._collectPresetsPage(en, acc);
                } catch (e) {
                    try { en.close_async(GLib.PRIORITY_DEFAULT, null, null); } catch (err) {}
                }
            }
        );
    }

    _runCliAsync(extraArgs, cb) {
        if (this._destroyed || !this._cliArgs || this._cliArgs.length === 0)
            return;
        let argv = this._cliArgs.concat(extraArgs);
        try {
            let proc = Gio.Subprocess.new(
                argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            );
            this._procs.add(proc);
            proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
                this._procs.delete(p);
                if (this._destroyed)
                    return;
                try {
                    let [, stdout] = p.communicate_utf8_finish(res);
                    let ok = p.get_successful();
                    if (typeof cb === 'function')
                        cb(ok, (stdout || '').trim());
                } catch (e) {
                    if (typeof cb === 'function')
                        cb(false, '');
                }
            });
        } catch (e) {
            if (typeof cb === 'function')
                cb(false, '');
        }
    }

    _readBypassAsync() {
        this._runCliAsync(['-b', '3'], (ok, stdout) => {
            if (this._destroyed || !ok)
                return;
            // EasyEffects CLI: '1' = bypassed (on), '2' = active (off)
            if (stdout === '1' || stdout === '2') {
                let isBypassed = stdout === '1';
                if (isBypassed !== this._bypassed) {
                    this._bypassed = isBypassed;
                    this._emitState();
                }
            }
        });
    }

    toggleBypass() {
        if (this._destroyed || !this._running)
            return;
        let next = !this._bypassed;
        this._bypassed = next;
        this._emitState();
        this._runCliAsync(['-b', next ? '1' : '2'], (ok) => {
            if (this._destroyed)
                return;
            if (!ok) {
                this._bypassed = !next;
                this._emitState();
            }
        });
    }

    loadPreset(name) {
        if (this._destroyed || !this._running || !name)
            return;
        let prev = this._activePreset;
        this._activePreset = name;
        this._emitState();
        this._runCliAsync(['-l', String(name)], (ok) => {
            if (this._destroyed)
                return;
            if (!ok) {
                this._activePreset = prev;
                this._emitState();
                return;
            }
            this._readBypassAsync();
        });
    }

    _emitState() {
        if (!this._destroyed)
            this.emit('state-changed', this.getState());
    }
};
Signals.addSignalMethods(EasyEffectsController.prototype);
