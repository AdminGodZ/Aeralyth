use actix_web::{Result, error};
use deadpool_postgres::GenericClient;

use crate::db::query_one_cached;
use crate::e2ee::UPLOAD_PART_BYTES;
use crate::pipeline::{Outcome, Statement, pipeline, statement};

pub const MAX_PENDING_UPLOADS: i64 = 20;
// Share-link editors draw on the owner's pending slots, so bound each link and all
// links together. The remainder stays available to the owner.
pub const MAX_PENDING_UPLOADS_PER_SHARE_LINK: i64 = 5;
pub const MAX_PENDING_SHARE_LINK_UPLOADS: i64 = 15;
pub const PENDING_UPLOAD_SECONDS: i64 = 24 * 60 * 60;
// A share-link upload that never receives a write expires quickly; the first write
// request restores the normal pending lifetime.
pub const UNTOUCHED_SHARE_LINK_UPLOAD_SECONDS: i64 = 15 * 60;
const _: () = assert!(MAX_PENDING_UPLOADS_PER_SHARE_LINK <= MAX_PENDING_SHARE_LINK_UPLOADS);
const _: () = assert!(MAX_PENDING_SHARE_LINK_UPLOADS < MAX_PENDING_UPLOADS);
const _: () = assert!(UNTOUCHED_SHARE_LINK_UPLOAD_SECONDS < PENDING_UPLOAD_SECONDS);

const PENDING_UPLOADS_FULL: &str = "too many uploads are pending";
const RESERVATION_CHANGED: &str = "storage reservation changed; retry the upload";
const SPACE_IS_RELEASED: &str = "deleted files are being removed from storage; retry the upload";

/// Deleted objects count until they are gone, and one whose upload address is
/// still valid stays that long. An account that is almost full may have this
/// much of them, so that canceling, retrying and saving go on without a wait.
const RELEASE_ALLOWANCE_BYTES: i64 = 4 * UPLOAD_PART_BYTES as i64;

fn release_allowance(quota_bytes: i64) -> i64 {
    RELEASE_ALLOWANCE_BYTES.min(quota_bytes / 20)
}

/// True when a reservation lost only to the owner's other uploads in flight or
/// to objects that are just being deleted, so the same reservation can succeed
/// as soon as one of them completes.
pub fn is_reservation_contention(failure: &actix_web::Error) -> bool {
    let message = failure.to_string();
    message == PENDING_UPLOADS_FULL
        || message == RESERVATION_CHANGED
        || message == SPACE_IS_RELEASED
}

/// True when the reservation fits as soon as the clean-up that is already due
/// has run.
pub fn waits_for_deletion(failure: &actix_web::Error) -> bool {
    failure.to_string() == SPACE_IS_RELEASED
}

pub fn initial_pending_upload_seconds(share_link_id: Option<&str>) -> i64 {
    if share_link_id.is_some() {
        UNTOUCHED_SHARE_LINK_UPLOAD_SECONDS
    } else {
        PENDING_UPLOAD_SECONDS
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ReservationAmount {
    pub ledger_bytes: i64,
    pub quota_delta: i64,
}

/// Locks the owner's ledger. A statement that follows in the same transaction
/// sees every upload that ended before it, together with the object it left.
pub fn usage_lock(owner_id: &str) -> Statement<'_> {
    statement("SELECT 1 FROM user_storage_usage WHERE owner_id = $1 FOR UPDATE").bind(owner_id)
}

/// The owner's ledger and what their deleted objects still take, for
/// `PendingUsage::read`.
pub fn owner_usage(owner_id: &str) -> Statement<'_> {
    statement(
        "
            SELECT usage.used_bytes, usage.reserved_bytes, usage.pending_uploads,
                   held.held_bytes, held.due_bytes, held.release_minutes
            FROM user_storage_usage AS usage
            CROSS JOIN (
              SELECT COALESCE(sum(held_bytes), 0)::bigint AS held_bytes,
                     COALESCE(
                       sum(held_bytes) FILTER (WHERE available_at <= now()), 0
                     )::bigint AS due_bytes,
                     COALESCE(
                       ceil(extract(epoch FROM max(available_at) - now()) / 60), 0
                     )::bigint AS release_minutes
              FROM storage_deletion_jobs
              WHERE owner_id = $1 AND held_bytes > 0 AND dead_lettered_at IS NULL
            ) AS held
            WHERE usage.owner_id = $1
        ",
    )
    .bind(owner_id)
}

/// Takes one pending slot and the reserved bytes from the owner's ledger, which
/// `usage_lock` has to lock first. It affects no row when either does not fit;
/// `reservation_refusal` says why.
pub fn reservation_write(
    owner_id: &str,
    amount: ReservationAmount,
    storage_quota_bytes: u64,
) -> Result<Statement<'_>> {
    if amount.ledger_bytes < 0 {
        return Err(error::ErrorInternalServerError(
            "upload reservation cannot be negative",
        ));
    }
    let quota_bytes = i64::try_from(storage_quota_bytes)
        .map_err(|_| error::ErrorInternalServerError("storage quota is too large"))?;
    Ok(statement(
        "
            UPDATE user_storage_usage
            SET reserved_bytes = reserved_bytes + $2::bigint,
                pending_uploads = pending_uploads + 1,
                updated_at = now()
            WHERE owner_id = $1::text
              AND pending_uploads < $3::bigint
              AND used_bytes::numeric + reserved_bytes::numeric + $5::bigint
                    + GREATEST(0, (
                        SELECT COALESCE(sum(held_bytes), 0)
                        FROM storage_deletion_jobs
                        WHERE owner_id = $1::text AND held_bytes > 0
                          AND dead_lettered_at IS NULL
                      ) - $6::bigint)
                    <= $4::bigint
        ",
    )
    .bind(owner_id)
    .bind(amount.ledger_bytes)
    .bind(MAX_PENDING_UPLOADS)
    .bind(quota_bytes)
    .bind(amount.quota_delta)
    .bind(release_allowance(quota_bytes)))
}

/// Why `reservation_write` changed nothing.
pub async fn reservation_refusal<Client>(
    client: &Client,
    owner_id: &str,
    amount: ReservationAmount,
    storage_quota_bytes: u64,
) -> actix_web::Error
where
    Client: GenericClient,
{
    let usage = match pipeline(client, [owner_usage(owner_id)]).await {
        Ok([usage]) => PendingUsage::read(&usage),
        Err(failure) => return error::ErrorInternalServerError(failure),
    };
    usage
        .and_then(|mut usage| usage.reserve(amount, storage_quota_bytes))
        .err()
        .unwrap_or_else(|| error::ErrorConflict(RESERVATION_CHANGED))
}

pub async fn reserve_upload_capacity<Client>(
    client: &Client,
    owner_id: &str,
    share_link_id: Option<&str>,
    amount: ReservationAmount,
    storage_quota_bytes: u64,
) -> Result<()>
where
    Client: GenericClient,
{
    let [_, reserved] = pipeline(
        client,
        [
            usage_lock(owner_id),
            reservation_write(owner_id, amount, storage_quota_bytes)?,
        ],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    if reserved.affected != 1 {
        return Err(reservation_refusal(client, owner_id, amount, storage_quota_bytes).await);
    }
    match share_link_id {
        Some(share_link_id) => {
            enforce_share_link_pending_limits(client, owner_id, share_link_id).await
        }
        None => Ok(()),
    }
}

/// An owner's reservation ledger, read under its row lock so several
/// reservations can be admitted in order and written back at once.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct PendingUsage {
    pub used_bytes: i64,
    pub reserved_bytes: i64,
    pub pending_uploads: i64,
    /// What deleted objects still take, and how much of it is due for deletion.
    pub held_bytes: i64,
    pub due_bytes: i64,
    /// Until the last of them is due.
    pub release_minutes: i64,
}

impl PendingUsage {
    /// From the outcome of `owner_usage`.
    pub fn read(usage: &Outcome) -> Result<Self> {
        let usage = usage
            .first()
            .ok_or_else(|| error::ErrorInternalServerError("storage usage ledger is missing"))?;
        Ok(Self {
            used_bytes: usage.get("used_bytes"),
            reserved_bytes: usage.get("reserved_bytes"),
            pending_uploads: usage.get("pending_uploads"),
            held_bytes: usage.get("held_bytes"),
            due_bytes: usage.get("due_bytes"),
            release_minutes: usage.get("release_minutes"),
        })
    }

    /// Admits one reservation under the conditions `reserve_upload_capacity`
    /// writes with, or returns the error it reports for the same ledger.
    pub fn reserve(&mut self, amount: ReservationAmount, storage_quota_bytes: u64) -> Result<()> {
        if amount.ledger_bytes < 0 {
            return Err(error::ErrorInternalServerError(
                "upload reservation cannot be negative",
            ));
        }
        let quota_bytes = i64::try_from(storage_quota_bytes)
            .map_err(|_| error::ErrorInternalServerError("storage quota is too large"))?;
        if self.pending_uploads >= MAX_PENDING_UPLOADS {
            return Err(error::ErrorTooManyRequests(PENDING_UPLOADS_FULL));
        }
        let quota_total = i128::from(self.used_bytes)
            + i128::from(self.reserved_bytes)
            + i128::from(amount.quota_delta);
        if quota_total > i128::from(quota_bytes) {
            return Err(error::ErrorPayloadTooLarge("storage quota exceeded"));
        }
        let fits = |held_bytes: i64| {
            let counted = held_bytes - release_allowance(quota_bytes);
            quota_total + i128::from(counted.max(0)) <= i128::from(quota_bytes)
        };
        if !fits(self.held_bytes) {
            return Err(if fits(self.held_bytes - self.due_bytes) {
                error::ErrorTooManyRequests(SPACE_IS_RELEASED)
            } else {
                error::ErrorPayloadTooLarge(format!(
                    "storage is full until canceled and replaced uploads are removed, \
                     which takes up to {} more minutes",
                    self.release_minutes.max(1)
                ))
            });
        }
        self.reserved_bytes = self
            .reserved_bytes
            .checked_add(amount.ledger_bytes)
            .ok_or_else(|| error::ErrorInternalServerError("upload reservation overflowed"))?;
        self.pending_uploads += 1;
        Ok(())
    }
}

// Runs after the ledger UPDATE above, which row-locks the owner's usage. Concurrent
// reservations for the same owner therefore serialize, and this count sees every
// committed competitor. An error aborts the caller's transaction, undoing the slot.
async fn enforce_share_link_pending_limits<Client>(
    client: &Client,
    owner_id: &str,
    share_link_id: &str,
) -> Result<()>
where
    Client: GenericClient,
{
    let pending = query_one_cached(
        client,
        "
            SELECT count(*) FILTER (WHERE share_link_id = $2)::bigint AS link_pending,
                   count(*)::bigint AS links_pending
            FROM file_uploads
            WHERE owner_id = $1
              AND share_link_id IS NOT NULL
              AND status IN ('initializing', 'pending', 'completing', 'aborting')
        ",
        &[&owner_id, &share_link_id],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    share_link_pending_limit_error(pending.get("link_pending"), pending.get("links_pending"))
}

fn share_link_pending_limit_error(link_pending: i64, links_pending: i64) -> Result<()> {
    if link_pending >= MAX_PENDING_UPLOADS_PER_SHARE_LINK {
        return Err(error::ErrorTooManyRequests(
            "too many uploads are pending for this share link",
        ));
    }
    if links_pending >= MAX_PENDING_SHARE_LINK_UPLOADS {
        return Err(error::ErrorTooManyRequests(
            "too many share-link uploads are pending for this owner",
        ));
    }
    Ok(())
}

pub fn reservation_amount(
    requested_bytes: i64,
    replacement_credit: i64,
) -> Result<ReservationAmount> {
    if requested_bytes < 0 || replacement_credit < 0 {
        return Err(error::ErrorInternalServerError(
            "upload reservation inputs are invalid",
        ));
    }
    let quota_delta = requested_bytes
        .checked_sub(replacement_credit)
        .ok_or_else(|| error::ErrorInternalServerError("upload reservation overflowed"))?;
    Ok(ReservationAmount {
        ledger_bytes: quota_delta.max(0),
        quota_delta,
    })
}

#[cfg(test)]
mod tests {
    use super::{
        MAX_PENDING_SHARE_LINK_UPLOADS, MAX_PENDING_UPLOADS, MAX_PENDING_UPLOADS_PER_SHARE_LINK,
        PENDING_UPLOAD_SECONDS, PENDING_UPLOADS_FULL, PendingUsage, RESERVATION_CHANGED,
        ReservationAmount, UNTOUCHED_SHARE_LINK_UPLOAD_SECONDS, initial_pending_upload_seconds,
        is_reservation_contention, reservation_amount, reserve_upload_capacity,
        share_link_pending_limit_error, waits_for_deletion,
    };
    use actix_web::error;
    use actix_web::http::StatusCode;
    use deadpool_postgres::{Manager, ManagerConfig, Pool, RecyclingMethod, Runtime};
    use tokio_postgres::NoTls;

    #[test]
    fn only_reservation_races_count_as_contention() {
        assert!(is_reservation_contention(&error::ErrorTooManyRequests(
            PENDING_UPLOADS_FULL
        )));
        assert!(is_reservation_contention(&error::ErrorConflict(
            RESERVATION_CHANGED
        )));
        assert!(!is_reservation_contention(&error::ErrorPayloadTooLarge(
            "storage quota exceeded"
        )));
        assert!(!is_reservation_contention(&error::ErrorConflict(
            "another encrypted generation is already uploading"
        )));
    }

    #[test]
    fn ledger_admission_matches_the_reservation_update() {
        let mut usage = PendingUsage {
            used_bytes: 60,
            reserved_bytes: 20,
            pending_uploads: MAX_PENDING_UPLOADS - 2,
            ..PendingUsage::default()
        };
        usage
            .reserve(reservation_amount(10, 0).unwrap(), 100)
            .unwrap();
        // A replacement that shrinks its node needs no ledger bytes but
        // still holds a slot.
        usage
            .reserve(reservation_amount(5, 15).unwrap(), 100)
            .unwrap();
        assert_eq!(
            usage,
            PendingUsage {
                used_bytes: 60,
                reserved_bytes: 30,
                pending_uploads: MAX_PENDING_UPLOADS,
                ..PendingUsage::default()
            }
        );
        let full = usage
            .reserve(reservation_amount(1, 0).unwrap(), 100)
            .unwrap_err();
        assert_eq!(
            full.as_response_error().status_code(),
            StatusCode::TOO_MANY_REQUESTS
        );
        assert!(is_reservation_contention(&full));

        let mut usage = PendingUsage {
            used_bytes: 60,
            reserved_bytes: 30,
            pending_uploads: 0,
            ..PendingUsage::default()
        };
        let quota = usage
            .reserve(reservation_amount(11, 0).unwrap(), 100)
            .unwrap_err();
        assert_eq!(
            quota.as_response_error().status_code(),
            StatusCode::PAYLOAD_TOO_LARGE
        );
        assert!(!is_reservation_contention(&quota));
        usage
            .reserve(reservation_amount(10, 0).unwrap(), 100)
            .unwrap();
        assert_eq!(usage.reserved_bytes, 40);
    }

    #[test]
    fn deleted_objects_count_until_they_are_gone() {
        let refusal = |held_bytes, due_bytes| {
            PendingUsage {
                used_bytes: 800,
                held_bytes,
                due_bytes,
                release_minutes: 12,
                ..PendingUsage::default()
            }
            .reserve(reservation_amount(100, 0).unwrap(), 1_000)
            .err()
        };
        // Up to a twentieth of the quota does not make anybody wait.
        assert!(refusal(150, 0).is_none());
        // What the clean-up removes right now is worth another attempt.
        let releasing = refusal(5_000, 4_850).unwrap();
        assert_eq!(
            releasing.as_response_error().status_code(),
            StatusCode::TOO_MANY_REQUESTS
        );
        assert!(is_reservation_contention(&releasing) && waits_for_deletion(&releasing));
        // What an upload address keeps is not.
        let waiting = refusal(5_000, 4_849).unwrap();
        assert_eq!(
            waiting.as_response_error().status_code(),
            StatusCode::PAYLOAD_TOO_LARGE
        );
        assert!(!is_reservation_contention(&waiting));
        assert!(waiting.to_string().contains("12 more minutes"), "{waiting}");
    }

    #[test]
    fn share_links_leave_pending_slots_for_the_owner() {
        assert!(share_link_pending_limit_error(0, 0).is_ok());
        assert!(
            share_link_pending_limit_error(
                MAX_PENDING_UPLOADS_PER_SHARE_LINK - 1,
                MAX_PENDING_SHARE_LINK_UPLOADS - 1
            )
            .is_ok()
        );
        for (link_pending, links_pending) in [
            (
                MAX_PENDING_UPLOADS_PER_SHARE_LINK,
                MAX_PENDING_UPLOADS_PER_SHARE_LINK,
            ),
            (0, MAX_PENDING_SHARE_LINK_UPLOADS),
        ] {
            let error = share_link_pending_limit_error(link_pending, links_pending)
                .expect_err("share-link pending limits must reject");
            assert_eq!(
                error.as_response_error().status_code(),
                StatusCode::TOO_MANY_REQUESTS
            );
        }
    }

    #[test]
    fn untouched_share_link_uploads_expire_before_owner_uploads() {
        assert_eq!(initial_pending_upload_seconds(None), PENDING_UPLOAD_SECONDS);
        assert_eq!(
            initial_pending_upload_seconds(Some("link")),
            UNTOUCHED_SHARE_LINK_UPLOAD_SECONDS
        );
    }

    #[actix_web::test]
    #[ignore = "requires an initialized PostgreSQL test database"]
    async fn database_share_link_reservations_cannot_exhaust_owner_slots() {
        let database_url = std::env::var("DATABASE_URL").expect("DATABASE_URL is required");
        let postgres_config = database_url
            .parse::<tokio_postgres::Config>()
            .expect("database URL should parse");
        let manager = Manager::from_config(
            postgres_config,
            NoTls,
            ManagerConfig {
                recycling_method: RecyclingMethod::Fast,
            },
        );
        let pool = Pool::builder(manager)
            .max_size(1)
            .runtime(Runtime::Tokio1)
            .build()
            .expect("test pool should build");
        let mut client = pool.get().await.expect("test database should connect");
        let transaction = client
            .transaction()
            .await
            .expect("test transaction should start");
        transaction
            .batch_execute(
                "INSERT INTO users (id, username, password_hash, role, status)
                   VALUES ('usr_link_slots', 'link_slots', 'not-a-login-hash', 'user', 'active');
                 INSERT INTO user_storage_usage (owner_id) VALUES ('usr_link_slots')
                   ON CONFLICT (owner_id) DO NOTHING;
                 INSERT INTO files (
                   id, owner_id, original_name, storage_name, size_bytes,
                   state, entry_type, e2ee_state
                 ) VALUES (
                   'fil_link_slots', 'usr_link_slots', 'shared', 'tests/link-slots', 0,
                   'active', 'folder', 'legacy'
                 );
                 INSERT INTO share_links (
                   id, token_hash, owner_id, root_file_id, access_scope, permission
                 )
                 SELECT 'link_slots_' || n, 'link-slots-hash-' || n, 'usr_link_slots',
                        'fil_link_slots', 'public', 'editor'
                 FROM generate_series(1, 4) AS n;",
            )
            .await
            .expect("share-link fixtures should insert");

        let amount = ReservationAmount {
            ledger_bytes: 0,
            quota_delta: 0,
        };
        let mut sequence = 0;
        let mut reserve = async |share_link_id: Option<&str>| {
            sequence += 1;
            transaction
                .execute("SAVEPOINT reservation", &[])
                .await
                .expect("savepoint should open");
            let reserved = reserve_upload_capacity(
                &transaction,
                "usr_link_slots",
                share_link_id,
                amount,
                1 << 40,
            )
            .await;
            if reserved.is_err() {
                transaction
                    .execute("ROLLBACK TO SAVEPOINT reservation", &[])
                    .await
                    .expect("failed reservation should roll back");
                return reserved;
            }
            transaction
                .execute(
                    "INSERT INTO file_uploads (
                       id, file_id, owner_id, original_name, object_key, size_bytes,
                       upload_mode, share_link_id, reservation_bytes, status, expires_at
                     ) VALUES (
                       'upl_link_slots_' || $1::text, 'fil_link_slots_upload_' || $1::text,
                       'usr_link_slots', 'empty-' || $1::text, 'tests/link-slots/' || $1::text,
                       0, 'local', $2, 0, 'pending', now() + interval '15 minutes'
                     )",
                    &[&sequence.to_string(), &share_link_id],
                )
                .await
                .expect("reserved upload should insert");
            reserved
        };

        for _ in 0..MAX_PENDING_UPLOADS_PER_SHARE_LINK {
            reserve(Some("link_slots_1"))
                .await
                .expect("link slot should reserve");
        }
        assert!(
            reserve(Some("link_slots_1")).await.is_err(),
            "one link must not exceed its own pending cap"
        );
        for link in ["link_slots_2", "link_slots_3"] {
            for _ in 0..MAX_PENDING_UPLOADS_PER_SHARE_LINK {
                reserve(Some(link))
                    .await
                    .expect("other links should reserve");
            }
        }
        assert!(
            reserve(Some("link_slots_4")).await.is_err(),
            "share links together must leave the owner's slots free"
        );
        for _ in MAX_PENDING_SHARE_LINK_UPLOADS..MAX_PENDING_UPLOADS {
            reserve(None)
                .await
                .expect("the owner keeps their reserved slots");
        }
        assert!(
            reserve(None).await.is_err(),
            "the owner-wide pending cap still applies"
        );

        let pending: i64 = transaction
            .query_one(
                "SELECT pending_uploads FROM user_storage_usage WHERE owner_id = 'usr_link_slots'",
                &[],
            )
            .await
            .expect("ledger should load")
            .get("pending_uploads");
        assert_eq!(pending, MAX_PENDING_UPLOADS);
        transaction
            .rollback()
            .await
            .expect("test transaction should roll back");
    }

    #[test]
    fn replacement_credit_only_reserves_net_growth() {
        assert_eq!(
            reservation_amount(100, 40).unwrap(),
            ReservationAmount {
                ledger_bytes: 60,
                quota_delta: 60,
            }
        );
        assert_eq!(
            reservation_amount(100, 100).unwrap(),
            ReservationAmount {
                ledger_bytes: 0,
                quota_delta: 0,
            }
        );
        assert_eq!(
            reservation_amount(40, 100).unwrap(),
            ReservationAmount {
                ledger_bytes: 0,
                quota_delta: -60,
            }
        );
    }

    #[test]
    fn reservation_inputs_cannot_be_negative() {
        assert!(reservation_amount(-1, 0).is_err());
        assert!(reservation_amount(0, -1).is_err());
    }
}
