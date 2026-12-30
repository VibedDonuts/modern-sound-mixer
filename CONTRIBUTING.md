# Contributing to Modern Sound Mixer

Thank you for your interest in contributing to **Modern Sound Mixer** (`modern-sound-mixer@atomicdonuts`)!

## Branch Workflow

- **`main`**: Stable release branch.
- **`dev`**: Active development branch. Branch off `dev` for new features or fixes and open Pull Requests targeting `dev`.
- Releases are promoted by merging `dev` into `main` via Pull Request after CI passes.

## Repository Layout

```text
modern-sound-mixer/
├── files/modern-sound-mixer@atomicdonuts/   # Runtime Cinnamon applet files
├── po/                                      # Gettext translation template & .po files
├── tests/                                   # Headless unit test suite (cjs/gjs)
├── .github/                                 # Issue/PR templates and CI workflow
├── install.sh                               # Safe local installer/reloader/uninstaller
├── LICENSE                                  # MIT License (AtomicDonuts)
├── CHANGELOG.md
├── CONTRIBUTING.md
└── README.md
```

## Local Setup

Install optional development and localization tools on Linux Mint / Ubuntu / Debian (with `nala`):

```bash
sudo nala install gettext
```

## Running Checks Before Opening a PR

```bash
bash -n install.sh
python3 -m json.tool files/modern-sound-mixer@atomicdonuts/metadata.json >/dev/null
python3 -m json.tool files/modern-sound-mixer@atomicdonuts/settings-schema.json >/dev/null
for f in po/*.po; do msgfmt --check -o /dev/null "$f"; done
cjs tests/run_tests.js
```

## Localization (i18n)

Wrap user-facing strings in `_()` (English source strings). To check or compile translations:

```bash
msgfmt --check -o /dev/null po/it.po
./install.sh --reload
```

## Guidelines

- Keep author attribution as `AtomicDonuts` in project metadata, `LICENSE`, and documentation.
- Keep all IPC and subprocess calls asynchronous so Cinnamon's main loop never blocks.
- Avoid committing local audit reports, compiled `.mo` files, or editor artifacts.
