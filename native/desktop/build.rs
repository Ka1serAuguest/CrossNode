use std::collections::hash_map::RandomState;
use std::env;
use std::fs;
use std::hash::{BuildHasher, Hasher};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

fn parse_hex32(hex: &str) -> Result<[u8; 32], String> {
    let clean = hex.trim();
    if clean.len() != 64 {
        return Err(format!("Expected 64 hex chars, got {}", clean.len()));
    }
    let mut out = [0u8; 32];
    for (i, slot) in out.iter_mut().enumerate() {
        *slot = u8::from_str_radix(&clean[i * 2..i * 2 + 2], 16)
            .map_err(|_| "Invalid hex key".to_string())?;
    }
    Ok(out)
}

fn random_bytes_32(tag: u64) -> [u8; 32] {
    let mut out = [0u8; 32];
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    for chunk in 0..4 {
        let mut h = RandomState::new().build_hasher();
        h.write_u64(tag);
        h.write_u64(chunk as u64);
        h.write_u64(now);
        h.write_u32(std::process::id());
        let val = h.finish().to_le_bytes();
        out[chunk * 8..(chunk + 1) * 8].copy_from_slice(&val);
    }
    out
}

fn emit_slot(out: &mut String, name: &str, key: Option<[u8; 32]>, tag: u64) {
    let Some(bytes) = key else {
        out.push_str(&format!(
            "pub fn key_{name}() -> Option<[u8; 32]> {{ None }}\n"
        ));
        return;
    };
    let m0 = random_bytes_32(tag.wrapping_mul(31).wrapping_add(1));
    let m1 = random_bytes_32(tag.wrapping_mul(31).wrapping_add(2));
    let m2 = random_bytes_32(tag.wrapping_mul(31).wrapping_add(3));
    let mut perm: [usize; 32] = std::array::from_fn(|i| i);
    let shuffle_seed = random_bytes_32(tag.wrapping_mul(31).wrapping_add(4));
    for i in (1..32).rev() {
        let j = (shuffle_seed[i] as usize) % (i + 1);
        perm.swap(i, j);
    }
    let mut m3 = [0u8; 32];
    for i in 0..32 {
        let salt = (i as u8).wrapping_mul(0x9d).wrapping_add(0x3b);
        m3[i] = bytes[perm[i]] ^ m0[i] ^ m1[i] ^ m2[i] ^ salt;
    }
    out.push_str(&format!(
        "#[inline(never)]\npub fn key_{name}() -> Option<[u8; 32]> {{\n"
    ));
    out.push_str(&format!("    const M0: [u8; 32] = {:?};\n", m0));
    out.push_str(&format!("    const M1: [u8; 32] = {:?};\n", m1));
    out.push_str(&format!("    const M2: [u8; 32] = {:?};\n", m2));
    out.push_str(&format!("    const M3: [u8; 32] = {:?};\n", m3));
    out.push_str(&format!("    const P: [usize; 32] = {:?};\n", perm));
    out.push_str(
        "    let mut out = [0u8; 32];\n    for i in 0..32 {\n        let salt = (i as u8).wrapping_mul(0x9d).wrapping_add(0x3b);\n        let v = core::hint::black_box(M0[i]) ^ core::hint::black_box(M1[i]) ^ core::hint::black_box(M2[i]) ^ core::hint::black_box(M3[i]) ^ salt;\n        out[P[i]] = v;\n    }\n    Some(out)\n}\n",
    );
}

fn generate_sealed_keys() {
    let protected = env::var("CROSSNODE_PROTECTED").ok().as_deref() == Some("1");
    let expires_ms: u64 = env::var("CROSSNODE_BETA_EXPIRES_MS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .unwrap_or(0);

    let mut index_key = None;
    let mut assets_key = None;
    let mut host_key = None;
    let mut workers_key = None;
    let mut runners_key = None;

    if protected {
        let key_file = env::var("CROSSNODE_PACK_KEY_FILE")
            .expect("CROSSNODE_PROTECTED=1 requires CROSSNODE_PACK_KEY_FILE");
        println!("cargo:rerun-if-changed={key_file}");
        let raw = fs::read_to_string(&key_file).expect("Failed to read CROSSNODE_PACK_KEY_FILE");
        for line in raw.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            if let Some((k, v)) = trimmed.split_once('=') {
                match k.trim() {
                    "index" => index_key = Some(parse_hex32(v).expect("Invalid index key")),
                    "assets" => assets_key = Some(parse_hex32(v).expect("Invalid assets key")),
                    "host" => host_key = Some(parse_hex32(v).expect("Invalid host key")),
                    "workers" => workers_key = Some(parse_hex32(v).expect("Invalid workers key")),
                    "runners" => runners_key = Some(parse_hex32(v).expect("Invalid runners key")),
                    _ => {}
                }
            }
        }
        assert!(index_key.is_some(), "Missing index key in key file");
        assert!(assets_key.is_some(), "Missing assets key in key file");
        assert!(host_key.is_some(), "Missing host key in key file");
        assert!(workers_key.is_some(), "Missing workers key in key file");
        assert!(runners_key.is_some(), "Missing runners key in key file");
    }

    let mut generated = String::new();
    generated.push_str(&format!("pub const PROTECTED: bool = {protected};\n"));
    generated.push_str(&format!("pub const BETA_EXPIRES_MS: u64 = {expires_ms};\n"));
    emit_slot(&mut generated, "index", index_key, 11);
    emit_slot(&mut generated, "assets", assets_key, 22);
    emit_slot(&mut generated, "host", host_key, 33);
    emit_slot(&mut generated, "workers", workers_key, 44);
    emit_slot(&mut generated, "runners", runners_key, 55);

    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR missing"));
    fs::write(out_dir.join("sealed_keys.rs"), generated).expect("Failed to write sealed_keys.rs");
}

fn main() {
    for key in [
        "CROSSNODE_PACKAGED",
        "CROSSNODE_PROTECTED",
        "CROSSNODE_PACK_KEY_FILE",
        "CROSSNODE_BETA_EXPIRES_MS",
        "CROSSNODE_UPDATE_PUBKEY",
        "CROSSNODE_UPDATE_REPOSITORY",
    ] {
        println!("cargo:rerun-if-env-changed={key}");
    }
    generate_sealed_keys();
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "embedded_browser_ensure",
            "embedded_browser_set_bounds",
            "embedded_browser_set_visible",
            "embedded_browser_navigate",
            "embedded_browser_go_back",
            "embedded_browser_go_forward",
            "embedded_browser_reload",
            "embedded_browser_stop",
            "embedded_browser_close_popup",
            "embedded_browser_close",
            "edge_host_attach",
            "edge_host_set_bounds",
            "edge_host_set_visible",
            "edge_host_focus",
            "edge_host_detach",
            "edge_host_close",
            "set_browser_dock",
            "get_browser_dock",
            "close_browser_viewer",
            "ack_browser_dock_smoke",
            "desktop_snap_left_for_edge",
            "startup_phase",
            "update_status",
            "update_check",
            "update_download",
            "update_install",
            "update_cancel",
            "update_restart",
        ]),
    ))
    .expect("failed to build desktop permissions");
}
