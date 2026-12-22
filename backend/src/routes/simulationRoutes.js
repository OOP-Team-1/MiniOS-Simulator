import express from 'express';
import { verifyJWT } from '../middleware/auth.js';
import {
    getLatestTelemetry,
    sendCommand,
    killUserEngine,
    startUserSession
} from '../engine/processManager.js';

const router = express.Router();

router.use(verifyJWT);

router.get('/state', (req, res) => {
    const userId = String(req.user._id);
    const telemetry = getLatestTelemetry(userId);
    if (!telemetry) {
        return res.status(503).json({ error: 'Engine telemetry not yet available' });
    }
    res.status(200).json(telemetry);
});

router.post('/step', (req, res) => {
    const userId = String(req.user._id);
    sendCommand(userId, 'STEP');
    res.status(200).json({ status: 'OK', message: 'Step command dispatched' });
});

router.post('/engine/stop', async (req, res) => {
    const userId = String(req.user._id);
    await killUserEngine(userId);
    res.status(200).json({ status: 'OK', message: 'Engine stopped' });
});

router.post('/engine/start', async (req, res) => {
    const userId = String(req.user._id);
    const username = req.user.username;
    await startUserSession(userId, username, { pullRemote: true });
    setTimeout(() => sendCommand(userId, 'STATE'), 200);
    res.status(200).json({ status: 'OK', message: 'Engine started' });
});

export default router;
