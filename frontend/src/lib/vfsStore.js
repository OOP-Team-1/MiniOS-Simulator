import { idbGet, idbPut } from './idb';

// Browser-side mirror of a user's virtual filesystem snapshot.
// Strictly keyed by MongoDB `user._id` so multiple accounts never collide.

export async function saveBrowserSnapshot(userId, snapshot, username = '') {
    const id = String(userId ?? '').trim();
    if (!id || typeof snapshot !== 'string' || !snapshot) return;
    await idbPut('vfs', {
        id: `${id}:snapshot`,
        userId: id,
        user: String(username ?? '').trim(),
        snapshot,
        updatedAt: Date.now()
    });
}

export async function loadBrowserSnapshot(userId) {
    const id = String(userId ?? '').trim();
    if (!id) return null;
    const record = await idbGet('vfs', `${id}:snapshot`);
    return record?.snapshot || null;
}

export async function loadBrowserSnapshotRecord(userId) {
    const id = String(userId ?? '').trim();
    if (!id) return null;
    const record = await idbGet('vfs', `${id}:snapshot`);
    if (!record?.snapshot) return null;
    return { snapshot: record.snapshot, updatedAt: Number(record.updatedAt) || 0 };
}
