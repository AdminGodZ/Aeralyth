/** Where the vault worker keeps its browser records. */
export const METADATA_CACHE_DATABASE = "aeralyth-vault-metadata-v1";
export const METADATA_CACHE_DATABASE_VERSION = 3;
export const METADATA_CACHE_STORE = "metadata";
export const VAULT_RESUME_SESSION_STORE = "resume-sessions";

/**
 * Removes a resume record from the page itself. The vault worker does this
 * when it locks; a worker that crashed no longer can.
 */
export function deleteVaultResumeRecord(sessionId: string): Promise<void> {
  if (typeof indexedDB === "undefined") return Promise.resolve();
  return new Promise((resolve) => {
    const request = indexedDB.open(
      METADATA_CACHE_DATABASE,
      METADATA_CACHE_DATABASE_VERSION,
    );
    // The worker that wrote the record created the database. Without one there
    // is nothing to remove, and none is created for it.
    request.onupgradeneeded = () => request.transaction?.abort();
    request.onerror = () => resolve();
    request.onblocked = () => resolve();
    request.onsuccess = () => {
      const database = request.result;
      const finish = () => {
        database.close();
        resolve();
      };
      try {
        const transaction = database.transaction(
          VAULT_RESUME_SESSION_STORE,
          "readwrite",
        );
        transaction.objectStore(VAULT_RESUME_SESSION_STORE).delete(sessionId);
        transaction.oncomplete = finish;
        transaction.onerror = finish;
        transaction.onabort = finish;
      } catch {
        finish();
      }
    };
  });
}
