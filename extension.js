import GObject from 'gi://GObject';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Pango from 'gi://Pango';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import {PACKAGE_VERSION} from 'resource:///org/gnome/shell/misc/config.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {AgyClient} from './lib/agyClient.js';
import {AgentsClient} from './lib/agentsClient.js';
import {ClaudeClient} from './lib/claudeClient.js';
import {RingGauge, BarGauge} from './lib/ringGauge.js';
import {
    shownPercent,
    pacePercent,
    formatCountdown,
    formatRelativeTime,
    selectAgyPanelBuckets,
    selectClaudePanelWindows,
} from './lib/model.js';

const VERTICAL_BOX = parseInt(PACKAGE_VERSION) >= 51
    ? {orientation: Clutter.Orientation.VERTICAL}
    : {vertical: true};

const OPEN_REFRESH_COOLDOWN_MS = 45 * 1000;
const AGENTS_BG_POLL_SEC = 15;
const AGENTS_OPEN_POLL_SEC = 5;
const AGY_WINDOW_CYCLE = ['5h', 'weekly', 'both', 'lowest'];
const AGY_WINDOW_LABELS = {
    '5h': 'Bar: 5h',
    weekly: 'Bar: 7d',
    both: 'Bar: Both',
    lowest: 'Bar: Min',
};

function noEllipsize(label) {
    label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
    return label;
}

function clearChildren(actor) {
    for (const child of actor.get_children())
        child.destroy();
}

function addLevelClass(actor, prefix, level) {
    actor.remove_style_class_name(`${prefix}-ok`);
    actor.remove_style_class_name(`${prefix}-warn`);
    actor.remove_style_class_name(`${prefix}-crit`);
    actor.remove_style_class_name(`${prefix}-muted`);
    actor.add_style_class_name(`${prefix}-${level || 'muted'}`);
}

const AiUsageIndicator = GObject.registerClass(
class AiUsageIndicator extends PanelMenu.Button {
    _init(extension, settings) {
        super._init(0.5, 'AI Usage Monitor');
        this._ext = extension;
        this._settings = settings;

        this._claudeClient = new ClaudeClient();
        this._agyClient = new AgyClient({
            customBinaryPath: this._getString('agy-binary-path', ''),
        });
        this._agentsClient = new AgentsClient();

        this._state = {
            claude: {loading: true, data: null, error: null, updatedAt: 0},
            agy: {loading: true, data: null, error: null, updatedAt: 0},
            agents: {list: [], updatedAt: 0},
        };

        this._cancellable = null;
        this._agentsCancellable = null;
        this._refreshInFlight = false;
        this._agentsInFlight = false;
        this._lastRefreshMs = 0;
        this._pollTimerId = 0;
        this._tickTimerId = 0;
        this._agentsBgTimerId = 0;
        this._agentsOpenTimerId = 0;
        this._settingsIds = [];

        this.add_style_class_name('au-panel-button');
        this._buildPanelStrip();
        this._buildPopover();
        this._connectSettings();

        this.menu.connect('open-state-changed', (_menu, isOpen) => {
            if (isOpen) {
                this._renderPopover();
                this._startOpenTick();
                this._startAgentsOpenTimer();
                this._refreshAgents();
                if (Date.now() - this._lastRefreshMs >= OPEN_REFRESH_COOLDOWN_MS)
                    this._refreshAll(false);
            } else {
                this._stopOpenTick();
                this._stopAgentsOpenTimer();
            }
        });

        this._renderAll();
        this._startPollTimer();
        this._startAgentsBgTimer();
        this._refreshAll(true);
        this._refreshAgents();
    }

    _getBool(key, fallback) {
        try {
            if (this._settings?.settings_schema?.has_key(key))
                return this._settings.get_boolean(key);
        } catch {
            // Fall back if schema is out of sync
        }
        return fallback;
    }

    _getString(key, fallback) {
        try {
            if (this._settings?.settings_schema?.has_key(key))
                return this._settings.get_string(key);
        } catch {
            // Fall back if schema is out of sync
        }
        return fallback;
    }

    _iconFor(filename) {
        const path = GLib.build_filenamev([this._ext.path, 'icons', filename]);
        return Gio.icon_new_for_string(path);
    }

    _buildPanelStrip() {
        this._panelBox = new St.BoxLayout({
            style_class: 'au-panel-box',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._panelBox);

        // Claude cluster
        this._claudePanelGroup = new St.BoxLayout({
            style_class: 'au-provider-strip',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._claudeIcon = new St.Icon({
            gicon: this._iconFor('claude-symbolic.svg'),
            style_class: 'au-provider-icon au-icon-claude',
            icon_size: 14,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._claudeTierBadge = noEllipsize(new St.Label({
            style_class: 'au-panel-tier-label',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._claudeTierPill = new St.Bin({
            style_class: 'au-panel-tier',
            y_align: Clutter.ActorAlign.CENTER,
            child: this._claudeTierBadge,
        });
        this._claudeGaugesBox = new St.BoxLayout({
            style_class: 'au-gauges-row',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._claudePanelGroup.add_child(this._claudeIcon);
        this._claudePanelGroup.add_child(this._claudeTierPill);
        this._claudePanelGroup.add_child(this._claudeGaugesBox);

        // Separator
        this._panelSep = new St.Widget({
            style_class: 'au-panel-sep',
            y_align: Clutter.ActorAlign.CENTER,
        });

        // AGY cluster
        this._agyPanelGroup = new St.BoxLayout({
            style_class: 'au-provider-strip',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._agyIcon = new St.Icon({
            gicon: this._iconFor('agy-symbolic.svg'),
            style_class: 'au-provider-icon au-icon-agy',
            icon_size: 14,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._agyGaugesBox = new St.BoxLayout({
            style_class: 'au-gauges-row',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._agyPanelGroup.add_child(this._agyIcon);
        this._agyPanelGroup.add_child(this._agyGaugesBox);

        // Agents pill separator & cluster
        this._agentsSep = new St.Widget({
            style_class: 'au-panel-sep',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._agentsPanelGroup = new St.BoxLayout({
            style_class: 'au-agent-pill',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._agentsDot = new St.Widget({
            style_class: 'au-agent-dot au-agent-dot-idle',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._agentsCountLabel = noEllipsize(new St.Label({
            text: '0',
            style_class: 'au-agent-count',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._agentsPanelGroup.add_child(this._agentsDot);
        this._agentsPanelGroup.add_child(this._agentsCountLabel);

        this._panelBox.add_child(this._claudePanelGroup);
        this._panelBox.add_child(this._panelSep);
        this._panelBox.add_child(this._agyPanelGroup);
        this._panelBox.add_child(this._agentsSep);
        this._panelBox.add_child(this._agentsPanelGroup);
    }

    _buildPopover() {
        const menuItem = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'au-menu-item',
        });

        this._popoverRoot = new St.BoxLayout({
            style_class: 'au-popover',
            ...VERTICAL_BOX,
        });
        menuItem.add_child(this._popoverRoot);
        this.menu.addMenuItem(menuItem);

        // Header
        const header = new St.BoxLayout({
            style_class: 'au-header',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const titleCol = new St.BoxLayout({
            style_class: 'au-header-title-col',
            x_expand: true,
            ...VERTICAL_BOX,
        });
        const titleRow = new St.BoxLayout({
            style_class: 'au-header-title-row',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._statusDot = new St.Widget({
            style_class: 'au-status-dot au-dot-ok',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const titleLabel = new St.Label({
            text: 'AI Usage',
            style_class: 'au-header-title',
        });
        titleRow.add_child(this._statusDot);
        titleRow.add_child(titleLabel);

        this._updatedLabel = new St.Label({
            text: 'Syncing…',
            style_class: 'au-header-subtitle',
        });
        titleCol.add_child(titleRow);
        titleCol.add_child(this._updatedLabel);

        const actionsBox = new St.BoxLayout({
            style_class: 'au-header-actions',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._refreshBtn = new St.Button({
            style_class: 'au-icon-btn',
            can_focus: true,
            child: new St.Icon({
                icon_name: 'view-refresh-symbolic',
                icon_size: 15,
            }),
        });
        this._refreshBtn.connect('clicked', () => this._refreshAll(true));

        const prefsBtn = new St.Button({
            style_class: 'au-icon-btn',
            can_focus: true,
            child: new St.Icon({
                icon_name: 'emblem-system-symbolic',
                icon_size: 15,
            }),
        });
        prefsBtn.connect('clicked', () => {
            this.menu.close();
            try {
                Promise.resolve(this._ext.openPreferences()).catch(() => {});
            } catch {
                // Ignore
            }
        });

        actionsBox.add_child(this._refreshBtn);
        actionsBox.add_child(prefsBtn);
        header.add_child(titleCol);
        header.add_child(actionsBox);
        this._popoverRoot.add_child(header);

        // Provider cards container
        this._cardsBox = new St.BoxLayout({
            style_class: 'au-cards-box',
            ...VERTICAL_BOX,
        });
        this._popoverRoot.add_child(this._cardsBox);

        // Footer bar
        const footer = new St.BoxLayout({
            style_class: 'au-footer',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._modeToggleBtn = new St.Button({
            style_class: 'au-pill-btn',
            can_focus: true,
            child: new St.Label({text: 'Showing: Remaining'}),
        });
        this._modeToggleBtn.connect('clicked', () => {
            const cur = this._settings.get_string('display-mode');
            this._settings.set_string('display-mode', cur === 'remaining' ? 'used' : 'remaining');
        });

        const spacer = new St.Widget({x_expand: true});

        this._densityToggleBtn = new St.Button({
            style_class: 'au-pill-btn',
            can_focus: true,
            child: new St.Label({text: 'Bar: Compact'}),
        });
        this._densityToggleBtn.connect('clicked', () => {
            const cur = this._settings.get_string('bar-style');
            this._settings.set_string('bar-style', cur === 'compact' ? 'detailed' : 'compact');
        });

        footer.add_child(this._modeToggleBtn);
        footer.add_child(spacer);
        footer.add_child(this._densityToggleBtn);
        this._popoverRoot.add_child(footer);
    }

    _connectSettings() {
        const watch = (key, fn) => {
            if (!this._settings.settings_schema?.has_key(key))
                return;
            const id = this._settings.connect(`changed::${key}`, fn);
            this._settingsIds.push(id);
        };

        watch('display-mode', () => this._renderAll());
        watch('bar-style', () => this._renderAll());
        watch('agy-panel-window', () => this._renderAll());
        watch('claude-panel-window', () => this._renderAll());
        watch('show-claude', () => {
            this._renderAll();
            if (this._settings.get_boolean('show-claude') && !this._state.claude.data)
                this._refreshAll(true);
        });
        watch('show-agy', () => {
            this._renderAll();
            if (this._settings.get_boolean('show-agy') && !this._state.agy.data)
                this._refreshAll(true);
        });
        watch('agy-binary-path', () => {
            this._agyClient.setCustomBinaryPath(this._getString('agy-binary-path', ''));
            this._refreshAll(true);
        });
        watch('refresh-interval', () => this._startPollTimer());
        watch('show-agents', () => {
            this._renderAll();
            if (this._getBool('show-agents', true))
                this._refreshAgents();
        });
    }

    _startPollTimer() {
        if (this._pollTimerId) {
            GLib.source_remove(this._pollTimerId);
            this._pollTimerId = 0;
        }
        const mins = Math.max(1, this._settings.get_int('refresh-interval'));
        this._pollTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, mins * 60, () => {
            this._refreshAll(false);
            return GLib.SOURCE_CONTINUE;
        });
    }

    _startOpenTick() {
        this._stopOpenTick();
        this._tickTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 30, () => {
            if (this.menu.isOpen) {
                this._renderPopover();
                return GLib.SOURCE_CONTINUE;
            }
            this._tickTimerId = 0;
            return GLib.SOURCE_REMOVE;
        });
    }

    _stopOpenTick() {
        if (this._tickTimerId) {
            GLib.source_remove(this._tickTimerId);
            this._tickTimerId = 0;
        }
    }

    _startAgentsBgTimer() {
        if (this._agentsBgTimerId) {
            GLib.source_remove(this._agentsBgTimerId);
            this._agentsBgTimerId = 0;
        }
        this._agentsBgTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, AGENTS_BG_POLL_SEC, () => {
            if (!this.menu.isOpen && this._getBool('show-agents', true))
                this._refreshAgents();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _startAgentsOpenTimer() {
        this._stopAgentsOpenTimer();
        this._agentsOpenTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, AGENTS_OPEN_POLL_SEC, () => {
            if (this.menu.isOpen) {
                if (this._getBool('show-agents', true))
                    this._refreshAgents();
                return GLib.SOURCE_CONTINUE;
            }
            this._agentsOpenTimerId = 0;
            return GLib.SOURCE_REMOVE;
        });
    }

    _stopAgentsOpenTimer() {
        if (this._agentsOpenTimerId) {
            GLib.source_remove(this._agentsOpenTimerId);
            this._agentsOpenTimerId = 0;
        }
    }

    async _refreshAgents() {
        if (this._agentsInFlight || !this._getBool('show-agents', true))
            return;

        const cancellable = new Gio.Cancellable();
        this._agentsCancellable = cancellable;
        this._agentsInFlight = true;

        try {
            const list = await this._agentsClient.fetchAgents(cancellable);
            if (!cancellable.is_cancelled())
                this._state.agents = {list, updatedAt: Date.now()};
        } catch {
            // Keep last known agent state on transient scan errors
        } finally {
            if (this._agentsCancellable === cancellable) {
                this._agentsInFlight = false;
                this._renderAll();
            }
        }
    }

    async _refreshAll(_force = false) {
        if (this._refreshInFlight)
            return;

        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;
        this._refreshInFlight = true;
        this._lastRefreshMs = Date.now();
        this._refreshBtn?.add_style_class_name('au-spinning');

        const showClaude = this._settings.get_boolean('show-claude');
        const showAgy = this._settings.get_boolean('show-agy');

        const tasks = [];

        if (showClaude) {
            tasks.push(
                this._claudeClient.fetchUsage(cancellable)
                    .then(data => {
                        if (!cancellable.is_cancelled())
                            this._state.claude = {loading: false, data, error: null, updatedAt: Date.now()};
                    })
                    .catch(err => {
                        if (!cancellable.is_cancelled()) {
                            this._state.claude = {
                                loading: false,
                                data: this._state.claude.data,
                                error: err?.message || 'Failed to fetch Claude usage',
                                updatedAt: this._state.claude.updatedAt,
                            };
                        }
                    })
            );
        }

        if (showAgy) {
            tasks.push(
                this._agyClient.fetchUsage(cancellable)
                    .then(data => {
                        if (!cancellable.is_cancelled())
                            this._state.agy = {loading: false, data, error: null, updatedAt: Date.now()};
                    })
                    .catch(err => {
                        if (!cancellable.is_cancelled()) {
                            this._state.agy = {
                                loading: false,
                                data: this._state.agy.data,
                                error: err?.message || 'Failed to fetch AGY usage',
                                updatedAt: this._state.agy.updatedAt,
                            };
                        }
                    })
            );
        }

        await Promise.allSettled(tasks);

        if (this._cancellable === cancellable) {
            this._refreshInFlight = false;
            this._refreshBtn?.remove_style_class_name('au-spinning');
            this._renderAll();
        }
    }

    _renderAll() {
        this._renderPanel();
        if (this.menu.isOpen)
            this._renderPopover();
    }

    _renderGaugePill(container, {tag = null, pctText, pctValue, level, countdown = null, showTag = false}) {
        const item = new St.BoxLayout({
            style_class: 'au-gauge-item',
            y_align: Clutter.ActorAlign.CENTER,
        });

        if (showTag && tag) {
            item.add_child(noEllipsize(new St.Label({
                text: tag,
                style_class: 'au-panel-tag',
                y_align: Clutter.ActorAlign.CENTER,
            })));
        }

        const ring = new RingGauge(14);
        ring.setValue(pctValue, level);
        item.add_child(ring);

        const pctLabel = noEllipsize(new St.Label({
            text: pctText,
            style_class: 'au-panel-pct',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        addLevelClass(pctLabel, 'au-level', level);
        item.add_child(pctLabel);

        if (countdown) {
            item.add_child(noEllipsize(new St.Label({
                text: countdown,
                style_class: 'au-panel-reset',
                y_align: Clutter.ActorAlign.CENTER,
            })));
        }

        container.add_child(item);
    }

    _renderPanel() {
        const showClaude = this._settings.get_boolean('show-claude');
        const showAgy = this._settings.get_boolean('show-agy');
        const showAgents = this._getBool('show-agents', true);
        const displayMode = this._getString('display-mode', 'remaining');
        const isDetailed = this._getString('bar-style', 'compact') === 'detailed';
        const claudeWindowMode = this._getString('claude-panel-window', 'both');
        const agyWindowMode = this._getString('agy-panel-window', '5h');
        const nowMs = Date.now();

        this._claudePanelGroup.visible = showClaude;
        this._agyPanelGroup.visible = showAgy;
        this._panelSep.visible = showClaude && showAgy;

        if (showClaude) {
            clearChildren(this._claudeGaugesBox);
            const {loading, data, error} = this._state.claude;
            const tier = data?.tierLabel;
            this._claudeTierPill.visible = Boolean(isDetailed && tier);
            if (tier)
                this._claudeTierBadge.text = tier;

            const claudeWindows = selectClaudePanelWindows(data, claudeWindowMode);
            if (claudeWindows.length) {
                for (const win of claudeWindows) {
                    const val = shownPercent(win, displayMode);
                    const cd = isDetailed ? formatCountdown(win.resetsAt, nowMs)?.replace(/\s+/g, '') : null;
                    this._renderGaugePill(this._claudeGaugesBox, {
                        tag: win.tag,
                        showTag: isDetailed || claudeWindowMode === 'both',
                        pctValue: val,
                        pctText: `${val}%`,
                        level: win.severity,
                        countdown: cd,
                    });
                }
            } else {
                this._renderGaugePill(this._claudeGaugesBox, {
                    pctValue: 0,
                    pctText: loading ? '…' : error ? '!' : '—',
                    level: error ? 'crit' : 'muted',
                });
            }
        }

        if (showAgy) {
            clearChildren(this._agyGaugesBox);
            const {loading, data, error} = this._state.agy;
            const agyBuckets = selectAgyPanelBuckets(data, agyWindowMode);
            if (agyBuckets.length) {
                for (const item of agyBuckets) {
                    const val = shownPercent(item, displayMode);
                    const cd = isDetailed ? formatCountdown(item.resetsAt, nowMs)?.replace(/\s+/g, '') : null;
                    let tag;
                    if (agyWindowMode === 'both')
                        tag = item.isFirstInGroup ? `${item.shortName} ${item.tag}` : item.tag;
                    else
                        tag = isDetailed ? `${item.shortName} ${item.tag}` : item.shortName;

                    this._renderGaugePill(this._agyGaugesBox, {
                        tag,
                        showTag: true,
                        pctValue: val,
                        pctText: `${val}%`,
                        level: item.severity,
                        countdown: cd,
                    });
                }
            } else {
                this._renderGaugePill(this._agyGaugesBox, {
                    pctValue: 0,
                    pctText: loading ? '…' : error ? '!' : '—',
                    level: error ? 'crit' : 'muted',
                });
            }
        }

        const agents = this._state.agents.list;
        const showAgentsPill = showAgents && agents.length > 0;
        this._agentsPanelGroup.visible = showAgentsPill;
        this._agentsSep.visible = showAgentsPill && (showClaude || showAgy);

        if (showAgentsPill) {
            const anyBusy = agents.some(a => a.isBusy);
            this._agentsDot.remove_style_class_name('au-agent-dot-busy');
            this._agentsDot.remove_style_class_name('au-agent-dot-idle');
            this._agentsDot.add_style_class_name(anyBusy ? 'au-agent-dot-busy' : 'au-agent-dot-idle');

            const count = agents.length;
            this._agentsCountLabel.text = isDetailed
                ? `${count} agent${count === 1 ? '' : 's'}`
                : `${count}`;
        }
    }

    _buildProgressRow({label, pctValue, level, displayMode, resetsAt, totalSeconds, isIdle = false, nowMs}) {
        const row = new St.BoxLayout({
            style_class: 'au-metric-row',
            x_expand: true,
            ...VERTICAL_BOX,
        });

        const top = new St.BoxLayout({
            style_class: 'au-metric-top',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const nameLabel = new St.Label({
            text: label,
            style_class: 'au-metric-label',
            x_expand: true,
        });
        top.add_child(nameLabel);

        const cd = formatCountdown(resetsAt, nowMs);
        if (cd) {
            top.add_child(new St.Label({
                text: `↻ ${cd}`,
                style_class: 'au-reset-chip',
            }));
        } else if (isIdle) {
            top.add_child(new St.Label({
                text: 'Idle',
                style_class: 'au-reset-chip au-chip-idle',
            }));
        }

        const pctSuffix = displayMode === 'used' ? ' used' : ' left';
        const pctLabel = new St.Label({
            text: `${pctValue}%${pctSuffix}`,
            style_class: 'au-metric-pct',
        });
        addLevelClass(pctLabel, 'au-level', level);
        top.add_child(pctLabel);

        const pace = pacePercent(resetsAt, totalSeconds, displayMode, nowMs);
        const bar = new BarGauge(7);
        bar.setValue(pctValue, level, pace);

        row.add_child(top);
        row.add_child(bar);
        return row;
    }

    _buildCard({title, accentClass, badgeText, badgeClass, headerWidget = null, bodyBuilder}) {
        const card = new St.BoxLayout({
            style_class: 'au-card',
            x_expand: true,
            ...VERTICAL_BOX,
        });

        const head = new St.BoxLayout({
            style_class: 'au-card-header',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const dot = new St.Widget({
            style_class: `au-accent-dot ${accentClass}`,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const titleLbl = new St.Label({
            text: title,
            style_class: 'au-card-title',
            x_expand: true,
        });
        head.add_child(dot);
        head.add_child(titleLbl);

        if (headerWidget)
            head.add_child(headerWidget);

        if (badgeText) {
            head.add_child(noEllipsize(new St.Label({
                text: badgeText,
                style_class: `au-badge ${badgeClass}`,
            })));
        }

        card.add_child(head);
        bodyBuilder(card);
        return card;
    }

    _renderPopover() {
        const showClaude = this._settings.get_boolean('show-claude');
        const showAgy = this._settings.get_boolean('show-agy');
        const showAgents = this._getBool('show-agents', true);
        const displayMode = this._getString('display-mode', 'remaining');
        const barStyle = this._getString('bar-style', 'compact');
        const nowMs = Date.now();

        this._modeToggleBtn.child.text = displayMode === 'used' ? 'Mode: Used' : 'Mode: Remaining';
        this._densityToggleBtn.child.text = barStyle === 'detailed' ? 'Bar: Detailed' : 'Bar: Compact';

        const timestamps = [
            showClaude ? this._state.claude.updatedAt : 0,
            showAgy ? this._state.agy.updatedAt : 0,
        ].filter(Boolean);
        const latestUpdate = timestamps.length ? Math.max(...timestamps) : 0;
        const hasErrors = (showClaude && this._state.claude.error) || (showAgy && this._state.agy.error);

        this._updatedLabel.text = latestUpdate
            ? `Updated ${formatRelativeTime(latestUpdate, nowMs)}`
            : 'Waiting for data…';
        addLevelClass(this._statusDot, 'au-dot', hasErrors ? 'warn' : latestUpdate ? 'ok' : 'muted');

        clearChildren(this._cardsBox);

        if (showClaude) {
            const {loading, data, error} = this._state.claude;
            const claudeCard = this._buildCard({
                title: 'Claude',
                accentClass: 'au-accent-claude',
                badgeText: data?.tierLabel ?? (loading ? 'SYNC' : null),
                badgeClass: 'au-badge-claude',
                bodyBuilder: card => {
                    if (data?.windows?.length) {
                        for (const win of data.windows) {
                            card.add_child(this._buildProgressRow({
                                label: win.label,
                                pctValue: shownPercent(win, displayMode),
                                level: win.severity,
                                displayMode,
                                resetsAt: win.resetsAt,
                                totalSeconds: win.totalSeconds,
                                nowMs,
                            }));
                        }
                        if (data.extraUsage) {
                            const xu = data.extraUsage;
                            const txt = xu.limit
                                ? `Extra usage: ${xu.used} / ${xu.limit}${xu.percent != null ? ` (${xu.percent}%)` : ''}`
                                : `Extra usage: ${xu.used}`;
                            card.add_child(new St.Label({
                                text: txt,
                                style_class: 'au-sub-note',
                            }));
                        }
                    } else if (loading) {
                        card.add_child(new St.Label({
                            text: 'Fetching Claude quota…',
                            style_class: 'au-muted-msg',
                        }));
                    }

                    if (error) {
                        card.add_child(new St.Label({
                            text: error,
                            style_class: 'au-error-msg',
                        }));
                    }
                },
            });
            this._cardsBox.add_child(claudeCard);
        }

        if (showAgy) {
            const {loading, data, error} = this._state.agy;
            const agyWindowMode = this._getString('agy-panel-window', '5h');
            const agyChip = new St.Button({
                style_class: 'au-card-chip',
                can_focus: true,
                child: noEllipsize(new St.Label({
                    text: AGY_WINDOW_LABELS[agyWindowMode] ?? 'Bar: 5h',
                })),
            });
            agyChip.connect('clicked', () => {
                const cur = this._getString('agy-panel-window', '5h');
                const idx = AGY_WINDOW_CYCLE.indexOf(cur);
                const next = AGY_WINDOW_CYCLE[(idx + 1) % AGY_WINDOW_CYCLE.length];
                if (this._settings.settings_schema?.has_key('agy-panel-window'))
                    this._settings.set_string('agy-panel-window', next);
            });

            const agyCard = this._buildCard({
                title: 'Antigravity',
                accentClass: 'au-accent-agy',
                badgeText: 'AGY',
                badgeClass: 'au-badge-agy',
                headerWidget: agyChip,
                bodyBuilder: card => {
                    if (data?.groups?.length) {
                        data.groups.forEach((group, idx) => {
                            const groupBox = new St.BoxLayout({
                                style_class: idx > 0 ? 'au-agy-group au-agy-group-sep' : 'au-agy-group',
                                x_expand: true,
                                ...VERTICAL_BOX,
                            });
                            groupBox.add_child(new St.Label({
                                text: group.name,
                                style_class: 'au-group-title',
                            }));
                            if (group.modelsSubtitle) {
                                const sub = new St.Label({
                                    text: group.modelsSubtitle,
                                    style_class: 'au-models-sub',
                                });
                                sub.clutter_text.line_wrap = true;
                                groupBox.add_child(sub);
                            }
                            for (const bucket of group.buckets) {
                                groupBox.add_child(this._buildProgressRow({
                                    label: bucket.label,
                                    pctValue: shownPercent(bucket, displayMode),
                                    level: bucket.severity,
                                    displayMode,
                                    resetsAt: bucket.resetsAt,
                                    totalSeconds: bucket.totalSeconds,
                                    isIdle: bucket.isIdle,
                                    nowMs,
                                }));
                            }
                            card.add_child(groupBox);
                        });
                    } else if (loading) {
                        card.add_child(new St.Label({
                            text: 'Running agy usage --json…',
                            style_class: 'au-muted-msg',
                        }));
                    }

                    if (error) {
                        card.add_child(new St.Label({
                            text: error,
                            style_class: 'au-error-msg',
                        }));
                    }
                },
            });
            this._cardsBox.add_child(agyCard);
        }

        if (showAgents) {
            const agents = this._state.agents.list;
            const busyCount = agents.filter(a => a.isBusy).length;
            const badgeText = agents.length === 0
                ? '0'
                : busyCount > 0
                    ? `${busyCount} active`
                    : `${agents.length} idle`;

            const agentsCard = this._buildCard({
                title: 'Running Agents',
                accentClass: busyCount > 0 ? 'au-dot-ok' : 'au-accent-agy',
                badgeText,
                badgeClass: busyCount > 0 ? 'au-badge-agents-busy' : 'au-badge-agents',
                bodyBuilder: card => {
                    if (agents.length === 0) {
                        card.add_child(new St.Label({
                            text: 'No active Claude or AGY sessions.',
                            style_class: 'au-muted-msg',
                        }));
                        return;
                    }

                    agents.forEach((agent, idx) => {
                        const row = new St.BoxLayout({
                            style_class: idx > 0 ? 'au-agent-row au-agent-row-sep' : 'au-agent-row',
                            x_expand: true,
                            ...VERTICAL_BOX,
                        });

                        const top = new St.BoxLayout({
                            style_class: 'au-agent-top',
                            x_expand: true,
                            y_align: Clutter.ActorAlign.CENTER,
                        });
                        const dot = new St.Widget({
                            style_class: agent.isBusy ? 'au-status-dot au-dot-ok' : 'au-status-dot au-dot-muted',
                            y_align: Clutter.ActorAlign.CENTER,
                        });
                        const nameLbl = new St.Label({
                            text: agent.project,
                            style_class: 'au-agent-name',
                            x_expand: true,
                        });
                        const provLabel = agent.provider === 'claude' ? 'Claude' : 'AGY';
                        const tagBadge = noEllipsize(new St.Label({
                            text: `${provLabel} · ${agent.source}`,
                            style_class: agent.provider === 'claude'
                                ? 'au-badge au-badge-claude'
                                : 'au-badge au-badge-agy',
                        }));
                        top.add_child(dot);
                        top.add_child(nameLbl);
                        top.add_child(tagBadge);

                        const metaParts = [
                            `CPU ${agent.cpuPct.toFixed(1)}%`,
                            agent.memLabel,
                            `Up ${agent.uptimeLabel}`,
                        ];
                        if (agent.cwd)
                            metaParts.push(agent.cwd);

                        const metaLbl = new St.Label({
                            text: metaParts.join(' · '),
                            style_class: 'au-agent-meta',
                        });

                        row.add_child(top);
                        row.add_child(metaLbl);
                        card.add_child(row);
                    });
                },
            });
            this._cardsBox.add_child(agentsCard);
        }

        if (!showClaude && !showAgy && !showAgents) {
            this._cardsBox.add_child(new St.Label({
                text: 'All sections are hidden. Open Settings to enable Claude, AGY, or Running Agents.',
                style_class: 'au-muted-msg',
            }));
        }
    }

    destroy() {
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        if (this._agentsCancellable) {
            this._agentsCancellable.cancel();
            this._agentsCancellable = null;
        }
        if (this._pollTimerId) {
            GLib.source_remove(this._pollTimerId);
            this._pollTimerId = 0;
        }
        if (this._agentsBgTimerId) {
            GLib.source_remove(this._agentsBgTimerId);
            this._agentsBgTimerId = 0;
        }
        this._stopOpenTick();
        this._stopAgentsOpenTimer();
        for (const id of this._settingsIds)
            this._settings.disconnect(id);
        this._settingsIds = [];
        this._claudeClient?.destroy();
        this._claudeClient = null;
        this._agyClient = null;
        this._agentsClient = null;
        super.destroy();
    }
});

export default class AiUsageExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._posChangedId = this._settings.connect('changed::panel-position', () => {
            this._mountIndicator();
        });
        this._mountIndicator();
    }

    _mountIndicator() {
        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
        const position = this._settings.get_string('panel-position') || 'right';
        this._indicator = new AiUsageIndicator(this, this._settings);
        Main.panel.addToStatusArea(this.uuid, this._indicator, 0, position);
    }

    disable() {
        if (this._posChangedId && this._settings) {
            this._settings.disconnect(this._posChangedId);
            this._posChangedId = 0;
        }
        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
        this._settings = null;
    }
}
