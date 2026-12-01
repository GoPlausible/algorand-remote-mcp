/**
 * VaultManager for Algorand Remote MCP
 * Provides utility functions for interacting with the Hashicorp Vault worker
 *
 * Accounts live in the dOAuth account store, the D1 database `doauth-accounts` (binding ACCOUNTS_DB),
 * shared with doauth.org. This server only reads it (readAccount): doauth's client-worker and
 * vault-worker are its only writers (the owner's decision, 2026-12-01). Accounts are created, bound
 * to the provider's user ID and deleted through vault-worker's routes (HCV_WORKER).
 */

import * as algosdk from "algosdk";
import type {
	EntityCheckResponse,
	EntityResponse,
	Env,
	KeypairResponse,
	PublicKeyResponse,
	SignatureResponse,
	VerificationResponse,
} from "../types";

/** What a caller is told while another request is creating the same account */
const WALLET_BEING_CREATED = "The wallet is being created; try again in a few seconds";

/**
 * The error text for a refused vault-worker request. A 503 means another request is creating this
 * account right now (vault-worker holds a claim on the name and sends Retry-After): try again.
 */
async function refusalText(response: Response): Promise<string> {
	if (response.status === 503) {
		const seconds = Number(response.headers.get("Retry-After"));
		return Number.isFinite(seconds) && seconds > 0
			? `The wallet is being created; try again in ${seconds} seconds`
			: WALLET_BEING_CREATED;
	}
	return response.text();
}

/**
 * Create a new Ed25519 keypair in the vault
 * @param env Environment with HCV_WORKER binding
 * @param keyName Optional name for the keypair
 * @returns Promise resolving to keypair creation status
 */
export async function createKeypair(
	env: Env,
	keyName?: string,
	provider?: string,
): Promise<KeypairResponse> {
	if (!env.HCV_WORKER || !keyName) {
		console.error("Hashicorp Vault worker not configured");
		return {
			success: false,
			keyName: keyName || "No key",
			error: "Hashicorp Vault worker not configured",
		};
	}

	try {
		const body = keyName ? JSON.stringify({ name: keyName }) : "{}";
		const response = await env.HCV_WORKER.fetch(
			`${env.HCV_WORKER_URL}/${provider}/transit/keypair`,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
				},
				body,
			},
		);

		if (!response.ok) {
			const errorText = await refusalText(response);
			console.error("Failed to create keypair in vault:", errorText);
			return { success: false, keyName: keyName, error: errorText };
		}

		const result = await response.json();
		return { success: true, keyName: keyName };
	} catch (error: any) {
		console.error("Error creating keypair in vault:", error.message || "Unknown error");
		return { success: false, keyName: keyName, error: error.message || "Unknown error" };
	}
}

/**
 * Delete a Ed25519 keypair in the vault
 * @param env Environment with HCV_WORKER binding
 * @param keyName Optional name for the keypair
 * @returns Promise resolving to keypair deletion status
 */
export async function deleteKeypair(
	env: Env,
	keyName: string,
	provider: string,
): Promise<KeypairResponse> {
	if (!env.HCV_WORKER || !keyName) {
		console.error("Hashicorp Vault worker not configured");
		return { success: false, keyName: keyName, error: "Hashicorp Vault worker not configured" };
	}
	try {
		const response = await env.HCV_WORKER.fetch(
			`${env.HCV_WORKER_URL}/${provider}/transit/keys/${keyName}`,
			{
				method: "DELETE",
				headers: {
					"Content-Type": "application/json",
				},
			},
		);

		if (!response.ok) {
			const errorText = await refusalText(response);
			console.error("Failed to delete keypair in vault:", errorText);
			return { success: false, keyName: keyName, error: errorText };
		}

		const result = await response.json();
		return { success: true, keyName: keyName };
	} catch (error: any) {
		console.error("Error deleting keypair in vault:", error.message || "Unknown error");
		return { success: false, keyName: keyName, error: error.message || "Unknown error" };
	}
}

export async function deleteEntity(
	env: Env,
	keyName: string,
	entityId: string,
	roleId: string,
	provider: string,
): Promise<KeypairResponse> {
	if (!env.HCV_WORKER || !keyName) {
		console.error("Hashicorp Vault worker not configured");
		return { success: false, keyName: keyName, error: "Hashicorp Vault worker not configured" };
	}
	try {
		const response = await env.HCV_WORKER.fetch(
			`${env.HCV_WORKER_URL}/${provider}/v1/identity/entity/id`,
			{
				method: "DELETE",
				headers: {
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					id: entityId,
					role: roleId,
					email: keyName,
					provider: provider,
				}),
			},
		);

		if (!response.ok) {
			const errorText = await refusalText(response);
			console.error("Failed to delete entity in vault:", errorText);
			return { success: false, keyName: keyName, error: errorText };
		}

		const result = await response.json();
		console.log("Entity, Entity Alias and Role deleted successfully:", result);
		return { success: true, keyName: keyName };
	} catch (error: any) {
		console.error("Error deleting keypair in vault:", error.message || "Unknown error");
		return { success: false, keyName: keyName, error: error.message || "Unknown error" };
	}
}

/**
 * Get the public key for a keypair from the vault
 * @param env Environment with HCV_WORKER binding
 * @param keyName Name of the keypair
 * @returns Promise resolving to the public key
 */
export async function getPublicKey(
	env: Env,
	keyName: string,
	provider: string,
): Promise<PublicKeyResponse> {
	if (!env.HCV_WORKER || !keyName) {
		console.error("Hashicorp Vault worker not configured");
		return { success: false, error: "Hashicorp Vault worker not configured" };
	}
	// Check if the public key is cached
	console.log(`Fetching public key from vault (provider: ${provider})`);

	try {
		const response = await env.HCV_WORKER.fetch(
			`${env.HCV_WORKER_URL}/${provider}/transit/publickey/${keyName}`,
			{
				method: "GET",
			},
		);

		if (!response.ok) {
			const errorText = await refusalText(response);
			console.error("Failed to get public key from vault:", errorText);
			return { success: false, error: errorText };
		}

		const result = await response.json();
		console.log("Public key retrieved:", { provider });
		return { success: true, publicKey: result.public_key };
	} catch (error: any) {
		console.error("Error getting public key from vault:", error.message || "Unknown error");
		return { success: false, error: error.message || "Unknown error" };
	}
}

/**
 * Sign data using a keypair in the vault
 * @param env Environment with HCV_WORKER binding
 * @param keyName Name of the keypair to use for signing
 * @param data Base64-encoded data to sign
 * @returns Promise resolving to the signature
 */
export async function signWithTransit(
	env: Env,
	data: string,
	keyName: string,
	provider: string,
): Promise<SignatureResponse> {
	if (!env.HCV_WORKER || !keyName) {
		console.error("Hashicorp Vault worker not configured");
		return { success: false, error: "Hashicorp Vault worker not configured" };
	}

	try {
		const response = await env.HCV_WORKER.fetch(
			`${env.HCV_WORKER_URL}/${provider}/transit/sign/${keyName}`,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					input: data,
				}),
			},
		);

		if (!response.ok) {
			const errorText = await refusalText(response);
			console.error("Failed to sign data with vault:", errorText);
			return { success: false, error: errorText };
		}

		const result = await response.json();
		return { success: true, signature: result.signature };
	} catch (error: any) {
		console.error("Error signing data with vault:", error.message || "Unknown error");
		return { success: false, error: error.message || "Unknown error" };
	}
}

/**
 * Verify a signature using a keypair in the vault
 * @param env Environment with HCV_WORKER binding
 * @param keyName Name of the keypair to use for verification
 * @param data Base64-encoded data that was signed
 * @param signature Base64-encoded signature to verify
 * @returns Promise resolving to verification result
 */
export async function verifySignatureWithTransit(
	env: Env,
	data: string,
	signature: string,
	keyName: string,
	provider: string,
): Promise<VerificationResponse> {
	if (!env.HCV_WORKER || !keyName) {
		console.error("Hashicorp Vault worker not configured");
		return { success: false, error: "Hashicorp Vault worker not configured" };
	}

	try {
		const response = await env.HCV_WORKER.fetch(
			`${env.HCV_WORKER_URL}/${provider}/transit/verify/${keyName}`,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					input: data,
					signature: signature,
				}),
			},
		);

		if (!response.ok) {
			const errorText = await response.text();
			console.error("Failed to verify signature with vault:", errorText);
			return { success: false, error: errorText };
		}

		const result = await response.json();
		return { success: true, valid: result.valid };
	} catch (error: any) {
		console.error("Error verifying signature with vault:", error.message || "Unknown error");
		return { success: false, error: error.message || "Unknown error" };
	}
}

/**
 * Get user's address regardless of storage mechanism
 * @param env Environment with necessary bindings
 * @param email User email
 * @returns Promise resolving to the user's address or null if not found
 */
export async function getUserAddress(
	env: Env,
	email: string | undefined,
	provider: string,
): Promise<string | null> {
	if (!email) {
		console.error("No email provided for getting address");
		return null;
	}
	// First try vault-based approach
	const publicKeyResult = await getPublicKey(env, email, provider);

	if (publicKeyResult.success && publicKeyResult.publicKey) {
		// User has a vault-based account
		const publicKeyBuffer = Buffer.from(publicKeyResult.publicKey, "base64");
		return algosdk.encodeAddress(publicKeyBuffer);
	}

	return null;
}

/**
 * An account in the dOAuth account store: its Vault entity ID, and its UUID, which names the account's
 * Vault entity, alias, OIDC role and Transit key (the role `wallet_get_role` returns)
 */
export interface StoredAccount {
	entityId: string;
	/** null only for an account whose UUID mapping is missing (a half-created account) */
	uuid: string | null;
}

/** A ready account's entity ID and UUID (schema: doauth's vault-worker/migrations/0001_accounts_store.sql) */
const READ_ACCOUNT_SQL = `SELECT a.entity_id, e.uuid FROM vault_accounts a
	LEFT JOIN vault_entities e ON e.provider = a.provider AND e.entity_id = a.entity_id
	WHERE a.provider = ? AND a.name = ? AND a.entity_id IS NOT NULL`;

/**
 * Reads an account from the dOAuth account store (D1 database `doauth-accounts`, binding
 * ACCOUNTS_DB). Read only: this server never writes the store; vault-worker's routes do.
 * @param name The account name: the email, or the X username
 * @returns null when there is no account, or one is still being created
 */
export async function readAccount(
	env: Env,
	provider: string,
	name: string,
): Promise<StoredAccount | null> {
	if (!env.ACCOUNTS_DB) {
		throw new Error("The ACCOUNTS_DB binding is missing");
	}
	const row = await env.ACCOUNTS_DB.prepare(READ_ACCOUNT_SQL)
		.bind(provider, name)
		.first<{ entity_id: string; uuid: string | null }>();
	return row ? { entityId: row.entity_id, uuid: row.uuid ?? null } : null;
}

/**
 * Ties each Vault account to the provider's permanent user ID, so that a recycled email or X handle
 * cannot inherit another person's account (the same rule as doauth's checkSubjectBinding). It asks
 * vault-worker (`POST <provider>/v1/identity/subject`), which binds an account that has no binding
 * yet to this caller, atomically, and answers whether the account is this caller's. New accounts are
 * bound by vault-worker when ensureUserAccount creates them with their subject.
 * @param keyName The account name: the email, or the X username
 * @param subjectId The provider's permanent user ID (`props.id`)
 * @returns null when the caller may use the account (or there is none yet), otherwise why not
 */
export async function checkSubjectBinding(
	env: Env,
	provider: string,
	keyName: string,
	subjectId: string | undefined,
): Promise<string | null> {
	if (!env.HCV_WORKER) {
		return "The Vault worker is not configured";
	}
	if (!subjectId) {
		return "The access token does not carry the provider's user ID";
	}
	let response: Response;
	try {
		response = await env.HCV_WORKER.fetch(
			`${env.HCV_WORKER_URL}/${provider}/v1/identity/subject`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name: keyName, subject: String(subjectId) }),
			},
		);
	} catch (error: any) {
		console.error("Subject check: the Vault worker could not be reached:", {
			provider,
			error: error?.name,
		});
		return "The account's owner could not be checked; try again";
	}
	switch (response.status) {
		case 200:
			return null;
		case 404:
			// No account yet: ensureUserAccount creates it, bound to this subject
			return null;
		case 409:
			console.warn("Account is bound to a different provider user:", { provider });
			return `This account belongs to a different ${provider} user`;
		case 503:
			return WALLET_BEING_CREATED;
		default:
			console.error("Subject check failed:", { provider, status: response.status });
			return `The account's owner could not be checked (status ${response.status}); try again`;
	}
}

/**
 * Ensure user has an account, creating one if necessary
 * @param env Environment with necessary bindings
 * @param email User email
 * @param provider The login provider
 * @param subjectId The provider's permanent user ID (required): a newly created account is bound to
 *   it by vault-worker, and an account this call did not create must be bound to it (vault-worker binds
 *   an older account without a binding on first use). This is the only subject check a session needs:
 *   the MCP servers' init() calls this before any tool exists.
 * @returns Promise resolving to account type
 */
export async function ensureUserAccount(
	env: Env,
	email: string | undefined,
	provider: string | undefined,
	subjectId?: string,
): Promise<any> {
	if (!email || !provider) {
		console.error("No email or no provider provided for account ensurance");
		return null;
	}
	if (!subjectId) {
		// Every account is bound to the provider's permanent user ID, so a recycled email or X handle
		// can't inherit it: no ID, no account
		throw new Error("The access token does not carry the provider's user ID");
	}
	console.log(`Checking for an existing account (provider: ${provider})`);

	const account = await readAccount(env, provider, email);
	let entityId: string | null = account?.entityId ?? null;
	let created = false;

	// If no account exists (or one is still being created), create it through vault-worker
	if (!account) {
		console.log(`Creating new entity (provider: ${provider})`);
		const entityResult = await createNewEntity(env, email, provider, subjectId);
		if (entityResult.success) {
			created = true;
			entityId = entityResult.entityId || null;
			console.log(`Created new entity with ID: ${entityId}`);
		} else if (entityResult.busy) {
			throw new Error(WALLET_BEING_CREATED);
		} else if (!entityResult.exists) {
			throw new Error(entityResult.error || "Failed to create the account");
		}
		// exists: another request created it first (checked below)
	}

	// An account this call did not create may have been created a moment ago, after the caller's own
	// subject check, by a first use of another provider user with the same name. It must be this
	// subject's before its key is touched.
	if (!created) {
		const subjectProblem = await checkSubjectBinding(env, provider, email, subjectId);
		if (subjectProblem) {
			throw new Error(subjectProblem);
		}
	}

	const publicKeyResult = await getPublicKey(env, email, provider);

	if (!publicKeyResult.success || publicKeyResult.error) {
		console.error("Failed to get public key from vault:", publicKeyResult.error);
		// Create a new vault-based account
		console.log(`Creating new keypair (provider: ${provider})`);

		const keypairResult = await createKeypair(env, email, provider);
		if (!keypairResult.success) {
			throw new Error(keypairResult.error || "Failed to create keypair in vault");
		}
	}
	console.log("Account ensured:", { provider, entityId, created });
	return "vault";
}

/** What creating an account through vault-worker gave */
export interface EntityCreateResult extends EntityResponse {
	/** The account already exists (409): created before, or just now by another request */
	exists?: boolean;
	/** Another request is creating the account right now (503): try again shortly */
	busy?: boolean;
}

/**
 * Create a new account through vault-worker (`POST <provider>/v1/identity/entity`), which creates
 * the Vault entity with its alias and OIDC role, and records the account in the account store
 *
 * @param env Environment with HCV_WORKER binding
 * @param email User email (for X, the username): the account name
 * @param provider The login provider
 * @param subject The provider's permanent user ID, bound to the new account by vault-worker
 * @returns Promise resolving to entity creation status
 */
export async function createNewEntity(
	env: Env,
	email: string,
	provider: string,
	subject?: string,
): Promise<EntityCreateResult> {
	if (!env.HCV_WORKER || !email) {
		console.error("Hashicorp Vault worker not configured or email not provided");
		return {
			success: false,
			error: "Hashicorp Vault worker not configured or email not provided",
		};
	}

	try {
		console.log(`[VAULT_MANAGER] Creating new entity in vault (provider: ${provider})`);
		const createEntityResponse = await env.HCV_WORKER.fetch(
			`${env.HCV_WORKER_URL}/${provider}/v1/identity/entity`,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
				},
				body: JSON.stringify(
					subject
						? { name: email, provider: provider, subject: String(subject) }
						: { name: email, provider: provider },
				),
			},
		);

		if (createEntityResponse.status === 409) {
			console.log("[VAULT_MANAGER] The account already exists:", { provider });
			return { success: false, exists: true, error: "The account already exists" };
		}
		if (createEntityResponse.status === 503) {
			console.warn("[VAULT_MANAGER] The account is being created by another request:", {
				provider,
			});
			return { success: false, busy: true, error: await refusalText(createEntityResponse) };
		}
		if (!createEntityResponse.ok) {
			const errorText = await createEntityResponse.text();
			console.error("Failed to create entity in vault:", errorText);
			return { success: false, error: `Failed to create entity: ${errorText}` };
		}

		const entityResult = await createEntityResponse.json();
		const id = entityResult.data.id;
		console.log("Entity created successfully with ID:", id);

		if (!id) {
			return { success: false, error: "Entity ID not found in response" };
		}
		return { success: true, entityId: id };
	} catch (error: any) {
		console.error("Error creating entity in vault:", error.message || "Unknown error");
		return { success: false, error: error.message || "Unknown error" };
	}
}

/**
 * Check if an entity exists in HashiCorp Vault by ID
 *
 * @param env Environment with HCV_WORKER binding
 * @param entityId ID of the entity to check
 * @returns Promise resolving to entity check status and details if it exists
 */
export async function checkIdentityEntity(
	env: Env,
	entityId: string,
	provider: string,
): Promise<EntityCheckResponse> {
	if (!env.HCV_WORKER || !entityId) {
		console.error("Hashicorp Vault worker not configured or entity ID not provided");
		return {
			success: false,
			exists: false,
			error: "Hashicorp Vault worker not configured or entity ID not provided",
		};
	}

	try {
		// Make a GET request to the entity endpoint with the provided ID
		const response = await env.HCV_WORKER.fetch(
			`${env.HCV_WORKER_URL}/${provider}/v1/identity/entity/id/${entityId}`,
			{
				method: "GET",
			},
		);

		// If the response is 404, the entity doesn't exist
		if (response.status === 404) {
			return { success: true, exists: false };
		}

		// If the response is not OK and not 404, there was an error
		if (!response.ok) {
			const errorText = await response.text();
			console.error("Failed to check entity in vault:", errorText);
			return { success: false, exists: false, error: `Failed to check entity: ${errorText}` };
		}

		// Parse the response to get the entity details
		const result = await response.json();

		// Return success with the entity details
		return {
			success: true,
			exists: true,
			entityDetails: result.data,
		};
	} catch (error: any) {
		console.error("Error checking entity in vault:", error.message || "Unknown error");
		return { success: false, exists: false, error: error.message || "Unknown error" };
	}
}

/**
 * Store a secret in the vault for a given email
 * @param env Environment with HCV_WORKER binding
 * @param email User email as the key
 * @param secret to store
 * @returns Promise resolving to success status
 */
export async function storeSecret(
	env: Env,
	email: string,
	secret: string,
	provider: string,
): Promise<boolean> {
	if (!env.HCV_WORKER) {
		console.error("Hashicorp Vault worker not configured");
		return false;
	}

	try {
		const secretPath = `${email}`;
		const response = await env.HCV_WORKER.fetch(
			`${env.HCV_WORKER_URL}/${provider}/secret/${secretPath}`,
			{
				method: "PUT",
				headers: {
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					value: secret,
				}),
			},
		);

		if (!response.ok) {
			const errorText = await response.text();
			console.error("Failed to store secret in vault:", errorText);
			return false;
		}

		const result = await response.json();
		return result.status === "success";
	} catch (error: any) {
		console.error("Error storing secret in vault:", error.message || "Unknown error");
		return false;
	}
}

/**
 * Retrieve a secret from the vault for a given email
 * @param env Environment with HCV_WORKER binding
 * @param email User email as the key
 * @returns Promise resolving to the secret or undefined if not found
 */
export async function retrieveSecret(
	env: Env,
	keyName: string,
	provider: string,
): Promise<string | undefined> {
	if (!env.HCV_WORKER) {
		console.error("Hashicorp Vault worker not configured");
		return undefined;
	}

	try {
		const secretPath = `${keyName}`;
		// Fetch the secret from the vault
		// Note: Adjust the endpoint as per your vault worker's API
		console.log(`Fetching secret from vault (provider: ${provider})`);
		const response = await env.HCV_WORKER.fetch(
			`${env.HCV_WORKER_URL}/${provider}/secret/${secretPath}`,
			{
				method: "GET",
			},
		);

		if (!response.ok) {
			// If the secret doesn't exist, don't log an error, just return undefined
			if (response.status === 404) {
				return undefined;
			}

			const errorText = await response.text();
			console.error("Failed to retrieve secret from vault:", errorText);
			return undefined;
		}

		const result = await response.json();
		return result.value;
	} catch (error: any) {
		console.error("Error retrieving secret from vault:", error.message || "Unknown error");
		return undefined;
	}
}

/**
 * Delete a secret from the vault for a given email
 * @param env Environment with HCV_WORKER binding
 * @param email User email as the key
 * @returns Promise resolving to success status
 */
export async function deleteSecret(env: Env, keyName: string, provider: string): Promise<boolean> {
	if (!env.HCV_WORKER) {
		console.error("Hashicorp Vault worker not configured");
		return false;
	}

	try {
		const secretPath = `${keyName}`;
		const response = await env.HCV_WORKER.fetch(
			`${env.HCV_WORKER_URL}/${provider}/secret/${secretPath}`,
			{
				method: "DELETE",
			},
		);

		if (!response.ok) {
			const errorText = await response.text();
			console.error("Failed to delete secret from vault:", errorText);
			return false;
		}

		const result = await response.json();
		return result.status === "success";
	} catch (error: any) {
		console.error("Error deleting secret from vault:", error.message || "Unknown error");
		return false;
	}
}
