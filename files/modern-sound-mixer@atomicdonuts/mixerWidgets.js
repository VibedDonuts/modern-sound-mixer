// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// Reusable, theme-native St/PopupMenu widgets for Modern Sound Mixer v2.0.

const Clutter = imports.gi.Clutter;
const Gettext = imports.gettext;
const Gtk = imports.gi.Gtk;
const Pango = imports.gi.Pango;
const St = imports.gi.St;
const Extension = imports.ui.extension;
const PopupMenu = imports.ui.popupMenu;
const Slider = imports.ui.slider;
const Tooltips = imports.ui.tooltips;
const AlbumArt = imports.misc.albumArt;
const SignalManager = imports.misc.signalManager;

const Me = Extension.getCurrentExtension();
const AudioController = Me.imports.audioController;

const UUID = 'modern-sound-mixer@atomicdonuts';

function _(str) {
    return Gettext.dgettext(UUID, str);
}

function _destroyTooltip(tooltip) {
    if (!tooltip)
        return;
    try {
        if (typeof tooltip.destroy === 'function')
            tooltip.destroy();
    } catch (e) {
        // ignore tooltip destroy errors
    }
}

function _disconnectRawPairs(pairs) {
    if (!pairs || !pairs.length)
        return;
    for (let i = 0; i < pairs.length; i++) {
        let [obj, sigId] = pairs[i];
        try {
            obj.disconnect(sigId);
        } catch (e) {
            // ignore
        }
    }
    pairs.length = 0;
}

function _installSliderScrollGuard(signals, slider, onStep) {
    signals.connect(slider.actor, 'captured-event', (actor, event) => {
        if (event.type() !== Clutter.EventType.SCROLL)
            return Clutter.EVENT_PROPAGATE;

        let direction = event.get_scroll_direction();
        if (direction === Clutter.ScrollDirection.SMOOTH)
            return Clutter.EVENT_STOP;
        if (direction === Clutter.ScrollDirection.UP) {
            onStep(1);
            return Clutter.EVENT_STOP;
        }
        if (direction === Clutter.ScrollDirection.DOWN) {
            onStep(-1);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    });
}

function _drawSliderMark(area, markPos) {
    if (markPos <= 0 || !area)
        return;

    let cr = area.get_context();
    try {
        let [width, height] = area.get_surface_size();
        if (width <= 0 || height <= 0)
            return;

        let themeNode = area.get_theme_node();
        let handleRadius = themeNode.get_length('-slider-handle-radius') || 0;
        let sliderWidth = width - 2 * handleRadius;
        if (sliderWidth <= 0)
            return;

        let rtl = area.get_direction() === St.TextDirection.RTL;
        let markX = rtl
            ? width - handleRadius - sliderWidth * markPos
            : handleRadius + sliderWidth * markPos;

        let fg = themeNode.get_foreground_color();
        cr.setSourceRGBA(fg.red / 255, fg.green / 255, fg.blue / 255, 0.65);
        cr.setLineWidth(2);
        cr.moveTo(markX, 2);
        cr.lineTo(markX, Math.max(2, height - 2));
        cr.stroke();
    } finally {
        cr.$dispose();
    }
}

class PeakMeterBar {
    constructor(signals) {
        this._signals = signals;
        this._level = 0;
        this._destroyed = false;

        this.actor = new St.DrawingArea({
            style_class: 'msm-peak-bar',
            x_expand: true
        });
        this.actor.visible = false;
        this._signals.connect(this.actor, 'repaint', (area) => this._repaint(area));
    }

    setVisible(visible) {
        if (this._destroyed)
            return;
        this.actor.visible = Boolean(visible);
        if (!visible)
            this._level = 0;
    }

    setLevel(level) {
        if (this._destroyed || !this.actor.visible)
            return;
        let next = Math.max(0, Math.min(1, Number(level) || 0));
        if (Math.abs(next - this._level) < 0.01 && !(next === 0 && this._level !== 0))
            return;
        this._level = next;
        this.actor.queue_repaint();
    }

    _repaint(area) {
        if (this._destroyed || !area)
            return;
        let cr = area.get_context();
        try {
            let [width, height] = area.get_surface_size();
            if (width <= 0 || height <= 0)
                return;

            let themeNode = area.get_theme_node();
            let fg = themeNode.get_foreground_color();

            // Subtle track
            cr.setSourceRGBA(fg.red / 255, fg.green / 255, fg.blue / 255, 0.14);
            cr.rectangle(0, 0, width, height);
            cr.fill();

            if (this._level > 0.005) {
                let rtl = area.get_direction() === St.TextDirection.RTL;
                let fillW = Math.max(1, width * this._level);
                let fillX = rtl ? width - fillW : 0;
                if (this._level > 0.88)
                    cr.setSourceRGBA(0.95, 0.45, 0.25, 0.85);
                else
                    cr.setSourceRGBA(fg.red / 255, fg.green / 255, fg.blue / 255, 0.6);
                cr.rectangle(fillX, 0, fillW, height);
                cr.fill();
            }
        } finally {
            cr.$dispose();
        }
    }

    destroy() {
        this._destroyed = true;
    }
}

// ----------------------------------------------------------------------
// Master Volume Row
// ----------------------------------------------------------------------

var MasterVolumeRow = class MasterVolumeRow {
    constructor(callbacks) {
        this._callbacks = callbacks || {};
        this._signals = new SignalManager.SignalManager();
        this._updating = false;
        this._markPos = 0;
        this._available = false;
        this._destroyed = false;

        this.item = new PopupMenu.PopupBaseMenuItem({
            activate: false,
            hover: false,
            style_class: 'msm-master-row'
        });

        this._container = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'msm-master-row'
        });

        this._muteIcon = new St.Icon({
            icon_name: 'xsi-audio-volume-muted-symbolic',
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 16
        });

        this._muteButton = new St.Button({
            style_class: 'msm-mute-button',
            reactive: true,
            can_focus: true,
            track_hover: true,
            toggle_mode: false,
            child: this._muteIcon,
            y_align: Clutter.ActorAlign.CENTER
        });
        this._lastMuteTooltip = _('Mute / Unmute');
        this._muteTooltip = new Tooltips.Tooltip(this._muteButton, this._lastMuteTooltip);

        this._slider = new Slider.Slider(0, false);
        this._slider.actor.set_x_expand(true);
        this._slider.actor.set_y_align(Clutter.ActorAlign.CENTER);

        this._percentLabel = new St.Label({
            text: '0%',
            style_class: 'msm-percent-label',
            y_align: Clutter.ActorAlign.CENTER
        });

        this._container.add_child(this._muteButton);
        this._container.add_child(this._slider.actor);
        this._container.add_child(this._percentLabel);

        this.item.addActor(this._container, { expand: true, span: -1, align: St.Align.START });

        this._signals.connect(this._muteButton, 'clicked', () => {
            if (this._updating || !this._available || this._destroyed)
                return;
            if (this._callbacks.onToggleMute)
                this._callbacks.onToggleMute();
        });

        this._signals.connect(this._slider, 'value-changed', (slider, value) => {
            if (this._updating || !this._available || this._destroyed)
                return;
            if (this._callbacks.onVolumeChanged)
                this._callbacks.onVolumeChanged(value);
        });

        this._signals.connect(this._slider, 'drag-end', () => {
            if (this._updating || !this._available || this._destroyed)
                return;
            if (this._callbacks.onDragEnd)
                this._callbacks.onDragEnd();
        });

        this._signals.connect(this._slider.actor, 'repaint', (area) => {
            if (!this._destroyed)
                _drawSliderMark(area, this._markPos);
        });

        _installSliderScrollGuard(this._signals, this._slider, (dir) => {
            if (this._updating || !this._available || this._destroyed)
                return;
            let step = typeof this._callbacks.scrollStepProvider === 'function'
                ? Math.max(1, Math.min(15, Number(this._callbacks.scrollStepProvider()) || 5))
                : 5;
            if (this._callbacks.onStepVolume) {
                this._callbacks.onStepVolume(dir * step);
            } else if (this._callbacks.onVolumeChanged) {
                let next = Math.max(0, Math.min(1, this._slider.value + dir * (step / 100)));
                this._slider.setValue(next);
                this._callbacks.onVolumeChanged(next);
            }
        });
    }

    setMark(markPos) {
        let clamped = Number(markPos) > 0 ? Math.max(0, Math.min(1, Number(markPos))) : 0;
        if (this._markPos === clamped)
            return;
        this._markPos = clamped;
        if (!this._destroyed && this._slider && this._slider.actor)
            this._slider.actor.queue_repaint();
    }

    update(masterState) {
        if (this._destroyed || !masterState)
            return;

        this._updating = true;
        try {
            let available = Boolean(masterState.available);
            this._available = available;

            this._muteButton.reactive = available;
            this._muteButton.can_focus = available;
            this._slider.actor.reactive = available;
            this._slider.actor.can_focus = available;
            this.item.actor.opacity = available ? 255 : 140;

            if (available) {
                this._muteIcon.icon_name = masterState.iconName || 'xsi-audio-volume-high-symbolic';
                this._muteButton.change_style_pseudo_class('checked', Boolean(masterState.isMuted));
                this._percentLabel.text = `${masterState.percent}%`;
                let muteTip = masterState.isMuted ? _('Unmute output') : _('Mute output');
                if (muteTip !== this._lastMuteTooltip) {
                    this._lastMuteTooltip = muteTip;
                    this._muteTooltip.set_text(muteTip);
                }

                if (!this._slider._dragging) {
                    let sliderVal = Number(masterState.sliderValue);
                    if (isNaN(sliderVal))
                        sliderVal = 0;
                    this._slider.setValue(Math.max(0, Math.min(1, sliderVal)));
                }
            } else {
                this._muteIcon.icon_name = 'xsi-audio-volume-muted-symbolic';
                this._muteButton.change_style_pseudo_class('checked', true);
                this._percentLabel.text = '--%';
                let unavailableTip = _('Audio unavailable');
                if (unavailableTip !== this._lastMuteTooltip) {
                    this._lastMuteTooltip = unavailableTip;
                    this._muteTooltip.set_text(unavailableTip);
                }
                if (!this._slider._dragging)
                    this._slider.setValue(0);
            }
        } finally {
            this._updating = false;
        }
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;

        this._signals.disconnectAllSignals();
        _destroyTooltip(this._muteTooltip);
        this._muteTooltip = null;
        if (this.item) {
            this.item.destroy();
            this.item = null;
        }
    }
};

// ----------------------------------------------------------------------
// Output Device Selector (with nested Bluetooth/card profiles when expanded)
// ----------------------------------------------------------------------

var OutputDeviceSelector = class OutputDeviceSelector {
    constructor(callbacks) {
        this._callbacks = callbacks || {};
        this._signals = new SignalManager.SignalManager();
        this._rowSignals = [];
        this._rowTooltips = [];
        this._expanded = Boolean(this._callbacks.expandByDefault);
        this._hideWhenSingle = Boolean(this._callbacks.hideWhenSingle);
        this._devices = [];
        this._destroyed = false;

        this.item = new PopupMenu.PopupMenuSection();

        this._toggleBox = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER
        });

        this._activeIcon = new St.Icon({
            icon_name: 'xsi-audio-speakers-symbolic',
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 16
        });

        this._activeLabel = new St.Label({
            text: _('No output device'),
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'msm-device-toggle-label'
        });
        this._activeLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        this._chevronIcon = new St.Icon({
            icon_name: this._expanded ? 'xsi-pan-up-symbolic' : 'xsi-pan-down-symbolic',
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 14
        });

        this._toggleBox.add_child(this._activeIcon);
        this._toggleBox.add_child(this._activeLabel);
        this._toggleBox.add_child(this._chevronIcon);

        this._toggleButton = new St.Button({
            style_class: 'msm-device-toggle',
            reactive: true,
            can_focus: true,
            track_hover: true,
            x_expand: true,
            x_fill: true,
            child: this._toggleBox
        });
        this._lastToggleTip = '';
        this._toggleTooltip = new Tooltips.Tooltip(this._toggleButton, '');

        this._listBox = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'msm-device-list'
        });
        this._listBox.visible = this._expanded;

        this.item.box.add_child(this._toggleButton);
        this.item.box.add_child(this._listBox);

        this._signals.connect(this._toggleButton, 'clicked', () => {
            if (this._destroyed || this._devices.length === 0)
                return;
            this.setExpanded(!this._expanded);
        });
    }

    setHideWhenSingle(hide) {
        if (this._destroyed)
            return;
        this._hideWhenSingle = Boolean(hide);
        this._syncVisibility();
    }

    setExpanded(expanded) {
        if (this._destroyed)
            return;
        this._expanded = Boolean(expanded) && this._devices.length > 0;
        this._listBox.visible = this._expanded;
        this._chevronIcon.icon_name = this._expanded ? 'xsi-pan-up-symbolic' : 'xsi-pan-down-symbolic';
    }

    resetOnMenuOpen(expandByDefault) {
        this.setExpanded(Boolean(expandByDefault));
    }

    _syncVisibility() {
        let active = this._devices.find(d => d.isActive) || this._devices[0] || null;
        let hasProfiles = Boolean(active && Array.isArray(active.profiles) && active.profiles.length > 1);
        // Always stay visible when the single device has switchable profiles (e.g., Bluetooth A2DP/HFP)
        let shouldHide = this._hideWhenSingle && this._devices.length <= 1 && !hasProfiles;
        this.item.actor.visible = !shouldHide;
        this._listBox.visible = !shouldHide && this._expanded && this._devices.length > 0;
    }

    update(devices) {
        if (this._destroyed)
            return;

        this._devices = Array.isArray(devices) ? devices : [];
        let active = this._devices.find(d => d.isActive) || this._devices[0] || null;

        if (active) {
            let label = active.displayLabel || active.description || active.origin || _('Output device');
            this._toggleButton.reactive = true;
            this._toggleButton.can_focus = true;
            this._activeIcon.icon_name = active.iconName || 'xsi-audio-speakers-symbolic';
            this._activeLabel.text = label;
            this._chevronIcon.visible = this._devices.length > 0;
            let tip = active.alias && active.rawLabel && active.alias !== active.rawLabel
                ? `${label} (${active.rawLabel})`
                : label;
            if (tip !== this._lastToggleTip) {
                this._lastToggleTip = tip;
                this._toggleTooltip.set_text(tip);
            }
        } else {
            this._toggleButton.reactive = false;
            this._toggleButton.can_focus = false;
            this._activeIcon.icon_name = 'xsi-audio-speakers-symbolic';
            this._activeLabel.text = _('No output device');
            this._chevronIcon.visible = false;
            this._expanded = false;
        }

        this._rebuildList();
        this._chevronIcon.icon_name = this._expanded ? 'xsi-pan-up-symbolic' : 'xsi-pan-down-symbolic';
        this._syncVisibility();
    }

    _clearRowTooltips() {
        for (let i = 0; i < this._rowTooltips.length; i++)
            _destroyTooltip(this._rowTooltips[i]);
        this._rowTooltips = [];
    }

    _rebuildList() {
        _disconnectRawPairs(this._rowSignals);
        this._clearRowTooltips();
        this._listBox.destroy_all_children();

        for (let i = 0; i < this._devices.length; i++) {
            let dev = this._devices[i];
            let displayLabel = dev.displayLabel || dev.description || _('Audio Output');

            let rowBox = new St.BoxLayout({
                vertical: false,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER
            });

            let icon = new St.Icon({
                icon_name: dev.iconName || 'xsi-audio-speakers-symbolic',
                icon_type: St.IconType.SYMBOLIC,
                icon_size: 16
            });

            let textBox = new St.BoxLayout({
                vertical: true,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER
            });

            let nameLabel = new St.Label({
                text: displayLabel,
                style_class: 'msm-device-item-label'
            });
            nameLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            textBox.add_child(nameLabel);

            let subText = dev.alias && dev.rawLabel && dev.alias !== dev.rawLabel
                ? dev.rawLabel
                : (dev.origin && dev.origin !== displayLabel ? dev.origin : '');
            if (subText) {
                let originLabel = new St.Label({
                    text: subText,
                    style_class: 'msm-device-item-origin'
                });
                originLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                textBox.add_child(originLabel);
            }

            let checkIcon = new St.Icon({
                icon_name: 'xsi-object-select-symbolic',
                icon_type: St.IconType.SYMBOLIC,
                icon_size: 14,
                opacity: dev.isActive ? 255 : 0
            });

            rowBox.add_child(icon);
            rowBox.add_child(textBox);
            rowBox.add_child(checkIcon);

            let btn = new St.Button({
                style_class: 'msm-device-item',
                reactive: true,
                can_focus: true,
                track_hover: true,
                x_expand: true,
                x_fill: true,
                child: rowBox
            });
            if (dev.isActive)
                btn.add_style_pseudo_class('active');

            if (dev.alias && dev.rawLabel && dev.alias !== dev.rawLabel)
                this._rowTooltips.push(new Tooltips.Tooltip(btn, `${displayLabel} — ${dev.rawLabel}`));

            let deviceId = dev.id;
            let sigId = btn.connect('clicked', () => {
                if (this._destroyed)
                    return;
                if (this._callbacks.onSelectDevice)
                    this._callbacks.onSelectDevice(deviceId);
            });
            this._rowSignals.push([btn, sigId]);
            this._listBox.add_child(btn);

            // Bluetooth / multi-profile selector (hidden inside expanded Output list)
            if (Array.isArray(dev.profiles) && dev.profiles.length > 1) {
                let profBox = new St.BoxLayout({
                    vertical: true,
                    x_expand: true,
                    style_class: 'msm-profile-list'
                });
                let profHeader = new St.Label({
                    text: _('Profile'),
                    style_class: 'msm-profile-header'
                });
                profBox.add_child(profHeader);

                for (let j = 0; j < dev.profiles.length; j++) {
                    let prof = dev.profiles[j];
                    let pRow = new St.BoxLayout({
                        vertical: false,
                        x_expand: true,
                        y_align: Clutter.ActorAlign.CENTER
                    });
                    let pLabel = new St.Label({
                        text: prof.label || prof.id,
                        x_expand: true,
                        style_class: 'msm-profile-label'
                    });
                    pLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                    let pCheck = new St.Icon({
                        icon_name: 'xsi-object-select-symbolic',
                        icon_type: St.IconType.SYMBOLIC,
                        icon_size: 12,
                        opacity: prof.isActive ? 255 : 0
                    });
                    pRow.add_child(pLabel);
                    pRow.add_child(pCheck);

                    let pBtn = new St.Button({
                        style_class: 'msm-profile-item',
                        reactive: true,
                        can_focus: true,
                        track_hover: true,
                        x_expand: true,
                        x_fill: true,
                        child: pRow
                    });
                    if (prof.isActive)
                        pBtn.add_style_pseudo_class('active');

                    let profId = prof.id;
                    let pSigId = pBtn.connect('clicked', () => {
                        if (this._destroyed)
                            return;
                        if (this._callbacks.onSelectProfile)
                            this._callbacks.onSelectProfile(deviceId, profId);
                    });
                    this._rowSignals.push([pBtn, pSigId]);
                    profBox.add_child(pBtn);
                }

                this._listBox.add_child(profBox);
            }
        }
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;

        _disconnectRawPairs(this._rowSignals);
        this._clearRowTooltips();
        this._signals.disconnectAllSignals();
        _destroyTooltip(this._toggleTooltip);
        this._toggleTooltip = null;
        if (this.item) {
            this.item.destroy();
            this.item = null;
        }
    }
};

// ----------------------------------------------------------------------
// Adaptive Microphone / Input Row (Auto / Always / Never)
// ----------------------------------------------------------------------

var MicVolumeRow = class MicVolumeRow {
    constructor(callbacks) {
        this._callbacks = callbacks || {};
        this._signals = new SignalManager.SignalManager();
        this._rowSignals = [];
        this._updating = false;
        this._available = false;
        this._isRecording = false;
        this._visibilityMode = this._callbacks.visibilityMode || 'auto';
        this._showPeakMeter = Boolean(this._callbacks.showPeakMeter);
        this._inputs = [];
        this._expanded = false;
        this._destroyed = false;

        this.item = new PopupMenu.PopupMenuSection();
        this.item.actor.add_style_class_name('msm-mic-section');

        this._rowBox = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'msm-master-row'
        });

        this._muteIcon = new St.Icon({
            icon_name: 'xsi-microphone-sensitivity-muted-symbolic',
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 16
        });

        this._muteButton = new St.Button({
            style_class: 'msm-mute-button',
            reactive: true,
            can_focus: true,
            track_hover: true,
            child: this._muteIcon,
            y_align: Clutter.ActorAlign.CENTER
        });
        this._lastMuteTip = _('Mute / Unmute microphone');
        this._muteTooltip = new Tooltips.Tooltip(this._muteButton, this._lastMuteTip);

        this._sliderCol = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 2px;'
        });
        this._slider = new Slider.Slider(0, false);
        this._slider.actor.set_x_expand(true);
        this._slider.actor.set_y_align(Clutter.ActorAlign.CENTER);
        this._peakBar = new PeakMeterBar(this._signals);
        this._peakBar.setVisible(this._showPeakMeter);
        this._sliderCol.add_child(this._slider.actor);
        this._sliderCol.add_child(this._peakBar.actor);

        this._percentLabel = new St.Label({
            text: '0%',
            style_class: 'msm-percent-label',
            y_align: Clutter.ActorAlign.CENTER
        });

        this._inputToggleIcon = new St.Icon({
            icon_name: 'xsi-pan-down-symbolic',
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 14
        });
        this._inputToggleBtn = new St.Button({
            style_class: 'msm-route-button',
            reactive: true,
            can_focus: true,
            track_hover: true,
            child: this._inputToggleIcon,
            y_align: Clutter.ActorAlign.CENTER
        });
        this._inputToggleTip = new Tooltips.Tooltip(this._inputToggleBtn, _('Switch microphone'));
        this._inputToggleBtn.visible = false;

        this._rowBox.add_child(this._muteButton);
        this._rowBox.add_child(this._sliderCol);
        this._rowBox.add_child(this._percentLabel);
        this._rowBox.add_child(this._inputToggleBtn);

        this._inputListBox = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'msm-device-list'
        });
        this._inputListBox.visible = false;

        this.item.box.add_child(this._rowBox);
        this.item.box.add_child(this._inputListBox);

        this._signals.connect(this._muteButton, 'clicked', () => {
            if (this._updating || !this._available || this._destroyed)
                return;
            if (this._callbacks.onToggleMute)
                this._callbacks.onToggleMute();
        });

        this._signals.connect(this._slider, 'value-changed', (slider, value) => {
            if (this._updating || !this._available || this._destroyed)
                return;
            if (this._callbacks.onVolumeChanged)
                this._callbacks.onVolumeChanged(value);
        });

        this._signals.connect(this._inputToggleBtn, 'clicked', () => {
            if (this._destroyed || this._inputs.length < 2)
                return;
            this._expanded = !this._expanded;
            this._inputListBox.visible = this._expanded;
            this._inputToggleIcon.icon_name = this._expanded ? 'xsi-pan-up-symbolic' : 'xsi-pan-down-symbolic';
        });

        _installSliderScrollGuard(this._signals, this._slider, (dir) => {
            if (this._updating || !this._available || this._destroyed)
                return;
            let next = Math.max(0, Math.min(1, this._slider.value + dir * 0.05));
            if (next === this._slider.value && dir < 0)
                return;
            this._slider.setValue(next);
            if (this._callbacks.onVolumeChanged)
                this._callbacks.onVolumeChanged(next);
        });

        this._syncVisibility();
    }

    setVisibilityMode(mode) {
        if (this._destroyed)
            return;
        this._visibilityMode = mode || 'auto';
        this._syncVisibility();
    }

    setShowPeakMeter(show) {
        if (this._destroyed)
            return;
        this._showPeakMeter = Boolean(show);
        this._peakBar.setVisible(this._showPeakMeter);
    }

    setPeakLevel(level) {
        if (!this._destroyed && this.item.actor.visible)
            this._peakBar.setLevel(level);
    }

    resetOnMenuOpen() {
        this._expanded = false;
        this._inputListBox.visible = false;
        this._inputToggleIcon.icon_name = 'xsi-pan-down-symbolic';
    }

    _syncVisibility() {
        if (this._destroyed)
            return;
        let show = false;
        if (this._visibilityMode === 'always')
            show = this._available || this._inputs.length > 0;
        else if (this._visibilityMode === 'auto')
            show = this._isRecording && this._available;
        this.item.actor.visible = show;
        if (!show) {
            this._expanded = false;
            this._inputListBox.visible = false;
            this._peakBar.setLevel(0);
        }
    }

    updateMic(micState) {
        if (this._destroyed || !micState)
            return;

        this._updating = true;
        try {
            this._available = Boolean(micState.available);
            this._isRecording = Boolean(micState.isRecording);
            this._muteIcon.icon_name = micState.iconName || 'xsi-microphone-sensitivity-muted-symbolic';
            this._muteButton.change_style_pseudo_class('checked', Boolean(micState.isMuted));
            this._percentLabel.text = this._available ? `${micState.percent}%` : '--%';

            let tip = micState.deviceName
                ? `${micState.isMuted ? _('Unmute') : _('Mute')} ${micState.deviceName}`
                : (micState.isMuted ? _('Unmute microphone') : _('Mute microphone'));
            if (tip !== this._lastMuteTip) {
                this._lastMuteTip = tip;
                this._muteTooltip.set_text(tip);
            }

            if (!this._slider._dragging) {
                let v = Number(micState.sliderValue);
                this._slider.setValue(isNaN(v) ? 0 : Math.max(0, Math.min(1, v)));
            }
        } finally {
            this._updating = false;
        }
        this._syncVisibility();
    }

    updateInputs(devices) {
        if (this._destroyed)
            return;
        this._inputs = Array.isArray(devices) ? devices : [];
        let hasMultiple = this._inputs.length > 1;
        this._inputToggleBtn.visible = hasMultiple;
        if (!hasMultiple) {
            this._expanded = false;
            this._inputListBox.visible = false;
        }

        _disconnectRawPairs(this._rowSignals);
        this._inputListBox.destroy_all_children();

        for (let i = 0; i < this._inputs.length; i++) {
            let dev = this._inputs[i];
            let label = dev.displayLabel || dev.description || _('Microphone');
            let row = new St.BoxLayout({
                vertical: false,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER
            });
            let icon = new St.Icon({
                icon_name: 'xsi-audio-input-microphone-symbolic',
                icon_type: St.IconType.SYMBOLIC,
                icon_size: 14
            });
            let text = new St.Label({
                text: label,
                x_expand: true,
                style_class: 'msm-device-item-label'
            });
            text.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            let check = new St.Icon({
                icon_name: 'xsi-object-select-symbolic',
                icon_type: St.IconType.SYMBOLIC,
                icon_size: 12,
                opacity: dev.isActive ? 255 : 0
            });
            row.add_child(icon);
            row.add_child(text);
            row.add_child(check);

            let btn = new St.Button({
                style_class: 'msm-device-item',
                reactive: true,
                can_focus: true,
                track_hover: true,
                x_expand: true,
                x_fill: true,
                child: row
            });
            if (dev.isActive)
                btn.add_style_pseudo_class('active');

            let devId = dev.id;
            let sigId = btn.connect('clicked', () => {
                if (this._destroyed)
                    return;
                this._expanded = false;
                this._inputListBox.visible = false;
                this._inputToggleIcon.icon_name = 'xsi-pan-down-symbolic';
                if (this._callbacks.onSelectInput)
                    this._callbacks.onSelectInput(devId);
            });
            this._rowSignals.push([btn, sigId]);
            this._inputListBox.add_child(btn);
        }
        this._syncVisibility();
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;

        this._peakBar.destroy();
        _disconnectRawPairs(this._rowSignals);
        this._signals.disconnectAllSignals();
        _destroyTooltip(this._muteTooltip);
        _destroyTooltip(this._inputToggleTip);
        this._muteTooltip = null;
        this._inputToggleTip = null;
        if (this.item) {
            this.item.destroy();
            this.item = null;
        }
    }
};

// ----------------------------------------------------------------------
// Per-App Stream Row (with inline routing, opt-in peak meter & 150% mark)
// ----------------------------------------------------------------------

var AppStreamRow = class AppStreamRow {
    constructor(entry, callbacks) {
        this._id = entry.id;
        this._callbacks = callbacks || {};
        this._signals = new SignalManager.SignalManager();
        this._routeSignals = [];
        this._updating = false;
        this._showIcon = callbacks && callbacks.showAppIcons !== undefined
            ? Boolean(callbacks.showAppIcons)
            : true;
        this._showPeakMeter = Boolean(callbacks && callbacks.showPeakMeters);
        this._markPos = Number(callbacks && callbacks.appMarkPos) || 0;
        this._outputDevices = Array.isArray(callbacks && callbacks.outputDevices)
            ? callbacks.outputDevices
            : [];
        this._routingAvailable = callbacks && callbacks.routingAvailable !== undefined
            ? Boolean(callbacks.routingAvailable)
            : true;
        this._currentOutputId = entry.currentOutputId || null;
        this._sortName = (entry.displayName || '').toLowerCase();
        this._routeExpanded = false;
        this._lastRouteSignature = '';
        this._destroyed = false;

        this.actor = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'msm-app-row'
        });

        this._metaRow = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'msm-app-meta'
        });

        this._appIcon = new St.Icon({
            icon_name: entry.iconName || 'xsi-audio-x-generic-symbolic',
            icon_type: entry.isGenericIcon ? St.IconType.SYMBOLIC : St.IconType.FULLCOLOR,
            icon_size: 16,
            style_class: 'msm-app-icon'
        });
        this._appIcon.visible = this._showIcon;

        this._nameLabel = new St.Label({
            text: entry.displayName || _('Unknown Application'),
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'msm-app-label',
            reactive: true
        });
        this._nameLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._lastNameTooltip = entry.displayName || '';
        this._nameTooltip = new Tooltips.Tooltip(this._nameLabel, this._lastNameTooltip);

        this._routeIcon = new St.Icon({
            icon_name: 'xsi-audio-speakers-symbolic',
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 13
        });
        this._routeButton = new St.Button({
            style_class: 'msm-route-button',
            reactive: true,
            can_focus: true,
            track_hover: true,
            child: this._routeIcon,
            y_align: Clutter.ActorAlign.CENTER
        });
        this._lastRouteTip = _('Route to output device');
        this._routeTooltip = new Tooltips.Tooltip(this._routeButton, this._lastRouteTip);
        this._routeButton.visible = this._routingAvailable && this._outputDevices.length > 1;

        this._metaRow.add_child(this._appIcon);
        this._metaRow.add_child(this._nameLabel);
        this._metaRow.add_child(this._routeButton);

        this._controlRow = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'msm-app-control'
        });

        this._muteIcon = new St.Icon({
            icon_name: 'xsi-audio-volume-high-symbolic',
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 14
        });

        this._muteButton = new St.Button({
            style_class: 'msm-mute-button',
            reactive: true,
            can_focus: true,
            track_hover: true,
            child: this._muteIcon,
            y_align: Clutter.ActorAlign.CENTER
        });

        this._sliderCol = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 2px;'
        });

        this._slider = new Slider.Slider(0, false);
        this._slider.actor.set_x_expand(true);
        this._slider.actor.set_y_align(Clutter.ActorAlign.CENTER);

        this._peakBar = new PeakMeterBar(this._signals);
        this._peakBar.setVisible(this._showPeakMeter);

        this._sliderCol.add_child(this._slider.actor);
        this._sliderCol.add_child(this._peakBar.actor);

        this._percentLabel = new St.Label({
            text: '100%',
            style_class: 'msm-percent-label',
            y_align: Clutter.ActorAlign.CENTER
        });

        this._controlRow.add_child(this._muteButton);
        this._controlRow.add_child(this._sliderCol);
        this._controlRow.add_child(this._percentLabel);

        this._routeListBox = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'msm-route-list'
        });
        this._routeListBox.visible = false;

        this.actor.add_child(this._metaRow);
        this.actor.add_child(this._controlRow);
        this.actor.add_child(this._routeListBox);

        this._signals.connect(this._muteButton, 'clicked', () => {
            if (this._updating || this._destroyed)
                return;
            if (this._callbacks.onStreamToggleMute)
                this._callbacks.onStreamToggleMute(this._id);
        });

        this._signals.connect(this._routeButton, 'clicked', () => {
            if (this._destroyed || !this._routingAvailable || this._outputDevices.length < 2)
                return;
            this._routeExpanded = !this._routeExpanded;
            if (this._routeExpanded)
                this._rebuildRouteList(false);
            this._routeListBox.visible = this._routeExpanded;
        });

        this._signals.connect(this._slider, 'value-changed', (slider, value) => {
            if (this._updating || this._destroyed)
                return;
            if (this._callbacks.onStreamVolumeChanged)
                this._callbacks.onStreamVolumeChanged(this._id, value);
        });

        this._signals.connect(this._slider.actor, 'repaint', (area) => {
            if (!this._destroyed)
                _drawSliderMark(area, this._markPos);
        });

        _installSliderScrollGuard(this._signals, this._slider, (dir) => {
            if (this._updating || this._destroyed)
                return;
            let next = Math.max(0, Math.min(1, this._slider.value + dir * 0.05));
            if (next === this._slider.value && dir < 0)
                return;
            this._slider.setValue(next);
            if (this._callbacks.onStreamVolumeChanged)
                this._callbacks.onStreamVolumeChanged(this._id, next);
        });

        this.update(entry);
    }

    setShowIcon(show) {
        if (this._destroyed)
            return;
        this._showIcon = Boolean(show);
        this._appIcon.visible = this._showIcon;
    }

    setShowPeakMeter(show) {
        if (this._destroyed)
            return;
        this._showPeakMeter = Boolean(show);
        this._peakBar.setVisible(this._showPeakMeter);
    }

    setPeakLevel(level) {
        if (!this._destroyed)
            this._peakBar.setLevel(level);
    }

    setMark(markPos) {
        let clamped = Number(markPos) > 0 ? Math.max(0, Math.min(1, Number(markPos))) : 0;
        if (this._markPos === clamped)
            return;
        this._markPos = clamped;
        if (!this._destroyed && this._slider && this._slider.actor)
            this._slider.actor.queue_repaint();
    }

    setOutputDevices(devices, routingAvailable) {
        if (this._destroyed)
            return;
        this._outputDevices = Array.isArray(devices) ? devices : [];
        if (routingAvailable !== undefined)
            this._routingAvailable = Boolean(routingAvailable);
        let showRoute = this._routingAvailable && this._outputDevices.length > 1;
        this._routeButton.visible = showRoute;
        if (!showRoute) {
            this._routeExpanded = false;
            this._routeListBox.visible = false;
        } else if (this._routeExpanded) {
            this._rebuildRouteList(false);
        }
        this._syncRouteButtonVisual();
    }

    setRoutingAvailable(available) {
        this.setOutputDevices(this._outputDevices, available);
    }

    _computeRouteSignature() {
        let parts = [String(this._currentOutputId === null || this._currentOutputId === undefined ? '' : this._currentOutputId)];
        for (let i = 0; i < this._outputDevices.length; i++) {
            let d = this._outputDevices[i];
            parts.push(`${d.id}:${d.displayLabel || d.description || ''}:${d.iconName || ''}`);
        }
        return parts.join('|');
    }

    _syncRouteButtonVisual() {
        let current = this._outputDevices.find(d => d.id === this._currentOutputId);
        if (current) {
            this._routeIcon.icon_name = current.iconName || 'xsi-audio-speakers-symbolic';
            let tip = `${_('Output')}: ${current.displayLabel || current.description}`;
            if (tip !== this._lastRouteTip) {
                this._lastRouteTip = tip;
                this._routeTooltip.set_text(tip);
            }
        } else {
            this._routeIcon.icon_name = 'xsi-audio-speakers-symbolic';
            let tip = _('Route to output device');
            if (tip !== this._lastRouteTip) {
                this._lastRouteTip = tip;
                this._routeTooltip.set_text(tip);
            }
        }
    }

    _rebuildRouteList(force) {
        let sig = this._computeRouteSignature();
        if (!force && sig === this._lastRouteSignature)
            return;
        this._lastRouteSignature = sig;
        _disconnectRawPairs(this._routeSignals);
        this._routeListBox.destroy_all_children();

        for (let i = 0; i < this._outputDevices.length; i++) {
            let dev = this._outputDevices[i];
            let isCurrent = dev.id === this._currentOutputId;
            let row = new St.BoxLayout({
                vertical: false,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER
            });
            let icon = new St.Icon({
                icon_name: dev.iconName || 'xsi-audio-speakers-symbolic',
                icon_type: St.IconType.SYMBOLIC,
                icon_size: 13
            });
            let label = new St.Label({
                text: dev.displayLabel || dev.description || _('Audio Output'),
                x_expand: true,
                style_class: 'msm-route-label'
            });
            label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            let check = new St.Icon({
                icon_name: 'xsi-object-select-symbolic',
                icon_type: St.IconType.SYMBOLIC,
                icon_size: 12,
                opacity: isCurrent ? 255 : 0
            });
            row.add_child(icon);
            row.add_child(label);
            row.add_child(check);

            let btn = new St.Button({
                style_class: 'msm-route-item',
                reactive: true,
                can_focus: true,
                track_hover: true,
                x_expand: true,
                x_fill: true,
                child: row
            });
            if (isCurrent)
                btn.add_style_pseudo_class('active');

            let targetDevId = dev.id;
            let sigId = btn.connect('clicked', () => {
                if (this._destroyed)
                    return;
                this._routeExpanded = false;
                this._routeListBox.visible = false;
                if (this._callbacks.onMoveStream)
                    this._callbacks.onMoveStream(this._id, targetDevId);
            });
            this._routeSignals.push([btn, sigId]);
            this._routeListBox.add_child(btn);
        }
    }

    update(entry) {
        if (this._destroyed || !entry)
            return;

        this._updating = true;
        try {
            let name = entry.displayName || _('Unknown Application');
            this._sortName = name.toLowerCase();
            this._nameLabel.text = name;
            if (name !== this._lastNameTooltip) {
                this._lastNameTooltip = name;
                this._nameTooltip.set_text(name);
            }

            this._appIcon.icon_type = entry.isGenericIcon ? St.IconType.SYMBOLIC : St.IconType.FULLCOLOR;
            this._appIcon.icon_name = entry.iconName || 'xsi-audio-x-generic-symbolic';
            this._appIcon.visible = this._showIcon;

            this._currentOutputId = entry.currentOutputId !== undefined ? entry.currentOutputId : null;
            this._syncRouteButtonVisual();
            if (this._routeExpanded)
                this._rebuildRouteList(false);

            let fraction = Number(entry.fraction);
            if (isNaN(fraction))
                fraction = 0;
            let sliderVal = entry.sliderValue !== undefined ? Number(entry.sliderValue) : Math.max(0, Math.min(1, fraction));
            if (isNaN(sliderVal))
                sliderVal = 0;
            sliderVal = Math.max(0, Math.min(1, sliderVal));

            let isMuted = Boolean(entry.isMuted);
            let iconName = AudioController.volumeToIconName(fraction, isMuted, Boolean(entry.allowAmplified));
            this._muteIcon.icon_name = iconName;
            this._muteButton.change_style_pseudo_class('checked', isMuted);
            this._percentLabel.text = `${entry.percent}%`;

            if (!this._slider._dragging)
                this._slider.setValue(sliderVal);
        } finally {
            this._updating = false;
        }
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;

        this._peakBar.destroy();
        this._lastRouteSignature = '';
        _disconnectRawPairs(this._routeSignals);
        this._signals.disconnectAllSignals();
        _destroyTooltip(this._nameTooltip);
        _destroyTooltip(this._routeTooltip);
        this._nameTooltip = null;
        this._routeTooltip = null;
        if (this.actor) {
            this.actor.destroy();
            this.actor = null;
        }
    }
};

// ----------------------------------------------------------------------
// Scrollable Application Mixer List
// ----------------------------------------------------------------------

var AppMixerList = class AppMixerList {
    constructor(callbacks) {
        this._callbacks = callbacks || {};
        this._showAppIcons = this._callbacks.showAppIcons !== undefined
            ? Boolean(this._callbacks.showAppIcons)
            : true;
        this._showPlaceholder = this._callbacks.showPlaceholder !== undefined
            ? Boolean(this._callbacks.showPlaceholder)
            : true;
        this._showPeakMeters = Boolean(this._callbacks.showPeakMeters);
        this._appMarkPos = Number(this._callbacks.appMarkPos) || 0;
        this._outputDevices = [];
        this._routingAvailable = this._callbacks.routingAvailable !== undefined
            ? Boolean(this._callbacks.routingAvailable)
            : true;
        this._maxHeight = Number(this._callbacks.maxHeight) || 280;
        this._rows = new Map();
        this._orderedIds = [];
        this._destroyed = false;

        this.item = new PopupMenu.PopupMenuSection();

        this._sectionTitle = new St.Label({
            text: _('Applications'),
            style_class: 'msm-section-title'
        });

        this._scrollView = new St.ScrollView({
            hscrollbar_policy: Gtk.PolicyType.NEVER,
            vscrollbar_policy: Gtk.PolicyType.AUTOMATIC,
            style_class: 'msm-app-scroll',
            x_expand: true
        });
        this._applyScrollStyle();

        this._listBox = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'msm-app-list'
        });
        this._scrollView.add_actor(this._listBox);

        this._emptyLabel = new St.Label({
            text: _('No apps playing audio'),
            style_class: 'msm-empty-label',
            x_align: Clutter.ActorAlign.CENTER
        });

        this.item.box.add_child(this._sectionTitle);
        this.item.box.add_child(this._scrollView);
        this.item.box.add_child(this._emptyLabel);

        this._syncVisibility();
    }

    _applyScrollStyle() {
        this._scrollView.set_style(`max-height: ${this._maxHeight}px;`);
    }

    _syncVisibility() {
        if (this._destroyed)
            return;
        let hasRows = this._rows.size > 0;
        this._scrollView.visible = hasRows;
        this._emptyLabel.visible = !hasRows && this._showPlaceholder;
        this._sectionTitle.visible = hasRows || this._showPlaceholder;
        this.item.actor.visible = hasRows || this._showPlaceholder;
    }

    applyDisplaySettings(opts) {
        if (this._destroyed || !opts)
            return;

        if (opts.showAppIcons !== undefined) {
            this._showAppIcons = Boolean(opts.showAppIcons);
            for (let row of this._rows.values())
                row.setShowIcon(this._showAppIcons);
        }

        if (opts.showPeakMeters !== undefined) {
            this._showPeakMeters = Boolean(opts.showPeakMeters);
            for (let row of this._rows.values())
                row.setShowPeakMeter(this._showPeakMeters);
        }

        if (opts.showPlaceholder !== undefined)
            this._showPlaceholder = Boolean(opts.showPlaceholder);

        if (opts.maxHeight !== undefined && Number(opts.maxHeight) > 0) {
            this._maxHeight = Number(opts.maxHeight);
            this._applyScrollStyle();
        }

        this._syncVisibility();
    }

    setAppMark(markPos) {
        this._appMarkPos = Number(markPos) > 0 ? Math.max(0, Math.min(1, Number(markPos))) : 0;
        for (let row of this._rows.values())
            row.setMark(this._appMarkPos);
    }

    setOutputDevices(devices, routingAvailable) {
        this._outputDevices = Array.isArray(devices) ? devices : [];
        if (routingAvailable !== undefined)
            this._routingAvailable = Boolean(routingAvailable);
        for (let row of this._rows.values())
            row.setOutputDevices(this._outputDevices, this._routingAvailable);
    }

    setRoutingAvailable(available) {
        this._routingAvailable = Boolean(available);
        for (let row of this._rows.values())
            row.setRoutingAvailable(this._routingAvailable);
    }

    _compareStream(nameA, idA, nameB, idB) {
        let na = (nameA || '').toLowerCase();
        let nb = (nameB || '').toLowerCase();
        if (na < nb) return -1;
        if (na > nb) return 1;
        return Number(idA) - Number(idB);
    }

    _findInsertIndex(sortName, id) {
        for (let i = 0; i < this._orderedIds.length; i++) {
            let otherId = this._orderedIds[i];
            let otherRow = this._rows.get(otherId);
            if (!otherRow)
                continue;
            if (this._compareStream(sortName, id, otherRow._sortName, otherId) < 0)
                return i;
        }
        return this._orderedIds.length;
    }

    setPeakLevel(streamId, level) {
        let row = this._rows.get(streamId);
        if (row)
            row.setPeakLevel(level);
    }

    setStreams(entries) {
        if (this._destroyed)
            return;

        let list = Array.isArray(entries) ? entries : [];
        let incomingIds = new Set(list.map(e => e.id));

        for (let id of Array.from(this._rows.keys())) {
            if (!incomingIds.has(id))
                this.removeStream(id);
        }

        for (let i = 0; i < list.length; i++)
            this.addOrUpdateStream(list[i]);

        this._syncVisibility();
    }

    addOrUpdateStream(entry) {
        if (this._destroyed || !entry)
            return;

        let existing = this._rows.get(entry.id);
        if (existing) {
            let prevSortName = existing._sortName;
            existing.update(entry);
            if (existing._sortName !== prevSortName) {
                let oldIdx = this._orderedIds.indexOf(entry.id);
                if (oldIdx !== -1)
                    this._orderedIds.splice(oldIdx, 1);
                let newIdx = this._findInsertIndex(existing._sortName, entry.id);
                this._orderedIds.splice(newIdx, 0, entry.id);
                if (typeof this._listBox.set_child_at_index === 'function')
                    this._listBox.set_child_at_index(existing.actor, newIdx);
            }
            return;
        }

        let row = new AppStreamRow(entry, {
            showAppIcons: this._showAppIcons,
            showPeakMeters: this._showPeakMeters,
            appMarkPos: this._appMarkPos,
            outputDevices: this._outputDevices,
            routingAvailable: this._routingAvailable,
            onStreamVolumeChanged: (id, val) => {
                if (this._callbacks.onStreamVolumeChanged)
                    this._callbacks.onStreamVolumeChanged(id, val);
            },
            onStreamToggleMute: (id) => {
                if (this._callbacks.onStreamToggleMute)
                    this._callbacks.onStreamToggleMute(id);
            },
            onMoveStream: (streamId, deviceId) => {
                if (this._callbacks.onMoveStream)
                    this._callbacks.onMoveStream(streamId, deviceId);
            }
        });
        let insertIdx = this._findInsertIndex(row._sortName, entry.id);
        this._rows.set(entry.id, row);
        this._orderedIds.splice(insertIdx, 0, entry.id);
        if (typeof this._listBox.insert_child_at_index === 'function')
            this._listBox.insert_child_at_index(row.actor, insertIdx);
        else
            this._listBox.add_child(row.actor);
        this._syncVisibility();
    }

    removeStream(streamId) {
        if (this._destroyed)
            return;

        let row = this._rows.get(streamId);
        if (!row)
            return;

        this._rows.delete(streamId);
        let idx = this._orderedIds.indexOf(streamId);
        if (idx !== -1)
            this._orderedIds.splice(idx, 1);
        row.destroy();
        this._syncVisibility();
    }

    clear() {
        for (let row of this._rows.values())
            row.destroy();
        this._rows.clear();
        this._orderedIds = [];
        this._syncVisibility();
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;

        this.clear();
        if (this.item) {
            this.item.destroy();
            this.item = null;
        }
    }
};

// ----------------------------------------------------------------------
// Adaptive EasyEffects Chip (shown only when EasyEffects is running)
// ----------------------------------------------------------------------

var EasyEffectsChip = class EasyEffectsChip {
    constructor(callbacks) {
        this._callbacks = callbacks || {};
        this._signals = new SignalManager.SignalManager();
        this._presetSignals = [];
        this._enabled = callbacks && callbacks.enabled !== undefined ? Boolean(callbacks.enabled) : true;
        this._state = { running: false, bypassed: false, activePreset: '', presets: [] };
        this._presetsExpanded = false;
        this._destroyed = false;

        this.item = new PopupMenu.PopupMenuSection();

        this._bar = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'msm-easyeffects-bar'
        });

        this._icon = new St.Icon({
            icon_name: 'xsi-audio-volume-control-symbolic',
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 14
        });

        this._label = new St.Label({
            text: 'EasyEffects',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'msm-easyeffects-label'
        });

        this._bypassBtn = new St.Button({
            style_class: 'msm-chip-button',
            reactive: true,
            can_focus: true,
            track_hover: true,
            label: _('Bypass'),
            y_align: Clutter.ActorAlign.CENTER
        });

        this._presetBtn = new St.Button({
            style_class: 'msm-chip-button',
            reactive: true,
            can_focus: true,
            track_hover: true,
            label: _('Presets ▾'),
            y_align: Clutter.ActorAlign.CENTER
        });
        this._presetBtn.visible = false;

        this._bar.add_child(this._icon);
        this._bar.add_child(this._label);
        this._bar.add_child(this._bypassBtn);
        this._bar.add_child(this._presetBtn);

        this._presetList = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'msm-route-list'
        });
        this._presetList.visible = false;

        this.item.box.add_child(this._bar);
        this.item.box.add_child(this._presetList);

        this._signals.connect(this._bypassBtn, 'clicked', () => {
            if (this._destroyed)
                return;
            if (this._callbacks.onToggleBypass)
                this._callbacks.onToggleBypass();
        });

        this._signals.connect(this._presetBtn, 'clicked', () => {
            if (this._destroyed || this._state.presets.length === 0)
                return;
            this._presetsExpanded = !this._presetsExpanded;
            this._presetList.visible = this._presetsExpanded;
        });

        this._syncVisibility();
    }

    setEnabled(enabled) {
        if (this._destroyed)
            return;
        this._enabled = Boolean(enabled);
        this._syncVisibility();
    }

    resetOnMenuOpen() {
        this._presetsExpanded = false;
        this._presetList.visible = false;
    }

    _syncVisibility() {
        let visible = this._enabled && Boolean(this._state.running);
        this.item.actor.visible = visible;
        if (!visible) {
            this._presetsExpanded = false;
            this._presetList.visible = false;
        }
    }

    update(state) {
        if (this._destroyed || !state)
            return;
        this._state = state;

        this._bypassBtn.change_style_pseudo_class('active', Boolean(state.bypassed));
        this._bypassBtn.label = state.bypassed ? _('Bypassed') : _('Bypass');

        let presets = Array.isArray(state.presets) ? state.presets : [];
        this._presetBtn.visible = presets.length > 0;
        this._presetBtn.label = state.activePreset ? `${state.activePreset} ▾` : _('Presets ▾');

        _disconnectRawPairs(this._presetSignals);
        this._presetList.destroy_all_children();

        for (let i = 0; i < presets.length; i++) {
            let presetName = presets[i];
            let isActive = presetName === state.activePreset;
            let row = new St.BoxLayout({
                vertical: false,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER
            });
            let lbl = new St.Label({
                text: presetName,
                x_expand: true,
                style_class: 'msm-route-label'
            });
            lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            let chk = new St.Icon({
                icon_name: 'xsi-object-select-symbolic',
                icon_type: St.IconType.SYMBOLIC,
                icon_size: 12,
                opacity: isActive ? 255 : 0
            });
            row.add_child(lbl);
            row.add_child(chk);

            let btn = new St.Button({
                style_class: 'msm-route-item',
                reactive: true,
                can_focus: true,
                track_hover: true,
                x_expand: true,
                x_fill: true,
                child: row
            });
            if (isActive)
                btn.add_style_pseudo_class('active');

            let sigId = btn.connect('clicked', () => {
                if (this._destroyed)
                    return;
                this._presetsExpanded = false;
                this._presetList.visible = false;
                if (this._callbacks.onSelectPreset)
                    this._callbacks.onSelectPreset(presetName);
            });
            this._presetSignals.push([btn, sigId]);
            this._presetList.add_child(btn);
        }

        this._syncVisibility();
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;

        _disconnectRawPairs(this._presetSignals);
        this._signals.disconnectAllSignals();
        if (this.item) {
            this.item.destroy();
            this.item = null;
        }
    }
};

// ----------------------------------------------------------------------
// Compact MPRIS Media Strip (bottom of popup, shown only when player active)
// ----------------------------------------------------------------------

var MprisMediaStrip = class MprisMediaStrip {
    constructor(callbacks) {
        this._callbacks = callbacks || {};
        this._signals = new SignalManager.SignalManager();
        this._enabled = callbacks && callbacks.enabled !== undefined ? Boolean(callbacks.enabled) : true;
        this._showAlbumArt = callbacks && callbacks.showAlbumArt !== undefined ? Boolean(callbacks.showAlbumArt) : true;
        this._state = { hasPlayer: false };
        this._artLoader = new AlbumArt.AlbumArtLoader();
        this._lastArtUrl = null;
        this._destroyed = false;

        this.item = new PopupMenu.PopupMenuSection();
        this._separator = new PopupMenu.PopupSeparatorMenuItem();
        this.item.addMenuItem(this._separator);

        this._strip = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'msm-mpris-strip'
        });

        this._artBin = new St.Bin({
            style_class: 'msm-mpris-art',
            y_align: Clutter.ActorAlign.CENTER
        });
        this._setFallbackArt();

        this._metaBox = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'msm-mpris-meta'
        });

        this._titleLabel = new St.Label({
            text: '',
            style_class: 'msm-mpris-title'
        });
        this._titleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        this._artistLabel = new St.Label({
            text: '',
            style_class: 'msm-mpris-artist'
        });
        this._artistLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        this._metaBox.add_child(this._titleLabel);
        this._metaBox.add_child(this._artistLabel);

        this._metaButton = new St.Button({
            reactive: true,
            can_focus: true,
            track_hover: true,
            x_expand: true,
            x_fill: true,
            style_class: 'msm-mpris-meta-btn',
            child: this._metaBox
        });

        this._controlsBox = new St.BoxLayout({
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'msm-mpris-controls'
        });

        this._prevBtn = this._makeMediaBtn('xsi-media-skip-backward-symbolic', _('Previous track'), () => {
            if (this._callbacks.onPrevious)
                this._callbacks.onPrevious();
        });
        this._playPauseIcon = new St.Icon({
            icon_name: 'xsi-media-playback-start-symbolic',
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 15
        });
        this._playPauseBtn = new St.Button({
            style_class: 'msm-mute-button',
            reactive: true,
            can_focus: true,
            track_hover: true,
            child: this._playPauseIcon,
            y_align: Clutter.ActorAlign.CENTER
        });
        this._playPauseTip = new Tooltips.Tooltip(this._playPauseBtn, _('Play / Pause'));
        this._signals.connect(this._playPauseBtn, 'clicked', () => {
            if (!this._destroyed && this._callbacks.onPlayPause)
                this._callbacks.onPlayPause();
        });

        this._nextBtn = this._makeMediaBtn('xsi-media-skip-forward-symbolic', _('Next track'), () => {
            if (this._callbacks.onNext)
                this._callbacks.onNext();
        });

        this._playerPrevBtn = this._makeNavBtn('xsi-go-previous-symbolic', _('Previous player'), () => {
            if (this._callbacks.onPrevPlayer)
                this._callbacks.onPrevPlayer();
        });
        this._playerNextBtn = this._makeNavBtn('xsi-go-next-symbolic', _('Next player'), () => {
            if (this._callbacks.onNextPlayer)
                this._callbacks.onNextPlayer();
        });

        this._controlsBox.add_child(this._playerPrevBtn.btn);
        this._controlsBox.add_child(this._prevBtn.btn);
        this._controlsBox.add_child(this._playPauseBtn);
        this._controlsBox.add_child(this._nextBtn.btn);
        this._controlsBox.add_child(this._playerNextBtn.btn);

        this._strip.add_child(this._artBin);
        this._strip.add_child(this._metaButton);
        this._strip.add_child(this._controlsBox);

        this.item.box.add_child(this._strip);

        this._signals.connect(this._metaButton, 'clicked', () => {
            if (!this._destroyed && this._callbacks.onRaise)
                this._callbacks.onRaise();
        });

        this._syncVisibility();
    }

    _makeMediaBtn(iconName, tip, cb) {
        let icon = new St.Icon({
            icon_name: iconName,
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 14
        });
        let btn = new St.Button({
            style_class: 'msm-mute-button',
            reactive: true,
            can_focus: true,
            track_hover: true,
            child: icon,
            y_align: Clutter.ActorAlign.CENTER
        });
        let tooltip = new Tooltips.Tooltip(btn, tip);
        this._signals.connect(btn, 'clicked', () => {
            if (!this._destroyed)
                cb();
        });
        return { btn, tooltip };
    }

    _makeNavBtn(iconName, tip, cb) {
        let icon = new St.Icon({
            icon_name: iconName,
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 12
        });
        let btn = new St.Button({
            style_class: 'msm-mpris-nav',
            reactive: true,
            can_focus: true,
            track_hover: true,
            child: icon,
            y_align: Clutter.ActorAlign.CENTER
        });
        btn.visible = false;
        let tooltip = new Tooltips.Tooltip(btn, tip);
        this._signals.connect(btn, 'clicked', () => {
            if (!this._destroyed)
                cb();
        });
        return { btn, tooltip };
    }

    _setFallbackArt() {
        this._artBin.set_child(new St.Icon({
            icon_name: 'xsi-audio-x-generic-symbolic',
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 18,
            opacity: 165
        }));
    }

    setOptions(opts) {
        if (this._destroyed || !opts)
            return;
        if (opts.enabled !== undefined)
            this._enabled = Boolean(opts.enabled);
        if (opts.showAlbumArt !== undefined) {
            this._showAlbumArt = Boolean(opts.showAlbumArt);
            this._artBin.visible = this._showAlbumArt;
        }
        this._syncVisibility();
    }

    _syncVisibility() {
        let visible = this._enabled && Boolean(this._state.hasPlayer);
        this.item.actor.visible = visible;
        this._artBin.visible = this._showAlbumArt;
    }

    update(state) {
        if (this._destroyed || !state)
            return;
        this._state = state;

        if (!state.hasPlayer) {
            this._lastArtUrl = null;
            this._syncVisibility();
            return;
        }

        let title = state.title || state.identity || _('Media Player');
        let artist = state.artist || state.identity || '';
        this._titleLabel.text = title;
        this._artistLabel.text = artist;
        this._artistLabel.visible = Boolean(artist && artist !== title);

        this._playPauseIcon.icon_name = state.isPlaying
            ? 'xsi-media-playback-pause-symbolic'
            : 'xsi-media-playback-start-symbolic';

        this._prevBtn.btn.reactive = Boolean(state.canGoPrevious);
        this._prevBtn.btn.opacity = state.canGoPrevious ? 255 : 100;
        this._nextBtn.btn.reactive = Boolean(state.canGoNext);
        this._nextBtn.btn.opacity = state.canGoNext ? 255 : 100;

        let multi = Number(state.playerCount) > 1;
        this._playerPrevBtn.btn.visible = multi;
        this._playerNextBtn.btn.visible = multi;

        let artUrl = state.artUrl || '';
        if (this._showAlbumArt && artUrl !== this._lastArtUrl) {
            this._lastArtUrl = artUrl;
            if (!artUrl) {
                this._setFallbackArt();
            } else {
                this._artLoader.load(artUrl, 36, (actor) => {
                    if (this._destroyed)
                        return;
                    if (actor)
                        this._artBin.set_child(actor);
                    else
                        this._setFallbackArt();
                });
            }
        }

        this._syncVisibility();
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;

        if (this._artLoader) {
            this._artLoader.destroy();
            this._artLoader = null;
        }
        this._signals.disconnectAllSignals();
        _destroyTooltip(this._prevBtn && this._prevBtn.tooltip);
        _destroyTooltip(this._playPauseTip);
        _destroyTooltip(this._nextBtn && this._nextBtn.tooltip);
        _destroyTooltip(this._playerPrevBtn && this._playerPrevBtn.tooltip);
        _destroyTooltip(this._playerNextBtn && this._playerNextBtn.tooltip);
        if (this.item) {
            this.item.destroy();
            this.item = null;
        }
    }
};
