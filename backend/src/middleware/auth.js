import jwt from 'jsonwebtoken';
import User from '../models/User.js';
import { assertValidUserId } from '../config/paths.js';

function parseCookieHeader(header) {
    const cookies = {};
    if (!header || typeof header !== 'string') return cookies;
    for (const part of header.split(';')) {
        const idx = part.indexOf('=');
        if (idx === -1) continue;
        const key = part.slice(0, idx).trim();
        const rawVal = part.slice(idx + 1).trim();
        if (!key) continue;
        try {
            cookies[key] = decodeURIComponent(rawVal);
        } catch {
            cookies[key] = rawVal;
        }
    }
    return cookies;
}

function extractBearerToken(header) {
    if (!header || typeof header !== 'string') return null;
    if (!header.startsWith('Bearer ')) return null;
    const token = header.slice(7).trim();
    return token || null;
}

async function resolveUserFromAccessToken(token) {
    const decoded = jwt.verify(token, process.env.ACCESS_TOKEN_SECRET, {
        algorithms: ['HS256']
    });
    if (!decoded || decoded.type !== 'access') {
        const err = new Error('Invalid token type');
        err.name = 'JsonWebTokenError';
        throw err;
    }
    const userId = assertValidUserId(decoded.sub);
    const user = await User.findById(userId);
    if (!user) {
        const err = new Error('User not found');
        err.name = 'UserNotFoundError';
        throw err;
    }
    return user;
}

export async function verifyJWT(req, res, next) {
    const token = extractBearerToken(req.headers?.authorization) || req.cookies?.accessToken;
    if (!token) {
        return res.status(401).json({ error: 'Authentication required', code: 'TOKEN_MISSING' });
    }

    try {
        req.user = await resolveUserFromAccessToken(token);
        return next();
    } catch (err) {
        if (err?.name === 'TokenExpiredError') {
            return res.status(401).json({ error: 'Access token expired', code: 'TOKEN_EXPIRED' });
        }
        return res.status(401).json({ error: 'Invalid access token', code: 'TOKEN_INVALID' });
    }
}

export async function verifySocketJWT(socket, next) {
    const cookies = parseCookieHeader(socket.handshake.headers?.cookie);
    const authToken = typeof socket.handshake.auth?.token === 'string'
        ? socket.handshake.auth.token.trim()
        : null;
    const token = authToken || cookies.accessToken;

    if (!token) {
        console.warn(`[Socket.io auth] Rejected ${socket.id}: TOKEN_MISSING`);
        const err = new Error('TOKEN_MISSING');
        err.data = { code: 'TOKEN_MISSING' };
        return next(err);
    }

    try {
        socket.user = await resolveUserFromAccessToken(token);
        return next();
    } catch (err) {
        console.warn(`[Socket.io auth] Rejected ${socket.id}: ${err?.name || 'Error'} - ${err?.message}`);
        if (err?.name === 'TokenExpiredError') {
            const sockErr = new Error('TOKEN_EXPIRED');
            sockErr.data = { code: 'TOKEN_EXPIRED' };
            return next(sockErr);
        }
        const sockErr = new Error('TOKEN_INVALID');
        sockErr.data = { code: 'TOKEN_INVALID' };
        return next(sockErr);
    }
}
