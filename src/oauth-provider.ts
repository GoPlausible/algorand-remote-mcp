// dOAuth protocol master copy (D2, 2026-11-20). This file is shared, byte for byte, by every server
// that implements dOAuth on the shared token store: doauth.org (client-worker, the master), and the
// algorand-remote-mcp and algorand-remote-mcp-lite servers (synced copies). Edit it only in
// doauth/client-worker/src/oauth-provider.ts, then run doauth's scripts/sync-oauth-provider.mjs.
// Server-specific behavior goes into OAuthProviderOptions, never into edits of a copy.
import { WorkerEntrypoint } from 'cloudflare:workers';

/** For logs only: the first 6 characters of a user ID, enough to correlate lines without naming the user */
function shortUserId(userId: unknown): string {
  return `${String(userId ?? '').slice(0, 6)}…`;
}

// Types

/**
 * Enum representing the type of handler (ExportedHandler or WorkerEntrypoint)
 */
enum HandlerType {
  EXPORTED_HANDLER,
  WORKER_ENTRYPOINT,
}

/**
 * Discriminated union type for handlers
 */
type TypedHandler =
  | {
    type: HandlerType.EXPORTED_HANDLER;
    handler: ExportedHandlerWithFetch;
  }
  | {
    type: HandlerType.WORKER_ENTRYPOINT;
    handler: new (ctx: ExecutionContext, env: any) => WorkerEntrypointWithFetch;
  };

/**
 * Aliases for either type of Handler that makes .fetch required
 */
type ExportedHandlerWithFetch = ExportedHandler & Pick<Required<ExportedHandler>, 'fetch'>;
type WorkerEntrypointWithFetch = WorkerEntrypoint & Pick<Required<WorkerEntrypoint>, 'fetch'>;

/**
 * Configuration options for the OAuth Provider
 */
/**
 * Result of a token exchange callback function.
 * Allows updating the props stored in both the access token and the grant.
 */
export interface TokenExchangeCallbackResult {
  /**
   * New props to be stored specifically with the access token.
   * If not provided but newProps is, the access token will use newProps.
   * If neither is provided, the original props will be used.
   */
  accessTokenProps?: any;

  /**
   * New props to replace the props stored in the grant itself.
   * These props will be used for all future token refreshes.
   * If accessTokenProps is not provided, these props will also be used for the current access token.
   * If not provided, the original props will be used.
   */
  newProps?: any;

  /**
   * Override the default access token TTL (time-to-live) for this specific token.
   * This is especially useful when the application is also an OAuth client to another service
   * and wants to match its access token TTL to the upstream access token TTL.
   * Value should be in seconds.
   */
  accessTokenTTL?: number;
}

/**
 * Options for token exchange callback functions
 */
export interface TokenExchangeCallbackOptions {
  /**
   * The type of grant being processed.
   * 'authorization_code' for initial code exchange,
   * 'refresh_token' for refresh token exchange.
   */
  grantType: 'authorization_code' | 'refresh_token';

  /**
   * Client that received this grant
   */
  clientId: string;

  /**
   * User who authorized this grant
   */
  userId: string;

  /**
   * List of scopes that were granted
   */
  scope: string[];

  /**
   * Application-specific properties currently associated with this grant
   */
  props: any;
}

export interface OAuthProviderOptions {
  /**
   * URL(s) for API routes. Requests with URLs starting with any of these prefixes
   * will be treated as API requests and require a valid access token.
   * Can be a single route or an array of routes. Each route can be a full URL or just a path.
   *
   * Used with `apiHandler` for the single-handler configuration. This is incompatible with
   * the `apiHandlers` property. You must use either `apiRoute` + `apiHandler` OR `apiHandlers`, not both.
   */
  apiRoute?: string | string[];

  /**
   * Handler for API requests that have a valid access token.
   * This handler will receive the authenticated user properties in ctx.props.
   * Can be either an ExportedHandler object with a fetch method or a class extending WorkerEntrypoint.
   *
   * Used with `apiRoute` for the single-handler configuration. This is incompatible with
   * the `apiHandlers` property. You must use either `apiRoute` + `apiHandler` OR `apiHandlers`, not both.
   */
  apiHandler?: ExportedHandlerWithFetch | (new (ctx: ExecutionContext, env: any) => WorkerEntrypointWithFetch);

  /**
   * Map of API routes to their corresponding handlers for the multi-handler configuration.
   * The keys are the API routes (strings only, not arrays), and the values are the handlers.
   * Each route can be a full URL or just a path, and each handler can be either an ExportedHandler
   * object with a fetch method or a class extending WorkerEntrypoint.
   *
   * This is incompatible with the `apiRoute` and `apiHandler` properties. You must use either
   * `apiRoute` + `apiHandler` (single-handler configuration) OR `apiHandlers` (multi-handler
   * configuration), not both.
   */
  apiHandlers?: Record<
    string,
    ExportedHandlerWithFetch | (new (ctx: ExecutionContext, env: any) => WorkerEntrypointWithFetch)
  >;

  /**
   * Handler for all non-API requests or API requests without a valid token.
   * Can be either an ExportedHandler object with a fetch method or a class extending WorkerEntrypoint.
   */
  defaultHandler: ExportedHandler | (new (ctx: ExecutionContext, env: any) => WorkerEntrypointWithFetch);

  /**
   * URL of the OAuth authorization endpoint where users can grant permissions.
   * This URL is used in OAuth metadata and is not handled by the provider itself.
   */
  authorizeEndpoint: string;

  /**
   * URL of the token endpoint which the provider will implement.
   * This endpoint handles token issuance, refresh, and revocation.
   */
  tokenEndpoint: string;

  /**
   * Optional URL for the client registration endpoint.
   * If provided, the provider will implement dynamic client registration.
   */
  clientRegistrationEndpoint?: string;

  /**
   * Time-to-live for access tokens in seconds.
   * Defaults to 1 hour (3600 seconds) if not specified.
   */
  accessTokenTTL?: number;

  /**
   * List of scopes supported by this OAuth provider.
   * If not provided, the 'scopes_supported' field will be omitted from the OAuth metadata.
   */
  scopesSupported?: string[];

  /**
   * Controls whether the OAuth implicit flow is allowed.
   * This flow is discouraged in OAuth 2.1 due to security concerns.
   * Defaults to false.
   */
  allowImplicitFlow?: boolean;

  /**
   * Controls whether public clients (clients without a secret, like SPAs) can register via the
   * dynamic client registration endpoint. When true, only confidential clients can register.
   * Note: Creating public clients via the OAuthHelpers.createClient() method is always allowed.
   * Defaults to false.
   */
  disallowPublicClientRegistration?: boolean;

  /**
   * Local modification (dOAuth): grants created before this Unix time (seconds) are refused at
   * refresh and deleted, so the user must log in again. Retires grants issued under superseded
   * login rules. Unset means no cutoff.
   */
  grantsIssuedBefore?: number;

  /**
   * Local modification (dOAuth): extra query parameters a server adds to the client's redirect URL
   * when it issues an authorization code. doauth.org's landing page reads `provider`, `name` and
   * `id`; the MCP servers add `client`. Empty values are skipped. Unset means none.
   */
  clientRedirectParams?: (props: any, request: AuthRequest) => Record<string, string | undefined>;

  /**
   * Local modification (dOAuth): what the scheduled cleanup removes from the token store (expired
   * tokens and codes always; unused clients by this policy, run-1 audit lead 9). It runs only when
   * the Worker has a cron trigger. Unset means no cleanup. One server on the shared store is enough.
   */
  storeCleanup?: StoreCleanupPolicy;

  /**
   * Local modification (dOAuth): OAuth 2.0 Protected Resource Metadata (RFC 9728), which the MCP
   * authorization spec (2025-11-25, "Authorization Server Location") requires of MCP servers. When
   * set, the provider serves a metadata document for each API route given as a path, at the URL
   * RFC 9728 §3.1 forms from it (`/.well-known/oauth-protected-resource/sse` for the resource
   * `https://<host>/sse`), and one for the whole origin at `/.well-known/oauth-protected-resource`.
   * Each names this server's authorization server, and every 401 from an API route carries the
   * matching `resource_metadata` in its WWW-Authenticate (RFC 9728 §5.1). Unset means none.
   */
  protectedResourceMetadata?: ProtectedResourceMetadataOptions;

  /**
   * Local modification (dOAuth, 2026-12-12): Resource Indicators (RFC 8707), which bind every grant and
   * access token to this server's own protected resources, so that a token issued by one server on the
   * shared token store is refused by the others. The MCP authorization spec (2025-11-25, "Token
   * Handling"): "MCP servers MUST only accept tokens that are valid for use with their own resources."
   * A `resource` sent to /authorize or /token must be one of them (`invalid_target` otherwise); with
   * none, the grant is bound to `defaultResource`; API requests and unwrapToken accept only access
   * tokens whose audience holds one of them. Unset means the API routes given as paths, the first one
   * the default; with protectedResourceMetadata set, the origin too, as the default.
   */
  resourceIndicators?: ResourceIndicatorOptions;

  /**
   * Local modification (dOAuth, 2026-12-12): the hosts a client's redirect URI may name at this server,
   * for a server that serves only its operator's own applications. A host is given exactly
   * (`example.com`), or as `*.example.com` for every subdomain of example.com, at any depth (not
   * example.com itself, which needs its own entry). Applied at /register (a redirect URI on another
   * host is dropped, as one the protocol's redirect URI rule refuses), at /authorize (whatever server
   * registered the client: the store is shared), and when a grant from before resource binding is
   * first bound to this server. Unset means every host the protocol's rule accepts.
   */
  allowedRedirectHosts?: string[];

  /**
   * Local modification (dOAuth, 2026-12-13): the hosts whose web pages may read this server's answers
   * in a browser (CORS), for a server that serves only its operator's own applications. The hosts are
   * given as in allowedRedirectHosts; an origin must be `https://` and one of them, on the default port.
   * Applies where CORS headers are sent: the metadata documents, /token, /register and the API routes.
   * A request from another origin gets no CORS headers (a preflight still gets its 204), so the browser
   * does not let the page read the answer; every such answer carries `Vary: Origin`. Unset means every
   * origin (upstream's behavior).
   */
  corsAllowedHosts?: string[];

  /**
   * Optional callback function that is called during token exchange.
   * This allows updating the props stored in both the access token and the grant.
   * For example, if the application itself is also a client to some other OAuth API,
   * it may want to perform the equivalent upstream token exchange, and store the result in the props.
   *
   * The callback can return new props values that will be stored with the token or grant.
   * If the callback returns nothing or undefined for a props field, the original props will be used.
   */
  tokenExchangeCallback?: (
    options: TokenExchangeCallbackOptions
  ) => Promise<TokenExchangeCallbackResult | void> | TokenExchangeCallbackResult | void;

  /**
   * Optional callback function that is called whenever the OAuthProvider returns an error response
   * This allows the client to emit notifications or perform other actions when an error occurs.
   *
   * If the function returns a Response, that will be used in place of the OAuthProvider's default one.
   */
  onError?: (error: {
    code: string;
    description: string;
    status: number;
    headers: Record<string, string>;
  }) => Response | void;
}

/**
 * Local modification (dOAuth): the optional values of the Protected Resource Metadata documents
 * (RFC 9728 §2). `resource`, `authorization_servers` and `bearer_methods_supported` are set by the
 * provider; `scopes_supported` comes from the `scopesSupported` option, when it is set.
 */
export interface ProtectedResourceMetadataOptions {
  /** RFC 9728 §2 `resource_name`: the protected resource's name, for display to the end user */
  resourceName?: string;
  /** RFC 9728 §2 `resource_documentation`: a page of information for developers */
  resourceDocumentation?: string;
}

/**
 * Local modification (dOAuth): this server's protected resources, for Resource Indicators (RFC 8707)
 */
export interface ResourceIndicatorOptions {
  /**
   * The resources, as paths on this server's origin: `/` for the origin itself (`https://<host>`),
   * `/mcp` for `https://<host>/mcp`. Their URLs are this server's resource identifiers (RFC 8707 §2,
   * RFC 9728 §1.2), in the form without a trailing slash for the origin (the MCP authorization spec,
   * "Canonical Server URI").
   */
  resources: string[];
  /**
   * The resource a grant is bound to when the client names none. RFC 8707 §2.1: "If the client omits
   * the "resource" parameter when requesting authorization, the authorization server MAY process the
   * request with no specific resource or by using a predefined default resource value." One of
   * `resources`.
   */
  defaultResource: string;
}

// Using ExportedHandler from Cloudflare Workers Types for both API and default handlers
// This is Cloudflare's built-in type for Workers handlers with a fetch method
// For ApiHandler, ctx will include ctx.props with user properties

/**
 * Helper methods for OAuth operations provided to handler functions
 */
export interface OAuthHelpers {
  /**
   * Parses and validates an OAuth authorization request from the HTTP request:
   * the client must exist, the redirect URI must be one it registered, and the
   * response type and PKCE method must be supported and allowed for the client.
   * @param request - The HTTP request containing OAuth parameters
   * @returns The parsed authorization request parameters
   * @throws AuthRequestError when the request is invalid
   */
  parseAuthRequest(request: Request): Promise<AuthRequest>;

  /**
   * Looks up a client by its client ID
   * @param clientId - The client ID to look up
   * @returns A Promise resolving to the client info, or null if not found
   */
  lookupClient(clientId: string): Promise<ClientInfo | null>;

  /**
   * Completes an authorization request by creating a grant and authorization code
   * @param options - Options specifying the grant details
   * @returns A Promise resolving to an object containing the redirect URL
   */
  completeAuthorization(options: CompleteAuthorizationOptions): Promise<{ redirectTo: string; grantId: string }>;

  /**
   * Creates a new OAuth client
   * @param clientInfo - Partial client information to create the client with
   * @returns A Promise resolving to the created client info
   */
  createClient(clientInfo: Partial<ClientInfo>): Promise<ClientInfo>;

  /**
   * Lists all registered OAuth clients with pagination support
   * @param options - Optional pagination parameters (limit and cursor)
   * @returns A Promise resolving to the list result with items and optional cursor
   */
  listClients(options?: ListOptions): Promise<ListResult<ClientInfo>>;

  /**
   * Updates an existing OAuth client
   * @param clientId - The ID of the client to update
   * @param updates - Partial client information with fields to update
   * @returns A Promise resolving to the updated client info, or null if not found
   */
  updateClient(clientId: string, updates: Partial<ClientInfo>): Promise<ClientInfo | null>;

  /**
   * Deletes an OAuth client
   * @param clientId - The ID of the client to delete
   * @returns A Promise resolving when the deletion is confirmed.
   */
  deleteClient(clientId: string): Promise<void>;

  /**
   * Lists all authorization grants for a specific user with pagination support
   * Returns a summary of each grant without sensitive information
   * @param userId - The ID of the user whose grants to list
   * @param options - Optional pagination parameters (limit and cursor)
   * @returns A Promise resolving to the list result with grant summaries and optional cursor
   */
  listUserGrants(userId: string, options?: ListOptions): Promise<ListResult<GrantSummary>>;

  /**
   * Revokes an authorization grant
   * @param grantId - The ID of the grant to revoke
   * @param userId - The ID of the user who owns the grant
   * @returns A Promise resolving when the revocation is confirmed.
   */
  revokeGrant(grantId: string, userId: string): Promise<void>;

  /**
   * Validates an access token issued by this provider and decrypts its props.
   * Performs the same checks as API-route authentication: format, existence in the store, expiry,
   * and (local modification, dOAuth) an audience that holds one of this server's resources.
   * @param token - The bearer access token (`userId:grantId:secret`)
   * @param requestUrl - The URL of the request that carried the token: its origin is this server's
   * @returns The token's owner, grant, client and decrypted props, or null if the token is not valid here
   */
  unwrapToken(token: string, requestUrl: string | URL): Promise<UnwrappedToken | null>;
}

/**
 * An invalid authorization request. It is shown to the user and never redirected: registration
 * is open, so no redirect URI is trusted, and RFC 9700 §4.11.2 forbids redirecting before the
 * user has authenticated (anything else makes /authorize an open redirector).
 */
export class AuthRequestError extends Error {
  readonly error: string;

  constructor(error: string, description: string) {
    super(description);
    this.name = 'AuthRequestError';
    this.error = error;
  }
}

/**
 * Result of a successful access token validation
 */
export interface UnwrappedToken {
  userId: string;
  grantId: string;
  clientId: string;
  scope: string[];
  expiresAt: number;
  /** Local modification (dOAuth): the resources the token is for (RFC 8707) */
  audience: string[];
  props: any;
}

/**
 * Parsed OAuth authorization request parameters
 */
export interface AuthRequest {
  /**
   * OAuth response type (e.g., "code" for authorization code flow)
   */
  responseType: string;

  /**
   * Client identifier for the OAuth client
   */
  clientId: string;

  /**
   * URL to redirect to after authorization
   */
  redirectUri: string;

  /**
   * Array of requested permission scopes
   */
  scope: string[];

  /**
   * Client state value to be returned in the redirect
   */
  state: string;

  /**
   * PKCE code challenge (RFC 7636)
   */
  codeChallenge?: string;

  /**
   * PKCE code challenge method (plain or S256)
   */
  codeChallengeMethod?: string;

  /**
   * Local modification (dOAuth): the resources the grant is for (RFC 8707 §2.1), as this server's
   * resource identifiers: the `resource` values of the request, or the default resource. Absent from
   * requests parsed before resource binding.
   */
  resource?: string[];
}

/**
 * OAuth client registration information
 */
export interface ClientInfo {
  /**
   * Unique identifier for the client
   */
  clientId: string;

  /**
   * Secret used to authenticate the client (stored as a hash)
   * Only present for confidential clients; undefined for public clients.
   */
  clientSecret?: string;

  /**
   * List of allowed redirect URIs for the client
   */
  redirectUris: string[];

  /**
   * Human-readable name of the client application
   */
  clientName?: string;

  /**
   * URL to the client's logo
   */
  logoUri?: string;

  /**
   * URL to the client's homepage
   */
  clientUri?: string;

  /**
   * URL to the client's privacy policy
   */
  policyUri?: string;

  /**
   * URL to the client's terms of service
   */
  tosUri?: string;

  /**
   * URL to the client's JSON Web Key Set for validating signatures
   */
  jwksUri?: string;

  /**
   * List of email addresses for contacting the client developers
   */
  contacts?: string[];

  /**
   * List of grant types the client supports
   */
  grantTypes?: string[];

  /**
   * List of response types the client supports
   */
  responseTypes?: string[];

  /**
   * Unix timestamp when the client was registered
   */
  registrationDate?: number;

  /**
   * The authentication method used by the client at the token endpoint.
   * Values include:
   * - 'client_secret_basic': Uses HTTP Basic Auth with client ID and secret (default for confidential clients)
   * - 'client_secret_post': Uses POST parameters for client authentication
   * - 'none': Used for public clients that can't securely store secrets (SPAs, mobile apps, etc.)
   *
   * Public clients use 'none', while confidential clients use either 'client_secret_basic' or 'client_secret_post'.
   */
  tokenEndpointAuthMethod: string;
}

/**
 * Options for completing an authorization request
 */
export interface CompleteAuthorizationOptions {
  /**
   * The original parsed authorization request
   */
  request: AuthRequest;

  /**
   * Identifier for the user granting the authorization
   */
  userId: string;

  /**
   * Application-specific metadata to associate with this grant
   */
  metadata: any;

  /**
   * List of scopes that were actually granted (may differ from requested scopes)
   */
  scope: string[];

  /**
   * Application-specific properties to include with API requests
   * authorized by this grant
   */
  props: any;
}

/**
 * Authorization grant record
 */
export interface Grant {
  /**
   * Unique identifier for the grant
   */
  id: string;

  /**
   * Client that received this grant
   */
  clientId: string;

  /**
   * User who authorized this grant
   */
  userId: string;

  /**
   * List of scopes that were granted
   */
  scope: string[];

  /**
   * Application-specific metadata associated with this grant
   */
  metadata: any;

  /**
   * Encrypted application-specific properties
   */
  encryptedProps: string;

  /**
   * Unix timestamp when the grant was created
   */
  createdAt: number;

  /**
   * The hash of the current refresh token associated with this grant
   */
  refreshTokenId?: string;

  /**
   * Wrapped encryption key for the current refresh token
   */
  refreshTokenWrappedKey?: string;

  /**
   * The hash of the previous refresh token associated with this grant. Local modification (dOAuth):
   * for a public client's grant, the token rotated out last, no longer valid and kept only to
   * recognize it if it comes back (refresh token rotation, OAuth 2.1 §4.3.1); for a confidential
   * client's grant, still valid until the new token is first used
   */
  previousRefreshTokenId?: string;

  /**
   * Wrapped encryption key for the previous refresh token (confidential clients only; see above)
   */
  previousRefreshTokenWrappedKey?: string;

  /**
   * Local modification (dOAuth): a random key, kept only in the grant, under which every refresh
   * token issued for it carries a MAC (mintRefreshToken). It lets the server recognize any refresh
   * token of the grant after it has been rotated out: the "information about the relationship"
   * refresh token rotation keeps (OAuth 2.1 §4.3.1, RFC 9700 §4.14.2). Absent from grants whose
   * tokens were all issued before 2026-12-12.
   */
  refreshTokenFamilyKey?: string;

  /**
   * The hash of the authorization code associated with this grant
   * Only present during the authorization code exchange process
   */
  authCodeId?: string;

  /**
   * Wrapped encryption key for the authorization code
   * Only present during the authorization code exchange process
   */
  authCodeWrappedKey?: string;

  /**
   * Local modification (dOAuth): the hash of the authorization code once it has been exchanged, so a
   * second use of that same code can be told from a guessed one (see refuseUsedCode)
   */
  usedAuthCodeId?: string;

  /**
   * PKCE code challenge for this authorization
   * Only present during the authorization code exchange process
   */
  codeChallenge?: string;

  /**
   * PKCE code challenge method (plain or S256)
   * Only present during the authorization code exchange process
   */
  codeChallengeMethod?: string;

  /**
   * The redirect URI the authorization code was sent to (RFC 6749 §4.1.3).
   * Absent on grants created before dOAuth recorded it.
   */
  redirectUri?: string;

  /**
   * Local modification (dOAuth, 2026-12-12): the resources the grant is for (RFC 8707 §2.1: "the
   * requested resource is applicable to the full authorization grant"), as resource identifiers of the
   * server that issued it. Access tokens are issued for these or a part of them (RFC 8707 §2.2). Absent
   * from grants created before resource binding: such a grant is bound at its next token request, to
   * the server that handles it (see tokenAudience).
   */
  audience?: string[];
}

/**
 * Token record in the token store
 * Note: The actual token format is "{userId}:{grantId}:{random-secret}"
 * but we still only store the hash of the full token string.
 * This contains only access tokens; refresh tokens are stored within the grant records.
 */
export interface Token {
  /**
   * Unique identifier for the token (hash of the actual token)
   */
  id: string;

  /**
   * Identifier of the grant this token is associated with
   */
  grantId: string;

  /**
   * User ID associated with this token
   */
  userId: string;

  /**
   * Unix timestamp when the token was created
   */
  createdAt: number;

  /**
   * Unix timestamp when the token expires
   */
  expiresAt: number;

  /**
   * The encryption key for props, wrapped with this token
   */
  wrappedEncryptionKey: string;

  /**
   * Local modification (dOAuth, 2026-12-12): the token's audience, the resources it may be used at
   * (RFC 8707 §2: "The authorization server SHOULD audience-restrict issued access tokens to the
   * resource(s) indicated by the "resource" parameter"). A server accepts the token only when one of
   * them is its own. Absent from tokens issued before resource binding, which no server accepts.
   */
  audience?: string[];

  /**
   * Denormalized grant information for faster access
   */
  grant: {
    /**
     * Client that received this grant
     */
    clientId: string;

    /**
     * List of scopes that were granted
     */
    scope: string[];

    /**
     * Encrypted application-specific properties
     */
    encryptedProps: string;
  };
}

/**
 * Options for listing operations that support pagination
 */
export interface ListOptions {
  /**
   * Maximum number of items to return (max 1000)
   */
  limit?: number;

  /**
   * Cursor for pagination (from a previous listing operation)
   */
  cursor?: string;
}

/**
 * Result of a listing operation with pagination support
 */
export interface ListResult<T> {
  /**
   * The list of items
   */
  items: T[];

  /**
   * Cursor to get the next page of results, if there are more results
   */
  cursor?: string;
}

/**
 * Public representation of a grant, with sensitive data removed
 * Used for list operations where the complete grant data isn't needed
 */
export interface GrantSummary {
  /**
   * Unique identifier for the grant
   */
  id: string;

  /**
   * Client that received this grant
   */
  clientId: string;

  /**
   * User who authorized this grant
   */
  userId: string;

  /**
   * List of scopes that were granted
   */
  scope: string[];

  /**
   * Application-specific metadata associated with this grant
   */
  metadata: any;

  /**
   * Unix timestamp when the grant was created
   */
  createdAt: number;
}

/**
 * OAuth 2.0 Provider implementation for Cloudflare Workers
 * Implements authorization code flow with support for refresh tokens
 * and dynamic client registration.
 */
export class OAuthProvider {
  #impl: OAuthProviderImpl;

  /**
   * Creates a new OAuth provider instance
   * @param options - Configuration options for the provider
   */
  constructor(options: OAuthProviderOptions) {
    this.#impl = new OAuthProviderImpl(options);
  }

  /**
   * Main fetch handler for the Worker
   * Routes requests to the appropriate handler based on the URL
   * @param request - The HTTP request
   * @param env - Cloudflare Worker environment variables
   * @param ctx - Cloudflare Worker execution context
   * @returns A Promise resolving to an HTTP Response
   */
  fetch(request: Request, env: any, ctx: ExecutionContext): Promise<Response> {
    return this.#impl.fetch(request, env, ctx);
  }

  /**
   * Local modification (dOAuth): scheduled handler, called by a cron trigger. Cleans the token
   * store by the storeCleanup option; does nothing without that option.
   */
  scheduled(_controller: unknown, env: any, _ctx: ExecutionContext): Promise<void> {
    return this.#impl.scheduled(env);
  }
}

/**
 * Implementation class backing OAuthProvider.
 *
 * We use a PImpl pattern in `OAuthProvider` to make sure we don't inadvertently export any private
 * methods over RPC. Unfortunately, declaring a method "private" in TypeScript is merely a type
 * annotation, and does not actually prevent the method from being called from outside the class,
 * including over RPC.
 */
class OAuthProviderImpl {
  /**
   * Configuration options for the provider
   */
  options: OAuthProviderOptions;

  /**
   * Represents the validated type of a handler (ExportedHandler or WorkerEntrypoint)
   */
  private typedDefaultHandler: TypedHandler;

  /**
   * Array of tuples of API routes and their validated handlers
   * In the simple case, this will be a single entry with the route and handler from options.apiRoute/apiHandler
   * In the advanced case, this will contain entries from options.apiHandlers
   */
  private typedApiHandlers: Array<[string, TypedHandler]>;

  /**
   * Local modification (dOAuth): this server's resources as paths on its origin, and the default one
   * (see the resourceIndicators option)
   */
  private resourcePaths: string[];
  private defaultResourcePath: string;

  /**
   * Creates a new OAuth provider instance
   * @param options - Configuration options for the provider
   */
  constructor(options: OAuthProviderOptions) {
    // Initialize typedApiHandlers as an array
    this.typedApiHandlers = [];

    // Check if we have incompatible configuration
    const hasSingleHandlerConfig = !!(options.apiRoute && options.apiHandler);
    const hasMultiHandlerConfig = !!options.apiHandlers;

    if (hasSingleHandlerConfig && hasMultiHandlerConfig) {
      throw new TypeError(
        'Cannot use both apiRoute/apiHandler and apiHandlers. ' +
        'Use either apiRoute + apiHandler OR apiHandlers, not both.'
      );
    }

    if (!hasSingleHandlerConfig && !hasMultiHandlerConfig) {
      throw new TypeError(
        'Must provide either apiRoute + apiHandler OR apiHandlers. ' + 'No API route configuration provided.'
      );
    }

    // Validate default handler
    this.typedDefaultHandler = this.validateHandler(options.defaultHandler, 'defaultHandler');

    // Process and validate the API handlers
    if (hasSingleHandlerConfig) {
      // Single handler mode with apiRoute + apiHandler
      const apiHandler = this.validateHandler(options.apiHandler!, 'apiHandler');

      // For single handler mode, process the apiRoute(s) and map them all to the single apiHandler
      if (Array.isArray(options.apiRoute)) {
        options.apiRoute.forEach((route, index) => {
          this.validateEndpoint(route, `apiRoute[${index}]`);
          this.typedApiHandlers.push([route, apiHandler]);
        });
      } else {
        this.validateEndpoint(options.apiRoute!, 'apiRoute');
        this.typedApiHandlers.push([options.apiRoute!, apiHandler]);
      }
    } else {
      // Multiple handlers mode with apiHandlers map
      for (const [route, handler] of Object.entries(options.apiHandlers!)) {
        this.validateEndpoint(route, `apiHandlers key: ${route}`);
        this.typedApiHandlers.push([route, this.validateHandler(handler, `apiHandlers[${route}]`)]);
      }
    }

    // Validate that the oauth endpoints are either absolute paths or full URLs
    this.validateEndpoint(options.authorizeEndpoint, 'authorizeEndpoint');
    this.validateEndpoint(options.tokenEndpoint, 'tokenEndpoint');
    if (options.clientRegistrationEndpoint) {
      this.validateEndpoint(options.clientRegistrationEndpoint, 'clientRegistrationEndpoint');
    }

    // Local modification (dOAuth): this server's resources (RFC 8707). Unset, the API routes given as
    // paths, and the origin when it has a Protected Resource Metadata document (then the default)
    const pathRoutes = this.typedApiHandlers.map(([route]) => route).filter((route) => this.isPath(route));
    const resources =
      options.resourceIndicators ??
      (options.protectedResourceMetadata
        ? { resources: ['/', ...pathRoutes], defaultResource: '/' }
        : { resources: pathRoutes, defaultResource: pathRoutes[0] ?? '' });
    if (resources.resources.length === 0) {
      throw new TypeError('resourceIndicators: no resource (give the option when no API route is a path)');
    }
    for (const path of resources.resources) {
      if (!path.startsWith('/') || path.includes('?') || path.includes('#') || canonicalResource(`https://h${path}`) !== `https://h${path === '/' ? '' : path}`) {
        throw new TypeError(`resourceIndicators: ${path} is not a path without a query or fragment`);
      }
    }
    if (!resources.resources.includes(resources.defaultResource)) {
      throw new TypeError('resourceIndicators: defaultResource must be one of resources');
    }
    this.resourcePaths = [...new Set(resources.resources)];
    this.defaultResourcePath = resources.defaultResource;

    // Protected Resource Metadata names only resources a token can be bound to: a client that follows
    // a metadata document must get a token this server accepts (RFC 9728 §7.4)
    if (options.protectedResourceMetadata) {
      for (const [route] of this.typedApiHandlers) {
        if (this.isPath(route) && !this.resourcePaths.includes(route)) {
          throw new TypeError(`resourceIndicators: the API route ${route} has a metadata document but is not one of resources`);
        }
      }
      if (!this.resourcePaths.includes('/')) {
        throw new TypeError('resourceIndicators: the origin has a metadata document but "/" is not one of resources');
      }
    }

    // Local modification (dOAuth): the hosts a redirect URI may name (allowedRedirectHosts), and the
    // hosts whose pages may read this server's answers (corsAllowedHosts)
    for (const option of ['allowedRedirectHosts', 'corsAllowedHosts'] as const) {
      for (const host of options[option] ?? []) {
        if (!/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(host)) {
          throw new TypeError(`${option}: ${host} is not a lowercase host name, or *. and one`);
        }
      }
    }

    this.options = {
      accessTokenTTL: DEFAULT_ACCESS_TOKEN_TTL,
      onError: ({ status, code, description }) =>
        console.warn(`OAuth error response: ${status} ${code} - ${description}`),
      ...options,
    };
  }

  /**
   * Validates that an endpoint is either an absolute path or a full URL
   * @param endpoint - The endpoint to validate
   * @param name - The name of the endpoint property for error messages
   * @throws TypeError if the endpoint is invalid
   */
  private validateEndpoint(endpoint: string, name: string): void {
    if (this.isPath(endpoint)) {
      console.log(`[OAUTH_PROVIDER] Validating endpoint ${name} as a path: ${endpoint}`);
      // It should be an absolute path starting with /
      if (!endpoint.startsWith('/')) {
        console.error(`[OAUTH_PROVIDER] Invalid endpoint ${name}: ${endpoint}`);
        throw new TypeError(`${name} path must be an absolute path starting with /`);
      }
    } else {
      // It should be a valid URL
      console.log(`[OAUTH_PROVIDER] Validating endpoint ${name} as a URL: ${endpoint}`);
      try {
        new URL(endpoint);
      } catch (e) {
        console.error(`[OAUTH_PROVIDER] Invalid endpoint ${name}: ${endpoint}`);
        throw new TypeError(`${name} must be either an absolute path starting with / or a valid URL`);
      }
    }
  }

  /**
   * Validates that a handler is either an ExportedHandler or a class extending WorkerEntrypoint
   * @param handler - The handler to validate
   * @param name - The name of the handler property for error messages
   * @returns The type of the handler (EXPORTED_HANDLER or WORKER_ENTRYPOINT)
   * @throws TypeError if the handler is invalid
   */
  private validateHandler(handler: any, name: string): TypedHandler {
    if (typeof handler === 'object' && handler !== null && typeof handler.fetch === 'function') {
      // It's an ExportedHandler object
      return { type: HandlerType.EXPORTED_HANDLER, handler };
    }

    // Check if it's a class constructor extending WorkerEntrypoint
    if (typeof handler === 'function' && handler.prototype instanceof WorkerEntrypoint) {
      return { type: HandlerType.WORKER_ENTRYPOINT, handler };
    }

    throw new TypeError(
      `${name} must be either an ExportedHandler object with a fetch method or a class extending WorkerEntrypoint`
    );
  }

  /**
   * Main fetch handler for the Worker
   * Routes requests to the appropriate handler based on the URL
   * @param request - The HTTP request
   * @param env - Cloudflare Worker environment variables
   * @param ctx - Cloudflare Worker execution context
   * @returns A Promise resolving to an HTTP Response
   */
  async fetch(request: Request, env: any, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // Special handling for OPTIONS requests (CORS preflight)
    if (request.method === 'OPTIONS') {

      // For API routes and OAuth endpoints, respond with CORS headers
      if (
        this.isApiRequest(url) ||
        url.pathname === '/.well-known/oauth-authorization-server' ||
        this.protectedResourceFor(url) !== null ||
        this.isTokenEndpoint(url) ||
        (this.options.clientRegistrationEndpoint && this.isClientRegistrationEndpoint(url))
      ) {
        // Create an empty 204 No Content response with CORS headers
        return this.addCorsHeaders(
          new Response(null, {
            status: 204,
            headers: { 'Content-Length': '0' },
          }),
          request
        );
      }

      // For other routes, pass through to the default handler
    }

    // Handle .well-known/oauth-authorization-server
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      console.log('[OAUTH_PROVIDER] Handling metadata discovery request');
      const response = await this.handleMetadataDiscovery(url);
      return this.addCorsHeaders(response, request);
    }

    // Local modification (dOAuth): Protected Resource Metadata (RFC 9728), when configured
    const resource = this.protectedResourceFor(url);
    if (resource !== null) {
      console.log('[OAUTH_PROVIDER] Handling protected resource metadata request');
      return this.addCorsHeaders(this.handleProtectedResourceMetadata(url, resource), request);
    }

    // Handle token endpoint (including revocation). Local modification (dOAuth): every answer is
    // marked no-store (RFC 6749 §5.1), errors too (RFC 6749 §5.2's example)
    if (this.isTokenEndpoint(url)) {
      console.log('[OAUTH_PROVIDER] Handling token endpoint request');
      const parsed = await this.parseTokenEndpointRequest(request, env);
      console.log('[OAUTH_PROVIDER] Parsed token endpoint request:', parsed instanceof Response
        ? { status: parsed.status }
        : { grantType: parsed.body?.grant_type, isRevocationRequest: parsed.isRevocationRequest, clientId: parsed.clientInfo?.clientId });
      // If parsing failed, return the error response
      if (parsed instanceof Response) {
        return this.addCorsHeaders(withNoStore(parsed), request);
      }

      let response: Response;
      if (parsed.isRevocationRequest) {
        response = await this.handleRevocationRequest(parsed.body, parsed.clientInfo, env);
      } else {
        response = await this.handleTokenRequest(parsed.body, parsed.clientInfo, env, url);
      }

      return this.addCorsHeaders(withNoStore(response), request);
    }

    // Handle client registration endpoint. Local modification (dOAuth): no-store, as the answer can
    // carry a client secret (RFC 6749 §5.1; RFC 7591 §3.2.1's example)
    if (this.options.clientRegistrationEndpoint && this.isClientRegistrationEndpoint(url)) {
      console.log('[OAUTH_PROVIDER] Handling client registration request');
      const response = await this.handleClientRegistration(request, env);
      return this.addCorsHeaders(withNoStore(response), request);
    }

    // Check if it's an API request
    if (this.isApiRequest(url)) {
      console.log('[OAUTH_PROVIDER] Handling API request');
      const response = await this.handleApiRequest(request, env, ctx);
      return this.addCorsHeaders(response, request);
    }

    // Inject OAuth helpers into env if not already present
    if (!env.OAUTH_PROVIDER) {
      console.log('[OAUTH_PROVIDER] Injecting OAuth helpers into env');
      env.OAUTH_PROVIDER = this.createOAuthHelpers(env);
      console.log('[OAUTH_PROVIDER] OAuth helpers injected: env.OAUTH_PROVIDER using createOAuthHelpers');
    }

    // Call the default handler based on its type
    // Note: We don't add CORS headers to default handler responses
    if (this.typedDefaultHandler.type === HandlerType.EXPORTED_HANDLER) {
      // It's an object with a fetch method
      console.log('[OAUTH_PROVIDER] Calling default handler fetch method');
      return this.typedDefaultHandler.handler.fetch(
        request as Parameters<ExportedHandlerWithFetch['fetch']>[0],
        env,
        ctx
      );
    } else {
      // It's a WorkerEntrypoint class - instantiate it with ctx and env in that order
      console.log('[OAUTH_PROVIDER] Instantiating WorkerEntrypoint default handler');
      const handler = new this.typedDefaultHandler.handler(ctx, env);
      return handler.fetch(request);
    }
  }

  /**
   * Local modification (dOAuth): the scheduled cleanup of the token store (see storeCleanup)
   * @param env - Cloudflare Worker environment variables
   */
  async scheduled(env: any): Promise<void> {
    const policy = this.options.storeCleanup;
    if (!policy) {
      console.log('[OAUTH_PROVIDER] Scheduled cleanup: no storeCleanup option, nothing to do');
      return;
    }
    const removed = await cleanOAuthStore(env, { ...policy, grantsIssuedBefore: this.options.grantsIssuedBefore });
    console.log('[OAUTH_PROVIDER] Scheduled cleanup:', removed);
  }

  /**
   * Determines if an endpoint configuration is a path or a full URL
   * @param endpoint - The endpoint configuration
   * @returns True if the endpoint is a path (starts with /), false if it's a full URL
   */
  private isPath(endpoint: string): boolean {
    return endpoint.startsWith('/');
  }

  /**
   * Matches a URL against an endpoint pattern that can be a full URL or just a path
   * @param url - The URL to check
   * @param endpoint - The endpoint pattern (full URL or path)
   * @returns True if the URL matches the endpoint pattern
   */
  private matchEndpoint(url: URL, endpoint: string): boolean {
    if (this.isPath(endpoint)) {
      // It's a path - match only the pathname
      return url.pathname === endpoint;
    } else {
      // It's a full URL - match the entire URL including hostname
      const endpointUrl = new URL(endpoint);
      return url.hostname === endpointUrl.hostname && url.pathname === endpointUrl.pathname;
    }
  }

  /**
   * Checks if a URL matches the configured token endpoint
   * @param url - The URL to check
   * @returns True if the URL matches the token endpoint
   */
  private isTokenEndpoint(url: URL): boolean {
    return this.matchEndpoint(url, this.options.tokenEndpoint);
  }

  /**
   * Local modification (dOAuth): an API route's path, as the path of its protected resource; null
   * when the route is a full URL on another host than `url`'s. The path `/` stands for the origin.
   */
  private routeResourcePath(route: string, url: URL): string | null {
    let path: string;
    if (this.isPath(route)) {
      path = route;
    } else {
      const routeUrl = new URL(route);
      if (routeUrl.hostname !== url.hostname) return null;
      path = routeUrl.pathname;
    }
    return path === '/' ? '' : path;
  }

  /**
   * Local modification (dOAuth): which protected resource's metadata `url` asks for, by RFC 9728
   * §3.1's well-known URL: '' for the origin, an API route's path for that route; null when it asks
   * for none, or the protectedResourceMetadata option is unset
   */
  private protectedResourceFor(url: URL): string | null {
    if (!this.options.protectedResourceMetadata) return null;
    if (url.pathname === PROTECTED_RESOURCE_WELL_KNOWN) return '';
    for (const [route] of this.typedApiHandlers) {
      const path = this.routeResourcePath(route, url);
      if (path && url.pathname === `${PROTECTED_RESOURCE_WELL_KNOWN}${path}`) return path;
    }
    return null;
  }

  /**
   * Local modification (dOAuth): the URL of the metadata of the protected resource that the API
   * request `url` addresses (the API route it matched), for `resource_metadata` in a 401 (RFC 9728
   * §5.1); null when the protectedResourceMetadata option is unset
   */
  private resourceMetadataUrl(url: URL): string | null {
    if (!this.options.protectedResourceMetadata) return null;
    const route = this.typedApiHandlers.find(([route]) => this.matchApiRoute(url, route))?.[0];
    const path = route === undefined ? '' : (this.routeResourcePath(route, url) ?? '');
    return `${url.origin}${PROTECTED_RESOURCE_WELL_KNOWN}${path}`;
  }

  /**
   * Local modification (dOAuth): the WWW-Authenticate challenge of an API route's 401 (RFC 6750 §3).
   * Without `error`, for a request with no credentials: RFC 6750 §3.1, "If the request lacks any
   * authentication information …, the resource server SHOULD NOT include an error code or other
   * error information". With `resource_metadata` when Protected Resource Metadata is served.
   */
  private bearerChallenge(url: URL, error?: { code: string; description?: string }): string {
    const params = ['realm="OAuth"'];
    if (error) {
      params.push(`error="${error.code}"`);
      if (error.description) params.push(`error_description="${error.description}"`);
    }
    const metadataUrl = this.resourceMetadataUrl(url);
    if (metadataUrl) params.push(`resource_metadata="${metadataUrl}"`);
    return `Bearer ${params.join(', ')}`;
  }

  // Local modification (dOAuth, 2026-12-12): Resource Indicators (RFC 8707). The methods below that
  // OAuthHelpersImpl calls are not private, as for getClient.

  /** This server's resource identifiers, on the origin of `url` (see the resourceIndicators option) */
  ownResources(url: URL): string[] {
    return this.resourcePaths.map((path) => canonicalResource(`${url.origin}${path}`)!);
  }

  /** The resource a grant is bound to when the client names none, on the origin of `url` */
  defaultResource(url: URL): string {
    return canonicalResource(`${url.origin}${this.defaultResourcePath}`)!;
  }

  /**
   * Whether `resource`, a resource identifier as stored, names one of this server's resources by its
   * path (its origin is not checked: OAuthHelpers has no request)
   */
  isResourcePath(resource: string): boolean {
    try {
      const url = new URL(resource);
      return this.resourcePaths.includes(url.pathname) && url.search === '' && canonicalResource(resource) === resource;
    } catch {
      return false;
    }
  }

  /**
   * The `resource` values of a request, checked against this server's own resources. RFC 8707 §2.1: "If
   * the authorization server fails to parse the provided value(s) or does not consider the resource(s)
   * acceptable, it should reject the request with an error response using the error code
   * "invalid_target"". Only this server's own resources are acceptable: a token is for the server that
   * issues it (the MCP authorization spec, "Token Handling").
   * @returns Their identifiers, without repeats (none when none was sent); or why they are refused
   */
  checkResources(url: URL, values: string[] = []): { resources: string[] } | { problem: string } {
    const own = this.ownResources(url);
    const resources: string[] = [];
    for (const value of values) {
      const resource = canonicalResource(value);
      if (resource === null) {
        return { problem: 'A resource must be an absolute URI without a fragment (RFC 8707 section 2).' };
      }
      if (!own.includes(resource)) {
        return { problem: `The resource is not one of this server's: ${own.join(', ')}.` };
      }
      if (!resources.includes(resource)) resources.push(resource);
    }
    return { resources };
  }

  /** Whether an access token's audience holds one of this server's resources, on the origin of `url` */
  isOwnAudience(url: URL, audience: string[] | undefined): boolean {
    const own = this.ownResources(url);
    return Array.isArray(audience) && audience.some((resource) => own.includes(resource));
  }

  /**
   * The audience of an access token that this server's token endpoint issues from `grant`, and the
   * grant's own (RFC 8707 §2.2): "The resource value(s) that is acceptable to an authorization server in
   * fulfilling an access token request is at its sole discretion based on local policy or
   * configuration. In the case of a "refresh_token" or "authorization_code" grant type request, such
   * policy may limit the acceptable resources to those that were originally granted by the resource
   * owner or a subset thereof."
   * - `resource` values sent: each must be this server's (checkResources) and within the grant's
   *   resources, so a refresh may narrow but never widen; the token is for them, the grant keeps its
   *   own ("any refresh token that is returned is bound to the full original grant").
   * - None sent: the token is for the grant's resources that are this server's. A grant bound to
   *   another server's resources is refused: each server issues tokens only for itself.
   * - A grant without resources (from before resource binding, or authorized before it): bound now to
   *   this server, its default resource and any sent; the token is for those sent, or the default. On
   *   a server with allowedRedirectHosts, only for a client whose every redirect URI is on those hosts.
   * Every refusal is `invalid_target` (RFC 8707 §2: "The requested resource is invalid, missing,
   * unknown, or malformed"), the requested resource being the one sent or, when none is, the grant's.
   */
  private tokenAudience(
    url: URL,
    grant: Grant,
    clientInfo: ClientInfo,
    requested: string[] = []
  ): { audience: string[]; grantAudience: string[] } | Response {
    const checked = this.checkResources(url, requested);
    if ('problem' in checked) return this.createErrorResponse('invalid_target', checked.problem);
    const sent = checked.resources;

    if (Array.isArray(grant.audience) && grant.audience.length > 0) {
      const granted = grant.audience;
      if (sent.length > 0) {
        if (!sent.every((resource) => granted.some((g) => resourceCovers(g, resource)))) {
          return this.createErrorResponse('invalid_target', 'The resource was not granted: a token request may narrow the grant\'s resources but never widen them.');
        }
        return { audience: sent, grantAudience: granted };
      }
      const own = this.ownResources(url);
      const audience = granted.filter((resource) => own.includes(resource));
      if (audience.length === 0) {
        console.warn('[OAUTH_PROVIDER] Token request for a grant bound to another server:', { userId: shortUserId(grant.userId), grantId: grant.id });
        return this.createErrorResponse('invalid_target', 'This grant is for another server\'s resources; use that server\'s token endpoint.');
      }
      return { audience, grantAudience: granted };
    }

    // A grant without resources: bound now to this server
    if (this.options.allowedRedirectHosts && clientInfo.redirectUris.some((uri) => this.redirectHostProblem(uri))) {
      console.warn('[OAUTH_PROVIDER] Refused to bind a grant from before resource binding to this server: the client has a redirect URI on another host:', { clientId: clientInfo.clientId });
      return this.createErrorResponse('invalid_target', 'This server does not issue tokens to this client; sign in again at the server it belongs to.');
    }
    const fallback = this.defaultResource(url);
    console.log('[OAUTH_PROVIDER] Binding a grant from before resource binding to this server:', { userId: shortUserId(grant.userId), grantId: grant.id });
    return {
      audience: sent.length > 0 ? sent : [fallback],
      grantAudience: [...new Set([fallback, ...sent])],
    };
  }

  /**
   * Local modification (dOAuth, 2026-12-12): why the allowedRedirectHosts option refuses `uri`, or null
   * (also when the option is unset)
   */
  redirectHostProblem(uri: string): string | null {
    const hosts = this.options.allowedRedirectHosts;
    if (!hosts) return null;
    let hostname: string;
    try {
      hostname = new URL(uri).hostname;
    } catch {
      return 'A redirect URI must be an absolute URI';
    }
    return hostListed(hostname, hosts) ? null : `A redirect URI must be on a host this server serves (${hosts.join(', ')})`;
  }

  /** Why this server refuses the redirect URI `uri`: the protocol's rule, then its own hosts; or null */
  redirectUriRefusal(uri: string): string | null {
    return redirectUriProblem(uri) ?? this.redirectHostProblem(uri);
  }

  /**
   * Checks if a URL matches the configured client registration endpoint
   * @param url - The URL to check
   * @returns True if the URL matches the client registration endpoint
   */
  private isClientRegistrationEndpoint(url: URL): boolean {
    if (!this.options.clientRegistrationEndpoint) return false;
    return this.matchEndpoint(url, this.options.clientRegistrationEndpoint);
  }

  /**
   * Parses and validates a token endpoint request (used for both token exchange and revocation)
   * @param request - The HTTP request to parse
   * @returns Promise with parsed body and client info, or error response
   */
  private async parseTokenEndpointRequest(
    request: Request,
    env: any
  ): Promise<
    | {
      body: any;
      clientInfo: ClientInfo;
      isRevocationRequest: boolean;
    }
    | Response
  > {
    // Only accept POST requests
    if (request.method !== 'POST') {
      return this.createErrorResponse('invalid_request', 'Method not allowed', 405);
    }

    let contentType = request.headers.get('Content-Type') || '';
    let body: any = {};

    // According to OAuth 2.0 RFC 6749/7009, requests MUST use application/x-www-form-urlencoded
    if (!contentType.includes('application/x-www-form-urlencoded')) {
      return this.createErrorResponse('invalid_request', 'Content-Type must be application/x-www-form-urlencoded', 400);
    }

    // Process application/x-www-form-urlencoded
    const formData = await request.formData();
    for (const [key, value] of formData.entries()) {
      body[key] = value;
    }
    // Local modification (dOAuth): every `resource` value, as RFC 8707 §2 allows several
    body.resource = formData.getAll('resource').map(String);

    // Get client ID from request
    const authHeader = request.headers.get('Authorization');
    let clientId = '';
    let clientSecret = '';

    // Local modification (dOAuth): RFC 6749 §5.2, invalid_client: "If the client attempted to
    // authenticate via the "Authorization" request header field, the authorization server MUST
    // respond with an HTTP 401 (Unauthorized) status code and include the "WWW-Authenticate"
    // response header field matching the authentication scheme used by the client." Otherwise the
    // section's default, "an HTTP 400 (Bad Request) status code (unless specified otherwise)" (the
    // owner's choice, 2026-12-12): a 401 would need a WWW-Authenticate field (RFC 9110 §15.5.2, "The
    // server generating a 401 response MUST send a WWW-Authenticate header field"), and a client that
    // sent its credentials in the form, or none, used no HTTP authentication scheme to name in one.
    const usedBasic = !!authHeader && authHeader.startsWith('Basic ');
    const invalidClient = (description: string) =>
      usedBasic
        ? this.createErrorResponse('invalid_client', description, 401, { 'WWW-Authenticate': 'Basic realm="OAuth"' })
        : this.createErrorResponse('invalid_client', description, 400);

    if (usedBasic) {
      // Basic auth (RFC 6749 §2.3.1: the client ID and secret are form-urlencoded, then joined)
      try {
        const credentials = atob(authHeader!.substring(6));
        const separator = credentials.indexOf(':');
        if (separator < 0) throw new Error('no separator');
        clientId = decodeURIComponent(credentials.slice(0, separator));
        clientSecret = decodeURIComponent(credentials.slice(separator + 1));
      } catch {
        // Not base64, no colon, or a bad percent-encoding: an authentication that failed, not a crash
        return invalidClient('Client authentication failed: malformed HTTP Basic credentials');
      }
    } else {
      // Form parameters
      clientId = body.client_id;
      clientSecret = body.client_secret || '';
    }

    if (!clientId) {
      return invalidClient('Client ID is required');
    }

    // Verify client exists
    console.log(`[OAUTH_PROVIDER] Looking up client ID: ${clientId}`);
    const clientInfo = await this.getClient(env, clientId);
    if (!clientInfo) {
      return invalidClient('Client not found');
    }

    // Determine authentication requirements based on token endpoint auth method
    const isPublicClient = clientInfo.tokenEndpointAuthMethod === 'none';

    // For confidential clients, validate the secret
    if (!isPublicClient) {
      if (!clientSecret) {
        return invalidClient('Client authentication failed: missing client_secret');
      }

      // Verify the client secret matches
      if (!clientInfo.clientSecret) {
        return invalidClient('Client authentication failed: client has no registered secret');
      }

      const providedSecretHash = await hashSecret(clientSecret);
      if (providedSecretHash !== clientInfo.clientSecret) {
        return invalidClient('Client authentication failed: invalid client_secret');
      }
    }

    // Determine if this is a revocation request
    // RFC 7009: Revocation requests have 'token' parameter but no 'grant_type'
    const isRevocationRequest = !body.grant_type && !!body.token;

    return {
      body,
      clientInfo,
      isRevocationRequest,
    };
  }

  /**
   * Checks if a URL matches a specific API route
   * @param url - The URL to check
   * @param route - The API route to check against
   * @returns True if the URL matches the API route
   */
  private matchApiRoute(url: URL, route: string): boolean {
    if (this.isPath(route)) {
      // It's a path - match only the pathname
      return url.pathname.startsWith(route);
    } else {
      // It's a full URL - match the entire URL including hostname
      const apiUrl = new URL(route);
      return url.hostname === apiUrl.hostname && url.pathname.startsWith(apiUrl.pathname);
    }
  }

  /**
   * Checks if a URL is an API request based on the configured API route(s)
   * @param url - The URL to check
   * @returns True if the URL matches any of the API routes
   */
  private isApiRequest(url: URL): boolean {
    // Check each route in our array of validated API handlers
    for (const [route, _] of this.typedApiHandlers) {
      if (this.matchApiRoute(url, route)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Finds the appropriate API handler for a URL
   * @param url - The URL to find a handler for
   * @returns The TypedHandler for the URL, or undefined if no handler matches
   */
  private findApiHandlerForUrl(url: URL): TypedHandler | undefined {
    // Check each route in our array of validated API handlers
    for (const [route, handler] of this.typedApiHandlers) {
      if (this.matchApiRoute(url, route)) {
        return handler;
      }
    }
    return undefined;
  }

  /**
   * Gets the full URL for an endpoint, using the provided request URL's
   * origin for endpoints specified as just paths
   * @param endpoint - The endpoint configuration (path or full URL)
   * @param requestUrl - The URL of the incoming request
   * @returns The full URL for the endpoint
   */
  private getFullEndpointUrl(endpoint: string, requestUrl: URL): string {
    if (this.isPath(endpoint)) {
      // It's a path - use the request URL's origin
      return `${requestUrl.origin}${endpoint}`;
    } else {
      // It's already a full URL
      return endpoint;
    }
  }

  /**
   * Adds CORS headers to a response
   * @param response - The response to add CORS headers to
   * @param request - The original request
   * @returns A new Response with CORS headers added
   */
  private addCorsHeaders(response: Response, request: Request): Response {
    // Get the Origin header from the request
    const origin = request.headers.get('Origin');

    // Local modification (dOAuth, 2026-12-13): with corsAllowedHosts, only those hosts' pages get CORS
    // headers. The answer then depends on Origin, so it says so to caches, with or without one (Fetch,
    // "CORS protocol and HTTP caches").
    if (this.options.corsAllowedHosts) {
      const varied = new Response(response.body, response);
      varied.headers.append('Vary', 'Origin');
      if (!origin || !this.corsOriginAllowed(origin)) {
        return varied;
      }
      response = varied;
    }

    // If there's no Origin header, return the original response
    if (!origin) {
      return response;
    }

    // Create a new response that copies all properties from the original response
    // This makes the response mutable so we can modify its headers
    const newResponse = new Response(response.body, response);

    // Add CORS headers
    newResponse.headers.set('Access-Control-Allow-Origin', origin);
    newResponse.headers.set('Access-Control-Allow-Methods', '*');
    // Include Authorization explicitly since it's not included in * for security reasons
    newResponse.headers.set('Access-Control-Allow-Headers', 'Authorization, *');
    newResponse.headers.set('Access-Control-Max-Age', '86400'); // 24 hours
    // Local modification (dOAuth, 2026-12-13): a server without corsAllowedHosts echoes any origin, so
    // the answer depends on Origin and says so to caches (Fetch, "CORS protocol and HTTP caches").
    // With corsAllowedHosts, Vary was added above.
    if (!this.options.corsAllowedHosts) {
      newResponse.headers.append('Vary', 'Origin');
    }

    return newResponse;
  }

  /**
   * Local modification (dOAuth, 2026-12-13): whether a page on `origin` (the request's Origin header)
   * may read this server's answers: an https origin on the default port, whose host corsAllowedHosts
   * lists. An origin is a scheme, a host and a port only, so anything else (`null`, a path) is refused.
   */
  private corsOriginAllowed(origin: string): boolean {
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      return false;
    }
    if (url.protocol !== 'https:' || url.port !== '' || url.origin !== origin) {
      return false;
    }
    return hostListed(url.hostname, this.options.corsAllowedHosts ?? []);
  }

  /**
   * Handles the OAuth metadata discovery endpoint
   * Implements RFC 8414 for OAuth Server Metadata
   * @param requestUrl - The URL of the incoming request
   * @returns Response with OAuth server metadata
   */
  private async handleMetadataDiscovery(requestUrl: URL): Promise<Response> {
    // For endpoints specified as paths, use the request URL's origin
    const tokenEndpoint = this.getFullEndpointUrl(this.options.tokenEndpoint, requestUrl);
    const authorizeEndpoint = this.getFullEndpointUrl(this.options.authorizeEndpoint, requestUrl);

    let registrationEndpoint: string | undefined = undefined;
    if (this.options.clientRegistrationEndpoint) {
      registrationEndpoint = this.getFullEndpointUrl(this.options.clientRegistrationEndpoint, requestUrl);
    }

    // Determine supported response types
    const responseTypesSupported = ['code'];

    // Add token response type if implicit flow is allowed
    if (this.options.allowImplicitFlow) {
      responseTypesSupported.push('token');
    }

    const metadata = {
      issuer: new URL(tokenEndpoint).origin,
      authorization_endpoint: authorizeEndpoint,
      token_endpoint: tokenEndpoint,
      // not implemented: jwks_uri
      registration_endpoint: registrationEndpoint,
      scopes_supported: this.options.scopesSupported,
      response_types_supported: responseTypesSupported,
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      // Support "none" auth method for public clients
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'],
      // not implemented: token_endpoint_auth_signing_alg_values_supported
      // not implemented: service_documentation
      // not implemented: ui_locales_supported
      // not implemented: op_policy_uri
      // not implemented: op_tos_uri
      revocation_endpoint: tokenEndpoint, // Reusing token endpoint for revocation
      // Revocation shares the token endpoint's client authentication
      revocation_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'],
      // not implemented: revocation_endpoint_auth_signing_alg_values_supported
      // not implemented: introspection_endpoint
      // not implemented: introspection_endpoint_auth_methods_supported
      // not implemented: introspection_endpoint_auth_signing_alg_values_supported
      code_challenge_methods_supported: ['S256'], // PKCE is required, with S256 only
      // Local modification (dOAuth, 2026-12-12): RFC 9728 §4, "JSON array containing a list of resource
      // identifiers for OAuth protected resources that can be used with this authorization server":
      // the only resources its tokens are for (RFC 8707; see the resourceIndicators option)
      protected_resources: this.ownResources(requestUrl),
    };

    return new Response(JSON.stringify(metadata), {
      headers: { 'Content-Type': 'application/json' },
    });
  }

  /**
   * Local modification (dOAuth): a Protected Resource Metadata document (RFC 9728 §2, §3.2)
   * @param requestUrl - The URL of the incoming request
   * @param path - The protected resource's path ('' for the origin), from protectedResourceFor
   */
  private handleProtectedResourceMetadata(requestUrl: URL, path: string): Response {
    const options = this.options.protectedResourceMetadata!;
    const metadata = {
      // RFC 9728 §3.3: identical to the resource identifier the well-known URL was formed from
      resource: `${requestUrl.origin}${path}`,
      // This server's own authorization server: the issuer of handleMetadataDiscovery's document
      authorization_servers: [new URL(this.getFullEndpointUrl(this.options.tokenEndpoint, requestUrl)).origin],
      // handleApiRequest reads the access token from the Authorization header only (RFC 6750 §2.1)
      bearer_methods_supported: ['header'],
      scopes_supported: this.options.scopesSupported,
      resource_name: options.resourceName,
      resource_documentation: options.resourceDocumentation,
    };

    return new Response(JSON.stringify(metadata), {
      headers: { 'Content-Type': 'application/json' },
    });
  }

  /**
   * Handles client authentication and token issuance via the token endpoint
   * Supports authorization_code and refresh_token grant types
   * @param body - The parsed request body
   * @param clientInfo - The authenticated client information
   * @param env - Cloudflare Worker environment variables
   * @returns Response with token data or error
   */
  private async handleTokenRequest(body: any, clientInfo: ClientInfo, env: any, url: URL): Promise<Response> {
    // Handle different grant types
    const grantType = body.grant_type;

    if (grantType === 'authorization_code') {
      return this.handleAuthorizationCodeGrant(body, clientInfo, env, url);
    } else if (grantType === 'refresh_token') {
      return this.handleRefreshTokenGrant(body, clientInfo, env, url);
    } else {
      return this.createErrorResponse('unsupported_grant_type', 'Grant type not supported');
    }
  }

  /**
   * Handles the authorization code grant type
   * Exchanges an authorization code for access and refresh tokens
   * @param body - The parsed request body
   * @param clientInfo - The authenticated client information
   * @param env - Cloudflare Worker environment variables
   * @param url - The token request's URL (this server's origin, for its resources)
   * @returns Response with token data or error
   */
  private async handleAuthorizationCodeGrant(body: any, clientInfo: ClientInfo, env: any, url: URL): Promise<Response> {
    console.log('[OAUTH_PROVIDER] Handling authorization_code grant');
    const code = body.code;
    const redirectUri = body.redirect_uri;
    const codeVerifier = body.code_verifier;

    if (!code) {
      return this.createErrorResponse('invalid_request', 'Authorization code is required');
    }

    // Parse the authorization code to extract user ID and grant ID
    const codeParts = code.split(':');
    if (codeParts.length !== 3) {
      return this.createErrorResponse('invalid_grant', 'Invalid authorization code format');
    }

    const [userId, grantId, _] = codeParts;

    // Get the grant
    const store = oauthStore(env);
    const grantData: Grant | null = await store.getGrant(userId, grantId);

    if (!grantData) {
      return this.createErrorResponse('invalid_grant', 'Grant not found or authorization code expired');
    }

    // Verify that the grant contains an auth code hash; a code that was exchanged already is refused,
    // and if it is that very code, the grant is revoked (see refuseUsedCode)
    const codeHash = await hashSecret(code);
    if (!grantData.authCodeId) {
      return this.refuseUsedCode(store, grantData, codeHash);
    }

    // Verify the authorization code by comparing its hash to the one in the grant
    if (codeHash !== grantData.authCodeId) {
      return this.createErrorResponse('invalid_grant', 'Invalid authorization code');
    }

    // Verify client ID matches
    if (grantData.clientId !== clientInfo.clientId) {
      return this.createErrorResponse('invalid_grant', 'Client ID mismatch');
    }

    // PKCE with S256 is required for every code (dOAuth protocol rule, 2026-11-20; OAuth 2.1 §4.1.1,
    // RFC 9700 §2.1.1). A code issued without it, or with another method, is not valid under these
    // rules (RFC 6749 §5.2 invalid_grant).
    if (!grantData.codeChallenge) {
      return this.createErrorResponse('invalid_grant', 'Authorization code was issued without PKCE');
    }
    if (grantData.codeChallengeMethod !== 'S256') {
      return this.createErrorResponse('invalid_grant', 'Unsupported PKCE code_challenge_method');
    }

    // Verify redirect URI if provided
    if (redirectUri && !isRegisteredRedirectUri(clientInfo, redirectUri)) {
      return this.createErrorResponse('invalid_grant', 'Invalid redirect URI');
    }

    // A redirect_uri sent here must be the one the code was issued for (RFC 6749 §4.1.3). Sending it
    // is optional: OAuth 2.1 (draft 17, §10.2) dropped RFC 6749's requirement, since PKCE, required
    // above, binds the code to the client that asked for it.
    if (redirectUri && grantData.redirectUri && redirectUri !== grantData.redirectUri) {
      return this.createErrorResponse('invalid_grant', 'redirect_uri does not match the authorization request');
    }

    // Verify the code verifier against the stored S256 challenge (RFC 7636 §4.6)
    if (!codeVerifier) {
      return this.createErrorResponse('invalid_request', 'code_verifier is required for PKCE');
    }
    const verifierHash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier));
    const calculatedChallenge = base64UrlEncode(String.fromCharCode(...new Uint8Array(verifierHash)));
    if (calculatedChallenge !== grantData.codeChallenge) {
      return this.createErrorResponse('invalid_grant', 'Invalid PKCE code_verifier');
    }

    // Local modification (dOAuth): the resources the access token is for (RFC 8707 §2.2). A refusal
    // leaves the code unused, so the client may try again within its 10 minutes.
    const binding = this.tokenAudience(url, grantData, clientInfo, body.resource);
    if (binding instanceof Response) return binding;

    // Code is valid - generate tokens. Local modification (dOAuth): the grant's refresh tokens carry a
    // MAC under a key of its own, so each one is recognized after it is rotated out (mintRefreshToken)
    const accessTokenSecret = generateRandomString(TOKEN_LENGTH);
    grantData.refreshTokenFamilyKey = generateRefreshTokenFamilyKey();

    const accessToken = `${userId}:${grantId}:${accessTokenSecret}`;
    const refreshToken = await mintRefreshToken(userId, grantId, grantData.refreshTokenFamilyKey);

    // Use WebCrypto to generate token IDs from the full token strings
    const accessTokenId = await generateTokenId(accessToken);
    const refreshTokenId = await generateTokenId(refreshToken);

    // Define the access token TTL, may be updated by callback if provided
    let accessTokenTTL = this.options.accessTokenTTL!;

    // Get the encryption key for props by unwrapping it using the auth code
    const encryptionKey = await unwrapKeyWithToken(code, grantData.authCodeWrappedKey!);

    // Default to using the same encryption key and props for both grant and access token
    let grantEncryptionKey = encryptionKey;
    let accessTokenEncryptionKey = encryptionKey;
    let encryptedAccessTokenProps = grantData.encryptedProps;

    // Process token exchange callback if provided
    if (this.options.tokenExchangeCallback) {
      // Decrypt the existing props to provide them to the callback
      const decryptedProps = await decryptProps(encryptionKey, grantData.encryptedProps);

      // Default to using the original props for both grant and token
      let grantProps = decryptedProps;
      let accessTokenProps = decryptedProps;

      const callbackOptions: TokenExchangeCallbackOptions = {
        grantType: 'authorization_code',
        clientId: clientInfo.clientId,
        userId: userId,
        scope: grantData.scope,
        props: decryptedProps,
      };

      const callbackResult = await Promise.resolve(this.options.tokenExchangeCallback(callbackOptions));

      if (callbackResult) {
        // Use the returned props if provided, otherwise keep the original props
        if (callbackResult.newProps) {
          grantProps = callbackResult.newProps;

          // If accessTokenProps wasn't explicitly specified, use the updated newProps for the token too
          // This ensures token props are updated when only newProps are specified
          if (!callbackResult.accessTokenProps) {
            accessTokenProps = callbackResult.newProps;
          }
        }

        // If accessTokenProps was explicitly specified, use those
        if (callbackResult.accessTokenProps) {
          accessTokenProps = callbackResult.accessTokenProps;
        }

        // If accessTokenTTL was specified, use that for this token
        if (callbackResult.accessTokenTTL !== undefined) {
          accessTokenTTL = callbackResult.accessTokenTTL;
        }
      }

      // Re-encrypt the potentially updated grant props
      const grantResult = await encryptProps(grantProps);
      grantData.encryptedProps = grantResult.encryptedData;
      grantEncryptionKey = grantResult.key;

      // Re-encrypt the access token props if they're different from grant props
      if (accessTokenProps !== grantProps) {
        const tokenResult = await encryptProps(accessTokenProps);
        encryptedAccessTokenProps = tokenResult.encryptedData;
        accessTokenEncryptionKey = tokenResult.key;
      } else {
        // If they're the same, use the grant's encrypted data and key
        encryptedAccessTokenProps = grantData.encryptedProps;
        accessTokenEncryptionKey = grantEncryptionKey;
      }
    }

    // Calculate the access token expiration time (after callback might have updated TTL)
    const now = Math.floor(Date.now() / 1000);
    const accessTokenExpiresAt = now + accessTokenTTL;

    // Wrap the keys for the new tokens
    const accessTokenWrappedKey = await wrapKeyWithToken(accessToken, accessTokenEncryptionKey);
    const refreshTokenWrappedKey = await wrapKeyWithToken(refreshToken, grantEncryptionKey);

    // Update the grant:
    // - Remove the auth code hash (it's single-use)
    // - Remove PKCE-related fields (one-time use)
    // - Remove auth code wrapped key (no longer needed)
    // - Add the refresh token hash and wrapped key
    // - Give it the end of an unused sign-in instead of the code's 10 minutes (see UNUSED_SIGN_IN_TTL)
    delete grantData.authCodeId;
    grantData.usedAuthCodeId = codeHash; // to recognize this code if it is presented again
    delete grantData.codeChallenge;
    delete grantData.codeChallengeMethod;
    delete grantData.authCodeWrappedKey;
    delete grantData.redirectUri;
    grantData.refreshTokenId = refreshTokenId;
    grantData.refreshTokenWrappedKey = refreshTokenWrappedKey;
    grantData.previousRefreshTokenId = undefined; // No previous token for first use
    grantData.previousRefreshTokenWrappedKey = undefined; // No previous token for first use
    grantData.audience = binding.grantAudience; // Local modification (dOAuth): see tokenAudience

    // Access token with denormalized grant information
    const accessTokenData: Token = {
      id: accessTokenId,
      grantId: grantId,
      userId: userId,
      createdAt: now,
      expiresAt: accessTokenExpiresAt,
      wrappedEncryptionKey: accessTokenWrappedKey,
      audience: binding.audience,
      grant: {
        clientId: grantData.clientId,
        scope: grantData.scope,
        encryptedProps: encryptedAccessTokenProps,
      },
    };

    // Update the grant with the refresh token hash and its end, and save the access token with its TTL
    // (the potentially callback-provided one). Local modification (dOAuth): the store does both only
    // while the grant still holds this code, so a code is redeemed once even by concurrent requests
    // (RFC 6749 §4.1.2).
    if (!(await store.exchangeCode(grantData, codeHash, accessTokenData, accessTokenTTL))) {
      console.warn('[OAUTH_PROVIDER] Authorization code was redeemed by another request:', { userId: shortUserId(userId), grantId });
      // The other request used this same code: a second use, so revoke what the first one got
      return this.refuseUsedCode(store, await store.getGrant(userId, grantId), codeHash);
    }
    console.log('[OAUTH_PROVIDER] Updated grant after authorization code exchange:', { userId: shortUserId(userId), grantId });
    console.log('[OAUTH_PROVIDER] Stored new access token:', { userId: shortUserId(userId), grantId, tokenId: accessTokenId, expiresAt: accessTokenExpiresAt });

    // Return the tokens
    return new Response(
      JSON.stringify({
        access_token: accessToken,
        token_type: 'bearer',
        expires_in: accessTokenTTL,
        refresh_token: refreshToken,
        scope: grantData.scope.join(' '),
      }),
      {
        headers: { 'Content-Type': 'application/json' },
      }
    );
  }

  /**
   * Local modification (dOAuth, the owner's decision of 2026-12-01): refuses an authorization code
   * whose grant has already been exchanged, and, when the presented code is the very code that was
   * exchanged, revokes the grant with its tokens. RFC 6749 §4.1.2: "If an authorization code is used
   * more than once, the authorization server MUST deny the request and SHOULD revoke (when possible)
   * all tokens previously issued based on that authorization code." The proof is the code's hash,
   * kept in the grant as usedAuthCodeId: the `userId:grantId` prefix of a code is not secret (access
   * and refresh tokens carry it too), so a guessed code with a known prefix revokes nothing.
   * @param grant - The grant as read now (null if it is gone)
   * @param codeHash - The hash of the presented code
   */
  private async refuseUsedCode(store: OAuthStore, grant: Grant | null, codeHash: string): Promise<Response> {
    if (grant && grant.usedAuthCodeId && grant.usedAuthCodeId === codeHash) {
      await store.revokeGrant(grant.userId, grant.id);
      console.warn('[OAUTH_PROVIDER] Authorization code used again: grant revoked:', { userId: shortUserId(grant.userId), grantId: grant.id });
    }
    return this.createErrorResponse('invalid_grant', 'Authorization code already used');
  }

  /**
   * Handles the refresh token grant type
   * Issues a new access token using a refresh token
   * @param body - The parsed request body
   * @param clientInfo - The authenticated client information
   * @param env - Cloudflare Worker environment variables
   * @param url - The token request's URL (this server's origin, for its resources)
   * @returns Response with token data or error
   */
  private async handleRefreshTokenGrant(body: any, clientInfo: ClientInfo, env: any, url: URL): Promise<Response> {
    console.log('[OAUTH_PROVIDER] Handling refresh_token grant');
    // Local modification (dOAuth, run-1 audit lead 5): the store writes the rotated grant back
    // only if no other request changed it since this one read it. If one did, read it again: a
    // grant revoked in between (logout) is gone, so the refresh fails instead of bringing it back;
    // a concurrent refresh with the same token has left this token as the previous one, which
    // still works.
    for (let attempt = 1; attempt <= MAX_REFRESH_ATTEMPTS; attempt++) {
      const response = await this.refreshTokenGrantAttempt(body, clientInfo, env, url);
      if (response !== GRANT_CHANGED) return response;
      console.warn('[OAUTH_PROVIDER] Grant changed during refresh, reading it again:', { attempt });
    }
    throw new Error(`Refresh: the grant changed during ${MAX_REFRESH_ATTEMPTS} attempts in a row`);
  }

  /**
   * One attempt at the refresh token grant
   * @returns The response, or GRANT_CHANGED when another request changed the grant in between
   */
  private async refreshTokenGrantAttempt(
    body: any,
    clientInfo: ClientInfo,
    env: any,
    url: URL
  ): Promise<Response | typeof GRANT_CHANGED> {
    const refreshToken = body.refresh_token;

    if (!refreshToken) {
      return this.createErrorResponse('invalid_request', 'Refresh token is required');
    }

    // Parse the token to extract user ID and grant ID
    const tokenParts = refreshToken.split(':');
    if (tokenParts.length !== 3) {
      return this.createErrorResponse('invalid_grant', 'Invalid token format');
    }

    const [userId, grantId, _] = tokenParts;

    // Calculate the token hash
    const providedTokenHash = await generateTokenId(refreshToken);

    // Get the associated grant using userId in the key
    const store = oauthStore(env);
    const grantData: Grant | null = await store.getGrant(userId, grantId);

    if (!grantData) {
      return this.createErrorResponse('invalid_grant', 'Grant not found');
    }
    // The refresh token state as read, for the conditional write below
    const readState = {
      refreshTokenId: grantData.refreshTokenId,
      previousRefreshTokenId: grantData.previousRefreshTokenId,
    };

    // Check if the provided token matches either the current or previous refresh token, or (local
    // modification, dOAuth) is another refresh token issued for this grant and rotated out since
    const isCurrentToken = grantData.refreshTokenId === providedTokenHash;
    const isPreviousToken = grantData.previousRefreshTokenId === providedTokenHash;

    if (!isCurrentToken && !isPreviousToken && !(await isRefreshTokenOfGrant(grantData, refreshToken))) {
      return this.createErrorResponse('invalid_grant', 'Invalid refresh token');
    }

    // Verify client ID matches
    if (grantData.clientId !== clientInfo.clientId) {
      return this.createErrorResponse('invalid_grant', 'Client ID mismatch');
    }

    // Local modification (dOAuth, 2026-12-12): refresh token rotation for public clients. OAuth 2.1
    // (draft 17) §4.3.1, as RFC 9700 §4.14.2: "Authorization servers MUST utilize one of these methods
    // to detect refresh token replay by malicious actors for public clients"; with rotation, "The
    // previous refresh token is invalidated, but information about the relationship is retained by the
    // authorization server. If a refresh token is compromised and subsequently used by both the
    // attacker and the legitimate client, one of them will present an invalidated refresh token, which
    // will inform the authorization server of the breach. The authorization server cannot determine
    // which party submitted the invalid refresh token, but it will revoke the active refresh token as
    // well as the access authorization grant associated with it." (RFC 9700's sentence ends at "the
    // active refresh token".) The MCP authorization spec ("Token Theft") requires this rotation for
    // public clients. The other method, sender-constrained tokens (DPoP, mTLS), is not implemented. A
    // confidential client authenticates at every refresh, so its previous token stays valid until the
    // new one is used, as below.
    const isPublicClient = clientInfo.tokenEndpointAuthMethod === 'none';
    if (!isCurrentToken) {
      if (isPublicClient) {
        await store.revokeGrant(userId, grantId);
        console.warn('[OAUTH_PROVIDER] A rotated-out refresh token was presented again: grant revoked:', { userId: shortUserId(userId), grantId, clientId: clientInfo.clientId });
        return this.createErrorResponse('invalid_grant', 'Refresh token already used; the grant is revoked');
      }
      // An older token, or a previous one kept without its key (rotated out while the client was public)
      if (!isPreviousToken || !grantData.previousRefreshTokenWrappedKey) {
        return this.createErrorResponse('invalid_grant', 'Invalid refresh token');
      }
    }

    // Local modification (dOAuth): refuse, and delete, grants issued before the cutoff. A grant
    // without a numeric createdAt counts as older than any cutoff.
    const cutoff = this.options.grantsIssuedBefore;
    if (cutoff && !(typeof grantData.createdAt === 'number' && grantData.createdAt >= cutoff)) {
      await store.deleteGrant(userId, grantId);
      console.warn('[OAUTH_PROVIDER] Refused refresh of a grant issued before the cutoff:', { userId: shortUserId(userId), grantId });
      return this.createErrorResponse('invalid_grant', 'This grant predates the current login rules; log in again');
    }

    // Local modification (dOAuth): the resources the access token is for, which may narrow but never
    // widen the grant's (RFC 8707 §2.2). A refusal leaves the refresh token as it was.
    const binding = this.tokenAudience(url, grantData, clientInfo, body.resource);
    if (binding instanceof Response) return binding;

    // Generate new access token with embedded user and grant IDs
    const accessTokenSecret = generateRandomString(TOKEN_LENGTH);
    const newAccessToken = `${userId}:${grantId}:${accessTokenSecret}`;
    const accessTokenId = await generateTokenId(newAccessToken);

    // Always issue a new refresh token with each use (local modification, dOAuth: tagged under the
    // grant's family key, which a grant from before gets now; see mintRefreshToken)
    if (!grantData.refreshTokenFamilyKey) {
      grantData.refreshTokenFamilyKey = generateRefreshTokenFamilyKey();
    }
    const newRefreshToken = await mintRefreshToken(userId, grantId, grantData.refreshTokenFamilyKey);
    const newRefreshTokenId = await generateTokenId(newRefreshToken);

    // Define the access token TTL, may be updated by callback if provided
    let accessTokenTTL = this.options.accessTokenTTL!;

    // Determine which wrapped key to use for unwrapping
    let wrappedKeyToUse: string;
    if (isCurrentToken) {
      wrappedKeyToUse = grantData.refreshTokenWrappedKey!;
    } else {
      wrappedKeyToUse = grantData.previousRefreshTokenWrappedKey!;
    }

    // Unwrap the encryption key using the refresh token
    const encryptionKey = await unwrapKeyWithToken(refreshToken, wrappedKeyToUse);

    // Default to using the same encryption key and props for both grant and access token
    let grantEncryptionKey = encryptionKey;
    let accessTokenEncryptionKey = encryptionKey;
    let encryptedAccessTokenProps = grantData.encryptedProps;

    // Process token exchange callback if provided
    if (this.options.tokenExchangeCallback) {
      // Decrypt the existing props to provide them to the callback
      const decryptedProps = await decryptProps(encryptionKey, grantData.encryptedProps);

      // Default to using the original props for both grant and token
      let grantProps = decryptedProps;
      let accessTokenProps = decryptedProps;

      const callbackOptions: TokenExchangeCallbackOptions = {
        grantType: 'refresh_token',
        clientId: clientInfo.clientId,
        userId: userId,
        scope: grantData.scope,
        props: decryptedProps,
      };

      const callbackResult = await Promise.resolve(this.options.tokenExchangeCallback(callbackOptions));

      let grantPropsChanged = false;
      if (callbackResult) {
        // Use the returned props if provided, otherwise keep the original props
        if (callbackResult.newProps) {
          grantProps = callbackResult.newProps;
          grantPropsChanged = true;

          // If accessTokenProps wasn't explicitly specified, use the updated newProps for the token too
          // This ensures token props are updated when only newProps are specified
          if (!callbackResult.accessTokenProps) {
            accessTokenProps = callbackResult.newProps;
          }
        }

        // If accessTokenProps was explicitly specified, use those
        if (callbackResult.accessTokenProps) {
          accessTokenProps = callbackResult.accessTokenProps;
        }

        // If accessTokenTTL was specified, use that for this token
        if (callbackResult.accessTokenTTL !== undefined) {
          accessTokenTTL = callbackResult.accessTokenTTL;
        }
      }

      // Only re-encrypt the grant props if they've changed
      if (grantPropsChanged) {
        // Re-encrypt the updated grant props
        const grantResult = await encryptProps(grantProps);
        grantData.encryptedProps = grantResult.encryptedData;

        // If the encryption key changed, we need to re-wrap the previous token key
        if (grantResult.key !== encryptionKey) {
          grantEncryptionKey = grantResult.key;
          wrappedKeyToUse = await wrapKeyWithToken(refreshToken, grantEncryptionKey);
        } else {
          grantEncryptionKey = grantResult.key;
        }
      }

      // Re-encrypt the access token props if they're different from grant props
      if (accessTokenProps !== grantProps) {
        const tokenResult = await encryptProps(accessTokenProps);
        encryptedAccessTokenProps = tokenResult.encryptedData;
        accessTokenEncryptionKey = tokenResult.key;
      } else {
        // If they're the same, use the grant's encrypted data and key
        encryptedAccessTokenProps = grantData.encryptedProps;
        accessTokenEncryptionKey = grantEncryptionKey;
      }
    }

    // Calculate the access token expiration time (after callback might have updated TTL)
    const now = Math.floor(Date.now() / 1000);
    const accessTokenExpiresAt = now + accessTokenTTL;

    // Wrap the key for both the new access token and refresh token
    const accessTokenWrappedKey = await wrapKeyWithToken(newAccessToken, accessTokenEncryptionKey);
    const newRefreshTokenWrappedKey = await wrapKeyWithToken(newRefreshToken, grantEncryptionKey);

    // Update the grant with the token rotation information

    if (isPublicClient) {
      // Local modification (dOAuth, 2026-12-12): a public client's token is invalidated here, and only
      // its hash is kept, to recognize it if it comes back (see above). Its wrapped key is dropped: it
      // can't be used again. OAuth 2.1 §4.3.3 names the cost: "a failure to deliver the refresh token
      // response (e.g., due to a network error) can leave the client holding only an invalidated
      // refresh token, forcing a new authorization flow."
      grantData.previousRefreshTokenId = providedTokenHash;
      grantData.previousRefreshTokenWrappedKey = undefined;
    } else {
      // A confidential client (upstream's rule, kept for these clients only): the token which the
      // client used this time becomes the "previous" token, so that the client can always use the
      // same token again next time. It's important that the client can always retry when a
      // transient failure occurs. Under the strict requirement, if the failure occurred after the
      // server rotated the token but before the client managed to store the updated token, then the
      // client no longer has any valid refresh token and has effectively lost its grant. So instead,
      // we don't invalidate the old token until the client successfully uses a newer token. OAuth 2.1
      // §4.3.3 allows it: the server "MAY revoke the old refresh token after issuing a new refresh
      // token to the client".
      grantData.previousRefreshTokenId = providedTokenHash;
      grantData.previousRefreshTokenWrappedKey = wrappedKeyToUse;
    }

    // The newly-generated token becomes the new "current" token.
    grantData.refreshTokenId = newRefreshTokenId;
    grantData.refreshTokenWrappedKey = newRefreshTokenWrappedKey;
    grantData.audience = binding.grantAudience; // Local modification (dOAuth): see tokenAudience

    // New access token with denormalized grant information
    const accessTokenData: Token = {
      id: accessTokenId,
      grantId: grantId,
      userId: userId,
      createdAt: now,
      expiresAt: accessTokenExpiresAt,
      wrappedEncryptionKey: accessTokenWrappedKey,
      audience: binding.audience,
      grant: {
        clientId: grantData.clientId,
        scope: grantData.scope,
        encryptedProps: encryptedAccessTokenProps,
      },
    };

    // Save the updated grant, and the access token with its TTL (the potentially callback-provided
    // one). A D1 store does both only if the grant is still as read above (see handleRefreshTokenGrant).
    if (!(await store.rotateRefresh(grantData, readState, accessTokenData, accessTokenTTL))) {
      return GRANT_CHANGED;
    }
    console.log('[OAUTH_PROVIDER] Updated grant after refresh token exchange:', { userId: shortUserId(userId), grantId });
    console.log('[OAUTH_PROVIDER] Stored new access token:', { userId: shortUserId(userId), grantId, tokenId: accessTokenId, expiresAt: accessTokenExpiresAt });

    // Return the new access token and refresh token
    return new Response(
      JSON.stringify({
        access_token: newAccessToken,
        token_type: 'bearer',
        expires_in: accessTokenTTL,
        refresh_token: newRefreshToken,
        scope: grantData.scope.join(' '),
      }),
      {
        headers: { 'Content-Type': 'application/json' },
      }
    );
  }

  /**
   * Handles OAuth 2.0 token revocation requests (RFC 7009)
   * @param body - The parsed request body containing revocation parameters
   * @param env - Cloudflare Worker environment variables
   * @returns Response confirming revocation or error
   */
  private async handleRevocationRequest(body: any, clientInfo: ClientInfo, env: any): Promise<Response> {
    // Handle the revocation request
    return this.revokeToken(body, clientInfo, env);
  }

  /**
   * - Access tokens: Revokes only the specific token
   * - Refresh tokens: Revokes the entire grant (access + refresh tokens)
   * RFC 7009 §2.1: only the client the token was issued to may revoke it; §2.2: respond 200 when the
   * token was revoked or is invalid.
   * @param body - The parsed request body containing token parameter
   * @param clientInfo - The authenticated client making the request
   * @param env - Cloudflare Worker environment variables
   * @returns Response confirming revocation or error
   */
  private async revokeToken(body: any, clientInfo: ClientInfo, env: any): Promise<Response> {
    const token = body.token;

    if (!token) {
      return this.createErrorResponse('invalid_request', 'Token parameter is required');
    }
    const tokenParts = token.split(':');
    if (tokenParts.length !== 3) {
      return new Response(null, { status: 200 });
    }

    const [userId, grantId, _] = tokenParts;
    const tokenId = await generateTokenId(token);

    const isAccessToken = await this.validateAccessToken(tokenId, userId, grantId, env);
    const isRefreshToken = !isAccessToken && (await this.validateRefreshToken(tokenId, userId, grantId, env));

    if (isAccessToken || isRefreshToken) {
      // The owning client: from the access token record, or from the grant for a refresh token
      const store = oauthStore(env);
      const ownerClientId: string | undefined = isAccessToken
        ? (await store.getToken(userId, grantId, tokenId))?.grant.clientId
        : (await store.getGrant(userId, grantId))?.clientId;
      if (ownerClientId === undefined) {
        // Removed in the meantime: nothing left to revoke (RFC 7009 §2.2)
        return new Response(null, { status: 200 });
      }
      if (ownerClientId !== clientInfo.clientId) {
        // RFC 6749 §5.2 invalid_grant covers a grant "issued to another client"
        return this.createErrorResponse('invalid_grant', 'Token was not issued to this client');
      }
      if (isAccessToken) {
        await this.revokeSpecificAccessToken(tokenId, userId, grantId, env);
      } else {
        await this.createOAuthHelpers(env).revokeGrant(grantId, userId);
      }
    }
    return new Response(null, { status: 200 });
  }

  /**
   * Revokes a specific access token without affecting the refresh token
   * @param tokenId - The hashed token ID
   * @param userId - The user ID extracted from the token
   * @param grantId - The grant ID extracted from the token
   * @param env - Cloudflare Worker environment variables
   */
  private async revokeSpecificAccessToken(tokenId: string, userId: string, grantId: string, env: any): Promise<void> {
    await oauthStore(env).deleteToken(userId, grantId, tokenId);
  }

  /**
   * Validates if a token is a valid access token
   * @param tokenId - The hashed token ID
   * @param userId - The user ID extracted from the token
   * @param grantId - The grant ID extracted from the token
   * @param env - Cloudflare Worker environment variables
   * @returns Promise<boolean> indicating if the token is valid
   */
  private async validateAccessToken(tokenId: string, userId: string, grantId: string, env: any): Promise<boolean> {
    const tokenData = await oauthStore(env).getToken(userId, grantId, tokenId);

    if (!tokenData) {
      return false;
    }

    // Check if token is expired
    const now = Math.floor(Date.now() / 1000);
    return tokenData.expiresAt >= now;
  }

  /**
   * Validates if a token is a valid refresh token
   * @param tokenId - The hashed token ID
   * @param userId - The user ID extracted from the token
   * @param grantId - The grant ID extracted from the token
   * @param env - Cloudflare Worker environment variables
   * @returns Promise<boolean> indicating if the token is valid
   */
  private async validateRefreshToken(tokenId: string, userId: string, grantId: string, env: any): Promise<boolean> {
    const grantData = await oauthStore(env).getGrant(userId, grantId);

    if (!grantData) {
      return false;
    }

    // Check if this matches the current or previous refresh token
    return grantData.refreshTokenId === tokenId || grantData.previousRefreshTokenId === tokenId;
  }

  /**
   * Handles the dynamic client registration endpoint (RFC 7591)
   * @param request - The HTTP request
   * @param env - Cloudflare Worker environment variables
   * @returns Response with client registration data or error
   */
  private async handleClientRegistration(request: Request, env: any): Promise<Response> {
    console.log('[OAUTH_PROVIDER] Handling client registration request');
    if (!this.options.clientRegistrationEndpoint) {
      return this.createErrorResponse('not_implemented', 'Client registration is not enabled', 501);
    }

    // Check method
    if (request.method !== 'POST') {
      return this.createErrorResponse('invalid_request', 'Method not allowed', 405);
    }

    // Local modification: registration is open (RFC 7591) and every client is stored (the scheduled
    // cleanup removes unused ones only later), so limit how often one address may register. The Workers rate limiter counts per location.
    if (env.REGISTER_RATE_LIMITER) {
      const key = request.headers.get('CF-Connecting-IP') || 'unknown';
      const { success } = await env.REGISTER_RATE_LIMITER.limit({ key });
      if (!success) {
        console.warn('[OAUTH_PROVIDER] Client registration rate limit reached');
        // RFC 6585 §4
        return new Response('Too many client registrations from this address. Try again later.', {
          status: 429,
          headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '60' },
        });
      }
    }

    // Check content length to ensure it's not too large (1 MiB limit)
    const contentLength = parseInt(request.headers.get('Content-Length') || '0', 10);
    if (contentLength > 1048576) {
      // 1 MiB = 1048576 bytes
      return this.createErrorResponse('invalid_request', 'Request payload too large, must be under 1 MiB', 413);
    }

    // Parse client metadata with a size limitation
    let clientMetadata;
    try {
      const text = await request.text();
      if (text.length > 1048576) {
        // Double-check text length
        return this.createErrorResponse('invalid_request', 'Request payload too large, must be under 1 MiB', 413);
      }
      clientMetadata = JSON.parse(text);
    } catch (error) {
      return this.createErrorResponse('invalid_request', 'Invalid JSON payload', 400);
    }

    // Basic type validation functions
    const validateStringField = (field: any): string | undefined => {
      if (field === undefined) {
        return undefined;
      }
      if (typeof field !== 'string') {
        throw new Error('Field must be a string');
      }
      return field;
    };

    const validateStringArray = (arr: any): string[] | undefined => {
      if (arr === undefined) {
        return undefined;
      }
      if (!Array.isArray(arr)) {
        throw new Error('Field must be an array');
      }

      // Validate all elements are strings
      for (const item of arr) {
        if (typeof item !== 'string') {
          throw new Error('All array elements must be strings');
        }
      }

      return arr;
    };

    // Get token endpoint auth method, default to client_secret_basic
    const authMethod = validateStringField(clientMetadata.token_endpoint_auth_method) || 'client_secret_basic';
    const isPublicClient = authMethod === 'none';

    // Check if public client registrations are disallowed
    if (isPublicClient && this.options.disallowPublicClientRegistration) {
      return this.createErrorResponse('invalid_client_metadata', 'Public client registration is not allowed');
    }

    // Create client ID
    const clientId = generateRandomString(16);

    // Only create client secret for confidential clients
    let clientSecret: string | undefined;
    let hashedSecret: string | undefined;

    if (!isPublicClient) {
      clientSecret = generateRandomString(32);
      hashedSecret = await hashSecret(clientSecret);
    }

    // Local modification: the URLs a client registers are checked, since they decide where codes
    // go and they are shown as links in the approval dialog
    const webPageUrl = (field: string) => {
      const value = validateStringField(clientMetadata[field]);
      if (value !== undefined && !isWebUrl(value)) {
        throw new Error(`${field} must be an http or https URL`);
      }
      return value;
    };

    let clientInfo: ClientInfo;
    let droppedRedirectUris = 0;
    try {
      // Validate redirect URIs - must exist and have at least one entry
      const redirectUris = validateStringArray(clientMetadata.redirect_uris);
      if (!redirectUris || redirectUris.length === 0) {
        throw new Error('At least one redirect URI is required');
      }
      // RFC 7591 §3.2.1 lets the server replace requested metadata: a redirect URI the protocol's
      // rule refuses is dropped, the rest are registered, and the response lists only what was kept
      // (the owner's decision, 2026-11-21; Cursor, for one, registers an app scheme next to https
      // and loopback URIs). Only when none is left is the registration refused (§3.2.2). Local
      // modification (dOAuth, 2026-12-12): so is one on a host the allowedRedirectHosts option leaves out.
      const acceptedRedirectUris = redirectUris.filter((uri) => !this.redirectUriRefusal(uri));
      if (acceptedRedirectUris.length === 0) {
        const uri = redirectUris[0];
        return this.createErrorResponse('invalid_redirect_uri', `${this.redirectUriRefusal(uri)}: ${uri}`);
      }
      droppedRedirectUris = redirectUris.length - acceptedRedirectUris.length;

      clientInfo = {
        clientId,
        redirectUris: acceptedRedirectUris,
        clientName: validateStringField(clientMetadata.client_name),
        // RFC 7591 §2: URLs of web pages, logos and key sets
        logoUri: webPageUrl('logo_uri'),
        clientUri: webPageUrl('client_uri'),
        policyUri: webPageUrl('policy_uri'),
        tosUri: webPageUrl('tos_uri'),
        jwksUri: webPageUrl('jwks_uri'),
        contacts: validateStringArray(clientMetadata.contacts),
        grantTypes: validateStringArray(clientMetadata.grant_types) || ['authorization_code', 'refresh_token'],
        responseTypes: validateStringArray(clientMetadata.response_types) || ['code'],
        registrationDate: Math.floor(Date.now() / 1000),
        tokenEndpointAuthMethod: authMethod,
      };

      // Add client secret only for confidential clients
      if (!isPublicClient && hashedSecret) {
        clientInfo.clientSecret = hashedSecret;
      }
    } catch (error) {
      return this.createErrorResponse(
        'invalid_client_metadata',
        error instanceof Error ? error.message : 'Invalid client metadata'
      );
    }

    // Store client info
    await oauthStore(env).putClient(clientInfo);
    console.log('[OAUTH_PROVIDER] Registered new client:', { clientId: clientInfo.clientId, tokenEndpointAuthMethod: clientInfo.tokenEndpointAuthMethod, droppedRedirectUris });

    // Return client information with the original unhashed secret
    const response: Record<string, any> = {
      client_id: clientInfo.clientId,
      redirect_uris: clientInfo.redirectUris,
      client_name: clientInfo.clientName,
      logo_uri: clientInfo.logoUri,
      client_uri: clientInfo.clientUri,
      policy_uri: clientInfo.policyUri,
      tos_uri: clientInfo.tosUri,
      jwks_uri: clientInfo.jwksUri,
      contacts: clientInfo.contacts,
      grant_types: clientInfo.grantTypes,
      response_types: clientInfo.responseTypes,
      token_endpoint_auth_method: clientInfo.tokenEndpointAuthMethod,
      // Local modification (dOAuth): no registration_client_uri. It belongs to RFC 7592's client
      // configuration endpoint, where it comes with a registration_access_token (both REQUIRED, RFC 7592
      // §3); this server implements neither, and RFC 7591 §3.2.1 doesn't define it.
      client_id_issued_at: clientInfo.registrationDate,
    };

    // Only include client_secret for confidential clients
    if (clientSecret) {
      response.client_secret = clientSecret; // Return the original unhashed secret
      // Local modification (dOAuth): RFC 7591 §3.2.1, client_secret_expires_at: "REQUIRED if
      // "client_secret" is issued. Time at which the client secret will expire or 0 if it will not
      // expire." Secrets here don't expire.
      response.client_secret_expires_at = 0;
    }

    return new Response(JSON.stringify(response), {
      status: 201,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  /**
   * Handles API requests by validating the access token and calling the API handler
   * @param request - The HTTP request
   * @param env - Cloudflare Worker environment variables
   * @param ctx - Cloudflare Worker execution context
   * @returns Response from the API handler or error
   */
  private async handleApiRequest(request: Request, env: any, ctx: ExecutionContext): Promise<Response> {
    // Get access token from Authorization header
    const authHeader = request.headers.get('Authorization');
    const requestUrl = new URL(request.url);
    const invalidToken = (description: string) =>
      this.createErrorResponse('invalid_token', description, 401, {
        'WWW-Authenticate': this.bearerChallenge(requestUrl, { code: 'invalid_token' }),
      });

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      // Local modification (dOAuth): no credentials, or another scheme: the challenge alone, with no
      // error code or other error information (RFC 6750 §3.1)
      console.log('[OAUTH_PROVIDER] API request without a bearer token');
      return new Response(null, {
        status: 401,
        headers: { 'WWW-Authenticate': this.bearerChallenge(requestUrl) },
      });
    }

    const accessToken = authHeader.substring(7);
    console.log('[OAUTH_PROVIDER] Validating access token');

    // Parse the token to extract user ID and grant ID for parallel lookups
    const tokenParts = accessToken.split(':');
    if (tokenParts.length !== 3) {
      console.log('[OAUTH_PROVIDER] Invalid token format');
      return invalidToken('Invalid token format');
    }

    const [userId, grantId, _] = tokenParts;

    // Generate token ID from the full token
    const accessTokenId = await generateTokenId(accessToken);
    console.log('[OAUTH_PROVIDER] Extracted userId:', shortUserId(userId), 'grantId:', grantId, 'tokenId:', accessTokenId);

    // Look up the token record, which now contains the denormalized grant information. Local
    // modification (dOAuth, run-1 audit lead 5): a D1 store finds it only while its grant exists,
    // so revoking a grant ends its access tokens at once.
    const tokenData: Token | null = await oauthStore(env).getToken(userId, grantId, accessTokenId);

    // Verify token
    if (!tokenData) {
      console.log('[OAUTH_PROVIDER] Access token not found');
      return invalidToken('Invalid access token');
    }
    console.log('[OAUTH_PROVIDER] Access token data found:', { userId: shortUserId(userId), grantId, expiresAt: tokenData.expiresAt });

    // Check if token is expired (the scheduled cleanup deletes expired tokens only daily)
    const now = Math.floor(Date.now() / 1000);
    if (tokenData.expiresAt < now) {
      return invalidToken('Access token expired');
    }

    // Local modification (dOAuth, 2026-12-12): only a token issued for one of this server's resources.
    // The MCP authorization spec (2025-11-25, "Token Handling"): "MCP servers MUST validate that access
    // tokens were issued specifically for them as the intended audience, according to RFC 8707
    // Section 2", and "Invalid or expired tokens MUST receive a HTTP 401 response". A token from before
    // resource binding has no audience: refused, and its client refreshes (see tokenAudience).
    if (!this.isOwnAudience(requestUrl, tokenData.audience)) {
      console.log('[OAUTH_PROVIDER] Access token not issued for this server:', { userId: shortUserId(userId), grantId, hasAudience: Array.isArray(tokenData.audience) });
      return invalidToken('The access token was not issued for this resource');
    }

    // Unwrap the encryption key using the access token
    const encryptionKey = await unwrapKeyWithToken(accessToken, tokenData.wrappedEncryptionKey);

    // Decrypt the props
    const decryptedProps = await decryptProps(encryptionKey, tokenData.grant.encryptedProps);

    // Set the decrypted props on the context object
    (ctx as { props: unknown }).props = decryptedProps;

    // Inject OAuth helpers into env if not already present
    if (!env.OAUTH_PROVIDER) {
      env.OAUTH_PROVIDER = this.createOAuthHelpers(env);
    }

    // Find the appropriate API handler for this URL
    const url = new URL(request.url);
    const apiHandler = this.findApiHandlerForUrl(url);

    if (!apiHandler) {
      // This shouldn't happen since we already checked with isApiRequest,
      // but handle it gracefully just in case
      console.error('[OAUTH_PROVIDER] No API handler found for URL:', url.pathname);
      return this.createErrorResponse('invalid_request', 'No handler found for API route', 404);
    }

    // Call the API handler based on its type
    if (apiHandler.type === HandlerType.EXPORTED_HANDLER) {
      console.log('[OAUTH_PROVIDER] Invoking exported handler function');
      // It's an object with a fetch method
      return apiHandler.handler.fetch(request as Parameters<ExportedHandlerWithFetch['fetch']>[0], env, ctx);
    } else {
      console.log('[OAUTH_PROVIDER] Instantiating and invoking WorkerEntrypoint handler class');
      // It's a WorkerEntrypoint class - instantiate it with ctx and env in that order
      const handler = new apiHandler.handler(ctx, env);
      return handler.fetch(request);
    }
  }
  /**
   * Creates the helper methods object for OAuth operations
   * This is passed to the handler functions to allow them to interact with the OAuth system
   * @param env - Cloudflare Worker environment variables
   * @returns An instance of OAuthHelpers
   */
  private createOAuthHelpers(env: any): OAuthHelpers {
    return new OAuthHelpersImpl(env, this);
  }

  /**
   * Fetches client information from the token store
   * This method is not private because `OAuthHelpers` needs to call it. Note that since
   * `OAuthProviderImpl` is not exposed outside this module, this is still effectively
   * module-private.
   * @param env - Cloudflare Worker environment variables
   * @param clientId - The client ID to look up
   * @returns The client information, or null if not found
   */
  async getClient(env: any, clientId: string): Promise<ClientInfo | null> {
    console.log('[OAUTH_PROVIDER] Fetching client info for clientId:', clientId);
    const client = await oauthStore(env).getClient(clientId);
    console.log('[OAUTH_PROVIDER] Client found:', !!client);
    return client
  }

  /**
   * Helper function to create OAuth error responses
   * @param code - OAuth error code (e.g., 'invalid_request', 'invalid_token')
   * @param description - Human-readable error description
   * @param status - HTTP status code (default: 400)
   * @param headers - Additional headers to include
   * @returns A Response object with the error
   */
  private createErrorResponse(
    code: string,
    description: string,
    status: number = 400,
    headers: Record<string, string> = {}
  ): Response {
    // Notify the user of the error and allow them to override the response
    const customErrorResponse = this.options.onError?.({ code, description, status, headers });
    if (customErrorResponse) return customErrorResponse;

    const body = JSON.stringify({
      error: code,
      error_description: description,
    });

    return new Response(body, {
      status,
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
    });
  }
}

// Constants
/**
 * Default expiration time for access tokens (1 hour in seconds)
 */
const DEFAULT_ACCESS_TOKEN_TTL = 60 * 60;

/**
 * Length of generated token strings
 */
const TOKEN_LENGTH = 32;

/**
 * Local modification (dOAuth): the well-known URI suffix of Protected Resource Metadata (RFC 9728 §3)
 */
const PROTECTED_RESOURCE_WELL_KNOWN = '/.well-known/oauth-protected-resource';

// Helper Functions

/** Whether a string is an absolute http or https URL */
function isWebUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}

/** Loopback hosts a native app may use with plain http (RFC 8252 §7.3, §8.3) */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The dOAuth protocol's rule for redirect URIs, the same on every server and applied both at
 * registration and whenever a redirect URI is used, so clients registered under older rules are
 * held to it too (owner's decision 2026-11-21: all servers work the same).
 * - RFC 6749 §3.1.2: an absolute URI without a fragment component.
 * - MCP authorization spec (2025-11-25, Security Considerations, Communication Security): "All
 *   redirect URIs MUST be either localhost or use HTTPS"; RFC 9700 §2.6: no plain http except
 *   loopback. So only https:, or http: on a loopback host, pass. Private-use app schemes
 *   (cursor:, exp:, com.example.app:) are refused.
 * - No user information: "https://claude.ai@evil.example/cb" reads as claude.ai but sends the code
 *   to evil.example (RFC 3986 §3.2.1 deprecates passwords there).
 * @returns Why it is refused, or null if it is acceptable
 */
export function redirectUriProblem(uri: string): string | null {
  // RFC 6749 §3.1.2: an absolute URI without a fragment component
  if (uri.includes('#')) return 'A redirect URI must not contain a fragment';
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return 'A redirect URI must be an absolute URI';
  }
  // No user information: "https://claude.ai@evil.example/cb" reads as claude.ai but sends the code
  // to evil.example (RFC 3986 §3.2.1 deprecates passwords there; from lite, decision 2026-11-09)
  if (url.username || url.password) return 'A redirect URI must not contain user information';
  if (url.protocol === 'https:') return null;
  if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)) return null;
  return 'A redirect URI must use https, or http on localhost, 127.0.0.1 or [::1]';
}

/**
 * Local modification (dOAuth): whether `hostname` is on the list `hosts` (the allowedRedirectHosts and
 * corsAllowedHosts options): a host given exactly, or as `*.example.com` for every subdomain of
 * example.com at any depth, matched after a dot (so not `evilexample.com`, nor example.com itself)
 */
function hostListed(hostname: string, hosts: string[]): boolean {
  return hosts.some((host) => (host.startsWith('*.') ? hostname.endsWith(host.slice(1)) : hostname === host));
}

/** A loopback http redirect URI split around its port: scheme and host, then everything after */
const LOOPBACK_URI = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?([/?].*)?$/i;

/**
 * Whether `requested` is the registered redirect URI `registered`. Exact string matching, except that
 * a loopback http URI may use any port: RFC 8252 §7.3 and OAuth 2.1 (draft 13) §8.4.2, "The
 * authorization server MUST allow any port to be specified at the time of the request for loopback
 * IP redirect URIs"; RFC 9700 §2.1 makes the same exception. Everything else, the path and query
 * included, must match exactly, as written (no normalization).
 */
export function redirectUriMatches(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  const a = LOOPBACK_URI.exec(registered);
  const b = LOOPBACK_URI.exec(requested);
  if (!a || !b) return false;
  return a[1].toLowerCase() === b[1].toLowerCase() && (a[2] ?? '') === (b[2] ?? '');
}

/**
 * Local modification (dOAuth, 2026-12-12): a resource identifier in the one form this server compares
 * and stores. RFC 8707 §2: "Its value MUST be an absolute URI, as specified by Section 4.3 of
 * [RFC3986]. The URI MUST NOT include a fragment component." The scheme and host are lowercased, a
 * default port is dropped, dot segments are removed, and a path that is only "/" is left out: equivalent
 * URIs by RFC 3986 §6.2.2 and §6.2.3. The MCP authorization spec ("Canonical Server URI"): "While the
 * canonical form uses lowercase scheme and host components, implementations SHOULD accept uppercase
 * scheme and host components", and "implementations SHOULD consistently use the form without the
 * trailing slash". Any other trailing slash is kept: `/mcp/` is not `/mcp`.
 * @returns The identifier, or null when `value` is not an absolute URI with an authority, or has a fragment
 */
export function canonicalResource(value: string): string | null {
  if (typeof value !== 'string' || value.includes('#') || !/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s]*$/.test(value)) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (!url.host || url.username || url.password) return null;
  return `${url.protocol}//${url.host}${url.pathname === '/' ? '' : url.pathname}${url.search}`;
}

/**
 * Local modification (dOAuth): whether the granted resource `granted` covers the resource `requested`:
 * the same, or one under its path. RFC 8707 §2's example: an API with the endpoints
 * "https://apps.example.com/scim/Users" and "https://apps.example.com/scim/Groups", where "The client
 * would use "https://apps.example.com/scim/" as the resource so that the issued access token is valid
 * for all the endpoints". Asking for a resource under one granted narrows the grant.
 */
function resourceCovers(granted: string, requested: string): boolean {
  if (granted === requested) return true;
  if (granted.includes('?')) return false;
  return requested.startsWith(granted.endsWith('/') ? granted : `${granted}/`);
}

/** Whether `uri` matches one of the client's registered redirect URIs (see redirectUriMatches) */
function isRegisteredRedirectUri(clientInfo: ClientInfo, uri: string): boolean {
  return clientInfo.redirectUris.some((registered) => redirectUriMatches(registered, uri));
}

/**
 * Hashes a secret value using SHA-256
 * @param secret - The secret value to hash
 * @returns A hex string representation of the hash
 */
async function hashSecret(secret: string): Promise<string> {
  // Use the same approach as generateTokenId for consistency
  return generateTokenId(secret);
}

/**
 * Generates a cryptographically secure random string
 * @param length - The length of the string to generate
 * @returns A random string of the specified length
 */
function generateRandomString(length: number): string {
  const characters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let result = '';
  const values = new Uint8Array(length);
  crypto.getRandomValues(values);
  for (let i = 0; i < length; i++) {
    result += characters.charAt(values[i] % characters.length);
  }
  return result;
}

/**
 * Generates a token ID by hashing the token value using SHA-256
 * @param token - The token to hash
 * @returns A hex string representation of the hash
 */
async function generateTokenId(token: string): Promise<string> {
  // Convert the token string to a Uint8Array
  const encoder = new TextEncoder();
  const data = encoder.encode(token);

  // Use the WebCrypto API to create a SHA-256 hash
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);

  // Convert the hash to a hex string
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  const hashHex = hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');

  return hashHex;
}

/** Local modification (dOAuth): a grant's refresh token family key, 32 random bytes in base64 */
function generateRefreshTokenFamilyKey(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return arrayBufferToBase64(bytes.buffer);
}

/**
 * Local modification (dOAuth): the tag of a refresh token: the first 16 bytes of HMAC-SHA-256,
 * under the grant's family key, of the token's `userId:grantId:` prefix and random part; base64url
 */
async function refreshTokenTag(familyKey: string, prefix: string, random: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    base64ToArrayBuffer(familyKey),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${prefix}${random}`)));
  return base64UrlEncode(String.fromCharCode(...mac.slice(0, 16)));
}

/**
 * Local modification (dOAuth): a new refresh token for a grant, `userId:grantId:<random>.<tag>`. The
 * tag (refreshTokenTag) lets the server recognize the token as this grant's even after it has been
 * rotated out, while a token made up with a known `userId:grantId` prefix is not recognized, so it
 * can't be used to have a grant revoked. Clients treat the token as opaque.
 */
async function mintRefreshToken(userId: string, grantId: string, familyKey: string): Promise<string> {
  const prefix = `${userId}:${grantId}:`;
  const random = generateRandomString(TOKEN_LENGTH);
  return `${prefix}${random}.${await refreshTokenTag(familyKey, prefix, random)}`;
}

/**
 * Local modification (dOAuth): whether `token` is a refresh token issued for this grant (its tag
 * checks out under the grant's family key), current or rotated out. False for grants without a key.
 */
async function isRefreshTokenOfGrant(grant: Grant, token: string): Promise<boolean> {
  if (!grant.refreshTokenFamilyKey) return false;
  const prefix = `${grant.userId}:${grant.id}:`;
  if (!token.startsWith(prefix)) return false;
  const secret = token.slice(prefix.length);
  const dot = secret.lastIndexOf('.');
  if (dot < 0) return false;
  const expected = await refreshTokenTag(grant.refreshTokenFamilyKey, prefix, secret.slice(0, dot));
  return constantTimeEqual(expected, secret.slice(dot + 1));
}

/** Compares two strings in time that depends only on their length */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Local modification (dOAuth): the response marked as not to be stored by any cache. RFC 6749 §5.1:
 * "The authorization server MUST include the HTTP "Cache-Control" response header field [RFC2616]
 * with a value of "no-store" in any response containing tokens, credentials, or other sensitive
 * information, as well as the "Pragma" response header field [RFC2616] with a value of "no-cache"."
 */
function withNoStore(response: Response): Response {
  const marked = new Response(response.body, response);
  marked.headers.set('Cache-Control', 'no-store');
  marked.headers.set('Pragma', 'no-cache');
  return marked;
}

/**
 * Encodes a string as base64url (URL-safe base64)
 * @param str - The string to encode
 * @returns The base64url encoded string
 */
function base64UrlEncode(str: string): string {
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

/**
 * Encodes an ArrayBuffer as base64 string
 * @param buffer - The ArrayBuffer to encode
 * @returns The base64 encoded string
 */
function arrayBufferToBase64(buffer: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(buffer)));
}

/**
 * Decodes a base64 string to an ArrayBuffer
 * @param base64 - The base64 string to decode
 * @returns The decoded ArrayBuffer
 */
function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binaryString = atob(base64);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes.buffer;
}

/**
 * Encrypts props data with a newly generated key
 * @param data - The data to encrypt
 * @returns An object containing the encrypted data and the generated key
 */
async function encryptProps(data: any): Promise<{ encryptedData: string; key: CryptoKey }> {
  // Generate a new encryption key for this specific props data
  // @ts-ignore
  const key: CryptoKey = await crypto.subtle.generateKey(
    {
      name: 'AES-GCM',
      length: 256,
    },
    true, // extractable
    ['encrypt', 'decrypt']
  );

  // Use a constant IV (all zeros) since each key is used only once
  const iv = new Uint8Array(12);

  // Convert data to string
  const jsonData = JSON.stringify(data);
  const encoder = new TextEncoder();
  const encodedData = encoder.encode(jsonData);

  // Encrypt the data
  const encryptedBuffer = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
    },
    key,
    encodedData
  );

  // Convert to base64 for storage
  return {
    encryptedData: arrayBufferToBase64(encryptedBuffer),
    key,
  };
}

/**
 * Decrypts encrypted props data using the provided key
 * @param key - The CryptoKey to use for decryption
 * @param encryptedData - The encrypted data as a base64 string
 * @returns The decrypted data object
 */
async function decryptProps(key: CryptoKey, encryptedData: string): Promise<any> {
  // Convert base64 string back to ArrayBuffer
  const encryptedBuffer = base64ToArrayBuffer(encryptedData);

  // Use the same constant IV (all zeros) that was used for encryption
  const iv = new Uint8Array(12);

  // Decrypt the data
  const decryptedBuffer = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv,
    },
    key,
    encryptedBuffer
  );

  // Convert the decrypted buffer to a string, then parse as JSON
  const decoder = new TextDecoder();
  const jsonData = decoder.decode(decryptedBuffer);
  return JSON.parse(jsonData);
}

// Static HMAC key for wrapping key derivation
// This ensures that even if someone has the token ID, they can't derive the wrapping key
// We use a fixed array of 32 bytes for optimal performance
const WRAPPING_KEY_HMAC_KEY = new Uint8Array([
  0x22, 0x7e, 0x26, 0x86, 0x8d, 0xf1, 0xe1, 0x6d, 0x80, 0x70, 0xea, 0x17, 0x97, 0x5b, 0x47, 0xa6, 0x82, 0x18, 0xfa,
  0x87, 0x28, 0xae, 0xde, 0x85, 0xb5, 0x1d, 0x4a, 0xd9, 0x96, 0xca, 0xca, 0x43,
]);

/**
 * Derives a wrapping key from a token string
 * This intentionally uses a different method than token ID generation
 * to ensure the token ID cannot be used to derive the wrapping key
 * @param tokenStr - The token string to use as key material
 * @returns A Promise resolving to the derived CryptoKey
 */
async function deriveKeyFromToken(tokenStr: string): Promise<CryptoKey> {
  const encoder = new TextEncoder();

  // Import the pre-defined HMAC key (already 32 bytes)
  const hmacKey = await crypto.subtle.importKey(
    'raw',
    WRAPPING_KEY_HMAC_KEY,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );

  // Use HMAC-SHA256 to derive the wrapping key material
  const hmacResult = await crypto.subtle.sign('HMAC', hmacKey, encoder.encode(tokenStr));

  // Import the HMAC result as the wrapping key
  return await crypto.subtle.importKey(
    'raw',
    hmacResult,
    { name: 'AES-KW' },
    false, // not extractable
    ['wrapKey', 'unwrapKey']
  );
}

/**
 * Wraps an encryption key using a token-derived key
 * @param tokenStr - The token string to use for key wrapping
 * @param keyToWrap - The encryption key to wrap
 * @returns A Promise resolving to the wrapped key as a base64 string
 */
async function wrapKeyWithToken(tokenStr: string, keyToWrap: CryptoKey): Promise<string> {
  // Derive a key from the token
  const wrappingKey = await deriveKeyFromToken(tokenStr);

  // Wrap the encryption key
  const wrappedKeyBuffer = await crypto.subtle.wrapKey('raw', keyToWrap, wrappingKey, { name: 'AES-KW' });

  // Convert to base64 for storage
  return arrayBufferToBase64(wrappedKeyBuffer);
}

/**
 * Unwraps an encryption key using a token-derived key
 * @param tokenStr - The token string used for key wrapping
 * @param wrappedKeyBase64 - The wrapped key as a base64 string
 * @returns A Promise resolving to the unwrapped CryptoKey
 */
async function unwrapKeyWithToken(tokenStr: string, wrappedKeyBase64: string): Promise<CryptoKey> {
  // Derive a key from the token
  const wrappingKey = await deriveKeyFromToken(tokenStr);

  // Convert base64 wrapped key to ArrayBuffer
  const wrappedKeyBuffer = base64ToArrayBuffer(wrappedKeyBase64);

  // Unwrap the key
  return await crypto.subtle.unwrapKey(
    'raw',
    wrappedKeyBuffer,
    wrappingKey,
    { name: 'AES-KW' },
    { name: 'AES-GCM' },
    true, // extractable
    ['encrypt', 'decrypt']
  );
}

// Token store (local modification, dOAuth, roadmap Phase 2)
//
// Clients, grants and access tokens live in a D1 database, binding OAUTH_DB, schema in doauth's
// client-worker/migrations/. Every server on the shared store binds the same database. (Before the
// cutover they lived in Workers KV, binding OAUTH_KV; that store is retired and its code removed.)
// Writes that depend on what was read are conditional, so a code is redeemed once, and a refresh that
// races a logout cannot bring the grant back; an access token is found only while its grant exists
// (run-1 audit lead 5). Unused clients are removed by the scheduled cleanup (run-1 audit lead 9).

/** Unique result of a refresh attempt whose conditional write found the grant changed */
const GRANT_CHANGED: unique symbol = Symbol('grant changed');

/** Attempts at a refresh before giving up; more than one is needed only under contention */
const MAX_REFRESH_ATTEMPTS = 3;

/** The largest list page, and the default page size (Workers KV's limit, kept for the API) */
const MAX_LIST_LIMIT = 1000;

/** A client's last use is written at most once an hour, so a refresh rarely costs an extra row write */
const CLIENT_USE_GRANULARITY = 60 * 60;

/**
 * Local modification (dOAuth, the owner's decision of 2026-12-29): how long a sign-in (a grant) lasts
 * without use, in seconds. RFC 9700 §4.14.2: "Refresh tokens SHOULD expire if the client has been
 * inactive for some time, i.e., the refresh token has not been used to obtain fresh access tokens for
 * some time. The expiration time is at the discretion of the authorization server." The time counts
 * from the end of the last access token, because using an access token writes nothing to the store, only
 * issuing one does: so a sign-in ends 48 hours after its last use or up to one access token lifetime
 * later, never earlier. The grant's `expires_at` holds that end, each refresh moves it, and an ended
 * grant is refused like one that was logged out. The same on every dOAuth server: they share the store.
 */
export const UNUSED_SIGN_IN_TTL = 48 * 60 * 60;

/** The refresh token state of a grant as read, for a conditional write */
interface RefreshState {
  refreshTokenId?: string;
  previousRefreshTokenId?: string;
}

/** The token store's operations */
interface OAuthStore {
  getClient(clientId: string): Promise<ClientInfo | null>;
  /** Creates or replaces a client record */
  putClient(client: ClientInfo): Promise<void>;
  deleteClient(clientId: string): Promise<void>;
  listClients(options?: ListOptions): Promise<ListResult<ClientInfo>>;
  /** The grant, or null if there is none, its unexchanged code has expired, or it ended unused */
  getGrant(userId: string, grantId: string): Promise<Grant | null>;
  /** Stores a new grant: an authorization code's, expiring after `ttlSeconds`, or one with no end yet */
  createGrant(grant: Grant, ttlSeconds?: number): Promise<void>;
  /**
   * Code exchange: replaces the grant (now without its code, with its first refresh token) and
   * stores the access token, only while the grant still holds the code `codeId`. The grant's end
   * becomes that of an unused sign-in (UNUSED_SIGN_IN_TTL after the access token's).
   * @returns false when the code was redeemed by another request in the meantime, or the grant is gone
   */
  exchangeCode(grant: Grant, codeId: string, token: Token, tokenTtl: number): Promise<boolean>;
  /**
   * Refresh: replaces the grant (rotated refresh tokens) and stores the access token, only while
   * the grant's refresh token state is still `expected`, as read. Moves the grant's end, as above.
   * @returns false when another request changed or deleted the grant in the meantime
   */
  rotateRefresh(grant: Grant, expected: RefreshState, token: Token, tokenTtl: number): Promise<boolean>;
  /** Deletes the grant record (its access tokens go with it) */
  deleteGrant(userId: string, grantId: string): Promise<void>;
  /** Deletes the grant and all its access tokens */
  revokeGrant(userId: string, grantId: string): Promise<void>;
  listUserGrants(userId: string, options?: ListOptions): Promise<ListResult<Grant>>;
  /** Stores an access token (implicit flow) */
  putToken(token: Token, ttlSeconds: number): Promise<void>;
  /** The access token record, or null; only while its grant exists */
  getToken(userId: string, grantId: string, tokenId: string): Promise<Token | null>;
  deleteToken(userId: string, grantId: string, tokenId: string): Promise<void>;
}

/** Unix time in seconds */
function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * D1. Each record is kept whole, as JSON in a `record` column, next to the columns its conditional
 * writes and queries need (schema: client-worker/migrations/0001_oauth_store.sql). A batch() is one
 * transaction: all its statements apply, or none.
 */
class D1OAuthStore implements OAuthStore {
  constructor(private db: any) {}

  async getClient(clientId: string): Promise<ClientInfo | null> {
    const row = await this.db.prepare('SELECT record FROM oauth_clients WHERE client_id = ?').bind(clientId).first();
    return row ? JSON.parse(row.record) : null;
  }

  async putClient(client: ClientInfo): Promise<void> {
    // A replaced record keeps its registration time, last use and pin
    await this.db
      .prepare(
        `INSERT INTO oauth_clients (client_id, record, registered_at) VALUES (?, ?, ?)
         ON CONFLICT (client_id) DO UPDATE SET record = excluded.record`
      )
      .bind(client.clientId, JSON.stringify(client), client.registrationDate ?? nowSeconds())
      .run();
  }

  async deleteClient(clientId: string): Promise<void> {
    await this.db.prepare('DELETE FROM oauth_clients WHERE client_id = ?').bind(clientId).run();
  }

  async listClients(options?: ListOptions): Promise<ListResult<ClientInfo>> {
    const limit = listLimit(options);
    const { results } = await this.db
      .prepare('SELECT client_id, record FROM oauth_clients WHERE client_id > ? ORDER BY client_id LIMIT ?')
      .bind(options?.cursor ?? '', limit)
      .all();
    return {
      items: results.map((row: any) => JSON.parse(row.record)),
      cursor: results.length === limit ? results[results.length - 1].client_id : undefined,
    };
  }

  async getGrant(userId: string, grantId: string): Promise<Grant | null> {
    const row = await this.db
      .prepare(
        `SELECT record FROM oauth_grants
         WHERE user_id = ? AND grant_id = ? AND (expires_at IS NULL OR expires_at > ?)`
      )
      .bind(userId, grantId, nowSeconds())
      .first();
    return row ? JSON.parse(row.record) : null;
  }

  async createGrant(grant: Grant, ttlSeconds?: number): Promise<void> {
    const now = nowSeconds();
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO oauth_grants (user_id, grant_id, client_id, record, auth_code_id, refresh_token_id,
             previous_refresh_token_id, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          grant.userId,
          grant.id,
          grant.clientId,
          JSON.stringify(grant),
          grant.authCodeId ?? null,
          grant.refreshTokenId ?? null,
          grant.previousRefreshTokenId ?? null,
          grant.createdAt ?? now,
          ttlSeconds === undefined ? null : now + ttlSeconds
        ),
      this.touchClient(grant.clientId, now),
    ]);
  }

  async exchangeCode(grant: Grant, codeId: string, token: Token, _tokenTtl: number): Promise<boolean> {
    const now = nowSeconds();
    const [update] = await this.db.batch([
      // Only while the grant still holds this code and it hasn't expired: single use (RFC 6749 §4.1.2)
      this.db
        .prepare(
          `UPDATE oauth_grants
           SET record = ?, auth_code_id = NULL, refresh_token_id = ?, previous_refresh_token_id = NULL, expires_at = ?
           WHERE user_id = ? AND grant_id = ? AND auth_code_id = ? AND (expires_at IS NULL OR expires_at > ?)`
        )
        .bind(
          JSON.stringify(grant),
          grant.refreshTokenId ?? null,
          token.expiresAt + UNUSED_SIGN_IN_TTL,
          grant.userId,
          grant.id,
          codeId,
          now
        ),
      this.insertTokenIfCurrent(token, grant.refreshTokenId),
      this.touchClient(grant.clientId, now),
    ]);
    return update.meta.changes === 1;
  }

  async rotateRefresh(grant: Grant, expected: RefreshState, token: Token, _tokenTtl: number): Promise<boolean> {
    const now = nowSeconds();
    const [update] = await this.db.batch([
      // Only while the grant exists, has not ended, and its refresh tokens are as this request read
      // them. A grant from before 2026-12-29 has no end until its next refresh or the next cleanup.
      this.db
        .prepare(
          `UPDATE oauth_grants SET record = ?, refresh_token_id = ?, previous_refresh_token_id = ?, expires_at = ?
           WHERE user_id = ? AND grant_id = ? AND auth_code_id IS NULL AND (expires_at IS NULL OR expires_at > ?)
             AND refresh_token_id IS ? AND previous_refresh_token_id IS ?`
        )
        .bind(
          JSON.stringify(grant),
          grant.refreshTokenId ?? null,
          grant.previousRefreshTokenId ?? null,
          token.expiresAt + UNUSED_SIGN_IN_TTL,
          grant.userId,
          grant.id,
          now,
          expected.refreshTokenId ?? null,
          expected.previousRefreshTokenId ?? null
        ),
      this.insertTokenIfCurrent(token, grant.refreshTokenId),
      this.touchClient(grant.clientId, now),
    ]);
    return update.meta.changes === 1;
  }

  /**
   * Inserts the access token only if its grant now holds `refreshTokenId`, the fresh refresh token
   * this request has just written: so only when the conditional UPDATE before it, in the same batch,
   * changed the grant
   */
  private insertTokenIfCurrent(token: Token, refreshTokenId: string | undefined) {
    return this.db
      .prepare(
        `INSERT INTO oauth_tokens (user_id, grant_id, token_id, record, expires_at)
         SELECT ?, ?, ?, ?, ? FROM oauth_grants WHERE user_id = ? AND grant_id = ? AND refresh_token_id = ?`
      )
      .bind(
        token.userId,
        token.grantId,
        token.id,
        JSON.stringify(token),
        token.expiresAt,
        token.userId,
        token.grantId,
        refreshTokenId ?? null
      );
  }

  /** Records that a client was used (a code issued, or tokens), at most once per CLIENT_USE_GRANULARITY */
  private touchClient(clientId: string, now: number) {
    return this.db
      .prepare(
        `UPDATE oauth_clients SET last_used_at = ?
         WHERE client_id = ? AND (last_used_at IS NULL OR last_used_at < ?)`
      )
      .bind(now, clientId, now - CLIENT_USE_GRANULARITY);
  }

  async deleteGrant(userId: string, grantId: string): Promise<void> {
    // Its access tokens go with it (ON DELETE CASCADE)
    await this.db.prepare('DELETE FROM oauth_grants WHERE user_id = ? AND grant_id = ?').bind(userId, grantId).run();
  }

  async revokeGrant(userId: string, grantId: string): Promise<void> {
    await this.db.batch([
      this.db.prepare('DELETE FROM oauth_tokens WHERE user_id = ? AND grant_id = ?').bind(userId, grantId),
      this.db.prepare('DELETE FROM oauth_grants WHERE user_id = ? AND grant_id = ?').bind(userId, grantId),
    ]);
  }

  async listUserGrants(userId: string, options?: ListOptions): Promise<ListResult<Grant>> {
    const limit = listLimit(options);
    const { results } = await this.db
      .prepare(
        `SELECT grant_id, record FROM oauth_grants
         WHERE user_id = ? AND grant_id > ? AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY grant_id LIMIT ?`
      )
      .bind(userId, options?.cursor ?? '', nowSeconds(), limit)
      .all();
    return {
      items: results.map((row: any) => JSON.parse(row.record)),
      cursor: results.length === limit ? results[results.length - 1].grant_id : undefined,
    };
  }

  async putToken(token: Token, _ttlSeconds: number): Promise<void> {
    await this.db
      .prepare('INSERT INTO oauth_tokens (user_id, grant_id, token_id, record, expires_at) VALUES (?, ?, ?, ?, ?)')
      .bind(token.userId, token.grantId, token.id, JSON.stringify(token), token.expiresAt)
      .run();
  }

  async getToken(userId: string, grantId: string, tokenId: string): Promise<Token | null> {
    // Joined with its grant: a revoked grant's tokens are not found, whatever is left of them
    const row = await this.db
      .prepare(
        `SELECT t.record FROM oauth_tokens t
         JOIN oauth_grants g ON g.user_id = t.user_id AND g.grant_id = t.grant_id
         WHERE t.user_id = ? AND t.grant_id = ? AND t.token_id = ?`
      )
      .bind(userId, grantId, tokenId)
      .first();
    return row ? JSON.parse(row.record) : null;
  }

  async deleteToken(userId: string, grantId: string, tokenId: string): Promise<void> {
    await this.db
      .prepare('DELETE FROM oauth_tokens WHERE user_id = ? AND grant_id = ? AND token_id = ?')
      .bind(userId, grantId, tokenId)
      .run();
  }
}

/** A list page's size: the caller's limit, capped at MAX_LIST_LIMIT */
function listLimit(options?: ListOptions): number {
  const limit = options?.limit ?? MAX_LIST_LIMIT;
  return Math.max(1, Math.min(limit, MAX_LIST_LIMIT));
}

/** The token store's database, the OAUTH_DB binding. Throws when it is missing, rather than run without a store */
function oauthDb(env: any): any {
  if (!env.OAUTH_DB) throw new Error('The OAUTH_DB binding is missing');
  return env.OAUTH_DB;
}

/** The token store */
function oauthStore(env: any): OAuthStore {
  return new D1OAuthStore(oauthDb(env));
}

/**
 * Local modification (dOAuth): what the scheduled cleanup removes from the token store, besides
 * expired access tokens and codes (run-1 audit lead 9). A client is removed only when no grant
 * refers to it and it is not pinned. RFC 7591 §5 lets a server "expire registrations for existing
 * clients meeting certain criteria", to avoid "the resulting proliferation of dead client
 * identifiers"; the criteria are the server's.
 */
export interface StoreCleanupPolicy {
  /** Days after registration after which a client that was never used is removed */
  neverUsedClientDays: number;
  /** Days after its last use after which a client is removed */
  unusedClientDays: number;
}

/** What one cleanup removed (and `endsSet`: how many sign-ins without an end got one) */
export interface StoreCleanupResult {
  endsSet: number;
  expiredTokens: number;
  expiredCodes: number;
  unusedSignIns: number;
  grantsBeforeCutoff: number;
  unusedClients: number;
}

/**
 * Local modification (dOAuth): cleans the token store in one transaction: expired access tokens,
 * expired unexchanged codes (their grants), sign-ins that ended unused (UNUSED_SIGN_IN_TTL), grants
 * older than `grantsIssuedBefore` (refresh refuses them anyway), then unused clients by `policy`.
 * First, a sign-in from before 2026-12-29, which has no end, gets one: UNUSED_SIGN_IN_TTL from now.
 * @param env - Cloudflare Worker environment variables
 * @param policy - The cleanup policy, the grant cutoff (Unix seconds) and, for tests, the time
 */
export async function cleanOAuthStore(
  env: any,
  policy: StoreCleanupPolicy & { grantsIssuedBefore?: number; now?: number }
): Promise<StoreCleanupResult> {
  const db = oauthDb(env);
  const now = policy.now ?? nowSeconds();
  const day = 24 * 60 * 60;
  const [ends, tokens, codes, unused, beforeCutoff, clients] = await db.batch([
    db.prepare('UPDATE oauth_grants SET expires_at = ? WHERE expires_at IS NULL').bind(now + UNUSED_SIGN_IN_TTL),
    db.prepare('DELETE FROM oauth_tokens WHERE expires_at < ?').bind(now),
    db.prepare('DELETE FROM oauth_grants WHERE auth_code_id IS NOT NULL AND expires_at <= ?').bind(now),
    db.prepare('DELETE FROM oauth_grants WHERE auth_code_id IS NULL AND expires_at <= ?').bind(now),
    db.prepare('DELETE FROM oauth_grants WHERE created_at < ?').bind(policy.grantsIssuedBefore ?? 0),
    db
      .prepare(
        `DELETE FROM oauth_clients
         WHERE pinned = 0
           AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = oauth_clients.client_id)
           AND ((last_used_at IS NULL AND registered_at < ?) OR (last_used_at IS NOT NULL AND last_used_at < ?))`
      )
      .bind(now - policy.neverUsedClientDays * day, now - policy.unusedClientDays * day),
  ]);
  return {
    endsSet: ends.meta.changes,
    expiredTokens: tokens.meta.changes,
    expiredCodes: codes.meta.changes,
    unusedSignIns: unused.meta.changes,
    grantsBeforeCutoff: beforeCutoff.meta.changes,
    unusedClients: clients.meta.changes,
  };
}

/**
 * Local modification (dOAuth, 2026-12-29): deletes a sign-in, with its access tokens, if its time
 * without use is over (UNUSED_SIGN_IN_TTL). For the timer that then also revokes the provider's token
 * (PendingLogins.revokeAtSignInEnd). A refresh that moves the end in the meantime wins: the check and
 * the deletion are one statement.
 * @param env - Cloudflare Worker environment variables (needs the OAUTH_DB binding)
 * @returns null when the sign-in is over (deleted now, or gone before), otherwise its end (Unix seconds)
 */
export async function endUnusedSignIn(env: any, userId: string, grantId: string): Promise<number | null> {
  const db = oauthDb(env);
  const now = nowSeconds();
  const [, left] = await db.batch([
    db.prepare('DELETE FROM oauth_grants WHERE user_id = ? AND grant_id = ? AND expires_at <= ?').bind(userId, grantId, now),
    db.prepare('SELECT expires_at FROM oauth_grants WHERE user_id = ? AND grant_id = ?').bind(userId, grantId),
  ]);
  if (left.results.length === 0) return null;
  return left.results[0].expires_at ?? now + UNUSED_SIGN_IN_TTL;
}

/**
 * Class that implements the OAuth helper methods
 * Provides methods for OAuth operations needed by handlers
 */
class OAuthHelpersImpl implements OAuthHelpers {
  private env: any;
  private provider: OAuthProviderImpl;

  /**
   * Creates a new OAuthHelpers instance
   * @param env - Cloudflare Worker environment variables
   * @param provider - Reference to the parent provider instance
   */
  constructor(env: any, provider: OAuthProviderImpl) {
    this.env = env;
    this.provider = provider;
  }

  /** The token store this Worker is set to use (see oauthStore) */
  private get store(): OAuthStore {
    return oauthStore(this.env);
  }

  /**
   * Parses an OAuth authorization request from the HTTP request
   * @param request - The HTTP request containing OAuth parameters
   * @returns The parsed authorization request parameters
   */
  async parseAuthRequest(request: Request): Promise<AuthRequest> {
    const url = new URL(request.url);
    const responseType = url.searchParams.get('response_type') || '';
    const clientId = url.searchParams.get('client_id') || '';
    console.log('[OAUTH_PROVIDER] Parsed clientId:', clientId);
    let redirectUri = url.searchParams.get('redirect_uri') || '';
    const scope = (url.searchParams.get('scope') || '').split(' ').filter(Boolean);
    const state = url.searchParams.get('state') || '';
    const codeChallenge = url.searchParams.get('code_challenge') || undefined;
    // RFC 7636 §4.3: the method defaults to "plain" when absent
    const codeChallengeMethod = url.searchParams.get('code_challenge_method') || 'plain';

    // Every error is shown to the user and never redirected (see AuthRequestError)
    if (!clientId) {
      throw new AuthRequestError('invalid_request', 'Missing client_id.');
    }
    const clientInfo = await this.lookupClient(clientId);
    console.log('[OAUTH_PROVIDER] Client found:', !!clientInfo);
    if (!clientInfo) {
      throw new AuthRequestError('invalid_request', 'Unknown client.');
    }
    if (redirectUri) {
      // Exact string match against the registered URIs (RFC 6749 §3.1.2.3, RFC 9700 §4.1.3), except
      // for the port of a loopback redirect (see redirectUriMatches)
      if (!isRegisteredRedirectUri(clientInfo, redirectUri)) {
        // Registration drops a URI the protocol's rule (or this server's hosts) refuses, so say why,
        // rather than leave the client to register it again
        const problem = this.provider.redirectUriRefusal(redirectUri);
        throw new AuthRequestError(
          'invalid_request',
          problem
            ? `The redirect_uri is not registered for this client, and this server does not accept it (${problem}).`
            : 'The redirect_uri is not registered for this client.'
        );
      }
    } else if (clientInfo.redirectUris.length === 1) {
      // RFC 6749 §3.1.2.3: redirect_uri may be omitted only when exactly one is registered
      redirectUri = clientInfo.redirectUris[0];
    } else {
      throw new AuthRequestError('invalid_request', 'Missing redirect_uri.');
    }
    // The protocol's redirect URI rule applies to clients registered before it, too
    const uriProblem = redirectUriProblem(redirectUri);
    if (uriProblem) {
      throw new AuthRequestError(
        'invalid_request',
        `This client's redirect_uri is no longer accepted (${uriProblem}). Register the client again.`
      );
    }
    // Local modification (dOAuth, 2026-12-12): a server that serves only its own applications
    // (allowedRedirectHosts) refuses a client whose redirect URI is on another host, whatever server
    // registered it: the token store is shared
    const hostProblem = this.provider.redirectHostProblem(redirectUri);
    if (hostProblem) {
      throw new AuthRequestError('invalid_request', `This server signs users in only for the applications it serves (${hostProblem}).`);
    }

    // RFC 6749 §4.1.2.1 would send the errors below back to the redirect URI. Matching the
    // registration proves only that someone registered that URI, and anyone can register one, so
    // they are shown here instead, before any login (RFC 9700 §4.11.2, which updates RFC 6749).
    const implicit = responseType === 'token' && !!this.provider.options.allowImplicitFlow;
    if (!responseType) {
      throw new AuthRequestError('invalid_request', 'Missing response_type.');
    }
    if (responseType !== 'code' && !implicit) {
      throw new AuthRequestError('unsupported_response_type', 'Only the authorization code flow is supported.');
    }
    // RFC 7591 §2: a client registered without response_types uses only "code"
    if (!(clientInfo.responseTypes ?? ['code']).includes(responseType)) {
      throw new AuthRequestError('unauthorized_client', 'This client is not registered for this response_type.');
    }
    // PKCE with S256 is required for the code flow (dOAuth protocol rule, 2026-11-20). A missing
    // method means "plain" (RFC 7636 §4.3), so it is refused too (RFC 7636 §4.4.1: invalid_request).
    if (responseType === 'code') {
      if (!codeChallenge) {
        throw new AuthRequestError(
          'invalid_request',
          'PKCE is required: send a code_challenge with code_challenge_method=S256.'
        );
      }
      if (codeChallengeMethod !== 'S256') {
        throw new AuthRequestError('invalid_request', 'Unsupported code_challenge_method: only S256 is accepted.');
      }
    }

    // Local modification (dOAuth, 2026-12-12): Resource Indicators (RFC 8707 §2.1). Every `resource`
    // must be one of this server's (invalid_target otherwise, shown like the errors above); none binds
    // the grant to this server's default resource. The MCP authorization spec requires MCP clients to
    // send it ("Resource Parameter Implementation"); other clients may leave it out.
    const checked = this.provider.checkResources(url, url.searchParams.getAll('resource'));
    if ('problem' in checked) {
      throw new AuthRequestError('invalid_target', checked.problem);
    }
    const resource = checked.resources.length > 0 ? checked.resources : [this.provider.defaultResource(url)];

    return {
      responseType,
      clientId,
      redirectUri,
      scope,
      state,
      codeChallenge,
      codeChallengeMethod,
      resource,
    };
  }

  /**
   * Looks up a client by its client ID
   * @param clientId - The client ID to look up
   * @returns A Promise resolving to the client info, or null if not found
   */
  async lookupClient(clientId: string): Promise<ClientInfo | null> {
    return await this.provider.getClient(this.env, clientId);
  }

  /**
   * Completes an authorization request by creating a grant and either:
   * - For authorization code flow: generating an authorization code
   * - For implicit flow: generating an access token directly
   * @param options - Options specifying the grant details
   * @returns A Promise resolving to an object containing the redirect URL and (local modification,
   * dOAuth) the new grant's ID
   */
  async completeAuthorization(options: CompleteAuthorizationOptions): Promise<{ redirectTo: string; grantId: string }> {
    // Second line of defense: re-check the request against the client's registration, so that no
    // caller can send a code or token to an unregistered address or through a disabled flow,
    // even if the request never went through parseAuthRequest
    const { clientId, redirectUri, responseType } = options.request;
    const clientInfo = clientId ? await this.lookupClient(clientId) : null;
    if (!clientInfo) {
      throw new Error('completeAuthorization: unknown client');
    }
    if (!redirectUri || !isRegisteredRedirectUri(clientInfo, redirectUri)) {
      throw new Error('completeAuthorization: redirect URI is not registered for this client');
    }
    if (redirectUriProblem(redirectUri)) {
      throw new Error('completeAuthorization: redirect URI is not accepted by the protocol rule');
    }
    if (this.provider.redirectHostProblem(redirectUri)) {
      throw new Error('completeAuthorization: redirect URI is not on a host this server serves');
    }
    if (responseType !== 'code' && !(responseType === 'token' && this.provider.options.allowImplicitFlow)) {
      throw new Error('completeAuthorization: unsupported response type');
    }
    if (!(clientInfo.responseTypes ?? ['code']).includes(responseType)) {
      throw new Error('completeAuthorization: response type not registered for this client');
    }
    // Local modification (dOAuth, 2026-12-12): the resources the grant is for (RFC 8707 §2.1), as
    // parseAuthRequest checked them. A request without them (parsed before resource binding) makes a
    // grant without resources, which its code exchange binds (see tokenAudience).
    const audience = options.request.resource;
    if (
      audience !== undefined &&
      !(Array.isArray(audience) && audience.length > 0 && audience.every((r) => typeof r === 'string' && this.provider.isResourcePath(r)))
    ) {
      throw new Error("completeAuthorization: resource is not one of this server's");
    }

    // Generate a unique grant ID
    const grantId = generateRandomString(16);

    // Encrypt the props data with a new key generated for this grant
    const { encryptedData, key: encryptionKey } = await encryptProps(options.props);

    // Get current timestamp
    const now = Math.floor(Date.now() / 1000);

    // Check if this is an implicit flow request (response_type=token)
    if (options.request.responseType === 'token') {
      console.log('[OAUTH_PROVIDER] Implicit flow requested, generating access token directly');
      // For implicit flow, we skip the authorization code and directly issue an access token
      const accessTokenSecret = generateRandomString(TOKEN_LENGTH);
      const accessToken = `${options.userId}:${grantId}:${accessTokenSecret}`;

      // Generate token ID from the full token string
      const accessTokenId = await generateTokenId(accessToken);

      // Determine token expiration
      const accessTokenTTL = this.provider.options.accessTokenTTL || DEFAULT_ACCESS_TOKEN_TTL;
      const accessTokenExpiresAt = now + accessTokenTTL;

      // Wrap the encryption key with the access token
      const accessTokenWrappedKey = await wrapKeyWithToken(accessToken, encryptionKey);

      // Store the grant without an auth code (will be referenced by the access token)
      const grant: Grant = {
        id: grantId,
        clientId: options.request.clientId,
        userId: options.userId,
        scope: options.scope,
        metadata: options.metadata,
        encryptedProps: encryptedData,
        createdAt: now,
        audience,
      };

      // Store the grant, keyed by the user ID and the grant ID
      await this.store.createGrant(grant);
      console.log('[OAUTH_PROVIDER] Stored grant for implicit flow:', { userId: shortUserId(options.userId), grantId });

      // Store access token with denormalized grant information
      const accessTokenData: Token = {
        id: accessTokenId,
        grantId: grantId,
        userId: options.userId,
        createdAt: now,
        expiresAt: accessTokenExpiresAt,
        wrappedEncryptionKey: accessTokenWrappedKey,
        audience,
        grant: {
          clientId: options.request.clientId,
          scope: options.scope,
          encryptedProps: encryptedData,
        },
      };

      // Save access token with TTL
      await this.store.putToken(accessTokenData, accessTokenTTL);
      console.log('[OAUTH_PROVIDER] Stored access token for implicit flow:', { userId: shortUserId(options.userId), grantId, tokenId: accessTokenId });

      // Build the redirect URL for implicit flow (token in fragment, not query params)
      const redirectUrl = new URL(options.request.redirectUri);
      const fragment = new URLSearchParams();
      fragment.set('access_token', accessToken);
      fragment.set('token_type', 'bearer');
      fragment.set('expires_in', accessTokenTTL.toString());
      fragment.set('scope', options.scope.join(' '));

      if (options.request.state) {
        fragment.set('state', options.request.state);
      }

      // Set the fragment (hash) part of the URL
      redirectUrl.hash = fragment.toString();

      return { redirectTo: redirectUrl.toString(), grantId };
    } else {
      console.log('[OAUTH_PROVIDER] Authorization code flow requested, generating authorization code');
      // Standard authorization code flow
      // Generate an authorization code with embedded user and grant IDs
      const authCodeSecret = generateRandomString(32);
      const authCode = `${options.userId}:${grantId}:${authCodeSecret}`;

      // Hash the authorization code
      const authCodeId = await hashSecret(authCode);

      // Wrap the encryption key with the auth code
      const authCodeWrappedKey = await wrapKeyWithToken(authCode, encryptionKey);

      // Store the grant with the auth code hash
      const grant: Grant = {
        id: grantId,
        clientId: options.request.clientId,
        userId: options.userId,
        scope: options.scope,
        metadata: options.metadata,
        encryptedProps: encryptedData,
        createdAt: now,
        authCodeId: authCodeId, // Store the auth code hash in the grant
        authCodeWrappedKey: authCodeWrappedKey, // Store the wrapped key
        // Store PKCE parameters if provided
        codeChallenge: options.request.codeChallenge,
        codeChallengeMethod: options.request.codeChallengeMethod,
        // So /token can check that a redirect_uri it receives is this one
        redirectUri: options.request.redirectUri,
        audience,
      };

      // Store the grant, keyed by the user ID and the grant ID, with a 10-minute TTL (removed when
      // the code is exchanged)
      const codeExpiresIn = 600; // 10 minutes
      await this.store.createGrant(grant, codeExpiresIn);
      console.log('[OAUTH_PROVIDER] Stored grant with auth code:', { userId: shortUserId(options.userId), grantId });

      // Build the redirect URL for authorization code flow
      const redirectUrl = new URL(options.request.redirectUri);
      redirectUrl.searchParams.set('code', authCode);
      const extras = this.provider.options.clientRedirectParams?.(options.props, options.request) ?? {};
      for (const [key, value] of Object.entries(extras)) {
        if (value) redirectUrl.searchParams.set(key, value);
      }
      if (options.request.state) {
        console.log('[OAUTH_PROVIDER] Adding the client state to the redirect URL');
        redirectUrl.searchParams.set('state', options.request.state);
      }
      // The redirect URL carries the authorization code, so log only where it goes
      console.log('[OAUTH_PROVIDER] Redirecting to:', redirectUrl.origin + redirectUrl.pathname);
      return { redirectTo: redirectUrl.toString(), grantId };
    }
  }

  /**
   * Creates a new OAuth client
   * @param clientInfo - Partial client information to create the client with
   * @returns A Promise resolving to the created client info
   */
  async createClient(clientInfo: Partial<ClientInfo>): Promise<ClientInfo> {
    const clientId = generateRandomString(16);

    // Determine token endpoint auth method
    const tokenEndpointAuthMethod = clientInfo.tokenEndpointAuthMethod || 'client_secret_basic';
    const isPublicClient = tokenEndpointAuthMethod === 'none';

    // Create a new client object
    const newClient: ClientInfo = {
      clientId,
      redirectUris: clientInfo.redirectUris || [],
      clientName: clientInfo.clientName,
      logoUri: clientInfo.logoUri,
      clientUri: clientInfo.clientUri,
      policyUri: clientInfo.policyUri,
      tosUri: clientInfo.tosUri,
      jwksUri: clientInfo.jwksUri,
      contacts: clientInfo.contacts,
      grantTypes: clientInfo.grantTypes || ['authorization_code', 'refresh_token'],
      responseTypes: clientInfo.responseTypes || ['code'],
      registrationDate: Math.floor(Date.now() / 1000),
      tokenEndpointAuthMethod,
    };

    // Only generate and store client secret for confidential clients
    let clientSecret: string | undefined;
    if (!isPublicClient) {
      clientSecret = generateRandomString(32);
      // Hash the client secret
      newClient.clientSecret = await hashSecret(clientSecret);
    }

    await this.store.putClient(newClient);
    console.log('[OAUTH_PROVIDER] Created new client:', clientId);

    // Create the response object
    const clientResponse = { ...newClient };

    // Return confidential clients with their unhashed secret
    if (!isPublicClient && clientSecret) {
      clientResponse.clientSecret = clientSecret; // Return original unhashed secret
    }

    return clientResponse;
  }

  /**
   * Lists all registered OAuth clients with pagination support
   * @param options - Optional pagination parameters (limit and cursor)
   * @returns A Promise resolving to the list result with items and optional cursor
   */
  async listClients(options?: ListOptions): Promise<ListResult<ClientInfo>> {
    return this.store.listClients(options);
  }

  /**
   * Updates an existing OAuth client
   * @param clientId - The ID of the client to update
   * @param updates - Partial client information with fields to update
   * @returns A Promise resolving to the updated client info, or null if not found
   */
  async updateClient(clientId: string, updates: Partial<ClientInfo>): Promise<ClientInfo | null> {
    const client = await this.provider.getClient(this.env, clientId);
    if (!client) {
      return null;
    }

    // Determine token endpoint auth method
    let authMethod = updates.tokenEndpointAuthMethod || client.tokenEndpointAuthMethod || 'client_secret_basic';
    const isPublicClient = authMethod === 'none';

    // Handle changes in auth method
    let secretToStore = client.clientSecret;
    let originalSecret: string | undefined = undefined;

    if (isPublicClient) {
      // Public clients don't have secrets
      secretToStore = undefined;
    } else if (updates.clientSecret) {
      // For confidential clients, handle secret updates if provided
      originalSecret = updates.clientSecret;
      secretToStore = await hashSecret(updates.clientSecret);
    }

    const updatedClient: ClientInfo = {
      ...client,
      ...updates,
      clientId: client.clientId, // Ensure clientId doesn't change
      tokenEndpointAuthMethod: authMethod, // Use determined auth method
    };

    // Only include client secret for confidential clients
    if (!isPublicClient && secretToStore) {
      updatedClient.clientSecret = secretToStore;
    } else {
      delete updatedClient.clientSecret;
    }

    await this.store.putClient(updatedClient);
    console.log('[OAUTH_PROVIDER] Updated client:', clientId);

    // Create a response object
    const response = { ...updatedClient };

    // For confidential clients, return unhashed secret if a new one was provided
    if (!isPublicClient && originalSecret) {
      response.clientSecret = originalSecret;
    }

    return response;
  }

  /**
   * Deletes an OAuth client
   * @param clientId - The ID of the client to delete
   * @returns A Promise resolving when the deletion is confirmed.
   */
  async deleteClient(clientId: string): Promise<void> {
    // Delete client
    await this.store.deleteClient(clientId);
  }

  /**
   * Lists all authorization grants for a specific user with pagination support
   * Returns a summary of each grant without sensitive information
   * @param userId - The ID of the user whose grants to list
   * @param options - Optional pagination parameters (limit and cursor)
   * @returns A Promise resolving to the list result with grant summaries and optional cursor
   */
  async listUserGrants(userId: string, options?: ListOptions): Promise<ListResult<GrantSummary>> {
    const { items, cursor } = await this.store.listUserGrants(userId, options);
    // A summary of each grant, with only the public fields
    const grantSummaries: GrantSummary[] = items.map((grantData) => ({
      id: grantData.id,
      clientId: grantData.clientId,
      userId: grantData.userId,
      scope: grantData.scope,
      metadata: grantData.metadata,
      createdAt: grantData.createdAt,
    }));
    return { items: grantSummaries, cursor };
  }

  /**
   * Revokes an authorization grant and all its associated access tokens
   * @param grantId - The ID of the grant to revoke
   * @param userId - The ID of the user who owns the grant
   * @returns A Promise resolving when the revocation is confirmed.
   */
  async revokeGrant(grantId: string, userId: string): Promise<void> {
    // The grant and all its access tokens (a D1 store: in one transaction)
    await this.store.revokeGrant(userId, grantId);
  }

  /**
   * Validates an access token and decrypts its props (same checks as handleApiRequest)
   * @param token - The bearer access token (`userId:grantId:secret`)
   * @param requestUrl - The URL of the request that carried the token, for this server's resources
   * @returns The validated token details, or null if the token is malformed, unknown, expired, or (local
   * modification, dOAuth) not issued for one of this server's resources (RFC 8707)
   */
  async unwrapToken(token: string, requestUrl: string | URL): Promise<UnwrappedToken | null> {
    const tokenParts = token.split(':');
    if (tokenParts.length !== 3 || !tokenParts[0] || !tokenParts[1] || !tokenParts[2]) {
      return null;
    }
    const [userId, grantId] = tokenParts;

    // The record is keyed by the SHA-256 of the full token, so only the exact token finds it (on a
    // D1 store, only while its grant exists)
    const tokenId = await generateTokenId(token);
    const tokenData: Token | null = await this.store.getToken(userId, grantId, tokenId);
    if (!tokenData) {
      return null;
    }

    const now = Math.floor(Date.now() / 1000);
    if (tokenData.expiresAt < now) {
      return null;
    }
    if (!this.provider.isOwnAudience(new URL(requestUrl), tokenData.audience)) {
      return null;
    }

    const encryptionKey = await unwrapKeyWithToken(token, tokenData.wrappedEncryptionKey);
    const props = await decryptProps(encryptionKey, tokenData.grant.encryptedProps);

    return {
      userId,
      grantId,
      clientId: tokenData.grant.clientId,
      scope: tokenData.grant.scope,
      expiresAt: tokenData.expiresAt,
      audience: tokenData.audience!,
      props,
    };
  }
}

/**
 * Local modification (dOAuth): grant listing and revocation outside a request, for code that has an
 * env but no OAuthProvider instance (algorand-remote-mcp's wallet_logout tool). Neither method uses
 * the provider instance.
 * @param env - Cloudflare Worker environment variables (needs the OAUTH_DB binding)
 */
export function grantHelpers(env: any): Pick<OAuthHelpers, 'listUserGrants' | 'revokeGrant'> {
  const helpers = new OAuthHelpersImpl(env, undefined as unknown as OAuthProviderImpl);
  return {
    listUserGrants: (userId, options) => helpers.listUserGrants(userId, options),
    revokeGrant: (grantId, userId) => helpers.revokeGrant(grantId, userId),
  };
}

/**
 * Default export of the OAuth provider
 * This allows users to import the library and use it directly as in the example
 */
export default OAuthProvider;