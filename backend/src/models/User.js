import crypto from 'crypto';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';

export const MAX_REFRESH_TOKENS = 5;

export function hashToken(token) {
    return crypto.createHash('sha256').update(String(token)).digest('hex');
}

const refreshTokenSchema = new mongoose.Schema(
    {
        tokenHash: { type: String, required: true },
        expiresAt: { type: Date, required: true }
    },
    { _id: false }
);

const diskMetaSchema = new mongoose.Schema(
    {
        objectKey: { type: String, default: null },
        sizeBytes: { type: Number, default: 0 },
        etag: { type: String, default: null },
        lastSyncedAt: { type: Date, default: null }
    },
    { _id: false }
);

const userSchema = new mongoose.Schema(
    {
        username: {
            type: String,
            required: true,
            unique: true,
            lowercase: true,
            trim: true,
            match: /^[a-z0-9_-]{3,24}$/
        },
        email: {
            type: String,
            required: true,
            unique: true,
            lowercase: true,
            trim: true
        },
        password: {
            type: String,
            required: function requiredPassword() {
                return !this.googleId;
            },
            select: false
        },
        googleId: {
            type: String,
            default: null,
            sparse: true,
            unique: true
        },
        authProvider: {
            type: String,
            enum: ['local', 'google', 'hybrid'],
            default: 'local'
        },
        avatar: {
            type: String,
            default: null
        },
        refreshTokens: {
            type: [refreshTokenSchema],
            default: [],
            select: false
        },
        diskMeta: {
            type: diskMetaSchema,
            default: () => ({})
        },
        vfsSnapshot: {
            type: String,
            default: null,
            select: false
        },
        vfsUpdatedAt: {
            type: Date,
            default: null
        }
    },
    {
        timestamps: true,
        toJSON: {
            transform(_doc, ret) {
                delete ret.password;
                delete ret.refreshTokens;
                delete ret.vfsSnapshot;
                delete ret.__v;
                return ret;
            }
        },
        toObject: {
            transform(_doc, ret) {
                delete ret.password;
                delete ret.refreshTokens;
                delete ret.vfsSnapshot;
                delete ret.__v;
                return ret;
            }
        }
    }
);

userSchema.pre('save', async function () {
    if (!this.isModified('password') || !this.password) return;
    const salt = await bcrypt.genSalt(12);
    this.password = await bcrypt.hash(this.password, salt);
});

userSchema.methods.comparePassword = async function (candidatePassword) {
    if (!this.password) return false;
    return bcrypt.compare(String(candidatePassword), this.password);
};

userSchema.methods.signAccessToken = function () {
    return jwt.sign(
        {
            sub: String(this._id),
            username: this.username,
            type: 'access'
        },
        process.env.ACCESS_TOKEN_SECRET,
        {
            algorithm: 'HS256',
            expiresIn: process.env.ACCESS_TOKEN_EXPIRY || '15m'
        }
    );
};

userSchema.methods.signRefreshToken = function () {
    return jwt.sign(
        {
            sub: String(this._id),
            jti: crypto.randomUUID(),
            type: 'refresh'
        },
        process.env.REFRESH_TOKEN_SECRET,
        {
            algorithm: 'HS256',
            expiresIn: process.env.REFRESH_TOKEN_EXPIRY || '7d'
        }
    );
};

const User = mongoose.model('User', userSchema);

export default User;
