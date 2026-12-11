/**
 * Dashboard Studio Planner — agrégats par personne / kind / colonne / J0–J2 + persistance.
 */

const { Client } = require('pg');

const FOCUS_COLUMNS = ['demandes', 'attente', 'en_cours', 'modifications'];
/** Colonnes comptées pour charge / ID / PUSH / Autres (Attente exclue). */
const WORKLOAD_COLUMNS = ['demandes', 'en_cours', 'modifications'];
const KINDS = ['id', 'push', 'other'];
const J_FOCUS = ['J0', 'J1', 'J2'];

const COLUMN_LABELS = {
    demandes: 'Demandes',
    attente: 'Attente validation',
    en_cours: 'En cours',
    modifications: 'Modifications demandées'
};

const KIND_LABELS = {
    id: 'Ticket Nova',
    push: 'Push',
    other: 'Autres'
};

const ENSURE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS studio_task_snapshots (
    task_id VARCHAR(128) PRIMARY KEY,
    title TEXT,
    bucket_id VARCHAR(128),
    bucket_name VARCHAR(255),
    bucket_key VARCHAR(64),
    kind VARCHAR(16),
    j_bucket VARCHAR(16),
    due_date_time TIMESTAMPTZ,
    assignee_ids TEXT[],
    assignee_names TEXT[],
    nova_id VARCHAR(64),
    percent_complete INT,
    etag TEXT,
    snapshot_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    bucket_entered_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE studio_task_snapshots ADD COLUMN IF NOT EXISTS bucket_entered_at TIMESTAMPTZ;
UPDATE studio_task_snapshots
    SET bucket_entered_at = COALESCE(bucket_entered_at, first_seen_at, snapshot_at)
    WHERE bucket_entered_at IS NULL;
CREATE TABLE IF NOT EXISTS studio_metrics_history (
    id BIGSERIAL PRIMARY KEY,
    snapshot_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    scope VARCHAR(16) NOT NULL,
    person_key VARCHAR(128),
    person_name VARCHAR(255),
    column_key VARCHAR(64) NOT NULL,
    kind VARCHAR(16) NOT NULL,
    total INT NOT NULL DEFAULT 0,
    j0 INT NOT NULL DEFAULT 0,
    j1 INT NOT NULL DEFAULT 0,
    j2 INT NOT NULL DEFAULT 0,
    overdue INT NOT NULL DEFAULT 0,
    payload JSONB DEFAULT '{}'
);
ALTER TABLE studio_metrics_history ADD COLUMN IF NOT EXISTS overdue INT NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS studio_assignees (
    user_id VARCHAR(128) PRIMARY KEY,
    display_name VARCHAR(255) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_studio_tasks_bucket ON studio_task_snapshots(bucket_key);
CREATE INDEX IF NOT EXISTS idx_studio_tasks_kind ON studio_task_snapshots(kind);
CREATE INDEX IF NOT EXISTS idx_studio_tasks_snapshot ON studio_task_snapshots(snapshot_at DESC);
CREATE INDEX IF NOT EXISTS idx_studio_metrics_at ON studio_metrics_history(snapshot_at DESC);
CREATE INDEX IF NOT EXISTS idx_studio_metrics_person ON studio_metrics_history(person_key, snapshot_at DESC);
`;

function emptyKindCounts() {
    return { id: 0, push: 0, other: 0, total: 0 };
}

function emptyColumnBlock() {
    return {
        total: emptyKindCounts(),
        j0: emptyKindCounts(),
        j1: emptyKindCounts(),
        j2: emptyKindCounts(),
        overdue: emptyKindCounts()
    };
}

function emptyPersonMetrics() {
    const cols = {};
    for (const c of FOCUS_COLUMNS) cols[c] = emptyColumnBlock();
    return cols;
}

function bump(block, kind, jBucket) {
    const k = KINDS.includes(kind) ? kind : 'other';
    block.total[k] += 1;
    block.total.total += 1;
    if (jBucket === 'J0' || jBucket === 'J1' || jBucket === 'J2') {
        const jKey = jBucket.toLowerCase();
        block[jKey][k] += 1;
        block[jKey].total += 1;
    } else if (jBucket && /^J-\d+$/.test(jBucket)) {
        // Échéance dépassée (J-1, J-2, …)
        block.overdue[k] += 1;
        block.overdue.total += 1;
    }
}

/**
 * Construit le dashboard à partir d'un board enrichi.
 */
function buildDashboard(board) {
    const global = emptyPersonMetrics();
    const peopleMap = new Map(); // personKey → { id, name, columns, tasks }

    const focusTasks = [];

    for (const col of board.columns || []) {
        for (const task of col.tasks || []) {
            const bucketKey = task.bucketKey || null;
            if (!FOCUS_COLUMNS.includes(bucketKey)) continue;

            focusTasks.push(task);

            bump(global[bucketKey], task.kind, task.jBucket);

            const assignees = (task.assignees && task.assignees.length)
                ? task.assignees
                : [{ id: '_unassigned', name: 'Non attribué', mapped: true }];

            for (const a of assignees) {
                const key = a.id || '_unassigned';
                if (!peopleMap.has(key)) {
                    peopleMap.set(key, {
                        id: key,
                        name: a.name || 'À nommer',
                        mapped: a.mapped !== false && a.name !== 'À nommer',
                        columns: emptyPersonMetrics(),
                        tasks: []
                    });
                }
                const person = peopleMap.get(key);
                if (a.name && a.name !== 'À nommer') {
                    person.name = a.name;
                    person.mapped = true;
                }
                bump(person.columns[bucketKey], task.kind, task.jBucket);
                person.tasks.push(task);
            }
        }
    }

    const people = [...peopleMap.values()]
        .map(p => {
            let workload = 0;
            let idWorkload = 0;
            let pushWorkload = 0;
            let otherWorkload = 0;
            for (const col of WORKLOAD_COLUMNS) {
                workload += p.columns[col]?.total?.total || 0;
                idWorkload += p.columns[col]?.total?.id || 0;
                pushWorkload += p.columns[col]?.total?.push || 0;
                otherWorkload += p.columns[col]?.total?.other || 0;
            }
            return { ...p, workload, idWorkload, pushWorkload, otherWorkload };
        })
        .sort((a, b) => b.workload - a.workload || String(a.name).localeCompare(String(b.name), 'fr'));

    const columnTotals = {};
    for (const c of FOCUS_COLUMNS) {
        columnTotals[c] = {
            label: COLUMN_LABELS[c],
            ...global[c]
        };
    }

    return {
        focusColumns: FOCUS_COLUMNS.map(k => ({ key: k, label: COLUMN_LABELS[k] })),
        kinds: KINDS.map(k => ({ key: k, label: KIND_LABELS[k] })),
        global: columnTotals,
        people,
        focusTaskCount: focusTasks.length,
        tasks: focusTasks,
        unmappedAssignees: people.filter(p => !p.mapped && p.id !== '_unassigned').map(p => ({
            id: p.id,
            taskCount: p.workload
        }))
    };
}

class StudioDashboard {
    constructor(databaseUrl) {
        this.databaseUrl = databaseUrl;
        this.client = null;
        this.schemaReady = false;
    }

    async connect() {
        if (!this.databaseUrl) return false;
        this.client = new Client({
            connectionString: this.databaseUrl,
            ssl: { rejectUnauthorized: false }
        });
        await this.client.connect();
        await this.ensureSchema();
        return true;
    }

    async ensureSchema() {
        if (this.schemaReady) return;
        const statements = ENSURE_SCHEMA_SQL
            .split(';')
            .map(s => s.trim())
            .filter(Boolean);
        for (const stmt of statements) {
            try {
                await this.client.query(stmt);
            } catch (err) {
                if (!/already exists|duplicate/i.test(err.message)) {
                    console.warn('[StudioDashboard] schema:', err.message);
                }
            }
        }
        this.schemaReady = true;
    }

    async disconnect() {
        if (this.client) {
            try { await this.client.end(); } catch (_) { /* ignore */ }
            this.client = null;
        }
    }

    /** Charge la map userId → nom depuis la BDD. */
    async loadAssignees() {
        if (!this.databaseUrl) return {};
        return this.withOwnClient(async (client) => {
            const { rows } = await client.query(
                'SELECT user_id, display_name FROM studio_assignees ORDER BY display_name'
            );
            const map = {};
            for (const row of rows) {
                if (row.user_id && row.display_name) map[row.user_id] = row.display_name;
            }
            return map;
        });
    }

    /** Upsert un nom d’assigné (persistant). */
    async saveAssignee(userId, displayName) {
        if (!this.databaseUrl) {
            const err = new Error('DATABASE_URL manquante — impossible de persister le nom');
            err.code = 'NO_DB';
            throw err;
        }
        const id = String(userId || '').trim();
        const name = String(displayName || '').trim();
        if (!id || id.startsWith('_') || !name) {
            const err = new Error('userId et nom requis');
            err.code = 'VALIDATION';
            throw err;
        }

        return this.withOwnClient(async (client) => {
            await client.query(
                `INSERT INTO studio_assignees (user_id, display_name, updated_at)
                 VALUES ($1, $2, NOW())
                 ON CONFLICT (user_id) DO UPDATE SET
                    display_name = EXCLUDED.display_name,
                    updated_at = NOW()`,
                [id, name]
            );
            return { id, name };
        });
    }

    async withOwnClient(fn) {
        let own = false;
        if (!this.client) {
            await this.connect();
            own = true;
        }
        try {
            return await fn(this.client);
        } finally {
            if (own) await this.disconnect();
        }
    }

    /**
     * Upsert état courant des tasks + insert lignes metrics history.
     */
    async persist(board, dashboard) {
        if (!this.databaseUrl) return { stored: false, reason: 'no_db' };

        let ownClient = false;
        if (!this.client) {
            await this.connect();
            ownClient = true;
        }

        const snapshotAt = new Date();
        const allTasks = [];
        for (const col of board.columns || []) {
            for (const task of col.tasks || []) allTasks.push(task);
        }

        try {
            await this.client.query('BEGIN');

            for (const task of allTasks) {
                const enteredFallback = task.createdDateTime
                    ? new Date(task.createdDateTime)
                    : snapshotAt;
                await this.client.query(
                    `INSERT INTO studio_task_snapshots (
                        task_id, title, bucket_id, bucket_name, bucket_key,
                        kind, j_bucket, due_date_time, assignee_ids, assignee_names,
                        nova_id, percent_complete, etag, snapshot_at, bucket_entered_at, updated_at
                    ) VALUES (
                        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$14
                    )
                    ON CONFLICT (task_id) DO UPDATE SET
                        title = EXCLUDED.title,
                        bucket_id = EXCLUDED.bucket_id,
                        bucket_name = EXCLUDED.bucket_name,
                        bucket_key = EXCLUDED.bucket_key,
                        kind = EXCLUDED.kind,
                        j_bucket = EXCLUDED.j_bucket,
                        due_date_time = EXCLUDED.due_date_time,
                        assignee_ids = EXCLUDED.assignee_ids,
                        assignee_names = EXCLUDED.assignee_names,
                        nova_id = EXCLUDED.nova_id,
                        percent_complete = EXCLUDED.percent_complete,
                        etag = EXCLUDED.etag,
                        snapshot_at = EXCLUDED.snapshot_at,
                        bucket_entered_at = CASE
                            WHEN studio_task_snapshots.bucket_id IS DISTINCT FROM EXCLUDED.bucket_id
                              OR studio_task_snapshots.bucket_key IS DISTINCT FROM EXCLUDED.bucket_key
                            THEN EXCLUDED.snapshot_at
                            ELSE COALESCE(studio_task_snapshots.bucket_entered_at, EXCLUDED.bucket_entered_at)
                        END,
                        updated_at = EXCLUDED.updated_at`,
                    [
                        task.id,
                        task.title,
                        task.bucketId || null,
                        task.bucketName || null,
                        task.bucketKey || null,
                        task.kind || null,
                        task.jBucket || null,
                        task.dueDateTime || null,
                        task.assigneeIds || [],
                        (task.assignees || []).map(a => a.name),
                        task.novaId || null,
                        task.percentComplete ?? null,
                        task.etag || null,
                        snapshotAt,
                        enteredFallback
                    ]
                );
            }

            // Enrichit les tasks en mémoire avec le temps d’entrée en colonne
            if (allTasks.length) {
                const { rows: enteredRows } = await this.client.query(
                    `SELECT task_id, bucket_entered_at
                     FROM studio_task_snapshots
                     WHERE task_id = ANY($1::varchar[])`,
                    [allTasks.map(t => t.id)]
                );
                const enteredMap = new Map(
                    enteredRows.map(r => [r.task_id, r.bucket_entered_at])
                );
                for (const task of allTasks) {
                    const at = enteredMap.get(task.id);
                    task.bucketEnteredAt = at
                        ? new Date(at).toISOString()
                        : (task.createdDateTime || null);
                }
            }

            const metricRows = [];

            for (const colKey of FOCUS_COLUMNS) {
                const block = dashboard.global[colKey];
                for (const kind of KINDS) {
                    metricRows.push({
                        scope: 'global',
                        person_key: null,
                        person_name: null,
                        column_key: colKey,
                        kind,
                        total: block.total[kind] || 0,
                        j0: block.j0[kind] || 0,
                        j1: block.j1[kind] || 0,
                        j2: block.j2[kind] || 0,
                        overdue: block.overdue[kind] || 0
                    });
                }
            }

            for (const person of dashboard.people || []) {
                for (const colKey of FOCUS_COLUMNS) {
                    const block = person.columns[colKey];
                    for (const kind of KINDS) {
                        const total = block.total[kind] || 0;
                        const j0 = block.j0[kind] || 0;
                        const j1 = block.j1[kind] || 0;
                        const j2 = block.j2[kind] || 0;
                        const overdue = block.overdue[kind] || 0;
                        if (total === 0 && j0 === 0 && j1 === 0 && j2 === 0 && overdue === 0) continue;
                        metricRows.push({
                            scope: 'person',
                            person_key: person.id,
                            person_name: person.name,
                            column_key: colKey,
                            kind,
                            total,
                            j0,
                            j1,
                            j2,
                            overdue
                        });
                    }
                }
            }

            for (const row of metricRows) {
                await this.client.query(
                    `INSERT INTO studio_metrics_history (
                        snapshot_at, scope, person_key, person_name,
                        column_key, kind, total, j0, j1, j2, overdue
                    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
                    [
                        snapshotAt,
                        row.scope,
                        row.person_key,
                        row.person_name,
                        row.column_key,
                        row.kind,
                        row.total,
                        row.j0,
                        row.j1,
                        row.j2,
                        row.overdue || 0
                    ]
                );
            }

            await this.client.query('COMMIT');
            return {
                stored: true,
                tasks: allTasks.length,
                metrics: metricRows.length,
                snapshotAt: snapshotAt.toISOString()
            };
        } catch (err) {
            try { await this.client.query('ROLLBACK'); } catch (_) { /* ignore */ }
            throw err;
        } finally {
            if (ownClient) await this.disconnect();
        }
    }

    async getLatestMetrics(limit = 200) {
        if (!this.databaseUrl) return [];
        let ownClient = false;
        if (!this.client) {
            await this.connect();
            ownClient = true;
        }
        try {
            const { rows } = await this.client.query(
                `SELECT * FROM studio_metrics_history
                 WHERE snapshot_at = (SELECT MAX(snapshot_at) FROM studio_metrics_history)
                 ORDER BY scope, person_name NULLS FIRST, column_key, kind
                 LIMIT $1`,
                [limit]
            );
            return rows;
        } finally {
            if (ownClient) await this.disconnect();
        }
    }
}

module.exports = {
    StudioDashboard,
    buildDashboard,
    FOCUS_COLUMNS,
    WORKLOAD_COLUMNS,
    KINDS,
    J_FOCUS,
    COLUMN_LABELS,
    KIND_LABELS
};
