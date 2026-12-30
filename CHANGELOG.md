# Changelog

All notable changes to **Modern Sound Mixer** (`modern-sound-mixer@atomicdonuts`) will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.0.1] - 2026-12-30

### Changed
- Reorganized repository into standard Cinnamon Spices layout (`files/modern-sound-mixer@atomicdonuts/` for runtime applet files).
- Added `LICENSE`, `CONTRIBUTING.md`, `CHANGELOG.md`, GitHub templates, CI workflow, and headless unit test suite (`tests/run_tests.js`).
- Hardened `install.sh` to honor `XDG_DATA_HOME` for both applet files and translations, stage `--copy` installs safely, and prevent self-deletion when run from inside the target directory.
- Removed unused `AudioController.stepMicVolume()` dead code.
- Changed reconnect backoff to keep retrying at the maximum delay (`30s`) instead of stopping after 6 attempts, and to reconnect on unexpected `CLOSED` states.

### Fixed
- Clamp default sink and tracked playback stream volumes after initial `READY` sync, default sink switches, and newly added streams when over-amplification is disabled.
- Prevent stale async `moveStreamToOutput()` completions from emitting `stream-updated` for removed or replaced streams.
- Align OSD gating across popup device switches (`showOsdOnDeviceSwitch`) and cycle hotkeys (`showOsdOnHotkey && showOsdOnDeviceSwitch`).
- Expose `AudioController.isRoutingAvailable()` with lazy `pactl` detection and hide the per-app routing button when `pactl` is unavailable.
- Decouple Flatpak EasyEffects detection from the preset directory by probing `flatpak info com.github.wwmm.easyeffects` asynchronously.
- Avoid destroying and rebuilding expanded per-app route lists when device list and current output signature are unchanged.
- Fix `MprisController.selectPrevPlayer()` / `selectNextPlayer()` index wrapping when `_selectedOwner` is absent from ready players.
- Strip trailing `.Client` / `.Desktop` / `.App` suffixes when deriving display names from app IDs and include `application_id` in known icon override checks.
- Keep newly added and renamed application mixer rows in sorted alphabetical order.
- Synchronize external stereo balance changes back to `outputBalance` via `Cvc.ChannelMap` `volume-changed`.

## [2.0.0] - 2026-12-25

### Added
- Initial public release of Modern Sound Mixer v2.0.0 with master/mic controls, device & Bluetooth profile switching, per-app mixer & routing, MPRIS media strip, EasyEffects chip, native OSD, Italian translation, and 5-tab settings.
