// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// Lightweight wrapper around Cinnamon's shared MprisPlayerManager.
// IMPORTANT: Never call destroy() on the shared singleton manager;
// only disconnect our own signal handlers.

const Signals = imports.signals;
const MprisPlayerModule = imports.misc.mprisPlayer;

function _emptyState() {
    return {
        hasPlayer: false,
        playerCount: 0,
        playerIndex: -1,
        owner: null,
        identity: '',
        title: '',
        artist: '',
        album: '',
        artUrl: '',
        isPlaying: false,
        canPlay: false,
        canPause: false,
        canGoNext: false,
        canGoPrevious: false,
        canRaise: false
    };
}

var MprisController = class MprisController {
    constructor() {
        this._manager = null;
        this._managerSignals = []; // [[obj, id], ...]
        this._playerSignals = new Map(); // owner -> { player, ids: [id, ...] }
        this._selectedOwner = null;
        this._destroyed = false;
        this._started = false;
    }

    start() {
        if (this._started || this._destroyed)
            return;
        this._started = true;

        try {
            this._manager = MprisPlayerModule.getMprisPlayerManager();
        } catch (e) {
            this._manager = null;
            return;
        }
        if (!this._manager)
            return;

        this._connectManager('player-added', (mgr, player) => this._onPlayerAdded(player));
        this._connectManager('player-removed', (mgr, busName, owner) => this._onPlayerRemoved(busName, owner));

        let existing = typeof this._manager.getPlayers === 'function' ? this._manager.getPlayers() : [];
        for (let i = 0; i < existing.length; i++) {
            let p = existing[i];
            if (p && typeof p.isReady === 'function' && p.isReady())
                this._trackPlayer(p);
        }

        this._ensureSelectedPlayer();
        this._emitState();
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;

        for (let [owner, entry] of this._playerSignals.entries()) {
            this._disconnectPlayerEntry(entry);
        }
        this._playerSignals.clear();

        for (let i = 0; i < this._managerSignals.length; i++) {
            let pair = this._managerSignals[i];
            try {
                if (pair[0] && pair[1])
                    pair[0].disconnect(pair[1]);
            } catch (e) {
                // ignore
            }
        }
        this._managerSignals = [];

        // Never destroy the shared singleton manager!
        this._manager = null;
        this._selectedOwner = null;
    }

    _connectManager(signalName, cb) {
        if (!this._manager)
            return;
        let id = this._manager.connect(signalName, cb);
        this._managerSignals.push([this._manager, id]);
    }

    _disconnectPlayerEntry(entry) {
        if (!entry || !entry.player)
            return;
        for (let i = 0; i < entry.ids.length; i++) {
            try {
                if (entry.ids[i])
                    entry.player.disconnect(entry.ids[i]);
            } catch (e) {
                // ignore
            }
        }
        entry.ids = [];
    }

    _getPlayerOwner(player) {
        if (!player)
            return null;
        if (typeof player.getOwner === 'function')
            return player.getOwner();
        return player._owner || player.getBusName();
    }

    _trackPlayer(player) {
        if (this._destroyed || !player)
            return;
        let owner = this._getPlayerOwner(player);
        if (!owner)
            return;

        let existing = this._playerSignals.get(owner);
        if (existing) {
            if (existing.player === player)
                return;
            this._disconnectPlayerEntry(existing);
            this._playerSignals.delete(owner);
        }

        let ids = [];
        const addSig = (sig, cb) => {
            try {
                ids.push(player.connect(sig, cb));
            } catch (e) {
                // ignore unsupported signal names
            }
        };

        addSig('status-changed', () => {
            if (this._destroyed)
                return;
            // Automatically focus a newly playing player if the current one isn't playing
            if (typeof player.isPlaying === 'function' && player.isPlaying()) {
                let current = this._getSelectedPlayer();
                if (!current || (typeof current.isPlaying === 'function' && !current.isPlaying()))
                    this._selectedOwner = owner;
            }
            this._emitState();
        });
        addSig('metadata-changed', () => {
            if (!this._destroyed)
                this._emitState();
        });
        addSig('capabilities-changed', () => {
            if (!this._destroyed)
                this._emitState();
        });
        addSig('closed', () => {
            if (this._destroyed)
                return;
            this._untrackOwner(owner);
            this._ensureSelectedPlayer();
            this._emitState();
        });

        this._playerSignals.set(owner, { player, ids });
    }

    _untrackOwner(owner) {
        let entry = this._playerSignals.get(owner);
        if (!entry)
            return;
        this._disconnectPlayerEntry(entry);
        this._playerSignals.delete(owner);
        if (this._selectedOwner === owner)
            this._selectedOwner = null;
    }

    _onPlayerAdded(player) {
        if (this._destroyed || !player)
            return;
        this._trackPlayer(player);
        this._ensureSelectedPlayer();
        this._emitState();
    }

    _onPlayerRemoved(busName, owner) {
        if (this._destroyed)
            return;
        this._untrackOwner(owner);
        this._ensureSelectedPlayer();
        this._emitState();
    }

    _getReadyPlayers() {
        let list = [];
        for (let [owner, entry] of this._playerSignals.entries()) {
            let p = entry.player;
            if (!p)
                continue;
            if (typeof p.isReady === 'function' && !p.isReady())
                continue;
            if (typeof p.canControl === 'function' && !p.canControl())
                continue;
            list.push({ owner, player: p });
        }
        return list;
    }

    _ensureSelectedPlayer() {
        let ready = this._getReadyPlayers();
        if (ready.length === 0) {
            this._selectedOwner = null;
            return null;
        }

        if (this._selectedOwner) {
            for (let i = 0; i < ready.length; i++) {
                if (ready[i].owner === this._selectedOwner)
                    return ready[i].player;
            }
        }

        for (let i = 0; i < ready.length; i++) {
            if (typeof ready[i].player.isPlaying === 'function' && ready[i].player.isPlaying()) {
                this._selectedOwner = ready[i].owner;
                return ready[i].player;
            }
        }

        this._selectedOwner = ready[0].owner;
        return ready[0].player;
    }

    _getSelectedPlayer() {
        return this._ensureSelectedPlayer();
    }

    getState() {
        let ready = this._getReadyPlayers();
        if (ready.length === 0)
            return _emptyState();

        let player = this._ensureSelectedPlayer();
        if (!player)
            return _emptyState();

        let idx = 0;
        for (let i = 0; i < ready.length; i++) {
            if (ready[i].owner === this._selectedOwner) {
                idx = i;
                break;
            }
        }

        let artUrl = '';
        if (typeof player.getProcessedArtUrl === 'function')
            artUrl = player.getProcessedArtUrl() || '';
        else if (typeof player.getArtUrl === 'function')
            artUrl = player.getArtUrl() || '';

        return {
            hasPlayer: true,
            playerCount: ready.length,
            playerIndex: idx,
            owner: this._selectedOwner,
            identity: (typeof player.getIdentity === 'function' ? player.getIdentity() : player._identity) || '',
            title: (typeof player.getTitle === 'function' ? player.getTitle() : '') || '',
            artist: (typeof player.getArtist === 'function' ? player.getArtist() : '') || '',
            album: (typeof player.getAlbum === 'function' ? player.getAlbum() : '') || '',
            artUrl,
            isPlaying: typeof player.isPlaying === 'function' ? Boolean(player.isPlaying()) : false,
            canPlay: typeof player.canPlay === 'function' ? Boolean(player.canPlay()) : false,
            canPause: typeof player.canPause === 'function' ? Boolean(player.canPause()) : false,
            canGoNext: typeof player.canGoNext === 'function' ? Boolean(player.canGoNext()) : false,
            canGoPrevious: typeof player.canGoPrevious === 'function' ? Boolean(player.canGoPrevious()) : false,
            canRaise: typeof player.canRaise === 'function' ? Boolean(player.canRaise()) : Boolean(player._canRaise)
        };
    }

    _emitState() {
        if (!this._destroyed)
            this.emit('player-changed', this.getState());
    }

    playPause() {
        let p = this._getSelectedPlayer();
        if (p && typeof p.playPause === 'function')
            p.playPause();
    }

    next() {
        let p = this._getSelectedPlayer();
        if (p && typeof p.next === 'function')
            p.next();
    }

    previous() {
        let p = this._getSelectedPlayer();
        if (p && typeof p.previous === 'function')
            p.previous();
    }

    raise() {
        let p = this._getSelectedPlayer();
        if (p && typeof p.raise === 'function')
            p.raise();
    }

    selectNextPlayer() {
        let ready = this._getReadyPlayers();
        if (ready.length < 2)
            return;
        let idx = ready.findIndex(r => r.owner === this._selectedOwner);
        let next = idx < 0 ? 0 : (idx + 1) % ready.length;
        this._selectedOwner = ready[next].owner;
        this._emitState();
    }

    selectPrevPlayer() {
        let ready = this._getReadyPlayers();
        if (ready.length < 2)
            return;
        let idx = ready.findIndex(r => r.owner === this._selectedOwner);
        let prev = idx < 0 ? ready.length - 1 : (idx - 1 + ready.length) % ready.length;
        this._selectedOwner = ready[prev].owner;
        this._emitState();
    }
};
Signals.addSignalMethods(MprisController.prototype);
