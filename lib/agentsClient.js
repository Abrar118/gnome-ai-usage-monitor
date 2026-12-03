import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import {parseAgentProcesses} from './model.js';

const PS_TIMEOUT_SECONDS = 5;

function readProcCwd(pid, homeDir) {
    try {
        const target = GLib.file_read_link(`/proc/${pid}/cwd`);
        if (!target)
            return null;
        if (homeDir && target === homeDir)
            return '~';
        if (homeDir && target.startsWith(`${homeDir}/`))
            return `~${target.slice(homeDir.length)}`;
        return target;
    } catch {
        return null;
    }
}

export class AgentsClient {
    fetchAgents(cancellable = null) {
        if (cancellable?.is_cancelled())
            return Promise.reject(new Error('Cancelled'));

        return new Promise((resolve, reject) => {
            let proc;
            try {
                proc = Gio.Subprocess.new(
                    ['ps', '-eo', 'pid=,pcpu=,rss=,etimes=,stat=,comm=,args='],
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
                );
            } catch (e) {
                reject(new Error(`Failed to run ps: ${e.message}`));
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

            timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, PS_TIMEOUT_SECONDS, () => {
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
                    reject(new Error('Agent scan timed out'));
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
                        reject(new Error(`ps failed: ${msg}`));
                        return;
                    }
                    const homeDir = GLib.get_home_dir();
                    resolve(parseAgentProcesses(stdout ?? '', pid => readProcCwd(pid, homeDir)));
                } catch (e) {
                    reject(new Error(`Agent scan failed: ${e.message}`));
                }
            });
        });
    }
}
