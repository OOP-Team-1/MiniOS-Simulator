import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { pipeline } from 'stream/promises';
import mongoose from 'mongoose';
import { assertValidUserId, assertSafeFilename } from '../config/paths.js';

const DEFAULT_BUCKET_NAME = 'disks';
const DEFAULT_KEY_PREFIX = 'minios-disks';
const DEFAULT_EXACT_IMAGE_BYTES = 16384; // matches FileSystem(32, 512, ...)
const DEFAULT_MAX_IMAGE_BYTES = 104857600; // 100 MiB fallback when DISK_IMAGE_BYTES is unset/0
const DEFAULT_SYNC_DEBOUNCE_MS = 3000;

let cachedDb = null;
let cachedBucketName = '';
let cachedBucket = null;

function getBucketName() {
    const raw = String(process.env.GRIDFS_BUCKET_NAME ?? DEFAULT_BUCKET_NAME).trim();
    return raw || DEFAULT_BUCKET_NAME;
}

function getKeyPrefix() {
    const cleaned = String(process.env.DISK_IMAGE_PREFIX ?? DEFAULT_KEY_PREFIX)
        .trim()
        .replace(/^\/+|\/+$/g, '');
    if (!cleaned || cleaned.includes('..') || cleaned.includes('\\')) {
        return DEFAULT_KEY_PREFIX;
    }
    return cleaned;
}

function getExpectedImageBytes() {
    const raw = process.env.DISK_IMAGE_BYTES;
    if (raw === undefined || String(raw).trim() === '') {
        return DEFAULT_EXACT_IMAGE_BYTES;
    }
    const parsed = Number.parseInt(String(raw).trim(), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function getDiskSyncDebounceMs() {
    return Math.max(250, Number.parseInt(process.env.DISK_SYNC_DEBOUNCE_MS, 10) || DEFAULT_SYNC_DEBOUNCE_MS);
}

export function isGridFsReady() {
    return mongoose.connection.readyState === 1 && Boolean(mongoose.connection.db);
}

function getBucket() {
    if (!isGridFsReady()) {
        throw new Error('MongoDB GridFS is not connected');
    }
    const db = mongoose.connection.db;
    const bucketName = getBucketName();
    if (cachedBucket && cachedDb === db && cachedBucketName === bucketName) {
        return cachedBucket;
    }
    cachedDb = db;
    cachedBucketName = bucketName;
    cachedBucket = new mongoose.mongo.GridFSBucket(db, { bucketName });
    return cachedBucket;
}

async function findLatestFile(bucket, key) {
    const docs = await bucket
        .find({ filename: key })
        .sort({ uploadDate: -1, _id: -1 })
        .limit(1)
        .toArray();
    return docs[0] || null;
}

async function computeFileSha256(filePath) {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    for await (const chunk of stream) {
        hash.update(chunk);
    }
    return hash.digest('hex');
}

function createConflictError(message) {
    const err = new Error(message);
    err.name = 'PreconditionFailed';
    err.statusCode = 412;
    err.$metadata = { httpStatusCode: 412 };
    return err;
}

export function buildUserDiskKey(userId, diskName = 'disk.img') {
    const safeUserId = assertValidUserId(userId);
    const safeDiskName = assertSafeFilename(diskName);
    return `${getKeyPrefix()}/users/${safeUserId}/${safeDiskName}`;
}

export async function pullDiskImage(key, localPath) {
    const bucket = getBucket();
    const latest = await findLatestFile(bucket, key);
    if (!latest) {
        return { pulled: false, etag: null, size: 0 };
    }

    const dir = path.dirname(localPath);
    await fs.promises.mkdir(dir, { recursive: true });
    const tmpPath = path.join(dir, `.${path.basename(localPath)}.${process.pid}.${Date.now()}.pull.tmp`);

    try {
        await pipeline(bucket.openDownloadStream(latest._id), fs.createWriteStream(tmpPath));
        await fs.promises.rename(tmpPath, localPath);
        const stat = await fs.promises.stat(localPath);
        return {
            pulled: true,
            etag: latest.metadata?.etag || null,
            size: stat.size
        };
    } catch (err) {
        try { await fs.promises.unlink(tmpPath); } catch { /* best effort */ }
        throw err;
    }
}

export async function pushDiskImage(key, localPath, { expectedEtag } = {}) {
    const bucket = getBucket();

    try {
        await fs.promises.stat(localPath);
    } catch (err) {
        if (err?.code === 'ENOENT') return null;
        throw err;
    }

    const dir = path.dirname(localPath);
    const tmpPath = path.join(dir, `.${path.basename(localPath)}.${process.pid}.${Date.now()}.push.tmp`);

    try {
        // Snapshot the file before hashing/streaming so we never read mid-write
        // while the C++ engine holds disk.img open.
        await fs.promises.copyFile(localPath, tmpPath);
        const snapshotStat = await fs.promises.stat(tmpPath);

        const exactBytes = getExpectedImageBytes();
        if (exactBytes > 0) {
            if (snapshotStat.size !== exactBytes) {
                throw new Error(`Disk image size mismatch (got ${snapshotStat.size}, expected ${exactBytes})`);
            }
        } else if (snapshotStat.size > DEFAULT_MAX_IMAGE_BYTES) {
            throw new Error(`Disk image exceeds max allowed size (${snapshotStat.size} > ${DEFAULT_MAX_IMAGE_BYTES})`);
        }

        const latest = await findLatestFile(bucket, key);
        const remoteEtag = latest?.metadata?.etag || null;
        if (expectedEtag && remoteEtag !== expectedEtag) {
            throw createConflictError('Remote disk image etag mismatch');
        }

        const etag = await computeFileSha256(tmpPath);
        if (remoteEtag && remoteEtag === etag) {
            return {
                etag,
                size: snapshotStat.size,
                skipped: true
            };
        }

        const uploadStream = bucket.openUploadStream(key, {
            metadata: {
                contentType: 'application/octet-stream',
                etag,
                sizeBytes: snapshotStat.size
            }
        });

        await pipeline(fs.createReadStream(tmpPath), uploadStream);

        // Best-effort cleanup of older GridFS versions for this key.
        try {
            const oldDocs = await bucket
                .find({ filename: key, _id: { $ne: uploadStream.id } })
                .toArray();
            for (const doc of oldDocs) {
                try {
                    await bucket.delete(doc._id);
                } catch (delErr) {
                    console.warn(`[GridFS] Failed to delete old disk doc ${doc._id}: ${delErr.message}`);
                }
            }
        } catch (listErr) {
            console.warn(`[GridFS] Failed to list old disk docs for ${key}: ${listErr.message}`);
        }

        return {
            etag,
            size: snapshotStat.size,
            skipped: false
        };
    } finally {
        try { await fs.promises.unlink(tmpPath); } catch { /* best effort */ }
    }
}
