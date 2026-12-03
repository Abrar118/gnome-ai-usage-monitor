import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup';

import {
    parseClaudeUsage,
    claudeUsagePayloadFromText,
    claudeAssistantTextFromStreamJson,
    claudeRetryDelaySeconds,
} from './model.js';

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const BETA_HEADER = 'oauth-2025-04-20';
const API_VERSION = '2023-06-01';
const REFRESH_SKEW_MS = 5 * 60 * 1000;
const CLI_TIMEOUT_SECONDS = 30;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class ClaudeSignedOutError extends Error {
    constructor(message = 'Not signed in to Claude Code') {
        super(message);
        this.name = 'ClaudeSignedOutError';
        this.signedOut = true;
    }
}

function defaultCredentialsPath() {
    return GLib.build_filenamev([GLib.get_home_dir(), '.claude', '.credentials.json']);
}

async function readCredentials(path) {
    try {
        const file = Gio.File.new_for_path(path);
        const bytes = await new Promise((resolve, reject) => {
            file.load_contents_async(null, (f, res) => {
                try {
                    const [ok, data] = f.load_contents_finish(res);
                    resolve(ok ? data : null);
                } catch (e) {
                    reject(e);
                }
            });
        });
        if (!bytes)
            return null;
        const root = JSON.parse(decoder.decode(bytes));
        return root?.claudeAiOauth?.accessToken ? root : null;
    } catch {
        return null;
    }
}

function writeCredentials(path, root) {
    const file = Gio.File.new_for_path(path);
    const data = encoder.encode(JSON.stringify(root, null, 2));
    return new Promise((resolve, reject) => {
        file.replace_contents_bytes_async(
            new GLib.Bytes(data),
            null,
            false,
            Gio.FileCreateFlags.PRIVATE,
            null,
            (f, res) => {
                try {
                    f.replace_contents_finish(res);
                    resolve();
                } catch (e) {
                    reject(e);
                }
            }
        );
    });
}

export class ClaudeClient {
    constructor({credentialsPath = defaultCredentialsPath()} = {}) {
        this._credentialsPath = credentialsPath;
        this._session = new Soup.Session();
        this._session.timeout = 15;
        this._tokenPromise = null;
        this._rateLimitedUntil = 0;
    }

    _request(method, url, {token = null, jsonBody = undefined, cancellable = null} = {}) {
        return new Promise((resolve, reject) => {
            const msg = Soup.Message.new(method, url);
            const headers = msg.get_request_headers();
            headers.append('anthropic-beta', BETA_HEADER);
            headers.append('anthropic-version', API_VERSION);
            headers.append('Accept', 'application/json');
            if (token)
                headers.append('Authorization', `Bearer ${token}`);
            if (jsonBody !== undefined) {
                const raw = encoder.encode(JSON.stringify(jsonBody));
                msg.set_request_body_from_bytes('application/json', new GLib.Bytes(raw));
            }

            this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, cancellable, (session, res) => {
                try {
                    const bytes = session.send_and_read_finish(res);
                    const status = msg.status_code;
                    const text = bytes ? decoder.decode(bytes.get_data()) : '';
                    if (status === 429) {
                        const delay = claudeRetryDelaySeconds(msg.get_response_headers().get_one('Retry-After'));
                        this._rateLimitedUntil = Date.now() + delay * 1000;
                        reject(this._rateLimitedError());
                        return;
                    }
                    if (status < 200 || status >= 300) {
                        let apiMsg = '';
                        try {
                            apiMsg = JSON.parse(text)?.error?.message || '';
                        } catch {
                            apiMsg = '';
                        }
                        const err = new Error(apiMsg ? `HTTP ${status}: ${apiMsg}` : `HTTP ${status}`);
                        err.status = status;
                        reject(err);
                        return;
                    }
                    resolve(text ? JSON.parse(text) : {});
                } catch (e) {
                    reject(e);
                }
            });
        });
    }

    async _refreshToken(root) {
        const oauth = root.claudeAiOauth;
        if (!oauth.refreshToken)
            throw new ClaudeSignedOutError('Claude session expired; run `claude` to sign in');

        let data;
        try {
            data = await this._request('POST', TOKEN_URL, {
                jsonBody: {
                    grant_type: 'refresh_token',
                    refresh_token: oauth.refreshToken,
                    client_id: CLIENT_ID,
                },
            });
        } catch (e) {
            if (e.status === 400 || e.status === 401)
                throw new ClaudeSignedOutError('Claude session expired; run `claude` to sign in');
            throw e;
        }

        if (!data?.access_token)
            throw new Error('Claude token refresh returned no access token');

        oauth.accessToken = data.access_token;
        if (data.refresh_token)
            oauth.refreshToken = data.refresh_token;
        if (data.expires_in)
            oauth.expiresAt = Date.now() + data.expires_in * 1000;

        try {
            await writeCredentials(this._credentialsPath, root);
        } catch {
            // Non-fatal if credentials file cannot be updated in place.
        }
        return oauth.accessToken;
    }

    _resolveAuth() {
        if (!this._tokenPromise) {
            this._tokenPromise = this._resolveAuthInternal().finally(() => {
                this._tokenPromise = null;
            });
        }
        return this._tokenPromise;
    }

    async _resolveAuthInternal() {
        const root = await readCredentials(this._credentialsPath);
        if (!root)
            throw new ClaudeSignedOutError('No Claude Code login found in ~/.claude/.credentials.json');

        const oauth = root.claudeAiOauth;
        const tierInfo = {
            subscriptionType: oauth.subscriptionType ?? null,
            rateLimitTier: oauth.rateLimitTier ?? null,
        };

        const expiresAt = Number(oauth.expiresAt) || 0;
        if (!expiresAt || expiresAt - Date.now() > REFRESH_SKEW_MS)
            return {token: oauth.accessToken, tierInfo};

        const refreshed = await this._refreshToken(root);
        return {token: refreshed, tierInfo};
    }

    _rateLimitedError() {
        const mins = Math.max(1, Math.ceil((this._rateLimitedUntil - Date.now()) / 60000));
        const err = new Error(`Rate limited by Claude; retrying in ${mins}m`);
        err.status = 429;
        return err;
    }

    _resolveClaudeBinary() {
        const fromPath = GLib.find_program_in_path('claude');
        if (fromPath)
            return fromPath;
        const fallback = GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'claude']);
        return GLib.file_test(fallback, GLib.FileTest.IS_EXECUTABLE) ? fallback : null;
    }

    /** Runs `claude -p /usage` (free, no API call). Resolves to the usage text, or null on any failure. */
    _runUsageCli(cancellable = null) {
        const binary = this._resolveClaudeBinary();
        if (!binary || cancellable?.is_cancelled())
            return Promise.resolve(null);

        return new Promise(resolve => {
            let proc;
            try {
                // `-p` skips the folder-trust prompt, so never run it inside an arbitrary working directory
                // and ignore project-level settings/MCP: only the user's own config applies.
                const launcher = new Gio.SubprocessLauncher({
                    flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE,
                });
                launcher.set_cwd(GLib.get_home_dir());
                proc = launcher.spawnv([
                    binary, '-p', '/usage', '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
                    '--setting-sources', 'user', '--strict-mcp-config',
                ]);
            } catch {
                resolve(null);
                return;
            }

            const timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, CLI_TIMEOUT_SECONDS, () => {
                try {
                    proc.force_exit();
                } catch {
                    // Ignore exit race
                }
                return GLib.SOURCE_REMOVE;
            });

            proc.communicate_utf8_async(null, cancellable, (p, res) => {
                GLib.source_remove(timeoutId);
                try {
                    const [, stdout] = p.communicate_utf8_finish(res);
                    resolve(claudeAssistantTextFromStreamJson(stdout));
                } catch {
                    resolve(null);
                }
            });
        });
    }

    /** Prefers the local `claude` CLI (no API call, no token handling); falls back to the OAuth API. */
    async fetchUsage(cancellable = null) {
        const payload = claudeUsagePayloadFromText(await this._runUsageCli(cancellable));
        if (payload) {
            const root = await readCredentials(this._credentialsPath);
            const oauth = root?.claudeAiOauth;
            return parseClaudeUsage(payload, {
                subscriptionType: oauth?.subscriptionType ?? null,
                rateLimitTier: oauth?.rateLimitTier ?? null,
            });
        }
        return this._fetchUsageViaApi(cancellable);
    }

    async _fetchUsageViaApi(cancellable = null) {
        if (this._rateLimitedUntil > Date.now())
            throw this._rateLimitedError();
        const {token, tierInfo} = await this._resolveAuth();
        const payload = await this._request('GET', USAGE_URL, {token, cancellable});
        return parseClaudeUsage(payload, tierInfo);
    }

    destroy() {
        this._session.abort();
    }
}
