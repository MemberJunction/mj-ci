/**
 * Turbo remote-cache preflight — makes a misconfigured cache LOUD instead of slow.
 * Supports both canonical TURBO_* env names and BizApps BIZAPPS_TURBO_* fallbacks.
 */
import { readFileSync, appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Does turbo.json ask for signed artifacts? If not, the signature key is optional. */
export function signatureRequired(turboJsonPath = resolve(process.cwd(), 'turbo.json')) {
    try {
        return JSON.parse(readFileSync(turboJsonPath, 'utf8')).remoteCache?.signature === true;
    } catch {
        return false;
    }
}

/**
 * Classify the environment. Pure — takes the env, returns a verdict, touches nothing.
 *
 * @param {Record<string, string | undefined>} env
 * @param {boolean} needsSignature
 * @returns {{ ok: boolean, state: 'inactive' | 'active' | 'misconfigured', summary: string, detail?: string }}
 */
export function evaluate(env, needsSignature) {
    const turboToken = (env.TURBO_TOKEN ?? '').trim();
    const bizappsToken = (env.BIZAPPS_TURBO_TOKEN ?? '').trim();
    const token = turboToken || bizappsToken;
    const team = (env.TURBO_TEAM ?? '').trim() || (env.BIZAPPS_TURBO_TEAM ?? '').trim();
    const key = (env.TURBO_REMOTE_CACHE_SIGNATURE_KEY ?? '').trim() || (env.BIZAPPS_TURBO_SIGNATURE_KEY ?? '').trim();
    const eventName = (env.GITHUB_EVENT_NAME ?? '').trim();

    if ((turboToken || bizappsToken) && (eventName === 'pull_request' || eventName === 'pull_request_target')) {
        return {
            ok: false,
            state: 'misconfigured',
            summary: `Turbo remote cache: SECURITY VIOLATION — write token is non-empty on ${eventName}.`,
            detail:
                'Remote-cache write credentials (TURBO_TOKEN / BIZAPPS_TURBO_TOKEN) must NEVER be exposed ' +
                'to pull_request or pull_request_target runs. Gate them with exact single-clause PR guards.',
        };
    }

    if (!token) {
        return {
            ok: true,
            state: 'inactive',
            summary: 'Turbo remote cache: INACTIVE (no TURBO_TOKEN) — local cache only.',
            detail: 'Expected on pull requests, which never receive remote-cache write credentials.',
        };
    }

    if (!team) {
        return {
            ok: false,
            state: 'misconfigured',
            summary: 'Turbo remote cache: MISCONFIGURED — TURBO_TOKEN is set but TURBO_TEAM is empty.',
            detail:
                'Turbo cannot resolve a cache scope without the team slug. Set BIZAPPS_TURBO_TEAM / TURBO_TEAM ' +
                'as a repository/environment variable, or unset the token to disable remote caching.',
        };
    }

    if (needsSignature && !key) {
        return {
            ok: false,
            state: 'misconfigured',
            summary: 'Turbo remote cache: MISCONFIGURED — signing is enabled but signature key is empty.',
            detail:
                'turbo.json sets remoteCache.signature, so turbo signs every uploaded artifact. Without the ' +
                'key (BIZAPPS_TURBO_SIGNATURE_KEY / TURBO_REMOTE_CACHE_SIGNATURE_KEY), turbo silently skips uploads.',
        };
    }

    return {
        ok: true,
        state: 'active',
        summary: `Turbo remote cache: ACTIVE (team ${team})${needsSignature ? ' with artifact signing' : ''}.`,
    };
}

function report(verdict) {
    const level = verdict.ok ? 'notice' : 'error';
    console.log(`::${level}::${verdict.summary}`);
    if (verdict.detail) console.log(verdict.detail);

    if (process.env.GITHUB_STEP_SUMMARY) {
        const icon = verdict.state === 'active' ? '✅' : verdict.state === 'inactive' ? 'ℹ️' : '❌';
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${icon} ${verdict.summary}\n`);
    }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    const verdict = evaluate(process.env, signatureRequired());
    report(verdict);
    process.exit(verdict.ok ? 0 : 1);
}
