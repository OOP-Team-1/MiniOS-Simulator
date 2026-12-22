import mongoose from 'mongoose';

export function validateAuthEnv() {
    const missing = [];
    if (!String(process.env.MONGODB_URI ?? '').trim()) missing.push('MONGODB_URI');
    if (!String(process.env.ACCESS_TOKEN_SECRET ?? '').trim()) missing.push('ACCESS_TOKEN_SECRET');
    if (!String(process.env.REFRESH_TOKEN_SECRET ?? '').trim()) missing.push('REFRESH_TOKEN_SECRET');

    if (missing.length > 0) {
        throw new Error(`Missing required environment variable(s): ${missing.join(', ')}`);
    }
}

export async function connectDB() {
    validateAuthEnv();

    mongoose.set('sanitizeFilter', true);

    const uri = process.env.MONGODB_URI.trim();
    const dbName = String(process.env.MONGODB_DB_NAME ?? 'minios').trim() || 'minios';

    await mongoose.connect(uri, { dbName });
    console.log(`[DB] Connected to MongoDB (db: ${dbName})`);
}

export async function disconnectDB() {
    if (mongoose.connection.readyState !== 0) {
        await mongoose.connection.close();
        console.log('[DB] MongoDB connection closed.');
    }
}
