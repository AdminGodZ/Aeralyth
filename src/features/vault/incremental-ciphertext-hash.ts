const PREFIX_BYTES = 9;
// WebCrypto snapshots its input at invocation. Only the synchronous assembly
// needs scratch space, even with several concurrent digests in this worker.
let scratch = new Uint8Array(0);

export function incrementalCiphertextLeafHash(
  chunkIndex: number,
  ciphertext: Uint8Array,
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0) {
    throw new Error("Invalid ciphertext chunk index.");
  }
  const length = PREFIX_BYTES + ciphertext.length;
  if (length > scratch.length) scratch = new Uint8Array(length);
  const input = scratch.subarray(0, length);
  input[0] = 0;
  new DataView(input.buffer).setBigUint64(1, BigInt(chunkIndex), false);
  input.set(ciphertext, PREFIX_BYTES);
  try {
    return crypto.subtle
      .digest("SHA-256", input)
      .then((bytes) => new Uint8Array(bytes));
  } finally {
    input.fill(0);
  }
}
