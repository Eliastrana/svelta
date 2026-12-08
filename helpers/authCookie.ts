export function setAuthCookie(token: string) {
    const isHttps = window.location.protocol === 'https:';

    document.cookie = [
        `yourAuthToken=${token}`,
        `Path=/`,
        // Dette er kun en presence-check (ikke verifisering), så sikkerheten
        // kommer fra Firebase-reglene. Lang levetid, slik at den varer like
        // lenge som selve innloggingen. Utlogging fjerner den.
        `Max-Age=${60 * 60 * 24 * 400}`,
        isHttps ? `SameSite=None` : `SameSite=Lax`,
        isHttps ? `Secure` : ``,
    ]
        .filter(Boolean)
        .join('; ');
}
