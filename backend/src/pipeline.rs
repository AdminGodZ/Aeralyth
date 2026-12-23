//! Statements sent to PostgreSQL together instead of one round trip at a time.
//!
//! A mutation is a handful of short statements that mostly do not need each
//! other's results, so waiting for every answer before sending the next one
//! costs far more than running them. PostgreSQL executes the statements of a
//! pipeline strictly in order on one connection, exactly as if each had been
//! awaited: a statement behind a lock still waits for it and, under READ
//! COMMITTED, still takes its snapshot after it.
//!
//! Use this inside a transaction, or for reads. When a statement fails, the
//! ones behind it have been sent already; in a transaction PostgreSQL refuses
//! them and the rollback discards everything, and the caller sees the first
//! failure. Check results in statement order to report the same error that
//! one-at-a-time execution would.

use std::future::poll_fn;
use std::pin::Pin;
use std::task::Poll;

use deadpool_postgres::GenericClient;
use futures_util::TryStreamExt;
use futures_util::future::{MaybeDone, maybe_done, try_join_all};
use tokio_postgres::types::ToSql;
use tokio_postgres::{Error, Row};

/// One statement and the parameters it owns or borrows.
pub struct Statement<'a> {
    sql: &'a str,
    parameters: Vec<Box<dyn ToSql + Sync + Send + 'a>>,
}

pub fn statement(sql: &str) -> Statement<'_> {
    Statement {
        sql,
        parameters: Vec::new(),
    }
}

impl<'a> Statement<'a> {
    /// Binds the next parameter, `$1` first.
    pub fn bind(mut self, value: impl ToSql + Sync + Send + 'a) -> Self {
        self.parameters.push(Box::new(value));
        self
    }
}

#[derive(Debug)]
pub struct Outcome {
    pub rows: Vec<Row>,
    pub affected: u64,
}

impl Outcome {
    pub fn first(&self) -> Option<&Row> {
        self.rows.first()
    }
}

/// Runs a fixed set of statements; destructure the outcomes by position.
pub async fn pipeline<Client, const COUNT: usize>(
    client: &Client,
    statements: [Statement<'_>; COUNT],
) -> Result<[Outcome; COUNT], Error>
where
    Client: GenericClient,
{
    let outcomes = pipeline_all(client, &statements).await?;
    Ok(outcomes
        .try_into()
        .unwrap_or_else(|_| unreachable!("a pipeline answers every statement")))
}

/// Runs statements collected at run time, with one outcome each, in order.
pub async fn pipeline_all<Client>(
    client: &Client,
    statements: &[Statement<'_>],
) -> Result<Vec<Outcome>, Error>
where
    Client: GenericClient,
{
    // Every statement is prepared before the first one is sent. Preparing on
    // demand would let a cached statement overtake an uncached one.
    let prepared = try_join_all(
        statements
            .iter()
            .map(|statement| crate::db::prepare_recorded(client, statement.sql)),
    )
    .await?;
    in_order(
        statements
            .iter()
            .zip(&prepared)
            .map(|(statement, prepared)| run(client, prepared, &statement.parameters)),
    )
    .await
}

async fn run<Client>(
    client: &Client,
    statement: &tokio_postgres::Statement,
    parameters: &[Box<dyn ToSql + Sync + Send + '_>],
) -> Result<Outcome, Error>
where
    Client: GenericClient,
{
    let stream = client
        .query_raw(
            statement,
            parameters
                .iter()
                .map(|parameter| parameter.as_ref() as &(dyn ToSql + Sync)),
        )
        .await?;
    futures_util::pin_mut!(stream);
    let mut rows = Vec::new();
    while let Some(row) = stream.try_next().await? {
        rows.push(row);
    }
    Ok(Outcome {
        rows,
        affected: stream.rows_affected().unwrap_or_default(),
    })
}

/// Drives every operation at once. The first poll sends an operation's
/// statement, so polling them in order is what puts them on the wire in order.
async fn in_order<T, E, Operation>(operations: impl Iterator<Item = Operation>) -> Result<Vec<T>, E>
where
    Operation: Future<Output = Result<T, E>>,
{
    let mut operations: Vec<Pin<Box<MaybeDone<Operation>>>> = operations
        .map(|operation| Box::pin(maybe_done(operation)))
        .collect();
    poll_fn(|context| {
        let mut waiting = false;
        for operation in &mut operations {
            waiting |= operation.as_mut().poll(context).is_pending();
        }
        if waiting {
            Poll::Pending
        } else {
            Poll::Ready(())
        }
    })
    .await;
    operations
        .into_iter()
        .filter_map(|mut operation| operation.as_mut().take_output())
        .collect()
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;

    /// Notes when it is first polled, then answers after `delay` more polls.
    async fn operation(
        name: &'static str,
        delay: usize,
        answer: Result<&'static str, &'static str>,
        sent: &RefCell<Vec<&'static str>>,
    ) -> Result<&'static str, &'static str> {
        sent.borrow_mut().push(name);
        for _ in 0..delay {
            tokio::task::yield_now().await;
        }
        answer
    }

    #[actix_web::test]
    async fn operations_are_sent_in_order_and_answered_by_position() {
        let sent = RefCell::new(Vec::new());
        let outcomes = in_order(
            [("lock", 5), ("read", 0), ("write", 2)]
                .into_iter()
                .map(|(name, delay)| operation(name, delay, Ok(name), &sent)),
        )
        .await;
        assert_eq!(*sent.borrow(), ["lock", "read", "write"]);
        assert_eq!(outcomes, Ok(vec!["lock", "read", "write"]));
    }

    #[actix_web::test]
    async fn the_first_failure_in_statement_order_wins() {
        let sent = RefCell::new(Vec::new());
        // PostgreSQL refuses what follows a failed statement, so later
        // operations fail too, and may be polled to completion sooner.
        let outcomes = in_order(
            [
                ("first", 1, Ok("first")),
                ("second", 4, Err("unique violation")),
                ("third", 0, Err("transaction is aborted")),
            ]
            .into_iter()
            .map(|(name, delay, answer)| operation(name, delay, answer, &sent)),
        )
        .await;
        assert_eq!(outcomes, Err("unique violation"));
        assert_eq!(*sent.borrow(), ["first", "second", "third"]);
    }

    #[actix_web::test]
    async fn an_empty_pipeline_answers_immediately() {
        let sent = RefCell::new(Vec::new());
        let none: [(&'static str, usize); 0] = [];
        let outcomes = in_order(
            none.into_iter()
                .map(|(name, delay)| operation(name, delay, Ok(name), &sent)),
        )
        .await;
        assert_eq!(outcomes, Ok(Vec::new()));
    }
}

#[cfg(test)]
mod database_tests {
    use super::*;

    #[actix_web::test]
    #[ignore = "requires an initialized PostgreSQL test database"]
    async fn a_statement_behind_a_lock_sees_what_the_previous_holder_committed() {
        if std::env::var("AERALYTH_DATABASE_INTEGRATION_TESTS").as_deref() != Ok("1") {
            return;
        }
        let state = crate::state::database_test_state(3).await;
        let table = format!("pipeline_test_{}", std::process::id());
        let create = format!("CREATE TABLE {table} (value bigint PRIMARY KEY)");
        state.db.execute(create.as_str(), &[]).await.unwrap();
        let insert = format!("INSERT INTO {table} VALUES ($1)");
        let count = format!("SELECT count(*) FROM {table}");
        let lock = "SELECT pg_advisory_xact_lock($1)";
        let key = i64::from(std::process::id());

        let mut holder = state.db.get().await.unwrap();
        let holding = holder.transaction().await.unwrap();
        pipeline(
            &holding,
            [
                statement(lock).bind(key),
                statement(&insert).bind(1_i64),
                statement(&insert).bind(2_i64),
            ],
        )
        .await
        .unwrap();

        let mut waiter = state.db.get().await.unwrap();
        let waiting = waiter.transaction().await.unwrap();
        let waiting_statements = async {
            let [_, seen, written, after] = pipeline(
                &waiting,
                [
                    statement(lock).bind(key),
                    statement(&count),
                    statement(&insert).bind(3_i64),
                    statement(&count),
                ],
            )
            .await
            .unwrap();
            (
                seen.first().unwrap().get::<_, i64>(0),
                written.affected,
                after.first().unwrap().get::<_, i64>(0),
            )
        };
        let release = async {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            holding.commit().await.unwrap();
        };
        let (seen, ()) = futures_util::future::join(waiting_statements, release).await;
        assert_eq!(seen, (2, 1, 3));

        // A failing statement reports itself, not the refusals behind it, and
        // the transaction takes everything with it.
        let failure = pipeline(
            &waiting,
            [
                statement(&insert).bind(4_i64),
                statement(&insert).bind(4_i64),
                statement(&count),
            ],
        )
        .await
        .unwrap_err();
        assert_eq!(
            failure.code(),
            Some(&tokio_postgres::error::SqlState::UNIQUE_VIOLATION)
        );
        waiting.rollback().await.unwrap();
        let rows: i64 = state
            .db
            .query_one(count.as_str(), &[])
            .await
            .unwrap()
            .get(0);
        assert_eq!(rows, 2);
        let drop = format!("DROP TABLE {table}");
        state.db.execute(drop.as_str(), &[]).await.unwrap();
    }
}
