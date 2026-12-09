/**
 * Comptes + droits par partie (sans regroupement) :
 *  - trading           → page Trading / dashboard.html
 *  - studio_dashboard  → Tableau de bord Studio
 *  - studio_board      → Board Nova
 *  - admin             → gestion des comptes seulement (ne coche pas le reste)
 *
 * Les comptes système env + seed `admin` ont le full en dur.
 */

const crypto = require('crypto');
const { Client } = require('pg');

const PERMISSION_KEYS = [
    'trading',
    'studio_dashboard',
    'studio_board',
    'admin'
];

const PERMISSION_LABELS = {
    trading: 'Trading (page de base)',
    studio_dashboard: 'Tableau de bord Studio',
    studio_board: 'Board Nova',
    admin: 'Gestion des comptes'
};

const FULL_PERMISSIONS = Object.fromEntries(PERMISSION_KEYS.map(k => [k, true]));

const ENSURE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS app_users (
    id SERIAL PRIMARY KEY,
    username VARCHAR(100) NOT NULL UNIQUE,
    display_name VARCHAR(255),
    password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL,
    permissions JSONB NOT NULL DEFAULT '{}',
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_app_users_username ON app_users(username);
`;

/** Migre d’anciennes clés éventuelles vers le nouveau modèle. */
function migrateLegacyPermissions(input = {}) {
    const raw = { ...(input || {}) };
    if (raw.dashboard && raw.trading == null) raw.trading = raw.dashboard;
    if ((raw.studio_all || raw.studio_idpush) && raw.studio_dashboard == null) {
        raw.studio_dashboard = Boolean(raw.studio_all || raw.studio_idpush);
    }
    return raw;
}

function normalizePermissions(input = {}) {
    const raw = migrateLegacyPermissions(input);
    const out = {};
    for (const key of PERMISSION_KEYS) {
        out[key] = Boolean(raw[key]);
    }
    // admin ne regroupe rien : droits indépendants
    return out;
}

function effectivePermissions(perms) {
    return normalizePermissions(perms);
}

function hasStudioAccess(perms) {
    const p = effectivePermissions(perms);
    return p.studio_dashboard || p.studio_board;
}

function hasTradingAccess(perms) {
    const p = effectivePermissions(perms);
    return p.trading;
}

function hasDashboardAccess(perms) {
    return hasTradingAccess(perms);
}

function canAccessPath(perms, pathname) {
    const p = effectivePermissions(perms);
    const path = String(pathname || '').split('?')[0];

    if (path === '/' || path === '/dashboard.html' || path === '/dashboard') {
        return hasTradingAccess(p);
    }
    if (path === '/studio.html' || path === '/studio') {
        return hasStudioAccess(p);
    }
    if (path === '/users.html' || path === '/settings.html') {
        return p.admin;
    }
    // Autres pages ops (facturation, etc.) → trading uniquement
    return hasTradingAccess(p);
}

function defaultLanding(perms) {
    const p = effectivePermissions(perms);
    if (hasTradingAccess(p)) return '/dashboard.html';
    if (hasStudioAccess(p)) return '/studio.html';
    if (p.admin) return '/users.html';
    return '/login?error=forbidden';
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
    const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
    return { hash, salt };
}

function verifyPassword(password, hash, salt) {
    if (!hash || !salt) return false;
    const check = crypto.scryptSync(String(password), salt, 64);
    const expected = Buffer.from(hash, 'hex');
    if (check.length !== expected.length) return false;
    return crypto.timingSafeEqual(check, expected);
}

class AppUsers {
    constructor(databaseUrl) {
        this.databaseUrl = databaseUrl;
        this.client = null;
        this.schemaReady = false;
        this.memoryUsers = new Map(); // fallback sans DATABASE_URL
    }

    async withClient(fn) {
        if (!this.databaseUrl) {
            return fn(null);
        }
        const client = new Client({
            connectionString: this.databaseUrl,
            ssl: { rejectUnauthorized: false }
        });
        await client.connect();
        try {
            if (!this.schemaReady) {
                await this._ensureSchema(client);
                this.schemaReady = true;
            }
            return await fn(client);
        } finally {
            try { await client.end(); } catch (_) { /* ignore */ }
        }
    }

    async _ensureSchema(client) {
        for (const stmt of ENSURE_SCHEMA_SQL.split(';').map(s => s.trim()).filter(Boolean)) {
            await client.query(stmt);
        }
    }

    async ensureSeedAdmin() {
        const adminUser = process.env.APP_ADMIN_USER || 'admin';
        const adminPass = process.env.APP_ADMIN_PASS || process.env.DASHBOARD_PASS || '@operations2026';

        return this.withClient(async (client) => {
            if (!client) {
                if (!this.memoryUsers.has(adminUser)) {
                    const { hash, salt } = hashPassword(adminPass);
                    this.memoryUsers.set(adminUser, {
                        id: 1,
                        username: adminUser,
                        display_name: 'Admin',
                        password_hash: hash,
                        password_salt: salt,
                        permissions: { ...FULL_PERMISSIONS },
                        is_active: true
                    });
                }
                return { seeded: true, mode: 'memory' };
            }

            const existing = await client.query(
                'SELECT id FROM app_users WHERE lower(username) = lower($1)',
                [adminUser]
            );
            if (existing.rows.length) return { seeded: false, mode: 'db' };

            const { hash, salt } = hashPassword(adminPass);
            await client.query(
                `INSERT INTO app_users (username, display_name, password_hash, password_salt, permissions)
                 VALUES ($1, $2, $3, $4, $5)`,
                [adminUser, 'Admin', hash, salt, JSON.stringify(FULL_PERMISSIONS)]
            );
            return { seeded: true, mode: 'db' };
        });
    }

    _rowToUser(row) {
        if (!row) return null;
        return {
            id: row.id,
            username: row.username,
            displayName: row.display_name || row.username,
            permissions: effectivePermissions(row.permissions || {}),
            isActive: row.is_active !== false,
            createdAt: row.created_at || null,
            updatedAt: row.updated_at || null
        };
    }

    async listUsers() {
        return this.withClient(async (client) => {
            if (!client) {
                return [...this.memoryUsers.values()].map(u => this._rowToUser({
                    ...u,
                    display_name: u.display_name,
                    is_active: u.is_active
                }));
            }
            const { rows } = await client.query(
                `SELECT id, username, display_name, permissions, is_active, created_at, updated_at
                 FROM app_users ORDER BY username`
            );
            return rows.map(r => this._rowToUser(r));
        });
    }

    async findByUsername(username) {
        const name = String(username || '').trim();
        if (!name) return null;

        return this.withClient(async (client) => {
            if (!client) {
                const u = [...this.memoryUsers.values()]
                    .find(x => x.username.toLowerCase() === name.toLowerCase());
                return u ? { ...u, display_name: u.display_name } : null;
            }
            const { rows } = await client.query(
                `SELECT * FROM app_users WHERE lower(username) = lower($1) LIMIT 1`,
                [name]
            );
            return rows[0] || null;
        });
    }

    async authenticate(username, password) {
        const row = await this.findByUsername(username);
        if (!row || row.is_active === false) return null;
        if (!verifyPassword(password, row.password_hash, row.password_salt)) return null;
        return this._rowToUser(row);
    }

    async createUser({ username, password, displayName, permissions, isActive = true }) {
        const name = String(username || '').trim();
        if (!name || !password) {
            const err = new Error('Identifiant et mot de passe requis');
            err.code = 'VALIDATION';
            throw err;
        }
        if (name.toLowerCase() === String(process.env.DASHBOARD_USER || 'enovate').toLowerCase()) {
            const err = new Error('Identifiant réservé (compte système)');
            err.code = 'VALIDATION';
            throw err;
        }

        const perms = normalizePermissions(permissions);
        const { hash, salt } = hashPassword(password);

        return this.withClient(async (client) => {
            if (!client) {
                if ([...this.memoryUsers.values()].some(u => u.username.toLowerCase() === name.toLowerCase())) {
                    const err = new Error('Identifiant déjà utilisé');
                    err.code = 'DUPLICATE';
                    throw err;
                }
                const id = Date.now();
                const row = {
                    id,
                    username: name,
                    display_name: displayName || name,
                    password_hash: hash,
                    password_salt: salt,
                    permissions: perms,
                    is_active: isActive !== false
                };
                this.memoryUsers.set(name, row);
                return this._rowToUser(row);
            }

            try {
                const { rows } = await client.query(
                    `INSERT INTO app_users (username, display_name, password_hash, password_salt, permissions, is_active)
                     VALUES ($1,$2,$3,$4,$5,$6)
                     RETURNING id, username, display_name, permissions, is_active, created_at, updated_at`,
                    [name, displayName || name, hash, salt, JSON.stringify(perms), isActive !== false]
                );
                return this._rowToUser(rows[0]);
            } catch (e) {
                if (e.code === '23505') {
                    const err = new Error('Identifiant déjà utilisé');
                    err.code = 'DUPLICATE';
                    throw err;
                }
                throw e;
            }
        });
    }

    async updateUser(id, { displayName, password, permissions, isActive }) {
        return this.withClient(async (client) => {
            if (!client) {
                const entry = [...this.memoryUsers.entries()]
                    .find(([, u]) => String(u.id) === String(id));
                if (!entry) {
                    const err = new Error('Utilisateur introuvable');
                    err.code = 'NOT_FOUND';
                    throw err;
                }
                const [key, u] = entry;
                if (displayName != null) u.display_name = displayName;
                if (permissions != null) u.permissions = normalizePermissions(permissions);
                if (isActive != null) u.is_active = Boolean(isActive);
                if (password) {
                    const { hash, salt } = hashPassword(password);
                    u.password_hash = hash;
                    u.password_salt = salt;
                }
                this.memoryUsers.set(key, u);
                return this._rowToUser(u);
            }

            const fields = [];
            const values = [];
            let i = 1;

            if (displayName != null) {
                fields.push(`display_name = $${i++}`);
                values.push(displayName);
            }
            if (permissions != null) {
                fields.push(`permissions = $${i++}`);
                values.push(JSON.stringify(normalizePermissions(permissions)));
            }
            if (isActive != null) {
                fields.push(`is_active = $${i++}`);
                values.push(Boolean(isActive));
            }
            if (password) {
                const { hash, salt } = hashPassword(password);
                fields.push(`password_hash = $${i++}`);
                values.push(hash);
                fields.push(`password_salt = $${i++}`);
                values.push(salt);
            }
            fields.push('updated_at = NOW()');
            values.push(id);

            if (fields.length === 1) {
                const err = new Error('Aucune modification');
                err.code = 'VALIDATION';
                throw err;
            }

            const { rows } = await client.query(
                `UPDATE app_users SET ${fields.join(', ')}
                 WHERE id = $${i}
                 RETURNING id, username, display_name, permissions, is_active, created_at, updated_at`,
                values
            );
            if (!rows[0]) {
                const err = new Error('Utilisateur introuvable');
                err.code = 'NOT_FOUND';
                throw err;
            }
            return this._rowToUser(rows[0]);
        });
    }

    async deleteUser(id) {
        return this.withClient(async (client) => {
            if (!client) {
                for (const [key, u] of this.memoryUsers.entries()) {
                    if (String(u.id) === String(id)) {
                        this.memoryUsers.delete(key);
                        return true;
                    }
                }
                return false;
            }
            const result = await client.query('DELETE FROM app_users WHERE id = $1', [id]);
            return result.rowCount > 0;
        });
    }
}

module.exports = {
    AppUsers,
    PERMISSION_KEYS,
    PERMISSION_LABELS,
    FULL_PERMISSIONS,
    normalizePermissions,
    effectivePermissions,
    hasStudioAccess,
    hasTradingAccess,
    hasDashboardAccess,
    canAccessPath,
    defaultLanding
};
