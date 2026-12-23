import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, ArrowRight, Lock, Mail, Monitor, ShieldCheck, User } from 'lucide-react';
import { completeGoogleAccountProfile, loginAccountWithGoogle } from '../lib/accountStore';

const GOOGLE_CLIENT_ID = String(import.meta.env?.VITE_GOOGLE_CLIENT_ID || '').trim();
const GOOGLE_SCRIPT_SRC = 'https://accounts.google.com/gsi/client';

let googleScriptPromise = null;
function loadGoogleScript() {
    if (window.google?.accounts?.id) return Promise.resolve();
    if (googleScriptPromise) return googleScriptPromise;
    googleScriptPromise = new Promise((resolve, reject) => {
        const existing = document.querySelector(`script[src="${GOOGLE_SCRIPT_SRC}"]`);
        if (existing) {
            existing.addEventListener('load', () => resolve(), { once: true });
            existing.addEventListener('error', () => reject(new Error('Failed to load Google sign-in.')), { once: true });
            return;
        }
        const script = document.createElement('script');
        script.src = GOOGLE_SCRIPT_SRC;
        script.async = true;
        script.defer = true;
        script.onload = () => resolve();
        script.onerror = () => {
            googleScriptPromise = null;
            reject(new Error('Failed to load Google sign-in script.'));
        };
        document.head.appendChild(script);
    });
    return googleScriptPromise;
}

export default function AuthScreen({ onAuthenticated }) {
    const [step, setStep] = useState('google'); // 'google' | 'profile'
    const [profileToken, setProfileToken] = useState('');
    const [email, setEmail] = useState('');
    const [username, setUsername] = useState('');
    const [password, setPassword] = useState('');
    const [confirm, setConfirm] = useState('');
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const [logoError, setLogoError] = useState(false);
    const googleButtonRef = useRef(null);
    const onAuthenticatedRef = useRef(onAuthenticated);
    onAuthenticatedRef.current = onAuthenticated;

    useEffect(() => {
        if (!GOOGLE_CLIENT_ID || step !== 'google') return undefined;
        let cancelled = false;

        loadGoogleScript()
            .then(() => {
                if (cancelled || !window.google?.accounts?.id || !googleButtonRef.current) return;

                window.google.accounts.id.initialize({
                    client_id: GOOGLE_CLIENT_ID,
                    callback: async (response) => {
                        const credential = response?.credential;
                        if (!credential) {
                            setError('Google sign-in did not return a credential. Please try again.');
                            return;
                        }
                        setError('');
                        setBusy(true);
                        try {
                            const data = await loginAccountWithGoogle(credential);
                            if (data?.needsProfile) {
                                setProfileToken(String(data.profileToken || ''));
                                setEmail(String(data.email || ''));
                                setUsername(String(data.suggestedUsername || ''));
                                setPassword('');
                                setConfirm('');
                                setStep('profile');
                                setBusy(false);
                                return;
                            }
                            if (data?.user) {
                                await onAuthenticatedRef.current(data.user, false);
                                return;
                            }
                            throw new Error('Unexpected sign-in response. Please try again.');
                        } catch (err) {
                            setError(err.message || 'Google sign-in failed.');
                            setBusy(false);
                        }
                    },
                    ux_mode: 'popup',
                    auto_select: false,
                    context: 'signin'
                });

                googleButtonRef.current.innerHTML = '';
                window.google.accounts.id.renderButton(googleButtonRef.current, {
                    theme: 'outline',
                    size: 'large',
                    shape: 'pill',
                    text: 'continue_with',
                    logo_alignment: 'left',
                    width: 360
                });
            })
            .catch((err) => {
                if (!cancelled) {
                    console.error('[Auth] Google script load failed:', err);
                    setError('Failed to load Google sign-in. Check your connection and try again.');
                }
            });

        return () => {
            cancelled = true;
        };
    }, [step]);

    const submitProfile = async (event) => {
        event.preventDefault();
        setError('');

        const name = username.trim();
        if (!name) return setError('Enter a username.');
        if (!password) return setError('Enter a password.');
        if (password !== confirm) return setError('The two passwords do not match.');

        setBusy(true);
        try {
            const user = await completeGoogleAccountProfile({
                profileToken,
                username: name,
                password
            });
            await onAuthenticatedRef.current(user, true);
        } catch (err) {
            setError(err.message || 'Could not complete account setup.');
            setBusy(false);
        }
    };

    const resetToGoogle = () => {
        setStep('google');
        setProfileToken('');
        setUsername('');
        setPassword('');
        setConfirm('');
        setError('');
        setBusy(false);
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

                {step === 'google' ? (
                    <>
                        <div className="mb-5">
                            <h2 className="text-sm font-medium text-slate-100">Sign in</h2>
                            <p className="mt-1 text-[11px] leading-5 text-slate-400">
                                Use your Google account to continue. After Google sign-in, you&apos;ll choose a MiniOS username and password.
                            </p>
                        </div>

                        <div className="space-y-3">
                            {GOOGLE_CLIENT_ID ? (
                                <div className="flex justify-center overflow-hidden rounded-lg">
                                    <div ref={googleButtonRef} className={`min-h-[44px] ${busy ? 'pointer-events-none opacity-60' : ''}`} />
                                </div>
                            ) : (
                                <div className="rounded-lg border border-amber-400/20 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
                                    Google sign-in is not configured. Set <span className="font-mono">VITE_GOOGLE_CLIENT_ID</span> in the frontend environment.
                                </div>
                            )}
                        </div>

                        {error && (
                            <p className="mt-4 flex items-start gap-2 rounded-lg border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200">
                                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                <span>{error}</span>
                            </p>
                        )}
                    </>
                ) : (
                    <>
                        <div className="mb-5">
                            <h2 className="text-sm font-medium text-slate-100">Complete your MiniOS account</h2>
                            <p className="mt-1 text-[11px] leading-5 text-slate-400">
                                Your Google email is verified. Choose a username and password to link with this account.
                            </p>
                        </div>

                        <form onSubmit={submitProfile} className="space-y-4">
                            <div className="rounded-lg border border-white/[0.14] bg-white/[0.05] px-3 py-2.5">
                                <span className="mb-1 block text-[10px] font-medium uppercase tracking-[0.12em] text-slate-400">Google email</span>
                                <div className="flex items-center gap-2 text-sm text-slate-200">
                                    <Mail className="h-4 w-4 shrink-0 text-slate-400" />
                                    <span className="truncate">{email}</span>
                                </div>
                            </div>

                            <label className="block">
                                <span className="mb-1.5 block text-[10px] font-medium uppercase tracking-[0.12em] text-slate-300">Username</span>
                                <div className="flex items-center gap-2 rounded-lg border border-white/[0.18] bg-white/[0.06] px-3 backdrop-blur-sm focus-within:border-sky-300/60 focus-within:bg-white/[0.1]">
                                    <User className="h-4 w-4 shrink-0 text-slate-400" />
                                    <input
                                        autoFocus
                                        value={username}
                                        onChange={(event) => setUsername(event.target.value)}
                                        placeholder="choose a username"
                                        autoComplete="username"
                                        className="min-w-0 flex-1 border-0 bg-transparent py-2.5 text-sm text-slate-100 outline-none placeholder:text-slate-500 focus:outline-none"
                                    />
                                </div>
                            </label>

                            <label className="block">
                                <span className="mb-1.5 block text-[10px] font-medium uppercase tracking-[0.12em] text-slate-300">Password</span>
                                <div className="flex items-center gap-2 rounded-lg border border-white/[0.18] bg-white/[0.06] px-3 backdrop-blur-sm focus-within:border-sky-300/60 focus-within:bg-white/[0.1]">
                                    <Lock className="h-4 w-4 shrink-0 text-slate-400" />
                                    <input
                                        type="password"
                                        value={password}
                                        onChange={(event) => setPassword(event.target.value)}
                                        placeholder="••••••••"
                                        autoComplete="new-password"
                                        className="min-w-0 flex-1 border-0 bg-transparent py-2.5 text-sm text-slate-100 outline-none placeholder:text-slate-500 focus:outline-none"
                                    />
                                </div>
                            </label>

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
                                {busy ? 'Working…' : (<><ArrowRight className="h-4 w-4" /> Save & sign in</>)}
                            </button>
                        </form>

                        <button
                            type="button"
                            onClick={resetToGoogle}
                            disabled={busy}
                            className="mt-4 w-full text-center text-[11px] text-slate-400 transition hover:text-slate-200 disabled:opacity-60"
                        >
                            Use a different Google account
                        </button>
                    </>
                )}

                <p className="mt-5 text-[10px] leading-5 text-slate-400/80">
                    Sign in with Google, then set your MiniOS username and password. Your account is linked to your Google email.
                </p>
            </div>
        </div>
    );
}
