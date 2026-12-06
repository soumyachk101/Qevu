//! [INPUT]: Public storage operations, synthetic chats and isolated app-data directories.
//! [OUTPUT]: Fixtures for schema compatibility, ownership, paging, inference history, privacy and deletion.
//! [POS]: These integration tests exercise the same store interface as the native host.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use qevu_storage::*;
use rusqlite::{params, Connection};
use std::{env, fs, process::Command};
use tempfile::tempdir;

#[test]
fn history_pages_include_partial_runs_and_inference_selects_recent_complete_pairs() {
    let mut store = Store::temporary().unwrap();
    let id = store.create_conversation("history").unwrap();
    for turn in 0..MAX_PAGE {
        let prompt = format!("question {turn}");
        let run = store.start_run(id, &prompt, "fixture").unwrap();
        let outcome = if turn == MAX_PAGE - 2 {
            Outcome::Cancelled
        } else {
            Outcome::Completed
        };
        store
            .finish_run(run.id, 0, &format!("answer {turn}"), outcome, None)
            .unwrap();
    }
    let active = store.start_run(id, "pending", "fixture").unwrap();
    store.append_partial(active.id, 0, "partial").unwrap();
    let mut cursor = 0;
    for size in [MAX_PAGE, MAX_PAGE, 2, 0] {
        let page = store.history(id, cursor, MAX_PAGE).unwrap();
        assert_eq!(page.len(), size as usize);
        for message in page {
            cursor += 1;
            assert_eq!(message.ordinal, cursor);
            if cursor % 2 == 1 {
                assert!(message.run.is_none());
            }
            if cursor == i64::from(2 * MAX_PAGE + 2) {
                assert_eq!(message.run, Some((active.id, RunState::Running)));
                assert_eq!(message.content, "partial");
            }
        }
    }
    assert!(matches!(store.history(id, -1, 1), Err(Error::InvalidInput)));
    let recent = store.recent_turns(id, 2).unwrap();
    assert_eq!(recent.omitted, MAX_PAGE as usize - 1);
    let expected: Vec<_> = [MAX_PAGE - 3, MAX_PAGE - 1]
        .into_iter()
        .map(|n| (format!("question {n}"), format!("answer {n}")))
        .collect();
    assert_eq!(recent.pairs, expected);
    for limit in [0, MAX_PAGE + 1] {
        assert!(matches!(
            store.recent_turns(id, limit),
            Err(Error::InvalidInput)
        ));
    }
}

#[test]
fn durable_and_temporary_stores_reject_each_others_ids() {
    let dir = tempdir().unwrap();
    let mut durable = Store::open(&dir.path().join("chat.sqlite")).unwrap();
    let mut temporary = Store::temporary().unwrap();
    let saved = durable.create_conversation("saved").unwrap();
    let private = temporary.create_conversation("private").unwrap();
    for (store, own, foreign) in [
        (&mut durable, saved, private),
        (&mut temporary, private, saved),
    ] {
        assert_eq!(store.require_conversation(foreign), Err(Error::NotFound));
        assert!(matches!(
            store.recent_turns(foreign, 1),
            Err(Error::NotFound)
        ));
        assert!(matches!(
            store.start_run(foreign, "question", "fixture"),
            Err(Error::NotFound)
        ));
        let list = store.conversations(None, MAX_PAGE).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, own);
        assert!(store.recent_turns(own, 1).unwrap().pairs.is_empty());
    }
    let run = temporary.start_run(private, "question", "fixture").unwrap();
    assert_eq!(durable.append_partial(run.id, 0, "x"), Err(Error::NotFound));
    assert_eq!(
        durable.finish_run(run.id, 0, "", Outcome::Completed, None),
        Err(Error::NotFound)
    );
}

#[test]
fn live_owner_retains_run_and_restart_preserves_terminal_states() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("chat.sqlite");
    let mut store = Store::open(&path).unwrap();
    let id = store.create_conversation("title").unwrap();
    let run = store.start_run(id, "question", "fixture").unwrap();
    assert!(matches!(Store::open(&path), Err(Error::Busy)));
    assert!(matches!(
        store.start_run(id, "again", "fixture"),
        Err(Error::ActiveRun)
    ));
    let offset = store.append_partial(run.id, 0, "é").unwrap();
    assert_eq!(offset, 2);
    assert_eq!(
        store.append_partial(run.id, 1, "x"),
        Err(Error::StaleOffset)
    );
    assert_eq!(
        store.finish_run(run.id, 0, "", Outcome::Completed, None),
        Err(Error::StaleOffset)
    );
    store
        .finish_run(run.id, offset, "!", Outcome::Cancelled, None)
        .unwrap();
    assert_eq!(
        store.append_partial(run.id, offset, "x"),
        Err(Error::TerminalRun)
    );
    assert_eq!(
        store.finish_run(run.id, offset, "", Outcome::Completed, None),
        Err(Error::TerminalRun)
    );
    let second = store.start_run(id, "next", "fixture").unwrap();
    store
        .finish_run(second.id, 0, "", Outcome::Failed(Failure::Runtime), None)
        .unwrap();
    drop(store);
    let store = Store::open(&path).unwrap();
    let history = store.history(id, 0, 4).unwrap();
    assert_eq!(history.len(), 4);
    assert_eq!(history[1].parent_id, Some(run.user_message_id));
    assert_eq!(history[2].parent_id, Some(run.assistant_message_id));
    assert_eq!(history[1].content, "é!");
    assert_eq!(history[1].run, Some((run.id, RunState::Cancelled)));
    assert_eq!(history[3].run, Some((second.id, RunState::Failed)));
    assert_eq!(store.history(id, 2, 1).unwrap()[0].ordinal, 3);
}

#[test]
fn bounds_and_search_are_scoped_to_distinct_conversations() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("chat.sqlite");
    let mut store = Store::open(&path).unwrap();
    let a = store.create_conversation("a").unwrap();
    let b = store.create_conversation("needle").unwrap();
    let run = store.start_run(a, "needle", "fixture").unwrap();
    store
        .finish_run(run.id, 0, "needle", Outcome::Completed, None)
        .unwrap();
    let page = store.search("needle", None, 1).unwrap();
    let next = store
        .search("needle", Some((page[0].updated_at, page[0].id)), 1)
        .unwrap();
    assert_ne!(page[0].id, next[0].id);
    assert!(store
        .search("needle", Some((next[0].updated_at, next[0].id)), 1)
        .unwrap()
        .is_empty());
    assert!(store
        .search("needle OR missing", None, 8)
        .unwrap()
        .is_empty());
    assert!(store.search("\"quoted\"", None, 8).unwrap().is_empty());
    let page = store.conversations(None, 1).unwrap();
    let next = store
        .conversations(Some((page[0].updated_at, page[0].id)), 1)
        .unwrap();
    assert_ne!(page[0].id, next[0].id);
    assert!(matches!(
        store.history(b, 0, MAX_PAGE + 1),
        Err(Error::InvalidInput)
    ));
    assert!(matches!(
        store.conversations(None, 0),
        Err(Error::InvalidInput)
    ));
    assert!(matches!(
        store.search(" ", None, 1),
        Err(Error::InvalidInput)
    ));
    let oversized = "x".repeat(MAX_MESSAGE_BYTES + 1);
    assert!(matches!(
        store.start_run(b, &oversized, "fixture"),
        Err(Error::InvalidInput)
    ));
    assert!(store.history(b, 0, 1).unwrap().is_empty());
    assert!(matches!(
        store.start_run(Uuid::new_v4(), "question", "fixture"),
        Err(Error::NotFound)
    ));
}

#[test]
fn deletion_removes_descendants_provenance_and_search_terms() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("chat.sqlite");
    let mut store = Store::open(&path).unwrap();
    let id = store.create_conversation("obsolete").unwrap();
    let keep = store.create_conversation("keep").unwrap();
    let run = store.start_run(id, "buried", "fixture").unwrap();
    store.append_partial(run.id, 0, "forgotten").unwrap();
    drop(store);
    let db = Connection::open(&path).unwrap();
    let mode: String = db
        .query_row("PRAGMA journal_mode", [], |r| r.get(0))
        .unwrap();
    assert_eq!(mode, "wal");
    db.execute(
        "INSERT INTO sources VALUES(?1,?2,'source','page 1')",
        params![Uuid::new_v4(), run.assistant_message_id],
    )
    .unwrap();
    db.execute(
        "INSERT INTO attachments VALUES(?1,?2,'fixture','text/plain','hash')",
        params![Uuid::new_v4(), run.user_message_id],
    )
    .unwrap();
    drop(db);
    let mut store = Store::open(&path).unwrap();
    store.delete_conversation(id).unwrap();
    assert_eq!(store.delete_conversation(id), Err(Error::NotFound));
    assert_eq!(store.append_partial(run.id, 9, "!"), Err(Error::NotFound));
    assert!(store.history(id, 0, 4).unwrap().is_empty());
    assert_eq!(store.conversations(None, 8).unwrap()[0].id, keep);
    for term in ["obsolete", "buried", "forgotten"] {
        assert!(store.search(term, None, 1).unwrap().is_empty());
    }
    drop(store);
    let db = Connection::open(path).unwrap();
    for table in ["messages", "runs", "sources", "attachments"] {
        let count: u32 = db
            .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0);
    }
    let branches: u32 = db
        .query_row("SELECT count(*) FROM branches", [], |r| r.get(0))
        .unwrap();
    assert_eq!(branches, 1);
    db.execute_batch(
        "INSERT INTO title_search(title_search,rank) VALUES('integrity-check',1);
         INSERT INTO message_search(message_search,rank) VALUES('integrity-check',1);",
    )
    .unwrap();
}

#[test]
fn future_and_unversioned_foreign_databases_remain_byte_identical() {
    for version in [0, 3, 4] {
        let dir = tempdir().unwrap();
        let path = dir.path().join("fixture.sqlite");
        let db = Connection::open(&path).unwrap();
        db.execute_batch("CREATE TABLE fixture(value); INSERT INTO fixture VALUES(4);")
            .unwrap();
        db.pragma_update(None, "user_version", version).unwrap();
        drop(db);
        let before = fs::read(&path).unwrap();
        assert!(matches!(Store::open(&path), Err(Error::UnsupportedSchema)));
        assert_eq!(before, fs::read(path).unwrap());
    }
}

#[test]
fn failed_migration_rolls_back_fts_creation_without_losing_data() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("old.sqlite");
    let db = Connection::open(&path).unwrap();
    db.execute_batch(include_str!("../migrations/001-conversations.sql"))
        .unwrap();
    db.execute_batch(
        "INSERT INTO settings VALUES('fixture','retained'); CREATE TABLE message_search(conflict);",
    )
    .unwrap();
    drop(db);
    assert!(matches!(Store::open(&path), Err(Error::Storage)));
    let db = Connection::open(path).unwrap();
    let (version, value, titles): (i64, String, i64) = db.query_row(
        "SELECT user_version,value,(SELECT count(*) FROM sqlite_schema WHERE name='title_search')
         FROM pragma_user_version, settings",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    ).unwrap();
    assert_eq!((version, value.as_str(), titles), (1, "retained", 0));
}

const PRIVATE: &str = "qevu-temp-fixture-canary";

#[test]
fn temporary_child() {
    if env::var_os("QEVU_PRIVATE_FIXTURE").is_none() {
        return;
    }
    let mut store = Store::temporary().unwrap();
    let id = store.create_conversation(PRIVATE).unwrap();
    let run = store.start_run(id, PRIVATE, "fixture").unwrap();
    store
        .finish_run(run.id, 0, PRIVATE, Outcome::Completed, None)
        .unwrap();
    assert_eq!(store.search(PRIVATE, None, 1).unwrap()[0].id, id);
    let other = Store::temporary().unwrap();
    assert!(other.history(id, 0, 8).unwrap().is_empty());
    let err = store.append_partial(run.id, 0, PRIVATE).unwrap_err();
    assert!(!format!("{err:?} {err}").contains(PRIVATE));
    assert_eq!(fs::read_dir(".").unwrap().count(), 0);
}

#[test]
fn temporary_store_leaves_no_files_or_content_in_process_output() {
    let dir = tempdir().unwrap();
    let output = Command::new(env::current_exe().unwrap())
        .args(["--exact", "temporary_child", "--nocapture"])
        .current_dir(dir.path())
        .env("QEVU_PRIVATE_FIXTURE", "1")
        .env("SQLITE_TMPDIR", dir.path())
        .env("TMPDIR", dir.path())
        .env("TMP", dir.path())
        .env("TEMP", dir.path())
        .output()
        .unwrap();
    assert!(output.status.success());
    assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
    for bytes in [&output.stdout, &output.stderr] {
        assert!(!String::from_utf8_lossy(bytes).contains(PRIVATE));
    }
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
}

#[test]
fn failed_start_and_finalization_roll_back_messages_and_index() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("fixture.sqlite");
    let mut store = Store::open(&path).unwrap();
    let id = store.create_conversation("fixture").unwrap();
    drop(store);
    let db = Connection::open(&path).unwrap();
    db.execute_batch(
        "CREATE TRIGGER reject_start BEFORE INSERT ON runs WHEN new.model_id='reject'
         BEGIN SELECT raise(ABORT,'private fixture detail'); END;
         CREATE TRIGGER reject_finish BEFORE UPDATE OF state ON runs WHEN new.state='completed'
         BEGIN SELECT raise(ABORT,'private fixture detail'); END;",
    )
    .unwrap();
    drop(db);
    let mut store = Store::open(&path).unwrap();
    assert!(matches!(
        store.start_run(id, "rolledback", "reject"),
        Err(Error::Storage)
    ));
    assert!(store.history(id, 0, 4).unwrap().is_empty());
    assert!(store.search("rolledback", None, 1).unwrap().is_empty());
    let run = store.start_run(id, "question", "fixture").unwrap();
    assert_eq!(
        store.finish_run(run.id, 0, "rolledback", Outcome::Completed, None),
        Err(Error::Storage)
    );
    let history = store.history(id, 0, 4).unwrap();
    assert_eq!(history[1].content, "");
    assert_eq!(history[1].run, Some((run.id, RunState::Running)));
    assert!(store.search("rolledback", None, 1).unwrap().is_empty());
    store
        .finish_run(run.id, 0, "", Outcome::Cancelled, None)
        .unwrap();
}

#[test]
fn future_schema_in_wal_is_rejected_without_checkpointing() {
    use rusqlite::config::DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE;
    let dir = tempdir().unwrap();
    let path = dir.path().join("future.sqlite");
    let wal = dir.path().join("future.sqlite-wal");
    let db = Connection::open(&path).unwrap();
    db.set_db_config(SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)
        .unwrap();
    db.execute_batch(
        "PRAGMA journal_mode=WAL; CREATE TABLE fixture(value);
         INSERT INTO fixture VALUES(4); PRAGMA user_version=99;",
    )
    .unwrap();
    drop(db);
    let original_db = fs::read(&path).unwrap();
    let original_wal = fs::read(&wal).unwrap();
    assert!(matches!(Store::open(&path), Err(Error::UnsupportedSchema)));
    assert_eq!(original_db, fs::read(path).unwrap());
    assert_eq!(original_wal, fs::read(wal).unwrap());
}

#[test]
fn open_rejects_traversal_symlinks_sidecars_and_hardlinks() {
    let dir = tempdir().unwrap();
    let root = dir.path();

    assert!(matches!(
        Store::open(std::path::Path::new("relative.sqlite")),
        Err(Error::InvalidInput)
    ));
    assert!(matches!(
        Store::open(&root.join("sub/../chat.sqlite")),
        Err(Error::InvalidInput)
    ));

    let real_target = root.join("real.sqlite");
    fs::write(&real_target, b"").unwrap();
    let hardlink_db = root.join("hardlink.sqlite");
    fs::hard_link(&real_target, &hardlink_db).unwrap();
    assert!(matches!(
        Store::open(&hardlink_db),
        Err(Error::InvalidInput)
    ));

    #[cfg(unix)]
    {
        let sym_db = root.join("sym.sqlite");
        std::os::unix::fs::symlink(&real_target, &sym_db).unwrap();
        assert!(matches!(Store::open(&sym_db), Err(Error::InvalidInput)));

        let real_dir = root.join("real_dir");
        fs::create_dir(&real_dir).unwrap();
        let sym_dir = root.join("sym_dir");
        std::os::unix::fs::symlink(&real_dir, &sym_dir).unwrap();
        assert!(matches!(
            Store::open(&sym_dir.join("chat.sqlite")),
            Err(Error::InvalidInput)
        ));

        for suffix in ["-wal", "-shm"] {
            let db_path = root.join(format!("sidecar_{suffix}.sqlite"));
            let outside = root.join(format!("outside_{suffix}"));
            fs::write(&outside, b"canary").unwrap();
            let sidecar = std::path::PathBuf::from(format!("{}{suffix}", db_path.display()));
            std::os::unix::fs::symlink(&outside, &sidecar).unwrap();
            assert!(matches!(Store::open(&db_path), Err(Error::InvalidInput)));
            assert_eq!(fs::read(&outside).unwrap(), b"canary");
        }
    }
}

#[test]
fn deletion_enables_secure_delete_and_zeroes_deleted_content() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("secure_delete.sqlite");
    let canary = "QEVU_DELETE_CANARY_847291_SECRET";
    let mut store = Store::open(&path).unwrap();
    let id = store.create_conversation(canary).unwrap();
    let run = store.start_run(id, canary, "fixture").unwrap();
    store
        .finish_run(run.id, 0, canary, Outcome::Completed, None)
        .unwrap();
    drop(store);

    // Reopen and delete in a fresh session so pre-existing pages are overwritten on delete.
    let mut store = Store::open(&path).unwrap();
    store.delete_conversation(id).unwrap();
    drop(store);

    let db = Connection::open(&path).unwrap();
    db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
        .unwrap();
    drop(db);

    let raw_db = fs::read(&path).unwrap();
    assert!(
        !raw_db.windows(canary.len()).any(|w| w == canary.as_bytes()),
        "deleted conversation canary remained in SQLite database pages"
    );
    let wal = dir.path().join("secure_delete.sqlite-wal");
    if wal.exists() {
        assert_eq!(fs::read(wal).unwrap().len(), 0);
    }
}
