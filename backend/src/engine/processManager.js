import fs from 'fs';
import { spawn } from 'child_process';
import {
    ENGINE_BINARY_PATH,
    assertValidUserId,
    getUserRuntimeDir,
    getUserDataDir,
    getUserDiskPath
} from '../config/paths.js';
import { createStreamParser } from './streamParser.js';
import { readVfs, writeVfs, vfsRecordTimestamp, normalizeUser } from '../storage/vfsStore.js';
import {
    isGridFsReady,
    buildUserDiskKey,
    pullDiskImage,
    pushDiskImage,
    getDiskSyncDebounceMs
} from '../storage/gridFsDiskStore.js';
import User from '../models/User.js';

// ---------------------------------------------------------------------------
// Per-user engine process lifecycle
//
// Every authenticated user gets their own isolated C++ engine process running
// with `cwd` set to an ephemeral scratch directory under os.tmpdir() so the
// engine's relative "data/disk.img" never writes persistent data to the server.
// All persistent state lives in MongoDB (User.vfsSnapshot + GridFS disk.img).
//
// Multiple sockets/tabs for the same userId are ref-counted and share that
// user's single engine process so they never race on the same disk.img file.
// ---------------------------------------------------------------------------

const SILENT_EXPORT_CMD = ' ';
const SILENT_EXPORT_B64 = Buffer.from(SILENT_EXPORT_CMD, 'utf-8').toString('base64');

const sessions = new Map();
let engineHandlers = {};

export function registerEngineHandlers(handlers = {}) {
    engineHandlers = { ...engineHandlers, ...handlers };
}

function getOrCreateSession(userId, username = '') {
    const safeId = assertValidUserId(userId);
    let session = sessions.get(safeId);
    if (!session) {
        const diskPath = getUserDiskPath(safeId, 'disk.img');
        session = {
            userId: safeId,
            username: normalizeUser(username),
            process: null,
            lastTelemetry: null,
            engineEverLoadedUser: false,
            isShuttingDown: false,
            isRestarting: false,
            socketIds: new Set(),
            autoRunInterval: null,
            startPromise: null,
            closingPromise: null,
            diskKey: buildUserDiskKey(safeId, 'disk.img'),
            diskPath,
            lastEtag: null,
            dirty: false,
            fsDirty: false,
            inFlight: false,
            syncTimer: null,
            pendingSilentShells: 0,
            vfsWritePromise: Promise.resolve(),
            exportWaiters: []
        };
        sessions.set(safeId, session);
    } else if (username) {
        session.username = normalizeUser(username);
    }
    return session;
}

export function getLatestTelemetry(userId) {
    const safeId = assertValidUserId(userId);
    return sessions.get(safeId)?.lastTelemetry ?? null;
}

export function getActiveUser(userId) {
    const safeId = assertValidUserId(userId);
    return sessions.get(safeId)?.username ?? null;
}

export function getSession(userId) {
    const safeId = assertValidUserId(userId);
    return sessions.get(safeId) ?? null;
}

async function persistDiskMeta(userId, { objectKey, sizeBytes, etag }, { expectedEtag } = {}) {
    try {
        const filter = { _id: userId };
        if (expectedEtag) {
            filter['diskMeta.etag'] = expectedEtag;
        }
        const updated = await User.findOneAndUpdate(
            filter,
            {
                $set: {
                    diskMeta: {
                        objectKey,
                        sizeBytes: Number(sizeBytes) || 0,
                        etag: etag || null,
                        lastSyncedAt: new Date()
                    }
                }
            },
            { returnDocument: 'after' }
        );
        if (!updated && expectedEtag) {
            return false;
        }
        return true;
    } catch (err) {
        console.error(`[GridFS] Failed to update User.diskMeta for ${userId}: ${err.message}`);
        return true;
    }
}

function spawnEngineForSession(session) {
    const runtimeDir = getUserRuntimeDir(session.userId);
    const dataDir = getUserDataDir(session.userId);
    fs.mkdirSync(dataDir, { recursive: true });

    if (process.platform !== 'win32' && fs.existsSync(ENGINE_BINARY_PATH)) {
        try { fs.chmodSync(ENGINE_BINARY_PATH, 0o755); } catch { /* best effort */ }
    }

    const child = spawn(ENGINE_BINARY_PATH, [], { cwd: runtimeDir });
    session.process = child;
    session.isShuttingDown = false;

    createStreamParser(child.stdout, {
        onTelemetry: (telemetry) => {
            session.lastTelemetry = telemetry;
            engineHandlers.onTelemetry?.(session.userId, telemetry);
        },
        onError: (errorData) => {
            engineHandlers.onError?.(session.userId, errorData);
        },
        onReadResult: (readResult) => {
            engineHandlers.onReadResult?.(session.userId, readResult);
        },
        onEngineError: (engineError) => {
            engineHandlers.onEngineError?.(session.userId, engineError);
        },
        onFsExport: (payload) => {
            // Never let a pre-load seed tree overwrite a user's saved files in MongoDB.
            if (!session.engineEverLoadedUser) return;
            const snapshotText = Buffer.from(payload.snapshot || '', 'base64').toString('utf-8');
            const writeTask = queueVfsWrite(session.userId, snapshotText, session.username);
            // Resolve any waiters (e.g. flushAndCloseSession) after MongoDB write completes.
            if (session.exportWaiters.length) {
                const waiters = session.exportWaiters.splice(0, session.exportWaiters.length);
                writeTask.finally(() => {
                    for (const resolve of waiters) resolve();
                });
            }
            session.fsDirty = false;
            engineHandlers.onFsExport?.(session.userId, {
                ...payload,
                user: session.username,
                snapshotText
            });
        },
        onShellResult: (result) => {
            if (session.pendingSilentShells > 0 && result?.command === SILENT_EXPORT_CMD) {
                session.pendingSilentShells -= 1;
                return;
            }
            engineHandlers.onShellResult?.(session.userId, result);
        },
        onCwdResult: (result) => {
            engineHandlers.onCwdResult?.(session.userId, result);
        },
        onFileSaveResult: (result) => {
            engineHandlers.onFileSaveResult?.(session.userId, result);
        }
    });

    child.stderr.on('data', (chunk) => {
        console.error(`[Engine:${session.userId} stderr] ${chunk.toString()}`);
    });

    child.on('error', (err) => {
        console.error(`[Engine:${session.userId}] Process error: ${err.message}`);
        engineHandlers.onEngineError?.(session.userId, { message: `Engine process error: ${err.message}` });
    });

    child.on('close', (code) => {
        console.log(`[Engine:${session.userId}] Process exited with code ${code}`);
        if (session.process === child) {
            session.process = null;
        }
        if (
            !session.isShuttingDown &&
            !session.isRestarting &&
            sessions.get(session.userId) === session &&
            session.socketIds.size > 0
        ) {
            engineHandlers.onRestart?.(session.userId);
            setTimeout(() => {
                if (
                    session.isShuttingDown ||
                    sessions.get(session.userId) !== session ||
                    session.socketIds.size === 0
                ) {
                    return;
                }
                spawnEngineForSession(session);
                scheduleUserReload(session, 600);
            }, 1000);
        }
    });

    // Prime initial telemetry for the new engine.
    setTimeout(() => {
        if (session.process === child && !session.isShuttingDown) {
            sendCommand(session.userId, 'STATE');
        }
    }, 300);
}

export async function startUserSession(userId, username = '', { pullRemote = true } = {}) {
    const session = getOrCreateSession(userId, username);

    if (session.closingPromise) {
        await session.closingPromise;
        return startUserSession(userId, username, { pullRemote });
    }

    if (session.process && !session.process.killed) {
        return session;
    }

    if (session.startPromise) {
        await session.startPromise;
        return session;
    }

    session.startPromise = (async () => {
        const dataDir = getUserDataDir(session.userId);
        fs.mkdirSync(dataDir, { recursive: true });

        if (pullRemote && isGridFsReady()) {
            session.diskKey = buildUserDiskKey(session.userId, 'disk.img');
            try {
                const pulled = await pullDiskImage(session.diskKey, session.diskPath);
                if (pulled.pulled) {
                    session.lastEtag = pulled.etag || null;
                    await persistDiskMeta(session.userId, {
                        objectKey: session.diskKey,
                        sizeBytes: pulled.size,
                        etag: session.lastEtag
                    });
                    console.log(`[GridFS] Pulled disk image for user ${session.userId} (${pulled.size} bytes).`);
                } else {
                    session.lastEtag = null;
                    console.log(`[GridFS] No remote disk image for user ${session.userId}; engine will initialize fresh disk.`);
                }
            } catch (err) {
                console.error(`[GridFS] Failed to pull disk image for user ${session.userId}: ${err.message}`);
                engineHandlers.onSyncWarning?.(session.userId, {
                    code: 'DISK_PULL_FAILED',
                    message: 'Could not load remote disk image; using local copy.'
                });
            }
        }

        if (session.isShuttingDown) return;
        spawnEngineForSession(session);
    })();

    try {
        await session.startPromise;
    } finally {
        session.startPromise = null;
    }

    return session;
}

export async function attachSocket(userId, username, socketId) {
    const session = getOrCreateSession(userId, username);
    session.socketIds.add(socketId);
    await startUserSession(userId, username, { pullRemote: true });
    return session;
}

export async function detachSocket(userId, socketId) {
    const safeId = assertValidUserId(userId);
    const session = sessions.get(safeId);
    if (!session) return { remainingSockets: 0 };

    session.socketIds.delete(socketId);
    const remainingSockets = session.socketIds.size;

    if (remainingSockets === 0) {
        await flushAndCloseSession(safeId);
    }

    return { remainingSockets };
}

export async function loadUser(userId, username, browserSnapshot = null, _browserUpdatedAt = null) {
    const safeId = assertValidUserId(userId);
    const session = await startUserSession(safeId, username, { pullRemote: true });
    const normalized = normalizeUser(username || session.username);
    session.username = normalized;

    // If this user's engine is already live and loaded (e.g. second tab opening),
    // never overwrite the live RAM filesystem with an older snapshot — just
    // emit the live state and sync it.
    if (session.engineEverLoadedUser && session.process && !session.process.killed) {
        requestFsExport(safeId);
        sendCommand(safeId, 'STATE');
        return { user: normalized, userId: safeId, source: 'live' };
    }

    session.engineEverLoadedUser = true;

    // MongoDB is the authoritative source of truth whenever present (avoids
    // browser clock skew letting an older IndexedDB copy overwrite MongoDB).
    const stored = await readVfs(safeId);
    let snapshotText = stored?.snapshot || null;
    let source = snapshotText ? 'server' : 'none';

    const hasBrowser = typeof browserSnapshot === 'string' && browserSnapshot.length > 0;
    if (!snapshotText && hasBrowser) {
        snapshotText = browserSnapshot;
        source = 'browser';
    }

    const payload = snapshotText
        ? Buffer.from(snapshotText, 'utf-8').toString('base64')
        : '-';

    sendCommand(safeId, `FS_LOAD ${normalized} ${payload}`);
    markDiskDirty(safeId);
    return { user: normalized, userId: safeId, source };
}

function scheduleUserReload(session, delayMs) {
    setTimeout(async () => {
        if (session.isShuttingDown || sessions.get(session.userId) !== session) return;
        if (!session.engineEverLoadedUser) return;

        try { await session.vfsWritePromise; } catch { /* best effort */ }
        const stored = await readVfs(session.userId);
        if (session.isShuttingDown || sessions.get(session.userId) !== session) return;
        const payload = stored?.snapshot
            ? Buffer.from(stored.snapshot, 'utf-8').toString('base64')
            : '-';
        sendCommand(session.userId, `FS_LOAD ${session.username} ${payload}`);
    }, delayMs);
}

export function sendCommand(userId, cmd) {
    const safeId = assertValidUserId(userId);
    const session = sessions.get(safeId);
    if (session?.process && session.process.stdin && session.process.stdin.writable) {
        try {
            session.process.stdin.write(`${cmd}\n`);
        } catch (err) {
            console.error(`[Engine:${safeId}] Stdin write error: ${err.message}`);
        }
    }
}

export function setUserAutoStep(userId, intervalMs = 1000) {
    const safeId = assertValidUserId(userId);
    const session = sessions.get(safeId);
    if (!session) return;

    if (session.autoRunInterval) {
        clearInterval(session.autoRunInterval);
    }

    const safeInterval = Math.max(100, Number.parseInt(intervalMs, 10) || 1000);
    session.autoRunInterval = setInterval(() => {
        if (session.isShuttingDown || sessions.get(safeId) !== session) {
            clearInterval(session.autoRunInterval);
            session.autoRunInterval = null;
            return;
        }
        sendCommand(safeId, 'STEP');
    }, safeInterval);
}

export function stopUserAutoStep(userId) {
    const safeId = assertValidUserId(userId);
    const session = sessions.get(safeId);
    if (!session) return;

    if (session.autoRunInterval) {
        clearInterval(session.autoRunInterval);
        session.autoRunInterval = null;
    }
}

export function markDiskDirty(userId) {
    const safeId = assertValidUserId(userId);
    const session = sessions.get(safeId);
    if (!session) return;

    session.dirty = true;
    if (!isGridFsReady()) return;

    if (session.syncTimer) {
        clearTimeout(session.syncTimer);
    }
    session.syncTimer = setTimeout(() => {
        session.syncTimer = null;
        flushUserDisk(safeId).catch((err) => {
            console.error(`[GridFS] Debounced flush failed for ${safeId}: ${err.message}`);
        });
    }, getDiskSyncDebounceMs());
}

export async function flushUserDisk(userId) {
    const safeId = assertValidUserId(userId);
    const session = sessions.get(safeId);
    if (!session || !isGridFsReady()) return;

    if (session.syncTimer) {
        clearTimeout(session.syncTimer);
        session.syncTimer = null;
    }

    // Serialize uploads per user; if a push is already running, leaving
    // dirty=true guarantees one trailing push once it finishes.
    if (session.inFlight) return;
    if (!session.dirty) return;

    session.inFlight = true;
    try {
        while (session.dirty) {
            session.dirty = false;
            const diskKey = session.diskKey || buildUserDiskKey(safeId, 'disk.img');
            session.diskKey = diskKey;
            const expectedEtag = session.lastEtag || undefined;

            try {
                const uploaded = await pushDiskImage(diskKey, session.diskPath, { expectedEtag });
                if (uploaded && !uploaded.skipped) {
                    const updatedMeta = await persistDiskMeta(
                        safeId,
                        {
                            objectKey: diskKey,
                            sizeBytes: uploaded.size,
                            etag: uploaded.etag
                        },
                        { expectedEtag }
                    );
                    if (!updatedMeta) {
                        console.warn(`[GridFS] Metadata etag conflict for user ${safeId}; skipping stale etag update.`);
                        engineHandlers.onSyncWarning?.(safeId, {
                            code: 'DISK_CONFLICT',
                            message: 'Your remote disk image was modified elsewhere. Local changes were not overwritten.'
                        });
                        break;
                    }
                    session.lastEtag = uploaded.etag || null;
                } else if (uploaded) {
                    session.lastEtag = uploaded.etag || session.lastEtag;
                }
            } catch (err) {
                const status = err?.statusCode ?? err?.$metadata?.httpStatusCode;
                if (status === 412 || err?.name === 'PreconditionFailed') {
                    console.warn(`[GridFS] Conflict (412) syncing disk for user ${safeId}; skipping overwrite.`);
                    engineHandlers.onSyncWarning?.(safeId, {
                        code: 'DISK_CONFLICT',
                        message: 'Your remote disk image was modified elsewhere. Local changes were not overwritten.'
                    });
                    break;
                }
                // Keep dirty=true on transient failures so the next save/flush retries.
                session.dirty = true;
                console.error(`[GridFS] Failed to push disk image for user ${safeId}: ${err.message}`);
                break;
            }
        }
    } finally {
        session.inFlight = false;
    }
}

function terminateChildProcess(session, timeoutMs = 1500) {
    const child = session.process;
    if (!child) return Promise.resolve();

    return new Promise((resolve) => {
        let settled = false;
        const done = () => {
            if (settled) return;
            settled = true;
            if (session.process === child) session.process = null;
            resolve();
        };

        child.once('close', done);
        const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch { /* ignore */ }
            done();
        }, timeoutMs);
        timer.unref?.();

        try {
            if (child.stdin && child.stdin.writable) {
                child.stdin.write('EXIT\n');
            }
        } catch { /* ignore */ }

        try {
            if (!child.killed) {
                child.kill();
            }
        } catch { /* ignore */ }
    });
}

export async function killUserEngine(userId) {
    const safeId = assertValidUserId(userId);
    const session = sessions.get(safeId);
    if (!session) return;

    session.isShuttingDown = true;
    stopUserAutoStep(safeId);
    await terminateChildProcess(session);
}

export function queueVfsWrite(userId, snapshotText, username = '') {
    const safeId = assertValidUserId(userId);
    const session = sessions.get(safeId);
    if (!session) {
        return writeVfs(safeId, snapshotText, username);
    }
    // Serialize writes per user so an older snapshot can never overwrite a newer one.
    session.vfsWritePromise = session.vfsWritePromise
        .catch(() => {})
        .then(() => writeVfs(safeId, snapshotText, username || session.username))
        .catch((err) => {
            console.error(`[VFS] Async persist error for ${safeId}: ${err.message}`);
            return null;
        });
    return session.vfsWritePromise;
}

export function requestFsExport(userId) {
    const safeId = assertValidUserId(userId);
    const session = sessions.get(safeId);
    if (!session || !session.engineEverLoadedUser || session.isShuttingDown) return;
    session.fsDirty = true;
    session.pendingSilentShells += 1;
    sendCommand(safeId, `SHELL ${SILENT_EXPORT_B64}`);
    markDiskDirty(safeId);
}

function waitForFsExport(session, timeoutMs = 2000) {
    if (!session.process || session.process.killed || !session.engineEverLoadedUser) {
        return Promise.resolve();
    }
    return new Promise((resolve) => {
        let settled = false;
        const done = () => {
            if (settled) return;
            settled = true;
            const idx = session.exportWaiters.indexOf(done);
            if (idx !== -1) session.exportWaiters.splice(idx, 1);
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(done, timeoutMs);
        timer.unref?.();
        session.exportWaiters.push(done);
        session.pendingSilentShells += 1;
        sendCommand(session.userId, `SHELL ${SILENT_EXPORT_B64}`);
    });
}

export async function flushAndCloseSession(userId) {
    const safeId = assertValidUserId(userId);
    const session = sessions.get(safeId);
    if (!session) return;

    if (session.closingPromise) {
        return session.closingPromise;
    }

    session.closingPromise = (async () => {
        stopUserAutoStep(safeId);

        if (session.syncTimer) {
            clearTimeout(session.syncTimer);
            session.syncTimer = null;
        }

        // Wait for any in-progress startup before flushing and terminating.
        if (session.startPromise) {
            try { await session.startPromise; } catch { /* ignore */ }
        }

        // Capture a final FS_EXPORT snapshot into MongoDB BEFORE killing C++.
        if (session.process && session.engineEverLoadedUser) {
            try {
                await waitForFsExport(session, 5000);
            } catch { /* best effort */ }
        }

        session.isShuttingDown = true;

        // Wait for any queued MongoDB VFS snapshot writes to finish.
        try {
            await session.vfsWritePromise;
        } catch { /* best effort */ }

        // Stop the C++ engine first so DiskStorage flushes and closes disk.img.
        await terminateChildProcess(session);

        // Flush any dirty changes to GridFS.
        await flushUserDisk(safeId);

        // Delete the ephemeral scratch directory so nothing stays on disk.
        try {
            await fs.promises.rm(getUserRuntimeDir(safeId), { recursive: true, force: true });
        } catch (err) {
            console.warn(`[Session] Failed to remove scratch dir for ${safeId}: ${err.message}`);
        }

        if (sessions.get(safeId) === session) {
            sessions.delete(safeId);
        }
    })();

    try {
        await session.closingPromise;
    } finally {
        session.closingPromise = null;
    }
}

export async function shutdownAllSessions() {
    const userIds = Array.from(sessions.keys());
    await Promise.allSettled(userIds.map((id) => flushAndCloseSession(id)));
}
