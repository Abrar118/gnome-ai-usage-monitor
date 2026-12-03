import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const DISPLAY_MODES = [
    {id: 'remaining', label: 'Remaining quota (%)'},
    {id: 'used', label: 'Used quota (%)'},
];

const BAR_STYLES = [
    {id: 'compact', label: 'Compact (rings + percentages)'},
    {id: 'detailed', label: 'Detailed (tags + reset countdowns)'},
];

const PANEL_POSITIONS = [
    {id: 'left', label: 'Left'},
    {id: 'center', label: 'Center'},
    {id: 'right', label: 'Right'},
];

const AGY_WINDOW_OPTIONS = [
    {id: '5h', label: '5-Hour limit'},
    {id: 'weekly', label: 'Weekly limit'},
    {id: 'both', label: 'Both (5h + Weekly)'},
    {id: 'lowest', label: 'Most constrained (lowest remaining)'},
];

const CLAUDE_WINDOW_OPTIONS = [
    {id: 'both', label: 'Both (5h + 7d)'},
    {id: '5h', label: '5-Hour limit'},
    {id: 'weekly', label: '7-Day limit'},
    {id: 'lowest', label: 'Most constrained (lowest remaining)'},
];

function bindComboRow(row, settings, key, options) {
    const model = new Gtk.StringList();
    for (const opt of options)
        model.append(opt.label);
    row.model = model;

    const syncFromSettings = () => {
        const val = settings.get_string(key);
        const idx = options.findIndex(o => o.id === val);
        if (idx >= 0 && row.selected !== idx)
            row.selected = idx;
    };

    syncFromSettings();
    const sigId = settings.connect(`changed::${key}`, syncFromSettings);
    row.connect('notify::selected', () => {
        const chosen = options[row.selected];
        if (chosen && settings.get_string(key) !== chosen.id)
            settings.set_string(key, chosen.id);
    });
    row.connect('destroy', () => settings.disconnect(sigId));
}

export default class AiUsagePreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        const page = new Adw.PreferencesPage({
            title: 'AI Usage Monitor',
            icon_name: 'utilities-system-monitor-symbolic',
        });
        window.add(page);

        const displayGroup = new Adw.PreferencesGroup({
            title: 'Top Bar and Display',
            description: 'Customize how Claude and Antigravity (AGY) quotas appear in the GNOME top bar.',
        });
        page.add(displayGroup);

        const modeRow = new Adw.ComboRow({
            title: 'Percentage Mode',
            subtitle: 'Show quota remaining or quota consumed.',
        });
        bindComboRow(modeRow, settings, 'display-mode', DISPLAY_MODES);
        displayGroup.add(modeRow);

        const styleRow = new Adw.ComboRow({
            title: 'Top Bar Density',
            subtitle: 'Choose between a minimal indicator or full window countdowns.',
        });
        bindComboRow(styleRow, settings, 'bar-style', BAR_STYLES);
        displayGroup.add(styleRow);

        const posRow = new Adw.ComboRow({
            title: 'Top Bar Position',
            subtitle: 'Select which panel box hosts the indicator.',
        });
        bindComboRow(posRow, settings, 'panel-position', PANEL_POSITIONS);
        displayGroup.add(posRow);

        const refreshRow = new Adw.SpinRow({
            title: 'Refresh Interval (minutes)',
            subtitle: 'How often to poll both providers in the background.',
            adjustment: new Gtk.Adjustment({
                lower: 1,
                upper: 30,
                step_increment: 1,
                page_increment: 5,
                value: settings.get_int('refresh-interval'),
            }),
        });
        settings.bind('refresh-interval', refreshRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        displayGroup.add(refreshRow);

        const providersGroup = new Adw.PreferencesGroup({
            title: 'Providers',
            description: 'Enable or configure each quota source.',
        });
        page.add(providersGroup);

        const claudeSwitch = new Adw.SwitchRow({
            title: 'Claude Usage',
            subtitle: 'Reads existing Claude Code credentials from ~/.claude/.credentials.json.',
        });
        settings.bind('show-claude', claudeSwitch, 'active', Gio.SettingsBindFlags.DEFAULT);
        providersGroup.add(claudeSwitch);

        const claudeWindowRow = new Adw.ComboRow({
            title: 'Claude Top Bar Window',
            subtitle: 'Choose which Claude quota window to show on the top bar.',
        });
        bindComboRow(claudeWindowRow, settings, 'claude-panel-window', CLAUDE_WINDOW_OPTIONS);
        providersGroup.add(claudeWindowRow);

        const agySwitch = new Adw.SwitchRow({
            title: 'Antigravity (AGY) Usage',
            subtitle: 'Polls `agy usage --json` for Gemini and Claude/GPT model buckets.',
        });
        settings.bind('show-agy', agySwitch, 'active', Gio.SettingsBindFlags.DEFAULT);
        providersGroup.add(agySwitch);

        const agyWindowRow = new Adw.ComboRow({
            title: 'AGY Top Bar Window',
            subtitle: 'Choose whether the top bar shows 5-hour, weekly, both, or lowest remaining.',
        });
        bindComboRow(agyWindowRow, settings, 'agy-panel-window', AGY_WINDOW_OPTIONS);
        providersGroup.add(agyWindowRow);

        const agyPathRow = new Adw.EntryRow({
            title: 'Custom agy Binary Path (optional)',
        });
        settings.bind('agy-binary-path', agyPathRow, 'text', Gio.SettingsBindFlags.DEFAULT);
        providersGroup.add(agyPathRow);

        const agentsSwitch = new Adw.SwitchRow({
            title: 'Running Agents',
            subtitle: 'Detect and show active Claude and AGY sessions in the top bar and popover.',
        });
        settings.bind('show-agents', agentsSwitch, 'active', Gio.SettingsBindFlags.DEFAULT);
        providersGroup.add(agentsSwitch);
    }
}
