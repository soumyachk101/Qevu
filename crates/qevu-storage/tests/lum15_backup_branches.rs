//! [INPUT]: Temporary durable Store databases, branches, exports and encrypted backup archives.
//! [OUTPUT]: Verifies immutable branch ancestors, cascade deletes, plaintext export privacy, and backup/restore security.
//! [POS]: Integration test suite for LUM-15 storage, export, and Argon2id + XChaCha20-Poly1305 recovery.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use qevu_storage::{
    stage_and_restore_backup, Error, ExportFormat, Outcome, Store, TokenCounts,
    PLAINTEXT_EXPORT_WARNING,
};
use std::fs;

#[test]
fn branch_does_not_mutate_ancestors_and_delete_cascades_cleanly() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let db_path = root.join("conversations.sqlite3");
    let mut store = Store::open(&db_path).unwrap();

    let conv = store.create_conversation("Main topic").unwrap();
    let r1 = store
        .start_run(conv, "Origin prompt", "gemma-4-E2B-it")
        .unwrap();
    store
        .finish_run(
            r1.id,
            0,
            "Origin answer",
            Outcome::Completed,
            Some(TokenCounts {
                input: 10,
                output: 5,
            }),
        )
        .unwrap();

    let r2 = store
        .start_run(conv, "Root turn two", "gemma-4-E2B-it")
        .unwrap();
    store
        .finish_run(r2.id, 0, "Root answer two", Outcome::Completed, None)
        .unwrap();

    // Branch from turn 1's assistant message without mutating root branch.
    let branch = store.create_branch(conv, r1.assistant_message_id).unwrap();
    let br = store
        .start_run_on_branch(conv, branch, "Branched question", "gemma-4-E2B-it")
        .unwrap();
    store
        .finish_run(br.id, 0, "Branched answer", Outcome::Completed, None)
        .unwrap();

    let root_msgs = store.history(conv, 0, 64).unwrap();
    assert_eq!(root_msgs.len(), 4);
    assert_eq!(root_msgs[2].content, "Root turn two");
    assert_eq!(root_msgs[3].content, "Root answer two");

    let branch_msgs = store.branch_history(conv, branch, 0, 64).unwrap();
    assert_eq!(branch_msgs.len(), 4);
    assert_eq!(branch_msgs[0].content, "Origin prompt");
    assert_eq!(branch_msgs[1].content, "Origin answer");
    assert_eq!(branch_msgs[2].content, "Branched question");
    assert_eq!(branch_msgs[3].content, "Branched answer");

    let branches = store.branches(conv).unwrap();
    assert_eq!(branches.len(), 2);

    // Deleting the child branch leaves the root branch completely intact.
    store.delete_branch(conv, branch).unwrap();
    assert_eq!(store.branches(conv).unwrap().len(), 1);
    assert_eq!(store.history(conv, 0, 64).unwrap().len(), 4);
    assert!(matches!(
        store.branch_history(conv, branch, 0, 64),
        Err(Error::NotFound)
    ));
}

#[test]
fn plaintext_export_includes_warning_and_redacts_hidden_reasoning_and_secrets() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let mut store = Store::open(&root.join("conversations.sqlite3")).unwrap();

    let conv = store.create_conversation("Export check").unwrap();
    let r1 = store
        .start_run(
            conv,
            "My key is sk-live-secret1234567890abcdef and check <thought>hidden chain</thought>",
            "gemma-4-E2B-it",
        )
        .unwrap();
    store
        .finish_run(
            r1.id,
            0,
            "<think>secret scratchpad</think>Visible final answer.",
            Outcome::Completed,
            None,
        )
        .unwrap();

    let md = store
        .export_branch(conv, conv, ExportFormat::Markdown)
        .unwrap();
    assert!(md.contains(PLAINTEXT_EXPORT_WARNING));
    assert!(md.contains("Visible final answer."));
    assert!(!md.contains("secret scratchpad"));
    assert!(!md.contains("hidden chain"));
    assert!(!md.contains("sk-live-secret1234567890abcdef"));

    let json = store.export_branch(conv, conv, ExportFormat::Json).unwrap();
    assert!(json.contains(PLAINTEXT_EXPORT_WARNING));
    assert!(json.contains("Visible final answer."));
    assert!(!json.contains("secret scratchpad"));
    assert!(!json.contains("sk-live-secret1234567890abcdef"));
}

#[test]
fn encrypted_backup_round_trip_rejects_wrong_passphrase_tamper_and_preserves_workspace() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let src_ws = root.join("src_ws");
    fs::create_dir_all(&src_ws).unwrap();
    let mut store = Store::open(&src_ws.join("conversations.sqlite3")).unwrap();

    let conv = store.create_conversation("Backup roundtrip").unwrap();
    let r1 = store
        .start_run(conv, "Remember alfa-42", "gemma-4-E2B-it")
        .unwrap();
    store
        .finish_run(r1.id, 0, "Stored alfa-42.", Outcome::Completed, None)
        .unwrap();

    let archive = root.join("qevu-backup.qvbak");
    let manifest = store
        .export_encrypted_backup(&archive, "correct-horse-battery-staple", "0.1.0")
        .unwrap();
    assert!(manifest.excludes_model_weights);
    assert!(manifest.excludes_secrets);

    // Wrong passphrase fails.
    let target_ws = root.join("target_ws");
    fs::create_dir_all(&target_ws).unwrap();
    {
        let mut live = Store::open(&target_ws.join("conversations.sqlite3")).unwrap();
        let existing = live.create_conversation("Existing live chat").unwrap();
        let lr = live
            .start_run(existing, "Stay intact", "gemma-4-E2B-it")
            .unwrap();
        live.finish_run(lr.id, 0, "Intact.", Outcome::Completed, None)
            .unwrap();
    }

    assert!(matches!(
        stage_and_restore_backup(&archive, &target_ws, "wrong-passphrase-123"),
        Err(Error::InvalidInput)
    ));

    // Tampered archive fails and leaves existing workspace completely intact.
    let tampered = root.join("tampered.qvbak");
    let mut json: serde_json::Value = serde_json::from_slice(&fs::read(&archive).unwrap()).unwrap();
    let ct = json["ciphertextB64"].as_str().unwrap().to_owned();
    let mut bytes = ct.into_bytes();
    bytes[0] = if bytes[0] == b'A' { b'B' } else { b'A' };
    json["ciphertextB64"] = serde_json::Value::String(String::from_utf8(bytes).unwrap());
    fs::write(&tampered, serde_json::to_vec(&json).unwrap()).unwrap();
    assert!(
        stage_and_restore_backup(&tampered, &target_ws, "correct-horse-battery-staple").is_err()
    );

    {
        let live_after_fail = Store::open(&target_ws.join("conversations.sqlite3")).unwrap();
        let convs = live_after_fail.conversations(None, 10).unwrap();
        assert_eq!(convs.len(), 1);
        assert_eq!(convs[0].title, "Existing live chat");
    }

    // Valid passphrase restores cleanly.
    let restored_manifest =
        stage_and_restore_backup(&archive, &target_ws, "correct-horse-battery-staple").unwrap();
    assert_eq!(restored_manifest.db_sha256, manifest.db_sha256);
    let restored = Store::open(&target_ws.join("conversations.sqlite3")).unwrap();
    let convs = restored.conversations(None, 10).unwrap();
    assert_eq!(convs.len(), 1);
    assert_eq!(convs[0].title, "Backup roundtrip");
    let msgs = restored.history(conv, 0, 64).unwrap();
    assert_eq!(msgs[1].content, "Stored alfa-42.");
}
