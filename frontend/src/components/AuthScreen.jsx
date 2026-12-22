import React, { useState } from 'react';
import { AlertTriangle, ArrowRight, Lock, Mail, Monitor, ShieldCheck, User, UserPlus } from 'lucide-react';
import { loginAccount, registerAccount } from '../lib/accountStore';

export default function AuthScreen({ onAuthenticated }) {
    const [mode, setMode] = useState('login');
    const [username, setUsername] = useState('');
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [confirm, setConfirm] = useState('');
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const [logoError, setLogoError] = useState(false);

    const submit = async (event) => {
        event.preventDefault();
        setError('');

        const name = username.trim();
        if (!name) return setError(mode === 'register' ? 'Enter a username.' : 'Enter a username or email.');
        if (mode === 'register' && !email.trim()) return setError('Enter an email address.');
        if (!password) return setError('Enter a password.');

        setBusy(true);
        try {
            if (mode === 'register') {
                if (password !== confirm) throw new Error('The two passwords do not match.');
                const user = await registerAccount(name, email.trim(), password);
                await onAuthenticated(user, true);
            } else {
                const user = await loginAccount(name, password);
                await onAuthenticated(user, false);
            }
        } catch (err) {
            setError(err.message || 'Something went wrong.');
            setBusy(false);
        }
    };

    return (
        <div className="relative flex h-screen w-screen items-center justify-center overflow-hidden px-4 text-slate-200" style={{ backgroundImage: 'url(/login-bg.jpg)', backgroundSize: 'cover', backgroundPosition: 'center' }}>
            <div className="absolute inset-0 bg-gradient-to-br from-black/60 via-black/40 to-black/70" />
            <div className="pointer-events-none absolute inset-0 opacity-30" aria-hidden="true">
                <div className="absolute -right-40 -top-44 h-[34rem] w-[34rem] rounded-full border border-white/[0.08]" />
                <div className="absolute -right-20 -top-24 h-[26rem] w-[26rem] rounded-full border border-white/[0.06]" />
                <div className="absolute bottom-[-19rem] left-[20%] h-[38rem] w-[38rem] rounded-full border border-white/[0.06]" />
            </div>

            <div className="relative z-10 w-full max-w-md rounded-2xl border border-white/[0.18] bg-white/[0.08] p-7 shadow-[0_40px_120px_rgba(0,0,0,0.6)] ring-1 ring-white/[0.1] backdrop-blur-xl">
                <div className="mb-6 flex items-center gap-3">
                    <span className="flex h-11 w-11 items-center justify-center overflow-hidden rounded-xl border border-white/[0.14] bg-white/[0.08] text-sky-200">
                        {!logoError ? (
                            <img src="/logo.png" alt="MiniOS Logo" className="h-full w-full object-cover" onError={() => setLogoError(true)} />
                        ) : (
                            <Monitor className="h-6 w-6" strokeWidth={1.7} />
                        )}
                    </span>
                    <div>
                        <h1 className="text-lg font-semibold tracking-tight text-white">MINIOS</h1>
                        <p className="text-[11px] text-slate-300/80">Desktop operating-system simulator</p>
                    </div>
                </div>

                <div className="mb-5 inline-flex w-full rounded-lg border border-white/[0.15] bg-white/[0.06] p-0.5 backdrop-blur-sm">
                    {['login', 'register'].map((option) => (
                        <button
                            key={option}
                            type="button"
                            onClick={() => { setMode(option); setError(''); }}
                            className={`flex-1 rounded-md px-3 py-1.5 text-xs font-medium transition ${
                                mode === option ? 'bg-white/[0.18] text-white shadow-inner' : 'text-slate-300 hover:text-white'
                            }`}
                        >
                            {option === 'login' ? 'Sign in' : 'Create account'}
                        </button>
                    ))}
                </div>

                <form onSubmit={submit} className="space-y-4">
                    <label className="block">
                        <span className="mb-1.5 block text-[10px] font-medium uppercase tracking-[0.12em] text-slate-300">
                            {mode === 'register' ? 'Username' : 'Username or email'}
                        </span>
                        <div className="flex items-center gap-2 rounded-lg border border-white/[0.18] bg-white/[0.06] px-3 backdrop-blur-sm focus-within:border-sky-300/60 focus-within:bg-white/[0.1]">
                            <User className="h-4 w-4 shrink-0 text-slate-400" />
                            <input
                                autoFocus
                                value={username}
                                onChange={(event) => setUsername(event.target.value)}
                                placeholder={mode === 'register' ? 'e.g. student' : 'username or email'}
                                autoComplete="username"
                                className="min-w-0 flex-1 border-0 bg-transparent py-2.5 text-sm text-slate-100 outline-none placeholder:text-slate-500 focus:outline-none"
                            />
                        </div>
                    </label>

                    {mode === 'register' && (
                        <label className="block">
                            <span className="mb-1.5 block text-[10px] font-medium uppercase tracking-[0.12em] text-slate-300">Email</span>
                            <div className="flex items-center gap-2 rounded-lg border border-white/[0.18] bg-white/[0.06] px-3 backdrop-blur-sm focus-within:border-sky-300/60 focus-within:bg-white/[0.1]">
                                <Mail className="h-4 w-4 shrink-0 text-slate-400" />
                                <input
                                    type="email"
                                    value={email}
                                    onChange={(event) => setEmail(event.target.value)}
                                    placeholder="you@example.com"
                                    autoComplete="email"
                                    className="min-w-0 flex-1 border-0 bg-transparent py-2.5 text-sm text-slate-100 outline-none placeholder:text-slate-500 focus:outline-none"
                                />
                            </div>
                        </label>
                    )}

                    <label className="block">
                        <span className="mb-1.5 block text-[10px] font-medium uppercase tracking-[0.12em] text-slate-300">Password</span>
                        <div className="flex items-center gap-2 rounded-lg border border-white/[0.18] bg-white/[0.06] px-3 backdrop-blur-sm focus-within:border-sky-300/60 focus-within:bg-white/[0.1]">
                            <Lock className="h-4 w-4 shrink-0 text-slate-400" />
                            <input
                                type="password"
                                value={password}
                                onChange={(event) => setPassword(event.target.value)}
                                placeholder="••••••••"
                                autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
                                className="min-w-0 flex-1 border-0 bg-transparent py-2.5 text-sm text-slate-100 outline-none placeholder:text-slate-500 focus:outline-none"
                            />
                        </div>
                    </label>

                    {mode === 'register' && (
                        <label className="block">
                            <span className="mb-1.5 block text-[10px] font-medium uppercase tracking-[0.12em] text-slate-300">Confirm password</span>
                            <div className="flex items-center gap-2 rounded-lg border border-white/[0.18] bg-white/[0.06] px-3 backdrop-blur-sm focus-within:border-sky-300/60 focus-within:bg-white/[0.1]">
                                <ShieldCheck className="h-4 w-4 shrink-0 text-slate-400" />
                                <input
                                    type="password"
                                    value={confirm}
                                    onChange={(event) => setConfirm(event.target.value)}
                                    placeholder="••••••••"
                                    autoComplete="new-password"
                                    className="min-w-0 flex-1 border-0 bg-transparent py-2.5 text-sm text-slate-100 outline-none placeholder:text-slate-500 focus:outline-none"
                                />
                            </div>
                        </label>
                    )}

                    {error && (
                        <p className="flex items-start gap-2 rounded-lg border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200">
                            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                            <span>{error}</span>
                        </p>
                    )}

                    <button
                        type="submit"
                        disabled={busy}
                        className="flex w-full items-center justify-center gap-2 rounded-lg bg-white/90 px-4 py-2.5 text-sm font-semibold text-slate-900 transition hover:bg-white disabled:cursor-not-allowed disabled:opacity-60"
                    >
                        {busy ? 'Working…' : mode === 'register' ? (<><UserPlus className="h-4 w-4" /> Create & sign in</>) : (<><ArrowRight className="h-4 w-4" /> Sign in</>)}
                    </button>
                </form>

                <p className="mt-5 text-[10px] leading-5 text-slate-400/80">
                    Each account has an isolated MiniOS session and virtual disk persisted via the server.
                </p>
            </div>
        </div>
    );
}
