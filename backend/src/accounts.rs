//! What the server keeps in memory about signed-in accounts: when sessions were
//! last used, and the limits on what one account or session may do at a time.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use crate::db::Database;
use crate::passwords::UseCounter;
use crate::state::MutationLimiter;

/// Lookups of other accounts by name within `LOOKUP_WINDOW`. Sharing needs one
/// for each person, so this leaves room for a script that shares a whole drive.
const LOOKUPS_PER_USER: u32 = 600;
const LOOKUP_WINDOW: Duration = Duration::from_secs(10 * 60);

/// Wrong passwords in a row after which a session ends. It is well below what
/// the sign-in limit allows in a minute, so its owner can sign in right away.
pub const WRONG_PASSWORDS_PER_SESSION: u32 = 5;
const WRONG_PASSWORD_WINDOW: Duration = Duration::from_secs(24 * 60 * 60);

/// Each holds up to 2 MB of picture while the browser is still sending it.
const PICTURE_UPLOADS_PER_USER: usize = 2;
const PICTURE_UPLOADS: usize = 32;

/// How long uses of sessions are collected before they are written together.
const SESSION_USE_DELAY: Duration = Duration::from_millis(if cfg!(test) { 50 } else { 5_000 });

/// Rows somebody else has locked are being ended or were just written, so this
/// passes over them instead of waiting while it holds others.
const STORE_SESSION_USE_QUERY: &str = "
    UPDATE sessions
    SET last_used_at = now()
    WHERE id IN (
      SELECT id
      FROM sessions
      WHERE id = ANY($1)
      FOR NO KEY UPDATE SKIP LOCKED
    )
";

const LOOKUP: u8 = 0;
const WRONG_PASSWORD: u8 = 0;

pub struct AccountLimits {
    lookups: UseCounter,
    wrong_passwords: UseCounter,
    pub picture_uploads: MutationLimiter,
}

impl AccountLimits {
    pub fn new() -> Self {
        Self {
            lookups: UseCounter::small(LOOKUP_WINDOW),
            wrong_passwords: UseCounter::small(WRONG_PASSWORD_WINDOW),
            picture_uploads: MutationLimiter::new(PICTURE_UPLOADS, PICTURE_UPLOADS_PER_USER),
        }
    }

    /// Counts one lookup of another account. The error says how long to wait.
    pub fn look_up(&self, user_id: &str) -> Result<(), Duration> {
        let uses = self.lookups.count(LOOKUP, user_id.as_bytes());
        if uses.count > LOOKUPS_PER_USER {
            return Err(uses.window_left);
        }
        Ok(())
    }

    /// Counts a wrong password in this session. True for the last one it gets.
    pub fn wrong_password(&self, session_id: &str) -> bool {
        self.wrong_passwords
            .count(WRONG_PASSWORD, session_id.as_bytes())
            .count
            >= WRONG_PASSWORDS_PER_SESSION
    }

    pub fn right_password(&self, session_id: &str) {
        self.wrong_passwords
            .forget(WRONG_PASSWORD, session_id.as_bytes());
    }
}

/// Collects which sessions are in use and writes that down apart from the
/// requests. Only sessions whose stored time is over an hour old get here, so
/// each is written about once an hour however many requests it sends.
#[derive(Clone, Default)]
pub struct SessionUse {
    waiting: Arc<Mutex<HashSet<String>>>,
}

impl SessionUse {
    pub fn note(&self, database: &Database, session_id: &str) {
        let mut waiting = lock(&self.waiting);
        let first = waiting.is_empty();
        waiting.insert(session_id.to_owned());
        drop(waiting);
        if !first {
            return;
        }
        let waiting = Arc::clone(&self.waiting);
        let database = database.clone();
        tokio::spawn(async move {
            tokio::time::sleep(SESSION_USE_DELAY).await;
            let sessions: Vec<String> = std::mem::take(&mut *lock(&waiting)).into_iter().collect();
            // If this fails, the next request of each session notes it again.
            if let Err(error) = database
                .execute(STORE_SESSION_USE_QUERY, &[&sessions])
                .await
            {
                tracing::warn!(%error, "the last use of sessions was not stored");
            }
        });
    }
}

fn lock(waiting: &Mutex<HashSet<String>>) -> MutexGuard<'_, HashSet<String>> {
    waiting
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod tests {
    use super::{AccountLimits, LOOKUP_WINDOW, LOOKUPS_PER_USER, WRONG_PASSWORDS_PER_SESSION};

    #[test]
    fn looking_people_up_has_a_budget_for_each_user() {
        let limits = AccountLimits::new();
        for _ in 0..LOOKUPS_PER_USER {
            assert!(limits.look_up("user-1").is_ok());
        }
        let wait = limits.look_up("user-1").unwrap_err();
        assert!(!wait.is_zero() && wait <= LOOKUP_WINDOW);
        assert!(limits.look_up("user-2").is_ok());
    }

    #[test]
    fn only_wrong_passwords_in_a_row_use_up_a_session() {
        let limits = AccountLimits::new();
        for _ in 1..WRONG_PASSWORDS_PER_SESSION {
            assert!(!limits.wrong_password("session-1"));
        }
        limits.right_password("session-1");
        for _ in 1..WRONG_PASSWORDS_PER_SESSION {
            assert!(!limits.wrong_password("session-1"));
        }
        assert!(!limits.wrong_password("session-2"));
        assert!(limits.wrong_password("session-1"));
    }

    #[test]
    fn one_user_cannot_hold_every_picture_upload() {
        let limits = AccountLimits::new();
        let _first = limits.picture_uploads.try_acquire("user-1").unwrap();
        let second = limits.picture_uploads.try_acquire("user-1").unwrap();
        assert!(limits.picture_uploads.try_acquire("user-1").is_err());
        assert!(limits.picture_uploads.try_acquire("user-2").is_ok());
        drop(second);
        assert!(limits.picture_uploads.try_acquire("user-1").is_ok());
    }
}
