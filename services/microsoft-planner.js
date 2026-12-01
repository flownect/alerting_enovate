/**
 * Microsoft Planner via Graph API (client credentials).
 * Env: MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET, MS_PLANNER_PLAN_ID
 */

const fetch = require('node-fetch');

const GRAPH_BASE = 'https://graph.microsoft.com/v1.0';

let cachedToken = null;
let tokenExpiresAt = 0;

function getConfig() {
    const tenantId = process.env.MS_TENANT_ID;
    const clientId = process.env.MS_CLIENT_ID;
    const clientSecret = process.env.MS_CLIENT_SECRET;
    const planId = process.env.MS_PLANNER_PLAN_ID;

    const missing = [];
    if (!tenantId) missing.push('MS_TENANT_ID');
    if (!clientId) missing.push('MS_CLIENT_ID');
    if (!clientSecret) missing.push('MS_CLIENT_SECRET');
    if (!planId) missing.push('MS_PLANNER_PLAN_ID');

    return { tenantId, clientId, clientSecret, planId, missing };
}

function assertConfigured() {
    const cfg = getConfig();
    if (cfg.missing.length) {
        const err = new Error(
            `Configuration Microsoft manquante: ${cfg.missing.join(', ')}. ` +
            'Renseigne-les dans .env (App registration Entra ID).'
        );
        err.code = 'MS_CONFIG_MISSING';
        err.missing = cfg.missing;
        throw err;
    }
    return cfg;
}

async function getAccessToken() {
    const cfg = assertConfigured();
    const now = Date.now();
    if (cachedToken && now < tokenExpiresAt - 60_000) {
        return cachedToken;
    }

    const url = `https://login.microsoftonline.com/${cfg.tenantId}/oauth2/v2.0/token`;
    const body = new URLSearchParams({
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        scope: 'https://graph.microsoft.com/.default',
        grant_type: 'client_credentials'
    });

    const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
        const err = new Error(
            data.error_description || data.error || `Auth Microsoft échouée (${response.status})`
        );
        err.code = 'MS_AUTH_FAILED';
        err.status = response.status;
        throw err;
    }

    cachedToken = data.access_token;
    tokenExpiresAt = now + (Number(data.expires_in) || 3600) * 1000;
    return cachedToken;
}

async function graphGet(path) {
    const token = await getAccessToken();
    const response = await fetch(`${GRAPH_BASE}${path}`, {
        headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json'
        }
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
        const message =
            data.error?.message ||
            data.error_description ||
            `Graph ${path} → ${response.status}`;
        const err = new Error(message);
        err.code = response.status === 401 || response.status === 403
            ? 'MS_GRAPH_FORBIDDEN'
            : 'MS_GRAPH_ERROR';
        err.status = response.status;
        throw err;
    }

    return data;
}

/** Suit @odata.nextLink si pagination. */
async function graphGetAll(path) {
    const items = [];
    let next = path;
    while (next) {
        const data = next.startsWith('http')
            ? await (async () => {
                const token = await getAccessToken();
                const response = await fetch(next, {
                    headers: {
                        Authorization: `Bearer ${token}`,
                        Accept: 'application/json'
                    }
                });
                const json = await response.json().catch(() => ({}));
                if (!response.ok) {
                    const err = new Error(json.error?.message || `Graph pagination → ${response.status}`);
                    err.code = 'MS_GRAPH_ERROR';
                    err.status = response.status;
                    throw err;
                }
                return json;
            })()
            : await graphGet(next);

        items.push(...(data.value || []));
        next = data['@odata.nextLink'] || null;
    }
    return items;
}

async function listBuckets(planId = getConfig().planId) {
    assertConfigured();
    return graphGetAll(`/planner/plans/${encodeURIComponent(planId)}/buckets`);
}

async function listTasks(planId = getConfig().planId) {
    assertConfigured();
    return graphGetAll(`/planner/plans/${encodeURIComponent(planId)}/tasks`);
}

/**
 * Board : buckets triés + tasks groupées.
 * @returns {{ planId: string, columns: Array<{ id: string, name: string, orderHint: string, tasks: Array }> }}
 */
async function getBoard(planId) {
    const cfg = assertConfigured();
    const id = planId || cfg.planId;

    const [buckets, tasks] = await Promise.all([
        listBuckets(id),
        listTasks(id)
    ]);

    const sortedBuckets = [...buckets].sort((a, b) =>
        String(a.orderHint || '').localeCompare(String(b.orderHint || ''))
    );

    const byBucket = new Map();
    for (const bucket of sortedBuckets) {
        byBucket.set(bucket.id, {
            id: bucket.id,
            name: bucket.name || 'Sans nom',
            orderHint: bucket.orderHint || '',
            tasks: []
        });
    }

    // Bucket inconnu (orphan)
    const orphan = {
        id: '_unassigned',
        name: '(Sans colonne)',
        orderHint: '~',
        tasks: []
    };

    for (const task of tasks) {
        const entry = {
            id: task.id,
            title: task.title || '',
            bucketId: task.bucketId,
            percentComplete: task.percentComplete,
            createdDateTime: task.createdDateTime,
            dueDateTime: task.dueDateTime,
            etag: task['@odata.etag'] || null
        };
        const col = byBucket.get(task.bucketId);
        if (col) col.tasks.push(entry);
        else orphan.tasks.push(entry);
    }

    const columns = [...byBucket.values()];
    if (orphan.tasks.length) columns.push(orphan);

    return { planId: id, columns };
}

function isConfigured() {
    return getConfig().missing.length === 0;
}

module.exports = {
    getConfig,
    isConfigured,
    getAccessToken,
    listBuckets,
    listTasks,
    getBoard
};
