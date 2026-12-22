import express from 'express';
import http from 'http';
import { Server } from 'socket.io';
import cors from 'cors';
import cookieParser from 'cookie-parser';

import { connectDB, disconnectDB, validateAuthEnv } from './config/db.js';
import healthRoutes from './routes/healthRoutes.js';
import authRoutes from './routes/authRoutes.js';
import simulationRoutes from './routes/simulationRoutes.js';
import { verifySocketJWT } from './middleware/auth.js';
import {
    registerEngineHandlers,
    sendCommand,
    shutdownAllSessions,
    markDiskDirty
} from './engine/processManager.js';
import { registerSocketEvents } from './sockets/socketHandler.js';
import { writeVfs } from './storage/vfsStore.js';

// Fail fast on missing required auth environment variables.
validateAuthEnv();

const app = express();
const server = http.createServer(app);

if (process.env.NODE_ENV === 'production') {
    app.set('trust proxy', 1);
}

function buildAllowedOrigins() {
    const origins = new Set();
    const rawList = String(process.env.CORS_ORIGINS ?? '').split(',');
    if (process.env.FRONTEND_URL) {
        rawList.push(process.env.FRONTEND_URL);
    }

    for (const entry of rawList) {
        const cleaned = entry.trim().replace(/\/$/, '');
        if (!cleaned || cleaned === '*') continue;
        origins.add(cleaned);
    }

    if (process.env.NODE_ENV !== 'production') {
        origins.add('http://localhost:5173');
        origins.add('http://localhost:3000');
    }

    return origins;
}

const allowedOrigins = buildAllowedOrigins();
const corsOriginCallback = (origin, callback) => {
    if (!origin) return callback(null, true);
    const normalized = origin.replace(/\/$/, '');
    if (allowedOrigins.has(normalized)) {
        return callback(null, true);
    }
    return callback(new Error(`Origin not allowed by CORS: ${origin}`));
};

app.use(cors({
    origin: corsOriginCallback,
    credentials: true
}));
app.use(cookieParser());
app.use(express.json());

app.use('/api', healthRoutes);
app.use('/api', authRoutes);
app.use('/api', simulationRoutes);

const io = new Server(server, {
    cors: {
        origin: corsOriginCallback,
        methods: ['GET', 'POST'],
        credentials: true
    }
});

// Authenticate every Socket.IO connection before joining any room or spawning an engine.
io.use(verifySocketJWT);

// Register shared engine output handlers scoped strictly to room `user:${userId}`.
registerEngineHandlers({
    onTelemetry: (userId, telemetry) => {
        io.to(`user:${userId}`).emit('telemetry:update', telemetry);
    },

    onError: (userId, errorData) => {
        io.to(`user:${userId}`).emit('engine:error', errorData);
    },

    onRestart: (userId) => {
        io.to(`user:${userId}`).emit('engine:restarted', {
            message: 'Engine crashed and is restarting. State has been reset.',
            timestamp: new Date().toISOString()
        });
    },

    onReadResult: (userId, readResult) => {
        const decoded = readResult.ok
            ? Buffer.from(readResult.content, 'base64').toString('utf-8')
            : null;

        io.to(`user:${userId}`).emit('file:read_result', {
            fileId: readResult.fileId,
            pid: readResult.pid,
            ok: readResult.ok,
            content: decoded
        });
    },

    onEngineError: (userId, engineError) => {
        io.to(`user:${userId}`).emit('engine:command_error', {
            message: engineError.message,
            timestamp: new Date().toISOString()
        });
    },

    onFsExport: (userId, { user, snapshotText }) => {
        if (!String(user ?? '').trim()) return;
        writeVfs(userId, snapshotText, user).catch((err) => {
            console.error(`[VFS] Async persist error for ${userId}: ${err.message}`);
        });
        markDiskDirty(userId);
        io.to(`user:${userId}`).emit('vfs:snapshot', { userId, user, snapshot: snapshotText });
        sendCommand(userId, 'STATE');
    },

    onShellResult: (userId, shellResult) => {
        io.to(`user:${userId}`).emit('shell:result', {
            command: shellResult.command,
            output: Buffer.from(shellResult.output || '', 'base64').toString('utf-8'),
            cwdId: shellResult.cwdId,
            cwd: shellResult.cwd,
            prompt: shellResult.prompt
                ? Buffer.from(shellResult.prompt, 'base64').toString('utf-8')
                : null
        });
    },

    onCwdResult: (userId, cwdResult) => {
        io.to(`user:${userId}`).emit('cwd:result', cwdResult);
    },

    onFileSaveResult: (userId, saveResult) => {
        io.to(`user:${userId}`).emit('file:save_result', saveResult);
    },

    onSyncWarning: (userId, warning) => {
        io.to(`user:${userId}`).emit('disk:sync_warning', {
            ...warning,
            timestamp: new Date().toISOString()
        });
    }
});

registerSocketEvents(io);

const PORT = process.env.PORT || 5000;

async function start() {
    console.log('Initializing OS Simulator Backend...');
    await connectDB();
    server.listen(PORT, () => {
        console.log('===========================================');
        console.log(`Backend server successfully running on port ${PORT}`);
        console.log(`Health Check: http://localhost:${PORT}/api/health`);
        console.log('===========================================');
    });
}

let shuttingDown = false;
const handleShutdown = async (signalOrCode = 'SIGTERM') => {
    if (shuttingDown) return;
    shuttingDown = true;
    const exitCode = typeof signalOrCode === 'number' ? signalOrCode : 0;
    console.log(`[Backend] Shutting down (${signalOrCode})...`);

    try {
        await new Promise((resolve) => io.close(() => resolve()));
    } catch { /* ignore */ }
    try {
        await shutdownAllSessions();
    } catch (err) {
        console.error('[Backend] Session shutdown error:', err.message);
    }
    try {
        await new Promise((resolve) => server.close(() => resolve()));
    } catch { /* ignore */ }
    try {
        await disconnectDB();
    } catch (err) {
        console.error('[Backend] DB disconnect error:', err.message);
    }

    process.exit(exitCode);
};

process.on('SIGINT', () => handleShutdown('SIGINT'));
process.on('SIGTERM', () => handleShutdown('SIGTERM'));
process.on('uncaughtException', (err) => {
    console.error('[Backend] Uncaught Exception:', err);
    handleShutdown(1);
});

start().catch((err) => {
    console.error('[Backend] Fatal startup error:', err.message);
    process.exit(1);
});
