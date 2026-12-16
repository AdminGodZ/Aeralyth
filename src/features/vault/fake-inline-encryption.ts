import type { VaultCryptoClient } from "@/features/vault/vault-client";
import type { VaultEncryptionInput } from "@/features/vault/vault-messages";

// Exercise the scheduler's single-command path with the same deterministic
// fake ciphertext, generation and cleanup hooks as direct uploads.
export async function fakeInlineEncryption(
  this: VaultCryptoClient,
  input: VaultEncryptionInput,
  bytes: ArrayBuffer,
) {
  const { sessionId } = await this.startEncryption(input);
  const { ciphertext } = await this.encryptChunk(sessionId, 0, bytes);
  const complete = await this.finalizeEncryption(sessionId);
  return { sessionId, complete, ciphertext };
}
