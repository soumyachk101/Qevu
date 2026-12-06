//! [INPUT]: Durable Store database, host-selected archive path, and user passphrase.
//! [OUTPUT]: Authenticated encrypted backups (Argon2id + XChaCha20-Poly1305) and staged restore verification.
//! [POS]: Excludes model weights and secrets; verifies integrity before modifying an existing workspace.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::*;
use argon2::{Algorithm, Argon2, Params, Version};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use zeroize::Zeroizing;

pub const BACKUP_FORMAT_VERSION: u32 = 1;
const BACKUP_MAGIC: &str = "qevu-backup-v1";
const SALT_LEN: usize = 16;
const NONCE_LEN: usize = 24;
const DEFAULT_KDF_M_COST_KIB: u32 = 65_536;
const DEFAULT_KDF_T_COST: u32 = 3;
const DEFAULT_KDF_P_COST: u32 = 1;
const MAX_PASSPHRASE_BYTES: usize = 1024;
const MAX_ARCHIVE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES: usize = 64 * 1024 * 1024;

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn create_in(parent: &Path, prefix: &str) -> Result<Self> {
        let path = parent.join(format!("{prefix}{}", Uuid::new_v4()));
        fs::create_dir(&path).map_err(|_| Error::Storage)?;
        Ok(Self { path })
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KdfParameters {
    pub algorithm: String,
    pub version: u32,
    pub m_cost_kib: u32,
    pub t_cost: u32,
    pub p_cost: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BackupManifest {
    pub backup_version: u32,
    pub schema_version: i64,
    pub runtime_version: String,
    pub created_at_ms: i64,
    pub excludes_model_weights: bool,
    pub excludes_secrets: bool,
    pub db_sha256: String,
    pub kdf: KdfParameters,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupEnvelope {
    magic: String,
    backup_version: u32,
    kdf: KdfParameters,
    salt_b64: String,
    nonce_b64: String,
    ciphertext_b64: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupPayload {
    manifest: BackupManifest,
    sqlite_b64: String,
}

fn validate_passphrase(passphrase: &str) -> Result<()> {
    if passphrase.len() < 8 || passphrase.len() > MAX_PASSPHRASE_BYTES || passphrase.contains('\0')
    {
        return Err(Error::InvalidInput);
    }
    Ok(())
}

fn validate_archive_path(path: &Path) -> Result<()> {
    if !path.is_absolute()
        || path.file_name().is_none()
        || path
            .as_os_str()
            .to_string_lossy()
            .split(['/', '\\'])
            .any(|seg| seg == "..")
        || path.components().any(|c| c == Component::ParentDir)
    {
        return Err(Error::InvalidInput);
    }
    Ok(())
}

fn derive_key(passphrase: &str, salt: &[u8], kdf: &KdfParameters) -> Result<Zeroizing<[u8; 32]>> {
    if kdf.algorithm != "Argon2id"
        || kdf.version != 0x13
        || !(8_192..=262_144).contains(&kdf.m_cost_kib)
        || !(1..=10).contains(&kdf.t_cost)
        || !(1..=4).contains(&kdf.p_cost)
    {
        return Err(Error::InvalidInput);
    }
    let params = Params::new(kdf.m_cost_kib, kdf.t_cost, kdf.p_cost, Some(32))
        .map_err(|_| Error::InvalidInput)?;
    let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut key = Zeroizing::new([0u8; 32]);
    argon
        .hash_password_into(passphrase.as_bytes(), salt, key.as_mut())
        .map_err(|_| Error::Storage)?;
    Ok(key)
}

fn aad_bytes(
    magic: &str,
    version: u32,
    kdf: &KdfParameters,
    salt: &[u8],
    nonce: &[u8],
) -> Result<Vec<u8>> {
    serde_json::to_vec(&(magic, version, kdf, salt, nonce)).map_err(|_| Error::Storage)
}

fn read_bounded_decompress(compressed: &[u8]) -> Result<Vec<u8>> {
    let mut decoder = GzDecoder::new(compressed);
    let mut out = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        let n = decoder.read(&mut chunk).map_err(|_| Error::InvalidInput)?;
        if n == 0 {
            break;
        }
        if out.len().saturating_add(n) > MAX_DECOMPRESSED_BYTES {
            return Err(Error::InvalidInput);
        }
        out.extend_from_slice(&chunk[..n]);
    }
    Ok(out)
}

impl Store {
    /// Export an authenticated, encrypted snapshot of the durable workspace without model weights or secrets.
    pub fn export_encrypted_backup(
        &self,
        archive_path: &Path,
        passphrase: &str,
        runtime_version: &str,
    ) -> Result<BackupManifest> {
        if self.temporary {
            return Err(Error::InvalidInput);
        }
        validate_passphrase(passphrase)?;
        validate_archive_path(archive_path)?;
        if runtime_version.trim().is_empty() || runtime_version.len() > 128 {
            return Err(Error::InvalidInput);
        }

        let parent = archive_path.parent().ok_or(Error::InvalidInput)?;
        let snapshot_dir = TempDirGuard::create_in(parent, "qevu-backup-snap-")?;
        let snapshot_path = snapshot_dir.path().join("snapshot.sqlite3");
        let escaped = snapshot_path
            .to_str()
            .ok_or(Error::InvalidInput)?
            .replace('\'', "''");
        self.db
            .execute_batch(&format!("VACUUM INTO '{escaped}';"))
            .map_err(|_| Error::Storage)?;

        // Never export transient secret settings if any were ever inserted externally.
        {
            let snap_conn = Connection::open(&snapshot_path)?;
            snap_conn.execute(
                "DELETE FROM settings WHERE key LIKE '%secret%' OR key LIKE '%token%' OR key LIKE '%key%'",
                [],
            )?;
            snap_conn.execute_batch("VACUUM;")?;
        }

        let db_bytes = fs::read(&snapshot_path).map_err(|_| Error::Storage)?;
        let db_sha256 = hex::encode(Sha256::digest(&db_bytes));
        let schema_version: i64 = self
            .db
            .query_row("PRAGMA user_version", [], |row| row.get(0))?;

        let kdf = KdfParameters {
            algorithm: "Argon2id".into(),
            version: 0x13,
            m_cost_kib: DEFAULT_KDF_M_COST_KIB,
            t_cost: DEFAULT_KDF_T_COST,
            p_cost: DEFAULT_KDF_P_COST,
        };
        let manifest = BackupManifest {
            backup_version: BACKUP_FORMAT_VERSION,
            schema_version,
            runtime_version: runtime_version.trim().to_owned(),
            created_at_ms: now_ms()?,
            excludes_model_weights: true,
            excludes_secrets: true,
            db_sha256,
            kdf: kdf.clone(),
        };

        let payload = BackupPayload {
            manifest: manifest.clone(),
            sqlite_b64: BASE64.encode(&db_bytes),
        };
        let payload_json = serde_json::to_vec(&payload).map_err(|_| Error::Storage)?;
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder
            .write_all(&payload_json)
            .map_err(|_| Error::Storage)?;
        let compressed = encoder.finish().map_err(|_| Error::Storage)?;

        let mut salt = [0u8; SALT_LEN];
        let mut nonce = [0u8; NONCE_LEN];
        getrandom::fill(&mut salt).map_err(|_| Error::Storage)?;
        getrandom::fill(&mut nonce).map_err(|_| Error::Storage)?;

        let key = derive_key(passphrase, &salt, &kdf)?;
        let cipher = XChaCha20Poly1305::new((&*key).into());
        let aad = aad_bytes(BACKUP_MAGIC, BACKUP_FORMAT_VERSION, &kdf, &salt, &nonce)?;
        let xnonce = XNonce::from(nonce);
        let ciphertext = cipher
            .encrypt(
                &xnonce,
                Payload {
                    msg: &compressed,
                    aad: &aad,
                },
            )
            .map_err(|_| Error::Storage)?;

        let envelope = BackupEnvelope {
            magic: BACKUP_MAGIC.into(),
            backup_version: BACKUP_FORMAT_VERSION,
            kdf,
            salt_b64: BASE64.encode(salt),
            nonce_b64: BASE64.encode(nonce),
            ciphertext_b64: BASE64.encode(ciphertext),
        };
        let encoded = serde_json::to_vec_pretty(&envelope).map_err(|_| Error::Storage)?;

        let tmp_archive = parent.join(format!(".backup-{}.tmp", Uuid::new_v4()));
        {
            let mut file = File::create(&tmp_archive).map_err(|_| Error::Storage)?;
            file.write_all(&encoded).map_err(|_| Error::Storage)?;
            file.sync_all().map_err(|_| Error::Storage)?;
        }
        fs::rename(&tmp_archive, archive_path).map_err(|_| Error::Storage)?;
        Ok(manifest)
    }
}

/// Decrypt, verify, and stage an encrypted backup into a fresh staging directory before activating into `workspace_dir`.
/// If decryption, integrity checks, schema verification, or staging fails, `workspace_dir` remains untouched.
pub fn stage_and_restore_backup(
    archive_path: &Path,
    workspace_dir: &Path,
    passphrase: &str,
) -> Result<BackupManifest> {
    validate_archive_path(archive_path)?;
    validate_archive_path(&workspace_dir.join("conversations.sqlite3"))?;
    validate_passphrase(passphrase)?;

    let meta = fs::symlink_metadata(archive_path).map_err(|_| Error::NotFound)?;
    if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > MAX_ARCHIVE_BYTES {
        return Err(Error::InvalidInput);
    }

    let mut raw = Vec::new();
    File::open(archive_path)
        .map_err(|_| Error::Storage)?
        .take(MAX_ARCHIVE_BYTES + 1)
        .read_to_end(&mut raw)
        .map_err(|_| Error::Storage)?;
    if raw.len() as u64 > MAX_ARCHIVE_BYTES {
        return Err(Error::InvalidInput);
    }

    let envelope: BackupEnvelope = serde_json::from_slice(&raw).map_err(|_| Error::InvalidInput)?;
    if envelope.magic != BACKUP_MAGIC || envelope.backup_version != BACKUP_FORMAT_VERSION {
        return Err(Error::UnsupportedSchema);
    }

    let salt = BASE64
        .decode(&envelope.salt_b64)
        .map_err(|_| Error::InvalidInput)?;
    let nonce = BASE64
        .decode(&envelope.nonce_b64)
        .map_err(|_| Error::InvalidInput)?;
    let ciphertext = BASE64
        .decode(&envelope.ciphertext_b64)
        .map_err(|_| Error::InvalidInput)?;
    if salt.len() != SALT_LEN || nonce.len() != NONCE_LEN {
        return Err(Error::InvalidInput);
    }

    let nonce_arr: [u8; NONCE_LEN] = nonce
        .as_slice()
        .try_into()
        .map_err(|_| Error::InvalidInput)?;
    let key = derive_key(passphrase, &salt, &envelope.kdf)?;
    let cipher = XChaCha20Poly1305::new((&*key).into());
    let aad = aad_bytes(
        &envelope.magic,
        envelope.backup_version,
        &envelope.kdf,
        &salt,
        &nonce,
    )?;
    let xnonce = XNonce::from(nonce_arr);
    let compressed = cipher
        .decrypt(
            &xnonce,
            Payload {
                msg: &ciphertext,
                aad: &aad,
            },
        )
        .map_err(|_| Error::InvalidInput)?;

    let decompressed = read_bounded_decompress(&compressed)?;
    let payload: BackupPayload =
        serde_json::from_slice(&decompressed).map_err(|_| Error::InvalidInput)?;
    if payload.manifest.backup_version != BACKUP_FORMAT_VERSION
        || !payload.manifest.excludes_model_weights
        || !payload.manifest.excludes_secrets
    {
        return Err(Error::UnsupportedSchema);
    }

    let db_bytes = BASE64
        .decode(&payload.sqlite_b64)
        .map_err(|_| Error::InvalidInput)?;
    if db_bytes.len() > MAX_DECOMPRESSED_BYTES {
        return Err(Error::InvalidInput);
    }
    if hex::encode(Sha256::digest(&db_bytes)) != payload.manifest.db_sha256 {
        return Err(Error::InvalidInput);
    }

    // Stage into an isolated sibling directory and verify SQLite migration/integrity before touching live workspace.
    fs::create_dir_all(workspace_dir).map_err(|_| Error::Storage)?;
    let staging_parent = workspace_dir.parent().unwrap_or(workspace_dir);
    let staging_dir = TempDirGuard::create_in(staging_parent, "qevu-restore-stage-")?;
    let staged_db = staging_dir.path().join("conversations.sqlite3");
    {
        let mut out = File::create(&staged_db).map_err(|_| Error::Storage)?;
        out.write_all(&db_bytes).map_err(|_| Error::Storage)?;
        out.sync_all().map_err(|_| Error::Storage)?;
    }
    {
        let verified_store = Store::open(&staged_db)?;
        let check: String = verified_store
            .db
            .query_row("PRAGMA quick_check", [], |row| row.get(0))?;
        if check != "ok" {
            return Err(Error::Storage);
        }
    }

    let live_db = workspace_dir.join("conversations.sqlite3");
    let live_wal = PathBuf::from(format!("{}-wal", live_db.display()));
    let live_shm = PathBuf::from(format!("{}-shm", live_db.display()));
    let rollback_db = workspace_dir.join(format!(".rollback-{}.sqlite3", Uuid::new_v4()));

    let had_live = live_db.exists();
    if had_live {
        fs::rename(&live_db, &rollback_db).map_err(|_| Error::Storage)?;
    }
    let _ = fs::remove_file(&live_wal);
    let _ = fs::remove_file(&live_shm);

    if let Err(err) = activate_staged(&staged_db, &live_db) {
        if had_live && rollback_db.exists() {
            let _ = fs::rename(&rollback_db, &live_db);
        }
        return Err(err);
    }

    if rollback_db.exists() {
        let _ = fs::remove_file(&rollback_db);
    }
    Ok(payload.manifest)
}

fn activate_staged(staged_db: &Path, live_db: &Path) -> Result<()> {
    if fs::rename(staged_db, live_db).is_err() {
        fs::copy(staged_db, live_db).map_err(|_| Error::Storage)?;
        File::open(live_db)
            .map_err(|_| Error::Storage)?
            .sync_all()
            .map_err(|_| Error::Storage)?;
    }
    Ok(())
}
