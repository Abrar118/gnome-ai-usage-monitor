import test from 'node:test';
import assert from 'node:assert/strict';

import {
    parseAgyUsage,
    parseClaudeUsage,
    severityFor,
    shownPercent,
    pacePercent,
    formatCountdown,
    formatRelativeTime,
    formatTierLabel,
    selectAgyPanelBuckets,
    selectClaudePanelWindows,
    formatDurationSeconds,
    formatMemoryKb,
    parseAgentProcesses,
    claudeUsagePayloadFromText,
    claudeAssistantTextFromStreamJson,
    claudeRetryDelaySeconds,
} from '../lib/model.js';

const SAMPLE_AGY_PAYLOAD = {
    conversation_id: '',
    status: 'SUCCESS',
    command: {
        name: 'usage',
        data: {
            description: 'Within each group, models share a weekly limit and a 5-hour limit.',
            groups: [
                {
                    name: 'Gemini Models',
                    description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen',
                    buckets: [
                        {
                            id: 'gemini-weekly',
                            name: 'Weekly Limit Remaining',
                            window: 'weekly',
                            remaining_fraction: 0.6246172189712524,
                            reset_time: '2026-12-08T06:16:42Z',
                        },
                        {
                            id: 'gemini-5h',
                            name: 'Five Hour Limit Remaining',
                            window: '5h',
                            remaining_fraction: 0.9237828850746155,
                            reset_time: '2026-12-03T09:22:16Z',
                        },
                    ],
                },
                {
                    name: 'Claude and GPT models',
                    description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
                    buckets: [
                        {
                            id: '3p-weekly',
                            name: 'Weekly Limit Remaining',
                            window: 'weekly',
                            remaining_fraction: 0.7716344594955444,
                            reset_time: '2026-12-07T07:03:06Z',
                        },
                        {
                            id: '3p-5h',
                            name: 'Five Hour Limit Remaining',
                            window: '5h',
                            remaining_fraction: 1,
                            reset_time: '1970-01-01T00:00:00Z',
                        },
                    ],
                },
            ],
        },
    },
};

test('parseAgyUsage parses groups, buckets, epoch-zero idle state, and panelSummary', () => {
    const parsed = parseAgyUsage(JSON.stringify(SAMPLE_AGY_PAYLOAD));

    assert.equal(parsed.provider, 'agy');
    assert.equal(parsed.groups.length, 2);

    const gemini = parsed.groups[0];
    assert.equal(gemini.shortName, 'Gemini');
    assert.equal(gemini.modelsSubtitle, 'Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen');
    assert.equal(gemini.buckets[0].window, '5h');
    assert.equal(gemini.buckets[0].remainingPct, 92);
    assert.equal(gemini.buckets[0].usedPct, 8);
    assert.equal(gemini.buckets[1].window, 'weekly');
    assert.equal(gemini.buckets[1].remainingPct, 62);
    assert.equal(gemini.buckets[1].usedPct, 38);

    const thirdParty = parsed.groups[1];
    assert.equal(thirdParty.shortName, '3P');
    assert.equal(thirdParty.buckets[0].window, '5h');
    assert.equal(thirdParty.buckets[0].remainingPct, 100);
    assert.equal(thirdParty.buckets[0].resetsAt, null);
    assert.equal(thirdParty.buckets[0].isIdle, true);
    assert.equal(thirdParty.buckets[1].remainingPct, 77);
    assert.equal(thirdParty.buckets[1].isIdle, false);

    assert.equal(parsed.panelSummary.length, 2);
    assert.equal(parsed.panelSummary[0].shortName, 'Gemini');
    assert.equal(parsed.panelSummary[0].remainingPct, 62);
    assert.equal(parsed.panelSummary[1].shortName, '3P');
    assert.equal(parsed.panelSummary[1].remainingPct, 77);
});

test('parseClaudeUsage handles limits[] and legacy payload shapes', () => {
    const limitsPayload = {
        limits: [
            {
                kind: 'session',
                group: 'session',
                percent: 15,
                resets_at: '2026-12-03T11:05:00Z',
            },
            {
                kind: 'weekly_all',
                group: 'weekly',
                percent: 45,
                resets_at: '2026-12-06T13:00:00Z',
            },
        ],
    };

    const parsed = parseClaudeUsage(limitsPayload, {subscriptionType: 'pro'});
    assert.equal(parsed.tierLabel, 'PRO');
    assert.equal(parsed.windows.length, 2);
    assert.equal(parsed.windows[0].remainingPct, 85);
    assert.equal(parsed.windows[0].usedPct, 15);
    assert.equal(parsed.windows[1].remainingPct, 55);
    assert.equal(parsed.panelSummary.length, 2);

    const legacy = parseClaudeUsage({
        five_hour: {utilization: 20, resets_at: '2026-12-03T12:00:00Z'},
        seven_day: {utilization: 68, resets_at: '2026-12-08T00:00:00Z'},
        seven_day_sonnet: {utilization: 10, resets_at: '2026-12-08T00:00:00Z'},
    }, {subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x'});

    assert.equal(legacy.tierLabel, 'MAX 20x');
    assert.equal(legacy.windows.length, 3);
    assert.equal(legacy.windows[1].severity, 'warn');
});

test('severity, shownPercent, pacePercent, and time formatting', () => {
    assert.equal(severityFor(80), 'ok');
    assert.equal(severityFor(35), 'warn');
    assert.equal(severityFor(15), 'crit');

    const bucket = {remainingPct: 62, usedPct: 38};
    assert.equal(shownPercent(bucket, 'remaining'), 62);
    assert.equal(shownPercent(bucket, 'used'), 38);

    const now = Date.parse('2026-12-03T07:14:00Z');
    assert.equal(formatCountdown('2026-12-03T09:22:16Z', now), '2h 08m');
    assert.equal(formatCountdown('2026-12-08T06:16:42Z', now), '4d 23h');
    assert.equal(formatCountdown('2026-12-03T07:14:30Z', now), '<1m');
    assert.equal(formatCountdown(null, now), null);

    // 2.5h remaining out of 5h window => 50% elapsed
    const halfElapsedReset = new Date(now + 2.5 * 3600 * 1000).toISOString();
    assert.equal(Math.round(pacePercent(halfElapsedReset, 5 * 3600, 'used', now)), 50);
    assert.equal(Math.round(pacePercent(halfElapsedReset, 5 * 3600, 'remaining', now)), 50);

    assert.equal(formatRelativeTime(now - 5000, now), 'just now');
    assert.equal(formatRelativeTime(now - 180000, now), '3m ago');
    assert.equal(formatTierLabel({subscriptionType: 'team'}), 'TEAM');
});

test('selectAgyPanelBuckets supports 5h, weekly, both, and lowest modes', () => {
    const agy = parseAgyUsage(SAMPLE_AGY_PAYLOAD);

    const only5h = selectAgyPanelBuckets(agy, '5h');
    assert.deepEqual(
        only5h.map(b => [b.shortName, b.window, b.remainingPct]),
        [['Gemini', '5h', 92], ['3P', '5h', 100]]
    );

    const onlyWeekly = selectAgyPanelBuckets(agy, 'weekly');
    assert.deepEqual(
        onlyWeekly.map(b => [b.shortName, b.window, b.remainingPct]),
        [['Gemini', 'weekly', 62], ['3P', 'weekly', 77]]
    );

    const both = selectAgyPanelBuckets(agy, 'both');
    assert.deepEqual(
        both.map(b => [b.shortName, b.tag, b.isFirstInGroup, b.remainingPct]),
        [
            ['Gemini', '5h', true, 92],
            ['Gemini', '7d', false, 62],
            ['3P', '5h', true, 100],
            ['3P', '7d', false, 77],
        ]
    );

    const lowest = selectAgyPanelBuckets(agy, 'lowest');
    assert.deepEqual(
        lowest.map(b => [b.shortName, b.window, b.remainingPct]),
        [['Gemini', 'weekly', 62], ['3P', 'weekly', 77]]
    );
});

test('selectClaudePanelWindows supports both, 5h, weekly, and lowest modes', () => {
    const claude = parseClaudeUsage({
        five_hour: {utilization: 15, resets_at: '2026-12-03T12:00:00Z'},
        seven_day: {utilization: 45, resets_at: '2026-12-08T00:00:00Z'},
    }, {subscriptionType: 'pro'});

    assert.deepEqual(selectClaudePanelWindows(claude, 'both').map(w => w.tag), ['5h', '7d']);
    assert.deepEqual(selectClaudePanelWindows(claude, '5h').map(w => w.tag), ['5h']);
    assert.deepEqual(selectClaudePanelWindows(claude, 'weekly').map(w => w.tag), ['7d']);
    assert.deepEqual(selectClaudePanelWindows(claude, 'lowest').map(w => w.tag), ['7d']);
});

test('parseAgentProcesses detects claude and agy sessions, excludes agy usage, and formats stats', () => {
    assert.equal(formatDurationSeconds(45), '<1m');
    assert.equal(formatDurationSeconds(2700), '45m');
    assert.equal(formatDurationSeconds(5400), '1h 30m');
    assert.equal(formatMemoryKb(359552), '351 MB');
    assert.equal(formatMemoryKb(1572864), '1.5 GB');

    const psSample = [
        '19020 1.8 359552 2700 Sl claude /home/user/.local/share/zed/external_agents/registry/claude-acp/v1/claude --output-format stream-json',
        '21000 12.4 1048576 125 Rl agy /home/user/.local/bin/agy --model neon',
        '21001 0.1 50000 1 S+ agy /home/user/.local/bin/agy usage --json',
        '21002 0.1 50000 1 S+ agy /home/user/.local/bin/agy -p /usage --output-format json',
        '21003 0.0 44080 6110 S claude /home/user/.local/bin/claude --chrome-native-host',
        '22000 0.5 20000 600 S+ rg rg claude',
    ].join('\n');

    const cwds = {
        19020: '~/development/work/demo-api-service',
        21000: '~/projects/ai-usage-monitor',
    };

    const agents = parseAgentProcesses(psSample, pid => cwds[pid] ?? null);
    assert.equal(agents.length, 2);

    // Busy AGY process sorted first
    assert.equal(agents[0].pid, 21000);
    assert.equal(agents[0].provider, 'agy');
    assert.equal(agents[0].source, 'CLI');
    assert.equal(agents[0].project, 'ai-usage-monitor');
    assert.equal(agents[0].isBusy, true);
    assert.equal(agents[0].memLabel, '1.0 GB');

    // Idle Zed Claude process second
    assert.equal(agents[1].pid, 19020);
    assert.equal(agents[1].provider, 'claude');
    assert.equal(agents[1].source, 'Zed');
    assert.equal(agents[1].project, 'demo-api-service');
    assert.equal(agents[1].isBusy, false);
    assert.equal(agents[1].uptimeLabel, '45m');
});

test('claude /usage text becomes usage windows, and 429 backoff delay is clamped', () => {
    const text = [
        'You are currently using your subscription to power your Claude Code usage',
        '',
        'Current session: 8% used · resets Dec 4 at 5:29am (Asia/Dhaka)',
        'Current week (all models): 57% used · resets Dec 6 at 7:59pm (Asia/Dhaka)',
        'Current week (Sonnet only): 12% used · resets Dec 6 at 8pm (Asia/Dhaka)',
    ].join('\n');
    const now = Date.parse('2026-12-03T18:52:00Z');
    const payload = claudeUsagePayloadFromText(text, now);
    assert.equal(payload.five_hour.resets_at, '2026-12-03T23:29:00.000Z'); // 5:29am +06
    assert.equal(payload.seven_day.resets_at, '2026-12-06T13:59:00.000Z'); // 7:59pm +06

    const usage = parseClaudeUsage(payload, {subscriptionType: 'max'});
    assert.equal(usage.windows.length, 3);
    assert.equal(usage.windows.find(w => w.tag === '5h').usedPct, 8);
    assert.equal(usage.windows.find(w => w.tag === '7d').usedPct, 57);

    assert.equal(claudeUsagePayloadFromText('Unknown command', now), null);
    const stream = [
        JSON.stringify({type: 'system'}),
        JSON.stringify({type: 'assistant', message: {content: [{type: 'text', text: 'Current session: 1% used'}]}}),
    ].join('\n');
    assert.equal(claudeAssistantTextFromStreamJson(stream), 'Current session: 1% used');

    assert.equal(claudeRetryDelaySeconds('120'), 120);
    assert.equal(claudeRetryDelaySeconds(null), 300);
    assert.equal(claudeRetryDelaySeconds('1'), 60);
    assert.equal(claudeRetryDelaySeconds('99999'), 1800);
}
);
