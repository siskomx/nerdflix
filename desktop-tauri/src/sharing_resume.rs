use std::{io::ErrorKind, path::Path};

use serde::{Serialize, de::DeserializeOwned};
use tokio::{fs, io::AsyncReadExt};

const MAX_BYTES: u64 = 256 * 1024;

#[cfg(windows)]
fn protect(bytes: &[u8], encrypt: bool) -> Result<Vec<u8>, String> {
    use windows::{
        Win32::{
            Foundation::{HLOCAL, LocalFree},
            Security::Cryptography::{
                CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
            },
        },
        core::PCWSTR,
    };

    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(bytes.len()).map_err(|_| "Sharing settings are too large.")?,
        pbData: bytes.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    // DPAPI reads the input and allocates the output. Use the current user scope.
    unsafe {
        if encrypt {
            CryptProtectData(
                &input,
                PCWSTR::null(),
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                None,
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
        .map_err(|_| "Windows could not protect or open the sharing settings.")?;
        let result = if output.cbData == 0 {
            Vec::new()
        } else {
            std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec()
        };
        if !output.pbData.is_null() {
            if !encrypt {
                std::ptr::write_bytes(output.pbData, 0, output.cbData as usize);
            }
            let _ = LocalFree(Some(HLOCAL(output.pbData.cast())));
        }
        Ok(result)
    }
}

#[cfg(not(windows))]
fn protect(_: &[u8], _: bool) -> Result<Vec<u8>, String> {
    Err("Automatic sharing requires Windows credential protection.".into())
}

pub async fn load<T: DeserializeOwned>(path: &Path) -> Result<Option<T>, String> {
    let file = match fs::File::open(path).await {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("Could not read the saved sharing settings.".into()),
    };
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| "Could not read the saved sharing settings.")?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("Saved sharing settings are too large.".into());
    }
    let plain = protect(&bytes, false)?;
    serde_json::from_slice(&plain)
        .map(Some)
        .map_err(|_| "Saved sharing settings are invalid.".into())
}

pub async fn save(path: &Path, value: &impl Serialize) -> Result<(), String> {
    let plain = serde_json::to_vec(value).map_err(|_| "Could not encode the sharing settings.")?;
    if plain.len() as u64 > MAX_BYTES {
        return Err("Sharing settings are too large.".into());
    }
    let bytes = protect(&plain, true)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("Sharing settings are too large.".into());
    }
    let temporary = path.with_extension("tmp");
    fs::write(&temporary, bytes)
        .await
        .map_err(|_| "Could not save the protected sharing settings.")?;
    if fs::rename(&temporary, path).await.is_err() {
        let _ = fs::remove_file(temporary).await;
        return Err("Could not save the protected sharing settings.".into());
    }
    Ok(())
}

pub async fn clear(path: &Path) -> Result<(), String> {
    match fs::remove_file(path).await {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(_) => Err("Could not remove the saved sharing settings.".into()),
    }
}

#[cfg(all(test, windows))]
#[test]
fn windows_user_protection_round_trips_and_rejects_corruption() {
    let key = b"disposable sharing fixture";
    let encrypted = protect(key, true).unwrap();
    assert!(!encrypted.windows(key.len()).any(|window| window == key));
    assert_eq!(protect(&encrypted, false).unwrap(), key);
    assert!(protect(b"corrupted protected payload", false).is_err());
}
