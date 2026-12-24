import type { VaultShareRecipient } from "@/features/vault/protocol";
import type { VaultEpochRotationPlan } from "@/features/vault/vault-api";

/**
 * Who gets a share's next key: people the owner was shown as having access,
 * without the person being removed. The server only adds their public keys, and
 * the names are the shown ones, which their confirmations have to match.
 */
export function keptRecipients(
  plan: Pick<VaultEpochRotationPlan, "retainedRecipients">,
  shown: ReadonlyArray<{ userId: string; username: string }>,
  removedUserId: string | null,
): VaultShareRecipient[] {
  const names = new Map(
    shown.map(({ userId, username }) => [userId, username]),
  );
  if (removedUserId) names.delete(removedUserId);
  return plan.retainedRecipients.map((recipient) => {
    const username = names.get(recipient.userId);
    if (username === undefined) {
      throw new Error(
        "The server listed someone who should not have access. Nobody was removed. Open the list of people again before you retry.",
      );
    }
    names.delete(recipient.userId);
    return { ...recipient, username };
  });
}
