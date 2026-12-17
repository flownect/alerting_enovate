/**
 * Microsoft Planner via Graph API (client credentials).
 * Env: MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET, MS_PLANNER_PLAN_ID
 * Optionnel: MS_PLANNER_ASSIGNEES JSON {"userId":"Nom"}
 */

const fs = require('fs');
const path = require('path');
const fetch = require('node-fetch');

const GRAPH_BASE = 'https://graph.microsoft.com/v1.0';

let cachedToken = null;
let tokenExpiresAt = 0;
let assigneeMapCache = null;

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

async function graphPatch(apiPath, body, etag) {
    const token = await getAccessToken();
    const headers = {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Prefer: 'return=representation'
    };
    if (etag) headers['If-Match'] = etag;

    const response = await fetch(`${GRAPH_BASE}${apiPath}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify(body)
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
        const message =
            data.error?.message ||
            data.error_description ||
            `Graph PATCH ${apiPath} → ${response.status}`;
        const err = new Error(message);
        err.code = response.status === 401 || response.status === 403
            ? 'MS_GRAPH_FORBIDDEN'
            : (response.status === 412 ? 'MS_ETAG_MISMATCH' : 'MS_GRAPH_ERROR');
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

function assigneesFilePath() {
    return path.join(__dirname, '..', 'config', 'studio-assignees.json');
}

function loadAssigneeMap() {
    if (assigneeMapCache) return assigneeMapCache;
    const map = {};

    try {
        const filePath = assigneesFilePath();
        if (fs.existsSync(filePath)) {
            const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
            for (const [k, v] of Object.entries(raw)) {
                if (k.startsWith('_')) continue;
                if (v && String(v).trim()) map[k] = String(v).trim();
            }
        }
    } catch (_) { /* ignore */ }

    try {
        const envJson = process.env.MS_PLANNER_ASSIGNEES;
        if (envJson) {
            const parsed = JSON.parse(envJson);
            for (const [k, v] of Object.entries(parsed)) {
                if (v && String(v).trim()) map[k] = String(v).trim();
            }
        }
    } catch (_) { /* ignore */ }

    assigneeMapCache = map;
    return map;
}

/** Fusionne une map (ex. BDD) dans le cache mémoire — prioritaire. */
function mergeAssigneeMap(dbMap = {}) {
    const base = { ...loadAssigneeMap() };
    for (const [k, v] of Object.entries(dbMap || {})) {
        if (v && String(v).trim()) base[k] = String(v).trim();
    }
    assigneeMapCache = base;
    return base;
}

function shortAssigneeId(userId) {
    if (!userId) return '';
    return userId.length > 12 ? `${userId.slice(0, 8)}…` : userId;
}

function isMappedAssignee(userId) {
    if (!userId || userId === '_unassigned') return true;
    return Boolean(loadAssigneeMap()[userId]);
}

function resolveAssigneeName(userId) {
    if (!userId || userId === '_unassigned') return 'Non attribué';
    const map = loadAssigneeMap();
    if (map[userId]) return map[userId];
    // Pas de GUID tronqué : on force un libellé actionnable
    return 'À nommer';
}

/** Persiste un mapping userId → nom dans config/studio-assignees.json */
function saveAssigneeName(userId, displayName) {
    if (!userId || userId.startsWith('_')) {
        const err = new Error('userId invalide');
        err.code = 'INVALID_ASSIGNEE';
        throw err;
    }
    const name = String(displayName || '').trim();
    if (!name) {
        const err = new Error('Nom requis');
        err.code = 'INVALID_ASSIGNEE';
        throw err;
    }

    let raw = {};
    const filePath = assigneesFilePath();
    try {
        if (fs.existsSync(filePath)) {
            raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        }
    } catch (_) {
        raw = {};
    }
    raw[userId] = name;
    if (!raw._comment) {
        raw._comment = 'Mappe les userId Graph Planner → nom affiché. Remplir les noms.';
    }
    fs.writeFileSync(filePath, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
    assigneeMapCache = null;
    return { id: userId, name };
}

/** Extrait le contact demandé dans le titre : "(Meg)", "(anto/meg)" */
function extractRequester(title) {
    const m = String(title || '').match(/\(([^)]+)\)\s*(?:x\d+)?\s*$/i);
    return m ? m[1].trim() : null;
}

/** [PUSH] | [ID] (digits) | other */
function classifyTaskKind(title) {
    const t = String(title || '');
    if (/\[PUSH\]/i.test(t)) return 'push';
    if (/\[\d{4,}\]/.test(t) || /^\s*\d{4,}\b/.test(t.trim())) return 'id';
    return 'other';
}

function extractNovaId(title) {
    if (!title) return null;
    const bracket = String(title).match(/\[(\d{4,})\]/);
    if (bracket) return bracket[1];
    const m = String(title).trim().match(/^\[?(\d{4,})\]?(?:\s*[-_–—:.]|\s+)/);
    if (m) return m[1];
    const only = String(title).trim().match(/^(\d{4,})$/);
    return only ? only[1] : null;
}

/** Normalise un nom de bucket Planner → clé dashboard ou null. */
function normalizeBucketKey(name) {
    const n = String(name || '')
        .toUpperCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim();
    if (!n) return null;
    // Archives / terminés : hors colonnes Studio actives
    if (n.includes('ARCHIVE') || n.includes('TERMINE') || n.includes('STAND-BY') || n.includes('STAND BY')) {
        return null;
    }
    if (n.includes('MODIFICATION')) return 'modifications';
    if (n.includes('EN COURS')) return 'en_cours';
    if (n.includes('ATTENTE') && n.includes('VALID')) return 'attente';
    // Uniquement la vraie colonne DEMANDES (pas « DEMANDES ARCHIVEES »)
    if (n === 'DEMANDES' || (n.startsWith('DEMANDE') && !n.includes('ATTENTE'))) return 'demandes';
    if (n.includes('OKMEL')) return 'okmel';
    return null;
}

/**
 * J0 / J1 / J2 selon dueDate (calendrier Paris).
 * null si pas de due ou hors J0–J2.
 */
function computeJBucket(dueDateTime, now = new Date()) {
    if (!dueDateTime) return null;
    const due = new Date(dueDateTime);
    if (Number.isNaN(due.getTime())) return null;

    const fmt = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Europe/Paris',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    });
    const todayStr = fmt.format(now);
    const dueStr = fmt.format(due);
    const today = new Date(`${todayStr}T12:00:00Z`);
    const dueDay = new Date(`${dueStr}T12:00:00Z`);
    const diffDays = Math.round((dueDay - today) / 86400000);

    if (diffDays === 0) return 'J0';
    if (diffDays === 1) return 'J1';
    if (diffDays === 2) return 'J2';
    if (diffDays < 0) return `J${diffDays}`; // overdue e.g. J-1
    return `J${diffDays}`;
}

function enrichTask(task, bucketName) {
    const assigneeIds = Object.keys(task.assignments || {});
    const kind = classifyTaskKind(task.title);
    const jBucket = computeJBucket(task.dueDateTime);
    const bucketKey = normalizeBucketKey(bucketName);

    return {
        id: task.id,
        title: task.title || '',
        bucketId: task.bucketId,
        bucketName: bucketName || null,
        bucketKey,
        percentComplete: task.percentComplete,
        createdDateTime: task.createdDateTime,
        dueDateTime: task.dueDateTime || null,
        startDateTime: task.startDateTime || null,
        etag: task['@odata.etag'] || null,
        assigneeIds,
        assignees: assigneeIds.length
            ? assigneeIds.map(id => ({
                id,
                name: resolveAssigneeName(id),
                mapped: isMappedAssignee(id)
            }))
            : [{ id: '_unassigned', name: 'Non attribué', mapped: true }],
        kind,
        jBucket,
        requester: extractRequester(task.title),
        novaId: extractNovaId(task.title),
        appliedCategories: task.appliedCategories || {}
    };
}

async function listBuckets(planId = getConfig().planId) {
    assertConfigured();
    return graphGetAll(`/planner/plans/${encodeURIComponent(planId)}/buckets`);
}

async function listTasks(planId = getConfig().planId) {
    assertConfigured();
    return graphGetAll(`/planner/plans/${encodeURIComponent(planId)}/tasks`);
}

async function getTask(taskId) {
    assertConfigured();
    return graphGet(`/planner/tasks/${encodeURIComponent(taskId)}`);
}

/**
 * Board : buckets triés + tasks enrichies (assignees, kind, J0–J2).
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
            key: normalizeBucketKey(bucket.name),
            tasks: []
        });
    }

    const orphan = {
        id: '_unassigned',
        name: '(Sans colonne)',
        orderHint: '~',
        key: null,
        tasks: []
    };

    for (const task of tasks) {
        const col = byBucket.get(task.bucketId);
        const bucketName = col ? col.name : orphan.name;
        const entry = enrichTask(task, bucketName);
        if (col) col.tasks.push(entry);
        else orphan.tasks.push(entry);
    }

    const columns = [...byBucket.values()];
    if (orphan.tasks.length) columns.push(orphan);

    return {
        planId: id,
        columns,
        buckets: sortedBuckets.map(b => ({
            id: b.id,
            name: b.name,
            key: normalizeBucketKey(b.name),
            orderHint: b.orderHint
        }))
    };
}

async function findBucketByKey(key, planId) {
    const buckets = await listBuckets(planId);
    const target = String(key || '').toLowerCase();
    return buckets.find(b => normalizeBucketKey(b.name) === target) || null;
}

/**
 * Déplace une tâche vers le bucket OKMEL (nécessite Tasks.ReadWrite.All).
 */
async function moveTaskToOkmel(taskId, etag) {
    assertConfigured();
    const okmel = await findBucketByKey('okmel');
    if (!okmel) {
        const err = new Error('Bucket OKMEL introuvable dans le plan Planner');
        err.code = 'OKMEL_BUCKET_MISSING';
        throw err;
    }

    let matchEtag = etag;
    if (!matchEtag) {
        const current = await getTask(taskId);
        matchEtag = current['@odata.etag'];
    }

    const updated = await graphPatch(
        `/planner/tasks/${encodeURIComponent(taskId)}`,
        { bucketId: okmel.id },
        matchEtag
    );

    return {
        taskId,
        bucketId: okmel.id,
        bucketName: okmel.name,
        etag: updated['@odata.etag'] || null,
        title: updated.title || null
    };
}

/**
 * Applique / retire une catégorie (étiquette) Planner sur une tâche.
 */
async function applyTaskCategory(taskId, categoryKey, enabled = true, etag = null) {
    assertConfigured();
    // Toujours recharger pour fusionner les catégories existantes + etag frais
    const current = await getTask(taskId);
    const matchEtag = current['@odata.etag'];
    const cats = { ...(current.appliedCategories || {}) };
    if (enabled) cats[categoryKey] = true;
    else delete cats[categoryKey];

    const updated = await graphPatch(
        `/planner/tasks/${encodeURIComponent(taskId)}`,
        { appliedCategories: cats },
        matchEtag
    );
    return {
        taskId,
        etag: updated['@odata.etag'] || null,
        appliedCategories: updated.appliedCategories || cats
    };
}

/** Nomme category24 = EXCLUE AUTO sur le plan (best-effort). */
async function ensureExclusionCategoryLabel(label = 'EXCLUE AUTO', categoryKey = 'category24') {
    assertConfigured();
    const cfg = getConfig();
    try {
        const details = await graphGet(
            `/planner/plans/${encodeURIComponent(cfg.planId)}/details`
        );
        const desc = { ...(details.categoryDescriptions || {}) };
        if (desc[categoryKey] === label) return { updated: false };
        desc[categoryKey] = label;
        await graphPatch(
            `/planner/plans/${encodeURIComponent(cfg.planId)}/details`,
            { categoryDescriptions: desc },
            details['@odata.etag']
        );
        return { updated: true };
    } catch (e) {
        return { updated: false, error: e.message };
    }
}

function isConfigured() {
    return getConfig().missing.length === 0;
}

function clearCaches() {
    cachedToken = null;
    tokenExpiresAt = 0;
    assigneeMapCache = null;
}

module.exports = {
    getConfig,
    isConfigured,
    getAccessToken,
    listBuckets,
    listTasks,
    getTask,
    getBoard,
    findBucketByKey,
    moveTaskToOkmel,
    applyTaskCategory,
    ensureExclusionCategoryLabel,
    classifyTaskKind,
    computeJBucket,
    normalizeBucketKey,
    extractNovaId,
    extractRequester,
    resolveAssigneeName,
    isMappedAssignee,
    loadAssigneeMap,
    mergeAssigneeMap,
    shortAssigneeId,
    saveAssigneeName,
    clearCaches
};
