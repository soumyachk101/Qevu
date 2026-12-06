//! [INPUT]: Synthetic stores and the current unit-test executable.
//! [OUTPUT]: Process-abort fixtures for uncommitted run writes and migration DDL.
//! [POS]: Private connection access lets the fixture abort inside a real SQLite transaction.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::*;
use std::{env, io::Write, path::PathBuf, process::Command};
use tempfile::tempdir;

const MODE: &str = "QEVU_STORAGE_ABORT_FIXTURE";

#[test]
fn aborting_child() {
    let Ok(mode) = env::var(MODE) else { return };
    let path = PathBuf::from(env::var_os("QEVU_FIXTURE_DB").unwrap());
    if mode == "migration" {
        let mut db = Connection::open(path).unwrap();
        let tx = db.transaction().unwrap();
        tx.execute_batch(SEARCH).unwrap();
        abort_with_transaction_open();
    } else {
        let mut store = Store::open(&path).unwrap();
        let id = store.create_conversation("fixture").unwrap();
        let first = store.start_run(id, "first", "fixture").unwrap();
        store
            .finish_run(first.id, 0, "complete", Outcome::Completed, None)
            .unwrap();
        let next = store.start_run(id, "second", "fixture").unwrap();
        store.append_partial(next.id, 0, "committed").unwrap();
        let tx = store.db.transaction().unwrap();
        tx.execute(
            "UPDATE messages SET content='uncommitted' WHERE id=?1",
            [next.assistant_message_id],
        )
        .unwrap();
        tx.execute(
            "UPDATE runs SET state='completed',finished_at=started_at WHERE id=?1",
            [next.id],
        )
        .unwrap();
        abort_with_transaction_open();
    }
}

fn abort_with_transaction_open() -> ! {
    let mut stdout = std::io::stdout().lock();
    stdout.write_all(b"fixture-transaction-open\n").unwrap();
    stdout.flush().unwrap();
    std::process::abort();
}

fn crash(mode: &str, path: &std::path::Path) {
    let output = Command::new(env::current_exe().unwrap())
        .args(["--exact", "crash_fixture::aborting_child", "--nocapture"])
        .current_dir(path.parent().unwrap())
        .env(MODE, mode)
        .env("QEVU_FIXTURE_DB", path)
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stdout).contains("fixture-transaction-open"));
}

#[test]
fn crash_discards_inflight_finalization_and_recovers_committed_partial() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("chat.sqlite");
    crash("run", &path);
    let store = Store::open(&path).unwrap();
    let id = store.conversations(None, 1).unwrap()[0].id;
    let history = store.history(id, 0, 8).unwrap();
    assert_eq!(history.len(), 4);
    assert_eq!(history[1].content, "complete");
    assert_eq!(history[1].run.unwrap().1, RunState::Completed);
    assert_eq!(history[3].content, "committed");
    assert_eq!(history[3].run.unwrap().1, RunState::Interrupted);
    drop(store);
    assert_eq!(
        Store::open(&path).unwrap().history(id, 0, 8).unwrap().len(),
        4
    );
}

#[test]
fn crash_during_migration_leaves_original_schema_and_data() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("old.sqlite");
    let db = Connection::open(&path).unwrap();
    db.execute_batch(BASE).unwrap();
    let id = Uuid::new_v4();
    db.execute(
        "INSERT INTO conversations(id,title,created_at,updated_at) VALUES(?1,'existing',1,1)",
        [id],
    )
    .unwrap();
    db.execute(
        "INSERT INTO branches(id,conversation_id) VALUES(?1,?1)",
        [id],
    )
    .unwrap();
    drop(db);
    crash("migration", &path);
    let db = Connection::open(&path).unwrap();
    let version: i64 = db
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, 1);
    let index_exists: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='title_search')",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(!index_exists);
    drop(db);
    let store = Store::open(&path).unwrap();
    assert_eq!(store.search("existing", None, 1).unwrap()[0].id, id);
}
