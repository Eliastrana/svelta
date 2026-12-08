'use client';
import { useSyncExternalStore } from 'react';
import { auth } from '@/firebase';
import { onAuthStateChanged, User } from 'firebase/auth';

// `undefined` until Firebase has restored the session from storage.
let authSnapshot: User | null | undefined;

function subscribe(onChange: () => void) {
    return onAuthStateChanged(auth, (currentUser) => {
        authSnapshot = currentUser;
        onChange();
    });
}

function useAuthSnapshot() {
    return useSyncExternalStore(
        subscribe,
        () => authSnapshot,
        () => undefined
    );
}

export function useAuthUser(): User | null {
    return useAuthSnapshot() ?? null;
}

export function useAuthReady(): boolean {
    return useAuthSnapshot() !== undefined;
}
