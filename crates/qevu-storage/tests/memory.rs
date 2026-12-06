//! [INPUT]: Durable and temporary Store instances with memory, FTS5 and compaction helpers.
//! [OUTPUT]: Integration coverage for opt-out zero writes, long history, deletion propagation,
//! contradiction/relevance ranking, scope isolation and hidden-reasoning/credential rejection.
//! [POS]: Exercises LUM-08 storage contracts against real SQLite triggers and FTS5 tables.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use qevu_storage::*;
use rusqlite::{params, Connection};
use std::path::Path;
use tempfile::tempdir;

fn add_completed_turn(store: &mut Store, conv: Uuid, user: &str, assistant: &str) {
    let run = store.start_run(conv, user, "fixture").unwrap();
    store
        .finish_run(run.id, 0, assistant, Outcome::Completed, None)
        .unwrap();
}

fn check_fts_integrity(path: &Path) {
    let db = Connection::open(path).unwrap();
    db.execute_batch("INSERT INTO memory_search(memory_search,rank) VALUES('integrity-check',1);")
        .unwrap();
}

#[test]
fn memory_defaults_off_and_writes_nothing_when_disabled_or_temporary() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("memory-off.sqlite");
    let mut store = Store::open(&path).unwrap();
    assert!(!store.memory_enabled().unwrap());

    let conv = store.create_conversation("Chat").unwrap();
    add_completed_turn(&mut store, conv, "My favorite editor is Vim", "Got it.");

    assert_eq!(
        store.memory_add(conv, 1, "User likes Vim").err(),
        Some(Error::InvalidInput)
    );
    assert_eq!(
        store.summary_save(conv, 1, 2, "Summary").err(),
        Some(Error::InvalidInput)
    );
    assert!(store.memory_list(conv, None, 16).unwrap().is_empty());
    assert!(store
        .memory_candidates(conv, "editor Vim", 8)
        .unwrap()
        .is_empty());
    assert!(store.summary_load(conv).unwrap().is_none());
    drop(store);

    let db = Connection::open(&path).unwrap();
    for table in ["memory_facts", "conversation_summaries", "memory_search"] {
        let count: i64 = db
            .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0, "{table} must remain empty when memory is off");
    }

    // Temporary store cannot enable memory or write facts/summaries.
    let mut temp = Store::temporary().unwrap();
    assert!(!temp.memory_enabled().unwrap());
    assert_eq!(temp.set_memory_enabled(true), Err(Error::InvalidInput));
    let tconv = temp.create_conversation("Private").unwrap();
    add_completed_turn(&mut temp, tconv, "Secret note", "Okay.");
    assert_eq!(
        temp.memory_add(tconv, 1, "Secret note").err(),
        Some(Error::InvalidInput)
    );
    assert_eq!(
        temp.summary_save(tconv, 1, 2, "Summary").err(),
        Some(Error::InvalidInput)
    );
    assert!(temp.memory_list(tconv, None, 16).unwrap().is_empty());
    assert!(temp
        .memory_candidates(tconv, "Secret", 8)
        .unwrap()
        .is_empty());
    assert!(temp.summary_load(tconv).unwrap().is_none());
    temp.memory_clear(Some(tconv)).unwrap();
    temp.memory_clear(None).unwrap();
}

#[test]
fn long_history_compaction_summary_preserves_original_messages() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("long-history.sqlite");
    let mut store = Store::open(&path).unwrap();
    store.set_memory_enabled(true).unwrap();
    let conv = store.create_conversation("Long session").unwrap();

    for i in 1..=40 {
        add_completed_turn(
            &mut store,
            conv,
            &format!("Turn {i} question about topic {i}"),
            &format!("Turn {i} answer about topic {i}"),
        );
    }

    let (turns, next_ordinal) = store.completed_turns(conv).unwrap();
    assert_eq!(turns.len(), 40);
    assert_eq!(next_ordinal, 81);
    assert_eq!(turns[0].user_ordinal, 1);
    assert_eq!(turns[39].assistant_ordinal, 80);

    store
        .summary_save(conv, 1, 60, "Discussed topics 1 through 30.")
        .unwrap();
    let summary = store.summary_load(conv).unwrap().unwrap();
    assert_eq!(summary.first_ordinal, 1);
    assert_eq!(summary.last_ordinal, 60);
    assert_eq!(summary.text, "Discussed topics 1 through 30.");

    // Original messages remain completely intact across all pages.
    let page1 = store.history(conv, 0, MAX_PAGE).unwrap();
    let page2 = store.history(conv, 64, MAX_PAGE).unwrap();
    assert_eq!(page1.len(), 64);
    assert_eq!(page2.len(), 16);
    assert_eq!(page1[0].content, "Turn 1 question about topic 1");
    assert_eq!(page2[15].content, "Turn 40 answer about topic 40");

    // Running turn cannot be included in a stored summary.
    let active = store.start_run(conv, "Turn 41", "fixture").unwrap();
    assert_eq!(
        store.summary_save(conv, 1, 82, "Should fail"),
        Err(Error::InvalidInput)
    );
    store
        .finish_run(active.id, 0, "Done", Outcome::Completed, None)
        .unwrap();
}

#[test]
fn deletion_and_edit_propagate_to_fts5_and_summaries() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("deletion.sqlite");
    let mut store = Store::open(&path).unwrap();
    store.set_memory_enabled(true).unwrap();

    let conv_a = store.create_conversation("Alpha").unwrap();
    add_completed_turn(&mut store, conv_a, "My codename is CobaltFox", "Noted.");
    add_completed_turn(&mut store, conv_a, "I use macOS", "Noted.");
    let conv_b = store.create_conversation("Beta").unwrap();
    add_completed_turn(&mut store, conv_b, "Followup", "Yes.");

    let cobalt = store
        .memory_add(conv_a, 1, "User codename is CobaltFox")
        .unwrap();
    let mac = store.memory_add(conv_a, 3, "User uses macOS").unwrap();

    store
        .summary_save(conv_a, 1, 4, "Talked about CobaltFox and macOS.")
        .unwrap();
    store
        .summary_save(conv_b, 1, 2, "Mentioned User codename is CobaltFox.")
        .unwrap();

    assert_eq!(
        store
            .memory_candidates(conv_a, "CobaltFox", 8)
            .unwrap()
            .len(),
        1
    );

    // Edit invalidates old FTS5 token and derived summaries.
    let edited = store
        .memory_edit(conv_a, mac.id, "User runs Linux")
        .unwrap();
    assert_eq!(edited.text, "User runs Linux");
    assert!(store
        .memory_candidates(conv_a, "macOS", 8)
        .unwrap()
        .is_empty());
    assert_eq!(
        store.memory_candidates(conv_a, "Linux", 8).unwrap().len(),
        1
    );
    assert!(store.summary_load(conv_a).unwrap().is_none());

    // Re-save summary and test deletion propagation even after disabling memory.
    store
        .summary_save(conv_a, 1, 4, "Talked about CobaltFox and Linux.")
        .unwrap();
    store.set_memory_enabled(false).unwrap();
    assert_eq!(store.memory_list(conv_a, None, 16).unwrap().len(), 2);

    store.memory_delete(conv_a, cobalt.id).unwrap();
    assert_eq!(store.memory_list(conv_a, None, 16).unwrap().len(), 1);
    store.set_memory_enabled(true).unwrap();
    assert!(store
        .memory_candidates(conv_a, "CobaltFox", 8)
        .unwrap()
        .is_empty());
    assert!(store.summary_load(conv_a).unwrap().is_none());
    assert!(store.summary_load(conv_b).unwrap().is_none());

    // Clear removes remaining facts, FTS entries, and summaries.
    store
        .summary_save(conv_a, 1, 4, "Talked about Linux.")
        .unwrap();
    store.memory_clear(Some(conv_a)).unwrap();
    assert!(store.memory_list(conv_a, None, 16).unwrap().is_empty());
    assert!(store
        .memory_candidates(conv_a, "Linux", 8)
        .unwrap()
        .is_empty());
    assert!(store.summary_load(conv_a).unwrap().is_none());
    drop(store);

    check_fts_integrity(&path);
}

#[test]
fn contradiction_and_relevance_recency_benchmark_fixture() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("benchmark.sqlite");
    let mut store = Store::open(&path).unwrap();
    store.set_memory_enabled(true).unwrap();

    let conv = store.create_conversation("Profile").unwrap();
    add_completed_turn(&mut store, conv, "I live in Seattle.", "Saved.");
    add_completed_turn(&mut store, conv, "I like coffee.", "Saved.");
    add_completed_turn(
        &mut store,
        conv,
        "I moved and now live in Austin.",
        "Saved.",
    );
    add_completed_turn(&mut store, conv, "I do not like coffee anymore.", "Saved.");
    add_completed_turn(
        &mut store,
        conv,
        "I prefer Rust for systems code.",
        "Saved.",
    );
    add_completed_turn(&mut store, conv, "I bought running shoes.", "Saved.");

    let seattle = store.memory_add(conv, 1, "User lives in Seattle").unwrap();
    let likes_coffee = store.memory_add(conv, 3, "User likes coffee").unwrap();
    std::thread::sleep(std::time::Duration::from_millis(2));
    let austin = store.memory_add(conv, 5, "User lives in Austin").unwrap();
    let dislikes_coffee = store
        .memory_add(conv, 7, "User does not like coffee")
        .unwrap();
    let rust = store
        .memory_add(conv, 9, "User prefers Rust for systems code")
        .unwrap();
    let _noise = store
        .memory_add(conv, 11, "User bought running shoes")
        .unwrap();

    let city_hits = store
        .memory_candidates(conv, "Where does the user live?", 4)
        .unwrap();
    assert!(city_hits.len() >= 2);
    assert_eq!(
        city_hits[0].id, austin.id,
        "newer Austin fact must outrank older Seattle fact"
    );
    assert_eq!(city_hits[1].id, seattle.id);
    assert!(!city_hits.iter().any(|f| f.text.contains("running shoes")));

    let city_conflicts = detect_contradictions(&city_hits);
    assert!(city_conflicts
        .iter()
        .any(|c| c.older_id == seattle.id && c.newer_id == austin.id));

    let coffee_hits = store
        .memory_candidates(conv, "Does the user like coffee?", 4)
        .unwrap();
    let coffee_conflicts = detect_contradictions(&coffee_hits);
    assert!(coffee_conflicts
        .iter()
        .any(|c| c.older_id == likes_coffee.id && c.newer_id == dislikes_coffee.id));

    let unrelated_conflicts = detect_contradictions(&[austin, rust]);
    assert!(unrelated_conflicts.is_empty());
}

#[test]
fn scope_isolation_separates_projects_and_unscoped_memories() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("scopes.sqlite");
    let mut store = Store::open(&path).unwrap();
    store.set_memory_enabled(true).unwrap();

    let conv_a = store.create_conversation("Project A chat").unwrap();
    let conv_b = store.create_conversation("Project B chat").unwrap();
    let conv_global = store.create_conversation("Global chat").unwrap();
    add_completed_turn(&mut store, conv_a, "Project A secret token name", "Ok.");
    add_completed_turn(&mut store, conv_b, "Project B target architecture", "Ok.");
    add_completed_turn(&mut store, conv_global, "Global timezone UTC", "Ok.");
    drop(store);

    let project_a = Uuid::new_v4();
    let project_b = Uuid::new_v4();
    let db = Connection::open(&path).unwrap();
    db.execute(
        "INSERT INTO projects(id,name) VALUES(?1,'Alpha'),(?2,'Beta')",
        params![project_a, project_b],
    )
    .unwrap();
    db.execute(
        "UPDATE conversations SET project_id=?1 WHERE id=?2",
        params![project_a, conv_a],
    )
    .unwrap();
    db.execute(
        "UPDATE conversations SET project_id=?1 WHERE id=?2",
        params![project_b, conv_b],
    )
    .unwrap();
    drop(db);

    let mut store = Store::open(&path).unwrap();
    let fact_a = store
        .memory_add(conv_a, 1, "Alpha uses PostgreSQL")
        .unwrap();
    let fact_b = store.memory_add(conv_b, 1, "Beta uses SQLite").unwrap();
    let fact_g = store
        .memory_add(conv_global, 1, "Global timezone is UTC")
        .unwrap();

    assert_eq!(store.memory_list(conv_a, None, 16).unwrap().len(), 1);
    assert_eq!(
        store.memory_list(conv_a, None, 16).unwrap()[0].id,
        fact_a.id
    );
    assert!(store
        .memory_candidates(conv_a, "SQLite UTC", 8)
        .unwrap()
        .is_empty());
    assert!(store
        .memory_candidates(conv_b, "PostgreSQL", 8)
        .unwrap()
        .is_empty());
    assert_eq!(
        store.memory_edit(conv_a, fact_b.id, "Tamper").err(),
        Some(Error::NotFound)
    );
    assert_eq!(store.memory_delete(conv_a, fact_g.id), Err(Error::NotFound));

    // Clearing Project A leaves Project B and Global intact.
    store.memory_clear(Some(conv_a)).unwrap();
    assert!(store.memory_list(conv_a, None, 16).unwrap().is_empty());
    assert_eq!(store.memory_list(conv_b, None, 16).unwrap().len(), 1);
    assert_eq!(store.memory_list(conv_global, None, 16).unwrap().len(), 1);
}

#[test]
fn hidden_reasoning_and_credentials_are_rejected_from_persistent_memory() {
    let dir = tempdir().unwrap();
    let mut store = Store::open(&dir.path().join("hygiene.sqlite")).unwrap();
    store.set_memory_enabled(true).unwrap();
    let conv = store.create_conversation("Hygiene").unwrap();
    add_completed_turn(&mut store, conv, "Setup notes", "Done.");

    for bad in [
        "<think>internal chain</think>User prefers concise answers",
        "User reasoning <thought>hidden</thought>",
        "-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----",
        "OpenAI key sk-1234567890abcdef123456",
        "GitHub token ghp_1234567890abcdef123456",
        "password=supersecretvalue",
    ] {
        assert_eq!(
            store.memory_add(conv, 1, bad).err(),
            Some(Error::InvalidInput)
        );
    }

    assert_eq!(
        store.summary_save(conv, 1, 2, "<think>hidden</think>Summary"),
        Err(Error::InvalidInput)
    );

    let stripped = strip_hidden_reasoning(
        "<think>hidden step 1</think>Visible summary.<thought>step 2</thought>",
    );
    assert_eq!(stripped, "Visible summary.");
    store.summary_save(conv, 1, 2, &stripped).unwrap();
    assert_eq!(
        store.summary_load(conv).unwrap().unwrap().text,
        "Visible summary."
    );
}
