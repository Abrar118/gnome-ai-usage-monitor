import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import {parseAgyUsage} from './model.js';

const AGY_TIMEOUT_SECONDS = 20;

export function resolveAgyBinary(customPath = '') {
    const trimmed = String(customPath ?? '').trim();
    if (trimmed) {
        if (GLib.file_test(trimmed, GLib.FileTest.IS_EXECUTABLE))
            return trimmed;
        throw new Error(`Configured agy binary not executable: ${trimmed}`);
    }

    const fromPath = GLib.find_program_in_path('agy');
    if (fromPath)
        return fromPath;

    const fallback = GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'agy']);
    if (GLib.file_test(fallback, GLib.FileTest.IS_EXECUTABLE))
        return fallback;

    throw new Error('agy CLI not found in PATH or ~/.local/bin/agy');
}

function isArgumentMismatch(message) {
    const lower = String(message || '').toLowerCase();
    return lower.includes('unknown flag')
        || lower.includes('unexpected argument')
        || lower.includes('flag provided but not defined')
        || lower.includes('unknown shorthand flag');
}

export class AgyClient {
    constructor({customBinaryPath = ''} = {}) {
        this._customBinaryPath = customBinaryPath;
    }

    setCustomBinaryPath(path) {
        this._customBinaryPath = path || '';
    }

    async fetchUsage(cancellable = null) {
        if (cancellable?.is_cancelled())
            throw new Error('Cancelled');

        const binary = resolveAgyBinary(this._customBinaryPath);
        try {
            return await this._runUsage(binary, ['-p', '/usage', '--output-format', 'json'], cancellable);
        } catch (err) {
            if (isArgumentMismatch(err?.message))
                return await this._runUsage(binary, ['usage', '--json'], cancellable);
            throw err;
        }
    }

    _runUsage(binary, args, cancellable = null) {
        if (cancellable?.is_cancelled())
            return Promise.reject(new Error('Cancelled'));

        return new Promise((resolve, reject) => {
            let proc;
            try {
                proc = Gio.Subprocess.new(
                    [binary, ...args],
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
                );
            } catch (e) {
                reject(new Error(`Failed to launch agy: ${e.message}`));
                return;
            }

            const localCancellable = new Gio.Cancellable();
            let settled = false;
            let timeoutId = 0;
            let cancelId = 0;

            const clearTimeoutTimer = () => {
                if (timeoutId) {
                    GLib.source_remove(timeoutId);
                    timeoutId = 0;
                }
            };

            const cleanup = () => {
                clearTimeoutTimer();
                if (cancelId !== 0 && cancellable && !cancellable.is_cancelled()) {
                    cancellable.disconnect(cancelId);
                    cancelId = 0;
                }
            };

            timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, AGY_TIMEOUT_SECONDS, () => {
                timeoutId = 0;
                if (!settled) {
                    settled = true;
                    localCancellable.cancel();
                    try {
                        proc.force_exit();
                    } catch {
                        // Ignore exit race
                    }
                    cleanup();
                    reject(new Error('agy usage timed out'));
                }
                return GLib.SOURCE_REMOVE;
            });

            if (cancellable) {
                cancelId = cancellable.connect(() => {
                    // Never call cancellable.disconnect() inside a cancelled handler (GLib deadlock).
                    cancelId = 0;
                    localCancellable.cancel();
                    try {
                        proc.force_exit();
                    } catch {
                        // Ignore exit race
                    }
                    if (!settled) {
                        settled = true;
                        clearTimeoutTimer();
                        reject(new Error('Cancelled'));
                    }
                });
            }

            proc.communicate_utf8_async(null, localCancellable, (p, res) => {
                if (settled) {
                    cleanup();
                    return;
                }
                settled = true;
                cleanup();

                try {
                    const [, stdout, stderr] = p.communicate_utf8_finish(res);
                    if (!p.get_successful()) {
                        const msg = (stderr || stdout || '').trim() || `exit status ${p.get_exit_status()}`;
                        reject(new Error(`agy usage failed: ${msg}`));
                        return;
                    }
                    resolve(parseAgyUsage(stdout));
                } catch (e) {
                    reject(new Error(`agy usage failed: ${e.message}`));
                }
            });
        });
    }
}
