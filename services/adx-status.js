/**
 * Surveillance plateforme ADX (https://enovate.156th.com/status)
 * - OK si HTTP 200 + corps contenant "ALL STATUS OK"
 * - Slack traders uniquement sur transition (KO / retour OK), pas de spam
 */

const cron = require('node-cron');
const fetch = require('node-fetch');

const ADX_STATUS_URL = process.env.ADX_STATUS_URL || 'https://enovate.156th.com/status';
const CHECK_TIMEOUT_MS = 15000;

/** @type {'OK'|'KO'|'UNKNOWN'} */
let currentStatus = 'UNKNOWN';
let lastCheckedAt = null;
let lastError = null;
let lastBodySnippet = null;
let checkInFlight = false;

function log(message) {
    console.log(`[${new Date().toISOString()}] [ADX-STATUS] ${message}`);
}

function getState() {
    return {
        status: currentStatus,
        ok: currentStatus === 'OK',
        url: ADX_STATUS_URL,
        lastCheckedAt,
        lastError,
        lastBodySnippet
    };
}

async function probeAdx() {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS);

    try {
        const response = await fetch(ADX_STATUS_URL, {
            method: 'GET',
            signal: controller.signal,
            headers: { Accept: 'text/plain, */*' }
        });
        const body = await response.text();
        const snippet = String(body || '').slice(0, 200).trim();
        const ok = response.status === 200 && snippet.includes('ALL STATUS OK');

        return {
            ok,
            statusCode: response.status,
            body: snippet,
            error: ok ? null : (response.status !== 200
                ? `HTTP ${response.status}`
                : 'Corps sans "ALL STATUS OK"')
        };
    } catch (error) {
        return {
            ok: false,
            statusCode: null,
            body: null,
            error: error.name === 'AbortError' ? 'Timeout' : error.message
        };
    } finally {
        clearTimeout(timeout);
    }
}

async function sendTradersSlack(text) {
    const webhookUrl = process.env.SLACK_WEBHOOK_URL;
    if (!webhookUrl) {
        log('⚠️ SLACK_WEBHOOK_URL absente — notification Slack ignorée');
        return;
    }

    const response = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            text,
            blocks: [
                {
                    type: 'section',
                    text: { type: 'mrkdwn', text }
                }
            ]
        })
    });

    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Slack ${response.status}: ${errText}`);
    }
}

/**
 * @param {{ notify?: boolean }} opts notify=false pour un check silencieux (ex. 1er boot)
 */
async function checkAdxStatus({ notify = true } = {}) {
    if (checkInFlight) return getState();
    checkInFlight = true;

    try {
        const result = await probeAdx();
        const nextStatus = result.ok ? 'OK' : 'KO';
        const previous = currentStatus;

        lastCheckedAt = new Date().toISOString();
        lastError = result.error;
        lastBodySnippet = result.body;

        if (previous === nextStatus) {
            // Toujours KO → ne rien re-pousser sur Slack
            return getState();
        }

        currentStatus = nextStatus;
        log(`Transition ${previous} → ${nextStatus}` + (result.error ? ` (${result.error})` : ''));

        if (notify && previous !== 'UNKNOWN') {
            try {
                if (nextStatus === 'KO') {
                    await sendTradersSlack(`🚨 *ADX KO* — la plateforme ne répond plus correctement (\`${ADX_STATUS_URL}\`).`);
                    log('Slack traders: ADX KO envoyé');
                } else if (nextStatus === 'OK') {
                    await sendTradersSlack(`✅ *ADX OK* — la plateforme est de nouveau opérationnelle.`);
                    log('Slack traders: ADX OK envoyé');
                }
            } catch (slackErr) {
                log(`❌ Slack: ${slackErr.message}`);
            }
        } else if (notify && previous === 'UNKNOWN' && nextStatus === 'KO') {
            // Premier check déjà KO → alerter une fois
            try {
                await sendTradersSlack(`🚨 *ADX KO* — la plateforme ne répond plus correctement (\`${ADX_STATUS_URL}\`).`);
                log('Slack traders: ADX KO (état initial) envoyé');
            } catch (slackErr) {
                log(`❌ Slack: ${slackErr.message}`);
            }
        }

        return getState();
    } finally {
        checkInFlight = false;
    }
}

function isInCheckWindowParis(date = new Date()) {
    const parts = new Intl.DateTimeFormat('fr-FR', {
        timeZone: 'Europe/Paris',
        hour: 'numeric',
        hour12: false
    }).formatToParts(date);
    const hour = parseInt(parts.find(p => p.type === 'hour')?.value || '0', 10);
    return hour >= 7 && hour <= 21;
}

function startAdxStatusScheduler() {
    // Chaque minute de 7h à 21h (Paris), y compris 21h59
    cron.schedule('* 7-21 * * *', () => {
        checkAdxStatus({ notify: true }).catch(err => log(`Erreur check: ${err.message}`));
    }, { timezone: 'Europe/Paris' });

    log('✅ Scheduler ADX activé — check chaque minute de 7h à 21h (Paris)');

    if (isInCheckWindowParis()) {
        setTimeout(() => {
            checkAdxStatus({ notify: true }).catch(err => log(`Erreur check initial: ${err.message}`));
        }, 2000);
    } else {
        // Hors fenêtre : un check silencieux pour alimenter le badge dashboard
        setTimeout(() => {
            checkAdxStatus({ notify: false }).catch(err => log(`Erreur check hors fenêtre: ${err.message}`));
        }, 2000);
    }
}

module.exports = {
    getState,
    checkAdxStatus,
    startAdxStatusScheduler,
    isInCheckWindowParis,
    ADX_STATUS_URL
};
