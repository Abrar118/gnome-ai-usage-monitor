const FIVE_HOUR_SECONDS = 5 * 3600;
const SEVEN_DAY_SECONDS = 7 * 24 * 3600;

function clamp(n, min, max) {
    if (!Number.isFinite(n))
        return min;
    return Math.min(max, Math.max(min, n));
}

export function severityFor(remainingPct) {
    const pct = Number(remainingPct);
    if (!Number.isFinite(pct))
        return 'muted';
    if (pct <= 15)
        return 'crit';
    if (pct <= 35)
        return 'warn';
    return 'ok';
}

export function shownPercent(bucket, displayMode = 'remaining') {
    if (!bucket)
        return 0;
    return displayMode === 'used' ? bucket.usedPct : bucket.remainingPct;
}

function parseValidResetIso(iso) {
    if (!iso || typeof iso !== 'string')
        return null;
    const ms = Date.parse(iso);
    if (Number.isNaN(ms))
        return null;
    // Epoch-zero sentinel ("1970-01-01T00:00:00Z") indicates an unused/idle bucket.
    if (new Date(ms).getUTCFullYear() < 2000)
        return null;
    return iso;
}

function inferWindowSeconds(windowName) {
    if (windowName === '5h' || windowName === 'session')
        return FIVE_HOUR_SECONDS;
    if (windowName === 'weekly' || windowName === '7d')
        return SEVEN_DAY_SECONDS;
    return null;
}

function extractModelsSubtitle(description) {
    if (!description || typeof description !== 'string')
        return null;
    const match = /Models within this group:\s*(.+)$/i.exec(description.trim());
    return match ? match[1].trim() : null;
}

function shortAgyGroupName(name) {
    if (/gemini/i.test(name))
        return 'Gemini';
    if (/claude|gpt|3p/i.test(name))
        return '3P';
    return String(name || 'AGY').split(/\s+/)[0];
}

function agyWindowTag(win, id) {
    if (win === '5h')
        return '5h';
    if (win === 'weekly')
        return '7d';
    return String(win || id || '');
}

function agyWindowLabel(win, fallbackName) {
    if (win === '5h')
        return '5-Hour Limit';
    if (win === 'weekly')
        return 'Weekly Limit';
    return fallbackName || 'Limit';
}

export function parseAgyUsage(rawJsonOrObj) {
    const root = typeof rawJsonOrObj === 'string'
        ? JSON.parse(rawJsonOrObj)
        : rawJsonOrObj;

    if (!root || typeof root !== 'object')
        throw new Error('Empty AGY usage response');

    if (root.status && root.status !== 'SUCCESS')
        throw new Error(root.error || `AGY usage returned status ${root.status}`);

    const data = root.command?.data ?? root.data ?? root;
    const rawGroups = Array.isArray(data?.groups) ? data.groups : null;
    if (!rawGroups)
        throw new Error('AGY usage payload missing command.data.groups');

    const groups = rawGroups.map(group => {
        const name = String(group?.name ?? 'Models');
        const shortName = shortAgyGroupName(name);
        const modelsSubtitle = extractModelsSubtitle(group?.description);
        const buckets = (Array.isArray(group?.buckets) ? group.buckets : []).map(b => {
            const frac = clamp(Number(b?.remaining_fraction ?? 0), 0, 1);
            const remainingPct = Math.round(frac * 100);
            const usedPct = 100 - remainingPct;
            const resetsAt = parseValidResetIso(b?.reset_time);
            const win = String(b?.window ?? '');
            const totalSeconds = inferWindowSeconds(win);

            return {
                id: String(b?.id ?? `${shortName.toLowerCase()}-${win || 'limit'}`),
                label: agyWindowLabel(win, b?.name),
                tag: agyWindowTag(win, b?.id),
                window: win,
                remainingPct,
                usedPct,
                resetsAt,
                totalSeconds,
                isIdle: resetsAt === null && remainingPct === 100,
                severity: severityFor(remainingPct),
            };
        });

        // Order 5h before weekly so compact/detailed views read predictably.
        buckets.sort((a, b) => {
            const rank = x => (x.window === '5h' ? 0 : x.window === 'weekly' ? 1 : 2);
            return rank(a) - rank(b);
        });

        return {
            name,
            shortName,
            modelsSubtitle,
            buckets,
        };
    });

    // Pick one most constrained bucket per group for the compact panel strip.
    const panelSummary = groups
        .map(g => {
            if (!g.buckets.length)
                return null;
            const picked = g.buckets.reduce((best, cur) => {
                if (cur.remainingPct < best.remainingPct)
                    return cur;
                if (cur.remainingPct === best.remainingPct && cur.window === '5h' && best.window !== '5h')
                    return cur;
                return best;
            });
            return {
                groupName: g.name,
                shortName: g.shortName,
                ...picked,
            };
        })
        .filter(Boolean);

    return {
        provider: 'agy',
        description: data?.description ?? null,
        groups,
        panelSummary,
    };
}

function humanizeToken(s) {
    return String(s ?? '')
        .split(/[_\s]+/)
        .filter(Boolean)
        .map(w => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ');
}

export function formatTierLabel(tierInfo) {
    const sub = String(tierInfo?.subscriptionType ?? '').trim().toLowerCase();
    const rate = String(tierInfo?.rateLimitTier ?? '').trim().toLowerCase();
    const multMatch = /(\d+x)/.exec(rate);
    const mult = multMatch ? ` ${multMatch[1]}` : '';

    if (sub === 'max' || rate.includes('max'))
        return `MAX${mult}`;
    if (sub === 'pro' || rate.includes('pro'))
        return 'PRO';
    if (sub === 'team' || rate.includes('team'))
        return 'TEAM';
    if (sub === 'enterprise' || rate.includes('enterprise'))
        return 'ENT';
    if (sub === 'free')
        return 'FREE';
    if (sub)
        return sub.toUpperCase();
    return null;
}

function buildClaudeWindow({key, label, tag, role, usedRaw, resetsAt, totalSeconds}) {
    const usedPct = Math.round(clamp(Number(usedRaw), 0, 100));
    const remainingPct = Math.max(0, 100 - usedPct);
    return {
        key,
        label,
        tag,
        role,
        usedPct,
        remainingPct,
        resetsAt: parseValidResetIso(resetsAt),
        totalSeconds,
        severity: severityFor(remainingPct),
    };
}

function claudeLimitMeta(entry) {
    const model = entry?.scope?.model?.display_name;
    const surface = entry?.scope?.surface;
    const suffix = surface ? ` · ${humanizeToken(surface)}` : '';

    switch (entry?.kind) {
    case 'session':
        return {role: 'session', tag: '5h', label: `5-Hour Limit${suffix}`, totalSeconds: FIVE_HOUR_SECONDS};
    case 'weekly_all':
        return {role: 'weekly', tag: '7d', label: `7-Day (All Models)${suffix}`, totalSeconds: SEVEN_DAY_SECONDS};
    case 'weekly_scoped':
        return {
            role: 'scoped',
            tag: model || '7d',
            label: `${model ? `7-Day ${model}` : '7-Day Scoped'}${suffix}`,
            totalSeconds: SEVEN_DAY_SECONDS,
        };
    default: {
        const base = humanizeToken(entry?.kind || entry?.group || 'Usage');
        return {
            role: entry?.group === 'session' ? 'session' : entry?.group === 'weekly' ? 'weekly' : 'other',
            tag: model || (entry?.group === 'session' ? '5h' : entry?.group === 'weekly' ? '7d' : base),
            label: `${base}${model ? ` ${model}` : ''}${suffix}`,
            totalSeconds: entry?.group === 'session' ? FIVE_HOUR_SECONDS : entry?.group === 'weekly' ? SEVEN_DAY_SECONDS : null,
        };
    }
    }
}

function formatMinor(m) {
    if (!m || !Number.isFinite(Number(m.amount_minor)))
        return null;
    const exp = Number.isFinite(Number(m.exponent)) ? Number(m.exponent) : 2;
    const value = Number(m.amount_minor) / Math.pow(10, exp);
    const cur = m.currency ? `${m.currency} ` : '$';
    return `${cur}${value.toFixed(exp)}`;
}

function parseClaudeSpend(usage) {
    const spend = usage?.spend;
    if (spend?.enabled) {
        const used = formatMinor(spend.used);
        const limit = formatMinor(spend.limit) ?? formatMinor(spend.cap?.money) ?? formatMinor(spend.cap?.credits);
        if (used || limit) {
            return {
                used,
                limit,
                percent: Number.isFinite(Number(spend.percent)) ? Math.round(Number(spend.percent)) : null,
            };
        }
    }

    const xu = usage?.extra_usage;
    if (xu?.is_enabled) {
        const places = Number.isFinite(Number(xu.decimal_places)) ? Number(xu.decimal_places) : 2;
        const div = Math.pow(10, places);
        const cur = xu.currency ? `${xu.currency} ` : '$';
        const fmt = v => (Number.isFinite(v) ? `${cur}${(v / div).toFixed(places)}` : null);
        const used = fmt(Number(xu.used_credits));
        const limit = Number(xu.monthly_limit) > 0 ? fmt(Number(xu.monthly_limit)) : null;
        if (used || limit) {
            return {
                used: used ?? `${cur}${(0).toFixed(places)}`,
                limit,
                percent: Number.isFinite(Number(xu.utilization)) ? Math.round(Number(xu.utilization)) : null,
            };
        }
    }
    return null;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function zoneParts(ts, timeZone) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hourCycle: 'h23',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
    }).formatToParts(new Date(ts));
    return Object.fromEntries(parts.map(p => [p.type, Number(p.value)]));
}

function zoneOffsetMs(ts, timeZone) {
    const v = zoneParts(ts, timeZone);
    return Date.UTC(v.year, v.month - 1, v.day, v.hour, v.minute, v.second) - Math.floor(ts / 1000) * 1000;
}

function zonedToMs(y, mo, d, h, mi, timeZone) {
    const guess = Date.UTC(y, mo, d, h, mi);
    let t = guess - zoneOffsetMs(guess, timeZone);
    t = guess - zoneOffsetMs(t, timeZone);
    return t;
}

/** Parses a reset time as printed by `claude /usage`, e.g. "Dec 4 at 5:29am (Asia/Dhaka)" or "7pm (Asia/Dhaka)". */
export function parseUsageResetText(text, now = Date.now()) {
    const m = /^(?:([A-Za-z]{3})[a-z]* (\d{1,2}) at )?(\d{1,2})(?::(\d{2}))?\s*([ap]m)(?:\s*\(([^)]+)\))?$/i.exec(String(text).trim());
    if (!m)
        return null;

    const hour = (Number(m[3]) % 12) + (m[5].toLowerCase() === 'pm' ? 12 : 0);
    const minute = m[4] ? Number(m[4]) : 0;
    let timeZone = m[6];
    try {
        zoneParts(now, timeZone);
    } catch {
        timeZone = undefined;
    }

    const today = zoneParts(now, timeZone);
    if (m[1]) {
        const month = MONTHS.indexOf(m[1].toLowerCase());
        if (month < 0)
            return null;
        let ms = zonedToMs(today.year, month, Number(m[2]), hour, minute, timeZone);
        // A date more than a week in the past means next year (printed in late December).
        if (ms < now - 7 * 86400000)
            ms = zonedToMs(today.year + 1, month, Number(m[2]), hour, minute, timeZone);
        return new Date(ms);
    }

    // Time only: the next occurrence.
    let ms = zonedToMs(today.year, today.month - 1, today.day, hour, minute, timeZone);
    if (ms <= now)
        ms += 86400000;
    return new Date(ms);
}

/**
 * Converts `claude -p /usage` text ("Current session: 8% used · resets ...") into the usage object shape
 * that parseClaudeUsage already understands. Returns null when no limit line is present.
 */
export function claudeUsagePayloadFromText(text, now = Date.now()) {
    const re = /^Current (session|week)(?: \(([^)]*)\))?: (\d+(?:\.\d+)?)% used(?: · resets (.+?))?\s*$/;
    const payload = {};
    for (const line of String(text ?? '').split(/\r?\n/)) {
        const m = re.exec(line.trim());
        if (!m)
            continue;

        let key = 'five_hour';
        if (m[1] === 'week') {
            const slug = (m[2] ?? 'all models').toLowerCase().replace(' only', '')
                .split(/[^a-z0-9]+/).filter(Boolean).join('_');
            key = slug === 'all_models' ? 'seven_day' : `seven_day_${slug}`;
        }
        const entry = {utilization: Number(m[3])};
        const reset = m[4] ? parseUsageResetText(m[4], now) : null;
        if (reset)
            entry.resets_at = reset.toISOString();
        payload[key] = entry;
    }
    return Object.keys(payload).length > 0 ? payload : null;
}

/** Seconds to back off after a 429: the `Retry-After` header, clamped to 1-30 min (default 5 min). */
export function claudeRetryDelaySeconds(headerValue) {
    const secs = Number.parseFloat(String(headerValue ?? '').trim());
    return Math.min(1800, Math.max(60, Number.isFinite(secs) ? secs : 300));
}

/** Joins the text blocks of assistant messages in `claude -p ... --output-format stream-json` output. */
export function claudeAssistantTextFromStreamJson(stdout) {
    const chunks = [];
    for (const line of String(stdout ?? '').split(/\r?\n/)) {
        try {
            const obj = JSON.parse(line);
            if (obj?.type !== 'assistant' || !Array.isArray(obj.message?.content))
                continue;
            for (const block of obj.message.content) {
                if (typeof block?.text === 'string')
                    chunks.push(block.text);
            }
        } catch {
            // Not a JSON line.
        }
    }
    return chunks.join('\n');
}

export function parseClaudeUsage(usageObj, tierInfo = null) {
    if (!usageObj || typeof usageObj !== 'object')
        throw new Error('Empty Claude usage response');

    const windows = [];
    const limits = usageObj.limits;
    if (Array.isArray(limits) && limits.length > 0) {
        for (const entry of limits) {
            if (!entry || entry.percent == null || !Number.isFinite(Number(entry.percent)))
                continue;
            const meta = claudeLimitMeta(entry);
            windows.push(buildClaudeWindow({
                key: `limit:${entry.kind ?? '?'}:${entry.group ?? '?'}:${meta.tag}`,
                label: meta.label,
                tag: meta.tag,
                role: meta.role,
                usedRaw: entry.percent,
                resetsAt: entry.resets_at,
                totalSeconds: meta.totalSeconds,
            }));
        }
    }

    if (windows.length === 0) {
        if (usageObj.five_hour && usageObj.five_hour.utilization != null) {
            windows.push(buildClaudeWindow({
                key: 'legacy:five_hour',
                label: '5-Hour Limit',
                tag: '5h',
                role: 'session',
                usedRaw: usageObj.five_hour.utilization,
                resetsAt: usageObj.five_hour.resets_at,
                totalSeconds: FIVE_HOUR_SECONDS,
            }));
        }
        if (usageObj.seven_day && usageObj.seven_day.utilization != null) {
            windows.push(buildClaudeWindow({
                key: 'legacy:seven_day',
                label: '7-Day Limit',
                tag: '7d',
                role: 'weekly',
                usedRaw: usageObj.seven_day.utilization,
                resetsAt: usageObj.seven_day.resets_at,
                totalSeconds: SEVEN_DAY_SECONDS,
            }));
        }
        for (const key of Object.keys(usageObj)) {
            const m = /^seven_day_(.+)$/.exec(key);
            const win = usageObj[key];
            if (m && win && win.utilization != null) {
                const model = humanizeToken(m[1]);
                windows.push(buildClaudeWindow({
                    key: `legacy:${key}`,
                    label: `7-Day ${model}`,
                    tag: model,
                    role: 'scoped',
                    usedRaw: win.utilization,
                    resetsAt: win.resets_at,
                    totalSeconds: SEVEN_DAY_SECONDS,
                }));
            }
        }
    }

    const roleOrder = {session: 0, weekly: 1, scoped: 2, other: 3};
    windows.sort((a, b) => (roleOrder[a.role] ?? 9) - (roleOrder[b.role] ?? 9));

    const panelSummary = [];
    const sessionWin = windows.find(w => w.role === 'session');
    const weeklyWin = windows.find(w => w.role === 'weekly');
    if (sessionWin)
        panelSummary.push(sessionWin);
    if (weeklyWin)
        panelSummary.push(weeklyWin);
    if (panelSummary.length === 0 && windows.length > 0)
        panelSummary.push(windows[0]);

    return {
        provider: 'claude',
        tierLabel: formatTierLabel(tierInfo),
        windows,
        panelSummary,
        extraUsage: parseClaudeSpend(usageObj),
    };
}

export function selectAgyPanelBuckets(agyData, windowMode = '5h') {
    const groups = Array.isArray(agyData?.groups) ? agyData.groups : [];
    const out = [];

    for (const group of groups) {
        const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
        if (!buckets.length)
            continue;

        let chosen;
        switch (windowMode) {
        case '5h': {
            const b = buckets.find(x => x.window === '5h') ?? buckets[0];
            chosen = [b];
            break;
        }
        case 'weekly': {
            const b = buckets.find(x => x.window === 'weekly') ?? buckets[0];
            chosen = [b];
            break;
        }
        case 'both':
            chosen = buckets;
            break;
        case 'lowest':
        default: {
            const b = buckets.reduce((best, cur) => {
                if (cur.remainingPct < best.remainingPct)
                    return cur;
                if (cur.remainingPct === best.remainingPct && cur.window === '5h' && best.window !== '5h')
                    return cur;
                return best;
            });
            chosen = [b];
            break;
        }
        }

        chosen.forEach((b, idx) => {
            out.push({
                groupName: group.name,
                shortName: group.shortName,
                isFirstInGroup: idx === 0,
                ...b,
            });
        });
    }

    return out;
}

export function selectClaudePanelWindows(claudeData, windowMode = 'both') {
    const windows = Array.isArray(claudeData?.windows) ? claudeData.windows : [];
    if (!windows.length)
        return [];

    const sessionWin = windows.find(w => w.role === 'session');
    const weeklyWin = windows.find(w => w.role === 'weekly');

    switch (windowMode) {
    case '5h':
        return [sessionWin ?? windows[0]];
    case 'weekly':
        return [weeklyWin ?? windows[0]];
    case 'lowest': {
        const pool = [sessionWin, weeklyWin].filter(Boolean);
        const candidates = pool.length ? pool : windows;
        const picked = candidates.reduce((best, cur) => (cur.remainingPct < best.remainingPct ? cur : best));
        return [picked];
    }
    case 'both':
    default: {
        const pair = [sessionWin, weeklyWin].filter(Boolean);
        return pair.length ? pair : [windows[0]];
    }
    }
}

export function pacePercent(resetsAt, totalSeconds, displayMode = 'remaining', nowMs = Date.now()) {
    if (!resetsAt || !(totalSeconds > 0))
        return null;
    const resetMs = Date.parse(resetsAt);
    if (Number.isNaN(resetMs))
        return null;
    const remainingSec = (resetMs - nowMs) / 1000;
    if (remainingSec <= 0)
        return null;
    const usedPace = clamp((1 - remainingSec / totalSeconds) * 100, 0, 100);
    return displayMode === 'used' ? usedPace : 100 - usedPace;
}

export function formatCountdown(isoStr, nowMs = Date.now()) {
    if (!isoStr)
        return null;
    const resetMs = Date.parse(isoStr);
    if (Number.isNaN(resetMs))
        return null;
    const diffSec = Math.floor((resetMs - nowMs) / 1000);
    if (diffSec <= 0)
        return null;
    if (diffSec < 60)
        return '<1m';

    const totalMinutes = Math.floor(diffSec / 60);
    const days = Math.floor(totalMinutes / (24 * 60));
    const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
    const minutes = totalMinutes % 60;

    if (days > 0)
        return `${days}d ${hours}h`;
    if (hours > 0)
        return `${hours}h ${String(minutes).padStart(2, '0')}m`;
    return `${minutes}m`;
}

export function formatRelativeTime(tsMs, nowMs = Date.now()) {
    if (!tsMs)
        return 'never';
    const diffSec = Math.max(0, Math.floor((nowMs - tsMs) / 1000));
    if (diffSec < 15)
        return 'just now';
    if (diffSec < 60)
        return `${diffSec}s ago`;
    const mins = Math.floor(diffSec / 60);
    if (mins < 60)
        return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    return `${hrs}h ago`;
}

export function formatDurationSeconds(seconds) {
    const s = Math.max(0, Math.floor(Number(seconds) || 0));
    if (s < 60)
        return '<1m';
    const totalMins = Math.floor(s / 60);
    const days = Math.floor(totalMins / (24 * 60));
    const hours = Math.floor((totalMins % (24 * 60)) / 60);
    const mins = totalMins % 60;
    if (days > 0)
        return `${days}d ${hours}h`;
    if (hours > 0)
        return `${hours}h ${mins}m`;
    return `${mins}m`;
}

export function formatMemoryKb(rssKb) {
    const kb = Math.max(0, Number(rssKb) || 0);
    const mb = kb / 1024;
    if (mb >= 1024)
        return `${(mb / 1024).toFixed(1)} GB`;
    return `${Math.round(mb)} MB`;
}

function pathBasename(p) {
    if (!p)
        return '';
    const cleaned = String(p).replace(/\/+$/, '');
    const idx = cleaned.lastIndexOf('/');
    return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

function detectAgentProvider(comm, args) {
    const argv0 = (args.trim().split(/\s+/)[0]) || '';
    const bin = pathBasename(argv0).toLowerCase();
    const c = String(comm || '').toLowerCase();

    if (c === 'claude' || bin === 'claude') {
        // Background helper for Claude-in-Chrome, not an agent session.
        if (args.includes('--chrome-native-host'))
            return null;
        return 'claude';
    }

    if (c === 'agy' || bin === 'agy') {
        if (/\bagy\s+usage\b/.test(args) || /\bagy\b.*(?:-p|--print|--prompt)\s+\/usage\b/.test(args))
            return null;
        return 'agy';
    }

    return null;
}

function detectAgentSource(args) {
    if (/zed\/external_agents|claude-acp/i.test(args))
        return 'Zed';
    if (/vscode|\.vscode/i.test(args))
        return 'VS Code';
    return 'CLI';
}

export function parseAgentProcesses(psStdout, resolveCwd = () => null) {
    if (!psStdout || typeof psStdout !== 'string')
        return [];

    const agents = [];
    for (const rawLine of psStdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line)
            continue;

        const match = /^(\d+)\s+([\d.]+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/.exec(line);
        if (!match)
            continue;

        const pid = Number(match[1]);
        const cpuPct = Number(match[2]) || 0;
        const rssKb = Number(match[3]) || 0;
        const uptimeSec = Number(match[4]) || 0;
        const stat = match[5];
        const comm = match[6];
        const args = match[7];

        const provider = detectAgentProvider(comm, args);
        if (!provider)
            continue;

        const cwd = resolveCwd(pid) || null;
        const project = pathBasename(cwd) || `PID ${pid}`;
        const isBusy = cpuPct >= 2.5 || stat.startsWith('R');

        agents.push({
            pid,
            provider,
            source: detectAgentSource(args),
            project,
            cwd,
            cpuPct,
            rssKb,
            memLabel: formatMemoryKb(rssKb),
            uptimeSec,
            uptimeLabel: formatDurationSeconds(uptimeSec),
            isBusy,
        });
    }

    agents.sort((a, b) => {
        if (a.isBusy !== b.isBusy)
            return a.isBusy ? -1 : 1;
        if (a.provider !== b.provider)
            return a.provider.localeCompare(b.provider);
        return a.pid - b.pid;
    });

    return agents;
}
