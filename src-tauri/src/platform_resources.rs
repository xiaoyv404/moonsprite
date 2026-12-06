use sysinfo::System;

#[cfg(target_os = "macos")]
fn macos_available_bytes(total: u64, used: u64, free: u64) -> u64 {
    // sysinfo 0.35 subtracts compressor pages from reclaimable pages in
    // available_memory(), which can report zero even with GiB inactive.
    // used_memory() already includes active, wired and compressor pages.
    // A failed VM statistics query also leaves used at zero: don't then
    // advertise all of physical RAM as available.
    if used == 0 || used > total {
        free.min(total)
    } else {
        (total - used).max(free).min(total)
    }
}

#[tauri::command]
pub fn get_resource_info() -> (u64, u64) {
    let mut system = System::new();
    system.refresh_memory();
    let total = system.total_memory();
    #[cfg(target_os = "macos")]
    let available = macos_available_bytes(total, system.used_memory(), system.free_memory());
    #[cfg(not(target_os = "macos"))]
    let available = system.available_memory();
    (total, available)
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::macos_available_bytes;

    #[test]
    fn macos_budget_accepts_the_reported_canvas_only_with_enough_headroom() {
        let mib = 1024 * 1024;
        let peak = 469 * mib;
        assert!(macos_available_bytes(16384 * mib, 12000 * mib, 300 * mib) * 2 / 5 > peak);
        assert!(macos_available_bytes(16384 * mib, 16200 * mib, 100 * mib) * 2 / 5 < peak);
        assert_eq!(macos_available_bytes(16384 * mib, 0, 0), 0);
    }
}
