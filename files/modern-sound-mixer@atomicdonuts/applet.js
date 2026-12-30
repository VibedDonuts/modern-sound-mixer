// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

const Applet = imports.ui.applet;
const Clutter = imports.gi.Clutter;
const Gettext = imports.gettext;
const GLib = imports.gi.GLib;
const Main = imports.ui.main;
const PopupMenu = imports.ui.popupMenu;
const Settings = imports.ui.settings;
const St = imports.gi.St;
const Util = imports.misc.util;
const SignalManager = imports.misc.signalManager;
const Extension = imports.ui.extension;

const Me = Extension.getCurrentExtension();
const AudioController = Me.imports.audioController;
const MixerWidgets = Me.imports.mixerWidgets;
const MprisController = Me.imports.mprisController;
const EasyEffectsController = Me.imports.easyEffectsController;
const OsdHelper = Me.imports.osdHelper;

const UUID = 'modern-sound-mixer@atomicdonuts';

const HOTKEY_IDS = [
    'open-mixer',
    'mute-output',
    'volume-up',
    'volume-down',
    'cycle-output',
    'mute-mic',
    'cycle-input'
];

Gettext.bindtextdomain(UUID, GLib.build_filenamev([GLib.get_user_data_dir(), 'locale']));

function _(str) {
    return Gettext.dgettext(UUID, str);
}

class ModernSoundMixerApplet extends Applet.TextIconApplet {
    constructor(metadata, orientation, panel_height, instanceId) {
        super(orientation, panel_height, instanceId);

        this.metadata = metadata;
        this.instanceId = instanceId;
        this._signals = new SignalManager.SignalManager();
        this._destroyed = false;
        this._externalMixerItem = null;
        this._externalMixerCmd = null;
        this._lastStateName = 'CONNECTING';
        this._lastMicState = { available: false, isRecording: false, isMuted: true, iconName: 'xsi-microphone-sensitivity-muted-symbolic' };
        this._syncingBalanceSetting = false;

        this.setAllowedLayout(Applet.AllowedLayout.BOTH);
        if (typeof this.set_show_label_in_vertical_panels === 'function')
            this.set_show_label_in_vertical_panels(false);

        this.settings = new Settings.AppletSettings(this, metadata.uuid, instanceId);
        this._bindSettings();

        // Secondary panel microphone indicator (shown only while an app is recording)
        this._panelMicIcon = new St.Icon({
            icon_name: 'xsi-microphone-sensitivity-high-symbolic',
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 14,
            style_class: 'system-status-icon msm-panel-mic-icon'
        });
        this._panelMicIcon.visible = false;
        this.actor.add_child(this._panelMicIcon);

        this.menuManager = new PopupMenu.PopupMenuManager(this);
        this.menu = new Applet.AppletPopupMenu(this, orientation);
        this.menu.box.add_style_class_name('msm-popup');
        this.menuManager.addMenu(this.menu);

        this._buildMenu();
        this._setupContextMenuExternalMixer();
        this._applyPopupWidth();

        this._audio = new AudioController.AudioController({
            clientName: 'Modern Sound Mixer',
            syncSystemOveramplification: this.syncSystemOveramplification,
            allowAmplifiedVolume: this.allowAmplifiedVolume,
            allowAppAmplifiedVolume: this.allowAppAmplifiedVolume,
            magnetic100Snap: this.magnetic100Snap,
            deviceOverrides: this.deviceOverrides,
            hideEasyEffectsVirtualDevices: this.hideEasyEffectsVirtualDevices
        });

        this._mpris = new MprisController.MprisController();
        this._easyEffects = new EasyEffectsController.EasyEffectsController();

        this._connectSignals();
        this._setKeybindings();

        this.set_applet_icon_symbolic_name('xsi-audio-volume-muted-symbolic');
        this._updatePanel(this._audio.getMasterState(), 'CONNECTING');

        this._audio.start();
        this._mpris.start();
        this._easyEffects.start();
    }

    _bindSettings() {
        const bind = (key, prop, cb) => {
            this.settings.bind(key, prop, cb);
        };

        // Popup & Panel
        bind('showVolumePercent', 'showVolumePercent', () => this._onPanelSettingsChanged());
        bind('showPanelMicIndicator', 'showPanelMicIndicator', () => this._updatePanelMic(this._lastMicState));
        bind('scrollStep', 'scrollStep', null);
        bind('middleClickAction', 'middleClickAction', null);

        bind('popupWidth', 'popupWidth', () => this._applyPopupWidth());
        bind('maxAppListHeight', 'maxAppListHeight', () => this._onDisplaySettingsChanged());
        bind('expandDevicesByDefault', 'expandDevicesByDefault', null);
        bind('hideSingleDeviceSelector', 'hideSingleDeviceSelector', () => this._onDisplaySettingsChanged());
        bind('showAppIcons', 'showAppIcons', () => this._onDisplaySettingsChanged());
        bind('showInactivePlaceholder', 'showInactivePlaceholder', () => this._onDisplaySettingsChanged());
        bind('micVisibility', 'micVisibility', () => this._onDisplaySettingsChanged());
        bind('showPeakMeters', 'showPeakMeters', () => this._onPeakSettingChanged());

        // Audio
        bind('syncSystemOveramplification', 'syncSystemOveramplification', () => this._onAudioSettingsChanged());
        bind('allowAmplifiedVolume', 'allowAmplifiedVolume', () => this._onAudioSettingsChanged());
        bind('allowAppAmplifiedVolume', 'allowAppAmplifiedVolume', () => this._onAudioSettingsChanged());
        bind('magnetic100Snap', 'magnetic100Snap', () => this._onAudioSettingsChanged());
        bind('playFeedbackSound', 'playFeedbackSound', null);
        bind('outputBalance', 'outputBalance', () => this._onBalanceSettingChanged());

        // Devices
        bind('deviceOverrides', 'deviceOverrides', () => this._onDeviceSettingsChanged());
        bind('hideEasyEffectsVirtualDevices', 'hideEasyEffectsVirtualDevices', () => this._onDeviceSettingsChanged());

        // Integrations
        bind('showMprisControls', 'showMprisControls', () => this._onIntegrationSettingsChanged());
        bind('showMprisAlbumArt', 'showMprisAlbumArt', () => this._onIntegrationSettingsChanged());
        bind('showEasyEffectsControl', 'showEasyEffectsControl', () => this._onIntegrationSettingsChanged());
        bind('showOsdOnDeviceSwitch', 'showOsdOnDeviceSwitch', null);
        bind('showOsdOnHotkey', 'showOsdOnHotkey', null);
        bind('showOsdOnPanelScroll', 'showOsdOnPanelScroll', null);

        // Shortcuts
        bind('keyOpen', 'keyOpen', () => this._setKeybindings());
        bind('keyMute', 'keyMute', () => this._setKeybindings());
        bind('keyVolumeUp', 'keyVolumeUp', () => this._setKeybindings());
        bind('keyVolumeDown', 'keyVolumeDown', () => this._setKeybindings());
        bind('keyCycleOutput', 'keyCycleOutput', () => this._setKeybindings());
        bind('keyMuteMic', 'keyMuteMic', () => this._setKeybindings());
        bind('keyCycleInput', 'keyCycleInput', () => this._setKeybindings());
    }

    _buildMenu() {
        this._headerBox = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'msm-header'
        });

        this._titleLabel = new St.Label({
            text: _('Sound'),
            style_class: 'msm-title'
        });
        this._subtitleLabel = new St.Label({
            text: _('Connecting to audio…'),
            style_class: 'msm-subtitle'
        });
        this._headerBox.add_child(this._titleLabel);
        this._headerBox.add_child(this._subtitleLabel);
        this.menu.box.add_child(this._headerBox);

        // Master output volume row
        this._masterRow = new MixerWidgets.MasterVolumeRow({
            onVolumeChanged: (val) => {
                if (this._audio)
                    this._audio.setMasterFraction(val);
            },
            onDragEnd: () => this._maybePlayFeedback(),
            onToggleMute: () => {
                if (this._audio)
                    this._audio.toggleMasterMute();
            },
            onStepVolume: (deltaPercent) => {
                if (this._audio) {
                    this._audio.stepMasterVolume(deltaPercent);
                    this._maybePlayFeedback();
                }
            },
            scrollStepProvider: () => Number(this.scrollStep) || 5
        });
        this.menu.addMenuItem(this._masterRow.item);

        // Output device selector (includes nested Bluetooth/card profiles when expanded)
        this._deviceSelector = new MixerWidgets.OutputDeviceSelector({
            expandByDefault: this.expandDevicesByDefault,
            hideWhenSingle: this.hideSingleDeviceSelector,
            onSelectDevice: (deviceId) => {
                if (!this._audio)
                    return;
                let target = this._audio.getOutputDevices().find(d => d.id === deviceId) || null;
                let ok = this._audio.selectOutputDevice(deviceId);
                if (ok && target && this.showOsdOnDeviceSwitch) {
                    OsdHelper.showOsd(
                        target.iconName || 'xsi-audio-speakers-symbolic',
                        target.displayLabel || target.description,
                        null
                    );
                }
            },
            onSelectProfile: (deviceId, profileId) => {
                if (this._audio)
                    this._audio.selectDeviceProfile(deviceId, profileId);
            }
        });
        this.menu.addMenuItem(this._deviceSelector.item);

        // Adaptive microphone/input section (Auto: visible only while recording)
        this._micRow = new MixerWidgets.MicVolumeRow({
            visibilityMode: this.micVisibility,
            showPeakMeter: this.showPeakMeters,
            onVolumeChanged: (val) => {
                if (this._audio)
                    this._audio.setMicFraction(val);
            },
            onToggleMute: () => {
                if (this._audio)
                    this._audio.toggleMicMute();
            },
            onSelectInput: (deviceId) => {
                if (!this._audio)
                    return;
                let target = this._audio.getInputDevices().find(d => d.id === deviceId) || null;
                let ok = this._audio.selectInputDevice(deviceId);
                if (ok && target && this.showOsdOnDeviceSwitch) {
                    OsdHelper.showOsd(
                        'xsi-audio-input-microphone-symbolic',
                        target.displayLabel || target.description,
                        null
                    );
                }
            }
        });
        this.menu.addMenuItem(this._micRow.item);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // Applications mixer section
        this._appList = new MixerWidgets.AppMixerList({
            showAppIcons: this.showAppIcons,
            showPlaceholder: this.showInactivePlaceholder,
            showPeakMeters: this.showPeakMeters,
            routingAvailable: this._audio ? this._audio.isRoutingAvailable() : false,
            maxHeight: Number(this.maxAppListHeight) || 280,
            onStreamVolumeChanged: (id, val) => {
                if (this._audio)
                    this._audio.setStreamFraction(id, val);
            },
            onStreamToggleMute: (id) => {
                if (this._audio)
                    this._audio.toggleStreamMute(id);
            },
            onMoveStream: (streamId, deviceId) => {
                if (this._audio)
                    this._audio.moveStreamToOutput(streamId, deviceId);
            }
        });
        this.menu.addMenuItem(this._appList.item);

        // Adaptive EasyEffects chip (visible only while EasyEffects is running)
        this._easyEffectsChip = new MixerWidgets.EasyEffectsChip({
            enabled: this.showEasyEffectsControl,
            onToggleBypass: () => {
                if (this._easyEffects)
                    this._easyEffects.toggleBypass();
            },
            onSelectPreset: (name) => {
                if (this._easyEffects)
                    this._easyEffects.loadPreset(name);
            }
        });
        this.menu.addMenuItem(this._easyEffectsChip.item);

        // Adaptive compact MPRIS media strip (bottom, above Sound Settings)
        this._mprisStrip = new MixerWidgets.MprisMediaStrip({
            enabled: this.showMprisControls,
            showAlbumArt: this.showMprisAlbumArt,
            onPlayPause: () => { if (this._mpris) this._mpris.playPause(); },
            onNext: () => { if (this._mpris) this._mpris.next(); },
            onPrevious: () => { if (this._mpris) this._mpris.previous(); },
            onRaise: () => { if (this._mpris) this._mpris.raise(); },
            onNextPlayer: () => { if (this._mpris) this._mpris.selectNextPlayer(); },
            onPrevPlayer: () => { if (this._mpris) this._mpris.selectPrevPlayer(); }
        });
        this.menu.addMenuItem(this._mprisStrip.item);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        let settingsItem = this.menu.addSettingsAction(_('Sound Settings'), 'sound');
        if (settingsItem && settingsItem.actor)
            settingsItem.actor.add_style_class_name('msm-footer');
    }

    _setupContextMenuExternalMixer() {
        let pwvu = GLib.find_program_in_path('pwvucontrol');
        let pavu = GLib.find_program_in_path('pavucontrol');
        let cmd = pwvu || pavu;
        if (!cmd || !this._applet_context_menu)
            return;

        let label = pwvu
            ? _('Open PipeWire Volume Control')
            : _('Open PulseAudio Volume Control');
        this._externalMixerCmd = cmd;
        this._externalMixerItem = new PopupMenu.PopupIconMenuItem(
            label,
            'xsi-audio-volume-control-symbolic',
            St.IconType.SYMBOLIC
        );
        this._signals.connect(this._externalMixerItem, 'activate', () => {
            if (this._externalMixerCmd)
                Util.spawnCommandLineAsync(this._externalMixerCmd);
        });
        this._applet_context_menu.addMenuItem(this._externalMixerItem, 0);
    }

    _connectSignals() {
        this._signals.connect(this.actor, 'scroll-event', (actor, event) => this._onScrollEvent(actor, event));
        this._signals.connect(this.menu, 'open-state-changed', (menu, open) => this._onMenuOpenStateChanged(open));

        this._signals.connect(this._audio, 'state-changed', (ctrl, stateName) => {
            this._lastStateName = stateName;
            let master = this._audio.getMasterState();
            this._updateSubtitle(master, stateName);
            this._updatePanel(master, stateName);
            if (stateName === 'READY') {
                this._appList.setRoutingAvailable(this._audio.isRoutingAvailable());
                this._syncBalanceFromSink();
            }
        });

        this._signals.connect(this._audio, 'balance-changed', () => {
            this._syncBalanceFromSink();
        });

        this._signals.connect(this._audio, 'master-changed', (ctrl, masterState) => {
            this._masterRow.update(masterState);
            this._updateSubtitle(masterState, this._lastStateName || 'READY');
            this._updatePanel(masterState, this._lastStateName || 'READY');
        });

        this._signals.connect(this._audio, 'mic-changed', (ctrl, micState) => {
            this._lastMicState = micState;
            this._micRow.updateMic(micState);
            this._updatePanelMic(micState);
        });

        this._signals.connect(this._audio, 'amplification-changed', (ctrl, allowed, markPos) => {
            this._masterRow.setMark(markPos);
        });

        this._signals.connect(this._audio, 'app-amplification-changed', (ctrl, allowed, markPos) => {
            this._appList.setAppMark(markPos);
        });

        this._signals.connect(this._audio, 'outputs-changed', (ctrl, devices) => {
            this._deviceSelector.update(devices);
            this._appList.setOutputDevices(devices, this._audio.isRoutingAvailable());
            this._syncBalanceFromSink();
        });

        this._signals.connect(this._audio, 'inputs-changed', (ctrl, devices) => {
            this._micRow.updateInputs(devices);
        });

        this._signals.connect(this._audio, 'stream-added', (ctrl, entry) => {
            this._appList.addOrUpdateStream(entry);
        });

        this._signals.connect(this._audio, 'stream-updated', (ctrl, entry) => {
            this._appList.addOrUpdateStream(entry);
        });

        this._signals.connect(this._audio, 'stream-removed', (ctrl, streamId) => {
            this._appList.removeStream(streamId);
        });

        this._signals.connect(this._audio, 'peak-updated', (ctrl, targetType, targetId, level) => {
            if (this._destroyed || !this.menu || !this.menu.isOpen)
                return;
            if (targetType === 'stream')
                this._appList.setPeakLevel(targetId, level);
            else if (targetType === 'mic')
                this._micRow.setPeakLevel(level);
        });

        this._signals.connect(this._mpris, 'player-changed', (ctrl, state) => {
            this._mprisStrip.update(state);
        });

        this._signals.connect(this._easyEffects, 'state-changed', (ctrl, state) => {
            this._easyEffectsChip.update(state);
        });
    }

    _syncBalanceFromSink() {
        if (!this._audio || !this._audio.canAdjustBalance())
            return;
        let current = this._audio.getOutputBalance();
        if (Math.abs(current - Number(this.outputBalance)) >= 1) {
            this._syncingBalanceSetting = true;
            try {
                this.outputBalance = current;
            } finally {
                this._syncingBalanceSetting = false;
            }
        }
    }

    _applyPopupWidth() {
        if (!this.menu || !this.menu.box)
            return;
        let width = Math.max(280, Math.min(520, Number(this.popupWidth) || 340));
        this.menu.box.set_style(`width: ${width}px;`);
    }

    _onPanelSettingsChanged() {
        if (!this._audio)
            return;
        this._updatePanel(this._audio.getMasterState(), this._lastStateName || 'CONNECTING');
    }

    _onDisplaySettingsChanged() {
        if (this._appList) {
            this._appList.applyDisplaySettings({
                showAppIcons: this.showAppIcons,
                showPlaceholder: this.showInactivePlaceholder,
                maxHeight: Number(this.maxAppListHeight) || 280
            });
        }
        if (this._deviceSelector)
            this._deviceSelector.setHideWhenSingle(this.hideSingleDeviceSelector);
        if (this._micRow)
            this._micRow.setVisibilityMode(this.micVisibility);
    }

    _onPeakSettingChanged() {
        let enabled = Boolean(this.showPeakMeters);
        if (this._appList)
            this._appList.applyDisplaySettings({ showPeakMeters: enabled });
        if (this._micRow)
            this._micRow.setShowPeakMeter(enabled);
        if (this._audio && this.menu)
            this._audio.setPeakMonitoringEnabled(enabled && this.menu.isOpen);
    }

    _onAudioSettingsChanged() {
        if (!this._audio)
            return;
        this._audio.updateOptions({
            syncSystemOveramplification: this.syncSystemOveramplification,
            allowAmplifiedVolume: this.allowAmplifiedVolume,
            allowAppAmplifiedVolume: this.allowAppAmplifiedVolume,
            magnetic100Snap: this.magnetic100Snap
        });
    }

    _onBalanceSettingChanged() {
        if (this._syncingBalanceSetting || !this._audio)
            return;
        let target = Number(this.outputBalance) || 0;
        if (Math.abs(this._audio.getOutputBalance() - target) < 1)
            return;
        this._audio.setOutputBalance(target);
    }

    _onDeviceSettingsChanged() {
        if (!this._audio)
            return;
        this._audio.updateOptions({
            deviceOverrides: this.deviceOverrides,
            hideEasyEffectsVirtualDevices: this.hideEasyEffectsVirtualDevices
        });
    }

    _onIntegrationSettingsChanged() {
        if (this._mprisStrip) {
            this._mprisStrip.setOptions({
                enabled: this.showMprisControls,
                showAlbumArt: this.showMprisAlbumArt
            });
            if (this._mpris)
                this._mprisStrip.update(this._mpris.getState());
        }
        if (this._easyEffectsChip) {
            this._easyEffectsChip.setEnabled(this.showEasyEffectsControl);
            if (this._easyEffects)
                this._easyEffectsChip.update(this._easyEffects.getState());
        }
    }

    // Settings-schema button callbacks
    onResetBalance() {
        this._syncingBalanceSetting = true;
        try {
            this.outputBalance = 0;
        } finally {
            this._syncingBalanceSetting = false;
        }
        if (this._audio)
            this._audio.setOutputBalance(0);
    }

    onDetectDevices() {
        if (!this._audio)
            return;
        let detected = this._audio.getAllDetectedDevices();
        let existing = Array.isArray(this.deviceOverrides) ? this.deviceOverrides.slice() : [];
        let seen = new Set(existing.map(row => row && row.deviceKey ? String(row.deviceKey).trim() : ''));

        let changed = false;
        for (let i = 0; i < detected.length; i++) {
            let dev = detected[i];
            if (seen.has(dev.deviceKey))
                continue;
            seen.add(dev.deviceKey);
            existing.push({
                deviceKey: dev.deviceKey,
                kind: dev.kind,
                alias: '',
                hidden: false,
                favorite: false
            });
            changed = true;
        }

        if (changed) {
            this.deviceOverrides = existing;
            this._onDeviceSettingsChanged();
        }
    }

    _onMenuOpenStateChanged(open) {
        if (this._destroyed || !this._audio)
            return;

        if (!open) {
            // Stop peak monitors immediately when popup closes
            this._audio.setPeakMonitoringEnabled(false);
            return;
        }

        this._deviceSelector.resetOnMenuOpen(this.expandDevicesByDefault);
        this._micRow.resetOnMenuOpen();
        this._easyEffectsChip.resetOnMenuOpen();

        let masterState = this._audio.getMasterState();
        let micState = this._audio.getMicState();
        let outputs = this._audio.getOutputDevices();
        let inputs = this._audio.getInputDevices();

        this._masterRow.setMark(this._audio.getMarkPosition());
        this._masterRow.update(masterState);
        this._deviceSelector.update(outputs);
        this._micRow.updateMic(micState);
        this._micRow.updateInputs(inputs);
        this._appList.setAppMark(this._audio.getAppMarkPosition());
        this._appList.setOutputDevices(outputs);
        this._appList.setStreams(this._audio.getAppStreams());
        this._updateSubtitle(masterState, this._lastStateName || 'CONNECTING');

        if (this._mpris)
            this._mprisStrip.update(this._mpris.getState());
        if (this._easyEffects) {
            this._easyEffectsChip.update(this._easyEffects.getState());
            this._easyEffects.refresh();
        }

        this._audio.refreshStreamRouting();
        if (this.showPeakMeters)
            this._audio.setPeakMonitoringEnabled(true);
    }

    _updateSubtitle(masterState, stateName) {
        if (!this._subtitleLabel || this._destroyed)
            return;

        if (stateName === 'FAILED')
            this._subtitleLabel.text = _('Reconnecting to audio…');
        else if (stateName === 'CONNECTING' || stateName === 'CLOSED')
            this._subtitleLabel.text = _('Connecting to audio…');
        else if (masterState && masterState.deviceName)
            this._subtitleLabel.text = masterState.deviceName;
        else
            this._subtitleLabel.text = _('No output device');
    }

    _updatePanelMic(micState) {
        if (!this._panelMicIcon || this._destroyed)
            return;
        let show = Boolean(this.showPanelMicIndicator && micState && micState.isRecording);
        this._panelMicIcon.visible = show;
        if (show)
            this._panelMicIcon.icon_name = micState.iconName || 'xsi-microphone-sensitivity-high-symbolic';
    }

    _updatePanel(masterState, stateName) {
        if (this._destroyed)
            return;

        let iconName = (masterState && masterState.iconName) || 'xsi-audio-volume-muted-symbolic';
        if (typeof this.set_applet_icon_symbolic_name === 'function')
            this.set_applet_icon_symbolic_name(iconName);

        let labelText = '';
        if (this.showVolumePercent) {
            if (masterState && masterState.available)
                labelText = masterState.isMuted ? _('Muted') : `${masterState.percent}%`;
            else
                labelText = '--%';
        }
        if (typeof this.set_applet_label === 'function')
            this.set_applet_label(labelText);

        let tooltipText = _('Modern Sound Mixer');
        if (stateName === 'FAILED') {
            tooltipText = _('Modern Sound Mixer — Reconnecting to audio…');
        } else if (!masterState || !masterState.available) {
            tooltipText = _('Modern Sound Mixer — Audio unavailable');
        } else if (masterState.isMuted) {
            tooltipText = masterState.deviceName
                ? `${_('Muted')} (${masterState.deviceName})`
                : _('Muted');
        } else {
            tooltipText = masterState.deviceName
                ? `${_('Volume')}: ${masterState.percent}% (${masterState.deviceName})`
                : `${_('Volume')}: ${masterState.percent}%`;
        }
        if (typeof this.set_applet_tooltip === 'function')
            this.set_applet_tooltip(tooltipText);
    }

    _maybePlayFeedback() {
        if (!this.playFeedbackSound || this._destroyed)
            return;
        try {
            if (Main.soundManager && typeof Main.soundManager.play === 'function')
                Main.soundManager.play('volume');
        } catch (e) {
            // ignore sound feedback errors
        }
    }

    _onScrollEvent(actor, event) {
        if (this._destroyed || !this._audio || !this._audio.isReady())
            return Clutter.EVENT_PROPAGATE;

        let direction = event.get_scroll_direction();
        if (direction === Clutter.ScrollDirection.SMOOTH)
            return Clutter.EVENT_PROPAGATE;

        let step = Math.max(1, Math.min(15, Number(this.scrollStep) || 5));
        if (direction === Clutter.ScrollDirection.UP) {
            this._audio.stepMasterVolume(step);
            this._maybePlayFeedback();
            if (this.showOsdOnPanelScroll) {
                let s = this._audio.getMasterState();
                OsdHelper.showOsd(s.iconName, s.deviceName || null, s.isMuted ? 0 : s.percent);
            }
            return Clutter.EVENT_STOP;
        } else if (direction === Clutter.ScrollDirection.DOWN) {
            this._audio.stepMasterVolume(-step);
            this._maybePlayFeedback();
            if (this.showOsdOnPanelScroll) {
                let s = this._audio.getMasterState();
                OsdHelper.showOsd(s.iconName, s.deviceName || null, s.isMuted ? 0 : s.percent);
            }
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    on_applet_clicked(event) {
        if (this.menu)
            this.menu.toggle();
    }

    on_applet_middle_clicked(event) {
        if (this._destroyed)
            return;

        if (this.middleClickAction === 'mute_output') {
            if (this._audio)
                this._audio.toggleMasterMute();
        } else if (this.middleClickAction === 'mute_mic') {
            if (this._audio) {
                this._audio.toggleMicMute();
                if (this.showOsdOnHotkey) {
                    let m = this._audio.getMicState();
                    OsdHelper.showOsd(m.iconName, m.isMuted ? _('Microphone muted') : _('Microphone active'), null);
                }
            }
        } else if (this.middleClickAction === 'settings') {
            Util.spawnCommandLine('cinnamon-settings sound');
        }
    }

    _removeKeybindings() {
        if (!Main.keybindingManager || typeof Main.keybindingManager.removeXletHotKey !== 'function')
            return;
        for (let i = 0; i < HOTKEY_IDS.length; i++) {
            try {
                Main.keybindingManager.removeXletHotKey(this, HOTKEY_IDS[i]);
            } catch (e) {
                // ignore if not registered
            }
        }
    }

    _setKeybindings() {
        if (this._destroyed || !Main.keybindingManager || typeof Main.keybindingManager.addXletHotKey !== 'function')
            return;

        this._removeKeybindings();

        const register = (name, binding, cb) => {
            if (!binding || typeof binding !== 'string')
                return;
            let parts = binding.split('::').map(p => p.trim()).filter(Boolean);
            if (parts.length === 0)
                return;
            Main.keybindingManager.addXletHotKey(this, name, parts.join('::'), cb);
        };

        register('open-mixer', this.keyOpen, () => {
            if (this.menu)
                this.menu.toggle();
        });

        register('mute-output', this.keyMute, () => {
            if (!this._audio)
                return;
            this._audio.toggleMasterMute();
            if (this.showOsdOnHotkey) {
                let s = this._audio.getMasterState();
                OsdHelper.showOsd(s.iconName, s.isMuted ? _('Muted') : (s.deviceName || _('Volume')), s.isMuted ? 0 : s.percent);
            }
        });

        register('volume-up', this.keyVolumeUp, () => {
            if (!this._audio)
                return;
            let step = Math.max(1, Math.min(15, Number(this.scrollStep) || 5));
            this._audio.stepMasterVolume(step);
            this._maybePlayFeedback();
            if (this.showOsdOnHotkey) {
                let s = this._audio.getMasterState();
                OsdHelper.showOsd(s.iconName, s.deviceName || null, s.isMuted ? 0 : s.percent);
            }
        });

        register('volume-down', this.keyVolumeDown, () => {
            if (!this._audio)
                return;
            let step = Math.max(1, Math.min(15, Number(this.scrollStep) || 5));
            this._audio.stepMasterVolume(-step);
            this._maybePlayFeedback();
            if (this.showOsdOnHotkey) {
                let s = this._audio.getMasterState();
                OsdHelper.showOsd(s.iconName, s.deviceName || null, s.isMuted ? 0 : s.percent);
            }
        });

        register('cycle-output', this.keyCycleOutput, () => {
            if (!this._audio)
                return;
            let res = this._audio.selectNextOutputDevice();
            if (res && res.switched && res.device && this.showOsdOnHotkey && this.showOsdOnDeviceSwitch) {
                OsdHelper.showOsd(
                    res.device.iconName || 'xsi-audio-speakers-symbolic',
                    res.device.displayLabel || res.device.description,
                    null
                );
            }
        });

        register('mute-mic', this.keyMuteMic, () => {
            if (!this._audio)
                return;
            this._audio.toggleMicMute();
            if (this.showOsdOnHotkey) {
                let m = this._audio.getMicState();
                OsdHelper.showOsd(
                    m.iconName,
                    m.isMuted ? _('Microphone muted') : _('Microphone active'),
                    null
                );
            }
        });

        register('cycle-input', this.keyCycleInput, () => {
            if (!this._audio)
                return;
            let res = this._audio.selectNextInputDevice();
            if (res && res.switched && res.device && this.showOsdOnHotkey && this.showOsdOnDeviceSwitch) {
                OsdHelper.showOsd(
                    'xsi-audio-input-microphone-symbolic',
                    res.device.displayLabel || res.device.description,
                    null
                );
            }
        });
    }

    on_applet_removed_from_panel() {
        if (this._destroyed)
            return;
        this._destroyed = true;

        this._removeKeybindings();

        if (this._signals) {
            this._signals.disconnectAllSignals();
            this._signals = null;
        }

        if (this._externalMixerItem) {
            this._externalMixerItem.destroy();
            this._externalMixerItem = null;
        }

        if (this._mpris) {
            this._mpris.destroy();
            this._mpris = null;
        }

        if (this._easyEffects) {
            this._easyEffects.destroy();
            this._easyEffects = null;
        }

        if (this._audio) {
            this._audio.destroy();
            this._audio = null;
        }

        if (this._masterRow) {
            this._masterRow.destroy();
            this._masterRow = null;
        }
        if (this._deviceSelector) {
            this._deviceSelector.destroy();
            this._deviceSelector = null;
        }
        if (this._micRow) {
            this._micRow.destroy();
            this._micRow = null;
        }
        if (this._appList) {
            this._appList.destroy();
            this._appList = null;
        }
        if (this._easyEffectsChip) {
            this._easyEffectsChip.destroy();
            this._easyEffectsChip = null;
        }
        if (this._mprisStrip) {
            this._mprisStrip.destroy();
            this._mprisStrip = null;
        }

        if (this._panelMicIcon) {
            this._panelMicIcon.destroy();
            this._panelMicIcon = null;
        }

        if (this.menu) {
            if (this.menuManager && typeof this.menuManager.removeMenu === 'function')
                this.menuManager.removeMenu(this.menu);
            this.menu.destroy();
            this.menu = null;
        }
        this.menuManager = null;

        if (this.settings) {
            if (typeof this.settings.finalize === 'function')
                this.settings.finalize();
            this.settings = null;
        }
    }
}

function main(metadata, orientation, panel_height, instanceId) {
    return new ModernSoundMixerApplet(metadata, orientation, panel_height, instanceId);
}
