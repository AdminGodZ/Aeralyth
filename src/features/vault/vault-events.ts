/**
 * Dispatched on `window` just before the vault locks, so anything holding
 * decrypted data or a running transfer can let go of it first.
 */
export const VAULT_LOCKING_EVENT = "aeralyth:vault-locking";
