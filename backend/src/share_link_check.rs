//! Tells share links that exist from made-up ones before a visitor gets one of
//! the few places for opening them.
//!
//! Anyone can ask for any number of links that do not exist. So these requests
//! wait for the answer to one small query, which covers all that arrived while
//! the last one ran, and take no place from the visitors of real links.

use std::collections::HashSet;
use std::time::Duration;

use tokio::sync::{mpsc, oneshot};

use crate::auth::sha256_hex;
use crate::db::Database;
use crate::passwords::UseCounter;
use crate::state::LoadShedError;

/// How long a link counts as existing before it is looked up again.
const KNOWN_FOR: Duration = Duration::from_secs(600);
const LINKS_PER_QUERY: usize = 512;
const QUERY_LIMIT: Duration = Duration::from_secs(3);
const ANSWER_WAIT: Duration = Duration::from_secs(5);

/// Finds links that have ended as well. Visitors of those learn why.
const EXISTING_LINKS_QUERY: &str = "
    SELECT id AS name, link_access_hash AS access_hash
    FROM vault_shares
    WHERE id = ANY($1::text[]) AND kind = 'link'
    UNION ALL
    SELECT token_hash, NULL::bytea
    FROM share_links
    WHERE token_hash = ANY($1::text[])
";

/// What a visitor has to know to open a link.
#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub struct LinkName {
    name: String,
    access_hash: Option<Vec<u8>>,
}

impl LinkName {
    pub fn new(share_id: &str, access_hash: &[u8; 32]) -> Self {
        Self {
            name: share_id.to_owned(),
            access_hash: Some(access_hash.to_vec()),
        }
    }

    /// A link from before the vault was encrypted.
    pub fn older(token: &str) -> Self {
        Self {
            name: sha256_hex(token),
            access_hash: None,
        }
    }

    fn key(&self) -> Vec<u8> {
        [
            self.access_hash.as_deref().unwrap_or_default(),
            self.name.as_bytes(),
        ]
        .concat()
    }
}

struct Question {
    link: LinkName,
    answer: oneshot::Sender<bool>,
}

pub struct ShareLinkCheck {
    known: UseCounter,
    questions: mpsc::Sender<Question>,
}

impl ShareLinkCheck {
    /// Starts the task that asks the database. It ends with this value.
    pub fn start(db: Database) -> Self {
        let (questions, asked) = mpsc::channel(2 * LINKS_PER_QUERY);
        tokio::spawn(answer_questions(db, asked));
        Self {
            known: UseCounter::small(KNOWN_FOR),
            questions,
        }
    }

    pub async fn exists(&self, link: LinkName) -> Result<bool, LoadShedError> {
        let key = link.key();
        if self.known.is_known(0, &key) {
            return Ok(true);
        }
        crate::db::release_request_connection().await;
        let ask = async {
            let (answer, exists) = oneshot::channel();
            self.questions.send(Question { link, answer }).await.ok()?;
            exists.await.ok()
        };
        let exists = tokio::time::timeout(ANSWER_WAIT, ask)
            .await
            .ok()
            .flatten()
            .ok_or_else(|| {
                LoadShedError::service_unavailable("too many share links are being opened")
            })?;
        if exists {
            self.known.count(0, &key);
        }
        Ok(exists)
    }
}

async fn answer_questions(db: Database, mut asked: mpsc::Receiver<Question>) {
    let mut questions = Vec::with_capacity(LINKS_PER_QUERY);
    while asked.recv_many(&mut questions, LINKS_PER_QUERY).await > 0 {
        questions.retain(|question| !question.answer.is_closed());
        match existing_links(&db, &questions).await {
            Ok(existing) => {
                for Question { link, answer } in questions.drain(..) {
                    // Nobody waits any more if this fails.
                    let _ = answer.send(existing.contains(&link));
                }
            }
            Err(error) => {
                crate::observability::log_database_failure(&error);
                questions.clear();
            }
        }
    }
}

async fn existing_links(
    db: &Database,
    questions: &[Question],
) -> Result<HashSet<LinkName>, crate::db::DatabaseError> {
    if questions.is_empty() {
        return Ok(HashSet::new());
    }
    let names = questions
        .iter()
        .map(|question| question.link.name.as_str())
        .collect::<Vec<_>>();
    let rows = db
        .query_within(QUERY_LIMIT, EXISTING_LINKS_QUERY, &[&names])
        .await?;
    Ok(rows
        .iter()
        .map(|row| LinkName {
            name: row.get("name"),
            access_hash: row.get("access_hash"),
        })
        .collect())
}
