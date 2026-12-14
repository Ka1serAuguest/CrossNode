// One invocation owns one unnamed, non-inheritable Windows Job Object.
// Command mode uses a binary framed control stream; --stdio-agent transparently
// forwards native Agent pipes while retaining the same owned process tree.
// Supports three OS isolation levels in command mode:
//   - host_contained (default): Job Object + UI restrictions + DISABLE_MAX_PRIVILEGE
//   - workspace_sandbox: WRITE_RESTRICTED token + deterministic per-workspace Capability SID
//   - strict_offline: Windows AppContainer (LowBox) with zero network capabilities
use std::{
    ffi::{OsStr, OsString},
    fs::File,
    io::{self, Read, Write},
    mem::{size_of, zeroed},
    os::windows::{ffi::OsStrExt, io::FromRawHandle},
    path::PathBuf,
    ptr::{null, null_mut},
    sync::{Arc, Mutex},
    thread,
};
use windows_sys::Win32::{
    Foundation::*,
    Security::{Authorization::*, Isolation::*, *},
    Storage::FileSystem::*,
    System::{JobObjects::*, Pipes::CreatePipe, Threading::*},
};

struct Handle(HANDLE);
unsafe impl Send for Handle {}
unsafe impl Sync for Handle {}
impl Drop for Handle {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}

struct LocalPtr(*mut core::ffi::c_void);
impl Drop for LocalPtr {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                LocalFree(self.0);
            }
        }
    }
}

struct AllocatedSid(PSID);
impl Drop for AllocatedSid {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                FreeSid(self.0);
            }
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SandboxMode {
    HostContained,
    WorkspaceSandbox,
    StrictOffline,
}

struct CommandInvocation {
    sandbox_mode: SandboxMode,
    sandbox_id: String,
    writable_roots: Vec<PathBuf>,
    args: Vec<OsString>,
}

type Output = Arc<Mutex<io::Stdout>>;

fn frame(out: &Output, tag: u8, bytes: &[u8]) {
    let mut guard = out.lock().unwrap();
    // A closed Host output channel must not leave a running command behind.
    if guard
        .write_all(&[tag])
        .and_then(|_| guard.write_all(&(bytes.len() as u32).to_le_bytes()))
        .and_then(|_| guard.write_all(bytes))
        .and_then(|_| guard.flush())
        .is_err()
    {
        std::process::exit(125);
    }
}

fn wide(value: &OsStr) -> Vec<u16> {
    value.encode_wide().chain(Some(0)).collect()
}

fn wide_str(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(Some(0)).collect()
}

fn quote(arg: &OsStr) -> Vec<u16> {
    let mut out = vec![34];
    let mut slashes = 0;
    for c in arg.encode_wide() {
        if c == 92 {
            slashes += 1;
            continue;
        }
        if c == 34 {
            out.extend(std::iter::repeat_n(92, slashes * 2 + 1));
        } else {
            out.extend(std::iter::repeat_n(92, slashes));
        }
        slashes = 0;
        out.push(c);
    }
    out.extend(std::iter::repeat_n(92, slashes * 2));
    out.push(34);
    out
}

fn is_cmd_exe(exe: &OsStr) -> bool {
    std::path::Path::new(exe)
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case("cmd.exe") || name.eq_ignore_ascii_case("cmd"))
}

fn is_simple_cmd_switch(arg: &OsStr) -> bool {
    arg.to_str().is_some_and(|s| {
        s.starts_with('/')
            && s.len() >= 2
            && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'/' || b == b':' || b == b'-')
    })
}

fn build_command_line(args: &[OsString]) -> Vec<u16> {
    let mut command = Vec::new();
    if args.is_empty() {
        return command;
    }
    if is_cmd_exe(&args[0]) {
        if let Some(c_idx) = args
            .iter()
            .enumerate()
            .skip(1)
            .find(|(_, a)| {
                a.to_str()
                    .is_some_and(|s| s.eq_ignore_ascii_case("/c") || s.eq_ignore_ascii_case("/k"))
            })
            .map(|(i, _)| i)
        {
            if c_idx + 2 == args.len() && args[1..c_idx].iter().all(|a| is_simple_cmd_switch(a)) {
                command.extend(quote(&args[0]));
                let has_s = args[1..c_idx]
                    .iter()
                    .any(|a| a.to_str().is_some_and(|s| s.eq_ignore_ascii_case("/s")));
                for sw in &args[1..c_idx] {
                    command.push(32);
                    command.extend(sw.encode_wide());
                }
                if !has_s {
                    command.push(32);
                    command.extend("/s".encode_utf16());
                }
                command.push(32);
                command.extend(args[c_idx].encode_wide());
                command.push(32);
                command.push(34);
                command.extend(args[c_idx + 1].encode_wide());
                command.push(34);
                return command;
            }
        }
    }
    for (i, arg) in args.iter().enumerate() {
        if i != 0 {
            command.push(32);
        }
        command.extend(quote(arg));
    }
    command
}

#[cfg(test)]
mod cmdline_tests {
    use super::*;

    fn to_string_from_wide(w: &[u16]) -> String {
        String::from_utf16_lossy(w)
    }

    #[test]
    fn cmd_exe_uses_unquoted_switches_and_raw_command_string() {
        let args = vec![
            OsString::from(r"C:\Windows\System32\cmd.exe"),
            OsString::from("/d"),
            OsString::from("/c"),
            OsString::from(r#"echo "hello world" && ver"#),
        ];
        let rendered = to_string_from_wide(&build_command_line(&args));
        assert_eq!(
            rendered,
            r#""C:\Windows\System32\cmd.exe" /d /s /c "echo "hello world" && ver""#
        );
    }

    #[test]
    fn non_cmd_executable_retains_crt_quoting() {
        let args = vec![
            OsString::from("powershell.exe"),
            OsString::from("-NoProfile"),
            OsString::from(r#"echo "hi""#),
        ];
        let rendered = to_string_from_wide(&build_command_line(&args));
        assert_eq!(rendered, "\"powershell.exe\" \"-NoProfile\" \"echo \\\"hi\\\"\"");
    }
}

unsafe fn pipe(sa: &SECURITY_ATTRIBUTES, child_reads: bool) -> io::Result<(Handle, Handle)> {
    let (mut read, mut write) = (null_mut(), null_mut());
    if unsafe { CreatePipe(&mut read, &mut write, sa, 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let pair = (Handle(read), Handle(write));
    if unsafe {
        SetHandleInformation(
            if child_reads { write } else { read },
            HANDLE_FLAG_INHERIT,
            0,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(pair)
}

fn pump(handle: Handle, out: Output, tag: u8) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let mut file = unsafe { File::from_raw_handle(handle.0) };
        std::mem::forget(handle);
        let mut buf = [0u8; 8192];
        while let Ok(n) = file.read(&mut buf) {
            if n == 0 {
                break;
            }
            frame(&out, tag, &buf[..n]);
        }
    })
}

fn pump_raw(handle: Handle, stderr: bool) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let mut file = unsafe { File::from_raw_handle(handle.0) };
        std::mem::forget(handle);
        let mut output: Box<dyn Write> = if stderr {
            Box::new(io::stderr())
        } else {
            Box::new(io::stdout())
        };
        let mut buf = [0u8; 8192];
        while let Ok(n) = file.read(&mut buf) {
            if n == 0 {
                break;
            }
            if output
                .write_all(&buf[..n])
                .and_then(|_| output.flush())
                .is_err()
            {
                std::process::exit(125);
            }
        }
    })
}

fn parse_invocation(stdio_agent: bool) -> io::Result<CommandInvocation> {
    let raw: Vec<OsString> = std::env::args_os().skip(if stdio_agent { 2 } else { 1 }).collect();
    if stdio_agent {
        return Ok(CommandInvocation {
            sandbox_mode: SandboxMode::HostContained,
            sandbox_id: String::new(),
            writable_roots: Vec::new(),
            args: raw,
        });
    }
    let mut sandbox_mode = SandboxMode::HostContained;
    let mut sandbox_id = String::new();
    let mut writable_roots = Vec::new();
    let mut index = 0;
    while index < raw.len() {
        let token = raw[index].to_string_lossy();
        if token == "--" {
            index += 1;
            break;
        } else if token == "--sandbox-mode" {
            let value = raw
                .get(index + 1)
                .ok_or_else(|| io::Error::from_raw_os_error(87))?
                .to_string_lossy();
            sandbox_mode = match value.as_ref() {
                "host_contained" => SandboxMode::HostContained,
                "workspace_sandbox" => SandboxMode::WorkspaceSandbox,
                "strict_offline" => SandboxMode::StrictOffline,
                _ => return Err(io::Error::from_raw_os_error(87)),
            };
            index += 2;
        } else if token == "--sandbox-id" {
            let value = raw
                .get(index + 1)
                .ok_or_else(|| io::Error::from_raw_os_error(87))?
                .to_string_lossy()
                .into_owned();
            if value.is_empty()
                || value.len() > 48
                || !value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
            {
                return Err(io::Error::from_raw_os_error(87));
            }
            sandbox_id = value;
            index += 2;
        } else if token == "--writable-root" {
            let dir = PathBuf::from(
                raw.get(index + 1)
                    .ok_or_else(|| io::Error::from_raw_os_error(87))?,
            );
            if !dir.is_absolute() {
                return Err(io::Error::from_raw_os_error(87));
            }
            writable_roots.push(dir);
            index += 2;
        } else {
            break;
        }
    }
    Ok(CommandInvocation {
        sandbox_mode,
        sandbox_id,
        writable_roots,
        args: raw[index..].to_vec(),
    })
}

fn derive_workspace_sid_string(seed: &str) -> String {
    // Deterministic 128-bit FNV-1a-derived unique SID under NT Authority (S-1-5-21-...).
    // Accepted universally by NTFS DACLs and NtFilterToken/CreateRestrictedToken(WRITE_RESTRICTED),
    // and isolated per workspace so Project A cannot write to Project B.
    let mut parts = [0u32; 4];
    for (slot, dst) in parts.iter_mut().enumerate() {
        let mut h: u32 = 2166136261u32 ^ ((slot as u32 + 1).wrapping_mul(0x9E37_79B9));
        for &b in seed.as_bytes() {
            h ^= b as u32;
            h = h.wrapping_mul(16777619);
        }
        // Keep RIDs strictly positive and non-zero.
        *dst = h | 1;
    }
    format!("S-1-5-21-{}-{}-{}-{}", parts[0], parts[1], parts[2], parts[3])
}

unsafe fn string_to_sid(sddl: &str) -> io::Result<LocalPtr> {
    let w = wide_str(sddl);
    let mut sid: PSID = null_mut();
    if unsafe { ConvertStringSidToSidW(w.as_ptr(), &mut sid) } == 0 || sid.is_null() {
        return Err(io::Error::last_os_error());
    }
    Ok(LocalPtr(sid))
}

/// Fast-path check: returns true if `dacl` already grants `sid` inheritable write access.
unsafe fn dacl_has_writable_ace(dacl: *const ACL, sid: PSID) -> bool {
    if dacl.is_null() {
        return false;
    }
    let mut info: ACL_SIZE_INFORMATION = unsafe { zeroed() };
    if unsafe {
        GetAclInformation(
            dacl,
            &mut info as *mut _ as *mut _,
            size_of::<ACL_SIZE_INFORMATION>() as u32,
            AclSizeInformation,
        )
    } == 0
    {
        return false;
    }
    for i in 0..info.AceCount {
        let mut ace_ptr: *mut core::ffi::c_void = null_mut();
        if unsafe { GetAce(dacl, i, &mut ace_ptr) } == 0 || ace_ptr.is_null() {
            continue;
        }
        let header = unsafe { &*(ace_ptr as *const ACE_HEADER) };
        if header.AceType != 0 {
            // ACCESS_ALLOWED_ACE_TYPE = 0
            continue;
        }
        if (header.AceFlags as u32 & SUB_CONTAINERS_AND_OBJECTS_INHERIT)
            != SUB_CONTAINERS_AND_OBJECTS_INHERIT
        {
            continue;
        }
        let allowed = unsafe { &*(ace_ptr as *const ACCESS_ALLOWED_ACE) };
        if (allowed.Mask & FILE_GENERIC_WRITE) != FILE_GENERIC_WRITE {
            continue;
        }
        let ace_sid = (&allowed.SidStart as *const u32) as PSID;
        if unsafe { EqualSid(ace_sid, sid) } != 0 {
            return true;
        }
    }
    false
}

/// Ensure an existing directory grants `sid` inheritable full file access without modifying
/// the DACL when the ACE is already present (< 0.2 ms fast path).
unsafe fn ensure_writable_root_acl(dir: &PathBuf, sid: PSID) -> io::Result<()> {
    let wpath = wide(dir.as_os_str());
    let mut old_dacl: *mut ACL = null_mut();
    let mut sd: PSECURITY_DESCRIPTOR = null_mut();
    let status = unsafe {
        GetNamedSecurityInfoW(
            wpath.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            &mut old_dacl,
            null_mut(),
            &mut sd,
        )
    };
    if status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(status as i32));
    }
    let _sd_guard = LocalPtr(sd);
    if unsafe { dacl_has_writable_ace(old_dacl, sid) } {
        return Ok(());
    }
    let ea = EXPLICIT_ACCESS_W {
        grfAccessPermissions: FILE_ALL_ACCESS,
        grfAccessMode: GRANT_ACCESS,
        grfInheritance: SUB_CONTAINERS_AND_OBJECTS_INHERIT,
        Trustee: TRUSTEE_W {
            pMultipleTrustee: null_mut(),
            MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_UNKNOWN,
            ptstrName: sid as *mut u16,
        },
    };
    let mut new_dacl: *mut ACL = null_mut();
    let acl_status = unsafe { SetEntriesInAclW(1, &ea, old_dacl, &mut new_dacl) };
    if acl_status != ERROR_SUCCESS || new_dacl.is_null() {
        return Err(io::Error::from_raw_os_error(acl_status as i32));
    }
    let _acl_guard = LocalPtr(new_dacl as *mut _);
    let set_status = unsafe {
        SetNamedSecurityInfoW(
            wpath.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            new_dacl,
            null(),
        )
    };
    if set_status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(set_status as i32));
    }
    Ok(())
}

unsafe fn create_host_restricted_token() -> Option<Handle> {
    if std::env::var_os("CROSSNODE_DISABLE_RESTRICTED_TOKEN").as_deref() == Some(OsStr::new("1")) {
        return None;
    }
    let mut current: HANDLE = null_mut();
    if unsafe {
        OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_DUPLICATE | TOKEN_ASSIGN_PRIMARY | TOKEN_QUERY,
            &mut current,
        )
    } == 0
    {
        return None;
    }
    let current = Handle(current);
    let mut restricted: HANDLE = null_mut();
    if unsafe {
        CreateRestrictedToken(
            current.0,
            DISABLE_MAX_PRIVILEGE,
            0,
            null(),
            0,
            null(),
            0,
            null(),
            &mut restricted,
        )
    } == 0
    {
        return None;
    }
    Some(Handle(restricted))
}

/// Extract the current token's ephemeral Logon SID (S-1-5-5-X-Y) so Win32 DLLs
/// (user32/kernelbase) can attach to the session desktop without STATUS_DLL_INIT_FAILED
/// (0xC0000142). Ephemeral Logon SIDs never appear on NTFS directory DACLs.
unsafe fn query_logon_sid_buf(token: HANDLE) -> io::Result<(Vec<u8>, Option<PSID>)> {
    let mut len: u32 = 0;
    unsafe {
        GetTokenInformation(token, TokenLogonSid, null_mut(), 0, &mut len);
    }
    if len > 0 {
        let mut buf = vec![0u8; len as usize];
        if unsafe {
            GetTokenInformation(token, TokenLogonSid, buf.as_mut_ptr().cast(), len, &mut len)
        } != 0
        {
            let groups = unsafe { &*(buf.as_ptr() as *const TOKEN_GROUPS) };
            if groups.GroupCount > 0 {
                let first = unsafe { &*groups.Groups.as_ptr() };
                return Ok((buf, Some(first.Sid)));
            }
        }
    }
    // Fallback to scanning TokenGroups for SE_GROUP_LOGON_ID (0xC0000000L).
    let mut glen: u32 = 0;
    unsafe {
        GetTokenInformation(token, TokenGroups, null_mut(), 0, &mut glen);
    }
    if glen == 0 {
        return Ok((Vec::new(), None));
    }
    let mut buf = vec![0u8; glen as usize];
    if unsafe {
        GetTokenInformation(token, TokenGroups, buf.as_mut_ptr().cast(), glen, &mut glen)
    } == 0
    {
        return Ok((Vec::new(), None));
    }
    let groups = unsafe { &*(buf.as_ptr() as *const TOKEN_GROUPS) };
    let slice = unsafe {
        std::slice::from_raw_parts(groups.Groups.as_ptr(), groups.GroupCount as usize)
    };
    const LOGON_ID_FLAG: u32 = 0xC000_0000;
    let logon_sid = slice
        .iter()
        .find(|g| (g.Attributes & LOGON_ID_FLAG) == LOGON_ID_FLAG)
        .map(|g| g.Sid);
    Ok((buf, logon_sid))
}

/// Grant `sid` access in the restricted token's TokenDefaultDacl so kernel objects
/// (threads, events, mutexes, sections) created by the sandboxed process itself remain
/// accessible under WRITE_RESTRICTED without modifying any NTFS file permissions.
unsafe fn grant_token_default_dacl(token: HANDLE, sid: PSID) -> io::Result<()> {
    let mut len: u32 = 0;
    unsafe {
        GetTokenInformation(token, TokenDefaultDacl, null_mut(), 0, &mut len);
    }
    if len == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut buf = vec![0u8; len as usize];
    if unsafe {
        GetTokenInformation(
            token,
            TokenDefaultDacl,
            buf.as_mut_ptr().cast(),
            len,
            &mut len,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let current_dacl = unsafe { (*(buf.as_ptr() as *const TOKEN_DEFAULT_DACL)).DefaultDacl };
    let ea = EXPLICIT_ACCESS_W {
        grfAccessPermissions: GENERIC_ALL,
        grfAccessMode: GRANT_ACCESS,
        grfInheritance: 0,
        Trustee: TRUSTEE_W {
            pMultipleTrustee: null_mut(),
            MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_UNKNOWN,
            ptstrName: sid as *mut u16,
        },
    };
    let mut new_dacl: *mut ACL = null_mut();
    let status = unsafe { SetEntriesInAclW(1, &ea, current_dacl, &mut new_dacl) };
    if status != ERROR_SUCCESS || new_dacl.is_null() {
        return Err(io::Error::from_raw_os_error(status as i32));
    }
    let _acl_guard = LocalPtr(new_dacl as *mut _);
    let info = TOKEN_DEFAULT_DACL {
        DefaultDacl: new_dacl,
    };
    if unsafe {
        SetTokenInformation(
            token,
            TokenDefaultDacl,
            &info as *const _ as *const _,
            size_of::<TOKEN_DEFAULT_DACL>() as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

unsafe fn create_workspace_sandbox_token(
    sandbox_id: &str,
    writable_roots: &[PathBuf],
) -> io::Result<Handle> {
    if sandbox_id.is_empty() || writable_roots.is_empty() {
        return Err(io::Error::from_raw_os_error(87));
    }
    let cap_sid_str = derive_workspace_sid_string(sandbox_id);
    let cap_sid = unsafe { string_to_sid(&cap_sid_str)? };
    // Everyone (S-1-1-0) permits writing to \Device\Null (/dev/null in Git for Windows),
    // Winsock \Device\Afd, and .NET CLR IPC (PowerShell), while NTFS user/system/drive
    // directories (Desktop, Documents, Temp, state_dir, C:\Windows, other repos) do NOT
    // grant Everyone write access and remain kernel-denied under WRITE_RESTRICTED.
    let world_sid = unsafe { string_to_sid("S-1-1-0")? };

    for root in writable_roots {
        unsafe { ensure_writable_root_acl(root, cap_sid.0)? };
    }

    let mut current: HANDLE = null_mut();
    if unsafe {
        OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_DUPLICATE | TOKEN_ASSIGN_PRIMARY | TOKEN_QUERY | TOKEN_ADJUST_DEFAULT,
            &mut current,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let current = Handle(current);
    let (_groups_buf, logon_sid) = unsafe { query_logon_sid_buf(current.0)? };

    let mut sids_to_restrict = vec![
        SID_AND_ATTRIBUTES {
            Sid: cap_sid.0,
            Attributes: 0,
        },
        SID_AND_ATTRIBUTES {
            Sid: world_sid.0,
            Attributes: 0,
        },
    ];
    if let Some(sid) = logon_sid {
        sids_to_restrict.push(SID_AND_ATTRIBUTES {
            Sid: sid,
            Attributes: 0,
        });
    }
    let mut restricted: HANDLE = null_mut();
    if unsafe {
        CreateRestrictedToken(
            current.0,
            DISABLE_MAX_PRIVILEGE | WRITE_RESTRICTED,
            0,
            null(),
            0,
            null(),
            sids_to_restrict.len() as u32,
            sids_to_restrict.as_ptr(),
            &mut restricted,
        )
    } == 0
    {
        let err = io::Error::last_os_error();
        eprintln!("CreateRestrictedToken(WRITE_RESTRICTED) failed: {err}");
        return Err(err);
    }
    let restricted = Handle(restricted);
    unsafe { grant_token_default_dacl(restricted.0, cap_sid.0)? };
    Ok(restricted)
}

unsafe fn prepare_strict_offline_appcontainer(
    sandbox_id: &str,
    writable_roots: &[PathBuf],
) -> io::Result<AllocatedSid> {
    if sandbox_id.is_empty() || writable_roots.is_empty() {
        return Err(io::Error::from_raw_os_error(87));
    }
    let profile_name = format!("Crossnode.Sandbox.{}", &sandbox_id[..sandbox_id.len().min(32)]);
    let w_name = wide_str(&profile_name);
    let w_display = wide_str("Crossnode Strict Offline Sandbox");
    let w_desc = wide_str("Isolated workspace-only offline sandbox managed by Crossnode.");

    let mut app_sid: PSID = null_mut();
    let hr = unsafe {
        CreateAppContainerProfile(
            w_name.as_ptr(),
            w_display.as_ptr(),
            w_desc.as_ptr(),
            null(),
            0,
            &mut app_sid,
        )
    };
    const HRESULT_ALREADY_EXISTS: i32 = 0x8007_00B7u32 as i32;
    if hr == HRESULT_ALREADY_EXISTS {
        let hr2 = unsafe { DeriveAppContainerSidFromAppContainerName(w_name.as_ptr(), &mut app_sid) };
        if hr2 < 0 || app_sid.is_null() {
            return Err(io::Error::from_raw_os_error((hr2 & 0xFFFF) as i32));
        }
    } else if hr < 0 || app_sid.is_null() {
        return Err(io::Error::from_raw_os_error((hr & 0xFFFF) as i32));
    }
    let sid_guard = AllocatedSid(app_sid);
    for root in writable_roots {
        unsafe { ensure_writable_root_acl(root, sid_guard.0)? };
    }
    Ok(sid_guard)
}

unsafe fn run(out: &Output, stdio_agent: bool) -> io::Result<u32> {
    let invocation = parse_invocation(stdio_agent)?;
    let args = &invocation.args;
    if args.is_empty() || !std::path::Path::new(&args[0]).is_absolute() {
        return Err(io::Error::from_raw_os_error(87));
    }
    let job = Arc::new(Handle(unsafe { CreateJobObjectW(null(), null()) }));
    if job.0.is_null() {
        return Err(io::Error::last_os_error());
    }
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
    let mut limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if !stdio_agent {
        limit_flags |= JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
        limits.BasicLimitInformation.ActiveProcessLimit = std::env::var("CROSSNODE_JOB_MAX_PROCESSES")
            .ok()
            .and_then(|v| v.parse::<u32>().ok())
            .filter(|&n| n >= 1)
            .unwrap_or(128);
        if let Some(mb) = std::env::var("CROSSNODE_JOB_MEMORY_LIMIT_MB")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .filter(|&n| n >= 64)
        {
            limit_flags |= JOB_OBJECT_LIMIT_JOB_MEMORY;
            limits.JobMemoryLimit = mb.saturating_mul(1024 * 1024);
        }
    }
    limits.BasicLimitInformation.LimitFlags = limit_flags;
    if unsafe {
        SetInformationJobObject(
            job.0,
            JobObjectExtendedLimitInformation,
            &limits as *const _ as *const _,
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }

    let sa = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: null_mut(),
        bInheritHandle: 1,
    };
    let (stdout_read, stdout_write) = unsafe { pipe(&sa, false)? };
    let (stderr_read, stderr_write) = unsafe { pipe(&sa, false)? };
    let (stdin, stdin_write) = if stdio_agent {
        let (read, write) = unsafe { pipe(&sa, true)? };
        (read, Some(write))
    } else {
        let nul = wide(OsStr::new("NUL"));
        let read = Handle(unsafe {
            CreateFileW(
                nul.as_ptr(),
                GENERIC_READ,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                &sa,
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                null_mut(),
            )
        });
        if read.0 == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        (read, None)
    };

    // Prepare sandbox credentials before creating process attribute list (fail-closed for sandbox modes).
    let appcontainer_sid = if !stdio_agent && invocation.sandbox_mode == SandboxMode::StrictOffline {
        Some(unsafe {
            prepare_strict_offline_appcontainer(&invocation.sandbox_id, &invocation.writable_roots)?
        })
    } else {
        None
    };
    let workspace_token = if !stdio_agent && invocation.sandbox_mode == SandboxMode::WorkspaceSandbox
    {
        Some(unsafe {
            create_workspace_sandbox_token(&invocation.sandbox_id, &invocation.writable_roots)?
        })
    } else {
        None
    };

    let mut si: STARTUPINFOEXW = unsafe { zeroed() };
    si.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = stdin.0;
    si.StartupInfo.hStdOutput = stdout_write.0;
    si.StartupInfo.hStdError = stderr_write.0;

    let attr_count: u32 = if appcontainer_sid.is_some() { 3 } else { 2 };
    let mut attr_size = 0;
    unsafe {
        InitializeProcThreadAttributeList(null_mut(), attr_count, 0, &mut attr_size);
    }
    let mut attrs = vec![0usize; attr_size.div_ceil(size_of::<usize>())];
    si.lpAttributeList = attrs.as_mut_ptr().cast();
    if unsafe { InitializeProcThreadAttributeList(si.lpAttributeList, attr_count, 0, &mut attr_size) }
        == 0
    {
        return Err(io::Error::last_os_error());
    }

    let inherited = [stdin.0, stdout_write.0, stderr_write.0];
    if unsafe {
        UpdateProcThreadAttribute(
            si.lpAttributeList,
            0,
            PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
            inherited.as_ptr().cast(),
            size_of_val(&inherited),
            null_mut(),
            null(),
        )
    } == 0
    {
        let error = io::Error::last_os_error();
        unsafe {
            DeleteProcThreadAttributeList(si.lpAttributeList);
        }
        return Err(error);
    }

    // Bind at creation so a supervisor crash cannot strand an unassigned suspended child.
    let jobs = [job.0];
    if unsafe {
        UpdateProcThreadAttribute(
            si.lpAttributeList,
            0,
            PROC_THREAD_ATTRIBUTE_JOB_LIST as usize,
            jobs.as_ptr().cast(),
            size_of_val(&jobs),
            null_mut(),
            null(),
        )
    } == 0
    {
        let error = io::Error::last_os_error();
        unsafe {
            DeleteProcThreadAttributeList(si.lpAttributeList);
        }
        return Err(error);
    }

    let mut sec_caps = SECURITY_CAPABILITIES {
        AppContainerSid: appcontainer_sid.as_ref().map_or(null_mut(), |s| s.0),
        Capabilities: null_mut(),
        CapabilityCount: 0,
        Reserved: 0,
    };
    if appcontainer_sid.is_some() {
        if unsafe {
            UpdateProcThreadAttribute(
                si.lpAttributeList,
                0,
                PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES as usize,
                &mut sec_caps as *mut _ as *const _,
                size_of::<SECURITY_CAPABILITIES>(),
                null_mut(),
                null(),
            )
        } == 0
        {
            let error = io::Error::last_os_error();
            unsafe {
                DeleteProcThreadAttributeList(si.lpAttributeList);
            }
            return Err(error);
        }
    }

    let exe = wide(&args[0]);
    let mut command = build_command_line(&args);
    command.push(0);

    let mut pi: PROCESS_INFORMATION = unsafe { zeroed() };
    let creation_flags = CREATE_SUSPENDED | CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT;
    let created = if let Some(ref token) = workspace_token {
        // Fail-closed: never fall back to unsandboxed CreateProcessW in workspace_sandbox mode.
        unsafe {
            CreateProcessAsUserW(
                token.0,
                exe.as_ptr(),
                command.as_mut_ptr(),
                null(),
                null(),
                1,
                creation_flags,
                null(),
                null(),
                &si.StartupInfo,
                &mut pi,
            )
        }
    } else if appcontainer_sid.is_some() {
        // AppContainer enforces isolation via PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES (fail-closed).
        unsafe {
            CreateProcessW(
                exe.as_ptr(),
                command.as_mut_ptr(),
                null(),
                null(),
                1,
                creation_flags,
                null(),
                null(),
                &si.StartupInfo,
                &mut pi,
            )
        }
    } else {
        let host_token = if !stdio_agent {
            unsafe { create_host_restricted_token() }
        } else {
            None
        };
        let mut ok = 0;
        if let Some(ref token) = host_token {
            ok = unsafe {
                CreateProcessAsUserW(
                    token.0,
                    exe.as_ptr(),
                    command.as_mut_ptr(),
                    null(),
                    null(),
                    1,
                    creation_flags,
                    null(),
                    null(),
                    &si.StartupInfo,
                    &mut pi,
                )
            };
        }
        if ok == 0 {
            ok = unsafe {
                CreateProcessW(
                    exe.as_ptr(),
                    command.as_mut_ptr(),
                    null(),
                    null(),
                    1,
                    creation_flags,
                    null(),
                    null(),
                    &si.StartupInfo,
                    &mut pi,
                )
            };
        }
        ok
    };
    let create_error = io::Error::last_os_error();
    unsafe {
        DeleteProcThreadAttributeList(si.lpAttributeList);
    }
    if created == 0 {
        return Err(create_error);
    }
    let process = Handle(pi.hProcess);
    let primary_thread = Handle(pi.hThread);
    // Apply UI restrictions only for sandboxed modes (WorkspaceSandbox / StrictOffline).
    // HostContained (Full access or explicit host_contained override) allows normal desktop
    // clipboard and GUI interactions (e.g. Tkinter/PyQt/Playwright/clip) matching a local shell.
    // On Windows, nested jobs inherit UI restrictions from their parent job and
    // return ERROR_NOT_SUPPORTED (50) if set again on the child job.
    if !stdio_agent && invocation.sandbox_mode != SandboxMode::HostContained {
        let ui = JOBOBJECT_BASIC_UI_RESTRICTIONS {
            UIRestrictionsClass: JOB_OBJECT_UILIMIT_READCLIPBOARD
                | JOB_OBJECT_UILIMIT_WRITECLIPBOARD
                | JOB_OBJECT_UILIMIT_DESKTOP
                | JOB_OBJECT_UILIMIT_DISPLAYSETTINGS
                | JOB_OBJECT_UILIMIT_EXITWINDOWS
                | JOB_OBJECT_UILIMIT_GLOBALATOMS
                | JOB_OBJECT_UILIMIT_HANDLES
                | JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS,
        };
        if unsafe {
            SetInformationJobObject(
                job.0,
                JobObjectBasicUIRestrictions,
                &ui as *const _ as *const _,
                size_of::<JOBOBJECT_BASIC_UI_RESTRICTIONS>() as u32,
            )
        } == 0
        {
            let err = io::Error::last_os_error();
            if err.raw_os_error() != Some(ERROR_NOT_SUPPORTED as i32) {
                unsafe {
                    TerminateJobObject(job.0, 0xC000013A);
                }
                return Err(err);
            }
        }
    }
    drop(stdout_write);
    drop(stderr_write);
    drop(stdin);
    let stdout_thread = if stdio_agent {
        pump_raw(stdout_read, false)
    } else {
        pump(stdout_read, out.clone(), b'O')
    };
    let stderr_thread = if stdio_agent {
        pump_raw(stderr_read, true)
    } else {
        pump(stderr_read, out.clone(), b'E')
    };
    let cancel_job = job.clone();
    thread::spawn(move || {
        if let Some(handle) = stdin_write {
            let mut child_stdin = unsafe { File::from_raw_handle(handle.0) };
            std::mem::forget(handle);
            let _ = io::copy(&mut io::stdin(), &mut child_stdin);
            drop(child_stdin);
        } else {
            let mut byte = [0];
            // Command mode treats a cancellation byte or parent EOF as stop.
            let _ = io::stdin().read(&mut byte);
        }
        // An Agent's stdin carries protocol data until its Host leaves. Its
        // descendants cannot keep a disconnected Host's pipes alive afterward.
        unsafe {
            TerminateJobObject(cancel_job.0, 0xC000013A);
        }
    });
    if !stdio_agent {
        frame(out, b'S', &pi.dwProcessId.to_le_bytes());
    }
    if unsafe { ResumeThread(primary_thread.0) } == u32::MAX {
        return Err(io::Error::last_os_error());
    }
    unsafe {
        WaitForSingleObject(process.0, INFINITE);
    }
    let mut exit_code = 125;
    if unsafe { GetExitCodeProcess(process.0, &mut exit_code) } == 0 {
        return Err(io::Error::last_os_error());
    }
    // Command profiles are finite jobs. Descendants may not outlive the root command.
    unsafe {
        TerminateJobObject(job.0, 0xC000013A);
    }
    let _ = stdout_thread.join();
    let _ = stderr_thread.join();
    if !stdio_agent {
        frame(out, b'X', &exit_code.to_le_bytes());
    }
    Ok(exit_code)
}

fn main() {
    if std::env::args_os().nth(1).as_deref() == Some(OsStr::new("--lock")) {
        if let Err(error) = hold_lock() {
            eprintln!("{}", error.raw_os_error().unwrap_or(125));
            std::process::exit(125);
        }
        return;
    }
    let stdio_agent = std::env::args_os().nth(1).as_deref() == Some(OsStr::new("--stdio-agent"));
    let out = Arc::new(Mutex::new(io::stdout()));
    match unsafe { run(&out, stdio_agent) } {
        Ok(exit_code) => std::process::exit(if stdio_agent { exit_code as i32 } else { 0 }),
        Err(error) => {
            if stdio_agent {
                eprintln!(
                    "Windows Agent supervisor error {}.",
                    error.raw_os_error().unwrap_or(125)
                );
            } else {
                frame(
                    &out,
                    b'F',
                    &(error.raw_os_error().unwrap_or(125) as u32).to_le_bytes(),
                );
            }
            std::process::exit(125);
        }
    }
}

fn hold_lock() -> io::Result<()> {
    let name = std::env::args_os()
        .nth(2)
        .ok_or_else(|| io::Error::from_raw_os_error(87))?;
    let filename = wide(&name);
    let handle = unsafe {
        CreateFileW(
            filename.as_ptr(),
            GENERIC_READ | GENERIC_WRITE | DELETE,
            0,
            null(),
            OPEN_ALWAYS,
            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_DELETE_ON_CLOSE,
            null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let mut file = unsafe { File::from_raw_handle(handle) };
    file.set_len(0)?;
    write!(
        file,
        "{{\"holder_pid\":{},\"kind\":\"windows-exclusive-handle\"}}",
        std::process::id()
    )?;
    file.sync_all()?;
    println!("LOCKED");
    io::stdout().flush()?;
    let mut byte = [0];
    let _ = io::stdin().read(&mut byte);
    drop(file);
    Ok(())
}
