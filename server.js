require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fetch = require('node-fetch');
const path = require('path');
const crypto = require('crypto');
const cookieParser = require('cookie-parser');
const ProgrammingTracker = require('./services/programming-tracker');
const StatusTracker = require('./services/status-tracker');
const CampaignTracker = require('./services/campaign-tracker');
const cron = require('node-cron');
const { startScheduler } = require('./services/slack-scheduler');
const { generateAlerts } = require('./services/alert-generator');
const microsoftPlanner = require('./services/microsoft-planner');
const { StudioDashboard, buildDashboard } = require('./services/studio-dashboard');
const { StudioAutomation, EXCLUSION_CATEGORY, EXCLUSION_LABEL } = require('./services/studio-automation');
const adxStatus = require('./services/adx-status');
const {
    AppUsers,
    PERMISSION_KEYS,
    PERMISSION_LABELS,
    FULL_PERMISSIONS,
    effectivePermissions,
    hasStudioAccess,
    hasDashboardAccess,
    canAccessPath,
    defaultLanding
} = require('./services/app-users');

// Timeout pour les requêtes API (120 secondes)
const FETCH_TIMEOUT = 120000;

// Authentification
const DASHBOARD_USER = process.env.DASHBOARD_USER || 'enovate';
const DASHBOARD_PASS = process.env.DASHBOARD_PASS || '@operations2026';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const SESSION_DURATION = 7 * 24 * 60 * 60 * 1000; // 7 jours en ms

const appUsers = new AppUsers(process.env.DATABASE_URL || null);

// Stockage des sessions en mémoire (simple pour ce cas d'usage)
const sessions = new Map();

// Logger avec timestamp
function log(tag, message, data = null) {
    const timestamp = new Date().toISOString();
    const prefix = `[${timestamp}] [${tag}]`;
    if (data) {
        console.log(`${prefix} ${message}`, data);
    } else {
        console.log(`${prefix} ${message}`);
    }
}

// Générer un token de session
function generateSessionToken() {
    return crypto.randomBytes(32).toString('hex');
}

// Vérifier si une session est valide → objet session ou null
function getSession(token) {
    if (!token) return null;
    const session = sessions.get(token);
    if (!session) return null;
    if (Date.now() > session.expiresAt) {
        sessions.delete(token);
        return null;
    }
    return session;
}

function isSessionValid(token) {
    return Boolean(getSession(token));
}

// Créer une nouvelle session liée à un utilisateur
function createSession(user) {
    const token = generateSessionToken();
    sessions.set(token, {
        createdAt: Date.now(),
        expiresAt: Date.now() + SESSION_DURATION,
        user: {
            id: user.id || null,
            username: user.username,
            displayName: user.displayName || user.username,
            permissions: effectivePermissions(user.permissions || FULL_PERMISSIONS),
            isSystem: Boolean(user.isSystem)
        }
    });
    return token;
}

function getRequestUser(req) {
    const session = getSession(req.cookies?.session);
    return session?.user || null;
}

function requireLoggedIn(req, res, next) {
    const user = getRequestUser(req);
    if (!user) {
        return res.status(401).json({ success: false, error: 'Non authentifié', code: 'UNAUTHORIZED' });
    }
    req.user = user;
    next();
}

function requireAdmin(req, res, next) {
    requireLoggedIn(req, res, () => {
        if (!req.user.permissions?.admin) {
            return res.status(403).json({ success: false, error: 'Accès admin requis', code: 'FORBIDDEN' });
        }
        next();
    });
}

function requireStudioAccess(req, res, next) {
    requireLoggedIn(req, res, () => {
        if (!hasStudioAccess(req.user.permissions)) {
            return res.status(403).json({ success: false, error: 'Accès Studio requis', code: 'FORBIDDEN' });
        }
        next();
    });
}

function requirePerm(key) {
    return (req, res, next) => {
        requireLoggedIn(req, res, () => {
            const p = req.user.permissions || {};
            if (!p[key]) {
                return res.status(403).json({
                    success: false,
                    error: `Droit manquant: ${PERMISSION_LABELS[key] || key}`,
                    code: 'FORBIDDEN'
                });
            }
            next();
        });
    };
}

const app = express();
const PORT = process.env.PORT || 3000;

// Routes
const slackRouter = require('./routes/slack');
const alertsRouter = require('./routes/alerts-api');
const { sendDailyAlerts } = require('./services/slack-scheduler');

// Middleware
app.use(cors());
app.use(express.json());
app.use(cookieParser());

// API Routes
app.use('/api/slack', slackRouter);
app.use('/api/alerts', alertsRouter);

// Route pour tester manuellement l'envoi des alertes
app.post('/api/test-slack-alerts', requireAdmin, async (req, res) => {
    try {
        log('TEST', 'Envoi manuel des alertes Slack (recalcul complet Nova)...');
        // fresh=true → refetch Trello sans cache + campaign-stats + recalcul
        const counts = await sendDailyAlerts({ fresh: true });
        res.json({
            success: true,
            message: 'Alertes recalculées et envoyées avec succès',
            counts: counts || { performance: 0, traders: 0, commerce: 0 }
        });
    } catch (error) {
        log('TEST', `Erreur: ${error.message}`);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Page de login
app.get('/login', (req, res) => {
    res.send(`
        <!DOCTYPE html>
        <html lang="fr">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <meta name="robots" content="noindex, nofollow">
            <title>Connexion - Dashboard E-Novate</title>
            <script src="https://cdn.tailwindcss.com"></script>
        </head>
        <body class="bg-gray-100 min-h-screen flex items-center justify-center">
            <div class="bg-white p-8 rounded-xl shadow-lg w-full max-w-md">
                <div class="text-center mb-6">
                    <h1 class="text-2xl font-bold text-gray-900">📊 Dashboard Opérations</h1>
                    <p class="text-gray-500">E-Novate</p>
                </div>
                <form method="POST" action="/login" class="space-y-4">
                    <div>
                        <label class="block text-sm font-medium text-gray-700 mb-1">Identifiant</label>
                        <input type="text" name="username" required 
                            class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500">
                    </div>
                    <div>
                        <label class="block text-sm font-medium text-gray-700 mb-1">Mot de passe</label>
                        <input type="password" name="password" required
                            class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500">
                    </div>
                    ${req.query.error ? '<p class="text-red-500 text-sm">Identifiants incorrects</p>' : ''}
                    <button type="submit" 
                        class="w-full bg-blue-600 text-white py-2 px-4 rounded-lg hover:bg-blue-700 transition font-medium">
                        Se connecter
                    </button>
                </form>
                <p class="text-center text-xs text-gray-400 mt-6">Session valide 7 jours</p>
            </div>
        </body>
        </html>
    `);
});

// Traitement du login
app.use(express.urlencoded({ extended: true }));
app.post('/login', async (req, res) => {
    const { username, password } = req.body;
    const name = String(username || '').trim();

    try {
        let user = null;

        // Compte système env = full admin
        if (name === DASHBOARD_USER && password === DASHBOARD_PASS) {
            user = {
                id: null,
                username: DASHBOARD_USER,
                displayName: 'Système',
                permissions: { ...FULL_PERMISSIONS },
                isSystem: true
            };
        } else {
            user = await appUsers.authenticate(name, password);
        }

        if (!user || user.isActive === false) {
            log('AUTH', `Échec de connexion pour ${name}`);
            return res.redirect('/login?error=1');
        }

        const token = createSession(user);
        res.cookie('session', token, {
            httpOnly: true,
            maxAge: SESSION_DURATION,
            sameSite: 'lax'
        });
        log('AUTH', `Connexion réussie pour ${user.username}`);

        const wanted = req.query.redirect;
        let redirectUrl = wanted || defaultLanding(user.permissions);
        if (wanted && !canAccessPath(user.permissions, wanted)) {
            redirectUrl = defaultLanding(user.permissions);
        }
        return res.redirect(redirectUrl);
    } catch (error) {
        log('AUTH', `Erreur login: ${error.message}`);
        return res.redirect('/login?error=1');
    }
});

// Déconnexion
app.get('/logout', (req, res) => {
    const token = req.cookies.session;
    if (token) {
        sessions.delete(token);
    }
    res.clearCookie('session');
    res.redirect('/login');
});

// Middleware d'authentification par session + droits pages
function sessionAuth(req, res, next) {
    // Ne pas protéger les routes API, login, logout
    if (req.path.startsWith('/api/') || req.path === '/login' || req.path === '/logout') {
        return next();
    }

    const session = getSession(req.cookies.session);
    if (!session?.user) {
        return res.redirect('/login');
    }

    req.user = session.user;

    const pathName = req.path === '/' ? '/dashboard.html' : req.path;
    if (!canAccessPath(session.user.permissions, pathName)) {
        const fallback = defaultLanding(session.user.permissions);
        if (fallback.startsWith('/login')) {
            return res.status(403).send('Accès refusé — aucun droit configuré.');
        }
        return res.redirect(fallback);
    }

    return next();
}

// Appliquer l'auth par session
app.use(sessionAuth);

app.use(express.static(path.join(__dirname, 'public')));

// Profil session + droits (pour UI)
app.get('/api/me', requireLoggedIn, (req, res) => {
    res.json({
        success: true,
        user: req.user,
        permissionKeys: PERMISSION_KEYS,
        permissionLabels: PERMISSION_LABELS,
        timestamp: new Date().toISOString()
    });
});

// Admin — gestion des comptes
app.get('/api/users', requireAdmin, async (req, res) => {
    try {
        const users = await appUsers.listUsers();
        res.json({
            success: true,
            users,
            permissionKeys: PERMISSION_KEYS,
            permissionLabels: PERMISSION_LABELS,
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/users', requireAdmin, async (req, res) => {
    try {
        const user = await appUsers.createUser({
            username: req.body.username,
            password: req.body.password,
            displayName: req.body.displayName,
            permissions: req.body.permissions,
            isActive: req.body.isActive
        });
        log('AUTH', `Compte créé: ${user.username} par ${req.user.username}`);
        res.json({ success: true, user });
    } catch (error) {
        const status = error.code === 'DUPLICATE' || error.code === 'VALIDATION' ? 400 : 500;
        res.status(status).json({ success: false, error: error.message, code: error.code });
    }
});

app.patch('/api/users/:id', requireAdmin, async (req, res) => {
    try {
        const user = await appUsers.updateUser(req.params.id, {
            displayName: req.body.displayName,
            password: req.body.password || undefined,
            permissions: req.body.permissions,
            isActive: req.body.isActive
        });
        log('AUTH', `Compte maj #${req.params.id} par ${req.user.username}`);
        res.json({ success: true, user });
    } catch (error) {
        const status = error.code === 'NOT_FOUND' ? 404 : (error.code === 'VALIDATION' ? 400 : 500);
        res.status(status).json({ success: false, error: error.message, code: error.code });
    }
});

app.delete('/api/users/:id', requireAdmin, async (req, res) => {
    try {
        const ok = await appUsers.deleteUser(req.params.id);
        if (!ok) return res.status(404).json({ success: false, error: 'Utilisateur introuvable' });
        log('AUTH', `Compte supprimé #${req.params.id} par ${req.user.username}`);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Configuration API
const NOVA_API_KEY = process.env.NOVA_API_KEY;
const NOVA_URL_PREPROD = process.env.NOVA_URL_PREPROD || 'https://nova-preprod.e-novate.fr';
const NOVA_URL_PROD = process.env.NOVA_URL_PROD || 'https://nova.e-novate.fr';

// Helper pour obtenir l'URL de base selon l'environnement
function getBaseUrl(env = 'preprod') {
    return env === 'prod' ? NOVA_URL_PROD : NOVA_URL_PREPROD;
}

// Route principale - Dashboard Opérations
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'dashboard.html'));
});

// Route API Debug - Ancienne interface
app.get('/api-debug', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// API Status
app.get('/api/status', (req, res) => {
    res.json({
        status: 'ok',
        timestamp: new Date().toISOString(),
        environment: process.env.NODE_ENV || 'development',
        apiKeyConfigured: !!NOVA_API_KEY
    });
});

// Proxy pour l'API Trello
app.get('/api/trello', async (req, res) => {
    try {
        const env = req.query.env || 'preprod';
        const cache = req.query.cache || '1';
        const baseUrl = getBaseUrl(env);
        
        const url = `${baseUrl}/api/trello?api_key=${NOVA_API_KEY}&cache=${cache}`;
        log('Trello', `→ Requête démarrée (env: ${env})`);
        log('Trello', `  URL: ${baseUrl}/api/trello`);
        
        const startTime = Date.now();
        const controller = new AbortController();
        const timeout = setTimeout(() => {
            log('Trello', `⚠️ Timeout après ${FETCH_TIMEOUT/1000}s`);
            controller.abort();
        }, FETCH_TIMEOUT);
        
        const response = await fetch(url, { signal: controller.signal });
        clearTimeout(timeout);
        const duration = Date.now() - startTime;
        log('Trello', `← Réponse reçue (status: ${response.status}, durée: ${duration}ms)`);
        
        const data = await response.json();
        const cardsCount = data?.lanes?.reduce((acc, lane) => acc + (lane.cards?.length || 0), 0) || 0;
        log('Trello', `✅ Succès - ${cardsCount} cartes récupérées`);
        
        res.json({
            success: true,
            environment: env,
            timestamp: new Date().toISOString(),
            data: data
        });
    } catch (error) {
        log('Trello', `❌ Erreur: ${error.message}`);
        res.status(500).json({
            success: false,
            error: error.message,
            timestamp: new Date().toISOString()
        });
    }
});

// Proxy pour l'API Campaign Stats Analysis
app.get('/api/campaign-stats/analysis', async (req, res) => {
    try {
        const env = req.query.env || 'preprod';
        const baseUrl = getBaseUrl(env);
        
        const url = `${baseUrl}/api/campaign-stats/analysis?api_key=${NOVA_API_KEY}`;
        log('Campaign Stats', `→ Requête démarrée (env: ${env})`);
        log('Campaign Stats', `  URL: ${baseUrl}/api/campaign-stats/analysis`);
        
        const startTime = Date.now();
        const controller = new AbortController();
        const timeout = setTimeout(() => {
            log('Campaign Stats', `⚠️ Timeout après ${FETCH_TIMEOUT/1000}s`);
            controller.abort();
        }, FETCH_TIMEOUT);
        
        const response = await fetch(url, { signal: controller.signal });
        clearTimeout(timeout);
        const duration = Date.now() - startTime;
        log('Campaign Stats', `← Réponse reçue (status: ${response.status}, durée: ${duration}ms)`);
        
        const data = await response.json();
        const itemsCount = Array.isArray(data) ? data.length : (data?.length || 'N/A');
        log('Campaign Stats', `✅ Succès - ${itemsCount} éléments récupérés`);
        
        res.json({
            success: true,
            environment: env,
            timestamp: new Date().toISOString(),
            data: data
        });
    } catch (error) {
        log('Campaign Stats', `❌ Erreur: ${error.message}`);
        res.status(500).json({
            success: false,
            error: error.message,
            timestamp: new Date().toISOString()
        });
    }
});

/**
 * Extrait l'ID Nova en tête du titre Planner : "[42666] …", "42666 - …", "42666_…"
 */
function extractNovaIdFromTitle(title) {
    if (!title) return null;
    const m = String(title).trim().match(/^\[?(\d{4,})\]?(?:\s*[-_–—:.]|\s+)/);
    if (m) return m[1];
    const only = String(title).trim().match(/^(\d{4,})$/);
    return only ? only[1] : null;
}

function deriveNovaStatus(card) {
    if (!card) return 'inconnu';
    const isInLiveLane = card.laneId === 'lane3' || /live/i.test(card.laneTitle || '');
    const hasAnyLiveSubdivision = card.subdivisions?.some(sub => sub.isLive === true);
    if (card.areSubdivisionsLive || isInLiveLane || hasAnyLiveSubdivision) return 'Live';
    if (card.areSubdivisionsProgrammed === true) return 'Programmé';
    if (card.isProgrammable) return 'Programmable';
    const lane = String(card.laneTitle || '');
    if (/pr[eé]paration/i.test(lane)) return 'En préparation';
    return lane || 'inconnu';
}

function buildTrelloCardIndex(trelloPayload) {
    const lanes = trelloPayload?.data?.lanes || trelloPayload?.lanes || [];
    const byId = new Map();
    const cards = [];

    for (const lane of lanes) {
        const laneTitle = lane.title || lane.name || '';
        for (const card of lane.cards || []) {
            const enriched = { ...card, laneId: card.laneId || lane.id, laneTitle };
            cards.push(enriched);

            const ids = [
                card.trackerId,
                card.adxDisplayId,
                card.adxId,
                card.campaignId,
                card.id
            ].filter(Boolean).map(String);

            const titleMatch = String(card.title || card.name || '').match(/\[?(\d{4,})\]?/);
            if (titleMatch) ids.push(titleMatch[1]);

            for (const id of ids) {
                if (!byId.has(id)) byId.set(id, enriched);
            }
        }
    }

    return { byId, cards };
}

function studioConfigError(res) {
    const { missing } = microsoftPlanner.getConfig();
    return res.status(503).json({
        success: false,
        error: `Configuration Microsoft manquante: ${missing.join(', ')}`,
        code: 'MS_CONFIG_MISSING',
        missing,
        timestamp: new Date().toISOString()
    });
}

async function hydrateStudioAssigneeNames() {
    if (!process.env.DATABASE_URL) return microsoftPlanner.loadAssigneeMap();
    try {
        const studioDb = new StudioDashboard(process.env.DATABASE_URL);
        const dbMap = await studioDb.loadAssignees();
        return microsoftPlanner.mergeAssigneeMap(dbMap);
    } catch (e) {
        log('Studio', `⚠️ Chargement noms assignés BDD: ${e.message}`);
        return microsoftPlanner.loadAssigneeMap();
    }
}

async function loadStudioBoardWithNova() {
    await hydrateStudioAssigneeNames();
    const trelloUrl = `${NOVA_URL_PROD}/api/trello?api_key=${NOVA_API_KEY}&cache=1`;
    const [board, trelloResponse] = await Promise.all([
        microsoftPlanner.getBoard(),
        fetch(trelloUrl)
    ]);

    if (!trelloResponse.ok) {
        throw new Error(`Trello Nova HTTP ${trelloResponse.status}`);
    }
    const trelloRaw = await trelloResponse.json();
    const { byId } = buildTrelloCardIndex(trelloRaw);

    const columns = board.columns.map(col => ({
        id: col.id,
        name: col.name,
        key: col.key,
        tasks: col.tasks.map(task => {
            const novaId = task.novaId || extractNovaIdFromTitle(task.title);
            const card = novaId ? byId.get(String(novaId)) : null;
            // campaignId = id Nova réel pour /edition-campagne (hex), pas le display [44244]
            const campaignId = card?.campaignId || card?.id || null;
            return {
                ...task,
                novaId: novaId || null,
                campaignId: campaignId ? String(campaignId) : null,
                novaStatus: deriveNovaStatus(card),
                matched: !!card
            };
        })
    }));

    return { planId: board.planId, columns, buckets: board.buckets };
}

/** Dashboard Studio : par personne / [ID]|[PUSH]|autres / J0–J2 + stockage */
app.get('/api/studio/dashboard', requirePerm('studio_dashboard'), async (req, res) => {
    try {
        if (!microsoftPlanner.isConfigured()) return studioConfigError(res);

        log('Studio', '→ Dashboard Planner…');
        const startTime = Date.now();
        const { planId, columns } = await loadStudioBoardWithNova();
        const board = { planId, columns };
        const dashboard = buildDashboard(board);

        let storage = { stored: false };
        if (process.env.DATABASE_URL) {
            try {
                const studioDb = new StudioDashboard(process.env.DATABASE_URL);
                storage = await studioDb.persist(board, dashboard);
            } catch (storeErr) {
                log('Studio', `⚠️ Stockage metrics: ${storeErr.message}`);
                storage = { stored: false, error: storeErr.message };
            }
        }

        const duration = Date.now() - startTime;
        log('Studio', `✅ Dashboard (${dashboard.people.length} pers., ${dashboard.focusTaskCount} tickets focus, ${duration}ms)`);

        res.json({
            success: true,
            planId,
            dashboard,
            assigneeMap: microsoftPlanner.loadAssigneeMap(),
            storage,
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        log('Studio', `❌ Dashboard: ${error.message}`);
        const status = error.status && error.status >= 400 && error.status < 600
            ? error.status
            : (error.code === 'MS_CONFIG_MISSING' ? 503 : 500);
        res.status(status).json({
            success: false,
            error: error.message,
            code: error.code || 'STUDIO_ERROR',
            timestamp: new Date().toISOString()
        });
    }
});

/** Enregistre le nom d'affichage d'un assigné Planner (BDD + fichier local). */
app.post('/api/studio/assignees', requireStudioAccess, async (req, res) => {
    try {
        const userId = req.body?.userId || req.body?.id;
        const name = req.body?.name || req.body?.displayName;

        const userIdClean = String(userId || '').trim();
        const nameClean = String(name || '').trim();
        if (!userIdClean || userIdClean.startsWith('_') || !nameClean) {
            return res.status(400).json({
                success: false,
                error: 'userId et nom requis',
                code: 'VALIDATION'
            });
        }

        let saved = { id: userIdClean, name: nameClean };
        let storedInDb = false;

        if (process.env.DATABASE_URL) {
            const studioDb = new StudioDashboard(process.env.DATABASE_URL);
            saved = await studioDb.saveAssignee(userIdClean, nameClean);
            storedInDb = true;
        }

        // Fichier local en complément (peut échouer en lecture seule sur Railway)
        try {
            microsoftPlanner.saveAssigneeName(saved.id, saved.name);
        } catch (fileErr) {
            log('Studio', `⚠️ Save assignee fichier: ${fileErr.message}`);
            if (!storedInDb) throw fileErr;
        }

        microsoftPlanner.mergeAssigneeMap({ [saved.id]: saved.name });

        res.json({
            success: true,
            assignee: saved,
            storedInDb,
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        const status = error.code === 'NO_DB' || error.code === 'VALIDATION' ? 400 : 500;
        res.status(status).json({
            success: false,
            error: error.message,
            code: error.code || 'ASSIGNEE_SAVE_ERROR',
            timestamp: new Date().toISOString()
        });
    }
});

/**
 * Board Studio : tâches groupées par statut Nova (Live / Programmé / …)
 * pour l'onglet board (ex-vue table).
 */
app.get('/api/studio/planner', requirePerm('studio_board'), async (req, res) => {
    try {
        if (!microsoftPlanner.isConfigured()) return studioConfigError(res);

        log('Studio', '→ Chargement Planner + Trello…');
        const startTime = Date.now();
        const { planId, columns, buckets } = await loadStudioBoardWithNova();

        const NOVA_ORDER = ['Live', 'Programmé', 'Programmable', 'En préparation', 'inconnu'];
        const byNova = new Map(NOVA_ORDER.map(s => [s, []]));

        let excludedIds = new Set();
        if (process.env.DATABASE_URL) {
            try {
                const auto = new StudioAutomation(process.env.DATABASE_URL);
                // Détecte retours OKMEL → exclusion + étiquette
                await auto.detectReturns(columns);
                excludedIds = await auto.getExcludedIds();
            } catch (e) {
                log('Studio', `⚠️ Automation detect: ${e.message}`);
            }
        }

        for (const col of columns) {
            for (const task of col.tasks || []) {
                const status = task.matched ? (task.novaStatus || 'inconnu') : 'inconnu';
                const key = byNova.has(status) ? status : 'inconnu';
                const autoExcluded = excludedIds.has(task.id)
                    || Boolean(task.appliedCategories?.[EXCLUSION_CATEGORY]);
                byNova.get(key).push({
                    ...task,
                    plannerColumn: col.name,
                    plannerColumnKey: col.key,
                    autoExcluded
                });
            }
        }

        const novaColumns = NOVA_ORDER.map(status => ({
            id: status,
            name: status === 'inconnu' ? 'Non trouvé / autre' : status,
            tasks: byNova.get(status) || []
        }));

        const duration = Date.now() - startTime;
        const taskCount = novaColumns.reduce((n, c) => n + c.tasks.length, 0);
        log('Studio', `✅ Board Nova (${novaColumns.length} colonnes, ${taskCount} tickets, ${duration}ms)`);

        res.json({
            success: true,
            planId,
            view: 'nova',
            columns: novaColumns,
            plannerColumns: columns.map(c => ({ id: c.id, name: c.name, key: c.key, count: c.tasks.length })),
            buckets,
            exclusionCategory: EXCLUSION_CATEGORY,
            exclusionLabel: EXCLUSION_LABEL,
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        log('Studio', `❌ ${error.message}`);
        const status = error.status && error.status >= 400 && error.status < 600
            ? error.status
            : (error.code === 'MS_CONFIG_MISSING' ? 503 : 500);
        res.status(status).json({
            success: false,
            error: error.message,
            code: error.code || 'STUDIO_ERROR',
            timestamp: new Date().toISOString()
        });
    }
});

async function moveTasksToOkmelBatch(taskItems, source = 'manual') {
    const results = [];
    const auto = process.env.DATABASE_URL
        ? new StudioAutomation(process.env.DATABASE_URL)
        : null;

    for (const item of taskItems) {
        const taskId = item.id || item.taskId;
        const etag = item.etag || null;
        try {
            const result = await microsoftPlanner.moveTaskToOkmel(taskId, etag);
            if (auto) {
                try { await auto.markSeen(taskId, result.title || item.title, source); } catch (_) { /* ignore */ }
            }
            results.push({ success: true, ...result });
            await new Promise(r => setTimeout(r, 150));
        } catch (e) {
            results.push({
                success: false,
                taskId,
                error: e.message,
                code: e.code,
                hint: e.code === 'MS_GRAPH_FORBIDDEN'
                    ? 'Ajoute Tasks.ReadWrite.All + consent admin.'
                    : null
            });
        }
    }
    return results;
}

/** Déplace une tâche Planner vers OKMEL (Tasks.ReadWrite.All requis). */
app.post('/api/studio/tasks/:taskId/okmel', requirePerm('studio_board'), async (req, res) => {
    try {
        if (!microsoftPlanner.isConfigured()) return studioConfigError(res);

        const taskId = req.params.taskId;
        const etag = req.body?.etag || req.headers['if-match'] || null;
        log('Studio', `→ Move OKMEL ${taskId}`);

        const [result] = await moveTasksToOkmelBatch([{ id: taskId, etag }], 'manual');
        if (!result.success) {
            return res.status(result.code === 'MS_GRAPH_FORBIDDEN' ? 403 : 500).json({
                success: false,
                error: result.error,
                code: result.code || 'STUDIO_MOVE_ERROR',
                hint: result.hint,
                timestamp: new Date().toISOString()
            });
        }
        log('Studio', `✅ ${taskId} → OKMEL`);

        res.json({
            success: true,
            ...result,
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        log('Studio', `❌ Move OKMEL: ${error.message}`);
        res.status(500).json({
            success: false,
            error: error.message,
            code: error.code || 'STUDIO_MOVE_ERROR',
            timestamp: new Date().toISOString()
        });
    }
});

/** Batch → OKMEL (sélection ou colonne entière). */
app.post('/api/studio/tasks/okmel-batch', requirePerm('studio_board'), async (req, res) => {
    try {
        if (!microsoftPlanner.isConfigured()) return studioConfigError(res);
        const tasks = Array.isArray(req.body?.tasks) ? req.body.tasks : [];
        if (!tasks.length) {
            return res.status(400).json({ success: false, error: 'Aucune tâche', code: 'VALIDATION' });
        }
        if (tasks.length > 80) {
            return res.status(400).json({ success: false, error: 'Max 80 tâches par lot', code: 'VALIDATION' });
        }
        const source = req.body?.source || 'manual';
        log('Studio', `→ Batch OKMEL (${tasks.length}) source=${source}`);
        const results = await moveTasksToOkmelBatch(tasks, source);
        const moved = results.filter(r => r.success).length;
        const failed = results.length - moved;
        res.json({
            success: failed === 0,
            moved,
            failed,
            results,
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

/** Règles auto Nova → OKMEL */
app.get('/api/studio/automation/rules', requirePerm('studio_board'), async (req, res) => {
    try {
        if (!process.env.DATABASE_URL) {
            return res.status(503).json({ success: false, error: 'DATABASE_URL manquante' });
        }
        const auto = new StudioAutomation(process.env.DATABASE_URL);
        const rules = await auto.listRules();
        const excluded = await auto.listExcluded();
        res.json({
            success: true,
            rules,
            excludedCount: excluded.length,
            schedule: '0 8,13,18 * * * (Europe/Paris)',
            exclusionLabel: EXCLUSION_LABEL,
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

app.patch('/api/studio/automation/rules/:status', requirePerm('studio_board'), async (req, res) => {
    try {
        if (!process.env.DATABASE_URL) {
            return res.status(503).json({ success: false, error: 'DATABASE_URL manquante' });
        }
        const auto = new StudioAutomation(process.env.DATABASE_URL);
        const rule = await auto.updateRule(
            decodeURIComponent(req.params.status),
            req.body?.enabled
        );
        res.json({ success: true, rule });
    } catch (error) {
        const status = error.code === 'NOT_FOUND' ? 404 : 500;
        res.status(status).json({ success: false, error: error.message });
    }
});

app.post('/api/studio/automation/run', requirePerm('studio_board'), async (req, res) => {
    try {
        const result = await runStudioAutomation();
        res.json({ success: true, ...result, timestamp: new Date().toISOString() });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

async function runStudioAutomation() {
    if (!microsoftPlanner.isConfigured()) {
        const err = new Error('Microsoft Planner non configuré');
        err.code = 'MS_CONFIG_MISSING';
        throw err;
    }
    if (!process.env.DATABASE_URL) {
        const err = new Error('DATABASE_URL manquante');
        err.code = 'NO_DB';
        throw err;
    }

    const auto = new StudioAutomation(process.env.DATABASE_URL);
    try {
        await microsoftPlanner.ensureExclusionCategoryLabel(EXCLUSION_LABEL, EXCLUSION_CATEGORY);
    } catch (e) {
        log('StudioAuto', `⚠️ Label catégorie: ${e.message}`);
    }

    log('StudioAuto', '→ Exécution règles Nova → OKMEL');
    const { columns } = await loadStudioBoardWithNova();
    const newlyExcluded = await auto.detectReturns(columns);

    const flat = [];
    for (const col of columns) {
        if (col.key === 'okmel' || /okmel/i.test(col.name || '')) continue;
        for (const task of col.tasks || []) {
            flat.push(task);
        }
    }

    const result = await auto.runAutomation(flat);
    log('StudioAuto', `✅ moved=${result.moved} skipped=${result.skipped} excludedNew=${newlyExcluded.length} errors=${result.errors.length}`);
    return {
        ...result,
        excludedNew: newlyExcluded.length,
        excludedIds: newlyExcluded.map(t => t.id)
    };
}

function startStudioAutomationScheduler() {
    if (!process.env.DATABASE_URL || !microsoftPlanner.isConfigured()) {
        log('StudioAuto', '⚠️ Scheduler auto désactivé (DB ou Planner manquant)');
        return;
    }
    // 8h, 13h, 18h Europe/Paris
    cron.schedule('0 8,13,18 * * *', () => {
        log('StudioAuto', '🕐 Cron 3×/jour — lancement');
        runStudioAutomation().catch(e => log('StudioAuto', `❌ ${e.message}`));
    }, { timezone: 'Europe/Paris' });
    log('StudioAuto', '✅ Scheduler auto OKMEL — 8h / 13h / 18h (Paris)');
}

/**
 * Snapshot Planner horaire : met à jour bucket_entered_at / metrics
 * sans Trello (léger) — détecte les changements de colonne même sans ouvrir Studio.
 */
async function runStudioSnapshot() {
    if (!microsoftPlanner.isConfigured()) return;
    if (!process.env.DATABASE_URL) return;

    const start = Date.now();
    log('StudioSnap', '→ Snapshot horaire Planner');
    await hydrateStudioAssigneeNames();
    const board = await microsoftPlanner.getBoard();
    const dashboard = buildDashboard(board);
    const studioDb = new StudioDashboard(process.env.DATABASE_URL);
    await studioDb.persist(board, dashboard);
    log(
        'StudioSnap',
        `✅ ${dashboard.focusTaskCount} tickets focus / ${Date.now() - start}ms`
    );
}

function startStudioSnapshotScheduler() {
    if (!process.env.DATABASE_URL || !microsoftPlanner.isConfigured()) {
        log('StudioSnap', '⚠️ Scheduler snapshot désactivé (DB ou Planner manquant)');
        return;
    }
    // Toutes les heures 8h–19h Paris
    cron.schedule('0 8-19 * * *', () => {
        log('StudioSnap', '🕐 Cron horaire');
        runStudioSnapshot().catch(e => log('StudioSnap', `❌ ${e.message}`));
    }, { timezone: 'Europe/Paris' });
    log('StudioSnap', '✅ Snapshot Studio — chaque heure 8h–19h (Paris)');
}

app.get('/studio', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'studio.html'));
});

// État plateforme ADX (badge dashboard + monitoring)
app.get('/api/adx-status', (req, res) => {
    res.json({
        success: true,
        ...adxStatus.getState(),
        timestamp: new Date().toISOString()
    });
});

app.post('/api/adx-status/check', async (req, res) => {
    try {
        const state = await adxStatus.checkAdxStatus({ notify: true });
        res.json({ success: true, ...state, timestamp: new Date().toISOString() });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Route générique pour tester n'importe quel endpoint Nova
app.get('/api/proxy/*', async (req, res) => {
    try {
        const env = req.query.env || 'preprod';
        const baseUrl = getBaseUrl(env);
        const endpoint = req.params[0];
        
        // Construire les query params (sans env)
        const queryParams = new URLSearchParams(req.query);
        queryParams.delete('env');
        queryParams.set('api_key', NOVA_API_KEY);
        
        const url = `${baseUrl}/api/${endpoint}?${queryParams.toString()}`;
        log('Proxy', `→ Requête démarrée (env: ${env})`);
        log('Proxy', `  Endpoint: /api/${endpoint}`);
        
        const startTime = Date.now();
        const controller = new AbortController();
        const timeout = setTimeout(() => {
            log('Proxy', `⚠️ Timeout après ${FETCH_TIMEOUT/1000}s`);
            controller.abort();
        }, FETCH_TIMEOUT);
        
        const response = await fetch(url, { signal: controller.signal });
        clearTimeout(timeout);
        const duration = Date.now() - startTime;
        log('Proxy', `← Réponse reçue (status: ${response.status}, durée: ${duration}ms)`);
        
        const contentType = response.headers.get('content-type');
        
        let data;
        if (contentType && contentType.includes('application/json')) {
            data = await response.json();
        } else {
            data = await response.text();
        }
        log('Proxy', `✅ Succès`);
        
        res.json({
            success: true,
            environment: env,
            endpoint: `/api/${endpoint}`,
            timestamp: new Date().toISOString(),
            data: data
        });
    } catch (error) {
        log('Proxy', `❌ Erreur: ${error.message}`);
        res.status(500).json({
            success: false,
            error: error.message,
            timestamp: new Date().toISOString()
        });
    }
});

// Endpoint pour récupérer les stats de programmation
app.get('/api/programming-stats', async (req, res) => {
    if (!process.env.DATABASE_URL) {
        return res.status(503).json({
            success: false,
            error: 'Database not configured'
        });
    }

    try {
        const period = req.query.period || '30d';
        const tracker = new ProgrammingTracker(process.env.DATABASE_URL);
        const stats = await tracker.getStats(period);
        
        res.json({
            success: true,
            data: stats,
            period,
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        log('API', `❌ Erreur stats: ${error.message}`);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// Endpoint pour récupérer les stats basées sur "devenu programmable"
app.get('/api/status-stats', async (req, res) => {
    if (!process.env.DATABASE_URL) {
        return res.status(503).json({
            success: false,
            error: 'Database not configured'
        });
    }

    try {
        const period = req.query.period || '30d';
        const groupBy = req.query.groupBy || 'csm'; // 'csm' ou 'commercial'
        const statusTracker = new StatusTracker(process.env.DATABASE_URL);
        const stats = await statusTracker.getStats(period, groupBy);
        
        res.json({
            success: true,
            data: stats,
            period,
            groupBy,
            description: `Stats basées sur la date où les campagnes sont devenues programmables, groupées par ${groupBy === 'commercial' ? 'Commercial' : 'CSM'}`,
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        log('API', `❌ Erreur stats statuts: ${error.message}`);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// ─── Nouveau système fiable : stats + export ───────────────────

app.get('/api/campaign-events/health', async (req, res) => {
    if (!process.env.DATABASE_URL) {
        return res.status(503).json({
            success: false,
            status: 'no_database',
            error: 'DATABASE_URL non configurée'
        });
    }

    try {
        const tracker = new CampaignTracker(process.env.DATABASE_URL);
        const health = await tracker.getHealth();

        const httpStatus = health.status === 'not_ready' ? 503 : 200;
        res.status(httpStatus).json({
            success: health.status !== 'not_ready',
            ...health,
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        log('API', `❌ Erreur campaign-events health: ${error.message}`);
        res.status(500).json({
            success: false,
            status: 'error',
            error: error.message,
            timestamp: new Date().toISOString()
        });
    }
});

app.get('/api/campaign-events/stats', async (req, res) => {
    if (!process.env.DATABASE_URL) {
        return res.status(503).json({ success: false, error: 'Database not configured' });
    }

    try {
        const period = req.query.period || '30d';
        const groupBy = req.query.groupBy || 'csm';
        const tracker = new CampaignTracker(process.env.DATABASE_URL);
        const { stats, currentState } = await tracker.getProgrammingDashboard(period, groupBy);

        res.json({
            success: true,
            data: stats,
            currentState,
            transitionsCount: stats.reduce((sum, r) => sum + parseInt(r.total_transitions || 0, 10), 0),
            period,
            groupBy,
            source: 'campaign_events',
            description: `Stats fiables — campagnes devenues programmables, groupées par ${groupBy === 'commercial' ? 'Commercial' : 'CSM'}`,
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        log('API', `❌ Erreur campaign-events stats: ${error.message}`);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.get('/api/campaign-events/activity', async (req, res) => {
    if (!process.env.DATABASE_URL) {
        return res.status(503).json({ success: false, error: 'Database not configured' });
    }

    try {
        const tracker = new CampaignTracker(process.env.DATABASE_URL);
        const traders = req.query.traders
            ? req.query.traders.split(',').map(t => t.trim()).filter(Boolean)
            : null;

        const eventTypes = req.query.event_types
            ? req.query.event_types.split(',').map(t => t.trim()).filter(Boolean)
            : null;

        const rows = await tracker.getActivityLog({
            limit: req.query.limit || 50,
            period: req.query.period || '7d',
            trader: req.query.trader || null,
            traders,
            includeDiscovered: req.query.include_discovered === '1',
            eventTypes
        });

        res.json({
            success: true,
            data: rows,
            count: rows.length,
            polling_hint: 'Tracking BDD: toutes les heures de 7h à 21h (Paris). Cette liste se met à jour après chaque cycle.',
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        log('API', `❌ Erreur campaign-events activity: ${error.message}`);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Attributions programmable + trader (historique 4j par défaut)
app.get('/api/attrib-programmable', async (req, res) => {
    if (!process.env.DATABASE_URL) {
        return res.status(503).json({
            success: false,
            error: 'Database not configured',
            code: 'DB_MISSING'
        });
    }

    try {
        const days = parseInt(req.query.days, 10) || 4;
        const tracker = new CampaignTracker(process.env.DATABASE_URL);
        const rows = await tracker.getAttribProgrammable({ days });

        res.json({
            success: true,
            days,
            count: rows.length,
            data: rows,
            note: 'Basé sur le tracking horaire (7h-21h Paris). Historique limité aux événements déjà détectés en BDD.',
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        log('API', `❌ Erreur attrib-programmable: ${error.message}`);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.get('/api/campaign-events/persons', async (req, res) => {
    if (!process.env.DATABASE_URL) {
        return res.status(503).json({ success: false, error: 'Database not configured' });
    }

    try {
        const period = req.query.period || '30d';
        const groupBy = req.query.groupBy || 'csm';
        const tracker = new CampaignTracker(process.env.DATABASE_URL);
        const persons = await tracker.getDistinctPersons(groupBy, period);

        res.json({ success: true, data: persons, period, groupBy });
    } catch (error) {
        log('API', `❌ Erreur campaign-events persons: ${error.message}`);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.get('/api/campaign-events/export', async (req, res) => {
    if (!process.env.DATABASE_URL) {
        return res.status(503).json({ success: false, error: 'Database not configured' });
    }

    try {
        const period = req.query.period || '30d';
        const groupBy = req.query.groupBy || 'csm';
        const person = req.query.person || null;
        const format = req.query.format || 'csv';
        const tracker = new CampaignTracker(process.env.DATABASE_URL);
        const rows = await tracker.getExportDetail({ period, groupBy, person });

        if (format === 'json') {
            return res.json({ success: true, data: rows, count: rows.length, period, groupBy, person });
        }

        const csv = tracker.buildCsv(rows);
        const label = groupBy === 'commercial' ? 'commercial' : groupBy === 'trader' ? 'trader' : 'csm';
        const filename = person
            ? `programmation_${label}_${person.replace(/[^a-zA-Z0-9]/g, '_')}_${period}.csv`
            : `programmation_${label}_tous_${period}.csv`;

        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.send(csv);
    } catch (error) {
        log('API', `❌ Erreur campaign-events export: ${error.message}`);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Endpoint pour migrer les données de campaign_programming vers campaign_status_tracking
app.post('/api/migrate-programming-data', async (req, res) => {
    if (!process.env.DATABASE_URL) {
        return res.status(503).json({
            success: false,
            error: 'Database not configured'
        });
    }

    try {
        log('API', '🔄 Migration des données de programmation...');
        
        const { migrateProgrammingData } = require('./scripts/migrate-programming-data');
        await migrateProgrammingData();
        
        res.json({
            success: true,
            message: 'Migration des données terminée avec succès',
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        log('API', `❌ Erreur migration: ${error.message}`);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// Endpoint pour forcer un tracking manuel (GET = navigateur, POST = script)
let trackingInProgress = false;

async function handleForceTracking(req, res) {
    if (!process.env.DATABASE_URL) {
        return res.status(503).json({
            success: false,
            error: 'Database not configured'
        });
    }

    if (trackingInProgress) {
        return res.json({
            success: true,
            status: 'already_running',
            message: 'Un tracking est déjà en cours. Vérifiez /api/campaign-events/health dans 1-2 min.',
            timestamp: new Date().toISOString()
        });
    }

    trackingInProgress = true;
    log('API', '🚀 Tracking manuel déclenché...');

    runProgrammingTracking()
        .then(() => log('API', '✅ Tracking manuel terminé'))
        .catch(err => log('API', `❌ Erreur tracking manuel: ${err.message}`))
        .finally(() => { trackingInProgress = false; });

    res.json({
        success: true,
        status: 'started',
        message: 'Tracking démarré en arrière-plan (1-2 min). Vérifiez ensuite /api/campaign-events/health',
        timestamp: new Date().toISOString()
    });
}

app.get('/api/force-tracking', handleForceTracking);
app.post('/api/force-tracking', handleForceTracking);

// Sync immédiate (sidebar activité) — attend la fin, ignore la fenêtre 7h-21h
app.post('/api/campaign-events/sync', async (req, res) => {
    if (!process.env.DATABASE_URL) {
        return res.status(503).json({ success: false, error: 'Database not configured' });
    }

    if (trackingInProgress) {
        return res.status(409).json({
            success: false,
            status: 'already_running',
            error: 'Un tracking est déjà en cours'
        });
    }

    trackingInProgress = true;
    log('API', '🔄 Sync activité demandée (manuel)...');

    try {
        await runProgrammingTracking();
        log('API', '✅ Sync activité terminée');
        res.json({
            success: true,
            status: 'completed',
            message: 'Synchronisation terminée',
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        log('API', `❌ Erreur sync activité: ${error.message}`);
        res.status(500).json({ success: false, error: error.message });
    } finally {
        trackingInProgress = false;
    }
});

// Endpoint pour récupérer les emails Commerce
app.get('/api/commerce-emails', async (req, res) => {
    if (!process.env.DATABASE_URL) {
        return res.json({
            success: true,
            emails: process.env.COMMERCE_EMAIL_RECIPIENTS || ''
        });
    }

    try {
        const { Client } = require('pg');
        const client = new Client({
            connectionString: process.env.DATABASE_URL,
            ssl: { rejectUnauthorized: false }
        });
        await client.connect();
        
        const result = await client.query(
            'SELECT email FROM commerce_email_recipients WHERE is_active = true ORDER BY email'
        );
        const emails = result.rows.map(r => r.email).join(', ');
        
        await client.end();
        
        res.json({
            success: true,
            emails: emails
        });
    } catch (error) {
        log('API', `❌ Erreur récupération emails: ${error.message}`);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// Endpoint pour sauvegarder les emails Commerce
app.post('/api/commerce-emails', async (req, res) => {
    const { emails } = req.body;
    
    if (!emails) {
        return res.status(400).json({
            success: false,
            error: 'Emails requis'
        });
    }

    if (!process.env.DATABASE_URL) {
        return res.json({
            success: true,
            message: 'Base de données non configurée. Ajoutez COMMERCE_EMAIL_RECIPIENTS sur Railway avec: ' + emails
        });
    }
    
    try {
        // Parser les emails (séparés par virgules)
        const emailList = emails.split(',').map(e => e.trim()).filter(e => e.length > 0);
        
        if (emailList.length === 0) {
            return res.status(400).json({
                success: false,
                error: 'Aucun email valide fourni'
            });
        }
        
        const { Client } = require('pg');
        const client = new Client({
            connectionString: process.env.DATABASE_URL,
            ssl: { rejectUnauthorized: false }
        });
        await client.connect();
        
        // Désactiver tous les emails existants
        await client.query('UPDATE commerce_email_recipients SET is_active = false');
        
        // Insérer ou réactiver les nouveaux emails
        for (const email of emailList) {
            await client.query(`
                INSERT INTO commerce_email_recipients (email, is_active, updated_at)
                VALUES ($1, true, NOW())
                ON CONFLICT (email) 
                DO UPDATE SET is_active = true, updated_at = NOW()
            `, [email]);
        }
        
        await client.end();
        
        log('API', `✅ ${emailList.length} email(s) Commerce sauvegardé(s)`);
        
        res.json({
            success: true,
            message: `${emailList.length} email(s) sauvegardé(s) avec succès`,
            emails: emailList
        });
    } catch (error) {
        log('API', `❌ Erreur sauvegarde emails: ${error.message}`);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// ==================== PERSON EMAILS (COMMERCIAL/CSM) ====================

// Récupérer tous les emails de personnes (commerciaux et CSM)
app.get('/api/person-emails', async (req, res) => {
    if (!process.env.DATABASE_URL) {
        return res.json({ success: true, persons: [] });
    }

    try {
        const { Client } = require('pg');
        const client = new Client({
            connectionString: process.env.DATABASE_URL,
            ssl: { rejectUnauthorized: false }
        });
        await client.connect();

        const result = await client.query(
            'SELECT id, name, email, role, is_active, receives_for, created_at, updated_at FROM person_emails ORDER BY role, name'
        );
        await client.end();

        res.json({
            success: true,
            persons: result.rows
        });
    } catch (error) {
        log('API', `❌ Erreur récupération person_emails: ${error.message}`);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// Sauvegarder ou mettre à jour un email de personne
app.post('/api/person-emails', async (req, res) => {
    const { name, email, role, is_active, receives_for } = req.body;

    if (!name || !role) {
        return res.status(400).json({
            success: false,
            error: 'Nom et role requis'
        });
    }

    if (!process.env.DATABASE_URL) {
        return res.json({
            success: false,
            error: 'Base de données non configurée'
        });
    }

    try {
        const { Client } = require('pg');
        const client = new Client({
            connectionString: process.env.DATABASE_URL,
            ssl: { rejectUnauthorized: false }
        });
        await client.connect();

        await client.query('ALTER TABLE person_emails ADD COLUMN IF NOT EXISTS receives_for TEXT');

        const activeValue = is_active !== undefined ? is_active : true;
        // Si email n'est pas fourni (undefined) ou est vide, on met null pour l'INSERT
        // mais lors d'un UPDATE on préserve l'email existant
        const emailValue = email !== undefined ? (email || null) : null;
        const updateEmail = email !== undefined && email !== null && email !== '';

        // receives_for: tableau JSON de noms CSM, ou ["*"] pour tous. null = ne pas toucher à l'existant
        let receivesForValue = null;
        let updateReceivesFor = false;
        if (receives_for !== undefined) {
            updateReceivesFor = true;
            if (Array.isArray(receives_for)) {
                receivesForValue = JSON.stringify(receives_for);
            } else if (receives_for === null) {
                receivesForValue = null;
            } else {
                receivesForValue = String(receives_for);
            }
        }

        const result = await client.query(`
            INSERT INTO person_emails (name, email, role, is_active, receives_for, updated_at)
            VALUES ($1, $2, $3, $4, $6, NOW())
            ON CONFLICT (name)
            DO UPDATE SET 
                email = CASE WHEN $5 THEN $2 ELSE person_emails.email END,
                role = $3,
                is_active = $4,
                receives_for = CASE WHEN $7 THEN $6 ELSE person_emails.receives_for END,
                updated_at = NOW()
            RETURNING *
        `, [name, emailValue, role, activeValue, updateEmail, receivesForValue, updateReceivesFor]);

        await client.end();

        log('API', `✅ Email sauvegardé pour ${name} (${role})`);

        res.json({
            success: true,
            person: result.rows[0]
        });
    } catch (error) {
        log('API', `❌ Erreur sauvegarde person_email: ${error.message}`);
        
        // Message plus utile si la table n'existe pas
        let errorMessage = error.message;
        if (error.message.includes('relation') && error.message.includes('does not exist')) {
            errorMessage = 'La table person_emails n\'existe pas. Veuillez exécuter le script database/create-all-tables.sql';
        }
        
        res.status(500).json({
            success: false,
            error: errorMessage,
            hint: 'Table manquante? Exécutez: node database/deploy.js'
        });
    }
});

// Récupérer les personnes (commerciaux et CSM)
// Par défaut: retourne depuis la base + détecte depuis les alertes actuelles (rapide)
// Avec ?refresh=1: détecte aussi depuis Trello (plus lent mais complet)
app.get('/api/persons-detected', async (req, res) => {
    const refresh = req.query.refresh === '1';
    log('API', `🔄 /api/persons-detected called (refresh=${refresh})`);

    try {
        let commercials = new Set();
        let csms = new Set();
        let existingPersons = [];

        // 1. Toujours récupérer les personnes déjà en base (rapide)
        try {
            if (process.env.DATABASE_URL) {
                const { Client } = require('pg');
                const client = new Client({
                    connectionString: process.env.DATABASE_URL,
                    ssl: { rejectUnauthorized: false }
                });
                await client.connect();
                // Récupérer TOUTES les personnes (actives ET inactives) avec is_active pour l'UI
                await client.query('ALTER TABLE person_emails ADD COLUMN IF NOT EXISTS receives_for TEXT');
                const result = await client.query('SELECT name, email, role, is_active, receives_for FROM person_emails ORDER BY role, name');
                existingPersons = result.rows;
                await client.end();
                
                // Ajouter uniquement les personnes ACTIVES aux sets de détection
                existingPersons.filter(p => p.role === 'commercial' && p.is_active).forEach(p => commercials.add(p.name));
                existingPersons.filter(p => p.role === 'csm' && p.is_active).forEach(p => csms.add(p.name));
                
                log('API', `✅ Base: ${existingPersons.length} personnes (${commercials.size} commerciaux, ${csms.size} CSM)`);
            }
        } catch (dbError) {
            log('API', `⚠️ Erreur base de données: ${dbError.message}`);
            // On continue avec des sets vides
        }

        // 2. Détecter depuis les alertes actuelles (rapide, utilise generateAlerts directement)
        try {
            log('API', '🔍 Récupération Trello pour détection...');
            const trelloUrl = `${NOVA_URL_PROD}/api/trello?api_key=${NOVA_API_KEY}&cache=1`;
            const trelloResponse = await fetch(trelloUrl, { timeout: 30000 });
            
            log('API', `📥 Trello response: ${trelloResponse.status}`);
            
            if (trelloResponse.ok) {
                const trelloRawData = await trelloResponse.json();
                log('API', `📊 Trello data received, lanes: ${trelloRawData?.data?.lanes?.length || trelloRawData?.lanes?.length || 0}`);
                
                const trelloData = { data: trelloRawData };
                
                // Générer les alertes directement
                log('API', '🔄 Calling generateAlerts...');
                const allAlerts = generateAlerts(trelloData);
                log('API', `✅ generateAlerts returned ${allAlerts.length} alerts`);
                
                // Filtrer uniquement les alertes Commerce (non-programmable, critical/urgent)
                const commerceAlerts = allAlerts.filter(a => 
                    a.type === 'launch' && 
                    a.subtype === 'non-programmable-late' && 
                    (a.criticality === 'critical' || a.criticality === 'urgent')
                );
                
                log('API', `🎯 Commerce alerts (critical/urgent): ${commerceAlerts.length}`);
                
                for (const alert of commerceAlerts) {
                    const card = alert.card;
                    if (card?.commercial && card.commercial !== 'Aucun') {
                        commercials.add(card.commercial);
                    }
                    if (card?.accountManager && card.accountManager !== 'Aucun') {
                        const csmList = card.accountManager.split(',').map(s => s.trim()).filter(s => s);
                        for (const csm of csmList) {
                            csms.add(csm);
                        }
                    }
                }
                
                log('API', `✅ Détecté ${commercials.size} commerciaux, ${csms.size} CSM`);
            } else {
                log('API', `❌ Trello API error: ${trelloResponse.status}`);
            }
        } catch (alertsError) {
            log('API', `❌ Erreur détection alertes: ${alertsError.message}`);
            log('API', alertsError.stack);
            // On continue quand même avec ce qu'on a
        }

        // 3. Si refresh=1, aussi détecter depuis Trello (plus complet)
        if (refresh) {
            try {
                const url = `${NOVA_URL_PROD}/api/trello?api_key=${NOVA_API_KEY}&cache=1`;
                const trelloResponse = await fetch(url, { timeout: 25000 });

                if (!trelloResponse.ok) {
                    throw new Error(`Trello API error: ${trelloResponse.status}`);
                }

                const trelloData = await trelloResponse.json();
                const lanes = trelloData?.data?.lanes || trelloData?.lanes || [];

                for (const lane of lanes) {
                    for (const card of (lane.cards || [])) {
                        if (card.commercial && card.commercial !== 'Aucun') {
                            commercials.add(card.commercial);
                        }
                        if (card.accountManager && card.accountManager !== 'Aucun') {
                            const csmList = card.accountManager.split(',').map(s => s.trim()).filter(s => s);
                            for (const csm of csmList) {
                                csms.add(csm);
                            }
                        }
                    }
                }
            } catch (trelloError) {
                log('API', `⚠️ Erreur Trello lors du refresh: ${trelloError.message}`);
                // On continue avec ce qu'on a déjà
            }
        }

        const commercialsArray = Array.from(commercials).sort();
        const csmsArray = Array.from(csms).sort();
        
        log('API', `✅ Réponse: ${commercialsArray.length} commerciaux, ${csmsArray.length} CSM, ${existingPersons.length} en base`);

        res.json({
            success: true,
            commercials: commercialsArray,
            csms: csmsArray,
            existing: existingPersons,
            refreshed: refresh,
            source: refresh ? 'trello+alerts+base' : 'alerts+base',
            debug: {
                commercialCount: commercialsArray.length,
                csmCount: csmsArray.length,
                existingCount: existingPersons.length
            }
        });
    } catch (error) {
        log('API', `❌ Erreur critique dans /api/persons-detected: ${error.message}`);
        log('API', error.stack);
        // Même en cas d'erreur globale, on retourne une réponse valide avec les données de base si on les a
        res.json({
            success: true,
            commercials: [],
            csms: [],
            existing: [],
            refreshed: false,
            source: 'error-fallback',
            error: error.message
        });
    }
});

// Endpoint pour tester l'envoi d'email Commerce
app.post('/api/test-commerce-email', async (req, res) => {
    try {
        const { emails, mode, testPerson } = req.body;

        if (!emails && mode !== 'individual') {
            return res.status(400).json({
                success: false,
                error: 'Emails requis ou mode individual requis'
            });
        }

        // Importer et appeler la fonction d'envoi
        const { sendCommerceAlertsEmail, previewCommerceEmails } = require('./services/slack-scheduler');

        // Mode preview (sans envoi réel)
        if (mode === 'preview') {
            const preview = await previewCommerceEmails(emails);
            return res.json({
                success: true,
                mode: 'preview',
                preview
            });
        }

        // Mode test individuel
        if (mode === 'individual' && testPerson) {
            const preview = await previewCommerceEmails(null, testPerson);
            return res.json({
                success: true,
                mode: 'individual_preview',
                preview
            });
        }

        // Envoi réel de test (global)
        const originalEmails = process.env.COMMERCE_EMAIL_RECIPIENTS;
        process.env.COMMERCE_EMAIL_RECIPIENTS = emails;

        await sendCommerceAlertsEmail();

        process.env.COMMERCE_EMAIL_RECIPIENTS = originalEmails;

        res.json({
            success: true,
            message: 'Email de test envoyé',
            alertCount: 'Variable selon les alertes du jour'
        });
    } catch (error) {
        log('API', `❌ Erreur test email Commerce: ${error.message}`);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// Endpoint pour vider la table de programmation (RESET)
app.post('/api/programming-reset', sessionAuth, async (req, res) => {
    if (!process.env.DATABASE_URL) {
        return res.status(503).json({
            success: false,
            error: 'Database not configured'
        });
    }

    try {
        const { Client } = require('pg');
        const client = new Client({
            connectionString: process.env.DATABASE_URL,
            ssl: { rejectUnauthorized: false }
        });
        
        await client.connect();
        const result = await client.query('DELETE FROM campaign_programming');
        await client.end();
        
        log('API', `✅ Base vidée: ${result.rowCount} lignes supprimées`);
        
        res.json({
            success: true,
            message: `${result.rowCount} programmations supprimées`,
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        log('API', `❌ Erreur reset: ${error.message}`);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// ==================== DEBUG PROGRAMMING ====================
// Endpoint pour lancer le tracking manuellement
app.post('/api/debug/track-now', sessionAuth, async (req, res) => {
    try {
        const result = await trackProgramming();
        res.json({
            success: true,
            result,
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        log('API', `❌ Erreur tracking manuel: ${error.message}`);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// Debug endpoint pour voir les données brutes
app.get('/api/debug/programming', async (req, res) => {
    if (!process.env.DATABASE_URL) {
        return res.json({ success: false, error: 'Database not configured' });
    }

    try {
        const { Client } = require('pg');
        const client = new Client({
            connectionString: process.env.DATABASE_URL,
            ssl: { rejectUnauthorized: false }
        });
        
        await client.connect();
        
        // Récupérer toutes les données des 30 derniers jours
        const rawData = await client.query(`
            SELECT campaign_id, campaign_name, csm_name, trader_name, programmed_at, days_before_start
            FROM campaign_programming
            WHERE programmed_at >= NOW() - INTERVAL '30 days'
            ORDER BY programmed_at DESC
            LIMIT 50
        `);
        
        // Récupérer la vue
        const viewData = await client.query('SELECT * FROM v_programming_stats_30d');
        
        await client.end();
        
        res.json({
            success: true,
            rawData: rawData.rows,
            viewData: viewData.rows,
            count: rawData.rows.length
        });
    } catch (error) {
        log('API', `❌ Erreur debug: ${error.message}`);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// Vider la table de programmation (reset)
app.post('/api/reset/programming', async (req, res) => {
    if (!process.env.DATABASE_URL) {
        return res.json({ success: false, error: 'Database not configured' });
    }

    try {
        const { Client } = require('pg');
        const client = new Client({
            connectionString: process.env.DATABASE_URL,
            ssl: { rejectUnauthorized: false }
        });
        
        await client.connect();
        
        // Compter avant suppression
        const countBefore = await client.query('SELECT COUNT(*) FROM campaign_programming');
        
        // Vider la table
        await client.query('TRUNCATE TABLE campaign_programming');
        
        await client.end();
        
        log('API', `🗑️  Table campaign_programming vidée (${countBefore.rows[0].count} lignes supprimées)`);
        
        res.json({
            success: true,
            message: `Table vidée avec succès`,
            deletedCount: parseInt(countBefore.rows[0].count)
        });
    } catch (error) {
        log('API', `❌ Erreur reset: ${error.message}`);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// ==================== BENCHMARK MATCHING ====================
// Analyse des performances avec benchmarks
app.get('/api/performance-analysis', async (req, res) => {
    try {
        log('API', '🔍 Performance analysis requested');
        const performanceAnalyzer = require('./services/performance-analyzer');
        const env = req.query.env || 'preprod';
        const baseUrl = getBaseUrl(env);
        
        // Récupérer les données Trello
        const trelloResponse = await fetch(`${baseUrl}/api/trello/get-all-campaigns-data?env=${env}`);
        const trelloData = await trelloResponse.json();
        
        log('API', `✅ Trello data: ${trelloData?.data?.lanes?.length || 0} lanes`);
        
        // Récupérer les stats de campagne
        const statsResponse = await fetch(`${baseUrl}/api/campaign-stats/get-all-campaigns-stats?env=${env}`);
        const campaignStatsData = await statsResponse.json();
        
        log('API', `✅ Campaign stats: ${campaignStatsData?.data?.length || 0} campaigns`);
        
        if (!trelloData || !trelloData.data || !trelloData.data.lanes) {
            return res.json({ success: false, error: 'No Trello data' });
        }
        
        if (!campaignStatsData || !campaignStatsData.data) {
            return res.json({ success: false, error: 'No campaign stats data' });
        }
        
        // Récupérer toutes les cartes
        const allCards = [];
        for (const lane of trelloData.data.lanes) {
            allCards.push(...(lane.cards || []));
        }
        
        log('API', `📊 Analyzing ${allCards.length} cards`);
        
        // Analyser toutes les campagnes
        const alerts = performanceAnalyzer.analyzeAllCampaigns(allCards, campaignStatsData);
        
        log('API', `✅ Generated ${alerts.length} alerts`);
        
        // Grouper par sévérité
        const grouped = {
            critical: alerts.filter(a => a.severity === 'critical'),
            urgent: alerts.filter(a => a.severity === 'urgent'),
            attention: alerts.filter(a => a.severity === 'attention')
        };
        
        res.json({
            success: true,
            total: alerts.length,
            critical: grouped.critical.length,
            urgent: grouped.urgent.length,
            attention: grouped.attention.length,
            alerts: alerts.slice(0, 50) // Limiter à 50 pour la démo
        });
    } catch (error) {
        log('API', `❌ Erreur performance analysis: ${error.message}`);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Test du matching des benchmarks
app.get('/api/benchmark-test', async (req, res) => {
    try {
        const benchmarkMatcher = require('./services/benchmark-matcher');
        const trelloData = await getTrelloData();
        
        if (!trelloData || !trelloData.data || !trelloData.data.lanes) {
            return res.json({ success: false, error: 'No Trello data' });
        }
        
        const results = [];
        
        // Parcourir toutes les cartes
        for (const lane of trelloData.data.lanes) {
            for (const card of lane.cards || []) {
                const kpis = benchmarkMatcher.getCardKpis(card);
                
                if (kpis.length > 0) {
                    const cardResult = {
                        title: card.title,
                        trackerId: card.trackerId,
                        kpis: []
                    };
                    
                    for (const kpi of kpis) {
                        const benchmark = benchmarkMatcher.findBenchmark(kpi.name, card);
                        cardResult.kpis.push({
                            name: kpi.name,
                            type: kpi.type,
                            benchmark: benchmark,
                            matched: !!benchmark
                        });
                    }
                    
                    results.push(cardResult);
                }
            }
        }
        
        res.json({
            success: true,
            totalCards: results.length,
            matched: results.filter(r => r.kpis.some(k => k.matched)).length,
            unmatched: results.filter(r => r.kpis.every(k => !k.matched)).length,
            results: results.slice(0, 20) // Limiter à 20 pour la démo
        });
    } catch (error) {
        log('API', `❌ Erreur benchmark test: ${error.message}`);
        res.status(500).json({ success: false, error: error.message });
    }
});

// ==================== CAMPAIGN COMMENTS ====================
// Récupérer tous les commentaires
app.get('/api/comments', async (req, res) => {
    if (!process.env.DATABASE_URL) {
        return res.json({ success: true, comments: [] });
    }

    try {
        const { Client } = require('pg');
        const client = new Client({
            connectionString: process.env.DATABASE_URL,
            ssl: { rejectUnauthorized: false }
        });
        
        await client.connect();
        const result = await client.query(
            'SELECT * FROM campaign_comments ORDER BY created_at DESC'
        );
        await client.end();
        
        // Formater les commentaires pour correspondre au format attendu
        const comments = result.rows.map(row => ({
            _id: row.id,
            content: row.comment_text,
            cardId: row.campaign_id,
            campaignName: row.campaign_name,
            author: { name: row.author || 'Anonyme' },
            createdAt: row.created_at,
            isAdx: false
        }));
        
        res.json({
            success: true,
            comments
        });
    } catch (error) {
        log('API', `❌ Erreur récupération commentaires: ${error.message}`);
        res.json({ success: true, comments: [] });
    }
});

// Récupérer le nombre de commentaires pour toutes les campagnes
app.get('/api/comments-count', async (req, res) => {
    if (!process.env.DATABASE_URL) {
        return res.json({ success: true, data: {} });
    }

    try {
        const { Client } = require('pg');
        const client = new Client({
            connectionString: process.env.DATABASE_URL,
            ssl: { rejectUnauthorized: false }
        });
        
        await client.connect();
        const result = await client.query(
            'SELECT campaign_id, COUNT(*) as count FROM campaign_comments GROUP BY campaign_id'
        );
        await client.end();
        
        // Convertir en objet { campaignId: count }
        const counts = {};
        result.rows.forEach(row => {
            counts[row.campaign_id] = parseInt(row.count);
        });
        
        res.json({
            success: true,
            data: counts
        });
    } catch (error) {
        log('API', `❌ Erreur récupération compteurs: ${error.message}`);
        res.json({ success: true, data: {} });
    }
});

// Récupérer les commentaires d'une campagne
app.get('/api/comments/:campaignId', async (req, res) => {
    if (!process.env.DATABASE_URL) {
        return res.status(503).json({
            success: false,
            error: 'Database not configured'
        });
    }

    try {
        const { campaignId } = req.params;
        const { Client } = require('pg');
        const client = new Client({
            connectionString: process.env.DATABASE_URL,
            ssl: { rejectUnauthorized: false }
        });
        
        await client.connect();
        const result = await client.query(
            'SELECT * FROM campaign_comments WHERE campaign_id = $1 ORDER BY created_at DESC',
            [campaignId]
        );
        await client.end();
        
        res.json({
            success: true,
            data: result.rows
        });
    } catch (error) {
        log('API', `❌ Erreur récupération commentaires: ${error.message}`);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// Ajouter un commentaire
app.post('/api/comments', async (req, res) => {
    if (!process.env.DATABASE_URL) {
        return res.status(503).json({
            success: false,
            error: 'Database not configured'
        });
    }

    try {
        const { campaignId, campaignName, commentText, author } = req.body;
        
        if (!campaignId || !commentText) {
            return res.status(400).json({
                success: false,
                error: 'campaignId and commentText are required'
            });
        }
        
        const { Client } = require('pg');
        const client = new Client({
            connectionString: process.env.DATABASE_URL,
            ssl: { rejectUnauthorized: false }
        });
        
        await client.connect();
        const result = await client.query(
            'INSERT INTO campaign_comments (campaign_id, campaign_name, comment_text, author) VALUES ($1, $2, $3, $4) RETURNING *',
            [campaignId, campaignName, commentText, author || 'Anonyme']
        );
        await client.end();
        
        res.json({
            success: true,
            data: result.rows[0]
        });
    } catch (error) {
        log('API', `❌ Erreur ajout commentaire: ${error.message}`);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// Modifier un commentaire
app.put('/api/comments/:commentId', async (req, res) => {
    if (!process.env.DATABASE_URL) {
        return res.status(503).json({
            success: false,
            error: 'Database not configured'
        });
    }

    try {
        const { commentId } = req.params;
        const { commentText } = req.body;
        
        if (!commentText) {
            return res.status(400).json({
                success: false,
                error: 'commentText is required'
            });
        }
        
        const { Client } = require('pg');
        const client = new Client({
            connectionString: process.env.DATABASE_URL,
            ssl: { rejectUnauthorized: false }
        });
        
        await client.connect();
        const result = await client.query(
            'UPDATE campaign_comments SET comment_text = $1 WHERE id = $2 RETURNING *',
            [commentText, commentId]
        );
        await client.end();
        
        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'Comment not found'
            });
        }
        
        res.json({
            success: true,
            data: result.rows[0]
        });
    } catch (error) {
        log('API', `❌ Erreur modification commentaire: ${error.message}`);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// Supprimer un commentaire
app.delete('/api/comments/:commentId', async (req, res) => {
    if (!process.env.DATABASE_URL) {
        return res.status(503).json({
            success: false,
            error: 'Database not configured'
        });
    }

    try {
        const { commentId } = req.params;
        
        const { Client } = require('pg');
        const client = new Client({
            connectionString: process.env.DATABASE_URL,
            ssl: { rejectUnauthorized: false }
        });
        
        await client.connect();
        const result = await client.query(
            'DELETE FROM campaign_comments WHERE id = $1 RETURNING *',
            [commentId]
        );
        await client.end();
        
        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'Comment not found'
            });
        }
        
        res.json({
            success: true,
            data: result.rows[0]
        });
    } catch (error) {
        log('API', `❌ Erreur suppression commentaire: ${error.message}`);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// ==================== NOVA API ====================
// Récupérer les noms de plusieurs campagnes Nova
app.post('/api/nova/campaigns/names', async (req, res) => {
    try {
        const { campaignIds } = req.body;
        
        if (!Array.isArray(campaignIds)) {
            return res.status(400).json({ success: false, error: 'campaignIds must be an array' });
        }

        const NOVA_URL = process.env.NOVA_URL_PROD;
        const NOVA_API_KEY = process.env.NOVA_API_KEY;

        if (!NOVA_URL || !NOVA_API_KEY) {
            return res.json({ success: true, campaigns: {} });
        }

        const names = {};
        
        // Récupérer les noms en parallèle
        await Promise.all(campaignIds.map(async (id) => {
            try {
                const url = `${NOVA_URL}/campaign/${id}?api_key=${NOVA_API_KEY}`;
                const response = await fetch(url);
                
                if (response.ok) {
                    const data = await response.json();
                    names[id] = data.campaignName || data.name || null;
                }
            } catch (error) {
                log('NOVA-API', `⚠️ Erreur campagne ${id}: ${error.message}`);
            }
        }));
        
        res.json({
            success: true,
            campaigns: names
        });
    } catch (error) {
        log('NOVA-API', `❌ Erreur récupération campagnes: ${error.message}`);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// ==================== ADX API ====================
const adxApi = require('./services/adx-api');

// Récupérer le nom d'une campagne ADX par son ID
app.get('/api/adx/campaign/:id', async (req, res) => {
    try {
        const campaignId = parseInt(req.params.id);
        if (isNaN(campaignId)) {
            return res.status(400).json({ success: false, error: 'Invalid campaign ID' });
        }

        const campaignName = await adxApi.getCampaignName(campaignId);
        
        res.json({
            success: true,
            campaignId,
            campaignName
        });
    } catch (error) {
        log('ADX-API', `❌ Erreur récupération campagne ${req.params.id}: ${error.message}`);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// Récupérer les noms de plusieurs campagnes ADX
app.post('/api/adx/campaigns/names', async (req, res) => {
    try {
        const { campaignIds } = req.body;
        
        if (!Array.isArray(campaignIds)) {
            return res.status(400).json({ success: false, error: 'campaignIds must be an array' });
        }

        const names = await adxApi.getCampaignNames(campaignIds);
        
        res.json({
            success: true,
            campaigns: names
        });
    } catch (error) {
        log('ADX-API', `❌ Erreur récupération campagnes: ${error.message}`);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// ==================== PROGRAMMING TRACKER ====================
// Tracking automatique : toutes les heures de 7h à 21h (Paris), pause 22h-7h
let trelloCache = null;

function getParisHour(date = new Date()) {
    return parseInt(new Intl.DateTimeFormat('en-US', {
        timeZone: 'Europe/Paris',
        hour: 'numeric',
        hour12: false
    }).format(date), 10);
}

function isTrackingWindowParis() {
    const hour = getParisHour();
    return hour >= 7 && hour <= 21;
}

async function runProgrammingTracking({ fresh = true } = {}) {
    if (!process.env.DATABASE_URL) {
        log('TRACKING', '⚠️  DATABASE_URL non configurée, tracking désactivé');
        return;
    }

    try {
        log('TRACKING', '🔍 Début du tracking des programmations...');

        // Toujours repartir d'un Trello frais pour un Actualiser / cron (évite snapshot périmé)
        if (fresh) trelloCache = null;
        
        // Récupérer les données Trello
        if (!trelloCache) {
            log('TRACKING', 'Récupération des données Trello...');
            const url = `${NOVA_URL_PROD}/api/trello?api_key=${NOVA_API_KEY}&cache=1`;
            const trelloResponse = await fetch(url, {
                timeout: FETCH_TIMEOUT
            });
            
            if (!trelloResponse.ok) {
                throw new Error(`HTTP ${trelloResponse.status}: ${trelloResponse.statusText}`);
            }
            
            trelloCache = await trelloResponse.json();
            
            // Log de la structure complète pour debug
            log('TRACKING', `Structure reçue:`, JSON.stringify(Object.keys(trelloCache || {})));
            
            // Adapter la structure selon ce qui est retourné
            let lanes = trelloCache?.data?.lanes || trelloCache?.lanes || [];
            const totalCards = lanes.reduce((sum, lane) => sum + (lane.cards?.length || 0), 0);
            
            log('TRACKING', `✅ ${totalCards} cartes récupérées dans ${lanes.length} lanes`);
        }

        // Lancer le tracking des changements de statut (nouvelle logique)
        const statusTracker = new StatusTracker(process.env.DATABASE_URL);
        const statusResults = await statusTracker.trackStatusChanges(trelloCache);
        
        log('TRACKING', `✅ Tracking statuts: ${statusResults.changes} changements, ${statusResults.newProgrammable} nouvelles campagnes programmables`);
        
        // Garder aussi l'ancien tracking pour compatibilité
        const tracker = new ProgrammingTracker(process.env.DATABASE_URL);
        const results = await tracker.trackProgramming(trelloCache);
        
        log('TRACKING', `✅ Tracking programmation: ${results.new} nouvelles programmations détectées (${results.total} total)`);

        // Nouveau système fiable (snapshots + events)
        const campaignTracker = new CampaignTracker(process.env.DATABASE_URL);
        const eventResults = await campaignTracker.trackChanges(trelloCache);
        log('TRACKING', `✅ Campaign events: ${eventResults.total} campagnes, ${eventResults.events} events (${eventResults.discovered} nouvelles, ${eventResults.skipped} inchangées)`);
        
        // Réinitialiser le cache
        trelloCache = null;

    } catch (error) {
        log('TRACKING', '❌ Erreur lors du tracking:', error.message);
    }
}

// Planifier le tracking : chaque heure à :00 entre 7h et 21h (heure Paris)
function startTrackingScheduler() {
    cron.schedule('0 7-21 * * *', () => {
        log('TRACKING', '🕐 Déclenchement horaire (7h-21h Paris)');
        runProgrammingTracking();
    }, { timezone: 'Europe/Paris' });

    log('TRACKING', '✅ Scheduler tracking activé — toutes les heures de 7h à 21h (Paris), pause 22h-7h');
}

// Fonction pour initialiser la base de données
async function initializeDatabase() {
    if (!process.env.DATABASE_URL) {
        log('DB', '⚠️ DATABASE_URL non configurée - Pas d\'initialisation BDD');
        return;
    }

    const { Client } = require('pg');
    const fs = require('fs');
    
    try {
        log('DB', '🔧 Initialisation de la base de données...');
        const client = new Client({
            connectionString: process.env.DATABASE_URL,
            ssl: { rejectUnauthorized: false }
        });
        
        await client.connect();
        
        // Lire et exécuter create-all-tables.sql (contient TOUTES les tables à jour)
        const sqlScript = fs.readFileSync(path.join(__dirname, 'database', 'create-all-tables.sql'), 'utf8');
        
        // Exécuter instruction par instruction pour éviter les erreurs bloquantes
        const statements = sqlScript
            .split(';')
            .map(s => s.trim())
            .filter(s => s.length > 0 && !s.startsWith('--'));
        
        let ok = 0, skipped = 0;
        for (const stmt of statements) {
            try {
                await client.query(stmt);
                ok++;
            } catch (err) {
                skipped++;
            }
        }
        
        await client.end();
        log('DB', `✅ Base de données initialisée (${ok} instructions OK, ${skipped} ignorées)`);
    } catch (error) {
        log('DB', `❌ Erreur lors de l\'initialisation: ${error.message}`);
    }
}

// Démarrage du serveur
app.listen(PORT, async () => {
    console.log(`
╔═══════════════════════════════════════════════════════╗
║         🚨 Alerting E-Novate - Server Started         ║
╠═══════════════════════════════════════════════════════╣
║  Port: ${PORT.toString().padEnd(46)}║
║  Environment: ${(process.env.NODE_ENV || 'development').padEnd(39)}║
║  API Key: ${(NOVA_API_KEY ? '✅ Configured' : '❌ Missing').padEnd(43)}║
║  Preprod URL: ${NOVA_URL_PREPROD.substring(0, 38).padEnd(39)}║
║  Programming: ${(process.env.DATABASE_URL ? '✅ Tracking (7h-21h/h)' : '❌ Disabled').padEnd(37)}║
╚═══════════════════════════════════════════════════════╝
    `);
    
    // Initialiser la base de données
    await initializeDatabase();

    try {
        const seed = await appUsers.ensureSeedAdmin();
        if (seed.seeded) {
            log('AUTH', `✅ Compte admin seed (${seed.mode}) — user=${process.env.APP_ADMIN_USER || 'admin'}`);
        } else {
            log('AUTH', `✅ Compte admin déjà présent (${seed.mode})`);
        }
    } catch (e) {
        log('AUTH', `⚠️ Seed admin: ${e.message}`);
    }
    
    // Lancer le tracking au démarrage si dans la fenêtre 7h-21h (Paris)
    if (process.env.DATABASE_URL) {
        setTimeout(() => {
            if (isTrackingWindowParis()) {
                runProgrammingTracking();
            } else {
                log('TRACKING', `⏸️ Hors fenêtre 7h-21h (Paris, actuellement ${getParisHour()}h) — prochain cycle au cron`);
            }
        }, 5000);
        startTrackingScheduler();
    }
    
    // Démarrer le scheduler Slack (si SLACK_WEBHOOK_URL existe)
    if (process.env.SLACK_WEBHOOK_URL) {
        startScheduler();
        log('SLACK', '✅ Scheduler Slack activé - Envoi quotidien à 8h30');
    } else {
        log('SLACK', '⚠️ SLACK_WEBHOOK_URL non configurée - Scheduler désactivé');
    }

    // Surveillance ADX /status toutes les minutes 7h-21h Paris
    adxStatus.startAdxStatusScheduler();

    // Auto Nova → OKMEL 3×/jour
    startStudioAutomationScheduler();

    // Snapshot Studio (temps en colonne) chaque heure 8–19h
    startStudioSnapshotScheduler();
});
