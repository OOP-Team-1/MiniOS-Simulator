import User from '../models/User.js';
import { assertValidUserId } from '../config/paths.js';

// MongoDB-backed per-user virtual filesystem snapshot store.
// Zero files are written to the server's filesystem.

export function normalizeUser(user) {
    const raw = String(user ?? '').trim();
    const folded = raw.replace(/\s+/g, '_').replace(/[^a-zA-Z0-9_.-]/g, '_').replace(/^_+|_+$/g, '');
    return (folded || 'user').slice(0, 64);
}

// Returns { userId, user, updatedAt, snapshot } or null when missing.
export async function readVfs(userId) {
    try {
        const safeId = assertValidUserId(userId);
        const doc = await User.findById(safeId).select('+vfsSnapshot vfsUpdatedAt username').lean();
        if (doc && typeof doc.vfsSnapshot === 'string' && doc.vfsSnapshot.length > 0) {
            return {
                userId: safeId,
                user: normalizeUser(doc.username),
                updatedAt: doc.vfsUpdatedAt ? new Date(doc.vfsUpdatedAt).toISOString() : null,
                snapshot: doc.vfsSnapshot
            };
        }
    } catch (err) {
        console.error(`[VFS] Failed to read snapshot from MongoDB for ${userId}: ${err.message}`);
    }
    return null;
}

export async function writeVfs(userId, snapshot, username = '') {
    if (!snapshot || typeof snapshot !== 'string') return null;
    try {
        const safeId = assertValidUserId(userId);
        const now = new Date();
        await User.findByIdAndUpdate(safeId, {
            $set: {
                vfsSnapshot: snapshot,
                vfsUpdatedAt: now
            }
        });
        return {
            userId: safeId,
            user: normalizeUser(username),
            updatedAt: now.toISOString(),
            snapshot
        };
    } catch (err) {
        console.error(`[VFS] Failed to persist snapshot to MongoDB for ${userId}: ${err.message}`);
        return null;
    }
}

export function vfsRecordTimestamp(record) {
    const ms = Date.parse(record?.updatedAt ?? '');
    return Number.isFinite(ms) ? ms : 0;
}
