import { setUserAutoStep, stopUserAutoStep } from '../engine/processManager.js';

export function startAutoStep(userId, intervalMs = 1000) {
    setUserAutoStep(userId, intervalMs);
}

export function stopAutoStep(userId) {
    stopUserAutoStep(userId);
}
