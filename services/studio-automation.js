/**
 * Automation Studio : règles Nova status → OKMEL + exclusion après retour.
 * Cron recommandé : 3×/jour (ex. 8h, 13h, 18h Paris).
 */

const { Client } = require('pg');
const microsoftPlanner = require('./microsoft-planner');

/** Catégorie Planner utilisée comme étiquette « exclus de l’auto ». */
const EXCLUSION_CATEGORY = 'category24';
const EXCLUSION_LABEL = 'EXCLUE AUTO';

const ENSURE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS studio_okmel_rules (
    id SERIAL PRIMARY KEY,
    nova_status VARCHAR(64) NOT NULL UNIQUE,
    enabled BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS studio_okmel_seen (
    task_id VARCHAR(128) PRIMARY KEY,
    title TEXT,
    moved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    source VARCHAR(32) DEFAULT 'manual'
);
CREATE TABLE IF NOT EXISTS studio_automation_excluded (
    task_id VARCHAR(128) PRIMARY KEY,
    title TEXT,
    reason VARCHAR(64) DEFAULT 'retour_okmel',
    excluded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS studio_automation_runs (
    id BIGSERIAL PRIMARY KEY,
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at TIMESTAMPTZ,
    moved INT DEFAULT 0,
    skipped INT DEFAULT 0,
    excluded_new INT DEFAULT 0,
    errors JSONB DEFAULT '[]',
    details JSONB DEFAULT '{}'
);
`;

const DEFAULT_RULES = [
    { nova_status: 'Live', enabled: true },
    { nova_status: 'Programmé', enabled: false },
    { nova_status: 'Programmable', enabled: false },
    { nova_status: 'En préparation', enabled: false }
];

class StudioAutomation {
    constructor(databaseUrl) {
        this.databaseUrl = databaseUrl;
    }

    async withClient(fn) {
        if (!this.databaseUrl) {
            const err = new Error('DATABASE_URL manquante');
            err.code = 'NO_DB';
            throw err;
        }
        const client = new Client({
            connectionString: this.databaseUrl,
            ssl: { rejectUnauthorized: false }
        });
        await client.connect();
        try {
            await this._ensureSchema(client);
            return await fn(client);
        } finally {
            try { await client.end(); } catch (_) { /* ignore */ }
        }
    }

    async _ensureSchema(client) {
        for (const stmt of ENSURE_SCHEMA_SQL.split(';').map(s => s.trim()).filter(Boolean)) {
            try {
                await client.query(stmt);
            } catch (e) {
                if (!/already exists|duplicate/i.test(e.message)) {
                    console.warn('[StudioAutomation] schema:', e.message);
                }
            }
        }
        for (const rule of DEFAULT_RULES) {
            await client.query(
                `INSERT INTO studio_okmel_rules (nova_status, enabled)
                 VALUES ($1, $2)
                 ON CONFLICT (nova_status) DO NOTHING`,
                [rule.nova_status, rule.enabled]
            );
        }
    }

    async listRules() {
        return this.withClient(async (client) => {
            const { rows } = await client.query(
                `SELECT id, nova_status, enabled, updated_at
                 FROM studio_okmel_rules ORDER BY id`
            );
            return rows;
        });
    }

    async updateRule(novaStatus, enabled) {
        return this.withClient(async (client) => {
            const { rows } = await client.query(
                `UPDATE studio_okmel_rules
                 SET enabled = $2, updated_at = NOW()
                 WHERE nova_status = $1
                 RETURNING id, nova_status, enabled, updated_at`,
                [novaStatus, Boolean(enabled)]
            );
            if (!rows[0]) {
                const err = new Error('Règle introuvable');
                err.code = 'NOT_FOUND';
                throw err;
            }
            return rows[0];
        });
    }

    async markSeen(taskId, title, source = 'manual') {
        return this.withClient(async (client) => {
            await client.query(
                `INSERT INTO studio_okmel_seen (task_id, title, moved_at, source)
                 VALUES ($1, $2, NOW(), $3)
                 ON CONFLICT (task_id) DO UPDATE SET
                    title = EXCLUDED.title,
                    moved_at = NOW(),
                    source = EXCLUDED.source`,
                [taskId, title || null, source]
            );
        });
    }

    async markExcluded(taskId, title, reason = 'retour_okmel') {
        return this.withClient(async (client) => {
            await client.query(
                `INSERT INTO studio_automation_excluded (task_id, title, reason, excluded_at)
                 VALUES ($1, $2, $3, NOW())
                 ON CONFLICT (task_id) DO UPDATE SET
                    title = EXCLUDED.title,
                    reason = EXCLUDED.reason,
                    excluded_at = NOW()`,
                [taskId, title || null, reason]
            );
        });
    }

    async getExcludedIds() {
        return this.withClient(async (client) => {
            const { rows } = await client.query('SELECT task_id FROM studio_automation_excluded');
            return new Set(rows.map(r => r.task_id));
        });
    }

    async getSeenIds() {
        return this.withClient(async (client) => {
            const { rows } = await client.query('SELECT task_id FROM studio_okmel_seen');
            return new Set(rows.map(r => r.task_id));
        });
    }

    async listExcluded() {
        return this.withClient(async (client) => {
            const { rows } = await client.query(
                `SELECT task_id, title, reason, excluded_at
                 FROM studio_automation_excluded ORDER BY excluded_at DESC`
            );
            return rows;
        });
    }

    /**
     * Détecte les tickets déjà passés OKMEL qui sont revenus ailleurs → exclusion.
     */
    async detectReturns(boardColumns) {
        const seen = await this.getSeenIds();
        const excluded = await this.getExcludedIds();
        const newly = [];

        for (const col of boardColumns || []) {
            const isOkmel = col.key === 'okmel' || /okmel/i.test(col.name || '');
            if (isOkmel) continue;
            for (const task of col.tasks || []) {
                if (!seen.has(task.id) || excluded.has(task.id)) continue;
                newly.push(task);
            }
        }

        for (const task of newly) {
            await this.markExcluded(task.id, task.title, 'retour_okmel');
            try {
                await microsoftPlanner.applyTaskCategory(task.id, EXCLUSION_CATEGORY, true);
            } catch (e) {
                console.warn('[StudioAutomation] label exclusion:', e.message);
            }
        }

        return newly;
    }

    /**
     * Exécute les règles actives : Nova status → OKMEL (sauf exclus).
     * @param {Array} enrichedTasks tâches avec novaStatus, bucketKey, etag
     */
    async runAutomation(enrichedTasks) {
        const started = new Date();
        const rules = await this.listRules();
        const enabledStatuses = new Set(
            rules.filter(r => r.enabled).map(r => r.nova_status)
        );
        const excluded = await this.getExcludedIds();

        let moved = 0;
        let skipped = 0;
        const errors = [];
        const movedIds = [];

        for (const task of enrichedTasks || []) {
            if (task.bucketKey === 'okmel') {
                skipped += 1;
                continue;
            }
            if (excluded.has(task.id)) {
                skipped += 1;
                continue;
            }
            // Étiquette Planner déjà posée
            if (task.appliedCategories && task.appliedCategories[EXCLUSION_CATEGORY]) {
                skipped += 1;
                continue;
            }
            const status = task.novaStatus || 'inconnu';
            if (!enabledStatuses.has(status)) {
                skipped += 1;
                continue;
            }

            try {
                const result = await microsoftPlanner.moveTaskToOkmel(task.id, task.etag || null);
                await this.markSeen(task.id, task.title || result.title, 'auto');
                moved += 1;
                movedIds.push(task.id);
                // Pause légère pour éviter throttling Graph
                await new Promise(r => setTimeout(r, 200));
            } catch (e) {
                errors.push({ taskId: task.id, error: e.message });
            }
        }

        await this.withClient(async (client) => {
            await client.query(
                `INSERT INTO studio_automation_runs
                    (started_at, finished_at, moved, skipped, excluded_new, errors, details)
                 VALUES ($1, NOW(), $2, $3, $4, $5, $6)`,
                [
                    started,
                    moved,
                    skipped,
                    0,
                    JSON.stringify(errors),
                    JSON.stringify({ movedIds, enabledStatuses: [...enabledStatuses] })
                ]
            );
        });

        return { moved, skipped, errors, movedIds };
    }
}

module.exports = {
    StudioAutomation,
    EXCLUSION_CATEGORY,
    EXCLUSION_LABEL,
    DEFAULT_RULES
};
