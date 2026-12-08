export function setAuthCookie(token: string) {
    const isHttps = window.location.protocol === 'https:';

    document.cookie = [
        `yourAuthToken=${token}`,
        `Path=/`,
        // Sett litt lenger enn 1 time så middleware ikke “flapper”.
        // NB: Dette er kun en presence-check hos deg (ikke verifisering),
        // så sikkerheten kommer egentlig fra Firebase-reglene dine.
        `Max-Age=${60 * 60 * 24 * 7}`, // 7 dager
        isHttps ? `SameSite=None` : `SameSite=Lax`,
        isHttps ? `Secure` : ``,
    ]
        .filter(Boolean)
        .join('; ');
}
