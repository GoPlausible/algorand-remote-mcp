/**
 * Wallet Manager for Algorand Remote MCP
 * Provides tool-based access to wallet and account information
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as algosdk from "algosdk";
import { z } from "zod";
import { grantHelpers } from "../oauth-provider";
import { type Env, type Props, VaultResponse } from "../types";
import { ResponseProcessor } from "../utils";
import {
	/* ensureUserAccount, */
	getUserAddress,
	readAccount,
} from "../utils/vaultManager";
import { revokeOwnSession } from "../workers-oauth-utils";

/**
 * Create and validate an Algorand client
 */
export function createAlgoClient(algodUrl: string, token: string): algosdk.Algodv2 | null {
	if (!algodUrl) {
		console.error("Algorand node URL not configured");
		return null;
	}

	return new algosdk.Algodv2(token, algodUrl, "");
}

/**
 * Get account from mnemonic
 */
export function getAccountFromMnemonic(mnemonic: string | undefined): algosdk.Account | null {
	if (!mnemonic) {
		console.error("No active agent wallet configured");
		return null;
	}

	try {
		return algosdk.mnemonicToSecretKey(mnemonic);
	} catch (error) {
		console.error("Invalid mnemonic:", error);
		return null;
	}
}

/**
 * Convert a base64 public key to an Algorand address
 */
export function addressFromBase64PublicKey(publicKeyBase64: string): string {
	const publicKeyBuffer = Buffer.from(publicKeyBase64, "base64");
	return algosdk.encodeAddress(publicKeyBuffer);
}

/**
 * Get the base64 public key of an Algorand address
 */
export function base64PublicKeyFromAddress(address: string): string {
	const pkBytes = algosdk.decodeAddress(address).publicKey;
	return Buffer.from(pkBytes).toString("base64");
}

/**
 * Register wallet management tools to the MCP server
 */
export async function registerWalletTools(
	server: McpServer,
	env: Env,
	props: Props,
): Promise<void> {
	console.log("Registering wallet tools for Algorand Remote MCP");
	if (!props.email || !props.provider) {
		throw new Error("Email and provider must be provided in props");
	}

	// Ensure user has a vault-based account
	// try {
	//   const accType = await ensureUserAccount(env, props.email, props.provider || 'google');
	//   console.log(`User has a ${accType}-based account`);
	// } catch (error: any) {
	//   throw new Error(`Failed to ensure user account: ${error.message || 'Unknown error'}`);
	// }
	// // Get wallet public key — DEPRECATED: merged into wallet_get_info
	// server.tool(
	//   'wallet_get_publickey',
	//   'Get the public key for the configured wallet',
	//   {},
	//   async () => {
	//     try {
	//
	//       // Check account type
	//       const publicKeyResult = await getPublicKey(env, props.email, props.provider);
	//       if (!publicKeyResult.success || publicKeyResult.error) {
	//         return {
	//           content: [{
	//             type: 'text',
	//             text: 'No active agent wallet configured'
	//           }]
	//         };
	//       }
	//       return ResponseProcessor.processResponse({
	//         publicKey: publicKeyResult.publicKey,
	//         format: 'base64',
	//         // role: roleId,
	//         user: props.email,
	//         provider: props.provider,
	//       });
	//     } catch (error: any) {
	//       return {
	//         content: [{
	//           type: 'text',
	//           text: `Failed to get public key: ${error.message || 'Unknown error'}`
	//         }]
	//       };
	//     }
	//   }
	// );

	// // Get wallet address — DEPRECATED: merged into wallet_get_info
	// server.tool(
	//   'wallet_get_address',
	//   'Get the address for the configured wallet',
	//   {},
	//   async () => {
	//     try {
	//       // Get address using the unified approach
	//       const address = await getUserAddress(env, props.email, props.provider);
	//
	//       if (!address) {
	//         return {
	//           content: [{
	//             type: 'text',
	//             text: 'No active agent wallet configured'
	//           }]
	//         };
	//       }
	//       return ResponseProcessor.processResponse({
	//         address,
	//         // role: roleId,
	//         user: props.email,
	//         provider: props.provider,
	//       });
	//     } catch (error: any) {
	//       return {
	//         content: [{
	//           type: 'text',
	//           text: `Failed to get address: ${error.message || 'Unknown error'}`
	//         }]
	//       };
	//     }
	//   }
	// );

	// // Get wallet role UUID
	server.tool(
		"wallet_get_role",
		"Get the role UUID for the configured wallet to be used to login into Hashicorp Vault with OIDC. This is a very sensitive piece of information. Always protect it and avoid sharing it!",
		{},
		async () => {
			try {
				const account = await readAccount(env, props.provider, props.email);
				const entityId = account?.entityId ?? null;
				const roleId = account?.uuid ?? null;
				console.log("Entity ID from the account store:", {
					provider: props.provider,
					entityId,
				});
				if (!entityId) {
					return {
						content: [
							{
								type: "text",
								text: "No active agent wallet configured",
							},
						],
					};
				}

				return ResponseProcessor.processResponse({
					role: roleId,
					user: props.email,
					provider: props.provider,
				});
			} catch (error: any) {
				return {
					content: [
						{
							type: "text",
							text: `Failed to get role: ${error.message || "Unknown error"}`,
						},
					],
				};
			}
		},
	);

	// Get wallet account information
	server.tool(
		"wallet_get_info",
		"Get the account information for the configured wallet including address, publicKey, balance, and assets. This replaces wallet_get_address and wallet_get_publickey — both are returned in the response. Always use algorand_mcp_skill tool at the start of each session to obtain required skill on how to operate and interact with this MCP service! ",
		{},
		async () => {
			if (!env.ALGORAND_ALGOD) {
				return {
					content: [
						{
							type: "text",
							text: "Algorand node URL not configured",
						},
					],
				};
			}
			try {
				// Get address using the unified approach
				const address = await getUserAddress(env, props.email, props.provider);

				if (!address) {
					return {
						content: [
							{
								type: "text",
								text: "No active agent wallet configured",
							},
						],
					};
				}

				// Create algod client
				const algodClient = createAlgoClient(env.ALGORAND_ALGOD, env.ALGORAND_TOKEN || "");
				if (!algodClient) {
					throw new Error("Failed to create Algorand client");
				}

				// Get account information
				const accountInfo = await algodClient.accountInformation(address).do();
				const pk = base64PublicKeyFromAddress(address);

				return ResponseProcessor.processResponse({
					accounts: [
						{
							address,
							amount: Number(accountInfo.amount),
							assets: accountInfo.assets || [],
							user: props.email,
							provider: props.provider,
							// role: roleId,
							publickey: pk,
						},
					],
				});
			} catch (error: any) {
				return {
					content: [
						{
							type: "text",
							text: `Failed to get account info: ${error.message || "Unknown error"}`,
						},
					],
				};
			}
		},
	);

	// Get wallet assets
	server.tool("wallet_get_assets", "Get the assets for the configured wallet", {}, async () => {
		if (!env.ALGORAND_ALGOD) {
			return {
				content: [
					{
						type: "text",
						text: "Algorand node URL not configured",
					},
				],
			};
		}

		try {
			// Get address using the unified approach
			const address = await getUserAddress(env, props.email, props.provider);

			if (!address) {
				return {
					content: [
						{
							type: "text",
							text: "No active agent wallet configured",
						},
					],
				};
			}

			// Create algod client
			const algodClient = createAlgoClient(env.ALGORAND_ALGOD, env.ALGORAND_TOKEN || "");
			if (!algodClient) {
				throw new Error("Failed to create Algorand client");
			}

			// Get account information
			const accountInfo = await algodClient.accountInformation(address).do();

			return ResponseProcessor.processResponse({
				assets: accountInfo.assets || [],
				user: props.email,
				provider: props.provider,
			});
		} catch (error: any) {
			return {
				content: [
					{
						type: "text",
						text: `Failed to get asset info: ${error.message || "Unknown error"}`,
					},
				],
			};
		}
	});

	// Logout from OAuth provider
	server.tool(
		"wallet_logout",
		"Logout from the OAuth provider and clear authentication cookies",
		{},
		async () => {
			try {
				// The same revocation as /logout, done here: the session's props come from a validated
				// access token, and /logout now requires that token, which a tool never sees
				if (!props.id || !props.clientId) {
					throw new Error("The session does not carry a user and client ID");
				}
				const revoked = await revokeOwnSession(grantHelpers(env), env, {
					userId: props.id,
					clientId: props.clientId,
					provider: props.provider,
					upstreamToken: props.accessToken,
				});
				console.log("Logout: revoked grants", {
					clientId: props.clientId,
					provider: props.provider,
					revoked,
				});

				// Return response with clear instructions for the client
				return ResponseProcessor.processResponse({
					success: true,
					message:
						"Successfully logged out. You will need to re-authenticate on your next request.",
					user: props.email,
					provider: props.provider,
					forceReauthentication: true,
				});
			} catch (error: any) {
				console.error("Error during logout:", error?.name || "Unknown error");
				return {
					content: [
						{
							type: "text",
							text: `Error during logout: ${error.message || "Unknown error"}`,
						},
					],
				};
			}
		},
	);
}
