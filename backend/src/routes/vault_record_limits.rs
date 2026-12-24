//! What one account may keep in the database, next to its stored objects.
//!
//! The storage quota counts objects in the bucket. Folders, record versions
//! and share keys are database rows only, so an account also has an allowance
//! for those (`AERALYTH_METADATA_QUOTA_BYTES`), and a node's superseded
//! records go away with its next change. Database triggers keep the counts.

use actix_web::{Result, error};
use deadpool_postgres::GenericClient;

use crate::pipeline::{Outcome, Statement, pipeline, statement};

/// The first change of a node with a long history removes this many of its
/// superseded records, and later changes the rest.
const SUPERSEDED_RECORD_BATCH: i64 = 500;

const METADATA_USAGE_QUERY: &str = "
    SELECT (
      COALESCE((SELECT metadata_bytes FROM user_storage_usage WHERE owner_id = $1), 0)
      + COALESCE((SELECT sum(metadata_bytes) FROM vault_share_usage WHERE owner_id = $1), 0)
    )::bigint AS metadata_bytes
";

/// Readers only ever follow a node's head. The one older record still needed
/// is the one an unbound share key is checked against before it gets bound.
const PRUNE_SUPERSEDED_RECORDS_QUERY: &str = "
    WITH superseded AS MATERIALIZED (
      SELECT records.node_id, records.record_version
      FROM unnest($1::text[], $2::bigint[]) AS heads(node_id, record_version)
      INNER JOIN vault_node_records AS records
        ON records.node_id = heads.node_id
       AND records.record_version < heads.record_version
      WHERE NOT EXISTS (
        SELECT 1
        FROM vault_shares AS shares
        INNER JOIN vault_share_owner_keys AS owner_keys
          ON owner_keys.share_id = shares.id
         AND owner_keys.epoch = shares.active_epoch
         AND octet_length(owner_keys.root_ciphertext) = 48
        INNER JOIN vault_share_wrappers AS evidence
          ON evidence.share_id = shares.id
         AND evidence.epoch = shares.active_epoch
         AND evidence.node_id = records.node_id
         AND evidence.wrapper_kind = 'metadata'
         AND evidence.record_version = records.record_version
        WHERE shares.owner_id = records.owner_id
          AND shares.root_node_id = records.node_id
          AND shares.status IN ('active', 'rotating')
      )
      ORDER BY records.node_id, records.record_version
      LIMIT $3
    ), pruned_wrappers AS (
      DELETE FROM vault_wrappers AS wrappers
      USING superseded
      WHERE wrappers.node_id = superseded.node_id
        AND wrappers.record_version = superseded.record_version
    )
    DELETE FROM vault_node_records AS records
    USING superseded
    WHERE records.node_id = superseded.node_id
      AND records.record_version = superseded.record_version
";

/// Reads the account's use of its allowance. A mutation reads it once behind
/// the owner's share-topology lock and once after its writes.
pub(super) fn metadata_usage(owner_id: &str) -> Statement<'_> {
    statement(METADATA_USAGE_QUERY).bind(owner_id)
}

/// Refuses a change that takes the account over its allowance. An account
/// that is over it already can still make changes that do not add to it.
pub(super) fn confirm_metadata_allowance(
    allowance: u64,
    before: &Outcome,
    after: Option<&Outcome>,
) -> Result<()> {
    let after =
        after.ok_or_else(|| error::ErrorInternalServerError("metadata usage is missing"))?;
    refuse_growth(allowance, usage_bytes(before)?, usage_bytes(after)?)
}

/// Refuses a new share that takes the account over its allowance, after the
/// share's rows were written.
pub(super) async fn confirm_new_share_allowance(
    transaction: &impl GenericClient,
    allowance: u64,
    owner_id: &str,
) -> Result<()> {
    let [after] = pipeline(transaction, [metadata_usage(owner_id)])
        .await
        .map_err(error::ErrorInternalServerError)?;
    refuse_growth(allowance, 0, usage_bytes(&after)?)
}

fn refuse_growth(allowance: u64, before: i64, after: i64) -> Result<()> {
    if exceeds_allowance(allowance, before, after) {
        return Err(error::ErrorPayloadTooLarge(
            "Your account can't hold more items or shares. Permanently delete some items or stop sharing some, then try again.",
        ));
    }
    Ok(())
}

fn usage_bytes(outcome: &Outcome) -> Result<i64> {
    outcome
        .first()
        .map(|usage| usage.get("metadata_bytes"))
        .ok_or_else(|| error::ErrorInternalServerError("metadata usage is missing"))
}

fn exceeds_allowance(allowance: u64, before: i64, after: i64) -> bool {
    after > before && u64::try_from(after).is_ok_and(|after| after > allowance)
}

/// Removes the records and owner wrappers these heads superseded, after the
/// heads were written. A node's first record supersedes nothing.
pub(super) fn superseded_record_prune<'a>(
    heads: impl IntoIterator<Item = (&'a str, i64)>,
) -> Option<Statement<'a>> {
    let (node_ids, record_versions): (Vec<_>, Vec<_>) = heads
        .into_iter()
        .filter(|(_, record_version)| *record_version > 1)
        .unzip();
    (!node_ids.is_empty()).then(|| {
        statement(PRUNE_SUPERSEDED_RECORDS_QUERY)
            .bind(node_ids)
            .bind(record_versions)
            .bind(SUPERSEDED_RECORD_BATCH)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_growth_beyond_the_allowance_is_refused() {
        assert!(!exceeds_allowance(100, 0, 100));
        assert!(exceeds_allowance(100, 0, 101));
        assert!(exceeds_allowance(100, 100, 101));
        // Over the allowance already: renames, moves and deletions go on.
        assert!(!exceeds_allowance(100, 150, 150));
        assert!(!exceeds_allowance(100, 150, 120));
        assert!(exceeds_allowance(100, 150, 151));
        assert!(!exceeds_allowance(u64::MAX, 0, i64::MAX));
    }

    #[test]
    fn first_records_prune_nothing() {
        assert!(superseded_record_prune([("fil_new", 1)]).is_none());
        assert!(superseded_record_prune([]).is_none());
        assert!(superseded_record_prune([("fil_new", 1), ("fil_changed", 2)]).is_some());
    }
}
