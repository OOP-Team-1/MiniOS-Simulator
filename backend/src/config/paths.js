import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import fs from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const candidates = [
    path.resolve(__dirname, '../../../engine/build/Release/main.exe'),
    path.resolve(__dirname, '../../../engine/build/Debug/main.exe'),
    path.resolve(__dirname, '../../../engine/build/main.exe'),
    path.resolve(__dirname, '../../../engine/build/main')
];

const existing = candidates
    .filter((p) => fs.existsSync(p))
    .sort((a, b) => {
        try {
            return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs;
        } catch {
            return 0;
        }
    });

export const ENGINE_BINARY_PATH = existing[0] || (process.platform === 'win32' ? candidates[2] : candidates[3]);

// Ephemeral per-session scratch directory in the OS temp folder (NOT inside
// the repo/server data directory). Each user's directory is deleted when their
// session closes after flushing disk.img to MongoDB GridFS.
export const SCRATCH_ROOT_DIR = path.resolve(os.tmpdir(), 'minios-sessions');

const OBJECT_ID_REGEX = /^[a-fA-F0-9]{24}$/;
const SAFE_FILENAME_REGEX = /^[a-zA-Z0-9._-]+$/;

export function assertValidUserId(userId) {
    const id = String(userId ?? '');
    if (!OBJECT_ID_REGEX.test(id)) {
        throw new Error('Invalid userId format');
    }
    return id;
}

export function assertSafeFilename(filename) {
    const name = String(filename ?? '');
    if (
        !name ||
        name === '.' ||
        name === '..' ||
        name.includes('..') ||
        name.includes('/') ||
        name.includes('\\') ||
        !SAFE_FILENAME_REGEX.test(name)
    ) {
        throw new Error('Invalid filename');
    }
    return name;
}

function resolveContained(baseDir, ...segments) {
    const resolvedBase = path.resolve(baseDir);
    const resolvedTarget = path.resolve(resolvedBase, ...segments);
    const rel = path.relative(resolvedBase, resolvedTarget);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error('Path traversal rejected');
    }
    return resolvedTarget;
}

export function getUserRuntimeDir(userId) {
    const safeId = assertValidUserId(userId);
    return resolveContained(SCRATCH_ROOT_DIR, safeId);
}

export function getUserDataDir(userId) {
    const userDir = getUserRuntimeDir(userId);
    return resolveContained(userDir, 'data');
}

export function getUserDiskPath(userId, diskName = 'disk.img') {
    const dataDir = getUserDataDir(userId);
    const safeName = assertSafeFilename(diskName);
    return resolveContained(dataDir, safeName);
}
