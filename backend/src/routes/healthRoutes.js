import express from 'express';
import { isGridFsReady } from '../storage/gridFsDiskStore.js';

const router = express.Router();

// GET /api/health
// A simple health check to verify the Node.js server is active
router.get('/health', (req, res) => {
    res.status(200).json({
        status: 'UP',
        message: 'MiniOS Simulator Backend is running.',
        gridFsEnabled: true,
        storageReady: isGridFsReady(),
        timestamp: new Date().toISOString()
    });
});

export default router;
