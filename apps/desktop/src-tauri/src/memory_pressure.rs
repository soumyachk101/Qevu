//! [INPUT]: Native host memory APIs available on macOS or Windows.
//! [OUTPUT]: A bounded physical-memory snapshot with byte units, API provenance and explicit pressure unknown states.
//! [POS]: Host-only resource probe for runtime policy. It never receives renderer data and never infers pressure from available bytes.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct MemorySnapshot {
    pub total_physical: MemoryReading,
    pub available: MemoryReading,
    pub pressure: PressureReading,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MemoryReading {
    #[cfg(target_os = "macos")]
    Estimated {
        bytes: u64,
        source: MemorySource,
    },
    Measured {
        bytes: u64,
        source: MemorySource,
    },
    Unavailable {
        source: MemorySource,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MemorySource {
    #[cfg(target_os = "macos")]
    MacOsHwMemsize,
    #[cfg(target_os = "macos")]
    MacOsHostStatistics64,
    #[cfg(target_os = "windows")]
    WindowsGlobalMemoryStatusEx,
    #[cfg(any(test, not(any(target_os = "macos", target_os = "windows"))))]
    UnsupportedPlatform,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PressureReading {
    #[cfg(any(test, target_os = "windows"))]
    Native {
        level: PressureLevel,
        source: PressureSource,
    },
    Unknown {
        source: PressureSource,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg(any(test, target_os = "windows"))]
pub(crate) enum PressureLevel {
    NoLowMemorySignal,
    Low,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PressureSource {
    #[cfg(target_os = "macos")]
    MacOsNoSynchronousSnapshot,
    #[cfg(any(test, target_os = "windows"))]
    WindowsMemoryResourceNotification,
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    UnsupportedPlatform,
}

/// Capture one host-only snapshot. Every native call is bounded to one API query.
pub(crate) fn capture() -> MemorySnapshot {
    #[cfg(target_os = "macos")]
    {
        macos::capture()
    }

    #[cfg(target_os = "windows")]
    {
        windows::capture()
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    MemorySnapshot {
        total_physical: MemoryReading::Unavailable {
            source: MemorySource::UnsupportedPlatform,
        },
        available: MemoryReading::Unavailable {
            source: MemorySource::UnsupportedPlatform,
        },
        pressure: PressureReading::Unknown {
            source: PressureSource::UnsupportedPlatform,
        },
    }
}

impl MemorySnapshot {
    fn has_low_memory(self) -> bool {
        #[cfg(any(test, target_os = "windows"))]
        if matches!(
            self.pressure,
            PressureReading::Native {
                level: PressureLevel::Low,
                ..
            }
        ) {
            return true;
        }
        matches!(self.available, MemoryReading::Measured { bytes: 0, .. })
    }
}

pub(crate) fn before_model_load() -> Result<(), &'static str> {
    if capture().has_low_memory() {
        Err("MemoryPressure")
    } else {
        Ok(())
    }
}

fn reading(source: MemorySource, bytes: Option<u64>) -> MemoryReading {
    match bytes {
        Some(bytes) => MemoryReading::Measured { bytes, source },
        None => MemoryReading::Unavailable { source },
    }
}

#[cfg(any(test, target_os = "macos"))]
fn checked_page_bytes(pages: u64, page_size: u64) -> Option<u64> {
    (page_size != 0).then_some(())?;
    pages.checked_mul(page_size)
}

#[cfg(target_os = "macos")]
mod macos {
    use super::{
        checked_page_bytes, reading, MemoryReading, MemorySnapshot, MemorySource, PressureReading,
        PressureSource,
    };
    use std::mem::{size_of, MaybeUninit};
    use std::ptr;
    use std::sync::OnceLock;

    pub(super) fn capture() -> MemorySnapshot {
        let total_physical = reading(
            MemorySource::MacOsHwMemsize,
            read_sysctl_u64(b"hw.memsize\0"),
        );
        let source = MemorySource::MacOsHostStatistics64;
        let available = match available_bytes() {
            Some(bytes) => MemoryReading::Estimated { bytes, source },
            None => MemoryReading::Unavailable { source },
        };

        MemorySnapshot {
            total_physical,
            available,
            // macOS exposes memory-pressure notifications as an event stream,
            // not a supported synchronous level query.
            pressure: PressureReading::Unknown {
                source: PressureSource::MacOsNoSynchronousSnapshot,
            },
        }
    }

    fn read_sysctl_u64(name: &[u8]) -> Option<u64> {
        let mut value = 0_u64;
        let mut length = size_of::<u64>();
        let result = unsafe {
            libc::sysctlbyname(
                name.as_ptr().cast(),
                (&mut value as *mut u64).cast(),
                &mut length,
                ptr::null_mut(),
                0,
            )
        };
        (result == 0 && length == size_of::<u64>()).then_some(value)
    }

    // libc already supplies the SDK bindings. Keep one host-port right for the lifetime of the process.
    #[allow(deprecated)]
    fn available_bytes() -> Option<u64> {
        let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
        let page_size = u64::try_from(page_size).ok()?;

        let mut statistics = MaybeUninit::<libc::vm_statistics64_data_t>::zeroed();
        let mut count = libc::HOST_VM_INFO64_COUNT;
        static HOST: OnceLock<libc::mach_port_t> = OnceLock::new();
        let host = *HOST.get_or_init(|| unsafe { libc::mach_host_self() });
        let result = unsafe {
            libc::host_statistics64(
                host,
                libc::HOST_VM_INFO64,
                statistics.as_mut_ptr().cast(),
                &mut count,
            )
        };
        if result != libc::KERN_SUCCESS || count != libc::HOST_VM_INFO64_COUNT {
            return None;
        }

        let statistics = unsafe { statistics.assume_init() };
        // The SDK includes speculative pages in free_count. Inactive pages are potentially reclaimable.
        let pages =
            u64::from(statistics.free_count).checked_add(u64::from(statistics.inactive_count))?;
        checked_page_bytes(pages, page_size)
    }
}

#[cfg(target_os = "windows")]
mod windows {
    use super::{
        reading, MemorySnapshot, MemorySource, PressureLevel, PressureReading, PressureSource,
    };
    use std::mem::size_of;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Memory::{
        CreateMemoryResourceNotification, LowMemoryResourceNotification,
        QueryMemoryResourceNotification,
    };
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

    pub(super) fn capture() -> MemorySnapshot {
        let mut status = MEMORYSTATUSEX {
            dwLength: size_of::<MEMORYSTATUSEX>() as u32,
            ..Default::default()
        };
        let status_ok = unsafe { GlobalMemoryStatusEx(&mut status) != 0 };
        let source = MemorySource::WindowsGlobalMemoryStatusEx;
        let total_physical = reading(source, status_ok.then_some(status.ullTotalPhys));
        let available = reading(source, status_ok.then_some(status.ullAvailPhys));

        MemorySnapshot {
            total_physical,
            available,
            pressure: pressure(),
        }
    }

    fn pressure() -> PressureReading {
        let handle = unsafe { CreateMemoryResourceNotification(LowMemoryResourceNotification) };
        if handle.is_null() {
            return PressureReading::Unknown {
                source: PressureSource::WindowsMemoryResourceNotification,
            };
        }

        let mut low_memory = 0;
        let query_ok = unsafe { QueryMemoryResourceNotification(handle, &mut low_memory) != 0 };
        unsafe {
            CloseHandle(handle);
        }
        if !query_ok {
            return PressureReading::Unknown {
                source: PressureSource::WindowsMemoryResourceNotification,
            };
        }

        PressureReading::Native {
            level: if low_memory != 0 {
                PressureLevel::Low
            } else {
                PressureLevel::NoLowMemorySignal
            },
            source: PressureSource::WindowsMemoryResourceNotification,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{checked_page_bytes, reading, MemoryReading, MemorySource};

    #[test]
    fn only_native_evidence_blocks_a_model_load() {
        use super::{MemorySnapshot, PressureLevel, PressureReading, PressureSource};
        let unknown = reading(MemorySource::UnsupportedPlatform, None);
        let mut sample = MemorySnapshot {
            total_physical: unknown,
            available: unknown,
            pressure: PressureReading::Native {
                level: PressureLevel::NoLowMemorySignal,
                source: PressureSource::WindowsMemoryResourceNotification,
            },
        };
        assert!(!sample.has_low_memory());
        sample.pressure = PressureReading::Native {
            level: PressureLevel::Low,
            source: PressureSource::WindowsMemoryResourceNotification,
        };
        assert!(sample.has_low_memory());
    }

    #[test]
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    fn reads_live_physical_memory() {
        let state = super::capture();
        assert!(matches!(state.total_physical, MemoryReading::Measured { bytes, .. } if bytes > 0));
    }

    #[test]
    fn page_conversion_preserves_zero_and_rejects_zero_page_size() {
        assert_eq!(checked_page_bytes(0, 4096), Some(0));
        assert_eq!(checked_page_bytes(1, 0), None);
    }

    #[test]
    fn page_conversion_rejects_overflow_and_accepts_boundary() {
        assert_eq!(checked_page_bytes(u64::MAX, 1), Some(u64::MAX));
        assert_eq!(checked_page_bytes(u64::MAX, 2), None);
    }

    #[test]
    fn api_failure_is_unavailable_and_zero_is_measured() {
        let source = MemorySource::UnsupportedPlatform;
        assert_eq!(reading(source, None), MemoryReading::Unavailable { source });
        assert_eq!(
            reading(source, Some(0)),
            MemoryReading::Measured { bytes: 0, source }
        );
    }
}
