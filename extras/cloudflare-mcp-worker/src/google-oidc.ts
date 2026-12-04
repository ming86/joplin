import { createRemoteJWKSet, customFetch, errors, jwtVerify, type JWTPayload } from 'jose';

/** Google's public signing keys for OpenID Connect ID tokens. */
const GOOGLE_JWKS = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'), {
	[customFetch]: async (url, options) => {
		try {
			return await fetch(url, options);
		} catch (cause) {
			throw new GoogleJwksFetchError(cause);
		}
	},
});
/** Issuer values Google may use for a valid ID token. */
const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

/** Marks errors thrown by the network request that fetches Google's JWKS. */
class GoogleJwksFetchError extends Error {
	constructor(cause: unknown) {
		super('Google signing-key request failed', { cause });
		this.name = 'GoogleJwksFetchError';
	}
}

/** Raised when Google's signing keys cannot be fetched or parsed due to an upstream outage. */
export class GoogleJwksError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = 'GoogleJwksError';
	}
}

/** A Google identity produced only after its signed ID token has been verified. */
export interface GoogleIdentity {
	/** Stable Google Account identifier. Use this as the OAuth provider user ID. */
	sub: string;
	/** Verified email address from the ID token. */
	email: string;
	/** Display name, falling back to the verified email when Google omits it. */
	name: string;
	/** Profile image URL when Google includes it. */
	picture?: string;
}

/** Inputs required to verify one Google-issued OpenID Connect ID token. */
export interface VerifyGoogleIdTokenArgs {
	/** Signed ID token returned by Google's authorization-code exchange. */
	idToken: string;
	/** OAuth client ID that must appear in the token audience. */
	clientId: string;
	/** The one-time nonce stored with the corresponding authorization request. */
	expectedNonce: string;
}

/** Match only errors raised while fetching or parsing the pinned JOSE remote JWKS. */
function isJwksUnavailableError(error: unknown): boolean {
	if (error instanceof GoogleJwksFetchError || error instanceof errors.JWKSTimeout || error instanceof errors.JWKSInvalid) return true;
	return error instanceof errors.JOSEError
		&& error.code === 'ERR_JOSE_GENERIC'
		&& [
			'Expected 200 OK from the JSON Web Key Set HTTP response',
			'Failed to parse the JSON Web Key Set HTTP response as JSON',
		].includes(error.message);
}

/**
 * Verify a Google ID token and return its trusted account identity claims.
 * Signature, algorithm, issuer, audience, expiry, required claims, nonce, and
 * verified-email status are checked before any claim is returned.
 * Throws {@link GoogleJwksError} when Google's JWKS endpoint cannot be reached or parsed.
 */
export async function verifyGoogleIdToken(args: VerifyGoogleIdTokenArgs): Promise<GoogleIdentity> {
	if (!args.expectedNonce) throw new Error('Expected Google nonce is required');

	let payload: JWTPayload;
	try {
		({ payload } = await jwtVerify(args.idToken, GOOGLE_JWKS, {
			audience: args.clientId,
			issuer: GOOGLE_ISSUERS,
			algorithms: ['RS256'],
			requiredClaims: ['exp', 'iat', 'sub', 'email', 'email_verified', 'nonce'],
		}));
	} catch (error) {
		if (isJwksUnavailableError(error)) {
			throw new GoogleJwksError('Google signing keys are unavailable', { cause: error });
		}
		throw error;
	}

	if ((payload.azp !== undefined || (Array.isArray(payload.aud) && payload.aud.length > 1))
		&& payload.azp !== args.clientId) {
		throw new Error('Google ID token authorized party mismatch');
	}
	if (payload.nonce !== args.expectedNonce) throw new Error('Google ID token nonce mismatch');
	return identityFromPayload(payload);
}

/**
 * Check the exact allowlisted email for an identity returned by
 * {@link verifyGoogleIdToken}. Blank allowlists fail closed.
 */
export function isAllowedGoogleIdentity(identity: GoogleIdentity, allowedEmail: string): boolean {
	const configured = allowedEmail.trim().toLowerCase();
	return configured.length > 0 && identity.email.trim().toLowerCase() === configured;
}

/** Convert verified JWT claims to the small identity shape used by the auth flow. */
function identityFromPayload(payload: JWTPayload): GoogleIdentity {
	if (typeof payload.sub !== 'string' || payload.sub.trim().length === 0
		|| typeof payload.email !== 'string' || payload.email.trim().length === 0) {
		throw new Error('Google ID token is missing required identity claims');
	}
	if (payload.email_verified !== true) throw new Error('Google account email is not verified');

	return {
		sub: payload.sub,
		email: payload.email,
		name: typeof payload.name === 'string' ? payload.name : payload.email,
		...(typeof payload.picture === 'string' ? { picture: payload.picture } : {}),
	};
}
