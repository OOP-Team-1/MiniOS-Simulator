import express from 'express';
import jwt from 'jsonwebtoken';
import { OAuth2Client } from 'google-auth-library';
import crypto from 'crypto';
import User, { MAX_REFRESH_TOKENS, hashToken } from '../models/User.js';
import { verifyJWT } from '../middleware/auth.js';
import { assertValidUserId } from '../config/paths.js';
import { isGridFsReady } from '../storage/gridFsDiskStore.js';
import { flushAndCloseSession } from '../engine/processManager.js';

const router = express.Router();

const USERNAME_REGEX = /^[a-z0-9_-]{3,24}$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isPlainString(value) {
    return typeof value === 'string';
}

function parseExpiryMs(value, fallbackMs) {
    if (typeof value !== 'string' && typeof value !== 'number') return fallbackMs;
    const raw = String(value).trim();
    const match = /^(\d+)(ms|s|m|h|d)?$/i.exec(raw);
    if (!match) return fallbackMs;
    const amount = Number.parseInt(match[1], 10);
    const unit = (match[2] || 's').toLowerCase();
    const multipliers = {
        ms: 1,
        s: 1000,
        m: 60 * 1000,
        h: 60 * 60 * 1000,
        d: 24 * 60 * 60 * 1000
    };
    return amount * (multipliers[unit] || 1000);
}

function getBaseCookieOptions() {
    const secureEnv = process.env.COOKIE_SECURE;
    const secure = secureEnv !== undefined && secureEnv !== ''
        ? String(secureEnv).trim().toLowerCase() === 'true'
        : process.env.NODE_ENV === 'production';

    const rawSameSite = String(process.env.COOKIE_SAMESITE ?? 'lax').trim().toLowerCase();
    const sameSite = ['lax', 'strict', 'none'].includes(rawSameSite) ? rawSameSite : 'lax';

    return {
        httpOnly: true,
        secure,
        sameSite,
        path: '/'
    };
}

function setAuthCookies(res, accessToken, refreshToken) {
    const base = getBaseCookieOptions();
    const accessMaxAge = parseExpiryMs(process.env.ACCESS_TOKEN_EXPIRY || '15m', 15 * 60 * 1000);
    const refreshMaxAge = parseExpiryMs(process.env.REFRESH_TOKEN_EXPIRY || '7d', 7 * 24 * 60 * 60 * 1000);

    res.cookie('accessToken', accessToken, { ...base, maxAge: accessMaxAge });
    res.cookie('refreshToken', refreshToken, { ...base, maxAge: refreshMaxAge });
}

function clearAuthCookies(res) {
    const base = getBaseCookieOptions();
    res.clearCookie('accessToken', base);
    res.clearCookie('refreshToken', base);
}

function appendRefreshToken(existing, tokenHash, expiresAt) {
    const now = Date.now();
    const valid = (Array.isArray(existing) ? existing : []).filter(
        (entry) => entry?.tokenHash && entry?.expiresAt && new Date(entry.expiresAt).getTime() > now
    );
    valid.push({ tokenHash, expiresAt });
    return valid.slice(-MAX_REFRESH_TOKENS);
}

function refreshExpiryDate() {
    const ms = parseExpiryMs(process.env.REFRESH_TOKEN_EXPIRY || '7d', 7 * 24 * 60 * 60 * 1000);
    return new Date(Date.now() + ms);
}

function getGoogleClient() {
    const clientId = String(process.env.GOOGLE_CLIENT_ID ?? '').trim();
    if (!clientId) return null;
    return { client: new OAuth2Client(clientId), clientId };
}

function sanitizeUsernameBase(value) {
    const base = String(value ?? '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .replace(/_+/g, '_');
    return base || 'user';
}

async function generateUniqueUsername(seed) {
    const base = sanitizeUsernameBase(seed).slice(0, 20) || 'user';
    let candidate = base.padEnd(3, '0').slice(0, 24);
    if (!(await User.exists({ username: candidate }))) return candidate;

    for (let i = 0; i < 20; i += 1) {
        const suffix = crypto.randomBytes(2).toString('hex'); // 4 chars
        const trimmedBase = base.slice(0, Math.max(3, 24 - suffix.length - 1));
        candidate = `${trimmedBase}_${suffix}`.slice(0, 24);
        if (!(await User.exists({ username: candidate }))) return candidate;
    }

    // Last resort: random username
    return `user_${crypto.randomBytes(4).toString('hex')}`.slice(0, 24);
}

// POST /api/register
router.post('/register', async (req, res) => {
    try {
        const rawUsername = req.body?.username;
        const rawEmail = req.body?.email;
        const rawPassword = req.body?.password;

        if (!isPlainString(rawUsername) || !isPlainString(rawEmail) || !isPlainString(rawPassword)) {
            return res.status(400).json({ error: 'Username, email, and password must be strings.' });
        }

        const username = rawUsername.trim().toLowerCase();
        const email = rawEmail.trim().toLowerCase();
        const password = rawPassword;

        if (!USERNAME_REGEX.test(username)) {
            return res.status(400).json({
                error: 'Username must be 3-24 characters using only lowercase letters, numbers, underscores, or hyphens.'
            });
        }
        if (!EMAIL_REGEX.test(email)) {
            return res.status(400).json({ error: 'Enter a valid email address.' });
        }
        if (password.length < 6 || password.length > 128) {
            return res.status(400).json({ error: 'Password must be between 6 and 128 characters.' });
        }

        const existing = await User.findOne({ $or: [{ username }, { email }] }).select('_id username email');
        if (existing) {
            return res.status(409).json({
                error: existing.username === username
                    ? 'That username is already taken.'
                    : 'An account with that email already exists.'
            });
        }

        const user = new User({ username, email, password });
        const accessToken = user.signAccessToken();
        const refreshToken = user.signRefreshToken();
        user.refreshTokens = appendRefreshToken([], hashToken(refreshToken), refreshExpiryDate());

        await user.save();

        setAuthCookies(res, accessToken, refreshToken);
        return res.status(201).json({ user: user.toJSON(), accessToken, gridFsEnabled: true, storageReady: isGridFsReady() });
    } catch (err) {
        if (err?.code === 11000) {
            return res.status(409).json({ error: 'An account with that username or email already exists.' });
        }
        if (err?.name === 'ValidationError') {
            return res.status(400).json({ error: err.message });
        }
        console.error('[Auth] Register error:', err.message);
        return res.status(500).json({ error: 'Registration failed.' });
    }
});

// POST /api/login
router.post('/login', async (req, res) => {
    try {
        const rawIdentifier = req.body?.identifier ?? req.body?.username ?? req.body?.email;
        const rawPassword = req.body?.password;

        if (!isPlainString(rawIdentifier) || !isPlainString(rawPassword)) {
            return res.status(400).json({ error: 'Username or email and password are required.' });
        }

        const identifier = rawIdentifier.trim().toLowerCase();
        const password = rawPassword;
        if (!identifier || !password) {
            return res.status(401).json({ error: 'Invalid credentials' });
        }

        const filter = identifier.includes('@')
            ? { email: identifier }
            : { $or: [{ username: identifier }, { email: identifier }] };

        const user = await User.findOne(filter).select('+password +refreshTokens');
        if (!user) {
            return res.status(401).json({ error: 'Invalid credentials' });
        }

        const valid = await user.comparePassword(password);
        if (!valid) {
            return res.status(401).json({ error: 'Invalid credentials' });
        }

        const accessToken = user.signAccessToken();
        const refreshToken = user.signRefreshToken();
        user.refreshTokens = appendRefreshToken(user.refreshTokens, hashToken(refreshToken), refreshExpiryDate());
        await user.save();

        setAuthCookies(res, accessToken, refreshToken);
        return res.status(200).json({ user: user.toJSON(), accessToken, gridFsEnabled: true, storageReady: isGridFsReady() });
    } catch (err) {
        console.error('[Auth] Login error:', err.message);
        return res.status(500).json({ error: 'Login failed.' });
    }
});

// POST /api/auth/google
router.post('/auth/google', async (req, res) => {
    try {
        const google = getGoogleClient();
        if (!google) {
            return res.status(503).json({
                error: 'Google sign-in is not configured on the server. Set GOOGLE_CLIENT_ID in backend environment.'
            });
        }

        const credential = req.body?.credential;
        if (!isPlainString(credential) || !credential.trim()) {
            return res.status(400).json({ error: 'Missing Google credential.' });
        }

        let payload;
        try {
            const ticket = await google.client.verifyIdToken({
                idToken: credential,
                audience: google.clientId
            });
            payload = ticket.getPayload();
        } catch (err) {
            console.warn('[Auth] Google token verification failed:', err.message);
            return res.status(401).json({ error: 'Invalid Google sign-in token. Please try again.' });
        }

        const googleId = String(payload?.sub ?? '').trim();
        const email = String(payload?.email ?? '').trim().toLowerCase();
        const emailVerified = Boolean(payload?.email_verified);
        const name = String(payload?.name ?? '').trim();
        const picture = String(payload?.picture ?? '').trim();

        if (!googleId || !email) {
            return res.status(401).json({ error: 'Google account did not provide required profile information.' });
        }
        if (!emailVerified) {
            return res.status(403).json({ error: 'Your Google email must be verified before signing in.' });
        }

        let user = await User.findOne({ googleId }).select('+refreshTokens +password');
        if (!user) {
            user = await User.findOne({ email }).select('+refreshTokens +password');
        }

        const needsProfile = !user || !user.password;
        if (needsProfile) {
            const suggestedUsername = user?.username || await generateUniqueUsername(email.split('@')[0] || name || 'user');
            const profileToken = jwt.sign(
                {
                    type: 'google_profile',
                    googleId,
                    email,
                    name,
                    picture,
                    suggestedUsername
                },
                process.env.ACCESS_TOKEN_SECRET,
                { algorithm: 'HS256', expiresIn: '15m' }
            );

            return res.status(200).json({
                needsProfile: true,
                profileToken,
                email,
                suggestedUsername
            });
        }

        // Existing linked account with password already set: complete sign-in.
        if (!user.googleId) user.googleId = googleId;
        if (!user.avatar && picture) user.avatar = picture;
        if (user.authProvider === 'local') user.authProvider = 'hybrid';
        else if (!user.authProvider) user.authProvider = 'hybrid';

        const accessToken = user.signAccessToken();
        const refreshToken = user.signRefreshToken();
        user.refreshTokens = appendRefreshToken(user.refreshTokens, hashToken(refreshToken), refreshExpiryDate());
        await user.save();

        setAuthCookies(res, accessToken, refreshToken);
        return res.status(200).json({ user: user.toJSON(), accessToken, gridFsEnabled: true, storageReady: isGridFsReady() });
    } catch (err) {
        if (err?.code === 11000) {
            return res.status(409).json({ error: 'Could not sign in due to a conflict. Please try again.' });
        }
        console.error('[Auth] Google auth error:', err.message);
        return res.status(500).json({ error: 'Google sign-in failed.' });
    }
});

// POST /api/auth/google/complete
router.post('/auth/google/complete', async (req, res) => {
    try {
        const rawProfileToken = req.body?.profileToken;
        const rawUsername = req.body?.username;
        const rawPassword = req.body?.password;

        if (!isPlainString(rawProfileToken) || !rawProfileToken.trim()) {
            return res.status(400).json({ error: 'Missing Google profile session. Please sign in with Google again.' });
        }
        if (!isPlainString(rawUsername) || !isPlainString(rawPassword)) {
            return res.status(400).json({ error: 'Username and password are required.' });
        }

        let profile;
        try {
            profile = jwt.verify(rawProfileToken, process.env.ACCESS_TOKEN_SECRET, { algorithms: ['HS256'] });
        } catch {
            return res.status(401).json({ error: 'Google sign-in session expired. Please sign in with Google again.' });
        }

        if (!profile || profile.type !== 'google_profile') {
            return res.status(401).json({ error: 'Invalid Google sign-in session. Please sign in with Google again.' });
        }

        const googleId = String(profile.googleId ?? '').trim();
        const email = String(profile.email ?? '').trim().toLowerCase();
        const picture = String(profile.picture ?? '').trim();
        if (!googleId || !email) {
            return res.status(401).json({ error: 'Invalid Google profile session. Please sign in with Google again.' });
        }

        const username = rawUsername.trim().toLowerCase();
        const password = rawPassword;

        if (!USERNAME_REGEX.test(username)) {
            return res.status(400).json({
                error: 'Username must be 3-24 characters using only lowercase letters, numbers, underscores, or hyphens.'
            });
        }
        if (password.length < 6 || password.length > 128) {
            return res.status(400).json({ error: 'Password must be between 6 and 128 characters.' });
        }

        let user = await User.findOne({ googleId }).select('+refreshTokens +password');
        if (!user) {
            user = await User.findOne({ email }).select('+refreshTokens +password');
        }

        // If username is taken by a different user, ask for another.
        const existingUsername = await User.findOne({ username }).select('_id');
        if (existingUsername && (!user || String(existingUsername._id) !== String(user._id))) {
            return res.status(409).json({ error: 'That username is already taken. Please choose another username.' });
        }

        if (user) {
            user.username = username;
            user.googleId = googleId;
            if (!user.avatar && picture) user.avatar = picture;
            user.password = password; // hashed by pre-save hook
            user.authProvider = 'hybrid';
        } else {
            user = new User({
                username,
                email,
                password,
                googleId,
                authProvider: 'hybrid',
                avatar: picture || null
            });
        }

        const accessToken = user.signAccessToken();
        const refreshToken = user.signRefreshToken();
        user.refreshTokens = appendRefreshToken(user.refreshTokens, hashToken(refreshToken), refreshExpiryDate());
        await user.save();

        setAuthCookies(res, accessToken, refreshToken);
        return res.status(200).json({ user: user.toJSON(), accessToken, gridFsEnabled: true, storageReady: isGridFsReady() });
    } catch (err) {
        if (err?.code === 11000) {
            const key = err?.keyPattern || {};
            if (key.username) {
                return res.status(409).json({ error: 'That username is already taken. Please choose another username.' });
            }
            if (key.email) {
                return res.status(409).json({ error: 'An account with this email already exists. Please sign in with Google again.' });
            }
            return res.status(409).json({ error: 'Account conflict. Please try again.' });
        }
        if (err?.name === 'ValidationError') {
            return res.status(400).json({ error: err.message });
        }
        console.error('[Auth] Google profile completion error:', err.message);
        return res.status(500).json({ error: 'Could not complete account setup.' });
    }
});

// POST /api/refresh
router.post('/refresh', async (req, res) => {
    const rawRefresh = req.cookies?.refreshToken;
    if (!isPlainString(rawRefresh) || !rawRefresh) {
        clearAuthCookies(res);
        return res.status(401).json({ error: 'Refresh token missing', code: 'REFRESH_MISSING' });
    }

    let decoded;
    try {
        decoded = jwt.verify(rawRefresh, process.env.REFRESH_TOKEN_SECRET, {
            algorithms: ['HS256']
        });
        if (!decoded || decoded.type !== 'refresh') {
            throw new Error('Invalid token type');
        }
        assertValidUserId(decoded.sub);
    } catch {
        clearAuthCookies(res);
        return res.status(401).json({ error: 'Invalid or expired refresh token', code: 'REFRESH_INVALID' });
    }

    try {
        const userId = String(decoded.sub);
        const oldHash = hashToken(rawRefresh);
        const now = new Date();

        const tempUser = new User({ _id: userId, username: 'refresh' });
        const newRefreshToken = tempUser.signRefreshToken();
        const newHash = hashToken(newRefreshToken);
        const newExpiresAt = refreshExpiryDate();

        const updatedUser = await User.findOneAndUpdate(
            {
                _id: userId,
                refreshTokens: {
                    $elemMatch: {
                        tokenHash: oldHash,
                        expiresAt: { $gt: now }
                    }
                }
            },
            {
                $set: {
                    'refreshTokens.$.tokenHash': newHash,
                    'refreshTokens.$.expiresAt': newExpiresAt
                }
            },
            { returnDocument: 'after' }
        );

        if (!updatedUser) {
            clearAuthCookies(res);
            return res.status(401).json({ error: 'Refresh token invalid or reused', code: 'REFRESH_INVALID' });
        }

        const accessToken = updatedUser.signAccessToken();
        setAuthCookies(res, accessToken, newRefreshToken);
        return res.status(200).json({ user: updatedUser.toJSON(), accessToken, gridFsEnabled: true, storageReady: isGridFsReady() });
    } catch (err) {
        console.error('[Auth] Refresh error:', err.message);
        clearAuthCookies(res);
        return res.status(401).json({ error: 'Refresh failed', code: 'REFRESH_INVALID' });
    }
});

// POST /api/logout
router.post('/logout', async (req, res) => {
    let userId = null;

    const rawRefresh = req.cookies?.refreshToken;
    if (isPlainString(rawRefresh) && rawRefresh) {
        try {
            const decoded = jwt.verify(rawRefresh, process.env.REFRESH_TOKEN_SECRET, {
                algorithms: ['HS256'],
                ignoreExpiration: true
            });
            if (decoded?.type === 'refresh') {
                userId = assertValidUserId(decoded.sub);
                const tokenHash = hashToken(rawRefresh);
                await User.updateOne(
                    { _id: userId },
                    { $pull: { refreshTokens: { tokenHash } } }
                );
            }
        } catch {
            // Invalid refresh token — still clear cookies below.
        }
    }

    if (!userId) {
        const authHeader = req.headers?.authorization;
        const bearer = isPlainString(authHeader) && authHeader.startsWith('Bearer ')
            ? authHeader.slice(7).trim()
            : null;
        const rawAccess = bearer || req.cookies?.accessToken;
        if (isPlainString(rawAccess) && rawAccess) {
            try {
                const decoded = jwt.verify(rawAccess, process.env.ACCESS_TOKEN_SECRET, {
                    algorithms: ['HS256'],
                    ignoreExpiration: true
                });
                if (decoded?.type === 'access') {
                    userId = assertValidUserId(decoded.sub);
                }
            } catch {
                // Ignore invalid token during logout.
            }
        }
    }

    if (userId) {
        try {
            await flushAndCloseSession(userId);
        } catch (err) {
            console.error(`[Auth] Failed to close session for ${userId}: ${err.message}`);
        }
    }

    clearAuthCookies(res);
    return res.status(200).json({ status: 'OK' });
});

// GET /api/me
router.get('/me', verifyJWT, (req, res) => {
    return res.status(200).json({
        user: req.user.toJSON(),
        accessToken: req.user.signAccessToken(),
        gridFsEnabled: true,
        storageReady: isGridFsReady()
    });
});

export default router;
