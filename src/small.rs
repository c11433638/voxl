//! Small servers: a core or two, or little memory, which the desktop's programs need more
//! than voxl does. The small mode (tuning.rs) starts by itself there.

/// Up to this many cores, or this much memory (MB; "2 GB" shows as a little less).
const CORES: u32 = 2;
const MEMORY: u64 = 2100;

pub fn machine(cores: u32) -> bool {
    cores <= CORES || memory_mb().is_some_and(|mb| mb <= MEMORY)
}

/// What the system has, or what it lets a container have.
#[cfg(target_os = "linux")]
pub(crate) fn memory_mb() -> Option<u64> {
    let info = std::fs::read_to_string("/proc/meminfo").ok()?;
    let kb = info.lines().find_map(|l| l.strip_prefix("MemTotal:"))?;
    let all = kb.trim().strip_suffix(" kB")?.trim().parse::<u64>().ok()? / 1024;
    let limit = std::fs::read_to_string("/sys/fs/cgroup/memory.max").ok();
    let limit = limit.and_then(|s| s.trim().parse::<u64>().ok());
    Some(limit.map_or(all, |bytes| all.min(bytes >> 20)))
}
#[cfg(not(target_os = "linux"))]
fn memory_mb() -> Option<u64> {
    None
}

/// glibc gives every thread memory of its own to take pieces from, and keeps what they
/// free: after a day that was 100 MB, nearly all of it unused. Two such places are enough,
/// and pictures go back to the system at once. Call this before there are threads.
pub fn frugal_memory() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    unsafe {
        libc::mallopt(libc::M_ARENA_MAX, 2);
        libc::mallopt(libc::M_MMAP_THRESHOLD, 1 << 20);
    }
}

/// Gives the system what is free but still kept: when a stretch of work is over.
pub fn give_back() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    unsafe {
        libc::malloc_trim(0);
    }
}
