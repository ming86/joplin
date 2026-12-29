/** Worker bindings and secrets supplied by Wrangler. */
export interface Bindings extends Cloudflare.Env {
	/** Google web application's OAuth client identifier. */
	GOOGLE_OAUTH_CLIENT_ID: string;
	/** Google web application's OAuth client secret. */
	GOOGLE_OAUTH_CLIENT_SECRET: string;
	/** JSON object mapping each configured account ID to its sidecar bearer token. */
	JOPLIN_MCP_BEARER_TOKENS: string;
}
