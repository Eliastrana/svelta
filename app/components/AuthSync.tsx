'use client';

import { useEffect } from 'react';
import { onIdTokenChanged } from 'firebase/auth';
import { auth } from '@/firebase';
import { setAuthCookie } from '@/helpers/authCookie';

function clearCookie() {
    const isHttps =
        typeof window !== 'undefined' && window.location.protocol === 'https:';

    document.cookie = [
        `yourAuthToken=`,
        `Path=/`,
        `Max-Age=0`,
        isHttps ? `SameSite=None` : `SameSite=Lax`,
        isHttps ? `Secure` : ``,
    ]
        .filter(Boolean)
        .join('; ');
}

export default function AuthSync() {
    useEffect(() => {
        const unsub = onIdTokenChanged(auth, async (user) => {
            if (user) {
                const token = await user.getIdToken(); // refresher automatisk via Firebase
                setAuthCookie(token);
            } else {
                clearCookie();
            }
        });

        return () => unsub();
    }, []);

    return null;
}
