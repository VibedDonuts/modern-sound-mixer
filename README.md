# Modern Sound Mixer (`modern-sound-mixer@atomicdonuts`)

A compact, adaptive Cinnamon applet providing a master volume control, quick output/input switching, Bluetooth profile switching, per-application volume and routing, MPRIS media controls, EasyEffects integration, and native OSD feedback on PipeWire or PulseAudio.

> [!WARNING]
> **Vibecoded project:** This applet was written entirely with AI. Please read [About & AI Transparency](#about--ai-transparency) below for details on testing, maintenance, and contributions.

## Features (v2.0)

### Adaptive Popup (Clean by Default)
- **Master Volume**: mute toggle, smooth slider with optional 100% tick mark and magnetic snap, over-amplification up to 150% (synced with Cinnamon or overridden locally).
- **Output Device Selector**: collapsible device list with custom aliases, hidden-device filtering, and nested **Bluetooth / card profile switching** (`A2DP`, `HSP/HFP`, etc.) shown inside the expanded list only for multi-profile devices.
- **Adaptive Microphone Control**: volume slider, mute toggle, and collapsible input switcher shown only while an app is recording by default (configurable `Auto` / `Always` / `Never`), plus an optional panel microphone indicator while recording.
- **Per-Application Mixer**: independent volume sliders, quick mute, app icons with symbolic fallbacks, **inline per-app output routing** (via async `pactl move-sink-input`, shown only with 2+ outputs), opt-in **150% per-app boost**, and opt-in **live VU peak meters** (created strictly while the popup is open and destroyed immediately on close).
- **EasyEffects Chip** *(adaptive)*: discreet **Bypass** toggle and preset selector shown only when EasyEffects is running (event-driven D-Bus watch, zero polling).
- **Compact MPRIS Media Strip** *(adaptive)*: 36px album art, clickable title/artist, Prev/Play-Pause/Next, and multi-player switching right above the footer, shown only when a media player is active.
- **Single Footer Link**: native **Sound Settings** link. If `pwvucontrol` or `pavucontrol` is installed, a launcher entry appears in the applet's right-click context menu.

### Tabbed Settings (`Configure`)
1. **Popup & Panel**: panel percentage label, panel microphone indicator, scroll step, middle-click action, popup width, app list height, default expander state, hide single-device selector, app icons, empty placeholder, mic visibility (`Auto` / `Always` / `Never`), opt-in VU peak meters.
2. **Audio**: over-amplification sync/override, opt-in per-app boost, magnetic 100% snap, feedback sound, **Left/Right stereo balance slider** (`-100` to `+100`) with **Reset balance to center**.
3. **Devices**: **Device Rules** table (`Alias`, `Hidden`, `Favorite`) with one-click **Detect connected devices**, plus automatic filtering for EasyEffects virtual sink/source entries. `Cycle output` / `Cycle input` prioritize `Favorite` devices whenever two or more are marked.
4. **Integrations**: MPRIS strip and album art toggles, EasyEffects chip toggle, native Cinnamon **OSD** toggles (device switching, applet hotkeys, optional panel scroll — never duplicates hardware media keys).
5. **Shortcuts**: 7 optional keyboard shortcuts (all empty by default to prevent conflicts): open mixer, mute output, volume up/down, cycle output, mute microphone, cycle input.

### Localization
- Source UI strings are in English, with an Italian translation in `po/it.po` compiled automatically by `install.sh` when `msgfmt` is available.

## Requirements

- Linux Mint 27 / Cinnamon 6.0–6.8 (verified against Cinnamon 6.8.7 and `cjs 140.3` APIs)
- PipeWire with PulseAudio compatibility (`pipewire-pulse`) or PulseAudio
- `Cvc-1.0` GI bindings (`gir1.2-cvc-1.0`, included by default with Cinnamon)
- `pactl` (for per-app output routing; optional — other controls work without it)
- `gdbus` (for `--reload`) and `msgfmt` (`gettext`, optional for compiling translations)

If any optional system package is missing, install it with `nala` (for example, `sudo nala install gettext`).

## Repository Structure

This repository follows the standard Cinnamon Spices layout:

```text
modern-sound-mixer/
├── files/modern-sound-mixer@atomicdonuts/   # Runtime applet files
├── po/                                      # Translations (gettext .pot / .po)
├── tests/                                   # Headless unit tests (cjs/gjs)
├── .github/                                 # Issue/PR templates & CI workflow
└── install.sh                               # Safe installer, reloader & uninstaller
```

## Installation & Removal

`install.sh` installs from `files/modern-sound-mixer@atomicdonuts/` and only manages `${XDG_DATA_HOME:-~/.local/share}/cinnamon/applets/modern-sound-mixer@atomicdonuts` and its compiled locale files under `${XDG_DATA_HOME:-~/.local/share}/locale/*/LC_MESSAGES/modern-sound-mixer@atomicdonuts.mo`. It never modifies `org.cinnamon enabled-applets` or any other applet.

```bash
git clone https://github.com/VibedDonuts/modern-sound-mixer.git
cd modern-sound-mixer

# Recommended: install via symbolic link and compile translations
./install.sh

# Install by copying files instead of symlinking
./install.sh --copy

# Replace an existing non-symlink directory
./install.sh --copy --force

# Recompile translations and hot-reload (only after enabling on the panel)
./install.sh --reload

# Uninstall applet and compiled translations
./install.sh --uninstall
```

## Enabling & Usage

1. Open **System Settings → Applets**.
2. Search for **Modern Sound Mixer** and add it to the panel with **+**.
3. Left-click to open the mixer popup, middle-click for the configured action (mute/unmute output by default), and scroll over the panel icon to adjust master volume.
4. Right-click the applet → **Configure** to customize all 5 settings tabs.

## Safe Coexistence

This applet uses the unique UUID `modern-sound-mixer@atomicdonuts` and never overwrites or disables:

- `sound@cinnamon.org` (Cinnamon's built-in Sound applet)
- `modern-sound@husain-anabtawi.com`

## Troubleshooting

- **Looking Glass**: press `Alt+F2`, type `lg` (or run `cinnamon-looking-glass`), and inspect **Extensions** / **Logs** for messages mentioning `modern-sound-mixer`.
- **Session logs**: inspect `~/.xsession-errors` (note that `grep` prints nothing until the applet logs a message):
  ```bash
  grep -i "modern-sound-mixer" ~/.xsession-errors || echo "No entries found"
  ```
  To watch logs live while enabling or reloading:
  ```bash
  tail -f ~/.xsession-errors
  ```
- **Audio unavailable / reconnecting**: if PipeWire restarts, the applet shows a reconnecting status and retries automatically with exponential backoff (`1, 2, 4, 8, 16, 30` seconds).

## About & AI Transparency

This applet was developed entirely with AI ("vibecoded") and is maintained under [`VibedDonuts`](https://github.com/VibedDonuts). It started because I couldn't find similar applets that worked properly on Linux Mint 27. After tailoring it to my own needs, since I had the chance, I also added several other features that the community had been requesting in similar projects.

I have personally tested the features I use day to day, though some of the extra options may not have been tested 100%. If you run into any bugs or want to fork the project to improve or rewrite things properly, you are more than welcome, and feel free to open an issue to let me know. I likely won't keep this repository actively updated on a regular basis, unless I decide to add something else I want for myself or come across a bug that needs fixing.
