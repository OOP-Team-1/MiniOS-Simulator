import {
    attachSocket,
    detachSocket,
    sendCommand,
    loadUser,
    getActiveUser,
    markDiskDirty,
    requestFsExport
} from '../engine/processManager.js';
import { startAutoStep, stopAutoStep } from './simulationClock.js';
import { handleKernelCommand, isKernelCommand } from '../engine/shellBridge.js';

export function registerSocketEvents(io) {
    io.on('connection', async (socket) => {
        // userId and username ALWAYS come from the verified JWT attached by verifySocketJWT.
        const userId = String(socket.user._id);
        const username = String(socket.user.username);
        const room = `user:${userId}`;
        let disconnected = false;

        console.log(`[Socket.io] Client connected: ${socket.id} (user: ${username})`);
        socket.join(room);

        socket.on('disconnect', () => {
            disconnected = true;
            detachSocket(userId, socket.id).catch((err) => {
                console.error(`[Socket.io] Detach error for user ${userId}: ${err.message}`);
            });
        });

        // ── Persistent virtual filesystem ────────────────────────────────────
        // Ignores any client-supplied user/userId and uses the verified JWT user.
        socket.on('vfs:load', async (data) => {
            try {
                const result = await loadUser(
                    userId,
                    username,
                    data?.snapshot ?? null,
                    data?.snapshotUpdatedAt ?? null
                );
                socket.emit('vfs:loaded', result);
            } catch (err) {
                socket.emit('vfs:load_error', { message: err.message });
            }
        });

        // ── Real command prompt ──────────────────────────────────────────────
        socket.on('shell:exec', (data) => {
            if (!data) return;
            const command = String(data.command ?? '');
            if (!command.trim()) return;

            if (isKernelCommand(command)) {
                const result = handleKernelCommand(userId, command);
                if (result.handled) {
                    socket.emit('shell:result', {
                        command,
                        output: result.output ?? '',
                        cwdId: null,
                        cwd: null,
                        prompt: null,
                        kernel: true
                    });
                    return;
                }
            }

            const b64 = Buffer.from(command, 'utf-8').toString('base64');
            sendCommand(userId, `SHELL ${b64}`);
            markDiskDirty(userId);
        });

        // ── Keep the shell and the GUI on the same directory ─────────────────
        socket.on('cmd:set_cwd', (data) => {
            if (!data) return;
            const safeDirId = String(data.dirId ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
            if (safeDirId) {
                sendCommand(userId, `CWD ${safeDirId}`);
            }
        });

        // ── Editor file access ───────────────────────────────────────────────
        socket.on('cmd:file_content', (data) => {
            if (!data) return;
            const safeFileId = String(data.fileId ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
            if (safeFileId) {
                sendCommand(userId, `FILE_CONTENT ${safeFileId}`);
            }
        });

        socket.on('cmd:file_save', (data) => {
            if (!data) return;
            const safeRequestId = String(data.requestId ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
            const safeFileId = String(data.fileId ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
            const b64Content = Buffer.from(String(data.content ?? ''), 'utf-8').toString('base64');
            if (safeRequestId && safeFileId) {
                sendCommand(userId, `FILE_SAVE ${safeRequestId} ${safeFileId} ${b64Content}`);
                markDiskDirty(userId);
            }
        });

        // Report which user's filesystem is currently loaded (if any).
        socket.on('vfs:active', () => {
            socket.emit('vfs:active', { user: getActiveUser(userId) });
        });

        // ── Simulation controls ───────────────────────────────────────────────
        socket.on('cmd:step', () => sendCommand(userId, 'STEP'));
        socket.on('cmd:compact', () => sendCommand(userId, 'COMPACT'));
        socket.on('cmd:disk_compact', () => {
            sendCommand(userId, 'DISK_COMPACT');
            requestFsExport(userId);
        });
        socket.on('cmd:reset', () => {
            stopAutoStep(userId);
            sendCommand(userId, 'RESET');
            requestFsExport(userId);
        });
        socket.on('cmd:reset_stats', () => {
            sendCommand(userId, 'RESET_STATS');
        });
        socket.on('cmd:restart_run', () => {
            sendCommand(userId, 'RESTART_RUN');
        });
        socket.on('cmd:file_rename', (data) => {
            if (!data) return;
            const safeFileId = String(data.fileId ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
            const safeName = String(data.newName ?? '').replace(/[^a-zA-Z0-9_.\-]/g, '');
            if (safeFileId && safeName) {
                sendCommand(userId, `FILE_RENAME ${safeFileId} ${safeName}`);
                requestFsExport(userId);
            }
        });
        socket.on('cmd:set_scheduler', (data) => {
            if (!data) return;
            const allowed = ['FCFS', 'SJF', 'SRTF', 'PRIORITY', 'RR', 'CFS'];
            const type = String(data.type ?? '').toUpperCase();
            if (!allowed.includes(type)) return;

            if (type === 'RR') {
                const quantum = Math.max(1, parseInt(data.quantum, 10) || 2);
                sendCommand(userId, `SET_SCHEDULER RR ${quantum}`);
            } else if (type === 'CFS') {
                const latency = Math.min(1000, Math.max(1, Number(data.targetLatency) || 24));
                const granularity = Math.min(latency, Math.max(1, Number(data.minGranularity) || 3));
                sendCommand(userId, `SET_SCHEDULER CFS ${latency} ${granularity}`);
            } else {
                sendCommand(userId, `SET_SCHEDULER ${type}`);
            }
        });
        socket.on('cmd:set_alloc', (data) => {
            if (!data) return;
            const allowed = ['FirstFit', 'BestFit', 'WorstFit'];
            const type = String(data.type ?? '');
            if (!allowed.includes(type)) return;
            sendCommand(userId, `SET_ALLOC ${type}`);
        });
        socket.on('cmd:set_page_policy', (data) => {
            if (!data) return;
            const allowed = ['LRU', 'FIFO'];
            const policy = String(data.policy ?? '').toUpperCase();
            if (!allowed.includes(policy)) return;
            sendCommand(userId, `SET_PAGE_POLICY ${policy}`);
        });
        socket.on('cmd:access_mem', (data) => {
            if (!data) return;
            const safePID = String(data.pid ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
            const addr = parseInt(data.logicalAddress, 10) || 0;
            if (safePID) {
                sendCommand(userId, `ACCESS_MEM ${safePID} ${addr}`);
            }
        });

        // ── Process creation ──────────────────────────────────────────────────
        socket.on('cmd:add_process', (data) => {
            if (!data) return;
            const { name, priority, arrival, burst, memory, weight } = data;

            const safeName = String(name ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
            const p = parseInt(priority, 10) || 1;
            const a = parseInt(arrival, 10) || 0;
            const b = parseInt(burst, 10) || 1;
            const m = parseInt(memory, 10) || 1;
            const w = Math.min(100, Math.max(1, parseInt(weight, 10) || 10));

            if (safeName && b > 0 && m > 0) {
                sendCommand(userId, `ADD ${safeName} ${p} ${a} ${b} ${m} ${w}`);
            }
        });

        // ── Process termination ───────────────────────────────────────────────
        socket.on('cmd:kill_process', (data) => {
            if (!data) return;
            const safePID = String(data.pid ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
            if (safePID) {
                sendCommand(userId, `KILL ${safePID}`);
            }
        });
        socket.on('cmd:remove_process', (data) => {
            if (!data) return;
            const safePID = String(data.pid ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
            if (safePID) {
                sendCommand(userId, `REMOVE ${safePID}`);
            }
        });

        // ── Directory operations ──────────────────────────────────────────────
        socket.on('cmd:dir_create', (data) => {
            if (!data) return;
            const { name, parentDirId } = data;
            const safeName = String(name ?? '').replace(/[^a-zA-Z0-9_.\-]/g, '');
            const safeParent = parentDirId ? String(parentDirId).replace(/[^a-zA-Z0-9_-]/g, '') : '';

            if (safeName) {
                sendCommand(userId, safeParent ? `DIR_CREATE ${safeName} ${safeParent}` : `DIR_CREATE ${safeName}`);
                requestFsExport(userId);
            }
        });
        socket.on('cmd:dir_delete', (data) => {
            if (!data) return;
            const safeDirId = String(data.dirId ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
            if (safeDirId) {
                sendCommand(userId, `DIR_DELETE ${safeDirId}`);
                requestFsExport(userId);
            }
        });
        socket.on('cmd:dir_rename', (data) => {
            if (!data) return;
            const safeDirId = String(data.dirId ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
            const safeName = String(data.newName ?? '').replace(/[^a-zA-Z0-9_.\-]/g, '');
            if (safeDirId && safeName) {
                sendCommand(userId, `DIR_RENAME ${safeDirId} ${safeName}`);
                requestFsExport(userId);
            }
        });
        socket.on('cmd:dir_move', (data) => {
            if (!data) return;
            const safeDirId = String(data.dirId ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
            const safeNewParent = String(data.newParentDirId ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
            if (safeDirId && safeNewParent) {
                sendCommand(userId, `DIR_MOVE ${safeDirId} ${safeNewParent}`);
                requestFsExport(userId);
            }
        });

        // ── File system operations ────────────────────────────────────────────
        socket.on('cmd:file_create', (data) => {
            if (!data) return;
            const { ownerPID, name, sizeInBlocks, dirId } = data;

            const safePID = String(ownerPID ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
            const safeName = String(name ?? '').replace(/[^a-zA-Z0-9_.\-]/g, '');
            const safeBlocks = parseInt(sizeInBlocks, 10);
            const safeDirId = dirId ? String(dirId).replace(/[^a-zA-Z0-9_-]/g, '') : '';

            if (safePID && safeName && safeBlocks > 0) {
                sendCommand(
                    userId,
                    safeDirId
                        ? `FILE_CREATE ${safePID} ${safeName} ${safeBlocks} ${safeDirId}`
                        : `FILE_CREATE ${safePID} ${safeName} ${safeBlocks}`
                );
                requestFsExport(userId);
            }
        });
        socket.on('cmd:file_delete', (data) => {
            if (!data) return;
            const safeFileId = String(data.fileId ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
            if (safeFileId) {
                sendCommand(userId, `FILE_DELETE ${safeFileId}`);
                requestFsExport(userId);
            }
        });
        socket.on('cmd:file_move', (data) => {
            if (!data) return;
            const safeFileId = String(data.fileId ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
            const safeNewDirId = String(data.newDirId ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
            if (safeFileId && safeNewDirId) {
                sendCommand(userId, `FILE_MOVE ${safeFileId} ${safeNewDirId}`);
                requestFsExport(userId);
            }
        });
        socket.on('cmd:file_open', (data) => {
            if (!data) return;
            const safeFileId = String(data.fileId ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
            const safePID = String(data.byPID ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
            if (safeFileId && safePID) {
                sendCommand(userId, `FILE_OPEN ${safeFileId} ${safePID}`);
            }
        });
        socket.on('cmd:file_close', (data) => {
            if (!data) return;
            const safeFileId = String(data.fileId ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
            const safePID = String(data.byPID ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
            if (safeFileId && safePID) {
                sendCommand(userId, `FILE_CLOSE ${safeFileId} ${safePID}`);
            }
        });
        socket.on('cmd:file_read', (data) => {
            if (!data) return;
            const safeFileId = String(data.fileId ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
            const safePID = String(data.byPID ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
            if (safeFileId && safePID) {
                sendCommand(userId, `FILE_READ ${safeFileId} ${safePID}`);
            }
        });
        socket.on('cmd:file_write', (data) => {
            if (!data) return;
            const safeFileId = String(data.fileId ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
            const safePID = String(data.byPID ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
            const b64Content = Buffer.from(String(data.content ?? ''), 'utf-8').toString('base64');
            if (safeFileId && safePID) {
                sendCommand(userId, `FILE_WRITE ${safeFileId} ${safePID} ${b64Content}`);
                requestFsExport(userId);
            }
        });
        socket.on('cmd:file_append', (data) => {
            if (!data) return;
            const safeFileId = String(data.fileId ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
            const safePID = String(data.byPID ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
            const b64Content = Buffer.from(String(data.content ?? ''), 'utf-8').toString('base64');
            if (safeFileId && safePID) {
                sendCommand(userId, `FILE_APPEND ${safeFileId} ${safePID} ${b64Content}`);
                requestFsExport(userId);
            }
        });

        // ── Timer controls ────────────────────────────────────────────────────
        socket.on('timer:start', (data) => startAutoStep(userId, data?.intervalMs));
        socket.on('timer:pause', () => stopAutoStep(userId));
        socket.on('timer:set_speed', (data) => startAutoStep(userId, data?.intervalMs));

        try {
            await attachSocket(userId, username, socket.id);
            if (disconnected) {
                await detachSocket(userId, socket.id);
                return;
            }
            sendCommand(userId, 'STATE');
        } catch (err) {
            console.error(`[Socket.io] Failed to start session for user ${userId}: ${err.message}`);
            socket.emit('engine:command_error', {
                message: 'Failed to initialize your OS session.',
                timestamp: new Date().toISOString()
            });
        }
    });
}
