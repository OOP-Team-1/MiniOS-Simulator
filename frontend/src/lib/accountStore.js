import { registerUser, loginUser, loginWithGoogle, completeGoogleProfile, logoutUser, getCurrentUser } from './auth';

export async function registerAccount(username, email, password) {
    const data = await registerUser({ username, email, password });
    return data.user;
}

export async function loginAccount(identifier, password) {
    const data = await loginUser({ identifier, password });
    return data.user;
}

export async function loginAccountWithGoogle(credential) {
    return loginWithGoogle(credential);
}

export async function completeGoogleAccountProfile({ profileToken, username, password }) {
    const data = await completeGoogleProfile({ profileToken, username, password });
    return data.user;
}

export async function logoutAccount() {
    await logoutUser();
}

export async function fetchActiveSession() {
    return getCurrentUser();
}
