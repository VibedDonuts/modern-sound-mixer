// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// Safe wrapper around Cinnamon's native OSD window manager.

const Gio = imports.gi.Gio;
const Main = imports.ui.main;

/**
 * showOsd:
 * @iconName (string): themed icon name (prefer xsi-*-symbolic)
 * @label (string|null): optional label text to display below the icon
 * @levelPercent (number|null): 0..100 bar level, or null to hide the bar
 */
var showOsd = function(iconName, label, levelPercent) {
    try {
        if (!Main || !Main.osdWindowManager || typeof Main.osdWindowManager.show !== 'function')
            return;

        let icon = Gio.ThemedIcon.new(iconName || 'xsi-audio-volume-high-symbolic');
        let text = label ? String(label) : null;
        let level = null;
        if (typeof levelPercent === 'number' && !isNaN(levelPercent))
            level = Math.max(0, Math.min(100, Math.round(levelPercent)));

        Main.osdWindowManager.show(-1, icon, text, level);
    } catch (e) {
        // Ignore OSD errors in headless or unavailable sessions
    }
};
