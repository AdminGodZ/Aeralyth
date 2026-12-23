const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;

type Content = { generationId: string; bytes: Uint8Array };

/**
 * Decrypted contents of small files read lately, in memory only. A file's
 * generation changes with every new content, so what is held here is right
 * exactly as long as a fresh listing or plan still names that generation.
 */
export class ContentCache {
  private readonly contents = new Map<string, Content>();
  private total = 0;

  has(nodeId: string): boolean {
    return this.contents.has(nodeId);
  }

  get(nodeId: string, generationId: string | undefined): Uint8Array | null {
    const held = this.contents.get(nodeId);
    if (!held || held.generationId !== generationId) return null;
    this.contents.delete(nodeId);
    this.contents.set(nodeId, held);
    return held.bytes;
  }

  set(nodeId: string, generationId: string, bytes: Uint8Array): void {
    this.delete(nodeId);
    if (bytes.byteLength > MAX_FILE_BYTES) return;
    this.contents.set(nodeId, { generationId, bytes });
    this.total += bytes.byteLength;
    for (const oldest of this.contents.keys()) {
      if (this.total <= MAX_TOTAL_BYTES) break;
      this.delete(oldest);
    }
  }

  clear(): void {
    this.contents.clear();
    this.total = 0;
  }

  private delete(nodeId: string): void {
    this.total -= this.contents.get(nodeId)?.bytes.byteLength ?? 0;
    this.contents.delete(nodeId);
  }
}
